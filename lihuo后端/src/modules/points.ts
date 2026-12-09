import type { FastifyInstance } from "fastify";

import { ApiError, asInt, asObject, asString, ok, requireAdmin, requireUser } from "../http/context.ts";
import { now } from "../db.ts";
import { liveAdminSession } from "../core/admin-login-factor.ts";
import { audit } from "../core/audit.ts";
import { execute, insertReturningId, queryAll, queryOne, transaction } from "../dal/index.ts";

/**
 * 积分系统：独立于「额度（人民币分）」的虚拟点数。
 *
 * 设计取舍：
 * - 积分是平台内部的激励/权益点数，不与真实货币挂钩，也不参与生成计费（生成仍按额度扣费）。
 * - 余额永远由流水推导，任何入账/扣减都必须写 `point_transactions`，禁止直接改余额。
 * - 与 `billing.credit` 对称：必填原因、支持幂等单号、扣减不允许为负。
 */

export interface PointInput {
  userId: number;
  amount: number;
  kind: "grant" | "recharge" | "task" | "reward" | "redeem" | "adjust" | "revoke";
  reason: string;
  operatorId?: number | null;
  refId?: string | null;
}

/** 入账 / 扣减积分：余额只能由流水推导，扣减不允许为负 */
export async function awardPoints(input: PointInput): Promise<{ balance: number; transactionId: number }> {
  if (!Number.isInteger(input.amount) || input.amount === 0) throw new ApiError(400, "invalid_amount", "积分必须是正整数或负整数（不能为 0）");
  if (!input.reason.trim()) throw new ApiError(400, "reason_required", "必须填写原因");

  return transaction(async (db) => {
    const ts = now();
    // 与 billing.credit 同理：原子增量，避免并发发放/扣减互相覆盖。
    const moved =
      input.amount > 0
        ? await db.execute(`UPDATE users SET points = points + ?, updated_at = ? WHERE id = ?`, [
            input.amount,
            ts,
            input.userId,
          ])
        : await db.execute(`UPDATE users SET points = points + ?, updated_at = ? WHERE id = ? AND points >= ?`, [
            input.amount,
            ts,
            input.userId,
            -input.amount,
          ]);

    if (moved.affectedRows === 0) {
      const exists = await db.queryOne<{ id: number }>(`SELECT id FROM users WHERE id = ?`, [input.userId]);
      if (!exists) throw new ApiError(404, "user_not_found", "用户不存在");
      throw new ApiError(400, "insufficient_points", "扣减后积分不能为负");
    }

    const balanceAfter = Number(
      (await db.queryOne<{ points: number }>(`SELECT points FROM users WHERE id = ?`, [input.userId]))?.points ?? 0,
    );

    let transactionId = 0;
    try {
      transactionId = await db.insertReturningId(
        `INSERT INTO point_transactions (user_id, kind, amount, balance_after, operator_id, reason, ref_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.userId,
          input.kind,
          input.amount,
          balanceAfter,
          input.operatorId ?? null,
          input.reason.trim().slice(0, 200),
          input.refId ?? null,
          now(),
        ],
      );
    } catch (err) {
      if (/UNIQUE|duplicate key/i.test(String((err as Error).message))) {
        throw new ApiError(409, "duplicate_ref", "该单号已入账");
      }
      throw err;
    }

    return { balance: balanceAfter, transactionId };
  });
}

export async function pointBalance(userId: number): Promise<number> {
  return Number((await queryOne<{ points: number }>(`SELECT points FROM users WHERE id = ?`, [userId]))?.points ?? 0);
}

export interface PointLedgerRow {
  id: number;
  user_id: number;
  kind: string;
  amount: number;
  balance_after: number;
  operator_id: number | null;
  reason: string;
  ref_id: string | null;
  created_at: number;
}

export async function listPointLedger(userId: number, limit: number, offset: number): Promise<{ items: PointLedgerRow[]; total: number }> {
  const items = await queryAll<PointLedgerRow>(
    `SELECT id, user_id, kind, amount, balance_after, operator_id, reason, ref_id, created_at
     FROM point_transactions WHERE user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?`,
    [userId, limit, offset],
  );
  const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM point_transactions WHERE user_id = ?`, [userId]);
  return { items, total: Number(total?.n ?? 0) };
}

export default async function pointRoutes(app: FastifyInstance): Promise<void> {
  /** 我的积分：余额 + 流水 */
  app.get("/api/me/points", { preHandler: requireUser }, async (req, reply) => {
    const userId = req.user!.id;
    const balance = await pointBalance(userId);
    return ok(reply, { balance });
  });

  app.get("/api/me/point-ledger", { preHandler: requireUser }, async (req, reply) => {
    const userId = req.user!.id;
    const limit = Math.min(100, Number((req.query as Record<string, unknown>).limit ?? 20) || 20);
    const offset = Math.max(0, Number((req.query as Record<string, unknown>).offset ?? 0) || 0);
    const { items, total } = await listPointLedger(userId, limit, offset);
    return ok(reply, { items, total, limit, offset });
  });

  /** 管理端：给用户调积分（唯一入口，必须写流水） */
  app.post("/api/admin/users/:id/points", { preHandler: requireAdmin }, async (req, reply) => {
    const params = req.params as Record<string, string>;
    const userId = asInt(params.id, "用户 ID");
    const body = asObject(req.body);
    const amount = asInt(body.amount, "变动积分");
    const reason = asString(body.reason, "原因", { max: 200 });
    const kind = asString(body.kind ?? "adjust", "类型", { max: 32 }) as PointInput["kind"];
    const refId = body.refId ? asString(body.refId, "单号", { max: 64 }) : undefined;

    const result = await transaction(async db => {
      await liveAdminSession(db, req);
      const result = await awardPoints({ userId, amount, kind, reason, operatorId: req.user!.id, refId });
      await audit(req, "user.points.adjust", `user:${userId}`, { amount, kind, transactionId: result.transactionId });
      return result;
    });
    return ok(reply, result);
  });

  /** 管理端：某用户的积分流水 */
  app.get("/api/admin/users/:id/point-ledger", { preHandler: requireAdmin }, async (req, reply) => {
    const params = req.params as Record<string, string>;
    const userId = asInt(params.id, "用户 ID");
    const limit = Math.min(100, Number((req.query as Record<string, unknown>).limit ?? 50) || 50);
    const offset = Math.max(0, Number((req.query as Record<string, unknown>).offset ?? 0) || 0);
    const { items, total } = await listPointLedger(userId, limit, offset);
    return ok(reply, { items, total, limit, offset });
  });
}
