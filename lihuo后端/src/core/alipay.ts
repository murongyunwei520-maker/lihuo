import { AlipaySdk } from "alipay-sdk";
import { createPrivateKey, createPublicKey } from "node:crypto";

import { env } from "../env.ts";
import { ApiError } from "../http/context.ts";
import { alipaySalesEnabled, assertAlipayMode } from "./alipay-state.ts";

export type AlipayTrade = { orderId: string; tradeNo: string; amountCents: number; status: "paid" | "closed" | "pending" };

let client: AlipaySdk | undefined;

function sdk(): AlipaySdk {
  if (env.payment.driver !== "alipay") throw new ApiError(404, "alipay_disabled", "支付宝支付未启用");
  const { appId, privateKey, publicKey, sandbox } = env.payment.alipay;
  client ??= new AlipaySdk({
    appId, privateKey, alipayPublicKey: publicKey, keyType: "PKCS8", signType: "RSA2", camelcase: false,
    gateway: sandbox ? "https://openapi-sandbox.dl.alipaydev.com/gateway.do" : "https://openapi.alipay.com/gateway.do",
  });
  return client;
}

export function alipayConfiguration() {
  const { appId, sellerId, privateKey, publicKey, notifyUrl, sandbox } = env.payment.alipay;
  const rsaKey = (value: string, label: string, parse: typeof createPrivateKey | typeof createPublicKey) => {
    if (!value || (value.includes("-----BEGIN") && !value.startsWith(`-----BEGIN ${label}-----`))) return false;
    try { return parse(value.includes("-----BEGIN") ? value : `-----BEGIN ${label}-----\n${value}\n-----END ${label}-----`).asymmetricKeyType === "rsa"; }
    catch { return false; }
  };
  const url = URL.canParse(notifyUrl) ? new URL(notifyUrl) : null;
  const checks = { appId: Boolean(appId), sellerId: Boolean(sellerId), privateKey: rsaKey(privateKey, "PRIVATE KEY", createPrivateKey),
    publicKey: rsaKey(publicKey, "PUBLIC KEY", createPublicKey), callback: url?.protocol === "https:" && !url.username && !url.password,
    environment: env.nodeEnv !== "production" || !sandbox };
  return { appId, sellerId, callback: checks.callback && url ? `${url.origin}${url.pathname}` : null, checks, ready: Object.values(checks).every(Boolean) };
}

export async function alipayCheckout(id: string, priceCents: number, subject: string, returnPath: "/membership" | "/points", mobile: boolean): Promise<string> {
  if (!await alipaySalesEnabled()) throw new ApiError(503, "alipay_sales_paused", "支付宝暂停新支付");
  if (!await assertAlipayMode(id)) throw new ApiError(409, "alipay_environment_unknown", "订单支付环境未核实，请先查单");
  if (priceCents <= 0) throw new ApiError(409, "invalid_payment_amount", "该套餐未配置有效售价");
  const returnUrl = `${env.publicOrigin}${returnPath}`;
  return sdk().pageExecute(mobile ? "alipay.trade.wap.pay" : "alipay.trade.page.pay", "GET", {
    notifyUrl: env.payment.alipay.notifyUrl,
    returnUrl,
    bizContent: { out_trade_no: id, total_amount: (priceCents / 100).toFixed(2), subject, product_code: mobile ? "QUICK_WAP_WAY" : "FAST_INSTANT_TRADE_PAY", ...(mobile ? { quit_url: returnUrl } : {}) },
  });
}

function centsOf(value: unknown): number {
  const amount = String(value ?? "");
  return /^\d+(?:\.\d{1,2})?$/.test(amount) ? Math.round(Number(amount) * 100) : NaN;
}

function parseTrade(data: Record<string, unknown>): AlipayTrade {
  const orderId = String(data.out_trade_no ?? "");
  const tradeNo = String(data.trade_no ?? "");
  const amountCents = centsOf(data.total_amount);
  if (!orderId || !tradeNo || !Number.isSafeInteger(amountCents) || amountCents <= 0) throw new ApiError(400, "invalid_alipay_trade", "支付宝交易数据不完整");
  const status = data.trade_status === "TRADE_SUCCESS" || data.trade_status === "TRADE_FINISHED" ? "paid" : data.trade_status === "TRADE_CLOSED" ? "closed" : "pending";
  return { orderId, tradeNo, amountCents, status };
}

export function verifyAlipayNotification(raw: string): AlipayTrade {
  const pairs = new URLSearchParams(raw);
  const data = Object.fromEntries(pairs);
  const alipay = sdk();
  if (pairs.size !== Object.keys(data).length || data.sign_type !== "RSA2" || !data.sign || !alipay.checkNotifySignV2(data)) {
    throw new ApiError(401, "invalid_signature", "支付宝回调签名无效");
  }
  if (data.app_id !== env.payment.alipay.appId || data.seller_id !== env.payment.alipay.sellerId) {
    throw new ApiError(400, "merchant_mismatch", "支付宝回调商户不匹配");
  }
  return parseTrade(data);
}

export async function queryAlipayTrade(orderId: string): Promise<AlipayTrade | null> {
  const alipay = sdk();
  const result = await alipay.exec("alipay.trade.query", { bizContent: { out_trade_no: orderId } }, { validateSign: true }).catch(() => {
    throw new ApiError(502, "alipay_query_failed", "支付宝查单失败，请稍后重试");
  });
  if (result.sub_code === "ACQ.TRADE_NOT_EXIST") return null;
  if (result.code !== "10000" || result.out_trade_no !== orderId || (result.seller_id && result.seller_id !== env.payment.alipay.sellerId)) {
    throw new ApiError(502, "alipay_query_failed", "支付宝返回了无法匹配的订单");
  }
  return parseTrade(result);
}

export function alipayRefundNumber(orderId: string) { return `refund_${orderId}`; }

export async function confirmAlipayRefund(orderId: string, amountCents: number, reason: string, submit: boolean): Promise<boolean> {
  const params = { out_trade_no: orderId, out_request_no: alipayRefundNumber(orderId) };
  const alipay = sdk();
  const exec = (method: string, bizContent: Record<string, unknown>) => alipay.exec(method, { bizContent }, { validateSign: true });
  try {
    if (submit) {
      await exec("alipay.trade.refund", { ...params, refund_amount: (amountCents / 100).toFixed(2), refund_reason: reason });
    }
    const result = await exec("alipay.trade.fastpay.refund.query", params);
    return result.code === "10000" && result.out_trade_no === orderId && result.out_request_no === params.out_request_no
      && result.refund_status === "REFUND_SUCCESS" && centsOf(result.refund_amount) === amountCents;
  } catch {
    throw new ApiError(502, "alipay_refund_unconfirmed", "支付宝退款结果待确认，请查询原退款单");
  }
}
