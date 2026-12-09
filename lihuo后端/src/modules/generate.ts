import type { FastifyInstance, FastifyRequest } from "fastify";

import { env } from "../env.ts";
import { gatewayRequest } from "../core/gateway.ts";
import { applyModelParams } from "../core/model-params.ts";
import { getModel } from "../core/registry.ts";
import { allowsTier, consumeEntitlement, ENTITLEMENT_BY_CAPABILITY, getActiveMembership, releaseEntitlement } from "./membership.ts";
import { generationPriceOf, pickParams, requireUsableModel, type Capability } from "../core/registry.ts";
import { listGenerationPrices, refund, reserve, settle } from "./billing.ts";
import { sanitizeUpstreamMessage } from "../core/upstream.ts";
import { createEmbedding, generateImage, synthesizeSpeech, type BufferedResult } from "../core/channel/executor.ts";
import { recordChannelAttempt } from "../core/channel/usage.ts";
import { byokBuffered, type ByokBufferedResult } from "../core/byok/executor.ts";
import { decryptUserKey, recordKeyCall, resolveUserKey } from "../core/byok/keys.ts";
import { admitByok } from "../core/byok/quota/service.ts";
import { queryOne } from "../dal/index.ts";
import { ApiError, asObject, asString, ok, requireUser } from "../http/context.ts";

/**
 * 生成代理（同步端点）
 * ------------------------------------------------------------
 * 顺序与对话一致：校验 → 预扣 → 转发 → 结算 /（失败）全额退款。
 * 视频是异步的，走 /api/tasks（见 tasks.ts），这里不占连接。
 *
 * P1-2：keySource="byok" 时用用户自己的密钥，不预扣、不结算，只记录 BYOK 用量。
 */

interface EndpointSpec {
  upstream: string;
  capability: Capability;
  required: string[];
  extra: string[];
  binary?: boolean;
  multipart?: boolean;
}

export const SYNC_ENDPOINTS: Record<string, EndpointSpec> = {
  "image-generations": { upstream: "/v1/images/generations", capability: "image", required: ["prompt"], extra: ["response_format"] },
  "image-edits": { upstream: "/v1/images/edits", capability: "image", required: ["image"], extra: ["mask", "prompt", "response_format"], multipart: true },
  "audio-speech": { upstream: "/v1/audio/speech", capability: "audio", required: ["input"], extra: ["instructions", "response_format"], binary: true },
  embeddings: { upstream: "/v1/embeddings", capability: "embedding", required: ["input"], extra: [] },
};

const syncGenerationEndpoints = Object.keys(SYNC_ENDPOINTS);

/** 单进程先行拒绝已满请求，跨实例准入由预扣事务完成。 */
const inFlight = new Map<number, number>();

function acquireSlot(userId: number): void {
  const current = inFlight.get(userId) ?? 0;
  if (current >= env.limits.maxConcurrentPerUser) {
    throw new ApiError(429, "too_many_concurrent", `同时进行的生成请求不能超过 ${env.limits.maxConcurrentPerUser} 个`);
  }
  inFlight.set(userId, current + 1);
}

function releaseSlot(userId: number): void {
  const next = (inFlight.get(userId) ?? 1) - 1;
  if (next <= 0) inFlight.delete(userId);
  else inFlight.set(userId, next);
}

async function readMultipart(req: FastifyRequest): Promise<{ fields: Record<string, unknown>; files: Array<{ field: string; buffer: Buffer; mime: string; filename: string }> }> {
  const fields: Record<string, unknown> = Object.create(null);
  const files: Array<{ field: string; buffer: Buffer; mime: string; filename: string }> = [];

  for await (const part of req.parts()) {
    if (part.type === "file") {
      if (!["image", "image[]", "mask"].includes(part.fieldname)) throw new ApiError(400, "invalid_file_field", "不支持的上传字段");
      files.push({ field: part.fieldname, buffer: await part.toBuffer(), mime: part.mimetype, filename: part.filename || "file" });
    } else {
      const value = String(part.value);
      const existing = fields[part.fieldname];
      if (existing === undefined) fields[part.fieldname] = value;
      else if (Array.isArray(existing)) existing.push(value);
      else fields[part.fieldname] = [existing, value];
    }
  }
  return { fields, files };
}

/** 业务字段与安全字段不进模型参数 */
const BUSINESS_FIELDS = new Set(["model", "keySource", "byokChannelId", "apiKeyId", "projectId", "nodeId"]);
const FORBIDDEN_KEY_FIELDS = ["apiKey", "api_key", "apikey", "authorization", "Authorization", "token", "accessToken"];

async function balanceOf(userId: number): Promise<number> {
  const row = await queryOne<{ quota_cents: number }>(`SELECT quota_cents FROM users WHERE id = ?`, [userId]);
  return Number(row?.quota_cents ?? 0);
}

function contentLengthOf(req: FastifyRequest): number | null {
  const raw = req.headers["content-length"];
  if (typeof raw !== "string" || !raw.trim()) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export default async function generateRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/generate/:endpoint", {
    preHandler: requireUser,
    bodyLimit: env.limits.maxUploadBytes,
    handler: async (req, reply) => {
      const { endpoint } = req.params as { endpoint: string };
      const spec = SYNC_ENDPOINTS[endpoint];
      if (!spec) throw new ApiError(404, "endpoint_not_found", `不支持的生成端点：${endpoint}`);

      const userId = req.user!.id;
      const isMultipart = req.isMultipart();
      let fields: Record<string, unknown>;
      let files: Array<{ field: string; buffer: Buffer; mime: string; filename: string }> = [];

      if (isMultipart) {
        if (!spec.multipart) throw new ApiError(400, "invalid_content_type", "该端点只接受 JSON");
        const parsed = await readMultipart(req);
        fields = parsed.fields;
        files = parsed.files;
      } else {
        fields = asObject(req.body);
      }

      for (const field of FORBIDDEN_KEY_FIELDS) {
        if (fields[field] !== undefined) {
          throw new ApiError(400, "api_key_in_request", "模型请求里不能携带密钥，请改用 keySource + apiKeyId");
        }
      }

      const modelId = asString(fields.model, "model", { max: 120 });
      const keySource = fields.keySource === "byok" ? "byok" : "platform";
      const rawChannelId = fields.byokChannelId ?? fields.apiKeyId;
      const apiKeyId = typeof rawChannelId === "string" && rawChannelId.trim() ? rawChannelId.trim().slice(0, 64) : null;
      if (keySource === "platform" && apiKeyId) {
        throw new ApiError(400, "key_source_mismatch", "byokChannelId 只能与 keySource=byok 一起使用");
      }

      let modelFields = Object.fromEntries(Object.entries(fields).filter(([key]) => !BUSINESS_FIELDS.has(key)));

      // BYOK 可以不扣平台额度，但不能绕过模型参数合法性校验：
      // 用户自定义模型（无平台记录）没有平台约束，按其 supported_parameters 由渠道适配器处理。
      const knownModel = await getModel(modelId);
      if (knownModel) modelFields = applyModelParams(knownModel, modelFields);

      for (const field of spec.required) {
        const present = field === "image" ? files.some(file => file.field === "image" || file.field === "image[]") || modelFields.image !== undefined : modelFields[field] !== undefined;
        if (!present) throw new ApiError(400, "missing_field", `缺少必填字段：${field}`);
      }

      const idemKey = (req.headers["idempotency-key"] as string | undefined)?.slice(0, 100) || null;
      let slotAcquired = false;

      try {
        /* ---------------------- BYOK：用户自己的密钥 ---------------------- */
        if (keySource === "byok") {
          const key = await resolveUserKey(userId, apiKeyId);
          const plain = decryptUserKey(key);
          const category = spec.capability === "image" ? "image" : spec.capability === "audio" ? "audio" : "chat";
          const admission = await admitByok({
            userId,
            category,
            endpoint,
            modelId,
            modelSource: modelId.startsWith("um_") ? "user" : "platform",
            requestId: req.id,
            idempotencyKey: idemKey,
            contentLength: contentLengthOf(req),
          });
          const started = Date.now();
          let result: ByokBufferedResult;
          try {
            result = await byokBuffered({
              userId,
              key,
              apiKey: plain,
              modelId,
              capability: spec.capability,
              op:
                spec.capability === "embedding"
                  ? "embedding"
                  : spec.capability === "audio"
                    ? "audio_speech"
                    : "image",
              endpoint,
              timeoutMs: admission.limits.requestTimeoutMs,
              maxResponseBytes: admission.limits.maxResponseBytes,
              payload:
                spec.capability === "embedding"
                  ? { kind: "embedding", embedding: { input: embeddingInput(modelFields) } }
                  : spec.capability === "audio"
                    ? {
                        kind: "audio",
                        audio: {
                          input: String(modelFields.input ?? ""),
                          params: withoutKey(modelFields, ["input"]),
                        },
                      }
                    : {
                        kind: "image",
                        image: {
                          prompt: String(modelFields.prompt ?? ""),
                          params: withoutKey(modelFields, ["prompt"]),
                          files,
                          multipart: isMultipart,
                        },
                      },
            });
          } catch (err) {
            await recordKeyCall(userId, key.id, false);
            throw err;
          } finally {
            await admission.release();
          }
          await recordKeyCall(userId, key.id, true);

          reply.header("X-Lihuo-Cost-Cents", "0");
          reply.header("X-Lihuo-Balance-Cents", String(await balanceOf(userId)));
          reply.header("X-Lihuo-Request-Id", result.requestId ?? "");
          reply.header("X-Lihuo-Model", modelId);
          reply.header("X-Lihuo-Key-Source", "byok");
          reply.header("content-type", result.contentType);
          return reply.send(result.body);
        }

        /* ---------------------- PLATFORM：离火平台额度 ---------------------- */
        acquireSlot(userId);
        slotAcquired = true;
        const model = await requireUsableModel(modelId, spec.capability);
        // 参数校验必须在预扣之前：不合法的参数不产生费用，也不发往上游。约束来自模型表的 constraints。
        const enforcedFields = applyModelParams(model, modelFields);
        // 会员档位在预扣之前判定：member/admin 档模型无有效会员直接 403，不产生费用。
        if (!(await allowsTier(userId, req.user!.role, model.accessTier))) {
          throw new ApiError(403, "membership_required", `模型 ${modelId} 需要会员权益`);
        }
        const price = await generationPriceOf(modelId);
        if (!price || !price.enabled) throw new ApiError(400, "model_not_priced", `模型 ${modelId} 未设置按次价格`);

        // legacy 回退：与 P0 完全一致的请求构造，供「模型尚未绑定渠道」时使用
        const params = pickParams(model, enforcedFields, spec.required.concat(spec.extra));
        const legacy = async () => {
          if (isMultipart) {
            const form = new FormData();
            for (const [key, value] of Object.entries(params)) {
              form.append(key, String(value));
            }
            form.append("model", modelId);
            for (const file of files) {
              form.append(file.field, new Blob([new Uint8Array(file.buffer)], { type: file.mime }), file.filename);
            }
            return gatewayRequest(spec.upstream, { method: "POST", body: form });
          }
          return gatewayRequest(spec.upstream, {
            method: "POST",
            body: JSON.stringify({ ...params, model: modelId }),
            contentType: "application/json",
          });
        };

        // 会员生成额度：只有套餐声明了该能力对应权益才扣；扣减失败即额度用完，预扣之前拦下。
        const entitlementKey = ENTITLEMENT_BY_CAPABILITY[spec.capability];
        let entitlementTaken = false;
        if (entitlementKey) {
          const active = await getActiveMembership(userId);
          if (active?.entitlements.some((item) => item.key === entitlementKey)) {
            if (!(await consumeEntitlement(userId, entitlementKey, 1))) {
              throw new ApiError(403, "entitlement_exhausted", `会员额度已用完：${entitlementKey}`);
            }
            entitlementTaken = true;
          }
        }
        const releaseTaken = async () => {
          if (entitlementTaken) await releaseEntitlement(userId, entitlementKey, 1);
        };

        let recordId: number;
        try {
          ({ recordId } = await reserve({ userId, cents: price.centsPerCall, model: modelId, endpoint, idempotencyKey: idemKey, concurrentEndpoints: syncGenerationEndpoints }));
        } catch (err) {
          await releaseTaken();
          throw err;
        }
        const started = Date.now();

        let result: BufferedResult;
        try {
          const call = { userId, requestId: req.id };
          if (spec.capability === "embedding") {
            result = await createEmbedding({
              modelId,
              payload: { input: embeddingInput(enforcedFields) },
              call,
              legacy,
            });
          } else if (spec.capability === "audio") {
            result = await synthesizeSpeech({
              modelId,
              payload: {
                input: String(enforcedFields.input ?? ""),
                params: withoutKey(enforcedFields, ["input"]),
              },
              call,
              legacy,
            });
          } else {
            result = await generateImage({
              modelId,
              payload: {
                prompt: String(enforcedFields.prompt ?? ""),
                params: withoutKey(enforcedFields, ["prompt"]),
                files,
                multipart: isMultipart,
              },
              call,
              legacy,
            });
          }
        } catch (err) {
          await refund(recordId, (err as Error).message);
          await releaseTaken();
          throw err;
        }

        if (result.status < 200 || result.status >= 300) {
          const message = sanitizeUpstreamMessage(result.body);
          await refund(recordId, message);
          await releaseTaken();
          throw new ApiError(result.status >= 500 ? 502 : result.status, "upstream_error", message);
        }

        const upstreamCostMicros = result.legacy ? 0 : result.rates.callMicros;
        const { balanceCents } = await settle(recordId, {
          costCents: price.centsPerCall,
          gatewayRequestId: result.requestId,
          channelId: result.channelId,
          providerModel: result.providerModel,
          upstreamCostMicros,
          routeReason: result.routeReason,
        });
        if (result.channelId) {
          await recordChannelAttempt({
            channelId: result.channelId,
            modelId,
            ok: true,
            upstreamCostMicros,
            salesCents: price.centsPerCall,
            latencyMs: Date.now() - started,
          });
        }

        reply.header("X-Lihuo-Cost-Cents", String(price.centsPerCall));
        reply.header("X-Lihuo-Balance-Cents", String(balanceCents));
        reply.header("X-Lihuo-Request-Id", result.requestId ?? "");
        reply.header("X-Lihuo-Model", modelId);
        reply.header("X-Lihuo-Key-Source", "platform");

        reply.header("content-type", result.contentType);
        return reply.send(result.body);
      } finally {
        if (slotAcquired) releaseSlot(userId);
      }
    },
  });

  app.get("/api/generation-prices", { preHandler: requireUser }, async (_req, reply) => {
    return ok(reply, { items: await listGenerationPrices() });
  });
}

/** 去掉某些字段后的剩余参数（值统一转字符串，适配 multipart） */
function withoutKey(fields: Record<string, unknown>, drop: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (drop.includes(key)) continue;
    if (value === undefined || value === null) continue;
    out[key] = value;
  }
  return out;
}

function embeddingInput(fields: Record<string, unknown>): string | string[] {
  const value = fields.input;
  if (Array.isArray(value)) return value.map((item) => String(item));
  return String(value ?? "");
}
