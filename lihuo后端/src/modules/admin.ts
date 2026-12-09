import { liveAdminSession } from "../core/admin-login-factor.ts";
import type { FastifyInstance } from "fastify";

import { env } from "../env.ts";
import { now, parseJson } from "../db.ts";
import { execute, insertReturningId, queryAll, queryOne, transaction } from "../dal/index.ts";
import { audit } from "../core/audit.ts";
import { hashPassword, validatePassword, validateUsername } from "../core/password.ts";
import { revokeAllSessions } from "../core/session.ts";
import { credit, listUsage, refundReviewed, settleReviewed } from "./billing.ts";
import {
  capabilityLevel,
  latestVerification,
  recordVerification,
  VIDEO_IDEMPOTENT_CREATE,
} from "../core/channel/capabilities.ts";
import {
  CAPABILITY_LABELS,
  contractMatrix,
  createErrorRule,
  hasVerifiedRejectionRules,
  listErrorRules,
  ruleSummary,
  verifyErrorRule,
  type CapabilityId,
  type RuleSemantics,
  type RuleScope,
} from "../core/provider-contract.ts";
import { PROVIDER_TYPES } from "../core/channel/types.ts";
import { ApiError, asInt, asObject, asString, ok, pageOf, requireAdmin } from "../http/context.ts";

/** 审计日志筛选：操作类型精确匹配，关键词对操作者/目标/详情做 LIKE，% _ 转义防注入与误匹配。 */
export function buildAuditWhere(query: Record<string, unknown>): { whereSql: string; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  const action = String(query.action ?? "").trim();
  if (action) {
    where.push("action = ?");
    params.push(action);
  }
  const keyword = String(query.keyword ?? "").trim().slice(0, 60);
  if (keyword) {
    const escaped = keyword.replace(/[\%_]/g, (c) => "\\" + c);
    where.push("(username LIKE ? ESCAPE '\\' OR target LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\')");
    const like = `%${escaped}%`;
    params.push(like, like, like);
  }
  return { whereSql: where.length ? `WHERE ${where.join(" AND ")}` : "", params };
}


interface AdminUserRow {
  id: number;
  username: string;
  role: string;
  status: string;
  quota_cents: number;
  points: number;
  display_name: string | null;
  email: string | null;
  created_at: number;
  last_login_at: number | null;
}

/**
 * 复核队列统计（Phase 5.3I）。
 *
 * 只用 unix 秒做数值比较，不依赖 SQLite/PG 各自的日期函数，两个驱动结果一致。
 * 所有金额都用 Number() 归一：PG 的 SUM(BIGINT) 返回 numeric（字符串）。
 */
async function reviewStats(ts: number, windowHours: number) {
  const windowStart = ts - Math.max(1, windowHours) * 3600;

  const pendingRow = await queryOne<{ n: number; oldest: number | null }>(
    `SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM usage_records WHERE status = 'review'`,
  );
  const pending = Number(pendingRow?.n ?? 0);
  const oldest = pendingRow?.oldest === null || pendingRow?.oldest === undefined ? null : Number(pendingRow.oldest);

  const byReason = await queryAll<{ reason: string | null; n: number }>(
    `SELECT review_reason AS reason, COUNT(*) AS n
       FROM usage_records WHERE status = 'review'
      GROUP BY review_reason ORDER BY n DESC`,
  );
  const byChannel = await queryAll<{ channel_id: string | null; n: number }>(
    `SELECT channel_id, COUNT(*) AS n
       FROM usage_records WHERE status = 'review'
      GROUP BY channel_id ORDER BY n DESC`,
  );
  const byChannelRecent = await queryAll<{ channel_id: string | null; n: number }>(
    `SELECT channel_id, COUNT(*) AS n
       FROM usage_records WHERE status = 'review' AND created_at >= ?
      GROUP BY channel_id ORDER BY n DESC`,
    [windowStart],
  );

  // 累计口径：超过 N 小时的记录数（含更久的）
  const buckets = env.review.ageBucketsHours;
  const bucketCols = buckets.map((_, i) => `SUM(CASE WHEN created_at <= ? THEN 1 ELSE 0 END) AS b${i}`).join(", ");
  const bucketRow = await queryOne<Record<string, unknown>>(
    `SELECT ${bucketCols} FROM usage_records WHERE status = 'review'`,
    buckets.map((hours) => ts - hours * 3600),
  );

  const handled = await queryOne<Record<string, unknown>>(
    `SELECT
       SUM(CASE WHEN status = 'settled' AND reviewed_at IS NOT NULL THEN 1 ELSE 0 END) AS settled_count,
       SUM(CASE WHEN status = 'refunded' AND reviewed_at IS NOT NULL THEN 1 ELSE 0 END) AS refunded_count,
       SUM(CASE WHEN status = 'settled' AND reviewed_at IS NOT NULL THEN cost_cents ELSE 0 END) AS settled_cents,
       SUM(CASE WHEN status = 'refunded' AND reviewed_at IS NOT NULL THEN reserved_cents ELSE 0 END) AS refunded_cents,
       -- 进入过 review 但缺少 reviewed_at 的历史记录：金额汇总无法归因，单独计数
       SUM(CASE WHEN status IN ('settled','refunded') AND reviewed_at IS NULL AND review_reason IS NOT NULL THEN 1 ELSE 0 END) AS unattributed_count
     FROM usage_records`,
  );

  const windowRow = await queryOne<Record<string, unknown>>(
    `SELECT
       SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS created_count,
       SUM(CASE WHEN reviewed_at IS NOT NULL AND reviewed_at >= ? AND status = 'settled' THEN 1 ELSE 0 END) AS settled_count,
       SUM(CASE WHEN reviewed_at IS NOT NULL AND reviewed_at >= ? AND status = 'refunded' THEN 1 ELSE 0 END) AS refunded_count
     FROM usage_records`,
    [windowStart, windowStart, windowStart],
  );

  const maxWaitSeconds = oldest === null ? 0 : Math.max(0, ts - oldest);

  return {
    generatedAt: ts,
    windowHours,
    pending,
    byStatus: {
      review: pending,
      settled: Number(handled?.settled_count ?? 0),
      refunded: Number(handled?.refunded_count ?? 0),
    },
    byReason: byReason.map((row) => ({ reason: row.reason ?? "unknown", count: Number(row.n) })),
    byChannel: byChannel.map((row) => ({ channelId: row.channel_id ?? null, count: Number(row.n) })),
    byChannelRecent: byChannelRecent.map((row) => ({ channelId: row.channel_id ?? null, count: Number(row.n) })),
    ageBuckets: buckets.map((hours, i) => ({ overHours: hours, count: Number(bucketRow?.[`b${i}`] ?? 0) })),
    oldestPendingAt: oldest,
    maxWaitSeconds,
    handled: {
      settled: Number(handled?.settled_count ?? 0),
      refunded: Number(handled?.refunded_count ?? 0),
      settledAmountCents: Number(handled?.settled_cents ?? 0),
      refundedAmountCents: Number(handled?.refunded_cents ?? 0),
      /** 历史遗留：进过 review、已处理但没有 reviewed_at，金额无法归因 */
      unattributed: Number(handled?.unattributed_count ?? 0),
    },
    window: {
      created: Number(windowRow?.created_count ?? 0),
      settled: Number(windowRow?.settled_count ?? 0),
      refunded: Number(windowRow?.refunded_count ?? 0),
    },
  };
}

export default async function adminRoutes(app: FastifyInstance): Promise<void> {
  /* ------------------------------ 用户 ------------------------------ */

  app.get("/api/admin/users", { preHandler: requireAdmin }, async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const { limit, offset, page } = pageOf(query, 20, 100);
    const q = String(query.q ?? "").trim();
    const status = String(query.status ?? "").trim();

    const clauses: string[] = [];
    const params: unknown[] = [];
    if (q) {
      clauses.push("(LOWER(username) LIKE ? OR LOWER(email) LIKE ? OR CAST(id AS TEXT) LIKE ?)");
      params.push(...Array(3).fill(`%${q.toLowerCase()}%`));
    }
    if (status === "active" || status === "banned") {
      clauses.push("status = ?");
      params.push(status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";

    const items = await queryAll<AdminUserRow>(
      `SELECT id, username, role, status, quota_cents, points, display_name, email, created_at, last_login_at
       FROM users ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM users ${where}`, params);

    return ok(reply, {
      items: items.map((row) => ({
        id: row.id,
        username: row.username,
        role: row.role,
        status: row.status,
        quotaCents: row.quota_cents,
        points: row.points,
        displayName: row.display_name,
        email: row.email,
        createdAt: row.created_at,
        lastLoginAt: row.last_login_at,
      })),
      total: Number(total?.n ?? 0),
      page,
      limit,
    });
  });

  app.post("/api/admin/users", { preHandler: requireAdmin }, async (req, reply) => {
    const body = asObject(req.body);
    const username = asString(body.username, "用户名", { max: 32 }).trim();
    const password = asString(body.password, "密码", { max: 128 });
    const role = String(body.role ?? "user");

    const uErr = validateUsername(username);
    if (uErr) throw new ApiError(400, "invalid_username", uErr);
    const pErr = validatePassword(password);
    if (pErr) throw new ApiError(400, "weak_password", pErr);
    if (!["admin", "user"].includes(role)) throw new ApiError(400, "invalid_role", "角色只能是 admin 或 user");
    if (await queryOne(`SELECT id FROM users WHERE username = ?`, [username])) {
      throw new ApiError(409, "username_taken", "用户名已被占用");
    }

    const { newUserId, quota } = await transaction(async db => {
      await liveAdminSession(db, req);
      const ts = now();
      const newUserId = await db.insertReturningId(
        `INSERT INTO users (username, password_hash, role, status, quota_cents, created_at, updated_at)
         VALUES (?, ?, ?, 'active', 0, ?, ?)`,
        [username, hashPassword(password), role, ts, ts],
      );

      const quota = body.quotaCents === undefined ? 0 : asInt(body.quotaCents, "quotaCents", { min: 0 });
      if (quota > 0) {
        await credit({
          userId: newUserId,
          amountCents: quota,
          kind: "grant",
          reason: "管理员创建账号时赠送",
          operatorId: req.user!.id,
        });
      }

      await audit(req, "user.create", `user:${newUserId}`, { username, role, quotaCents: quota });
      return { newUserId, quota };
    });
    return ok(reply, { id: newUserId, username, role, quotaCents: quota }, 201);
  });

  app.patch("/api/admin/users/:id", { preHandler: requireAdmin }, async (req, reply) => {
    const id = asInt((req.params as { id: string }).id, "id", { min: 1 });
    const body = asObject(req.body);

    // 直接改余额会绕过流水，事后无法对账；一律走 /credit
    if (body.quotaCents !== undefined) {
      throw new ApiError(400, "use_credit_endpoint", "请改用 POST /api/admin/users/:id/credit 调整额度，并填写原因");
    }

    const changed = await transaction(async db => {
      await liveAdminSession(db, req);
      const target = await db.queryOne<{ id: number; role: string; status: string; username: string }>(
        `SELECT id, role, status, username FROM users WHERE id = ?`,
        [id], { lock: "update" },
      );
      if (!target) throw new ApiError(404, "user_not_found", "用户不存在");

      const sets: string[] = [];
      const values: unknown[] = [];
      const changed: Record<string, unknown> = {};

      if (body.status !== undefined) {
        const status = String(body.status);
        if (!["active", "banned"].includes(status)) throw new ApiError(400, "invalid_status", "状态只能是 active 或 banned");
        if (id === req.user!.id && status === "banned") throw new ApiError(400, "self_ban", "不能封禁自己");
        sets.push("status = ?");
        values.push(status);
        changed.status = { from: target.status, to: status };
      }

      if (body.role !== undefined) {
        const role = String(body.role);
        if (!["admin", "user"].includes(role)) throw new ApiError(400, "invalid_role", "角色只能是 admin 或 user");
        if (id === req.user!.id && role !== "admin") throw new ApiError(400, "self_demote", "不能降级自己的管理员角色");
        sets.push("role = ?");
        values.push(role);
        changed.role = { from: target.role, to: role };
      }

      if (body.password !== undefined) {
        const password = asString(body.password, "密码", { max: 128 });
        const pErr = validatePassword(password);
        if (pErr) throw new ApiError(400, "weak_password", pErr);
        sets.push("password_hash = ?");
        values.push(hashPassword(password));
        changed.passwordReset = true;
      }

      if (sets.length === 0) throw new ApiError(400, "no_changes", "没有需要更新的字段");
      sets.push("updated_at = ?");
      values.push(now(), id);
      await db.execute(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`, values);
      if (body.status === "banned" || (body.role !== undefined && body.role !== target.role) || changed.passwordReset) {
        await revokeAllSessions(id);
      }
      return changed;
    });
    await audit(req, "user.update", `user:${id}`, changed);
    return ok(reply, { id, changed });
  });

  /** 调额度：唯一入口，必须写原因与流水 */
  app.post("/api/admin/users/:id/credit", { preHandler: requireAdmin }, async (req, reply) => {
    const id = asInt((req.params as { id: string }).id, "id", { min: 1 });
    const body = asObject(req.body);
    const amountCents = asInt(body.amountCents, "amountCents", { min: -100_000_000, max: 100_000_000 });
    const reason = asString(body.reason, "原因", { max: 200 });
    const kindRaw = String(body.kind ?? "grant");
    const kind = (["grant", "recharge", "redeem", "refund", "adjust"].includes(kindRaw) ? kindRaw : "grant") as
      | "grant"
      | "recharge"
      | "redeem"
      | "refund"
      | "adjust";

    const result = await transaction(async db => {
      await liveAdminSession(db, req);
      const result = await credit({
        userId: id,
        amountCents,
        kind,
        reason,
        operatorId: req.user!.id,
        refId: body.refId ? asString(body.refId, "refId", { max: 100 }) : null,
      });

      await audit(req, "user.credit", `user:${id}`, { amountCents, kind, reason, balanceAfter: result.balanceCents });
      return result;
    });
    return ok(reply, result);
  });

  /* ------------------------------ 账务与审计 ------------------------------ */

  app.get("/api/admin/usage", { preHandler: requireAdmin }, async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const { limit, offset, page } = pageOf(query, 50, 200);
    const userId = query.userId === undefined ? null : asInt(query.userId, "userId", { min: 1 });
    const keyword = typeof query.q === "string" ? query.q.trim() : "";
    const { items, total } = await listUsage(userId, limit, offset, keyword);
    return ok(reply, { items, total, page, limit });
  });

  app.get("/api/admin/audit-logs", { preHandler: requireAdmin }, async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const { limit, offset, page } = pageOf(query, 50, 200);
    const { whereSql, params } = buildAuditWhere(query);
    const items = await queryAll(
      `SELECT id, user_id, username, action, target, detail, ip, created_at
       FROM audit_logs ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_logs ${whereSql}`, params);
    return ok(reply, { items, total: Number(total?.n ?? 0), page, limit });
  });

  app.get("/api/admin/stats", { preHandler: requireAdmin }, async (_req, reply) => {
    const users = await queryOne<{ total: number; active: number }>(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'active' AND deleted_at IS NULL THEN 1 ELSE 0 END) AS active FROM users`,
    );
    const offset = 8 * 3600;
    const dayStart = Math.floor((now() + offset) / 86400) * 86400 - offset;
    const [today, settled] = await Promise.all([
      queryOne<{ calls: number; failed: number }>(`SELECT COUNT(*) AS calls, SUM(CASE WHEN status = 'refunded' THEN 1 ELSE 0 END) AS failed FROM usage_records WHERE created_at >= ? AND created_at < ?`, [dayStart, dayStart + 86400]),
      queryOne<{ cost: number | null }>(`SELECT SUM(cost_cents) AS cost FROM usage_records WHERE status = 'settled' AND settled_at >= ? AND settled_at < ?`, [dayStart, dayStart + 86400]),
    ]);
    const balance = await queryOne<{ total: number | null }>(`SELECT SUM(quota_cents) AS total FROM users`);
    const tasks = await queryOne<{ running: number; failed: number }>(
      `SELECT SUM(CASE WHEN status IN ('queued','running') THEN 1 ELSE 0 END) AS running,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed FROM tasks WHERE type <> 'local_bridge'`,
    );

    return ok(reply, {
      users: { total: Number(users?.total ?? 0), active: Number(users?.active ?? 0) },
      today: { calls: Number(today?.calls ?? 0), costCents: Number(settled?.cost ?? 0), refunded: Number(today?.failed ?? 0) },
      balanceCents: Number(balance?.total ?? 0),
      tasks: { running: Number(tasks?.running ?? 0), failed: Number(tasks?.failed ?? 0) },
    });
  });

  /* ------------------------------ 预扣人工复核 ------------------------------ */

  /**
   * 待人工处理的预扣（以及人工处理过的历史）。
   *
   * 只暴露「经过 review 流程」的记录：
   * - status=review：待处理；
   * - status=settled/refunded 且 reviewed_at 非空：人工处理过的；
   * - all：两者合并。
   * 普通用户没有任何入口能读到别人的记录（全路由 requireAdmin）。
   */
  app.get("/api/admin/usage-reviews", { preHandler: requireAdmin }, async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const { limit, offset, page } = pageOf(query, 20, 100);
    const status = String(query.status ?? "review").trim();
    const userId = query.userId === undefined || query.userId === "" ? null : asInt(query.userId, "用户 ID", { min: 1 });
    const taskId = query.taskId ? asString(query.taskId, "任务 ID", { max: 64 }) : null;
    const from = query.from === undefined || query.from === "" ? null : asInt(query.from, "起始时间", { min: 0 });
    const to = query.to === undefined || query.to === "" ? null : asInt(query.to, "结束时间", { min: 0 });
    // Phase 5.3I：按 review 原因与渠道筛选，便于运营按来源分派
    const reason = query.reason ? asString(query.reason, "复核原因", { max: 120 }) : null;
    const channelId = query.channelId ? asString(query.channelId, "渠道 ID", { max: 64 }) : null;

    const clauses: string[] = [];
    const params: unknown[] = [];
    if (status === "review") {
      clauses.push("u.status = 'review'");
    } else if (status === "settled") {
      clauses.push("u.status = 'settled' AND u.reviewed_at IS NOT NULL");
    } else if (status === "refunded") {
      clauses.push("u.status = 'refunded' AND u.reviewed_at IS NOT NULL");
    } else if (status === "all") {
      clauses.push("(u.status = 'review' OR u.reviewed_at IS NOT NULL)");
    } else {
      throw new ApiError(400, "invalid_status", "status 只能是 review / settled / refunded / all");
    }
    if (userId !== null) {
      clauses.push("u.user_id = ?");
      params.push(userId);
    }
    if (taskId) {
      clauses.push("t.id = ?");
      params.push(taskId);
    }
    if (from !== null) {
      clauses.push("u.created_at >= ?");
      params.push(from);
    }
    if (to !== null) {
      clauses.push("u.created_at <= ?");
      params.push(to);
    }
    if (reason) {
      clauses.push("u.review_reason LIKE ?");
      params.push(`%${reason}%`);
    }
    if (channelId) {
      clauses.push("u.channel_id = ?");
      params.push(channelId);
    }
    const where = `WHERE ${clauses.join(" AND ")}`;

    const baseFrom = `FROM usage_records u
      LEFT JOIN users us ON us.id = u.user_id
      LEFT JOIN tasks t ON t.id = (
        SELECT id FROM tasks WHERE usage_record_id = u.id ORDER BY created_at DESC LIMIT 1
      )`;

    const items = await queryAll<Record<string, unknown>>(
      `SELECT u.id, u.user_id, us.username, u.model, u.endpoint, u.status,
              u.reserved_cents, u.cost_cents, u.review_reason, u.review_note,
              u.reviewed_at, u.reviewed_by, u.created_at, u.settled_at, u.error, u.channel_id,
              t.id AS task_id, t.status AS task_status
       ${baseFrom} ${where}
       ORDER BY u.id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n ${baseFrom} ${where}`, params);

    return ok(reply, {
      items: items.map((row) => ({
        id: row.id,
        userId: row.user_id,
        username: row.username ?? null,
        model: row.model,
        endpoint: row.endpoint,
        status: row.status,
        reservedCents: Number(row.reserved_cents ?? 0),
        costCents: Number(row.cost_cents ?? 0),
        reviewReason: row.review_reason ?? null,
        reviewNote: row.review_note ?? null,
        reviewedAt: row.reviewed_at ?? null,
        reviewedBy: row.reviewed_by ?? null,
        error: row.error ?? null,
        channelId: row.channel_id ?? null,
        taskId: row.task_id ?? null,
        taskStatus: row.task_status ?? null,
        createdAt: row.created_at,
        settledAt: row.settled_at ?? null,
      })),
      total: Number(total?.n ?? 0),
      page,
      limit,
    });
  });

  /** 单条详情：预扣 + 关联任务 + 审计记录 */
  app.get("/api/admin/usage-reviews/:id", { preHandler: requireAdmin }, async (req, reply) => {
    const params = req.params as Record<string, string>;
    const id = asInt(params.id, "记录 ID", { min: 1 });

    const record = await queryOne<Record<string, unknown>>(
      `SELECT u.*, us.username
         FROM usage_records u LEFT JOIN users us ON us.id = u.user_id
        WHERE u.id = ?`,
      [id],
    );
    if (!record) throw new ApiError(404, "record_not_found", "预扣记录不存在");

    const task = await queryOne<Record<string, unknown>>(
      `SELECT id, status, error_code, provider_task_id, provider_request_id, channel_id, provider_model,
              attempts, lease_until, lease_heartbeat_at, created_at, finished_at
         FROM tasks WHERE usage_record_id = ? ORDER BY created_at DESC LIMIT 1`,
      [id],
    );
    const audits = await queryAll<Record<string, unknown>>(
      `SELECT id, user_id, username, action, target, detail, ip, created_at
         FROM audit_logs WHERE target = ? ORDER BY id DESC LIMIT 50`,
      [`usage:${id}`],
    );

    return ok(reply, {
      record: {
        id: record.id,
        userId: record.user_id,
        username: record.username ?? null,
        model: record.model,
        endpoint: record.endpoint,
        status: record.status,
        reservedCents: Number(record.reserved_cents ?? 0),
        costCents: Number(record.cost_cents ?? 0),
        promptTokens: Number(record.prompt_tokens ?? 0),
        completionTokens: Number(record.completion_tokens ?? 0),
        gatewayRequestId: record.gateway_request_id ?? null,
        channelId: record.channel_id ?? null,
        providerModel: record.provider_model ?? null,
        upstreamCostMicros: Number(record.upstream_cost_micros ?? 0),
        idempotencyKey: record.idempotency_key ?? null,
        error: record.error ?? null,
        reviewReason: record.review_reason ?? null,
        reviewNote: record.review_note ?? null,
        reviewedAt: record.reviewed_at ?? null,
        reviewedBy: record.reviewed_by ?? null,
        createdAt: record.created_at,
        settledAt: record.settled_at ?? null,
      },
      task: task
        ? {
            id: task.id,
            status: task.status,
            errorCode: task.error_code ?? null,
            providerTaskId: task.provider_task_id ?? null,
            providerRequestId: task.provider_request_id ?? null,
            channelId: task.channel_id ?? null,
            providerModel: task.provider_model ?? null,
            attempts: Number(task.attempts ?? 0),
            leaseUntil: task.lease_until ?? null,
            leaseHeartbeatAt: task.lease_heartbeat_at ?? null,
            createdAt: task.created_at,
            finishedAt: task.finished_at ?? null,
          }
        : null,
      audits: audits.map((row) => ({
        id: row.id,
        userId: row.user_id,
        username: row.username,
        action: row.action,
        detail: row.detail,
        ip: row.ip,
        createdAt: row.created_at,
      })),
    });
  });

  /** 人工结算：必须显式给出实际费用与原因，不允许默认等于预扣 */
  app.post("/api/admin/usage-reviews/:id/settle", { preHandler: requireAdmin }, async (req, reply) => {
    const params = req.params as Record<string, string>;
    const id = asInt(params.id, "记录 ID", { min: 1 });
    const body = asObject(req.body);
    const costCents = asInt(body.costCents, "结算金额（分）", { min: 0, max: 100_000_000 });
    const note = asString(body.note, "处理原因", { max: 200 });

    const result = await transaction(async db => {
      await liveAdminSession(db, req);
      const result = await settleReviewed(id, { costCents, note, operatorId: req.user!.id });
      await audit(req, "billing.review.settle", `usage:${id}`, {
        from: "review",
        to: "settled",
        reservedCents: result.reservedCents,
        costCents: result.costCents,
        refundedCents: result.refundedCents,
        chargedExtraCents: result.chargedExtraCents,
        balanceAfter: result.balanceCents,
        note,
      });
      return result;
    });
    return ok(reply, result);
  });

  /** 人工退款：全额退回预扣 */
  app.post("/api/admin/usage-reviews/:id/refund", { preHandler: requireAdmin }, async (req, reply) => {
    const params = req.params as Record<string, string>;
    const id = asInt(params.id, "记录 ID", { min: 1 });
    const body = asObject(req.body);
    const note = asString(body.note, "处理原因", { max: 200 });

    const result = await transaction(async db => {
      await liveAdminSession(db, req);
      const result = await refundReviewed(id, { note, operatorId: req.user!.id });
      await audit(req, "billing.review.refund", `usage:${id}`, {
        from: "review",
        to: "refunded",
        refundedCents: result.refundedCents,
        balanceAfter: result.balanceCents,
        note,
      });
      return result;
    });
    return ok(reply, result);
  });

  /**
   * 上游补偿记录（Phase 5.3H）：只读。
   *
   * 这里是「上游到底做没做」的唯一事实来源：核对器把每次观察到的上游状态写进
   * provider_result，管理员据此在 usage-reviews 里结算或退款。
   * 不提供写接口 —— 补偿状态只能由核对器/业务链路推进，避免人工改坏核对进度。
   */
  app.get("/api/admin/task-compensations", { preHandler: requireAdmin }, async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const { limit, offset, page } = pageOf(query, 20, 100);
    const status = query.status === undefined || query.status === "" ? null : String(query.status).trim();
    const kind = query.kind === undefined || query.kind === "" ? null : String(query.kind).trim();

    const allowedStatus = ["pending", "checking", "needs_attention", "resolved", "exhausted"];
    const allowedKind = ["create_unknown", "persist_unconfirmed", "cancel_unconfirmed"];
    if (status && !allowedStatus.includes(status)) {
      throw new ApiError(400, "invalid_status", `status 只能是 ${allowedStatus.join(" / ")}`);
    }
    if (kind && !allowedKind.includes(kind)) {
      throw new ApiError(400, "invalid_kind", `kind 只能是 ${allowedKind.join(" / ")}`);
    }

    const clauses: string[] = [];
    const params: unknown[] = [];
    if (status) {
      clauses.push("status = ?");
      params.push(status);
    }
    if (kind) {
      clauses.push("kind = ?");
      params.push(kind);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";

    const rows = await queryAll<Record<string, unknown>>(
      `SELECT * FROM task_compensations ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM task_compensations ${where}`, params);

    return ok(reply, {
      items: rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        status: row.status,
        userId: row.user_id,
        usageRecordId: row.usage_record_id,
        taskId: row.task_id,
        model: row.model,
        providerType: row.provider_type,
        channelId: row.channel_id,
        providerModel: row.provider_model,
        providerTaskId: row.provider_task_id,
        providerRequestId: row.provider_request_id,
        idempotencyKey: row.idempotency_key,
        attempts: Number(row.attempts ?? 0),
        lastError: row.last_error,
        providerResult: parseJson<Record<string, unknown> | null>(String(row.provider_result ?? ""), null),
        nextCheckAt: row.next_check_at,
        leaseOwner: row.lease_owner,
        leaseUntil: row.lease_until,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        resolvedAt: row.resolved_at,
      })),
      total: Number(total?.n ?? 0),
      page,
      limit,
    });
  });

  /* ------------------------------ Review 运营统计（Phase 5.3I） ------------------------------ */

  /**
   * 复核队列统计：给后台看板与监控轮询用。
   *
   * 口径说明（与运营对齐时必须一致）：
   * - `ageBuckets` 是**累计**口径：`overHours=24` 表示「等待超过 24 小时」，
   *   包含超过 72 小时的记录；
   * - `maxWaitSeconds` 只统计仍在 `review` 的记录；
   * - 已处理金额取 `reviewed_at IS NOT NULL` 的记录，自动退款不计入。
   */
  app.get("/api/admin/usage-reviews/stats", { preHandler: requireAdmin }, async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const windowHours = query.windowHours === undefined ? 24 : asInt(query.windowHours, "统计窗口（小时）", { min: 1, max: 720 });
    return ok(reply, await reviewStats(now(), windowHours));
  });

  /** 每日汇总：供后台定时拉取或监控系统生成日报 */
  app.get("/api/admin/usage-reviews/daily", { preHandler: requireAdmin }, async (req, reply) => {
    const stats = await reviewStats(now(), 24);
    return ok(reply, {
      generatedAt: stats.generatedAt,
      windowHours: 24,
      pending: stats.pending,
      maxWaitSeconds: stats.maxWaitSeconds,
      createdInWindow: stats.window.created,
      resolvedInWindow: stats.window.settled + stats.window.refunded,
      settledInWindow: stats.window.settled,
      refundedInWindow: stats.window.refunded,
      byReason: stats.byReason,
    });
  });

  /** 告警：阈值全部来自配置，不在代码里写死 */
  app.get("/api/admin/review-alerts", { preHandler: requireAdmin }, async (req, reply) => {
    const stats = await reviewStats(now(), env.review.alertChannelWindowHours);
    const alerts: Array<Record<string, unknown>> = [];

    if (stats.pending >= env.review.alertPendingThreshold) {
      alerts.push({
        code: "review_pending_high",
        level: "warning",
        value: stats.pending,
        threshold: env.review.alertPendingThreshold,
        message: `待人工复核 ${stats.pending} 条，超过阈值 ${env.review.alertPendingThreshold}`,
      });
    }
    const maxWaitHours = stats.maxWaitSeconds / 3600;
    if (stats.pending > 0 && maxWaitHours >= env.review.alertMaxWaitHours) {
      alerts.push({
        code: "review_wait_exceeded",
        level: "warning",
        value: Math.round(maxWaitHours * 10) / 10,
        threshold: env.review.alertMaxWaitHours,
        message: `最长等待 ${maxWaitHours.toFixed(1)} 小时，超过阈值 ${env.review.alertMaxWaitHours} 小时`,
      });
    }
    for (const row of stats.byChannelRecent) {
      if (row.count >= env.review.alertChannelSpikeCount) {
        alerts.push({
          code: "review_channel_spike",
          level: "warning",
          channelId: row.channelId,
          value: row.count,
          threshold: env.review.alertChannelSpikeCount,
          message: `渠道 ${row.channelId} 在 ${env.review.alertChannelWindowHours} 小时内新增 ${row.count} 条复核`,
        });
      }
    }

    return ok(reply, {
      generatedAt: stats.generatedAt,
      windowHours: env.review.alertChannelWindowHours,
      thresholds: {
        pending: env.review.alertPendingThreshold,
        maxWaitHours: env.review.alertMaxWaitHours,
        channelSpikeCount: env.review.alertChannelSpikeCount,
      },
      alerts,
      healthy: alerts.length === 0,
      stats: { pending: stats.pending, maxWaitSeconds: stats.maxWaitSeconds },
    });
  });

  /* ------------------------------ Provider 能力验证（Phase 5.3I） ------------------------------ */

  /**
   * 渠道能力等级：`declared` 只是配置声明，`verified` 必须有验证记录。
   * 只有 verified 才允许在「结果未知」时自动重放创建请求。
   */
  app.get("/api/admin/channels/:id/capabilities", { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const channel = await queryOne<{ id: string; name: string; provider_type: string; provider_options: string }>(
      `SELECT id, name, provider_type, provider_options FROM channels WHERE id = ?`,
      [id],
    );
    if (!channel) throw new ApiError(404, "channel_not_found", "渠道不存在");

    const level = await capabilityLevel(channel, VIDEO_IDEMPOTENT_CREATE);
    const latest = await latestVerification(id, VIDEO_IDEMPOTENT_CREATE);
    const history = await queryAll<Record<string, unknown>>(
      `SELECT id, status, evidence, note, verified_by, verified_at
         FROM provider_capability_verifications
        WHERE channel_id = ? AND capability = ?
        ORDER BY verified_at DESC, created_at DESC LIMIT 20`,
      [id, VIDEO_IDEMPOTENT_CREATE],
    );

    let declared: boolean | null = null;
    try {
      const options = JSON.parse(channel.provider_options || "{}") as { videoIdempotentCreate?: unknown };
      declared = typeof options.videoIdempotentCreate === "boolean" ? options.videoIdempotentCreate : null;
    } catch {
      declared = null;
    }

    return ok(reply, {
      channelId: channel.id,
      channelName: channel.name,
      providerType: channel.provider_type,
      capability: VIDEO_IDEMPOTENT_CREATE,
      level,
      declared,
      latest: latest
        ? {
            id: latest.id,
            status: latest.status,
            evidence: latest.evidence,
            note: latest.note,
            verifiedBy: latest.verified_by,
            verifiedAt: latest.verified_at,
          }
        : null,
      history: history.map((row) => ({
        id: row.id,
        status: row.status,
        evidence: row.evidence,
        note: row.note,
        verifiedBy: row.verified_by,
        verifiedAt: row.verified_at,
      })),
    });
  });

  /**
   * 记录一次幂等能力验证。
   *
   * 为什么是人工记录：验证需要真实向上游重放同一个幂等键，属于会产生真实调用的操作，
   * 系统不会自动发起。管理员确认「同键重放返回同一任务 ID」后，把证据写在这里。
   */
  app.post("/api/admin/channels/:id/capabilities/:capability/verify", { preHandler: requireAdmin }, async (req, reply) => {
    const params = req.params as Record<string, string>;
    const channelId = asString(params.id, "渠道 ID", { max: 64 });
    const capability = asString(params.capability, "能力", { max: 64 });
    if (!(capability in CAPABILITY_LABELS)) {
      throw new ApiError(400, "unsupported_capability", `能力只能是 ${Object.keys(CAPABILITY_LABELS).join(" / ")}`);
    }

    const channel = await queryOne<{ id: string; provider_type: string }>(
      `SELECT id, provider_type FROM channels WHERE id = ?`,
      [channelId],
    );
    if (!channel) throw new ApiError(404, "channel_not_found", "渠道不存在");

    const body = asObject(req.body);
    const status = asString(body.status, "验证结论", { max: 20 });
    if (status !== "verified" && status !== "failed") {
      throw new ApiError(400, "invalid_status", "status 只能是 verified / failed");
    }
    const evidence = asString(body.evidence, "验证证据", { max: 4000 }).trim();
    if (evidence.length < 10) {
      throw new ApiError(400, "evidence_required", "请填写验证证据（同一幂等键重放后的观察结果），至少 10 个字符");
    }
    const note = body.note ? asString(body.note, "备注", { max: 500 }) : null;

    const id = await recordVerification({
      channelId: channel.id,
      providerType: channel.provider_type,
      capability,
      status,
      evidence,
      note,
      operatorId: req.user!.id,
    });

    const channelRow = await queryOne<{ id: string; provider_options: string }>(
      `SELECT id, provider_options FROM channels WHERE id = ?`,
      [channelId],
    );
    const level = channelRow ? await capabilityLevel(channelRow, capability) : "unknown";

    await audit(req, "channel.capability.verify", `channel:${channel.id}`, {
      capability,
      verificationId: id,
      status,
      levelAfter: level,
      evidenceLength: evidence.length,
    });

    return ok(reply, { id, capability, status, level }, 201);
  });

  /* ------------------------------ Provider 错误规则（Phase 5.3J） ------------------------------ */

  /**
   * 列出错误拒绝规则。
   *
   * 规则是「4xx 能否判定为未受理」的唯一依据：默认全部 `unverified`，
   * 未验证规则不会产生任何账务影响。
   */
  app.get("/api/admin/provider-error-rules", { preHandler: requireAdmin }, async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const providerType = query.providerType ? asString(query.providerType, "Provider", { max: 32 }) : null;
    const channelId = query.channelId ? asString(query.channelId, "渠道 ID", { max: 64 }) : null;
    const status = query.status ? asString(query.status, "状态", { max: 16 }) : null;
    if (status && !["unverified", "verified", "disabled"].includes(status)) {
      throw new ApiError(400, "invalid_status", "status 只能是 unverified / verified / disabled");
    }
    const rules = await listErrorRules({ providerType, channelId, status });
    return ok(reply, {
      items: rules.map((rule) => ({
        id: rule.id,
        scope: rule.scope,
        providerType: rule.provider_type,
        channelId: rule.channel_id,
        statusMin: rule.status_min,
        statusMax: rule.status_max,
        errorType: rule.error_type,
        semantics: rule.semantics,
        status: rule.status,
        evidence: rule.evidence,
        note: rule.note,
        version: rule.version,
        verifiedAt: rule.verified_at,
        verifiedBy: rule.verified_by,
        createdAt: rule.created_at,
        updatedAt: rule.updated_at,
      })),
      total: rules.length,
      summary: await ruleSummary(),
      hasVerifiedRejectionRules: await hasVerifiedRejectionRules(),
    });
  });

  /** 新建规则：永远以 unverified 落库，验证是独立动作 */
  app.post("/api/admin/provider-error-rules", { preHandler: requireAdmin }, async (req, reply) => {
    const body = asObject(req.body);
    const scope = asString(body.scope, "scope", { max: 16 }) as RuleScope;
    if (scope !== "provider" && scope !== "channel") {
      throw new ApiError(400, "invalid_scope", "scope 只能是 provider / channel");
    }
    const providerType = asString(body.providerType, "Provider", { max: 32 });
    if (!PROVIDER_TYPES.includes(providerType as never)) {
      throw new ApiError(400, "invalid_provider", `Provider 只能是 ${PROVIDER_TYPES.join(" / ")}`);
    }
    const channelId = body.channelId ? asString(body.channelId, "渠道 ID", { max: 64 }) : null;
    if (scope === "channel") {
      if (!channelId) throw new ApiError(400, "channel_required", "scope=channel 时必须提供 channelId");
      const exists = await queryOne<{ id: string }>(`SELECT id FROM channels WHERE id = ?`, [channelId]);
      if (!exists) throw new ApiError(404, "channel_not_found", "渠道不存在");
    }
    const statusMin = asInt(body.statusMin, "状态码下限", { min: 400, max: 599 });
    const statusMax = asInt(body.statusMax, "状态码上限", { min: 400, max: 599 });
    if (statusMin > statusMax) throw new ApiError(400, "invalid_range", "状态码下限不能大于上限");
    const errorType = body.errorType ? asString(body.errorType, "错误类型", { max: 120 }).toLowerCase() : null;
    const semantics = asString(body.semantics, "拒绝语义", { max: 16 }) as RuleSemantics;
    if (semantics !== "not_accepted" && semantics !== "unknown") {
      throw new ApiError(400, "invalid_semantics", "semantics 只能是 not_accepted / unknown");
    }
    const note = body.note ? asString(body.note, "备注", { max: 500 }) : null;

    const result = await createErrorRule({
      scope,
      providerType,
      channelId,
      statusMin,
      statusMax,
      errorType,
      semantics,
      note,
      operatorId: req.user!.id,
    });
    await audit(req, "provider.rule.create", `rule:${result.id}`, {
      scope,
      providerType,
      channelId,
      statusMin,
      statusMax,
      errorType,
      semantics,
      created: result.created,
    });
    return ok(reply, { id: result.id, created: result.created, status: "unverified" }, result.created ? 201 : 200);
  });

  /**
   * 验证 / 停用规则。
   *
   * 验证必须给证据：官方文档链接、错误码说明、隔离环境实测响应之一。
   * 没有证据的「验证」等于没有验证，所以这里强制要求至少 10 个字符。
   */
  app.post("/api/admin/provider-error-rules/:id/verify", { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const status = asString(body.status, "验证结论", { max: 16 });
    if (status !== "verified" && status !== "disabled") {
      throw new ApiError(400, "invalid_status", "status 只能是 verified / disabled");
    }
    const evidence = status === "verified" ? asString(body.evidence, "验证证据", { max: 4000 }).trim() : null;
    if (status === "verified" && (!evidence || evidence.length < 10)) {
      throw new ApiError(400, "evidence_required", "验证规则必须提供证据（文档链接或实测响应），至少 10 个字符");
    }

    const rule = await queryOne<{ id: string; provider_type: string; semantics: string }>(
      `SELECT id, provider_type, semantics FROM provider_error_rules WHERE id = ?`,
      [id],
    );
    if (!rule) throw new ApiError(404, "rule_not_found", "规则不存在");

    const changed = await verifyErrorRule({ id, status, evidence, operatorId: req.user!.id });
    if (!changed) throw new ApiError(409, "rule_unchanged", "规则已处于该状态");

    await audit(req, "provider.rule.verify", `rule:${id}`, {
      providerType: rule.provider_type,
      semantics: rule.semantics,
      status,
      evidenceLength: evidence?.length ?? 0,
    });
    return ok(reply, { id, status });
  });

  /**
   * 渠道能力矩阵：7 项能力 + 费用字段能力。
   *
   * 只反映「适配器实现 + 验证记录」，不代表上游真的具备；未验证一律 not_tested。
   */
  app.get("/api/admin/channels/:id/contract", { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const channel = await queryOne<{ id: string; name: string; provider_type: string; provider_options: string }>(
      `SELECT id, name, provider_type, provider_options FROM channels WHERE id = ?`,
      [id],
    );
    if (!channel) throw new ApiError(404, "channel_not_found", "渠道不存在");
    const matrix = await contractMatrix(channel);
    return ok(reply, {
      channelId: channel.id,
      channelName: channel.name,
      providerType: channel.provider_type,
      capabilities: matrix.capabilities,
      fee: matrix.fee,
    });
  });
}
