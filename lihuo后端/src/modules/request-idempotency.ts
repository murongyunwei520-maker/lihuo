/**
 * 客户端请求幂等（Phase 5.3I）。
 *
 * 为什么不能只靠 usage_records 的幂等键：
 *   `usage_records(user_id, idempotency_key)` 的唯一索引只能保证「同一请求不扣两次钱」，
 *   它既不区分接口，也不保存原请求的处理结果。客户端超时后重试时服务端只能回 409，
 *   客户端只好换一个新键重来 —— 于是又创建一个上游任务。本模块把「一个逻辑请求」
 *   的完整生命周期持久化下来，让同键重试拿到原结果，而不是新任务。
 *
 * 状态机（request_idempotency.status）：
 *
 *   creating ──上游受理──▶ accepted
 *      │                     │
 *      ├──明确未受理──────▶ not_accepted
 *      ├──结果未知────────▶ unknown ──后续核实──▶ accepted / not_accepted
 *      └──进程放弃（无任务行）▶ abandoned ──同键重试──▶ creating（重新占用）
 *
 * 关键不变量：
 *   1. 记录先于任务行创建；任务行（tasks.status='creating'）与记录里的 task_id
 *      在**同一个事务**里写入。因此「task_id 为空」可证明上游从未被调用过。
 *   2. 同键 + 不同参数指纹 → 409，绝不静默复用。
 *   3. 结果未知时同键重试只返回原状态，不重新创建上游任务。
 *   4. 不在进程内存里做任何去重：唯一性由数据库唯一索引保证。
 */

import { createHash, randomUUID } from "node:crypto";

import { env } from "../env.ts";
import { now } from "../db.ts";
import { execute, queryOne, transaction } from "../dal/index.ts";
import { ApiError } from "../http/context.ts";

export type RequestStatus = "creating" | "accepted" | "unknown" | "not_accepted" | "abandoned";

export interface RequestRecord {
  id: string;
  user_id: number;
  endpoint: string;
  idempotency_key: string;
  fingerprint: string;
  status: RequestStatus;
  acceptance: "accepted" | "not_accepted" | "unknown" | null;
  task_id: string | null;
  usage_record_id: number | null;
  provider_type: string | null;
  provider_task_id: string | null;
  attempts: number;
  response_status: number | null;
  response_code: string | null;
  last_error: string | null;
  unknown_reason: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
}

export type ClaimResult =
  /** 首次见到这个键：调用方继续走创建流程 */
  | { kind: "new"; record: RequestRecord }
  /** 已有结论：直接把原结果返回给客户端 */
  | { kind: "replay"; record: RequestRecord }
  /** 原请求仍在处理：不创建新任务 */
  | { kind: "in_progress"; record: RequestRecord }
  /** 同一个键配了不同参数 */
  | { kind: "conflict"; record: RequestRecord };

const KEY_PATTERN = /^[A-Za-z0-9._:+-]{8,255}$/;

/**
 * 校验并归一化 Idempotency-Key。
 *
 * 只允许可见 ASCII 的安全字符集：键会进 URL、日志与数据库唯一索引，
 * 放开任意字符会带来不可见字符碰撞、日志注入和索引膨胀。
 */
export function normalizeIdempotencyKey(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const value = String(raw).trim();
  if (!value) return null;
  if (value.length > env.idempotency.keyMaxLength) {
    throw new ApiError(400, "invalid_idempotency_key", `Idempotency-Key 不能超过 ${env.idempotency.keyMaxLength} 个字符`);
  }
  if (value.length < 8) {
    throw new ApiError(400, "invalid_idempotency_key", "Idempotency-Key 至少 8 个字符");
  }
  if (!KEY_PATTERN.test(value)) {
    throw new ApiError(400, "invalid_idempotency_key", "Idempotency-Key 只能包含字母、数字与 . _ : + -");
  }
  return value;
}

/** 请求指纹：对业务参数做规范化 JSON 后取 sha256，不保存原文 */
export function fingerprintOf(value: unknown): string {
  const canonical = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonical);
    if (input && typeof input === "object") {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(input as Record<string, unknown>).sort()) {
        out[key] = canonical((input as Record<string, unknown>)[key]);
      }
      return out;
    }
    return input;
  };
  return createHash("sha256").update(JSON.stringify(canonical(value ?? null))).digest("hex");
}

/**
 * 占用幂等键。
 *
 * 并发语义：依靠 `UNIQUE(user_id, endpoint, idempotency_key)`，
 * 两个实例同时到达时只有一个能插入，另一个读回已有记录。
 */
export async function claimRequest(input: {
  userId: number;
  endpoint: string;
  key: string;
  fingerprint: string;
}): Promise<ClaimResult> {
  const ts = now();

  return transaction(async (tx) => {
    const existing = await tx.queryOne<RequestRecord>(
      `SELECT * FROM request_idempotency WHERE user_id = ? AND endpoint = ? AND idempotency_key = ?`,
      [input.userId, input.endpoint, input.key],
      { lock: "update" },
    );

    if (!existing) {
      const id = `idem_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
      const inserted = await tx.execute(
        `INSERT INTO request_idempotency
           (id, user_id, endpoint, idempotency_key, fingerprint, status, attempts, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, 'creating', 1, ?, ?, ?)
         ON CONFLICT(user_id, endpoint, idempotency_key) DO NOTHING`,
        [
          id,
          input.userId,
          input.endpoint,
          input.key,
          input.fingerprint,
          ts,
          ts,
          ts + Math.max(1, env.idempotency.retentionDays) * 86400,
        ],
      );
      if (inserted.affectedRows === 1) {
        const record = await tx.queryOne<RequestRecord>(`SELECT * FROM request_idempotency WHERE id = ?`, [id]);
        return { kind: "new", record: record! };
      }
      // 并发插入失败：读回对手刚写入的那条，按已有记录处理
      const raced = await tx.queryOne<RequestRecord>(
        `SELECT * FROM request_idempotency WHERE user_id = ? AND endpoint = ? AND idempotency_key = ?`,
        [input.userId, input.endpoint, input.key],
      );
      return { kind: "replay", record: raced! };
    }

    if (existing.fingerprint !== input.fingerprint) {
      return { kind: "conflict", record: existing };
    }

    if (existing.status === "creating") {
      const staleBefore = ts - env.idempotency.claimTimeoutSeconds;
      if (existing.updated_at > staleBefore) return { kind: "in_progress", record: existing };

      if (existing.task_id) {
        // 进程在「已准入、未拿到上游结果」之间崩溃：任务行存在，上游是否受理未知。
        // 不能重新创建任务，只能把状态如实改成 unknown，交给补偿/人工核对。
        await tx.execute(
          `UPDATE request_idempotency
              SET status = 'unknown', acceptance = 'unknown', unknown_reason = 'claim_timeout_with_task', updated_at = ?
            WHERE id = ? AND status = 'creating'`,
          [ts, existing.id],
        );
        const updated = await tx.queryOne<RequestRecord>(`SELECT * FROM request_idempotency WHERE id = ?`, [existing.id]);
        return { kind: "replay", record: updated! };
      }

      // 没有任务行 = 上游从未被调用（两者在同一事务写入），可以安全地重新占用
      const reclaimed = await tx.execute(
        `UPDATE request_idempotency
            SET status = 'creating', attempts = attempts + 1, updated_at = ?
          WHERE id = ? AND status = 'creating' AND updated_at = ?`,
        [ts, existing.id, existing.updated_at],
      );
      if (reclaimed.affectedRows === 0) {
        const latest = await tx.queryOne<RequestRecord>(`SELECT * FROM request_idempotency WHERE id = ?`, [existing.id]);
        return { kind: "in_progress", record: latest ?? existing };
      }
      return { kind: "new", record: { ...existing, status: "creating", attempts: existing.attempts + 1, updated_at: ts } };
    }

    if (existing.status === "abandoned") {
      const reclaimed = await tx.execute(
        `UPDATE request_idempotency SET status = 'creating', attempts = attempts + 1, updated_at = ?
          WHERE id = ? AND status = 'abandoned'`,
        [ts, existing.id],
      );
      if (reclaimed.affectedRows === 1) {
        return { kind: "new", record: { ...existing, status: "creating", attempts: existing.attempts + 1, updated_at: ts } };
      }
      const latest = await tx.queryOne<RequestRecord>(`SELECT * FROM request_idempotency WHERE id = ?`, [existing.id]);
      return { kind: "in_progress", record: latest ?? existing };
    }

    return { kind: "replay", record: existing };
  });
}

/** 上游受理：写回任务与上游标识 */
export async function markAccepted(
  recordId: string,
  input: {
    taskId: string;
    providerType: string | null;
    providerTaskId: string | null;
    responseStatus: number;
  },
): Promise<void> {
  await execute(
    `UPDATE request_idempotency
        SET status = 'accepted', acceptance = 'accepted', task_id = ?, provider_type = ?,
            provider_task_id = ?, response_status = ?, response_code = NULL,
            last_error = NULL, unknown_reason = NULL, updated_at = ?
      WHERE id = ? AND status IN ('creating','unknown')`,
    [input.taskId, input.providerType, input.providerTaskId, input.responseStatus, now(), recordId],
  );
}

/** 明确未受理：记录原响应，同键重试返回同样的错误 */
export async function markNotAccepted(
  recordId: string,
  input: { taskId: string | null; code: string; httpStatus: number; detail: string },
): Promise<void> {
  await execute(
    `UPDATE request_idempotency
        SET status = 'not_accepted', acceptance = 'not_accepted', task_id = COALESCE(?, task_id),
            response_status = ?, response_code = ?, last_error = ?, updated_at = ?
      WHERE id = ? AND status IN ('creating','unknown')`,
    [input.taskId, input.httpStatus, input.code.slice(0, 80), input.detail.slice(0, 500), now(), recordId],
  );
}

/** 结果未知：保留记录，等补偿/人工核对 */
export async function markUnknown(
  recordId: string,
  input: { taskId: string | null; code: string; httpStatus: number | null; detail: string; reason: string },
): Promise<void> {
  await execute(
    `UPDATE request_idempotency
        SET status = 'unknown', acceptance = 'unknown', task_id = COALESCE(?, task_id),
            response_status = ?, response_code = ?, last_error = ?, unknown_reason = ?, updated_at = ?
      WHERE id = ? AND status = 'creating'`,
    [
      input.taskId,
      input.httpStatus,
      input.code.slice(0, 80),
      input.detail.slice(0, 500),
      input.reason.slice(0, 200),
      now(),
      recordId,
    ],
  );
}

/** 占用期间被本地拒绝（余额不足、名额已满）：释放键，允许同一个键修正后重试 */
export async function abandonRequest(recordId: string, reason: string): Promise<boolean> {
  const res = await execute(
    `UPDATE request_idempotency
        SET status = 'abandoned', response_code = ?, last_error = ?, updated_at = ?
      WHERE id = ? AND status = 'creating' AND task_id IS NULL`,
    [reason.slice(0, 80), reason.slice(0, 500), now(), recordId],
  );
  return res.affectedRows === 1;
}

/** 上游最终落定后（补偿/人工核实）把 unknown 收敛为确定的受理状态 */
export async function resolveUnknown(
  recordId: string,
  input: { acceptance: "accepted" | "not_accepted"; taskId?: string | null; providerTaskId?: string | null },
): Promise<boolean> {
  const res = await execute(
    `UPDATE request_idempotency
        SET status = ?, acceptance = ?, task_id = COALESCE(?, task_id),
            provider_task_id = COALESCE(?, provider_task_id), updated_at = ?
      WHERE id = ? AND status = 'unknown'`,
    [input.acceptance, input.acceptance, input.taskId ?? null, input.providerTaskId ?? null, now(), recordId],
  );
  return res.affectedRows === 1;
}

/**
 * 按任务 ID 收敛受理状态。
 *
 * 补偿链路（落库失败、崩溃回收）手里只有 taskId，没有幂等记录 ID；
 * 这里只更新已绑定该任务的记录，不会波及别的请求。
 */
export async function setAcceptanceByTaskId(
  taskId: string,
  acceptance: "accepted" | "not_accepted",
  providerTaskId?: string | null,
): Promise<boolean> {
  const res = await execute(
    `UPDATE request_idempotency
        SET status = ?, acceptance = ?, provider_task_id = COALESCE(?, provider_task_id),
            unknown_reason = NULL, updated_at = ?
      WHERE task_id = ? AND status IN ('creating','unknown')`,
    [acceptance, acceptance, providerTaskId ?? null, now(), taskId],
  );
  return res.affectedRows === 1;
}

/** 按任务 ID 把请求记录标记为「结果未知」（补偿链路使用） */
export async function markUnknownByTaskId(
  taskId: string,
  input: { code: string; detail: string; reason: string },
): Promise<boolean> {
  const res = await execute(
    `UPDATE request_idempotency
        SET status = 'unknown', acceptance = 'unknown', response_code = ?, last_error = ?,
            unknown_reason = ?, updated_at = ?
      WHERE task_id = ? AND status = 'creating'`,
    [input.code.slice(0, 80), input.detail.slice(0, 500), input.reason.slice(0, 200), now(), taskId],
  );
  return res.affectedRows === 1;
}

export async function getRequest(
  userId: number,
  endpoint: string,
  key: string,
): Promise<RequestRecord | undefined> {
  return queryOne<RequestRecord>(
    `SELECT * FROM request_idempotency WHERE user_id = ? AND endpoint = ? AND idempotency_key = ?`,
    [userId, endpoint, key],
  );
}

export async function getRequestById(id: string): Promise<RequestRecord | undefined> {
  return queryOne<RequestRecord>(`SELECT * FROM request_idempotency WHERE id = ?`, [id]);
}

/** 按任务 ID 找幂等记录（补偿链路/管理端排查用） */
export async function getRequestByTaskId(taskId: string): Promise<RequestRecord | undefined> {
  return queryOne<RequestRecord>(
    `SELECT * FROM request_idempotency WHERE task_id = ? ORDER BY created_at DESC LIMIT 1`,
    [taskId],
  );
}
