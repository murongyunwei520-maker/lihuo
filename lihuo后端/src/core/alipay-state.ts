import { now } from "../db.ts";
import { execute, queryOne } from "../dal/index.ts";
import { env } from "../env.ts";
import { ApiError } from "../http/context.ts";

export const alipayMode = () => env.payment.alipay.sandbox ? "sandbox" : "live";

export async function alipaySalesEnabled() {
  if (env.payment.driver !== "alipay") return false;
  const row = await queryOne<{ status: string }>(`SELECT status FROM payment_events WHERE provider = 'alipay' AND event_id = 'channel:enabled'`);
  return row?.status !== "disabled";
}

export async function setAlipaySales(enabled: boolean) {
  await execute(`INSERT INTO payment_events (provider, event_id, order_id, status, amount_cents, created_at)
    VALUES ('alipay', 'channel:enabled', '', ?, 0, ?) ON CONFLICT(provider, event_id) DO UPDATE SET status = excluded.status, created_at = excluded.created_at`, [enabled ? "enabled" : "disabled", now()]);
}

export async function assertAlipayMode(orderId: string, verified = false) {
  const key = `mode:${orderId}`;
  if (verified) await execute(`INSERT INTO payment_events (provider, event_id, order_id, status, amount_cents, created_at)
    VALUES ('alipay', ?, ?, ?, 0, ?) ON CONFLICT(provider, event_id) DO NOTHING`, [key, orderId, alipayMode(), now()]);
  const row = await queryOne<{ status: string }>(`SELECT status FROM payment_events WHERE provider = 'alipay' AND event_id = ?`, [key]);
  if (row && row.status !== alipayMode()) throw new ApiError(409, "alipay_environment_mismatch", "订单属于另一个支付宝环境");
  return row?.status ?? null;
}
