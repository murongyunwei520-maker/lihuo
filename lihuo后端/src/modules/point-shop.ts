import type { FastifyInstance } from "fastify";

import { env } from "../env.ts";
import { now } from "../db.ts";
import { execute, queryAll, queryOne, transaction } from "../dal/index.ts";
import { newId } from "../core/session.ts";
import { ApiError, asInt, asObject, asString, ok, pageOf, requireAdmin, requireUser } from "../http/context.ts";
import { credit } from "./billing.ts";
import { awardPoints } from "./points.ts";
import { alipayCheckout, queryAlipayTrade, type AlipayTrade } from "../core/alipay.ts";
import { alipaySalesEnabled, assertAlipayMode } from "../core/alipay-state.ts";
import { liveAdminSession } from "../core/admin-login-factor.ts";
import { audit } from "../core/audit.ts";

/**
 * 积分套餐与充值订单。
 *
 * 与 `points.ts` 的分工：
 * - `points.ts` 管积分本身的余额与流水（唯一入账口是 `awardPoints`）；
 * - 本模块管「用钱买积分」：套餐定价、下单、支付确认、退款。
 *
 * 关键约束：
 * - 下单时把套餐名、单价、积分数**快照**进订单，之后改套餐不影响已下单的记录；
 * - 支付成功才入账，入账用 `refId = order:<id>` 保证重复确认不会重复加积分；
 * - 退款走 `revoke` 反向流水，积分不足时拒绝（不产生负余额）。
 */

interface PackageRow {
  id: string;
  name: string;
  subtitle: string;
  price_cents: number;
  points: number;
  bonus_points: number;
  credit_cents: number;
  badge: string | null;
  highlights: string;
  recommended: number;
  enabled: number;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

interface OrderRow {
  id: string;
  user_id: number;
  package_id: string;
  package_name: string;
  price_cents: number;
  points: number;
  credit_cents: number;
  status: string;
  payment_method: string | null;
  paid_at: number | null;
  confirmed_by: number | null;
  transaction_id: number | null;
  credit_transaction_id: number | null;
  remark: string | null;
  created_at: number;
  updated_at: number;
}

const ORDER_STATUS = ["pending", "paid", "cancelled", "refunded"] as const;

function toPackage(row: PackageRow) {
  let highlights: string[] = [];
  try {
    const parsed = JSON.parse(row.highlights);
    highlights = Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    highlights = [];
  }
  return {
    id: row.id,
    name: row.name,
    subtitle: row.subtitle,
    priceCents: row.price_cents,
    points: row.points,
    bonusPoints: row.bonus_points,
    totalPoints: row.points + row.bonus_points,
    creditCents: row.credit_cents,
    badge: row.badge,
    highlights,
    recommended: Boolean(row.recommended),
    enabled: Boolean(row.enabled),
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toOrder(row: OrderRow) {
  return {
    id: row.id,
    userId: row.user_id,
    packageId: row.package_id,
    packageName: row.package_name,
    priceCents: row.price_cents,
    points: row.points,
    creditCents: row.credit_cents,
    status: row.status,
    paymentMethod: row.payment_method,
    paidAt: row.paid_at,
    confirmBy: row.confirmed_by,
    transactionId: row.transaction_id,
    creditTransactionId: row.credit_transaction_id,
    remark: row.remark,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function readHighlights(value: unknown): string {
  if (value === undefined) return "[]";
  if (!Array.isArray(value)) throw new ApiError(400, "invalid_param", "权益说明必须是字符串数组");
  const items = value.map((item) => String(item).trim()).filter(Boolean).slice(0, 8);
  return JSON.stringify(items);
}

/** 支付成功：改成 paid 并把套餐承诺的积分/生成额度原子入账。 */
export async function settleOrder(order: OrderRow, input: { method: string; operatorId?: number | null; remark?: string | null }): Promise<OrderRow> {
  if ((order.payment_method === "alipay") !== (input.method === "alipay")) throw new ApiError(409, "payment_method_mismatch", "订单与支付渠道不匹配");
  if (order.status === "paid") return order;
  if (order.status !== "pending") throw new ApiError(409, "order_not_payable", "订单当前状态不能支付");

  return transaction(async (db) => {
    const ts = now();
    // 状态迁移必须检查 affectedRows：并发支付时只有一个能拿到 pending，
    // 否则两个请求都会往下走去发积分（第二个被 ref 唯一约束拦下并回滚，
    // 表现为「已付款却报 409」）。抢不到时按当前真实状态返回，保持幂等。
    const moved = await db.execute(
      `UPDATE point_orders SET status = 'paid', payment_method = ?, paid_at = ?, confirmed_by = ?, remark = COALESCE(?, remark), updated_at = ?
       WHERE id = ? AND status = 'pending'`,
      [input.method, ts, input.operatorId ?? null, input.remark ?? null, ts, order.id],
    );
    if (moved.affectedRows === 0) {
      const fresh = await db.queryOne<OrderRow>(`SELECT * FROM point_orders WHERE id = ?`, [order.id]);
      if (fresh && fresh.status === "paid") return fresh;
      throw new ApiError(409, "order_not_payable", "订单当前状态不能支付");
    }
    const reason = `充值 ${order.package_name}（¥${(order.price_cents / 100).toFixed(2)}）`;
    const pointAward = order.points > 0
      ? await awardPoints({
          userId: order.user_id,
          amount: order.points,
          kind: "recharge",
          reason,
          operatorId: input.operatorId ?? null,
          refId: `order:${order.id}:points`,
        })
      : null;
    const creditAward = order.credit_cents > 0
      ? await credit({
          userId: order.user_id,
          amountCents: order.credit_cents,
          kind: "recharge",
          reason,
          operatorId: input.operatorId ?? null,
          refId: `order:${order.id}:credit`,
        })
      : null;
    await db.execute(
      `UPDATE point_orders SET transaction_id = ?, credit_transaction_id = ?, updated_at = ? WHERE id = ?`,
      [pointAward?.transactionId ?? null, creditAward?.transactionId ?? null, ts, order.id],
    );
    // 重新读一次：备注等字段以库里为准，避免响应用旧内存值
    return (await db.queryOne<OrderRow>(`SELECT * FROM point_orders WHERE id = ?`, [order.id]))!;
  });
}

export async function applyAlipayPointOrder(trade: AlipayTrade) {
  const order = await queryOne<OrderRow>(`SELECT * FROM point_orders WHERE id = ? AND payment_method = 'alipay'`, [trade.orderId]);
  if (!order) throw new ApiError(404, "order_not_found", "支付宝积分订单不存在");
  if (Number(order.price_cents) !== trade.amountCents) throw new ApiError(400, "amount_mismatch", "回调金额与订单不一致");
  await assertAlipayMode(order.id, true);
  if (order.status === "refunded" || order.status === "refund_pending") return;
  if (trade.status === "paid") await settleOrder(order, { method: "alipay", remark: `支付宝交易号：${trade.tradeNo}` });
  if (trade.status === "closed") await execute(`UPDATE point_orders SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'pending'`, [now(), order.id]);
}

/**
 * 订单退款核心：状态迁移（paid→refunded）与扣回积分在同一个事务里。
 * 并发退款时只有命中 paid 的那一次会扣积分，其余直接 409。
 */
export async function refundPointOrder(
  orderId: string,
  input: { reason: string; operatorId: number | null; prepareAlipay?: boolean },
): Promise<OrderRow> {
  const order = await queryOne<OrderRow>(`SELECT * FROM point_orders WHERE id = ?`, [orderId]);
  if (!order) throw new ApiError(404, "order_not_found", "订单不存在");
  if ((order.payment_method === "alipay") !== Boolean(input.prepareAlipay)) throw new ApiError(409, "refund_channel_mismatch", "请在退款管理中处理支付宝订单");
  if (order.status !== "paid") throw new ApiError(409, "order_not_refundable", "只有已支付订单可以退款");

  await transaction(async (db) => {
    await db.queryOne(`SELECT id FROM users WHERE id = ?`, [order.user_id], { lock: "update" });
    const moved = await db.execute(
      `UPDATE point_orders SET status = ?, updated_at = ? WHERE id = ? AND status = 'paid'`,
      [input.prepareAlipay ? "refund_pending" : "refunded", now(), order.id],
    );
    if (moved.affectedRows === 0) throw new ApiError(409, "order_not_refundable", "只有已支付订单可以退款");
    const reason = `退款 ${order.package_name}：${input.reason}`;
    if (order.points > 0) {
      await awardPoints({
        userId: order.user_id,
        amount: -order.points,
        kind: "revoke",
        reason,
        operatorId: input.operatorId,
        refId: `refund:${order.id}:points`,
      });
    }
    if (order.credit_cents > 0) {
      await credit({
        userId: order.user_id,
        amountCents: -order.credit_cents,
        kind: "refund",
        reason,
        operatorId: input.operatorId,
        refId: `refund:${order.id}:credit`,
      });
    }
  });
  return (await queryOne<OrderRow>(`SELECT * FROM point_orders WHERE id = ?`, [order.id]))!;
}

export default async function pointShopRoutes(app: FastifyInstance): Promise<void> {
  /* ------------------------------ 用户侧 ------------------------------ */

  app.get("/api/point-packages", async (_req, reply) => {
    const rows = await queryAll<PackageRow>(
      `SELECT * FROM point_packages WHERE enabled = 1 ORDER BY sort_order ASC, price_cents ASC`,
    );
    return ok(reply, {
      items: rows.map(toPackage),
      // 前端据此决定是「点击立即到账」还是「下单后等确认」
      paymentDriver: env.payment.driver === "alipay" && !await alipaySalesEnabled() ? "unavailable" : env.payment.driver,
    });
  });

  app.post("/api/point-orders", { preHandler: requireUser }, async (req, reply) => {
    const body = asObject(req.body);
    const packageId = asString(body.packageId, "套餐", { max: 64 });
    const pkg = await queryOne<PackageRow>(`SELECT * FROM point_packages WHERE id = ? AND enabled = 1`, [packageId]);
    if (!pkg) throw new ApiError(404, "package_not_found", "套餐不存在或已下架");

    const provider = env.payment.driver === "alipay" ? "alipay" : null;
    if (provider && !await alipaySalesEnabled()) throw new ApiError(503, "alipay_sales_paused", "支付宝暂停新支付");
    if (provider && Number(pkg.price_cents) <= 0) throw new ApiError(409, "invalid_payment_amount", "该套餐未配置有效售价");
    const id = newId("po_");
    const ts = now();
    await transaction(async (db) => {
      if (provider) await assertAlipayMode(id, true);
      await db.execute(
      `INSERT INTO point_orders (id, user_id, package_id, package_name, price_cents, points, credit_cents, currency, status, payment_method, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'CNY', 'pending', ?, ?, ?)`,
      [id, req.user!.id, pkg.id, pkg.name, pkg.price_cents, pkg.points + pkg.bonus_points, pkg.credit_cents, provider, ts, ts],
      );
    });
    const order = (await queryOne<OrderRow>(`SELECT * FROM point_orders WHERE id = ?`, [id]))!;
    return ok(reply, { order: toOrder(order), paymentDriver: env.payment.driver }, 201);
  });

  const ownedOrder = async (id: string, userId: number) => {
    const order = await queryOne<OrderRow>(`SELECT * FROM point_orders WHERE id = ? AND user_id = ?`, [id, userId]);
    if (!order) throw new ApiError(404, "order_not_found", "订单不存在");
    return order;
  };

  app.post("/api/point-orders/:id/checkout", { preHandler: requireUser }, async (req, reply) => {
    const order = await ownedOrder((req.params as { id: string }).id, req.user!.id);
    if (order.payment_method !== "alipay" || order.status !== "pending") throw new ApiError(409, "order_not_payable", "订单当前状态不能发起支付宝支付");
    return ok(reply, { checkoutUrl: await alipayCheckout(order.id, Number(order.price_cents), order.package_name, "/points", /Android|iPhone|iPad/i.test(req.headers["user-agent"] ?? "")) });
  });

  app.post("/api/point-orders/:id/check", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const order = await ownedOrder(id, req.user!.id);
    if (order.payment_method !== "alipay" || order.status !== "pending") return ok(reply, toOrder(order));
    const trade = await queryAlipayTrade(id);
    if (trade) await applyAlipayPointOrder(trade);
    return ok(reply, toOrder(await ownedOrder(id, req.user!.id)));
  });

  app.post("/api/point-orders/:id/pay", { preHandler: requireUser }, async (req, reply) => {
    const params = req.params as Record<string, string>;
    const id = asString(params.id, "订单号", { max: 64 });
    const order = await queryOne<OrderRow>(`SELECT * FROM point_orders WHERE id = ? AND user_id = ?`, [id, req.user!.id]);
    if (!order) throw new ApiError(404, "order_not_found", "订单不存在");
    if (env.payment.driver !== "mock") {
      throw new ApiError(400, "manual_payment", "当前为人工确认模式：请完成转账后联系管理员确认到账");
    }
    if (env.nodeEnv === "production") {
      // 双保险：即使有人把 PAYMENT_DRIVER 改回 mock，生产也不会执行自助支付
      throw new ApiError(403, "mock_payment_forbidden", "生产环境不支持自助支付");
    }

    const paid = await settleOrder(order, { method: "mock" });
    const balance = (await queryOne<{ points: number }>(`SELECT points FROM users WHERE id = ?`, [order.user_id]))?.points ?? 0;
    return ok(reply, { order: toOrder(paid), balance });
  });

  app.post("/api/point-orders/:id/cancel", { preHandler: requireUser }, async (req, reply) => {
    const params = req.params as Record<string, string>;
    const id = asString(params.id, "订单号", { max: 64 });
    const ts = now();
    const result = await execute(
      `UPDATE point_orders SET status = 'cancelled', updated_at = ?
       WHERE id = ? AND user_id = ? AND status = 'pending' AND (payment_method IS NULL OR payment_method <> 'alipay')`,
      [ts, id, req.user!.id],
    );
    if (result.affectedRows === 0) throw new ApiError(409, "order_not_cancellable", "订单不存在或已不能取消");
    return ok(reply, { cancelled: id });
  });

  app.get("/api/me/point-orders", { preHandler: requireUser }, async (req, reply) => {
    const { limit, offset, page } = pageOf(req.query as Record<string, unknown>, 20, 100);
    const rows = await queryAll<OrderRow>(
      `SELECT * FROM point_orders WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      [req.user!.id, limit, offset],
    );
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM point_orders WHERE user_id = ?`, [req.user!.id]);
    return ok(reply, { items: rows.map(toOrder), total: Number(total?.n ?? 0), page, limit });
  });

  /* ------------------------------ 管理端 ------------------------------ */

  app.get("/api/admin/point-packages", { preHandler: requireAdmin }, async (_req, reply) => {
    const rows = await queryAll<PackageRow>(`SELECT * FROM point_packages ORDER BY sort_order ASC, price_cents ASC`);
    return ok(reply, { items: rows.map(toPackage) });
  });

  app.post("/api/admin/point-packages", { preHandler: requireAdmin }, async (req, reply) => {
    const body = asObject(req.body);
    const name = asString(body.name, "套餐名", { max: 32 }).trim();
    const priceCents = asInt(body.priceCents, "价格（分）", { min: 1 });
    const points = asInt(body.points ?? 0, "基础积分", { min: 0 });
    const bonusPoints = body.bonusPoints === undefined ? 0 : asInt(body.bonusPoints, "赠送积分", { min: 0 });
    const creditCents = body.creditCents === undefined ? 0 : asInt(body.creditCents, "生成额度（分）", { min: 0 });
    if (points + bonusPoints + creditCents <= 0) throw new ApiError(400, "empty_package", "套餐至少要包含积分或生成额度");

    const id = newId("pk_");
    const ts = now();
    await execute(
      `INSERT INTO point_packages (id, name, subtitle, price_cents, points, bonus_points, credit_cents, badge, highlights, recommended, enabled, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        name,
        body.subtitle ? asString(body.subtitle, "副标题", { max: 60 }) : "",
        priceCents,
        points,
        bonusPoints,
        creditCents,
        body.badge ? asString(body.badge, "角标", { max: 12 }) : null,
        readHighlights(body.highlights),
        body.recommended ? 1 : 0,
        body.enabled === false ? 0 : 1,
        body.sortOrder === undefined ? 0 : asInt(body.sortOrder, "排序", { min: 0, max: 9999 }),
        ts,
        ts,
      ],
    );
    const row = (await queryOne<PackageRow>(`SELECT * FROM point_packages WHERE id = ?`, [id]))!;
    await audit(req, "point_package.create", id, { priceCents, points, bonusPoints, creditCents });
    return ok(reply, toPackage(row), 201);
  });

  app.patch("/api/admin/point-packages/:id", { preHandler: requireAdmin }, async (req, reply) => {
    const params = req.params as Record<string, string>;
    const id = asString(params.id, "套餐 ID", { max: 64 });
    const existing = await queryOne<PackageRow>(`SELECT * FROM point_packages WHERE id = ?`, [id]);
    if (!existing) throw new ApiError(404, "package_not_found", "套餐不存在");
    const body = asObject(req.body);

    const sets: string[] = [];
    const values: unknown[] = [];
    const push = (column: string, value: unknown) => {
      sets.push(`${column} = ?`);
      values.push(value);
    };

    if (body.name !== undefined) push("name", asString(body.name, "套餐名", { max: 32 }).trim());
    if (body.subtitle !== undefined) push("subtitle", asString(body.subtitle, "副标题", { max: 60, optional: true }));
    if (body.priceCents !== undefined) push("price_cents", asInt(body.priceCents, "价格（分）", { min: 1 }));
    if (body.points !== undefined) push("points", asInt(body.points, "基础积分", { min: 0 }));
    if (body.bonusPoints !== undefined) push("bonus_points", asInt(body.bonusPoints, "赠送积分", { min: 0 }));
    if (body.creditCents !== undefined) push("credit_cents", asInt(body.creditCents, "生成额度（分）", { min: 0 }));
    if (body.badge !== undefined) push("badge", body.badge ? asString(body.badge, "角标", { max: 12 }) : null);
    if (body.highlights !== undefined) push("highlights", readHighlights(body.highlights));
    if (body.recommended !== undefined) push("recommended", body.recommended ? 1 : 0);
    if (body.enabled !== undefined) push("enabled", body.enabled ? 1 : 0);
    if (body.sortOrder !== undefined) push("sort_order", asInt(body.sortOrder, "排序", { min: 0, max: 9999 }));

    if (!sets.length) throw new ApiError(400, "nothing_to_update", "没有需要更新的字段");
    const nextPoints = body.points === undefined ? existing.points : Number(values[sets.indexOf("points = ?")]);
    const nextBonusPoints = body.bonusPoints === undefined ? existing.bonus_points : Number(values[sets.indexOf("bonus_points = ?")]);
    const nextCreditCents = body.creditCents === undefined ? existing.credit_cents : Number(values[sets.indexOf("credit_cents = ?")]);
    if (nextPoints + nextBonusPoints + nextCreditCents <= 0) {
      throw new ApiError(400, "empty_package", "套餐至少要包含积分或生成额度");
    }
    sets.push("updated_at = ?");
    values.push(now(), id);
    await execute(`UPDATE point_packages SET ${sets.join(", ")} WHERE id = ?`, values);

    const row = (await queryOne<PackageRow>(`SELECT * FROM point_packages WHERE id = ?`, [id]))!;
    await audit(req, "point_package.update", id, { fields: Object.keys(body) });
    return ok(reply, toPackage(row));
  });

  app.delete("/api/admin/point-packages/:id", { preHandler: requireAdmin }, async (req, reply) => {
    const params = req.params as Record<string, string>;
    const id = asString(params.id, "套餐 ID", { max: 64 });
    const existing = await queryOne<PackageRow>(`SELECT * FROM point_packages WHERE id = ?`, [id]);
    if (!existing) throw new ApiError(404, "package_not_found", "套餐不存在");

    // 有订单引用的套餐不物理删除，只下架，避免历史订单失去可读的套餐信息
    const used = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM point_orders WHERE package_id = ?`, [id]);
    if (Number(used?.n ?? 0) > 0) {
      await execute(`UPDATE point_packages SET enabled = 0, updated_at = ? WHERE id = ?`, [now(), id]);
      await audit(req, "point_package.disable", id, { reason: "has_orders" });
      return ok(reply, { disabled: id, reason: "该套餐已有订单，改为下架" });
    }
    await execute(`DELETE FROM point_packages WHERE id = ?`, [id]);
    await audit(req, "point_package.delete", id, {});
    return ok(reply, { deleted: id });
  });

  app.get("/api/admin/point-orders", { preHandler: requireAdmin }, async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const { limit, offset, page } = pageOf(query, 20, 100);
    const status = String(query.status ?? "").trim();
    const q = String(query.q ?? "").trim();

    const clauses: string[] = [];
    const params: unknown[] = [];
    if ((ORDER_STATUS as readonly string[]).includes(status)) {
      clauses.push("o.status = ?");
      params.push(status);
    }
    if (q) {
      clauses.push("(o.id LIKE ? OR o.package_name LIKE ? OR u.username LIKE ?)");
      params.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";

    const rows = await queryAll<OrderRow & { username: string }>(
      `SELECT o.*, u.username FROM point_orders o JOIN users u ON u.id = o.user_id
       ${where} ORDER BY o.created_at DESC, o.id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    const total = await queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM point_orders o JOIN users u ON u.id = o.user_id ${where}`,
      params,
    );
    const revenue = await queryOne<{ cents: number | null }>(`SELECT SUM(price_cents) AS cents FROM point_orders WHERE status = 'paid'`);
    const pending = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM point_orders WHERE status = 'pending'`);

    return ok(reply, {
      items: rows.map((row) => ({ ...toOrder(row), username: row.username })),
      total: Number(total?.n ?? 0),
      page,
      limit,
      stats: { revenueCents: Number(revenue?.cents ?? 0), pendingOrders: Number(pending?.n ?? 0) },
    });
  });

  /** 人工确认到账（转账/线下支付）；重复确认直接返回已支付状态 */
  app.post("/api/admin/point-orders/:id/confirm", { preHandler: requireAdmin }, async (req, reply) => {
    const params = req.params as Record<string, string>;
    const id = asString(params.id, "订单号", { max: 64 });
    const updated = await transaction(async db => {
      await liveAdminSession(db, req);
      const order = await db.queryOne<OrderRow>(`SELECT * FROM point_orders WHERE id = ?`, [id]);
      if (!order) throw new ApiError(404, "order_not_found", "订单不存在");
      const body = asObject(req.body ?? {});
      const remark = body.remark ? asString(body.remark, "备注", { max: 200 }) : null;

      const paid = await settleOrder(order, { method: "manual", operatorId: req.user!.id, remark });

      // 资金类操作必须留痕：谁、哪一单、多少钱、什么时候、为什么
      await db.execute(
        `INSERT INTO audit_logs (user_id, username, action, target, detail, ip, created_at) VALUES (?, ?, 'point_order.confirm', ?, ?, ?, ?)`,
        [
          req.user!.id,
          req.user!.username,
          `point_order:${order.id}`,
          JSON.stringify({
            orderId: order.id,
            buyerId: order.user_id,
            currency: "CNY",
            originalCents: order.price_cents,
            confirmedCents: order.price_cents,
            points: order.points,
            remark: remark ?? null,
            confirmedAt: now(),
          }).slice(0, 2000),
          req.ip,
          now(),
        ],
      );
      return paid;
    });
    return ok(reply, toOrder(updated));
  });

  /** 退款：回收已发放的积分；积分已被花掉时拒绝，避免负余额 */
  app.post("/api/admin/point-orders/:id/refund", { preHandler: requireAdmin }, async (req, reply) => {
    const params = req.params as Record<string, string>;
    const id = asString(params.id, "订单号", { max: 64 });
    const updated = await transaction(async db => {
      await liveAdminSession(db, req);
      const order = await db.queryOne<OrderRow>(`SELECT * FROM point_orders WHERE id = ?`, [id]);
      if (!order) throw new ApiError(404, "order_not_found", "订单不存在");
      if (order.payment_method === "alipay") throw new ApiError(409, "alipay_refund_unavailable", "请在退款管理中处理支付宝订单");
      if (order.status !== "paid") throw new ApiError(409, "order_not_refundable", "只有已支付订单可以退款");

      const body = asObject(req.body ?? {});
      const reason = body.reason ? asString(body.reason, "退款原因", { max: 200 }) : "订单退款";

      const refunded = await refundPointOrder(order.id, { reason, operatorId: req.user!.id });
      await db.execute(
        `INSERT INTO audit_logs (user_id, username, action, target, detail, ip, created_at) VALUES (?, ?, 'point_order.refund', ?, ?, ?, ?)`,
        [
          req.user!.id,
          req.user!.username,
          `point_order:${order.id}`,
          JSON.stringify({ orderId: order.id, buyerId: order.user_id, amountCents: order.price_cents, points: order.points, reason }).slice(0, 2000),
          req.ip,
          now(),
        ],
      );
      return refunded;
    });
    return ok(reply, toOrder(updated));
  });
}
