import { env } from "../../env.ts";
import { ApiError } from "../../http/context.ts";
import { now } from "../../db.ts";
import { execute } from "../../dal/index.ts";
import { ChannelFetchError, fetchUpstream, streamUpstream } from "../channel/channel-fetch.ts";
import { adapterFor } from "../channel/providers/index.ts";
import { runMock } from "../channel/providers/mock.ts";
import { sanitizeUpstreamMessage } from "../upstream.ts";
import type {
  AttemptContext,
  AudioPayload,
  Capability,
  ChannelModelRecord,
  ChannelRecord,
  ChatPayload,
  EmbeddingPayload,
  ImagePayload,
  NormalizedResponse,
  Operation,
  ProviderAdapter,
  UpstreamRequest,
} from "../channel/types.ts";
import type { RequiredFeatures } from "../channel/router.ts";
import { resolveByokTarget } from "./model-map.ts";
import { defaultBaseUrl, type ByokProvider } from "./providers.ts";
import { recordByokUsage } from "./usage.ts";
import type { UserKeyRecord } from "./keys.ts";

/**
 * BYOK 执行器：用用户自己的密钥发一次上游请求。
 *
 * 与平台执行器的差异（刻意保持）：
 * - 不选路、不故障切换：用户只有一个 Key
 * - 不计费：走 recordByokUsage，平台额度与渠道成本都不受影响
 * - 能力与模型名来自 channel_models 的 Provider 映射，而不是渠道本身
 */

export interface ByokCall {
  userId: number;
  key: UserKeyRecord;
  apiKey: string;
  modelId: string;
  capability: Capability;
  op: Operation;
  endpoint: string;
  required?: RequiredFeatures;
  timeoutMs?: number;
  maxResponseBytes?: number;
  idleTimeoutMs?: number;
  maxDurationMs?: number;
  payload:
    | { kind: "chat"; chat: ChatPayload }
    | { kind: "embedding"; embedding: EmbeddingPayload }
    | { kind: "image"; image: ImagePayload }
    | { kind: "audio"; audio: AudioPayload };
}

export interface ByokBufferedResult {
  status: number;
  body: Buffer;
  contentType: string;
  requestId: string | null;
  usage: { promptTokens: number; completionTokens: number } | null;
  providerModel: string;
  keySource: "byok";
  keyId: string;
  latencyMs: number;
}

export interface ByokStreamResult {
  response: Response;
  requestId: string | null;
  providerModel: string;
  keySource: "byok";
  keyId: string;
  latencyMs: number;
  release: () => void;
}

/** 把用户 Key 包装成一次性「合成渠道」，复用平台那套安全客户端与适配器 */
export function byokSyntheticChannel(
  key: UserKeyRecord,
  overrides: { timeoutMs?: number; connectTimeoutMs?: number } = {},
): ChannelRecord {
  const baseUrl = key.base_url || defaultBaseUrl(key.provider_type);
  return {
    id: `byok_${key.id}`,
    name: key.name,
    provider_type: key.provider_type,
    base_url: baseUrl,
    api_key_cipher: null,
    api_key_hint: "",
    api_key_version: key.api_key_version,
    api_key_updated_at: null,
    status: "enabled",
    priority: 0,
    weight: 0,
    max_concurrency: 0,
    timeout_ms: overrides.timeoutMs ?? env.byok.requestTimeoutMs,
    connect_timeout_ms: overrides.connectTimeoutMs ?? Math.min(env.byok.connectTimeoutMs, overrides.timeoutMs ?? env.byok.requestTimeoutMs),
    extra_headers: "{}",
    provider_options: "{}",
    health_status: "healthy",
    consecutive_failures: 0,
    last_health_check_at: null,
    last_error: null,
    source: "manual",
    created_at: key.created_at,
    updated_at: key.updated_at,
  };
}

/** 探活用的最小绑定：健康检查只访问「列模型」接口，不需要具体模型映射 */
function stubBinding(key: UserKeyRecord): ChannelModelRecord {
  return {
    id: 0,
    channel_id: `byok_${key.id}`,
    model_id: key.name,
    provider_model: key.name,
    enabled: 1,
    context_length: null,
    max_output_tokens: null,
    supports_streaming: 1,
    supports_vision: 0,
    supports_tools: 0,
    supports_video: 0,
    upstream_in_micros_per_1k: 0,
    upstream_out_micros_per_1k: 0,
    upstream_call_micros: 0,
    params_override: "{}",
    created_at: key.created_at,
    updated_at: key.updated_at,
  };
}

/** 供「测试连接」使用：构造带用户密钥的上下文 */
export function byokProbeContext(key: UserKeyRecord, plainKey: string): AttemptContext {
  return {
    channel: byokSyntheticChannel(key),
    binding: stubBinding(key),
    apiKey: plainKey,
    providerModel: key.name,
    logicalModel: key.name,
  };
}

function assertCapability(mapping: ChannelModelRecord, required: RequiredFeatures | undefined): void {
  if (!required) return;
  if (required.streaming && !mapping.supports_streaming) {
    throw new ApiError(400, "byok_capability_mismatch", "该 Provider 的模型映射不支持流式输出");
  }
  if (required.vision && !mapping.supports_vision) {
    throw new ApiError(400, "byok_capability_mismatch", "该 Provider 的模型映射不支持图片输入");
  }
  if (required.tools && !mapping.supports_tools) {
    throw new ApiError(400, "byok_capability_mismatch", "该 Provider 的模型映射不支持工具调用");
  }
  if (required.video && !mapping.supports_video) {
    throw new ApiError(400, "byok_capability_mismatch", "该 Provider 的模型映射不支持视频生成");
  }
}

function buildRequest(
  adapter: ProviderAdapter,
  ctx: AttemptContext,
  call: ByokCall,
  stream: boolean,
): UpstreamRequest {
  const payload = call.payload;
  if (payload.kind === "chat") return adapter.buildChat(ctx, payload.chat, stream);
  if (payload.kind === "embedding") return adapter.buildEmbedding(ctx, payload.embedding);
  if (payload.kind === "image") return adapter.buildImage(ctx, payload.image);
  return adapter.buildAudio(ctx, payload.audio);
}

async function recordByokRoute(input: {
  call: ByokCall;
  providerModel: string;
  status: string;
  errorCode: string | null;
  latencyMs: number;
}): Promise<void> {
  try {
    await execute(
      `INSERT INTO route_decisions
         (request_id, user_id, endpoint, model_id, channel_id, provider_model, attempt, reason, candidates, status, error_code,
          key_source, byok_key_id, latency_ms, created_at)
       VALUES (NULL, ?, ?, ?, NULL, ?, 1, 'byok', '[]', ?, ?, 'byok', ?, ?, ?)`,
      [
        input.call.userId,
        input.call.endpoint,
        input.call.modelId,
        input.providerModel,
        input.status,
        input.errorCode,
        input.call.key.id,
        Math.round(input.latencyMs),
        now(),
      ],
    );
  } catch {
    // 日志失败不影响调用
  }
}

/** 上游错误 → 面向用户的错误（不泄露密钥、不暴露内部地址） */
function upstreamFailure(status: number, body: Buffer): ApiError {
  const message = sanitizeUpstreamMessage(body).slice(0, 200);
  if (status === 401 || status === 403) {
    return new ApiError(401, "byok_key_invalid", "上游拒绝了该密钥，请检查密钥是否有效或已过期");
  }
  if (status === 404) {
    return new ApiError(400, "byok_model_not_found", `上游没有这个模型（404）：${message}`);
  }
  if (status === 429) {
    return new ApiError(429, "upstream_rate_limited", `上游限流（429）：${message}`);
  }
  if (status >= 500) {
    return new ApiError(502, "upstream_error", `上游服务异常（${status}）：${message}`);
  }
  return new ApiError(400, "upstream_error", `上游拒绝了请求（${status}）：${message}`);
}

async function prepare(call: ByokCall): Promise<{ adapter: ProviderAdapter; ctx: AttemptContext; mapping: ChannelModelRecord }> {
  const provider = call.key.provider_type as ByokProvider;
  const adapter = adapterFor(provider);
  if (!adapter.supports(call.op)) {
    throw new ApiError(400, "byok_provider_unsupported", `Provider ${provider} 不支持 ${call.op} 操作`);
  }
  const target = await resolveByokTarget(call.key, call.modelId);
  if (!target) {
    throw new ApiError(
      400,
      "byok_model_not_configured",
      `渠道「${call.key.name}」没有启用模型 ${call.modelId}，请在渠道设置里添加或启用`,
    );
  }
  const { binding, logical } = target;
  if (logical.capability !== call.capability) {
    throw new ApiError(
      400,
      "byok_capability_mismatch",
      `模型 ${logical.displayName} 的能力是 ${logical.capability}，不能用于 ${call.capability}`,
    );
  }
  assertCapability(binding, call.required);
  const channel = byokSyntheticChannel(call.key, { timeoutMs: call.timeoutMs });
  const ctx: AttemptContext = {
    channel,
    binding,
    apiKey: call.apiKey,
    providerModel: binding.provider_model,
    logicalModel: logical.id,
  };
  return { adapter, ctx, mapping: binding };
}

export async function byokBuffered(call: ByokCall): Promise<ByokBufferedResult> {
  const { adapter, ctx, mapping } = await prepare(call);
  const request = buildRequest(adapter, ctx, call, false);
  const started = Date.now();

  let raw: { status: number; body: Buffer; contentType: string; requestId: string | null; headers: Record<string, string | string[] | undefined> };
  try {
    raw =
      call.key.provider_type === "mock"
        ? await runMock(ctx, request)
        : await fetchUpstream(request, { maxBytes: call.maxResponseBytes ?? env.limits.maxUpstreamBytes });
  } catch (err) {
    const latencyMs = Date.now() - started;
    await recordByokRoute({ call, providerModel: mapping.provider_model, status: "failed", errorCode: "network", latencyMs });
    await recordByokUsage({
      userId: call.userId,
      keyId: call.key.id,
      model: call.modelId,
      endpoint: call.endpoint,
      providerModel: mapping.provider_model,
      ok: false,
      error: (err as Error).message,
      latencyMs,
    });
    if (err instanceof ChannelFetchError && err.phase === "timeout") {
      throw new ApiError(504, "upstream_timeout", "上游响应超时");
    }
    throw new ApiError(502, "upstream_unreachable", "无法连接上游服务");
  }

  const latencyMs = Date.now() - started;
  if (raw.status < 200 || raw.status >= 300) {
    await recordByokRoute({
      call,
      providerModel: mapping.provider_model,
      status: "failed",
      errorCode: `http_${raw.status}`,
      latencyMs,
    });
    await recordByokUsage({
      userId: call.userId,
      keyId: call.key.id,
      model: call.modelId,
      endpoint: call.endpoint,
      providerModel: mapping.provider_model,
      ok: false,
      error: sanitizeUpstreamMessage(raw.body),
      latencyMs,
    });
    throw upstreamFailure(raw.status, raw.body);
  }

  const normalized: NormalizedResponse = adapter.normalizeChat(raw);
  await recordByokRoute({ call, providerModel: mapping.provider_model, status: "success", errorCode: null, latencyMs });
  await recordByokUsage({
    userId: call.userId,
    keyId: call.key.id,
    model: call.modelId,
    endpoint: call.endpoint,
    providerModel: mapping.provider_model,
    ok: true,
    promptTokens: normalized.usage?.promptTokens ?? 0,
    completionTokens: normalized.usage?.completionTokens ?? 0,
    requestId: normalized.requestId,
    latencyMs,
  });

  return {
    status: normalized.status,
    body: normalized.body,
    contentType: normalized.contentType,
    requestId: normalized.requestId,
    usage: normalized.usage,
    providerModel: mapping.provider_model,
    keySource: "byok",
    keyId: call.key.id,
    latencyMs,
  };
}

export async function byokStream(call: ByokCall): Promise<ByokStreamResult> {
  const { adapter, ctx, mapping } = await prepare(call);
  const request = buildRequest(adapter, ctx, call, true);
  if (call.timeoutMs !== undefined) request.timeoutMs = call.timeoutMs;
  if (call.idleTimeoutMs !== undefined) request.idleTimeoutMs = call.idleTimeoutMs;
  if (call.maxDurationMs !== undefined) request.maxDurationMs = call.maxDurationMs;
  const started = Date.now();

  let raw: {
    status: number;
    contentType: string;
    requestId: string | null;
    headers: Record<string, string | string[] | undefined>;
    stream: ReadableStream<Uint8Array>;
  };
  try {
    raw =
      call.key.provider_type === "mock"
        ? await (await import("../channel/providers/mock.ts")).runMockStream(ctx, request)
        : await streamUpstream(request, { maxBytes: call.maxResponseBytes ?? env.limits.maxUpstreamBytes });
  } catch (err) {
    const latencyMs = Date.now() - started;
    await recordByokRoute({ call, providerModel: mapping.provider_model, status: "failed", errorCode: "network", latencyMs });
    await recordByokUsage({
      userId: call.userId,
      keyId: call.key.id,
      model: call.modelId,
      endpoint: call.endpoint,
      providerModel: mapping.provider_model,
      ok: false,
      error: (err as Error).message,
      latencyMs,
    });
    if (err instanceof ChannelFetchError && err.phase === "timeout") {
      throw new ApiError(504, "upstream_timeout", "上游响应超时");
    }
    throw new ApiError(502, "upstream_unreachable", "无法连接上游服务");
  }

  if (raw.status < 200 || raw.status >= 300) {
    const reader = raw.stream.getReader();
    const chunks: Buffer[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      if (chunks.reduce((sum, chunk) => sum + chunk.length, 0) > 64 * 1024) break;
    }
    const body = Buffer.concat(chunks);
    const latencyMs = Date.now() - started;
    await recordByokRoute({
      call,
      providerModel: mapping.provider_model,
      status: "failed",
      errorCode: `http_${raw.status}`,
      latencyMs,
    });
    await recordByokUsage({
      userId: call.userId,
      keyId: call.key.id,
      model: call.modelId,
      endpoint: call.endpoint,
      providerModel: mapping.provider_model,
      ok: false,
      error: sanitizeUpstreamMessage(body),
      latencyMs,
    });
    throw upstreamFailure(raw.status, body);
  }

  const latencyMs = Date.now() - started;
  const normalized = adapter.normalizeStream(raw);
  await recordByokRoute({ call, providerModel: mapping.provider_model, status: "success", errorCode: null, latencyMs });

  return {
    response: normalized,
    requestId: raw.requestId,
    providerModel: mapping.provider_model,
    keySource: "byok",
    keyId: call.key.id,
    latencyMs,
    release: () => undefined,
  };
}
