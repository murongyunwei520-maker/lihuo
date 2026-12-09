import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import { Redis } from "ioredis";

import { env } from "./env.ts";
import { queryOne } from "./dal/index.ts";
import { ApiError, attachUser, ok } from "./http/context.ts";
import { csrfGuard, issueCsrfToken } from "./core/csrf.ts";
import authRoutes from "./modules/auth.ts";
import projectRoutes from "./modules/projects.ts";
import versionRoutes from "./modules/versions.ts";
import assetRoutes from "./modules/assets.ts";
import mediaRoutes from "./modules/media.ts";
import modelRoutes from "./modules/models.ts";
import generateRoutes from "./modules/generate.ts";
import chatRoutes from "./modules/chat.ts";
import pointRoutes from "./modules/points.ts";
import pointShopRoutes from "./modules/point-shop.ts";
import membershipRoutes from "./modules/membership.ts";
import alipayPaymentRoutes from "./modules/alipay-payment.ts";
import commercialAdminRoutes from "./modules/commercial-admin.ts";
import taskRoutes from "./modules/tasks.ts";
import adminRoutes from "./modules/admin.ts";
import channelRoutes from "./modules/channels.ts";
import byokRoutes from "./modules/byok.ts";
import byokQuotaRoutes from "./modules/byok-quota.ts";
import assetCenterRoutes from "./modules/asset-center.ts";
import dramaRoutes from "./modules/drama.ts";
import discoveryRoutes from "./modules/discovery.ts";
import agentSkillRoutes from "./modules/agent-skill.ts";
import movraAgentRoutes from "./modules/movra-agent.ts";

function corsOrigins(): string[] {
  return (process.env.LIHUO_CORS_ORIGINS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: env.logLevel,
      serializers: {
        req: (req) => ({ method: req.method, url: String(req.url ?? '').split('?')[0], remoteAddress: req.ip }),
      },
    },
    bodyLimit: 1024 * 1024,
    // 只信任显式配置的代理网段；直接暴露时客户端伪造 X-Forwarded-For 不生效
    trustProxy: env.trustProxy.length ? env.trustProxy : false,
    // 不把内部实现细节写进响应
    disableRequestLogging: false,
  });

  await app.register(cookie);
  await app.register(multipart, {
    limits: { fileSize: env.limits.maxUploadBytes, files: 6, fields: 60 },
  });
  // 每个实例沿用相同的窗口和上限，多实例启动须共用同一计数器。
  if (env.byokQuota.instanceCount > 1 && !env.byokQuota.redisUrl) {
    throw new Error("多实例 HTTP 限流需要 LIHUO_REDIS_URL");
  }
  const limiterRedis = env.byokQuota.redisUrl ? new Redis(env.byokQuota.redisUrl, {
    lazyConnect: true,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
  }) : undefined;
  if (limiterRedis) {
    limiterRedis.on("error", () => app.log.warn("共享 HTTP 限流存储不可用"));
    try {
      await limiterRedis.connect();
    } catch {
      limiterRedis.disconnect();
      throw new Error("共享 HTTP 限流存储连接失败");
    }
    app.addHook("onClose", async () => { limiterRedis.disconnect(); });
  }
  await app.register(rateLimit, {
    redis: limiterRedis,
    nameSpace: `${env.byokQuota.keyPrefix}:http:ip:`,
    skipOnError: false,
    max: env.limits.rateLimitPerMinute,
    timeWindow: "1 minute",
    allowList: (req) => req.url === "/health",
  });

  // 兜底：未知 content-type 一律按二进制读（JSON 与 multipart 有各自的解析器，优先命中）
  app.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: env.limits.maxUploadBytes }, (_req, body, done) => {
    done(null, body);
  });

  app.addHook("onRequest", async (req, reply) => {
    const origin = req.headers.origin;
    const allowed = corsOrigins();
    if (origin && allowed.includes(origin)) {
      reply.header("access-control-allow-origin", origin);
      reply.header("access-control-allow-credentials", "true");
      reply.header("vary", "Origin");
      reply.header("access-control-allow-methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
      // X-CSRF-Token 是前端写操作的必备头：漏掉它会让预检失败，
      // 浏览器直接抛 "Failed to fetch"，表现为「连不上后端」。
      reply.header("access-control-allow-headers", "Content-Type, Idempotency-Key, X-CSRF-Token, X-Movra-Admin-Proof");
      reply.header(
        "access-control-expose-headers",
        "X-Lihuo-Cost-Cents, X-Lihuo-Balance-Cents, X-Lihuo-Request-Id, X-Lihuo-Model",
      );
      reply.header("access-control-max-age", "600");
    }
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "strict-origin-when-cross-origin");
    reply.header("x-frame-options", "DENY");
    reply.header("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=()");
    // 后端只返回 JSON/二进制，CSP 收紧到不允许加载任何资源
    reply.header("content-security-policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    if (req.method === "OPTIONS") {
      reply.code(204).send();
      return;
    }
    await attachUser(req);
  });

  // CSRF：写操作统一校验来源与令牌（带签名的直传接口在守卫内部豁免）
  app.addHook("preHandler", async (req) => {
    csrfGuard(req);
  });

  app.get("/api/auth/csrf", async (_req, reply) => {
    return ok(reply, { token: issueCsrfToken(reply) });
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) {
      return reply.code(err.status).send({
        ok: false,
        error: { code: err.code, message: err.message, details: err.details ?? null, request_id: req.id },
      });
    }

    const status = (err as { statusCode?: number }).statusCode ?? 500;
    const message = err instanceof Error ? err.message : String(err);
    if (status === 413) {
      return reply.code(413).send({
        ok: false,
        error: { code: "payload_too_large", message: "请求体超过上限", request_id: req.id },
      });
    }
    if (status < 500) {
      return reply.code(status).send({
        ok: false,
        error: { code: "bad_request", message, request_id: req.id },
      });
    }

    req.log.error({ err }, "未处理的服务端错误");
    return reply.code(500).send({
      ok: false,
      error: { code: "internal_error", message: "服务端异常，请稍后重试", request_id: req.id },
    });
  });

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send({ ok: false, error: { code: "not_found", message: `未找到路由 ${req.method} ${req.url}`, request_id: req.id } });
  });

  app.get("/health", async (_req, reply) => {
    try {
      await queryOne(`SELECT 1 AS ready`);
      return ok(reply, {
        service: "lihuo-backend",
        status: "ok",
        time: Math.floor(Date.now() / 1000),
        database: "ok",
        gateway: env.gateway.mock ? "mock" : "live",
        storage: env.storage.driver,
      });
    } catch {
      return reply.code(503).send({ ok: false, error: { code: "not_ready", message: "数据库不可用", request_id: _req.id } });
    }
  });

  await app.register(authRoutes);
  await app.register(projectRoutes);
  await app.register(versionRoutes);
  await app.register(assetRoutes);
  await app.register(mediaRoutes);
  await app.register(modelRoutes);
  await app.register(generateRoutes);
  await app.register(chatRoutes);
  await app.register(pointRoutes);
  await app.register(pointShopRoutes);
  await app.register(membershipRoutes);
  await app.register(alipayPaymentRoutes);
  await app.register(commercialAdminRoutes);
  await app.register(taskRoutes);
  await app.register(adminRoutes);
  await app.register(channelRoutes);
  await app.register(byokRoutes);
  await app.register(byokQuotaRoutes);
  await app.register(assetCenterRoutes);
  await app.register(dramaRoutes);
  await app.register(discoveryRoutes);
  await app.register(agentSkillRoutes);
  await app.register(movraAgentRoutes);

  return app;
}
