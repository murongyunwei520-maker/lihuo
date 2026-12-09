import { randomBytes, timingSafeEqual } from "node:crypto";

import type { FastifyReply, FastifyRequest } from "fastify";

import { env } from "../env.ts";
import { ApiError } from "../http/context.ts";

/**
 * CSRF 防护：Origin 校验 + double-submit Cookie。
 *
 * - 写操作（POST/PUT/PATCH/DELETE）必须来自可信 Origin；
 * - 浏览器来源还必须带上与 Cookie 一致的 `x-csrf-token`；
 * - 未登录请求不校验 Token（没有可被利用的会话），但仍校验 Origin，防登录 CSRF；
 * - 媒体直传与支付宝异步通知凭各自的服务端签名校验授权，单独豁免。
 */

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const EXEMPT_PATHS = new Set(["/api/media/raw", "/api/payments/alipay/notify"]);

export function trustedOrigins(): string[] {
  const list = (process.env.LIHUO_CORS_ORIGINS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (!list.includes(env.publicOrigin)) list.push(env.publicOrigin);
  return list;
}

export function issueCsrfToken(reply: FastifyReply): string {
  const token = randomBytes(32).toString("base64url");
  reply.setCookie(env.csrf.cookieName, token, {
    path: "/",
    httpOnly: false, // 前端要读出来放进请求头
    sameSite: env.cookieSameSite,
    secure: env.cookieSecure,
    maxAge: env.sessionTtlHours * 3600,
  });
  return token;
}

function originOf(req: FastifyRequest): string | null {
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin) {
    let end = origin.length;
    while (end > 0 && origin[end - 1] === "/") end--;
    return end > 0 ? origin.slice(0, end) : origin;
  }
  const referer = req.headers.referer;
  if (typeof referer === "string" && referer) {
    try {
      return new URL(referer).origin;
    } catch {
      return null;
    }
  }
  return null;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function csrfGuard(req: FastifyRequest): void {
  if (SAFE_METHODS.has(req.method)) return;
  if (EXEMPT_PATHS.has(req.url.split("?")[0])) return;

  const trusted = trustedOrigins();
  const origin = originOf(req);

  // 1) Origin/Referer：只要带了就必须可信（浏览器会带，脚本可以不带）
  if (origin && !trusted.includes(origin)) {
    throw new ApiError(403, "csrf_origin_rejected", "请求来源不受信任");
  }

  if (!env.csrf.enforce && env.nodeEnv !== "production") return;

  // 2) Token：仅对「已带会话 Cookie」的请求强制，避免影响纯签名/无状态调用
  const hasSessionCookie = Boolean(req.cookies?.[env.sessionCookieName]);
  const isAuthEntry = ["/api/auth/login", "/api/auth/register"].includes(req.url.split("?")[0]);
  if (!hasSessionCookie && !isAuthEntry) return;

  const cookieToken = req.cookies?.[env.csrf.cookieName];
  const headerToken = req.headers[env.csrf.headerName.toLowerCase()];
  const provided = Array.isArray(headerToken) ? headerToken[0] : headerToken;

  // 登录/注册阶段允许只带 Origin（此时还没有 Csrf Cookie）
  if (isAuthEntry && !cookieToken && !hasSessionCookie) {
    if (!origin && env.nodeEnv === "production") throw new ApiError(403, "csrf_origin_required", "登录或注册需要可信来源");
    return;
  }

  if (!cookieToken || !provided || !safeEqual(String(provided), String(cookieToken))) {
    throw new ApiError(403, "csrf_token_invalid", "缺少或无效的 CSRF 令牌，请刷新页面后重试");
  }
}
