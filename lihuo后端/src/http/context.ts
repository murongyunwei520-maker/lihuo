import type { FastifyReply, FastifyRequest } from "fastify";

import { env } from "../env.ts";
import { resolveSession, type SessionUser } from "../core/session.ts";

/** 统一错误：code 给机器，message 给人，request_id 给排查 */
export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function ok(reply: FastifyReply, data: unknown, status = 200) {
  return reply.code(status).send({ ok: true, data });
}

declare module "fastify" {
  interface FastifyRequest {
    user: SessionUser | null;
    sessionToken: string | null;
  }
}

export function readToken(req: FastifyRequest): string | null {
  return req.cookies?.[env.sessionCookieName] ?? null;
}

/** 解析当前用户（不强制登录），挂在 onRequest 上；必须 await，否则后续校验读到 null */
export async function attachUser(req: FastifyRequest): Promise<void> {
  req.sessionToken = readToken(req);
  req.user = await resolveSession(req.sessionToken);
}

export function requireUser(req: FastifyRequest, _reply: FastifyReply, done: (err?: Error) => void): void {
  if (!req.user) return done(new ApiError(401, "unauthenticated", "未登录或会话已过期"));
  done();
}

export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (!req.user) throw new ApiError(401, "unauthenticated", "未登录或会话已过期");
  if (req.user.role !== "admin") throw new ApiError(403, "forbidden", "需要管理员权限");
  if (req.method === "GET" || req.method === "HEAD") return;
  const { adminWriteProof } = await import("../core/admin-login-factor.ts");
  const options = await adminWriteProof(req);
  if (options) return reply.code(428).send({ok:false,error:{code:"admin_step_up_required",message:"请验证本次管理操作",options}});
}

/* ------------------------------ 入参小工具 ------------------------------ */

export function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "invalid_body", "请求体必须是 JSON 对象");
  }
  return value as Record<string, unknown>;
}

export function asString(value: unknown, field: string, opts: { max?: number; optional?: boolean } = {}): string {
  if (value === undefined || value === null || value === "") {
    if (opts.optional) return "";
    throw new ApiError(400, "invalid_param", `${field} 必填`);
  }
  if (typeof value !== "string") throw new ApiError(400, "invalid_param", `${field} 必须是字符串`);
  if (opts.max && value.length > opts.max) throw new ApiError(400, "invalid_param", `${field} 过长`);
  return value;
}

export function asInt(value: unknown, field: string, opts: { min?: number; max?: number } = {}): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw new ApiError(400, "invalid_param", `${field} 必须是整数`);
  if (opts.min !== undefined && n < opts.min) throw new ApiError(400, "invalid_param", `${field} 不能小于 ${opts.min}`);
  if (opts.max !== undefined && n > opts.max) throw new ApiError(400, "invalid_param", `${field} 不能大于 ${opts.max}`);
  return n;
}

export function asBool(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new ApiError(400, "invalid_param", `${field} 必须是布尔值`);
  return value;
}

export function pageOf(query: Record<string, unknown>, defaultLimit = 20, maxLimit = 100): { limit: number; offset: number; page: number } {
  const page = Math.max(1, Number(query.page ?? 1) || 1);
  const limit = Math.min(maxLimit, Math.max(1, Number(query.limit ?? defaultLimit) || defaultLimit));
  return { limit, offset: (page - 1) * limit, page };
}
