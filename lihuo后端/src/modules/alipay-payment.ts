import type { FastifyInstance } from "fastify";

import { verifyAlipayNotification, type AlipayTrade } from "../core/alipay.ts";
import { alipayMode } from "../core/alipay-state.ts";
import { auditSystem } from "../core/audit.ts";
import { ApiError } from "../http/context.ts";
import { applyAlipayMembership } from "./membership.ts";
import { applyAlipayPointOrder } from "./point-shop.ts";

export default async function alipayPaymentRoutes(app: FastifyInstance) {
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => done(null, body));
  app.post("/api/payments/alipay/notify", async (req, reply) => {
    let trade: AlipayTrade | undefined;
    try {
      if (typeof req.body !== "string") throw new ApiError(415, "invalid_callback_content", "支付宝回调必须使用表单编码");
      trade = verifyAlipayNotification(req.body);
      if (trade.orderId.startsWith("mo_")) await applyAlipayMembership(trade);
      else if (trade.orderId.startsWith("po_")) await applyAlipayPointOrder(trade);
      else throw new ApiError(404, "order_not_found", "支付宝订单不存在");
      await auditSystem("payment.alipay.notify", trade.orderId, { environment: alipayMode(), result: "accepted", status: trade.status, amountCents: trade.amountCents });
      return reply.type("text/plain").send("success");
    } catch (error) {
      await auditSystem("payment.alipay.notify", trade?.orderId ?? "alipay", { environment: alipayMode(), result: error instanceof ApiError ? error.code : "internal_error" });
      throw error;
    }
  });
}
