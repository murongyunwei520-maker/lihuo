import { now } from "../../db.ts";
import { execute } from "../../dal/index.ts";
import { env } from "../../env.ts";
import { ApiError } from "../../http/context.ts";
import { gatewayRequest, gatewayStreamRequest } from "../gateway.ts";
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
  RetryPolicy,
  UpstreamCostRates,
  UpstreamRequest,
  UpstreamResponse,
} from "./types.ts";
import { ZERO_COST } from "./types.ts";
import { ChannelFetchError, fetchUpstream, streamUpstream } from "./channel-fetch.ts";
import { release, tryAcquire } from "./concurrency.ts";
import { adapterFor } from "./providers/index.ts";
import { runMock, runMockStream, probeMock } from "./providers/mock.ts";
import { channelAad, decryptChannelSecret } from "./secret-box.ts";
import { selectChannel, type RequiredFeatures, type SelectResult } from "./router.ts";
import { recordChannelAttempt } from "./usage.ts";

/**
 * 渠道执行器：选路 → 构造请求 → 安全建连 → 归一化 → 失败分类与切换。
 *
 * 兼容原则：模型没有任何渠道绑定时走 legacy 单网关（调用方传入 legacy 回调），
 * 因此 P0 的调用链与协议完全不变。
 */

const RETRY_POLICY: Record<Operation, RetryPolicy> = {
  chat: "safe",
  chat_stream: "safe",
  embedding: "safe",
  image: "connect_only",
  audio_speech: "connect_only",
  video_create: "connect_only",
  video_poll: "safe",
  video_content: "safe",
  video_cancel: "safe",
  health: "never",
};

export interface RouteMeta {
  channelId: string | null;
  providerModel: string;
  routeReason: string;
  rates: UpstreamCostRates;
  legacy: boolean;
}

interface BaseInput {
  op: Operation;
  endpoint: string;
  modelId: string;
  capability: Capability;
  required?: RequiredFeatures;
  pinnedChannelId?: string | null;
  userId?: number | null;
  requestId?: string | null;
  attempts?: number;
  /** 上游响应体上限（视频产物需要比 JSON 更大的上限） */
  maxBytes?: number;
  /** 覆盖渠道默认超时（取消这类必须快速返回的操作使用） */
  timeoutMs?: number;
  /** 幂等键：只有声明幂等能力的渠道会写进上游请求头 */
  idempotencyKey?: string | null;
}

interface BufferedCore extends BaseInput {
  build: (ctx: AttemptContext) => UpstreamRequest;
  normalize: (res: UpstreamResponse, ctx: AttemptContext) => NormalizedResponse;
  legacy: () => Promise<{ status: number; body: Buffer; contentType: string; requestId: string | null }>;
}

interface StreamCore extends BaseInput {
  signal?: AbortSignal;
  build: (ctx: AttemptContext) => UpstreamRequest;
  legacy: () => Promise<{ response: Response; requestId: string | null }>;
}

export interface BufferedResult extends RouteMeta {
  status: number;
  body: Buffer;
  contentType: string;
  requestId: string | null;
  usage: { promptTokens: number; completionTokens: number } | null;
  errorKind?: string;
  latencyMs: number;
}

export interface StreamResult extends RouteMeta {
  response: Response;
  requestId: string | null;
  latencyMs: number;
  release: () => void;
}

/* ------------------------------ 公共小件 ------------------------------ */

function safeJson(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

const FORBIDDEN_HEADERS = new Set([
  "host",
  "content-length",
  "content-type",
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "cookie",
  "connection",
  "transfer-encoding",
]);

function extraHeaders(channel: ChannelRecord): Record<string, string> {
  const raw = safeJson(channel.extra_headers);
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= 20) break;
    const name = key.toLowerCase().trim();
    if (!name || FORBIDDEN_HEADERS.has(name)) continue;
    if (typeof value !== "string" || value.length > 500) continue;
    out[name] = value;
    count += 1;
  }
  return out;
}

function attemptContext(
  channel: ChannelRecord,
  binding: ChannelModelRecord,
  logicalModel: string,
  idempotencyKey?: string | null,
): AttemptContext {
  let apiKey = "";
  if (channel.api_key_cipher) {
    apiKey = decryptChannelSecret(channel.api_key_cipher, channelAad(channel.id, channel.api_key_version));
  }
  return { channel, binding, apiKey, providerModel: binding.provider_model, logicalModel, idempotencyKey: idempotencyKey ?? null };
}

async function recordDecision(input: {
  requestId: string | null;
  userId: number | null;
  endpoint: string;
  modelId: string;
  channelId: string | null;
  providerModel: string | null;
  attempt: number;
  reason: string;
  candidates: SelectResult["candidates"];
  status: string;
  errorCode: string | null;
  latencyMs: number;
}): Promise<void> {
  try {
    // 只保留排障需要的字段，并限制条数，避免超过列长导致 JSON 被截断
    const compact = input.candidates.slice(0, 20).map((item) => ({
      channelId: item.channelId,
      channelName: item.channelName,
      providerModel: item.providerModel,
      priority: item.priority,
      inflight: item.inflight,
      eligible: item.eligible,
      reason: item.reason,
    }));
    await execute(
      `INSERT INTO route_decisions
         (request_id, user_id, endpoint, model_id, channel_id, provider_model, attempt, reason, candidates, status, error_code, latency_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.requestId,
        input.userId,
        input.endpoint,
        input.modelId,
        input.channelId,
        input.providerModel,
        input.attempt,
        input.reason,
        JSON.stringify(compact),
        input.status,
        input.errorCode,
        Math.round(input.latencyMs),
        now(),
      ],
    );
  } catch {
    // 路由日志失败不影响请求
  }
}

async function markChannelSuccess(channel: ChannelRecord): Promise<void> {
  try {
    await execute(
      `UPDATE channels SET consecutive_failures = 0, health_status = 'healthy', last_error = NULL, updated_at = ? WHERE id = ?`,
      [now(), channel.id],
    );
  } catch {
    /* 统计失败不影响主链路 */
  }
}

async function markChannelFailure(channel: ChannelRecord, kind: string, message: string): Promise<void> {
  const failure = channel.consecutive_failures + 1;
  const severe = kind === "auth";
  const unhealthy = severe || failure >= env.channels.failureThreshold;
  const status = unhealthy ? "unhealthy" : "degraded";
  const detail = sanitizeUpstreamMessage(Buffer.from(message, "utf8")).slice(0, 300);
  try {
    await execute(
      `UPDATE channels SET consecutive_failures = ?, health_status = ?, last_error = ?, updated_at = ? WHERE id = ?`,
      [failure, status, detail, now(), channel.id],
    );
    await execute(
      `INSERT INTO channel_health_checks (channel_id, ok, status_code, latency_ms, error, checked_at) VALUES (?, 0, NULL, 0, ?, ?)`,
      [channel.id, `traffic:${kind}:${detail}`.slice(0, 500), now()],
    );
  } catch {
    /* 同上 */
  }
}

function retryableHttp(kind: string, policy: RetryPolicy): boolean {
  if (policy === "never") return false;
  // connect_only 遇到任何 HTTP 响应都说明请求已送达，不能重投
  if (policy !== "safe") return false;
  return !["client", "unknown"].includes(kind);
}

function retryableError(phase: string, policy: RetryPolicy): boolean {
  if (policy === "never") return false;
  if (phase === "connect") return true;
  return policy === "safe";
}

function unavailable(hasBindings: boolean, candidates: SelectResult["candidates"]): ApiError {
  const reasons = candidates.map((item) => `${item.channelId}:${item.reason}`);
  const capabilityOnly =
    candidates.length > 0 && candidates.every((item) => item.reason.startsWith("capability_mismatch") || item.reason.startsWith("provider_unsupported"));
  if (capabilityOnly) {
    return new ApiError(400, "no_capable_channel", `没有渠道支持该模型所需的能力（${reasons.join("; ")}）`);
  }
  return new ApiError(503, "no_available_channel", `模型暂时没有可用渠道（${reasons.slice(0, 8).join("; ") || "未绑定渠道"}）`);
}

function splitError(err: unknown): { phase: string; kind: string; message: string; status: number } {
  if (err instanceof ChannelFetchError) {
    if (err.phase === "connect") return { phase: "connect", kind: "network", message: err.message, status: 502 };
    if (err.phase === "timeout") return { phase: "timeout", kind: "timeout", message: err.message, status: 504 };
    if (err.phase === "too_large") return { phase: "too_large", kind: "server", message: err.message, status: 502 };
    return { phase: "network", kind: "network", message: err.message, status: 502 };
  }
  if (err instanceof ApiError) return { phase: "config", kind: "config", message: err.message, status: err.status };
  return { phase: "network", kind: "network", message: (err as Error).message || "上游不可用", status: 502 };
}

/* ------------------------------ 非流式 ------------------------------ */

export async function executeBuffered(core: BufferedCore): Promise<BufferedResult> {
  const policy = RETRY_POLICY[core.op];
  const maxAttempts = Math.max(1, core.pinnedChannelId ? 1 : (core.attempts ?? env.channels.maxAttempts));
  const exclude = new Set<string>();
  let last: SelectResult | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const selected = await selectChannel({
      modelId: core.modelId,
      op: core.op,
      capability: core.capability,
      required: core.required,
      pinnedChannelId: core.pinnedChannelId ?? null,
      exclude,
    });
    last = selected;

    if (!selected.selection) {
      if (!selected.hasBindings) {
        // 迁移兼容：完全没有绑定 → 旧单网关
        const legacy = await core.legacy();
        await recordDecision({
          requestId: core.requestId ?? null,
          userId: core.userId ?? null,
          endpoint: core.endpoint,
          modelId: core.modelId,
          channelId: null,
          providerModel: null,
          attempt: 1,
          reason: "legacy_fallback",
          candidates: [],
          status: legacy.status >= 200 && legacy.status < 300 ? "success" : "failed",
          errorCode: legacy.status >= 200 && legacy.status < 300 ? null : `http_${legacy.status}`,
          latencyMs: 0,
        });
        return {
          status: legacy.status,
          body: legacy.body,
          contentType: legacy.contentType,
          requestId: legacy.requestId,
          usage: null,
          channelId: null,
          providerModel: core.modelId,
          routeReason: "legacy_fallback",
          rates: ZERO_COST,
          legacy: true,
          latencyMs: 0,
        };
      }
      break;
    }

    const { channel, binding, reason } = selected.selection;
    if (!tryAcquire(channel.id, core.pinnedChannelId ? 0 : channel.max_concurrency)) {
      exclude.add(channel.id);
      continue;
    }

    const started = Date.now();
    let ctx: AttemptContext;
    try {
      ctx = attemptContext(channel, binding, core.modelId, core.idempotencyKey);
    } catch (err) {
      release(channel.id);
      await markChannelFailure(channel, "auth", (err as Error).message);
      await recordDecision({
        requestId: core.requestId ?? null,
        userId: core.userId ?? null,
        endpoint: core.endpoint,
        modelId: core.modelId,
        channelId: channel.id,
        providerModel: binding.provider_model,
        attempt,
        reason: attempt === 1 ? reason : "failover",
        candidates: selected.candidates,
        status: "failed",
        errorCode: "channel_key_unreadable",
        latencyMs: 0,
      });
      exclude.add(channel.id);
      if (attempt >= maxAttempts) throw err;
      continue;
    }

    try {
      const adapter = adapterFor(channel.provider_type);
      const request = { ...core.build(ctx) };
      request.headers = { ...extraHeaders(channel), ...request.headers };
      request.timeoutMs = request.timeoutMs ?? core.timeoutMs ?? channel.timeout_ms;
      request.connectTimeoutMs = request.connectTimeoutMs ?? channel.connect_timeout_ms;

      const raw = channel.provider_type === "mock" ? await runMock(ctx, request) : await fetchUpstream(request, { maxBytes: core.maxBytes ?? env.limits.maxUpstreamBytes });
      const latencyMs = Date.now() - started;

      if (raw.status >= 200 && raw.status < 300) {
        const normalized = core.normalize(raw, ctx);
        await markChannelSuccess(channel);
        await recordDecision({
          requestId: core.requestId ?? null,
          userId: core.userId ?? null,
          endpoint: core.endpoint,
          modelId: core.modelId,
          channelId: channel.id,
          providerModel: binding.provider_model,
          attempt,
          reason: attempt === 1 ? reason : "failover",
          candidates: selected.candidates,
          status: "success",
          errorCode: null,
          latencyMs,
        });
        return {
          status: normalized.status,
          body: normalized.body,
          contentType: normalized.contentType,
          requestId: normalized.requestId,
          usage: normalized.usage,
          channelId: channel.id,
          providerModel: binding.provider_model,
          routeReason: attempt === 1 ? reason : "failover",
          rates: {
            inMicrosPer1k: binding.upstream_in_micros_per_1k,
            outMicrosPer1k: binding.upstream_out_micros_per_1k,
            callMicros: binding.upstream_call_micros,
          },
          legacy: false,
          latencyMs,
        };
      }

      const classified = adapter.classify(raw.status, raw.body);
      await recordChannelAttempt({ channelId: channel.id, modelId: core.modelId, ok: false, latencyMs });
      await markChannelFailure(channel, classified.kind, `HTTP ${raw.status}`);
      await recordDecision({
        requestId: core.requestId ?? null,
        userId: core.userId ?? null,
        endpoint: core.endpoint,
        modelId: core.modelId,
        channelId: channel.id,
        providerModel: binding.provider_model,
        attempt,
        reason: attempt === 1 ? reason : "failover",
        candidates: selected.candidates,
        status: "failed",
        errorCode: `http_${raw.status}`,
        latencyMs,
      });

      if (attempt < maxAttempts && retryableHttp(classified.kind, policy)) {
        exclude.add(channel.id);
        continue;
      }
      return {
        status: raw.status,
        body: raw.body,
        contentType: raw.contentType,
        requestId: raw.requestId,
        usage: null,
        channelId: channel.id,
        providerModel: binding.provider_model,
        routeReason: attempt === 1 ? reason : "failover",
        rates: {
          inMicrosPer1k: binding.upstream_in_micros_per_1k,
          outMicrosPer1k: binding.upstream_out_micros_per_1k,
          callMicros: binding.upstream_call_micros,
        },
        legacy: false,
        errorKind: classified.kind,
        latencyMs,
      };
    } catch (err) {
      const detail = splitError(err);
      await recordChannelAttempt({ channelId: channel.id, modelId: core.modelId, ok: false, latencyMs: Date.now() - started });
      await markChannelFailure(channel, detail.kind, detail.message);
      await recordDecision({
        requestId: core.requestId ?? null,
        userId: core.userId ?? null,
        endpoint: core.endpoint,
        modelId: core.modelId,
        channelId: channel.id,
        providerModel: binding.provider_model,
        attempt,
        reason: attempt === 1 ? reason : "failover",
        candidates: selected.candidates,
        status: "failed",
        errorCode: detail.kind,
        latencyMs: Date.now() - started,
      });

      const canRetry = detail.phase !== "config" && attempt < maxAttempts && retryableError(detail.phase, policy);
      if (canRetry) {
        exclude.add(channel.id);
        continue;
      }
      if (detail.phase === "config") throw err;
      throw new ApiError(detail.status, detail.kind === "timeout" ? "upstream_timeout" : "upstream_unreachable", detail.message);
    } finally {
      release(channel.id);
    }
  }

  throw unavailable(Boolean(last?.hasBindings), last?.candidates ?? []);
}

/* ------------------------------ 流式 ------------------------------ */

function wrapStream(stream: ReadableStream<Uint8Array>, onDone: () => void): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    onDone();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        finish();
        controller.error(err);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

async function readStreamLimited(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export async function executeStream(core: StreamCore): Promise<StreamResult> {
  const policy = RETRY_POLICY[core.op];
  const maxAttempts = Math.max(1, core.pinnedChannelId ? 1 : (core.attempts ?? env.channels.maxAttempts));
  const exclude = new Set<string>();
  let last: SelectResult | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    core.signal?.throwIfAborted();
    const selected = await selectChannel({
      modelId: core.modelId,
      op: core.op,
      capability: core.capability,
      required: core.required,
      pinnedChannelId: core.pinnedChannelId ?? null,
      exclude,
    });
    last = selected;

    if (!selected.selection) {
      if (!selected.hasBindings) {
        const legacy = await core.legacy();
        await recordDecision({
          requestId: core.requestId ?? null,
          userId: core.userId ?? null,
          endpoint: core.endpoint,
          modelId: core.modelId,
          channelId: null,
          providerModel: null,
          attempt: 1,
          reason: "legacy_fallback",
          candidates: [],
          status: "success",
          errorCode: null,
          latencyMs: 0,
        });
        return {
          response: legacy.response,
          requestId: legacy.requestId,
          channelId: null,
          providerModel: core.modelId,
          routeReason: "legacy_fallback",
          rates: ZERO_COST,
          legacy: true,
          latencyMs: 0,
          release: () => undefined,
        };
      }
      break;
    }

    const { channel, binding, reason } = selected.selection;
    if (!tryAcquire(channel.id, core.pinnedChannelId ? 0 : channel.max_concurrency)) {
      exclude.add(channel.id);
      continue;
    }

    const started = Date.now();
    let ctx: AttemptContext;
    try {
      ctx = attemptContext(channel, binding, core.modelId, core.idempotencyKey);
    } catch (err) {
      release(channel.id);
      await markChannelFailure(channel, "auth", (err as Error).message);
      exclude.add(channel.id);
      if (attempt >= maxAttempts) throw err;
      continue;
    }

    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      release(channel.id);
    };

    try {
      const adapter = adapterFor(channel.provider_type);
      const request = { ...core.build(ctx) };
      request.headers = { ...extraHeaders(channel), ...request.headers };
      request.timeoutMs = request.timeoutMs ?? core.timeoutMs ?? channel.timeout_ms;
      request.connectTimeoutMs = request.connectTimeoutMs ?? channel.connect_timeout_ms;

      const raw =
        channel.provider_type === "mock" ? await runMockStream(ctx, request) : await streamUpstream({ ...request, signal: core.signal });
      const latencyMs = Date.now() - started;

      if (raw.status < 200 || raw.status >= 300) {
        const body = await readStreamLimited(raw.stream, 64 * 1024);
        const classified = adapter.classify(raw.status, body);
        await recordChannelAttempt({ channelId: channel.id, modelId: core.modelId, ok: false, latencyMs });
        await markChannelFailure(channel, classified.kind, `HTTP ${raw.status}`);
        await recordDecision({
          requestId: core.requestId ?? null,
          userId: core.userId ?? null,
          endpoint: core.endpoint,
          modelId: core.modelId,
          channelId: channel.id,
          providerModel: binding.provider_model,
          attempt,
          reason: attempt === 1 ? reason : "failover",
          candidates: selected.candidates,
          status: "failed",
          errorCode: `http_${raw.status}`,
          latencyMs,
        });
        releaseOnce();
        if (attempt < maxAttempts && retryableHttp(classified.kind, policy)) {
          exclude.add(channel.id);
          continue;
        }
        throw new ApiError(
          raw.status >= 500 ? 502 : raw.status,
          "upstream_error",
          sanitizeUpstreamMessage(body) || `上游返回 ${raw.status}`,
        );
      }

      const normalized = adapter.normalizeStream(raw);
      await markChannelSuccess(channel);
      await recordDecision({
        requestId: core.requestId ?? null,
        userId: core.userId ?? null,
        endpoint: core.endpoint,
        modelId: core.modelId,
        channelId: channel.id,
        providerModel: binding.provider_model,
        attempt,
        reason: attempt === 1 ? reason : "failover",
        candidates: selected.candidates,
        status: "success",
        errorCode: null,
        latencyMs,
      });

      const stream = normalized.body
        ? wrapStream(normalized.body, releaseOnce)
        : new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
              releaseOnce();
            },
          });

      return {
        response: new Response(stream, { status: normalized.status, headers: normalized.headers }),
        requestId: normalized.headers.get("x-request-id") ?? raw.requestId,
        channelId: channel.id,
        providerModel: binding.provider_model,
        routeReason: attempt === 1 ? reason : "failover",
        rates: {
          inMicrosPer1k: binding.upstream_in_micros_per_1k,
          outMicrosPer1k: binding.upstream_out_micros_per_1k,
          callMicros: binding.upstream_call_micros,
        },
        legacy: false,
        latencyMs,
        release: releaseOnce,
      };
    } catch (err) {
      releaseOnce();
      if (err instanceof ApiError) throw err;
      const detail = splitError(err);
      await recordChannelAttempt({ channelId: channel.id, modelId: core.modelId, ok: false, latencyMs: Date.now() - started });
      await markChannelFailure(channel, detail.kind, detail.message);
      await recordDecision({
        requestId: core.requestId ?? null,
        userId: core.userId ?? null,
        endpoint: core.endpoint,
        modelId: core.modelId,
        channelId: channel.id,
        providerModel: binding.provider_model,
        attempt,
        reason: attempt === 1 ? reason : "failover",
        candidates: selected.candidates,
        status: "failed",
        errorCode: detail.kind,
        latencyMs: Date.now() - started,
      });
      if (detail.phase !== "config" && attempt < maxAttempts && retryableError(detail.phase, policy)) {
        exclude.add(channel.id);
        continue;
      }
      throw new ApiError(detail.status, detail.kind === "timeout" ? "upstream_timeout" : "upstream_unreachable", detail.message);
    }
  }

  throw unavailable(Boolean(last?.hasBindings), last?.candidates ?? []);
}

/* ------------------------------ 业务封装 ------------------------------ */

export interface CommonCall {
  userId?: number | null;
  requestId?: string | null;
  pinnedChannelId?: string | null;
  attempts?: number;
}

export async function chatCompletion(input: {
  modelId: string;
  payload: ChatPayload;
  legacy: BufferedCore["legacy"];
  call?: CommonCall;
}): Promise<BufferedResult> {
  return executeBuffered({
    op: "chat",
    endpoint: "chat",
    modelId: input.modelId,
    capability: "text",
    userId: input.call?.userId ?? null,
    requestId: input.call?.requestId ?? null,
    pinnedChannelId: input.call?.pinnedChannelId ?? null,
    build: (ctx) => adapterFor(ctx.channel.provider_type).buildChat(ctx, input.payload, false),
    normalize: (res, ctx) => adapterFor(ctx.channel.provider_type).normalizeChat(res),
    legacy: input.legacy,
  });
}

export async function chatCompletionStream(input: {
  modelId: string;
  payload: ChatPayload;
  legacy: StreamCore["legacy"];
  call?: CommonCall;
}): Promise<StreamResult> {
  return executeStream({
    op: "chat_stream",
    endpoint: "chat/stream",
    modelId: input.modelId,
    capability: "text",
    required: { streaming: true },
    userId: input.call?.userId ?? null,
    requestId: input.call?.requestId ?? null,
    build: (ctx) => adapterFor(ctx.channel.provider_type).buildChat(ctx, input.payload, true),
    legacy: input.legacy,
  });
}

export async function createEmbedding(input: {
  modelId: string;
  payload: EmbeddingPayload;
  legacy: BufferedCore["legacy"];
  call?: CommonCall;
}): Promise<BufferedResult> {
  return executeBuffered({
    op: "embedding",
    endpoint: "embeddings",
    modelId: input.modelId,
    capability: "embedding",
    userId: input.call?.userId ?? null,
    requestId: input.call?.requestId ?? null,
    build: (ctx) => adapterFor(ctx.channel.provider_type).buildEmbedding(ctx, input.payload),
    normalize: (res, ctx) => {
      const adapter = adapterFor(ctx.channel.provider_type);
      return adapter.normalizeEmbedding ? adapter.normalizeEmbedding(res) : { ...res, usage: null };
    },
    legacy: input.legacy,
  });
}

export async function generateImage(input: {
  modelId: string;
  payload: ImagePayload;
  legacy: BufferedCore["legacy"];
  call?: CommonCall;
}): Promise<BufferedResult> {
  return executeBuffered({
    op: "image",
    endpoint: input.payload.multipart ? "image-edits" : "image-generations",
    modelId: input.modelId,
    capability: "image",
    userId: input.call?.userId ?? null,
    requestId: input.call?.requestId ?? null,
    build: (ctx) => adapterFor(ctx.channel.provider_type).buildImage(ctx, input.payload),
    normalize: (res, ctx) => {
      const adapter = adapterFor(ctx.channel.provider_type);
      return adapter.normalizeImage ? adapter.normalizeImage(res) : { ...res, usage: null };
    },
    legacy: input.legacy,
  });
}

export async function synthesizeSpeech(input: {
  modelId: string;
  payload: AudioPayload;
  legacy: BufferedCore["legacy"];
  call?: CommonCall;
}): Promise<BufferedResult> {
  return executeBuffered({
    op: "audio_speech",
    endpoint: "audio-speech",
    modelId: input.modelId,
    capability: "audio",
    userId: input.call?.userId ?? null,
    requestId: input.call?.requestId ?? null,
    build: (ctx) => adapterFor(ctx.channel.provider_type).buildAudio(ctx, input.payload),
    normalize: (res) => ({ ...res, usage: null }),
    legacy: input.legacy,
  });
}

export async function createVideoTask(input: {
  modelId: string;
  params: Record<string, unknown>;
  legacy: BufferedCore["legacy"];
  call?: CommonCall;
  /** 稳定幂等键：同一任务的重试必须复用（是否真的发给上游由渠道能力决定） */
  idempotencyKey?: string | null;
}): Promise<BufferedResult> {
  return executeBuffered({
    op: "video_create",
    endpoint: "video-generations",
    modelId: input.modelId,
    capability: "video",
    required: { video: true },
    userId: input.call?.userId ?? null,
    requestId: input.call?.requestId ?? null,
    idempotencyKey: input.idempotencyKey ?? null,
    build: (ctx) => adapterFor(ctx.channel.provider_type).buildVideoCreate(ctx, input.params),
    normalize: (res) => ({ ...res, usage: null }),
    legacy: input.legacy,
  });
}

export async function pollVideoTask(input: {
  modelId: string;
  providerTaskId: string;
  pinnedChannelId: string | null;
  legacy: BufferedCore["legacy"];
  call?: CommonCall;
}): Promise<BufferedResult> {
  return executeBuffered({
    op: "video_poll",
    endpoint: "video-poll",
    modelId: input.modelId,
    capability: "video",
    pinnedChannelId: input.pinnedChannelId,
    attempts: 1,
    userId: input.call?.userId ?? null,
    build: (ctx) => adapterFor(ctx.channel.provider_type).buildVideoPoll(ctx, input.providerTaskId),
    normalize: (res) => ({ ...res, usage: null }),
    legacy: input.legacy,
  });
}

export async function fetchVideoContent(input: {
  modelId: string;
  providerTaskId: string;
  pinnedChannelId: string | null;
  legacy: BufferedCore["legacy"];
  call?: CommonCall;
}): Promise<BufferedResult> {
  return executeBuffered({
    op: "video_content",
    endpoint: "video-content",
    modelId: input.modelId,
    capability: "video",
    pinnedChannelId: input.pinnedChannelId,
    attempts: 1,
    maxBytes: env.limits.maxArtifactBytes,
    userId: input.call?.userId ?? null,
    build: (ctx) => adapterFor(ctx.channel.provider_type).buildVideoContent(ctx, input.providerTaskId),
    normalize: (res) => ({ ...res, usage: null }),
    legacy: input.legacy,
  });
}

export async function cancelVideoTask(input: {
  modelId: string;
  providerTaskId: string;
  pinnedChannelId: string | null;
  legacy: BufferedCore["legacy"];
  call?: CommonCall;
  /** 取消必须快速返回：默认 8s，避免用户请求挂在取消上 */
  timeoutMs?: number;
}): Promise<BufferedResult> {
  return executeBuffered({
    op: "video_cancel",
    endpoint: "video-cancel",
    modelId: input.modelId,
    capability: "video",
    pinnedChannelId: input.pinnedChannelId,
    attempts: 1,
    timeoutMs: input.timeoutMs,
    userId: input.call?.userId ?? null,
    requestId: input.call?.requestId ?? null,
    build: (ctx) => adapterFor(ctx.channel.provider_type).buildVideoCancel(ctx, input.providerTaskId),
    normalize: (res) => ({ ...res, usage: null }),
    legacy: input.legacy,
  });
}

/** 供健康检查复用：直接按渠道构造探活请求，不参与选路 */
export async function probeChannel(
  channel: ChannelRecord,
  binding: ChannelModelRecord | null,
  logicalModel: string,
): Promise<{ ok: boolean; status: number; latencyMs: number; error: string | null }> {
  if (channel.provider_type === "mock") {
    const ctx = attemptContext(channel, binding ?? mockBinding(channel.id, logicalModel), logicalModel);
    return probeMock(ctx);
  }
  const started = Date.now();
  try {
    const ctx = attemptContext(channel, binding ?? mockBinding(channel.id, logicalModel), logicalModel);
    const request = adapterFor(channel.provider_type).buildHealthProbe(ctx);
    request.headers = { ...extraHeaders(channel), ...request.headers };
    request.timeoutMs = request.timeoutMs ?? env.channels.healthTimeoutMs;
    request.connectTimeoutMs = 4000;
    const res = await fetchUpstream(request, { maxBytes: 256 * 1024 });
    const latencyMs = Date.now() - started;
    if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, latencyMs, error: null };
    return { ok: false, status: res.status, latencyMs, error: `HTTP ${res.status}: ${sanitizeUpstreamMessage(res.body).slice(0, 200)}` };
  } catch (err) {
    return { ok: false, status: 0, latencyMs: Date.now() - started, error: (err as Error).message.slice(0, 200) };
  }
}

function mockBinding(channelId: string, modelId: string): ChannelModelRecord {
  return {
    id: 0,
    channel_id: channelId,
    model_id: modelId,
    provider_model: modelId,
    enabled: 1,
    context_length: null,
    max_output_tokens: null,
    supports_streaming: 1,
    supports_vision: 0,
    supports_tools: 0,
    supports_video: 1,
    upstream_in_micros_per_1k: 0,
    upstream_out_micros_per_1k: 0,
    upstream_call_micros: 0,
    params_override: "{}",
    created_at: now(),
    updated_at: now(),
  };
}

export { gatewayRequest, gatewayStreamRequest };
