import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";

import { execute, queryAll, queryOne, transaction } from "../dal/index.ts";
import { env } from "../env.ts";
import { now, parseJson } from "../db.ts";
import { newId } from "../core/session.ts";
import { liveAdminSession } from "../core/admin-login-factor.ts";
import { ApiError, asInt, asObject, asString, ok, pageOf, requireAdmin, requireUser } from "../http/context.ts";
import { credit } from "./billing.ts";
import { awardPoints } from "./points.ts";
import { alipayCheckout, queryAlipayTrade, type AlipayTrade } from "../core/alipay.ts";
import { alipaySalesEnabled, assertAlipayMode } from "../core/alipay-state.ts";
import { audit } from "../core/audit.ts";

const PURCHASE_POINTS = "purchase_points";
const pointsIn = (entitlements: string) => Number(parseJson<Record<string, number>>(entitlements, {})[PURCHASE_POINTS] ?? 0);
const mockEnabled = () => env.nodeEnv !== "production" && env.payment.driver === "mock" && env.membership.mockProvider === "mock";
const membershipPayment = async () => await alipaySalesEnabled() ? "alipay" : mockEnabled() ? "mock" : "unavailable";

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
  points: number;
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
  const { [PURCHASE_POINTS]: points = 0, ...entitlements } = parseJson<Record<string, number>>(row.entitlements, {});
  return {
    id: row.id,
    name: row.name,
    subtitle: row.subtitle,
    priceCents: Number(row.price_cents),
    days: Number(row.days),
    creditCents: Number(row.credit_cents ?? 0),
    tier: row.tier === "pro" ? "pro" : "member",
    points,
    entitlements,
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
  const points = input.points === undefined ? 0 : asInt(input.points, "赠送积分", { min: 0 });
  const clean: Record<string, number> = {};
  for (const [key, value] of Object.entries(entitlements)) {
    if (key === PURCHASE_POINTS || !/^[a-z_]{2,32}$/.test(key)) throw new ApiError(400, "invalid_entitlement", `权益键不合法：${key}`);
    const total = Number(value);
    if (!Number.isInteger(total) || total < -1) throw new ApiError(400, "invalid_entitlement", `权益数量必须为整数（-1 表示不限）：${key}`);
    clean[key] = total;
  }
  if (points > 0 && Number.isSafeInteger(points)) clean[PURCHASE_POINTS] = points;
  else if (points > 0) throw new ApiError(400, "invalid_points", "赠送积分必须为可精确记录的整数");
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
  const provider = await membershipPayment();
  if (provider === "unavailable") throw new ApiError(503, "payment_unavailable", "会员支付暂未开放");
  const plan = await queryOne<PlanRow>(`SELECT * FROM membership_plans WHERE id = ? AND enabled = 1`, [input.planId]);
  if (!plan) throw new ApiError(404, "plan_not_found", "套餐不存在或已下架");
  if (provider === "alipay" && Number(plan.price_cents) <= 0) throw new ApiError(409, "invalid_payment_amount", "该套餐未配置有效售价");
  const ts = now();
  const id = `mo_${newId().slice(0, 16)}`;
  await transaction(async (db) => {
    if (provider === "alipay") await assertAlipayMode(id, true);
    await db.execute(
    `INSERT INTO membership_orders (id, user_id, plan_id, plan_name, price_cents, days, credit_cents, tier, entitlements, status, provider, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
    [id, userId, plan.id, plan.name, plan.price_cents, plan.days, plan.credit_cents ?? 0, plan.tier, plan.entitlements, provider, ts, ts],
    );
  });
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
  return settleMembershipOrder({ ...input, provider: "mock" });
}

export async function applyAlipayMembership(trade: AlipayTrade) {
  if (trade.status === "pending") return;
  return settleMembershipOrder({ orderId: trade.orderId, eventId: `${trade.tradeNo}:${trade.status}`, providerTradeId: trade.tradeNo, provider: "alipay", status: trade.status === "paid" ? "paid" : "failed", amountCents: trade.amountCents });
}

async function settleMembershipOrder(input: Omit<CallbackInput, "signature"> & { provider: string; providerTradeId?: string }) {
  const order = await queryOne<OrderRow>(`SELECT * FROM membership_orders WHERE id = ?`, [input.orderId]);
  if (!order || order.provider !== input.provider || (order.provider_order_id && order.provider_order_id !== input.providerTradeId)) throw new ApiError(404, "order_not_found", "订单与支付渠道不匹配");
  if (Number(order.price_cents) !== input.amountCents) throw new ApiError(400, "amount_mismatch", "回调金额与订单不一致");
  if (input.provider === "alipay") await assertAlipayMode(order.id, true);

  const ts = now();
  const nextStatus = input.status;
  const applied = await transaction(async (db) => {
    await db.queryOne(`SELECT id FROM users WHERE id = ?`, [order.user_id], { lock: "update" });
    const event = await db.execute(`INSERT INTO payment_events (provider, event_id, order_id, status, amount_cents, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(provider, event_id) DO NOTHING`, [
      order.provider,
      input.eventId,
      order.id,
      nextStatus,
      input.amountCents,
      ts,
    ]);
    if (!event.affectedRows) {
      const prior = await db.queryOne<{ order_id: string }>(`SELECT order_id FROM payment_events WHERE provider = ? AND event_id = ?`, [order.provider, input.eventId]);
      if (prior?.order_id !== order.id) throw new ApiError(409, "payment_event_conflict", "支付流水与订单不匹配");
      return false;
    }
    // 条件更新：只有 pending 能被回调推进，重复/过期事件不会覆盖已退款订单。
    const moved = await db.execute(`UPDATE membership_orders SET status = ?, paid_at = ?, updated_at = ?, provider_order_id = ? WHERE id = ? AND status = 'pending'`, [
      nextStatus,
      nextStatus === "paid" ? ts : null,
      ts,
      input.providerTradeId ?? null,
      order.id,
    ]);
    if (moved.affectedRows === 0) return false;
    if (nextStatus === "paid") {
      await grantMembership(db, order, ts);
      if (Number(order.credit_cents) > 0) {
        const granted = await credit({ userId: order.user_id, amountCents: Number(order.credit_cents), kind: "grant", reason: `会员套餐赠送额度：${order.plan_name}`, refId: `membership:${order.id}` });
        await db.execute(`UPDATE membership_orders SET credit_transaction_id = ? WHERE id = ?`, [granted.transactionId, order.id]);
      }
      const points = pointsIn(order.entitlements);
      if (points > 0) await awardPoints({ userId: order.user_id, amount: points, kind: "grant", reason: `会员套餐赠送积分：${order.plan_name}`, refId: `membership:${order.id}:points` });
    }
    return true;
  });

  const fresh = await queryOne<{ status: string }>(`SELECT status FROM membership_orders WHERE id = ?`, [order.id]);
  return { orderId: order.id, status: fresh?.status ?? order.status, duplicate: !applied };
}

type Tx = { execute: (sql: string, params: unknown[]) => Promise<{ affectedRows: number }> };

async function grantMembership(db: Tx, order: OrderRow, ts: number) {
  // 续费叠加：同档位且有未过期会员时顺延，不再新开一段重叠期。
  const current = await getActiveMembership(order.user_id);
  const base = current && current.tier === order.tier ? Number(current.expiresAt) : ts;
  const expiresAt = base + Number(order.days) * 24 * 60 * 60;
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
    if (key === PURCHASE_POINTS) continue;
    await db.execute(
      `INSERT INTO entitlement_grants (membership_id, user_id, entitlement_key, total, used, period_start, period_end, created_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
      [membershipId, order.user_id, key, total, ts, expiresAt, ts],
    );
  }
}

export async function refundOrder(orderId: string, operatorId: number, reason: string, prepareAlipay = false): Promise<{ status: string }> {
  const order = await queryOne<OrderRow>(`SELECT * FROM membership_orders WHERE id = ?`, [orderId]);
  if (!order) throw new ApiError(404, "order_not_found", "订单不存在");
  if ((order.provider === "alipay") !== prepareAlipay) throw new ApiError(409, "refund_channel_mismatch", "请在退款管理中处理支付宝订单");
  if (order.status !== "paid") throw new ApiError(409, "invalid_state", `订单当前状态 ${order.status}，只有已支付订单可退款`);
  const ts = now();
  await transaction(async (db) => {
    const balance = await db.queryOne<{ quota_cents: number; points: number }>(`SELECT quota_cents, points FROM users WHERE id = ?`, [order.user_id], { lock: "update" });
    const moved = await db.execute(`UPDATE membership_orders SET status = ?, refunded_at = ?, remark = ?, updated_at = ? WHERE id = ? AND status = 'paid'`, [prepareAlipay ? "refund_pending" : "refunded", prepareAlipay ? null : ts, reason.slice(0, 200), ts, orderId]);
    if (!moved.affectedRows) throw new ApiError(409, "invalid_state", "订单已处理");
    // 会员立即失效；已消耗的权益不回滚（已发生的成本不追认），剩余额度随会员失效。
    if (prepareAlipay) await db.execute(`UPDATE memberships SET status = 'refund_pending' WHERE order_id = ? AND status = 'active'`, [orderId]);
    else await revokeRefundedMembership(orderId, order.user_id, ts);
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
    const points = Math.min(pointsIn(order.entitlements), Number(balance?.points ?? 0));
    if (points > 0) await awardPoints({ userId: order.user_id, amount: -points, kind: "revoke", reason: `会员退款收回赠送积分：${order.plan_name}`, operatorId, refId: `membership_refund:${order.id}:points` });
  });
  return { status: prepareAlipay ? "refund_pending" : "refunded" };
}

// 续期记录已经包含旧订单的剩余有效期，沿原续期链扣回退款订单尚未使用的时间。
export async function revokeRefundedMembership(orderId: string, userId: number, ts: number) {
  const rows = await queryAll<{ id: string; order_id: string; tier: string; status: string; expires_at: number; days: number }>(
    `SELECT m.id, m.order_id, m.tier, m.status, m.expires_at, o.days FROM memberships m JOIN membership_orders o ON o.id = m.order_id WHERE m.user_id = ? ORDER BY m.expires_at, m.id`, [userId]);
  const target = rows.find((row) => row.order_id === orderId);
  if (!target) return;
  await execute(`UPDATE memberships SET status = 'refunded' WHERE id = ?`, [target.id]);
  let expiry = Number(target.expires_at);
  const start = expiry - Number(target.days) * 86400;
  const unused = Math.max(0, expiry - Math.max(ts, start));
  if (!unused) return;
  for (const row of rows) {
    const end = Number(row.expires_at);
    if (row.tier !== target.tier || !["active", "superseded", "refund_pending"].includes(row.status) || end - Number(row.days) * 86400 !== expiry) continue;
    expiry = end;
    await execute(`UPDATE memberships SET expires_at = ? WHERE id = ?`, [end - unused, row.id]);
    await execute(`UPDATE entitlement_grants SET period_end = ? WHERE membership_id = ?`, [end - unused, row.id]);
  }
  if (["active", "refund_pending"].includes(target.status) && start > ts) {
    const previous = rows.find((row) => row.tier === target.tier && row.status === "superseded" && Number(row.expires_at) === start);
    if (previous) await execute(`UPDATE memberships SET status = 'active' WHERE id = ? AND NOT EXISTS (SELECT 1 FROM memberships WHERE user_id = ? AND tier = ? AND status IN ('active','refund_pending') AND expires_at > ?)`, [previous.id, userId, target.tier, ts]);
  }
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
  app.get("/api/membership/plans", async (_req, reply) => ok(reply, { items: await listPlans(), paymentDriver: await membershipPayment() }));

  app.get("/api/membership/me", { preHandler: requireUser }, async (req, reply) => {
    const membership = await getActiveMembership(req.user!.id);
    ok(reply, { membership });
  });

  app.post("/api/membership/orders", { preHandler: requireUser }, async (req, reply) => {
    const body = asObject(req.body);
    const planId = asString(body.planId, "planId", { max: 64 });
    ok(reply, await createOrder(req.user!.id, { planId }));
  });

  const orderView = (row: OrderRow) => ({ id: row.id, name: row.plan_name, priceCents: Number(row.price_cents), status: row.status, provider: row.provider, createdAt: Number(row.created_at) });
  const ownedOrder = async (id: string, userId: number) => {
    const order = await queryOne<OrderRow>(`SELECT * FROM membership_orders WHERE id = ? AND user_id = ?`, [id, userId]);
    if (!order) throw new ApiError(404, "order_not_found", "订单不存在");
    return order;
  };

  app.get("/api/membership/orders", { preHandler: requireUser }, async (req, reply) => {
    const { limit, offset } = pageOf(req.query as Record<string, unknown>, 20, 100);
    const userId = req.user!.id;
    const rows = await queryAll<OrderRow>(`SELECT * FROM membership_orders WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, [userId, limit, offset]);
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM membership_orders WHERE user_id = ?`, [userId]);
    return ok(reply, { items: rows.map(orderView), total: Number(total?.n ?? 0) });
  });

  app.post("/api/membership/orders/:id/checkout", { preHandler: requireUser }, async (req, reply) => {
    const order = await ownedOrder((req.params as { id: string }).id, req.user!.id);
    if (order.provider !== "alipay" || order.status !== "pending") throw new ApiError(409, "order_not_payable", "订单当前状态不能发起支付宝支付");
    return ok(reply, { checkoutUrl: await alipayCheckout(order.id, Number(order.price_cents), order.plan_name, "/membership", /Android|iPhone|iPad/i.test(req.headers["user-agent"] ?? "")) });
  });

  app.post("/api/membership/orders/:id/check", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = await ownedOrder(id, req.user!.id);
    if (order.provider !== "alipay" || order.status !== "pending") return ok(reply, orderView(order));
    const trade = await queryAlipayTrade(id);
    if (trade) await applyAlipayMembership(trade);
    return ok(reply, orderView(await ownedOrder(id, req.user!.id)));
  });

  app.post("/api/membership/cancel", { preHandler: requireUser }, async (req, reply) => {
    const body = req.body ? asObject(req.body) : {};
    ok(reply, await cancelMembership(req.user!.id, body.immediate === true));
  });

  app.post("/api/membership/restore", { preHandler: requireUser }, async (req, reply) => ok(reply, await restoreMembership(req.user!.id)));

  // Mock 支付：给前端一个能走完整闭环的入口（服务端自己签名），仅在 mock 提供方且非生产环境开放。
  app.post("/api/membership/orders/:id/mock-pay", { preHandler: requireUser }, async (req, reply) => {
    if (!mockEnabled()) {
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
    if (!mockEnabled()) throw new ApiError(404, "not_found", "Mock 支付未启用");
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

  app.post("/api/admin/membership/plans", { preHandler: requireAdmin }, async (req, reply) => {
    const plan = await transaction(async (db) => {
      await liveAdminSession(db, req);
      const saved = await upsertPlan(asObject(req.body));
      await audit(req, "membership.plan.save", saved.id, saved, true);
      return saved;
    });
    return ok(reply, plan);
  });

  app.get("/api/admin/membership/orders", { preHandler: requireAdmin }, async (req, reply) => {
    const { limit, offset } = pageOf(req.query as Record<string, unknown>, 20, 100);
    const rows = await queryAll<OrderRow>(`SELECT * FROM membership_orders ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, [limit, offset]);
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM membership_orders`, []);
    ok(reply, { items: rows, total: Number(total?.n ?? 0), limit, offset });
  });

  app.post("/api/admin/membership/orders/:id/refund", { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body ? asObject(req.body) : {};
    const result = await transaction(async (db) => {
      await liveAdminSession(db, req);
      const refunded = await refundOrder(id, req.user!.id, String(body.reason ?? "管理员退款"));
      await audit(req, "membership.refund", id, refunded, true);
      return refunded;
    });
    ok(reply, result);
  });

  app.post("/api/admin/membership/reclaim", { preHandler: requireAdmin }, async (req, reply) => {
    const result = await transaction(async (db) => {
      await liveAdminSession(db, req);
      const reclaimed = await reclaimExpired();
      await audit(req, "membership.reclaim", "membership", reclaimed, true);
      return reclaimed;
    });
    return ok(reply, result);
  });
}
