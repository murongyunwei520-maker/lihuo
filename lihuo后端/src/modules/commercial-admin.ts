import type { FastifyInstance, FastifyRequest } from "fastify";

import { now, parseJson } from "../db.ts";
import { execute, queryAll, queryOne, transaction } from "../dal/index.ts";
import { env } from "../env.ts";
import { alipayCheckout, alipayConfiguration, confirmAlipayRefund, queryAlipayTrade } from "../core/alipay.ts";
import { alipayMode, alipaySalesEnabled, assertAlipayMode, setAlipaySales } from "../core/alipay-state.ts";
import { liveAdminSession } from "../core/admin-login-factor.ts";
import { audit } from "../core/audit.ts";
import { ApiError, asBool, asObject, asString, ok, pageOf, requireAdmin } from "../http/context.ts";
import { applyAlipayMembership, refundOrder, revokeRefundedMembership } from "./membership.ts";
import { applyAlipayPointOrder, refundPointOrder } from "./point-shop.ts";

const ORDER_ROWS = `(SELECT 'points' AS kind, id, user_id, package_name AS name, price_cents, points, credit_cents, status,
  payment_method AS provider, paid_at, CASE WHEN status = 'refunded' THEN updated_at END AS refunded_at,
  created_at, CAST(NULL AS INTEGER) AS days, CAST(NULL AS TEXT) AS entitlements FROM point_orders
  UNION ALL SELECT 'membership', id, user_id, plan_name, price_cents, 0, credit_cents, status,
  provider, paid_at, refunded_at, created_at, days, entitlements FROM membership_orders)`;
const ORDER_FROM = `FROM ${ORDER_ROWS} o LEFT JOIN users u ON u.id = o.user_id
  LEFT JOIN payment_events mode ON mode.provider = 'alipay' AND mode.event_id = 'mode:' || o.id`;
const CASH = `(o.provider = 'manual' OR (o.provider = 'alipay' AND mode.status = 'live'))`;

type Order = { kind: "points" | "membership"; id: string; user_id: number; username: string | null; name: string;
  price_cents: number; points: number; credit_cents: number; status: string; provider: string | null; environment: string | null;
  paid_at: number | null; refunded_at: number | null; created_at: number; days: number | null; entitlements: string | null };

function shape(row: Order) {
  const { purchase_points = 0, ...entitlements } = parseJson<Record<string, number>>(row.entitlements ?? "{}", {});
  return { id: row.id, kind: row.kind, userId: Number(row.user_id), username: row.username, name: row.name,
    priceCents: Number(row.price_cents), points: row.kind === "points" ? Number(row.points) : purchase_points,
    creditCents: Number(row.credit_cents), status: row.status, provider: row.provider,
    environment: row.environment, createdAt: Number(row.created_at), paidAt: row.paid_at == null ? null : Number(row.paid_at),
    refundedAt: row.refunded_at == null ? null : Number(row.refunded_at), days: row.days, entitlements };
}

async function orderOf(id: string) {
  const row = await queryOne<Order>(`SELECT o.*, u.username, mode.status AS environment ${ORDER_FROM} WHERE o.id = ?`, [id]);
  if (!row) throw new ApiError(404, "order_not_found", "订单不存在");
  return row;
}

async function checkOrder(req: FastifyRequest, order: Order) {
  if (order.provider !== "alipay") return { source: "local", found: true, status: order.status };
  await assertAlipayMode(order.id);
  const trade = await queryAlipayTrade(order.id);
  if (!trade) return { source: alipayMode(), found: false, status: order.status };
  if (trade.amountCents !== Number(order.price_cents)) throw new ApiError(409, "amount_mismatch", "支付宝订单金额与平台订单不一致");
  await transaction(async (db) => {
    await liveAdminSession(db, req);
    await assertAlipayMode(order.id, true);
    if (order.status === "pending") {
      if (order.kind === "membership") await applyAlipayMembership(trade);
      else await applyAlipayPointOrder(trade);
    }
    await audit(req, "payment.order.check", order.id, { source: alipayMode(), found: true, status: trade.status }, true);
  });
  return { source: alipayMode(), found: true, status: trade.status };
}

async function finishRefund(req: FastifyRequest, order: Order) {
  const ts = now();
  await transaction(async (db) => {
    await db.queryOne(`SELECT id FROM users WHERE id = ?`, [order.user_id], { lock: "update" });
    const changed = order.kind === "points"
      ? await db.execute(`UPDATE point_orders SET status = 'refunded', updated_at = ? WHERE id = ? AND status = 'refund_pending'`, [ts, order.id])
      : await db.execute(`UPDATE membership_orders SET status = 'refunded', refunded_at = ?, updated_at = ? WHERE id = ? AND status = 'refund_pending'`, [ts, ts, order.id]);
    if (!changed.affectedRows) return;
    if (order.kind === "membership") await revokeRefundedMembership(order.id, order.user_id, ts);
    await audit(req, "payment.refund.completed", order.id, { kind: order.kind, environment: alipayMode(), amountCents: Number(order.price_cents) }, true);
  });
}

export default async function commercialAdminRoutes(app: FastifyInstance) {
  const options = { preHandler: requireAdmin };
  const channel = async () => ({ ...alipayConfiguration(), driver: env.payment.driver, environment: alipayMode(), enabled: await alipaySalesEnabled() });
  app.get("/api/admin/commerce/alipay", options, async (_req, reply) => ok(reply, await channel()));
  app.patch("/api/admin/commerce/alipay", options, async (req, reply) => {
    const enabled = asBool(asObject(req.body).enabled, "enabled");
    if (env.payment.driver !== "alipay" || (enabled && !alipayConfiguration().ready)) throw new ApiError(409, "alipay_config_incomplete", "请在服务端配置支付宝支付驱动和凭证");
    await transaction(async (db) => {
      await liveAdminSession(db, req);
      await setAlipaySales(enabled);
      await audit(req, "payment.alipay.toggle", "alipay", { enabled, environment: alipayMode() }, true);
    });
    return ok(reply, await channel());
  });
  app.post("/api/admin/commerce/alipay/check", options, async (req, reply) => {
    const result = await channel();
    await audit(req, "payment.alipay.config_check", "alipay", { ready: result.ready, environment: result.environment, checks: result.checks });
    return ok(reply, result);
  });
  app.post("/api/admin/commerce/alipay/test", options, async (req, reply) => {
    const orderId = asString(asObject(req.body).orderId, "订单号", { max: 64 });
    const order = await orderOf(orderId);
    if (order.provider !== "alipay") throw new ApiError(409, "alipay_order_required", "请填写支付宝订单号");
    await assertAlipayMode(orderId);
    try {
      const trade = await queryAlipayTrade(orderId);
      const result = { environment: alipayMode(), found: Boolean(trade), status: trade?.status ?? null, amountCents: trade?.amountCents ?? null };
      await audit(req, "payment.alipay.test", orderId, result);
      return ok(reply, result);
    } catch (error) {
      await audit(req, "payment.alipay.test", orderId, { environment: alipayMode(), error: error instanceof ApiError ? error.code : "internal_error" });
      throw error;
    }
  });
  app.post("/api/admin/commerce/alipay/sandbox-checkout", options, async (req, reply) => {
    if (alipayMode() !== "sandbox") throw new ApiError(409, "alipay_sandbox_required", "仅支付宝沙箱允许测试收银台");
    const orderId = asString(asObject(req.body).orderId, "订单号", { max: 64 });
    const order = await orderOf(orderId);
    if (order.provider !== "alipay" || order.status !== "pending" || order.environment !== "sandbox") {
      throw new ApiError(409, "alipay_sandbox_order_required", "请填写尚未支付的支付宝沙箱订单号");
    }
    const checkoutUrl = await alipayCheckout(order.id, Number(order.price_cents), order.name, order.kind === "membership" ? "/membership" : "/points", false);
    await audit(req, "payment.alipay.sandbox_checkout", orderId, { amountCents: Number(order.price_cents) });
    return ok(reply, { checkoutUrl, environment: "sandbox" });
  });
  app.get("/api/admin/commerce/alipay/callbacks", options, async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const { limit, offset } = pageOf(query, 20, 100);
    const where = `WHERE action = 'payment.alipay.notify' AND LOWER(target) LIKE ?`;
    const params = [`%${String(query.q ?? "").toLowerCase()}%`];
    const rows = await queryAll<{ id: number; target: string; detail: string; created_at: number }>(`SELECT id, target, detail, created_at FROM audit_logs ${where} ORDER BY id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_logs ${where}`, params);
    return ok(reply, { items: rows.map((r) => ({ id: String(r.id), target: r.target, createdAt: Number(r.created_at), ...parseJson<Record<string, unknown>>(r.detail, {}) })), total: Number(total?.n ?? 0) });
  });

  app.get("/api/admin/commerce/orders", options, async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const { limit, offset } = pageOf(query, 20, 100);
    const clauses = ["1=1"];
    const params: unknown[] = [];
    if (query.kind === "points" || query.kind === "membership") { clauses.push("o.kind = ?"); params.push(query.kind); }
    if (query.refunds === "true") clauses.push("o.status IN ('paid','refund_pending','refunded')");
    if (typeof query.status === "string" && query.status) { clauses.push("o.status = ?"); params.push(query.status); }
    if (typeof query.environment === "string" && query.environment) { clauses.push("COALESCE(mode.status, o.provider, 'unclassified') = ?"); params.push(query.environment); }
    if (typeof query.q === "string" && query.q.trim()) {
      clauses.push("(LOWER(o.id) LIKE ? OR LOWER(o.name) LIKE ? OR LOWER(u.username) LIKE ?)");
      params.push(...Array(3).fill(`%${query.q.trim().toLowerCase()}%`));
    }
    const from = `${ORDER_FROM} WHERE ${clauses.join(" AND ")}`;
    const rows = await queryAll<Order>(`SELECT o.*, u.username, mode.status AS environment ${from} ORDER BY o.created_at DESC, o.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n ${from}`, params);
    return ok(reply, { items: rows.map(shape), total: Number(total?.n ?? 0) });
  });
  app.get("/api/admin/commerce/orders/:id", options, async (req, reply) => ok(reply, shape(await orderOf((req.params as { id: string }).id))));
  app.post("/api/admin/commerce/orders/:id/check", options, async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = await orderOf(id);
    const result = await checkOrder(req, order);
    if (result.source === "local" || !result.found) await audit(req, "payment.order.check", id, result);
    return ok(reply, { ...result, order: shape(await orderOf(id)) });
  });

  app.post("/api/admin/commerce/orders/:id/refund", options, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const queryOnly = body.queryOnly === true;
    const reason = asString(body.reason, "退款原因", { max: 200, optional: true }).trim();
    const order = await orderOf(id);
    if (order.status === "refunded") return ok(reply, shape(order));
    if (order.status !== "paid" && order.status !== "refund_pending") throw new ApiError(409, "order_not_refundable", "订单当前状态不能退款");
    if (order.status === "paid" && (queryOnly || !reason)) throw new ApiError(400, "refund_reason_required", "请填写退款原因");
    const isAlipay = order.provider === "alipay";
    if (isAlipay) {
      const known = await assertAlipayMode(id);
      if (!known) throw new ApiError(409, "alipay_environment_unknown", "请先查单核对历史订单的支付宝环境");
      if (!alipayConfiguration().ready || env.payment.driver !== "alipay") throw new ApiError(409, "alipay_config_incomplete", "支付宝配置不可用");
      if (order.status === "paid") {
        const trade = await queryAlipayTrade(id);
        if (!trade || trade.status !== "paid" || trade.amountCents !== Number(order.price_cents)) {
          throw new ApiError(409, "alipay_refund_trade_mismatch", "支付宝未确认该订单已按原金额收款");
        }
      }
    }
    if (order.status === "paid") {
      await transaction(async (db) => {
        await liveAdminSession(db, req);
        await db.queryOne(`SELECT id FROM users WHERE id = ?`, [order.user_id], { lock: "update" });
        if ((await orderOf(id)).status !== "paid") return;
        if (order.kind === "membership") await refundOrder(id, req.user!.id, reason, isAlipay);
        else await refundPointOrder(id, { reason, operatorId: req.user!.id, prepareAlipay: isAlipay });
        await audit(req, "payment.refund.prepare", id, { kind: order.kind, reason, provider: order.provider, amountCents: Number(order.price_cents) }, true);
      });
    }
    // 提交授权审计后才允许向支付宝发送请求。后续确认按原退款单对账。
    const dispatch = isAlipay && await transaction(async db => {
      await liveAdminSession(db, req);
      if ((await orderOf(id)).status !== "refund_pending") return false;
      if (!queryOnly) await audit(req, "payment.refund.authorize_submit", id, { amountCents: Number(order.price_cents) }, true);
      return true;
    });
    if (dispatch) {
      let confirmed = false;
      try {
        confirmed = await confirmAlipayRefund(id, Number(order.price_cents), reason || "原订单退款", !queryOnly);
        if (confirmed) await finishRefund(req, order);
      } finally {
        await audit(req, "payment.refund.check", id, { queryOnly, confirmed, environment: alipayMode() });
      }
    }
    return ok(reply, shape(await orderOf(id)));
  });

  app.get("/api/admin/commerce/finance", options, async (_req, reply) => {
    const rows = await queryAll<{ kind: string; gross: number; refunded: number; pending: number }>(`SELECT o.kind,
      SUM(CASE WHEN o.paid_at IS NOT NULL THEN o.price_cents ELSE 0 END) AS gross,
      SUM(CASE WHEN o.status = 'refunded' THEN o.price_cents ELSE 0 END) AS refunded,
      SUM(CASE WHEN o.status = 'refund_pending' THEN o.price_cents ELSE 0 END) AS pending
      ${ORDER_FROM} WHERE ${CASH} GROUP BY o.kind`);
    return ok(reply, { items: rows.map((row) => ({ kind: row.kind, grossCents: Number(row.gross), refundedCents: Number(row.refunded), pendingCents: Number(row.pending), netCents: Number(row.gross) - Number(row.refunded) })) });
  });
  app.get("/api/admin/commerce/finance/entries", options, async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const { limit, offset } = pageOf(query, 20, 100);
    const credit = query.type === "credit";
    const ledger = credit || query.type === "points";
    const source = ledger
      ? `(SELECT CAST(t.id AS TEXT) AS id, u.username AS label, t.kind, ${credit ? "t.amount_cents" : "t.amount"} AS amount, t.ref_id AS reference, t.created_at FROM ${credit ? "credit_transactions" : "point_transactions"} t LEFT JOIN users u ON u.id = t.user_id)`
      : `(SELECT o.id || ':paid' AS id, o.name AS label, 'receipt' AS kind, o.price_cents AS amount, o.id AS reference, o.paid_at AS created_at ${ORDER_FROM} WHERE ${CASH} AND o.paid_at IS NOT NULL
          UNION ALL SELECT o.id || ':refund', o.name, 'refund', -o.price_cents, o.id, o.refunded_at ${ORDER_FROM} WHERE ${CASH} AND o.status = 'refunded' AND o.refunded_at IS NOT NULL)`;
    const from = `FROM ${source} entries WHERE (LOWER(COALESCE(reference, '')) LIKE ? OR LOWER(COALESCE(label, '')) LIKE ?)`;
    const term = `%${String(query.q ?? "").trim().toLowerCase()}%`;
    const rows = await queryAll<{ id: string; label: string; kind: string; amount: number; reference: string | null; created_at: number }>(`SELECT * ${from} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, [term, term, limit, offset]);
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n ${from}`, [term, term]);
    return ok(reply, { items: rows.map((row) => ({ id: row.id, label: row.label, kind: row.kind, amount: Number(row.amount), reference: row.reference, createdAt: Number(row.created_at) })), total: Number(total?.n ?? 0) });
  });
}
