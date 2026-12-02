import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";

import { execute, queryAll, queryOne, transaction } from "../dal/index.ts";
import { env } from "../env.ts";
import { now, parseJson } from "../db.ts";
import { newId } from "../core/session.ts";
import { ApiError, asInt, asObject, asString, ok, pageOf, requireAdmin, requireUser } from "../http/context.ts";
import { credit } from "./billing.ts";

/**
 * 会员套餐、订阅、权益与 Mock 支付。
 *
 * 复用来源：AID Studio 的会员/权益/订单领域划分（`aid-*` 会员等级与权益表、订单状态机、回调幂等）。
 * 与 AID 的关键差异（刻意不做同样的事）：
 * - 金额一律整数「分」，不引入 decimal；
 * - 余额入账复用离火既有 `credit()` 账本（`credit_transactions.ref_id` 唯一索引做幂等），不建第二套账本；
 * - 支付走 Mock 提供方 + HMAC 签名，回调按 `(provider, event_id)` 去重，状态机只允许单向流转；
 * - 不做 AID 的长期令牌与明文密钥那一套。
 *
 * 状态机：pending → paid → refunded；pending → failed；paid 之后才产生会员与权益。
 */

export type MembershipTier = "member" | "pro";

export interface MembershipPlan {
  id: string;
  name: string;
  subtitle: string;
  priceCents: number;
  days: number;
  /** 购买该套餐赠送的生成额度（分），0 表示不赠送。 */
  creditCents: number;
  tier: MembershipTier;
  entitlements: Record<string, number>;
  badge: string | null;
  enabled: boolean;
  sortOrder: number;
}

interface PlanRow {
  id: string;
  name: string;
  subtitle: string;
  price_cents: number;
  days: number;
  credit_cents: number;
  tier: string;
  entitlements: string;
  badge: string | null;
  enabled: number;
  sort_order: number;
}

interface OrderRow {
  id: string;
  user_id: number;
  plan_id: string;
  plan_name: string;
  price_cents: number;
  days: number;
  credit_cents: number;
  tier: string;
  entitlements: string;
  status: string;
  provider: string;
  provider_order_id: string | null;
  paid_at: number | null;
  refunded_at: number | null;
  credit_transaction_id: number | null;
  remark: string | null;
  created_at: number;
  updated_at: number;
}

function planOf(row: PlanRow): MembershipPlan {
  return {
    id: row.id,
    name: row.name,
    subtitle: row.subtitle,
    priceCents: Number(row.price_cents),
    days: Number(row.days),
    creditCents: Number(row.credit_cents ?? 0),
    tier: row.tier === "pro" ? "pro" : "member",
    entitlements: parseJson<Record<string, number>>(row.entitlements, {}),
    badge: row.badge,
    enabled: Boolean(row.enabled),
    sortOrder: Number(row.sort_order),
  };
}

export async function listPlans(includeDisabled = false): Promise<MembershipPlan[]> {
  const rows = await queryAll<PlanRow>(`SELECT * FROM membership_plans ${includeDisabled ? "" : "WHERE enabled = 1"} ORDER BY sort_order ASC, id ASC`, []);
  return rows.map(planOf);
}

export async function upsertPlan(input: Record<string, unknown>): Promise<MembershipPlan> {
  const id = asString(input.id, "id", { max: 64 });
  const name = asString(input.name, "name", { max: 80 });
  const priceCents = asInt(input.priceCents, "priceCents", { min: 0, max: 100_000_00 });
  const days = asInt(input.days, "days", { min: 1, max: 3650 });
  const creditCents = input.creditCents === undefined ? 0 : asInt(input.creditCents, "creditCents", { min: 0, max: 10_000_00 });
  const tier = input.tier === "pro" ? "pro" : "member";
  const entitlements = asObject(input.entitlements);
  const clean: Record<string, number> = {};
  for (const [key, value] of Object.entries(entitlements)) {
    if (!/^[a-z_]{2,32}$/.test(key)) throw new ApiError(400, "invalid_entitlement", `权益键不合法：${key}`);
    const total = Number(value);
    if (!Number.isInteger(total) || total < -1) throw new ApiError(400, "invalid_entitlement", `权益数量必须为整数（-1 表示不限）：${key}`);
    clean[key] = total;
  }
  const ts = now();
  const existing = await queryOne<{ id: string }>(`SELECT id FROM membership_plans WHERE id = ?`, [id]);
  if (existing) {
    await execute(
      `UPDATE membership_plans SET name = ?, subtitle = ?, price_cents = ?, days = ?, credit_cents = ?, tier = ?, entitlements = ?, badge = ?, enabled = ?, sort_order = ?, updated_at = ? WHERE id = ?`,
      [name, String(input.subtitle ?? ""), priceCents, days, creditCents, tier, JSON.stringify(clean), input.badge ? String(input.badge).slice(0, 32) : null, input.enabled === false ? 0 : 1, Number(input.sortOrder ?? 0) || 0, ts, id],
    );
  } else {
    await execute(
      `INSERT INTO membership_plans (id, name, subtitle, price_cents, days, credit_cents, tier, entitlements, badge, enabled, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, name, String(input.subtitle ?? ""), priceCents, days, creditCents, tier, JSON.stringify(clean), input.badge ? String(input.badge).slice(0, 32) : null, input.enabled === false ? 0 : 1, Number(input.sortOrder ?? 0) || 0, ts, ts],
    );
  }
  return planOf((await queryOne<PlanRow>(`SELECT * FROM membership_plans WHERE id = ?`, [id]))!);
}

export interface ActiveMembership {
  id: string;
  tier: string;
  planId: string;
  expiresAt: number;
  startedAt: number;
  entitlements: Array<{ key: string; total: number; used: number; periodEnd: number }>;
}

/** 有效会员：状态 active 且未过期，取到期时间最晚的一条（续费叠加后自然正确）。 */
export async function getActiveMembership(userId: number): Promise<ActiveMembership | null> {
  const row = await queryOne<{ id: string; tier: string; plan_id: string; started_at: number; expires_at: number }>(
    `SELECT id, tier, plan_id, started_at, expires_at FROM memberships WHERE user_id = ? AND status = 'active' AND expires_at > ? ORDER BY expires_at DESC LIMIT 1`,
    [userId, now()],
  );
  if (!row) return null;
  const grants = await queryAll<{ key: string; total: number; used: number; period_end: number }>(
    `SELECT entitlement_key AS key, total, used, period_end FROM entitlement_grants WHERE membership_id = ? ORDER BY id ASC`,
    [row.id],
  );
  return {
    id: row.id,
    tier: row.tier,
    planId: row.plan_id,
    startedAt: Number(row.started_at),
    expiresAt: Number(row.expires_at),
    entitlements: grants.map((g) => ({ key: g.key, total: Number(g.total), used: Number(g.used), periodEnd: Number(g.period_end) })),
  };
}

/** 会员档位判定：admin 永远放行；member/pro 需要有效会员。 */
export async function allowsTier(userId: number, role: string, tier: string): Promise<boolean> {
  if (tier === "free") return true;
  if (role === "admin") return true;
  if (tier === "admin") return false;
  return (await getActiveMembership(userId)) !== null;
}

export async function hasEntitlement(userId: number, key: string, amount = 1): Promise<boolean> {
  const membership = await getActiveMembership(userId);
  if (!membership) return false;
  const grant = membership.entitlements.find((item) => item.key === key);
  if (!grant) return false;
  return grant.total === -1 || grant.used + amount <= grant.total;
}

/**
 * 扣减权益。用条件更新做原子扣减（`used + n <= total`），并发下不会超发；
 * 影响行数为 0 表示额度不足，由调用方决定报错还是降级。
 */
export async function consumeEntitlement(userId: number, key: string, amount = 1): Promise<boolean> {
  const membership = await getActiveMembership(userId);
  if (!membership) return false;
  const grant = membership.entitlements.find((item) => item.key === key);
  if (!grant) return false;
  if (grant.total === -1) {
    await execute(`UPDATE entitlement_grants SET used = used + ? WHERE membership_id = ? AND entitlement_key = ?`, [amount, membership.id, key]);
    return true;
  }
  const { affectedRows } = await execute(`UPDATE entitlement_grants SET used = used + ? WHERE membership_id = ? AND entitlement_key = ? AND used + ? <= total`, [amount, membership.id, key, amount]);
  return affectedRows > 0;
}

/** 能力 → 权益键。只有套餐里声明了该键才会扣，未声明视为"不限额度的旧套餐"，保持兼容。 */
export const ENTITLEMENT_BY_CAPABILITY: Record<string, string> = {
  text: "text_generations",
  image: "image_generations",
  video: "video_generations",
  audio: "audio_generations",
  embedding: "embedding_calls",
};

/** 释放一次扣减（生成失败退款时调用），不会把 used 减到负数。 */
export async function releaseEntitlement(userId: number, key: string, amount = 1): Promise<void> {
  const membership = await getActiveMembership(userId);
  if (!membership) return;
  await execute(`UPDATE entitlement_grants SET used = CASE WHEN used >= ? THEN used - ? ELSE 0 END WHERE membership_id = ? AND entitlement_key = ?`, [
    amount,
    amount,
    membership.id,
    key,
  ]);
}

export interface CreateOrderInput {
  planId: string;
}

export async function createOrder(userId: number, input: CreateOrderInput): Promise<{ id: string; priceCents: number; status: string }> {
  const plan = await queryOne<PlanRow>(`SELECT * FROM membership_plans WHERE id = ? AND enabled = 1`, [input.planId]);
  if (!plan) throw new ApiError(404, "plan_not_found", "套餐不存在或已下架");
  const ts = now();
  const id = `mo_${newId().slice(0, 16)}`;
  await execute(
    `INSERT INTO membership_orders (id, user_id, plan_id, plan_name, price_cents, days, credit_cents, tier, entitlements, status, provider, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
    [id, userId, plan.id, plan.name, plan.price_cents, plan.days, plan.credit_cents ?? 0, plan.tier, plan.entitlements, env.membership.mockProvider, ts, ts],
  );
  return { id, priceCents: Number(plan.price_cents), status: "pending" };
}

export function mockSignature(eventId: string, orderId: string, status: string, amountCents: number): string {
  return createHmac("sha256", env.membership.mockSecret).update(`${eventId}.${orderId}.${status}.${amountCents}`).digest("hex");
}

function signatureMatches(expected: string, actual: string) {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface CallbackInput {
  eventId: string;
  orderId: string;
  status: "paid" | "failed";
  amountCents: number;
  signature: string;
}

/**
 * 支付回调。顺序很关键：
 * 1) 验签（不通过不落库，防止伪造事件污染幂等表）
 * 2) 按 (provider, event_id) 去重，重复投递直接返回当前状态
 * 3) 校验金额与订单状态，非法流转直接拒绝（不静默忽略）
 * 4) 同一事务内：改订单 → 建/续会员 → 发放权益
 */
export async function handleCallback(input: CallbackInput): Promise<{ orderId: string; status: string; duplicate: boolean }> {
  if (!signatureMatches(mockSignature(input.eventId, input.orderId, input.status, input.amountCents), input.signature)) {
    throw new ApiError(401, "invalid_signature", "回调签名校验失败");
  }
  const order = await queryOne<OrderRow>(`SELECT * FROM membership_orders WHERE id = ?`, [input.orderId]);
  if (!order) throw new ApiError(404, "order_not_found", "订单不存在");
  if (Number(order.price_cents) !== input.amountCents) throw new ApiError(400, "amount_mismatch", "回调金额与订单不一致");

  const seen = await queryOne<{ id: number }>(`SELECT id FROM payment_events WHERE provider = ? AND event_id = ?`, [order.provider, input.eventId]);
  if (seen) return { orderId: order.id, status: order.status, duplicate: true };

  const ts = now();
  const nextStatus = input.status;
  const applied = await transaction(async (db) => {
    await db.execute(`INSERT INTO payment_events (provider, event_id, order_id, status, amount_cents, created_at) VALUES (?, ?, ?, ?, ?, ?)`, [
      order.provider,
      input.eventId,
      order.id,
      nextStatus,
      input.amountCents,
      ts,
    ]);
    // 条件更新：只有 pending 能被回调推进，重复/过期事件不会覆盖已退款订单。
    const moved = await db.execute(`UPDATE membership_orders SET status = ?, paid_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'`, [
      nextStatus,
      nextStatus === "paid" ? ts : null,
      ts,
      order.id,
    ]);
    if (moved.affectedRows === 0) return false;
    if (nextStatus === "paid") await grantMembership(db, order, ts);
    return true;
  });

  // 赠送额度走离火既有账本（credit_transactions.ref_id 唯一 → 同一订单只会入账一次）。
  if (applied && nextStatus === "paid" && Number(order.credit_cents) > 0) {
    const granted = await credit({
      userId: order.user_id,
      amountCents: Number(order.credit_cents),
      kind: "grant",
      reason: `会员套餐赠送额度：${order.plan_name}`,
      refId: `membership:${order.id}`,
    });
    await execute(`UPDATE membership_orders SET credit_transaction_id = ?, updated_at = ? WHERE id = ?`, [granted.transactionId, ts, order.id]);
  }

  const fresh = await queryOne<{ status: string }>(`SELECT status FROM membership_orders WHERE id = ?`, [order.id]);
  return { orderId: order.id, status: fresh?.status ?? order.status, duplicate: !applied };
}

type Tx = { execute: (sql: string, params: unknown[]) => Promise<{ affectedRows: number }> };

async function grantMembership(db: Tx, order: OrderRow, ts: number) {
  // 续费叠加：同档位且有未过期会员时顺延，不再新开一段重叠期。
  const current = await getActiveMembership(order.user_id);
  const base = current && current.tier === order.tier ? Number(current.expiresAt) : ts;
  const expiresAt = base + Number(order.days) * 24 * 60 * 60 * 1000;
  const membershipId = `ms_${newId().slice(0, 16)}`;
  await db.execute(
    `INSERT INTO memberships (id, user_id, plan_id, order_id, tier, started_at, expires_at, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
    [membershipId, order.user_id, order.plan_id, order.id, order.tier, ts, expiresAt, ts],
  );
  if (current && current.tier === order.tier) {
    // 旧周期作废，权益统一挂到新周期上，避免同一时刻两套有效权益。
    await db.execute(`UPDATE memberships SET status = 'superseded' WHERE user_id = ? AND status = 'active' AND id <> ?`, [order.user_id, membershipId]);
  }
  const entitlements = parseJson<Record<string, number>>(order.entitlements, {});
  for (const [key, total] of Object.entries(entitlements)) {
    await db.execute(
      `INSERT INTO entitlement_grants (membership_id, user_id, entitlement_key, total, used, period_start, period_end, created_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
      [membershipId, order.user_id, key, total, ts, expiresAt, ts],
    );
  }
}

export async function refundOrder(orderId: string, operatorId: number, reason: string): Promise<{ status: string }> {
  const order = await queryOne<OrderRow>(`SELECT * FROM membership_orders WHERE id = ?`, [orderId]);
  if (!order) throw new ApiError(404, "order_not_found", "订单不存在");
  if (order.status !== "paid") throw new ApiError(409, "invalid_state", `订单当前状态 ${order.status}，只有已支付订单可退款`);
  const ts = now();
  await transaction(async (db) => {
    await db.execute(`UPDATE membership_orders SET status = 'refunded', refunded_at = ?, remark = ?, updated_at = ? WHERE id = ? AND status = 'paid'`, [ts, reason.slice(0, 200), ts, orderId]);
    // 会员立即失效；已消耗的权益不回滚（已发生的成本不追认），剩余额度随会员失效。
    await db.execute(`UPDATE memberships SET status = 'refunded' WHERE order_id = ?`, [orderId]);
  });
  // 赠送额度按"已用不追、剩余退回"处理：只扣回余额里还留着的部分，不允许把余额扣成负数。
  if (Number(order.credit_cents) > 0) {
    const balance = await queryOne<{ quota_cents: number }>(`SELECT quota_cents FROM users WHERE id = ?`, [order.user_id]);
    const clawback = Math.min(Number(order.credit_cents), Math.max(0, Number(balance?.quota_cents ?? 0)));
    if (clawback > 0) {
      await credit({
        userId: order.user_id,
        amountCents: -clawback,
        kind: "adjust",
        reason: `会员退款收回赠送额度：${order.plan_name}`,
        operatorId,
        refId: `membership_refund:${order.id}`,
      });
    }
  }
  return { status: "refunded" };
}

/**
 * 取消订阅。默认只关闭自动续费（权益保留到到期）；`immediate` 为真时立即终止。
 * 不删除会员记录，退款与取消是两件事：退款会收回权益，取消只是不再续。
 */
export async function cancelMembership(userId: number, immediate = false): Promise<{ status: string }> {
  const membership = await getActiveMembership(userId);
  if (!membership) throw new ApiError(409, "no_membership", "当前没有有效会员");
  if (immediate) {
    await execute(`UPDATE memberships SET status = 'canceled', auto_renew = 0 WHERE id = ?`, [membership.id]);
    return { status: "canceled" };
  }
  await execute(`UPDATE memberships SET auto_renew = 0 WHERE id = ?`, [membership.id]);
  return { status: "active" };
}

/** 恢复订阅：只在未过期时生效；已过期需重新购买。 */
export async function restoreMembership(userId: number): Promise<{ status: string }> {
  const row = await queryOne<{ id: string; expires_at: number }>(
    `SELECT id, expires_at FROM memberships WHERE user_id = ? AND status IN ('active','canceled') ORDER BY expires_at DESC LIMIT 1`,
    [userId],
  );
  if (!row) throw new ApiError(409, "no_membership", "没有可恢复的会员");
  if (Number(row.expires_at) <= now()) throw new ApiError(409, "membership_expired", "会员已过期，请重新购买");
  await execute(`UPDATE memberships SET status = 'active', auto_renew = 1 WHERE id = ?`, [row.id]);
  return { status: "active" };
}

/** 到期回收：可重复执行，只处理已过期的 active 会员。 */
export async function reclaimExpired(): Promise<{ memberships: number }> {
  const ts = now();
  const { affectedRows } = await execute(`UPDATE memberships SET status = 'expired' WHERE status = 'active' AND expires_at <= ?`, [ts]);
  return { memberships: affectedRows };
}

export default async function membershipRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/membership/plans", async (_req, reply) => ok(reply, { items: await listPlans() }));

  app.get("/api/membership/me", { preHandler: requireUser }, async (req, reply) => {
    const membership = await getActiveMembership(req.user!.id);
    ok(reply, { membership });
  });

  app.post("/api/membership/orders", { preHandler: requireUser }, async (req, reply) => {
    const body = asObject(req.body);
    const planId = asString(body.planId, "planId", { max: 64 });
    ok(reply, await createOrder(req.user!.id, { planId }));
  });

  app.post("/api/membership/cancel", { preHandler: requireUser }, async (req, reply) => {
    const body = req.body ? asObject(req.body) : {};
    ok(reply, await cancelMembership(req.user!.id, body.immediate === true));
  });

  app.post("/api/membership/restore", { preHandler: requireUser }, async (req, reply) => ok(reply, await restoreMembership(req.user!.id)));

  // Mock 支付：给前端一个能走完整闭环的入口（服务端自己签名），仅在 mock 提供方且非生产环境开放。
  app.post("/api/membership/orders/:id/mock-pay", { preHandler: requireUser }, async (req, reply) => {
    if (env.membership.mockProvider !== "mock" || env.nodeEnv === "production") {
      throw new ApiError(404, "not_found", "Mock 支付未启用");
    }
    const { id } = req.params as { id: string };
    const order = await queryOne<OrderRow>(`SELECT * FROM membership_orders WHERE id = ? AND user_id = ?`, [id, req.user!.id]);
    if (!order) throw new ApiError(404, "order_not_found", "订单不存在");
    const eventId = `mock_${newId().slice(0, 12)}`;
    const status = "paid" as const;
    ok(
      reply,
      await handleCallback({
        eventId,
        orderId: order.id,
        status,
        amountCents: Number(order.price_cents),
        signature: mockSignature(eventId, order.id, status, Number(order.price_cents)),
      }),
    );
  });

  // Mock 支付回调：无用户会话，凭签名鉴权；真实提供方接入时替换验签与事件解析即可。
  app.post("/api/payments/mock/callback", async (req, reply) => {
    const body = asObject(req.body);
    ok(
      reply,
      await handleCallback({
          eventId: asString(body.eventId, "eventId", { max: 100 }),
          orderId: asString(body.orderId, "orderId", { max: 64 }),
          status: body.status === "failed" ? "failed" : "paid",
          amountCents: asInt(body.amountCents, "amountCents", { min: 0, max: 100_000_00 }),
        signature: asString(body.signature, "signature", { max: 128 }),
      }),
    );
  });

  app.get("/api/admin/membership/plans", { preHandler: requireAdmin }, async (_req, reply) => ok(reply, { items: await listPlans(true) }));

  app.post("/api/admin/membership/plans", { preHandler: requireAdmin }, async (req, reply) => ok(reply, await upsertPlan(asObject(req.body))));

  app.get("/api/admin/membership/orders", { preHandler: requireAdmin }, async (req, reply) => {
    const { limit, offset } = pageOf(req.query as Record<string, unknown>, 20, 100);
    const rows = await queryAll<OrderRow>(`SELECT * FROM membership_orders ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, [limit, offset]);
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM membership_orders`, []);
    ok(reply, { items: rows, total: Number(total?.n ?? 0), limit, offset });
  });

  app.post("/api/admin/membership/orders/:id/refund", { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body ? asObject(req.body) : {};
    ok(reply, await refundOrder(id, req.user!.id, String(body.reason ?? "管理员退款")));
  });

  app.post("/api/admin/membership/reclaim", { preHandler: requireAdmin }, async (_req, reply) => ok(reply, await reclaimExpired()));
}
