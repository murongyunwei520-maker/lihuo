import { env } from "../env.ts";
import { now } from "../db.ts";
import { ApiError } from "../http/context.ts";
import { transaction, type AsyncDatabase, type ExecuteResult } from "../dal/index.ts";

/**
 * 计费：预扣 → 结算 /（失败）退款，金额全程整数「分」。
 * 与信用流水（credit_transactions）分工：
 *   - credit_transactions 记「钱从哪来」
 *   - usage_records 记「钱怎么花」
 *
 * 本模块已迁移到异步 DAL：
 * - 所有数据库操作都通过 `AsyncDatabase`；
 * - 事务内只使用 `transaction` 回调传入的 `tx`，不调用旧同步接口；
 * - 事务边界、金额单位、状态迁移与幂等语义与迁移前完全一致。
 */

export interface GenerationPrice {
  model: string;
  centsPerCall: number;
  enabled: boolean;
}

export interface UsageRecord {
  id: number;
  user_id: number;
  model: string;
  endpoint: string;
  status: "reserved" | "settled" | "refunded" | "review";
  reserved_cents: number;
  cost_cents: number;
  prompt_tokens: number;
  completion_tokens: number;
  gateway_request_id: string | null;
  channel_id?: string | null;
  provider_model?: string | null;
  upstream_cost_micros?: number;
  route_reason?: string | null;
  key_source?: string;
  byok_key_id?: string | null;
  idempotency_key: string | null;
  error: string | null;
  /** 进入人工复核的原因（仅 status='review' 时由回收器写入） */
  review_reason: string | null;
  reviewed_at: number | null;
  reviewed_by: number | null;
  review_note: string | null;
  created_at: number;
  settled_at: number | null;
}

function isUniqueViolation(error: unknown): boolean {
  const message = String((error as Error | undefined)?.message ?? "");
  // SQLite: "UNIQUE constraint failed"；PostgreSQL: "duplicate key value violates unique constraint"
  return /UNIQUE/i.test(message) || /duplicate key/i.test(message);
}

export async function generationPrice(model: string): Promise<GenerationPrice | null> {
  const row = await transaction((tx) =>
    tx.queryOne<{ model: string; cents_per_call: number; enabled: number }>(
      `SELECT model, cents_per_call, enabled FROM generation_prices WHERE model = ?`,
      [model],
    ),
  );
  if (!row) return null;
  return { model: row.model, centsPerCall: row.cents_per_call, enabled: Boolean(row.enabled) };
}

export async function listGenerationPrices(): Promise<GenerationPrice[]> {
  const rows = await transaction((tx) =>
    tx.queryAll<{ model: string; cents_per_call: number; enabled: number }>(
      `SELECT model, cents_per_call, enabled FROM generation_prices ORDER BY model`,
    ),
  );
  return rows.map((row) => ({ model: row.model, centsPerCall: row.cents_per_call, enabled: Boolean(row.enabled) }));
}

function todayStart(): number {
  const day = 86400;
  return Math.floor(Date.now() / 1000 / day) * day;
}

/** 单用户今日已花费（含预扣中的）；事务内请用 spentTodayCentsWith */
export async function spentTodayCents(userId: number): Promise<number> {
  const row = await transaction((tx) =>
    tx.queryOne<{ total: number | null }>(
      `SELECT SUM(CASE WHEN status = 'refunded' THEN 0 ELSE reserved_cents END) AS total
       FROM usage_records WHERE user_id = ? AND created_at >= ?`,
      [userId, todayStart()],
    ),
  );
  return Number(row?.total ?? 0);
}

async function spentTodayCentsWith(tx: AsyncDatabase, userId: number): Promise<number> {
  const row = await tx.queryOne<{ total: number | null }>(
    `SELECT SUM(CASE WHEN status = 'refunded' THEN 0 ELSE reserved_cents END) AS total
     FROM usage_records WHERE user_id = ? AND created_at >= ?`,
    [userId, todayStart()],
  );
  return Number(row?.total ?? 0);
}

export interface ReserveInput {
  userId: number;
  cents: number;
  model: string;
  endpoint: string;
  idempotencyKey?: string | null;
  concurrentEndpoints?: readonly string[];
}

/**
 * 预扣：余额不足直接拒绝，不让请求落到上游。
 * 返回 recordId 用于后续结算或退款。
 */
export async function reserve(input: ReserveInput): Promise<{ recordId: number; balanceCents: number }> {
  return transaction(async (tx) => {
    if (input.cents > 0) {
      // 原子条件扣减：只有余额仍然足够才扣，并发下不会扣成负数。
      // 这条 UPDATE 同时充当行锁（PostgreSQL 会锁住该用户行），
      // 后面的「今日上限」检查因此处在临界区内，不会被并发请求同时通过。
      const deducted = await tx.execute(
        `UPDATE users SET quota_cents = quota_cents - ?, updated_at = ?
          WHERE id = ? AND deleted_at IS NULL AND quota_cents >= ?`,
        [input.cents, now(), input.userId, input.cents],
      );
      if (deducted.affectedRows === 0) {
        const exists = await tx.queryOne<{ id: number }>(
          `SELECT id FROM users WHERE id = ? AND deleted_at IS NULL`,
          [input.userId],
        );
        if (!exists) throw new ApiError(401, "unauthenticated", "用户不存在");
        throw new ApiError(402, "insufficient_balance", "余额不足，请先充值");
      }
    } else {
      const exists = await tx.queryOne<{ id: number }>(
        `SELECT id FROM users WHERE id = ? AND deleted_at IS NULL`,
        [input.userId],
        input.concurrentEndpoints ? { lock: "update" } : undefined,
      );
      if (!exists) throw new ApiError(401, "unauthenticated", "用户不存在");
    }

    // 在同一用户行锁下核对所有实例的同步生成预扣。已有结算、退款、孤儿对账负责释放。
    if (input.concurrentEndpoints?.length) {
      const group = input.concurrentEndpoints;
      const active = await tx.queryOne<{ n: number }>(
        `SELECT COUNT(*) AS n FROM usage_records WHERE user_id = ? AND status = 'reserved'
         AND endpoint IN (${group.map(() => "?").join(",")})`,
        [input.userId, ...group],
      );
      if (Number(active?.n ?? 0) >= env.limits.maxConcurrentPerUser) {
        throw new ApiError(429, "too_many_concurrent", `同时进行的生成请求不能超过 ${env.limits.maxConcurrentPerUser} 个`);
      }
    }
    if (
      env.limits.dailyCostCapCents > 0 &&
      (await spentTodayCentsWith(tx, input.userId)) + input.cents > env.limits.dailyCostCapCents
    ) {
      // 超限直接抛错 → 事务回滚，上面的扣款与后续插入都不会留下
      throw new ApiError(402, "daily_cap_exceeded", "已达今日消费上限");
    }

    let recordId = 0;
    try {
      recordId = await tx.insertReturningId(
        `INSERT INTO usage_records (user_id, model, endpoint, status, reserved_cents, idempotency_key, created_at)
         VALUES (?, ?, ?, 'reserved', ?, ?, ?)`,
        [input.userId, input.model, input.endpoint, input.cents, input.idempotencyKey ?? null, now()],
      );
    } catch (err) {
      // 幂等键重复：同一请求不要扣两次
      if (isUniqueViolation(err)) throw new ApiError(409, "duplicate_request", "该请求已处理过（重复的 Idempotency-Key）");
      throw err;
    }

    const balance = await tx.queryOne<{ quota_cents: number }>(`SELECT quota_cents FROM users WHERE id = ?`, [
      input.userId,
    ]);
    return { recordId, balanceCents: Number(balance?.quota_cents ?? 0) };
  });
}

export interface SettleInput {
  costCents: number;
  gatewayRequestId?: string | null;
  promptTokens?: number;
  completionTokens?: number;
  gatewayQuota?: number | null;
  /** P1：本次实际使用的渠道与上游成本（微分），与售价分开记账 */
  channelId?: string | null;
  providerModel?: string | null;
  upstreamCostMicros?: number;
  routeReason?: string | null;
}

/** 结算：按实际费用多退少补；余额不会被扣成负数（差额记账在 error 字段里便于排查） */
export async function settle(recordId: number, input: SettleInput): Promise<{ balanceCents: number }> {
  return transaction(async (tx) => {
    const record = await tx.queryOne<UsageRecord>(`SELECT * FROM usage_records WHERE id = ?`, [recordId]);
    if (!record) throw new ApiError(500, "record_missing", "计费流水丢失");
    if (record.status !== "reserved") {
      const user = await tx.queryOne<{ quota_cents: number }>(`SELECT quota_cents FROM users WHERE id = ?`, [
        record.user_id,
      ]);
      return { balanceCents: Number(user?.quota_cents ?? 0) };
    }

    const cost = Math.max(0, input.costCents);
    const diff = record.reserved_cents - cost;

    // 先做原子状态迁移：只有仍处于 reserved 的流水才能结算，重复结算不会重复动账
    const moved = await tx.execute(
      `UPDATE usage_records
       SET status = 'settled', cost_cents = ?, prompt_tokens = ?, completion_tokens = ?,
           gateway_quota = ?, gateway_request_id = ?, settled_at = ?, error = ?,
           channel_id = COALESCE(?, channel_id), provider_model = COALESCE(?, provider_model),
           upstream_cost_micros = ?, route_reason = COALESCE(?, route_reason)
       WHERE id = ? AND status = 'reserved'`,
      [
        cost,
        input.promptTokens ?? 0,
        input.completionTokens ?? 0,
        input.gatewayQuota ?? null,
        input.gatewayRequestId ?? null,
        now(),
        diff < 0 ? `overdraft:${-diff}` : null,
        input.channelId ?? null,
        input.providerModel ?? null,
        Math.max(0, Math.round(input.upstreamCostMicros ?? 0)),
        input.routeReason ?? null,
        recordId,
      ],
    );
    if (moved.affectedRows === 0) {
      const balance = await tx.queryOne<{ quota_cents: number }>(`SELECT quota_cents FROM users WHERE id = ?`, [
        record.user_id,
      ]);
      return { balanceCents: Number(balance?.quota_cents ?? 0) };
    }

    if (diff > 0) {
      await tx.execute(`UPDATE users SET quota_cents = quota_cents + ? WHERE id = ?`, [diff, record.user_id]);
    } else if (diff < 0) {
      // 对话按 token 计费，预扣是估算值：超出部分补扣，但不允许扣成负数
      const extra = await tx.execute(
        `UPDATE users SET quota_cents = quota_cents - ? WHERE id = ? AND quota_cents >= ?`,
        [-diff, record.user_id, -diff],
      );
      if (extra.affectedRows === 0) {
        // 余额不够补扣：把差额如实记在流水里，便于对账与后续追缴
        await tx.execute(`UPDATE usage_records SET error = ? WHERE id = ?`, [`overdraft_unpaid:${-diff}`, recordId]);
      }
    }

    const user = await tx.queryOne<{ quota_cents: number }>(`SELECT quota_cents FROM users WHERE id = ?`, [
      record.user_id,
    ]);
    return { balanceCents: Number(user?.quota_cents ?? 0) };
  });
}

/** 退款：失败、取消、超时都走这里，预扣全额退回 */
export async function refund(recordId: number, reason: string): Promise<number> {
  return transaction(async (tx) => {
    const record = await tx.queryOne<UsageRecord>(`SELECT * FROM usage_records WHERE id = ?`, [recordId]);
    if (!record || record.status !== "reserved") return 0;

    // 原子迁移：并发退款只有一个能成功
    const moved = await tx.execute(
      `UPDATE usage_records SET status = 'refunded', error = ?, settled_at = ? WHERE id = ? AND status = 'reserved'`,
      [reason.slice(0, 500), now(), recordId],
    );
    if (moved.affectedRows === 0) return 0;

    if (record.reserved_cents > 0) {
      await tx.execute(`UPDATE users SET quota_cents = quota_cents + ? WHERE id = ?`, [
        record.reserved_cents,
        record.user_id,
      ]);
    }
    return record.reserved_cents;
  });
}

/**
 * 把预扣转入人工复核（Phase 5.3H）。
 *
 * 用途：上游结果无法确认（创建可能已成功、取消可能失败）时，
 * 既不能结算也不能退款 —— 此时把流水从 reserved 原子迁移到 review，
 * 金额不动、余额不动，等管理员依据补偿记录作出结论。
 *
 * 与 refund/settle 一样带 `WHERE status='reserved'`：
 * 并发下只有一次能迁移成功，重复调用是安全的空操作。
 */
export async function markUsageReview(recordId: number, reason: string): Promise<boolean> {
  return transaction(async (tx) => {
    const moved = await tx.execute(
      `UPDATE usage_records SET status = 'review', review_reason = ?
        WHERE id = ? AND status = 'reserved'`,
      [reason.slice(0, 200), recordId],
    );
    return moved.affectedRows === 1;
  });
}

/**
 * 人工复核：确认实际产生费用 → 结算。
 *
 * 与自动结算的区别：
 * - 只接受 `status='review'`，绝不碰 reserved / settled / refunded；
 * - 金额必须由管理员显式给出（不默认等于预扣），并必填原因；
 * - 状态迁移带 `WHERE status='review'`，并发处理只有一次成功；
 * - 触发原因保留在 review_reason，人工原因写入 review_note，二者不互相覆盖。
 */
export interface ReviewedSettleInput {
  /** 实际应扣费用（整数分），必须显式传入 */
  costCents: number;
  /** 处理原因，写入 review_note 与审计 */
  note: string;
  operatorId: number;
}

export async function settleReviewed(
  recordId: number,
  input: ReviewedSettleInput,
): Promise<{ balanceCents: number; reservedCents: number; costCents: number; refundedCents: number; chargedExtraCents: number }> {
  if (!Number.isInteger(input.costCents) || input.costCents < 0) {
    throw new ApiError(400, "invalid_amount", "结算金额必须是非负整数（分）");
  }
  const note = input.note.trim();
  if (note.length < 2) throw new ApiError(400, "reason_required", "请填写人工处理原因");

  return transaction(async (tx) => {
    const record = await tx.queryOne<UsageRecord>(`SELECT * FROM usage_records WHERE id = ?`, [recordId]);
    if (!record) throw new ApiError(404, "record_not_found", "预扣记录不存在");
    if (record.status !== "review") {
      throw new ApiError(409, "not_in_review", `该记录当前状态为 ${record.status}，不在待人工处理状态`);
    }

    const cost = input.costCents;
    const diff = record.reserved_cents - cost;
    const ts = now();

    const moved = await tx.execute(
      `UPDATE usage_records
          SET status = 'settled', cost_cents = ?, settled_at = ?,
              reviewed_at = ?, reviewed_by = ?, review_note = ?
        WHERE id = ? AND status = 'review'`,
      [cost, ts, ts, input.operatorId, note.slice(0, 200), recordId],
    );
    if (moved.affectedRows === 0) {
      throw new ApiError(409, "already_processed", "该记录已被其他管理员处理");
    }

    let refunded = 0;
    let chargedExtra = 0;
    if (diff > 0) {
      await tx.execute(`UPDATE users SET quota_cents = quota_cents + ?, updated_at = ? WHERE id = ?`, [
        diff,
        ts,
        record.user_id,
      ]);
      refunded = diff;
    } else if (diff < 0) {
      // 实际费用高于预扣：补扣，但不允许扣成负数；差额如实留在 error 便于对账
      const extra = await tx.execute(
        `UPDATE users SET quota_cents = quota_cents - ?, updated_at = ? WHERE id = ? AND quota_cents >= ?`,
        [-diff, ts, record.user_id, -diff],
      );
      if (extra.affectedRows === 0) {
        await tx.execute(`UPDATE usage_records SET error = ? WHERE id = ?`, [`overdraft_unpaid:${-diff}`, recordId]);
      } else {
        chargedExtra = -diff;
      }
    }

    const balance = await tx.queryOne<{ quota_cents: number }>(`SELECT quota_cents FROM users WHERE id = ?`, [
      record.user_id,
    ]);
    return {
      balanceCents: Number(balance?.quota_cents ?? 0),
      reservedCents: record.reserved_cents,
      costCents: cost,
      refundedCents: refunded,
      chargedExtraCents: chargedExtra,
    };
  });
}

/**
 * 人工复核：确认不应产生费用 → 退款（全额退回预扣）。
 * 同样只接受 review，并记录处理人/时间/原因。
 */
export async function refundReviewed(
  recordId: number,
  input: { note: string; operatorId: number },
): Promise<{ refundedCents: number; balanceCents: number }> {
  const note = input.note.trim();
  if (note.length < 2) throw new ApiError(400, "reason_required", "请填写人工处理原因");

  return transaction(async (tx) => {
    const record = await tx.queryOne<UsageRecord>(`SELECT * FROM usage_records WHERE id = ?`, [recordId]);
    if (!record) throw new ApiError(404, "record_not_found", "预扣记录不存在");
    if (record.status !== "review") {
      throw new ApiError(409, "not_in_review", `该记录当前状态为 ${record.status}，不在待人工处理状态`);
    }

    const ts = now();
    const moved = await tx.execute(
      `UPDATE usage_records
          SET status = 'refunded', settled_at = ?,
              reviewed_at = ?, reviewed_by = ?, review_note = ?
        WHERE id = ? AND status = 'review'`,
      [ts, ts, input.operatorId, note.slice(0, 200), recordId],
    );
    if (moved.affectedRows === 0) {
      throw new ApiError(409, "already_processed", "该记录已被其他管理员处理");
    }

    if (record.reserved_cents > 0) {
      await tx.execute(`UPDATE users SET quota_cents = quota_cents + ?, updated_at = ? WHERE id = ?`, [
        record.reserved_cents,
        ts,
        record.user_id,
      ]);
    }
    const balance = await tx.queryOne<{ quota_cents: number }>(`SELECT quota_cents FROM users WHERE id = ?`, [
      record.user_id,
    ]);
    return { refundedCents: record.reserved_cents, balanceCents: Number(balance?.quota_cents ?? 0) };
  });
}

export interface CreditInput {
  userId: number;
  amountCents: number;
  kind: "grant" | "recharge" | "redeem" | "refund" | "adjust";
  reason: string;
  operatorId?: number | null;
  refId?: string | null;
}

/** 入账 / 扣账：必须写流水，余额永远由流水推导得出 */
export async function credit(input: CreditInput): Promise<{ balanceCents: number; transactionId: number }> {
  if (input.amountCents === 0) throw new ApiError(400, "invalid_amount", "金额不能为 0");
  if (!input.reason.trim()) throw new ApiError(400, "reason_required", "必须填写原因");

  return transaction(async (tx) => {
    const ts = now();
    // 原子增量，禁止「读余额 → 在 JS 里加 → 写回」：并发入账会互相覆盖（lost update）。
    // 负数扣减用条件更新保证不会扣成负余额。
    const moved =
      input.amountCents > 0
        ? await tx.execute(`UPDATE users SET quota_cents = quota_cents + ?, updated_at = ? WHERE id = ?`, [
            input.amountCents,
            ts,
            input.userId,
          ])
        : await tx.execute(
            `UPDATE users SET quota_cents = quota_cents + ?, updated_at = ? WHERE id = ? AND quota_cents >= ?`,
            [input.amountCents, ts, input.userId, -input.amountCents],
          );

    if (moved.affectedRows === 0) {
      const exists = await tx.queryOne<{ id: number }>(`SELECT id FROM users WHERE id = ?`, [input.userId]);
      if (!exists) throw new ApiError(404, "user_not_found", "用户不存在");
      throw new ApiError(400, "insufficient_balance", "扣减后余额不能为负");
    }

    // 同事务内读回：本行已被上面的 UPDATE 锁住，其它事务的并发更新会排队，
    // 因此这里拿到的是「本次入账之后」的准确余额，可直接作为流水的 balance_after。
    const balanceAfter = Number(
      (await tx.queryOne<{ quota_cents: number }>(`SELECT quota_cents FROM users WHERE id = ?`, [input.userId]))
        ?.quota_cents ?? 0,
    );

    let transactionId = 0;
    try {
      transactionId = await tx.insertReturningId(
        `INSERT INTO credit_transactions (user_id, kind, amount_cents, balance_after, operator_id, reason, ref_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.userId,
          input.kind,
          input.amountCents,
          balanceAfter,
          input.operatorId ?? null,
          input.reason.trim().slice(0, 200),
          input.refId ?? null,
          now(),
        ],
      );
    } catch (err) {
      if (isUniqueViolation(err)) throw new ApiError(409, "duplicate_ref", "该单号已入账");
      throw err;
    }

    return { balanceCents: balanceAfter, transactionId };
  });
}

export interface LedgerRow {
  id: number;
  user_id: number;
  kind: string;
  amount_cents: number;
  balance_after: number;
  operator_id: number | null;
  reason: string;
  ref_id: string | null;
  created_at: number;
}

export async function listLedger(
  userId: number,
  limit: number,
  offset: number,
): Promise<{ items: LedgerRow[]; total: number }> {
  return transaction(async (tx) => {
    const items = await tx.queryAll<LedgerRow>(
      `SELECT id, user_id, kind, amount_cents, balance_after, operator_id, reason, ref_id, created_at
       FROM credit_transactions WHERE user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?`,
      [userId, limit, offset],
    );
    const total = await tx.queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM credit_transactions WHERE user_id = ?`,
      [userId],
    );
    return { items, total: Number(total?.n ?? 0) };
  });
}

export async function listUsage(
  userId: number | null,
  limit: number,
  offset: number,
  keyword = "",
): Promise<{ items: UsageRecord[]; total: number }> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (userId) { clauses.push("user_id = ?"); params.push(userId); }
  if (keyword) {
    clauses.push("(LOWER(model) LIKE ? OR status LIKE ? OR LOWER(gateway_request_id) LIKE ?)");
    params.push(...Array(3).fill(`%${keyword.toLowerCase()}%`));
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return transaction(async (tx) => {
    const items = await tx.queryAll<UsageRecord>(
      `SELECT id, user_id, model, endpoint, status, reserved_cents, cost_cents, prompt_tokens, completion_tokens,
              gateway_request_id, gateway_quota, channel_id, provider_model, upstream_cost_micros, route_reason,
              key_source, byok_key_id, idempotency_key, error, created_at, settled_at
       FROM usage_records ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    const total = await tx.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM usage_records ${where}`, params);
    return { items, total: Number(total?.n ?? 0) };
  });
}

/** 账户概览：一次把首页要的数字全给出来 */
export async function accountSummary(
  userId: number,
): Promise<{ balanceCents: number; todayCostCents: number; todayCalls: number; monthCostCents: number }> {
  const monthStart = (() => {
    const d = new Date();
    return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000);
  })();

  return transaction(async (tx) => {
    const user = await tx.queryOne<{ quota_cents: number }>(`SELECT quota_cents FROM users WHERE id = ?`, [userId]);
    const today = await tx.queryOne<{ cost: number | null; calls: number }>(
      `SELECT SUM(CASE WHEN status = 'refunded' THEN 0 ELSE cost_cents END) AS cost, COUNT(*) AS calls
       FROM usage_records WHERE user_id = ? AND created_at >= ?`,
      [userId, todayStart()],
    );
    const month = await tx.queryOne<{ cost: number | null }>(
      `SELECT SUM(CASE WHEN status = 'refunded' THEN 0 ELSE cost_cents END) AS cost
       FROM usage_records WHERE user_id = ? AND created_at >= ?`,
      [userId, monthStart],
    );

    return {
      balanceCents: Number(user?.quota_cents ?? 0),
      todayCostCents: Number(today?.cost ?? 0),
      todayCalls: Number(today?.calls ?? 0),
      monthCostCents: Number(month?.cost ?? 0),
    };
  });
}

