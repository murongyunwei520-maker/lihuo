import { randomBytes } from "node:crypto";

import { mockChatStream, mockGateway } from "../../gateway.ts";
import { ChannelFetchError, fetchUpstream } from "../channel-fetch.ts";
import { videoIdempotentCreate } from "../capabilities.ts";
import type {
  AttemptContext,
  ChatPayload,
  ErrorKind,
  NormalizedResponse,
  Operation,
  ProviderAdapter,
  UpstreamRequest,
  UpstreamResponse,
  UpstreamStream,
} from "../types.ts";
import { classifyHttp, parseJson, readOpenAiUsage } from "./base.ts";
import { safeOptions } from "./openai.ts";

/**
 * 本地/测试用 Provider：不访问任何网络，复用 P0 的 mock 数据。
 * 仅当 LIHUO_CHANNEL_ALLOW_MOCK=true（非生产默认开启）时可创建。
 *
 * providerOptions 支持：
 *   mockBehavior: "ok" | "error500" | "auth_error" | "timeout"
 *   mockDelayMs: number
 */

const BASE = "mock://upstream";

export const mockAdapter: ProviderAdapter = {
  type: "mock",
  supports(_op: Operation): boolean {
    return true;
  },
  buildChat(_ctx: AttemptContext, payload: ChatPayload, stream: boolean): UpstreamRequest {
    return {
      url: `${BASE}/v1/chat/completions${stream ? "?stream=1" : ""}`,
      method: "POST",
      headers: {},
      body: JSON.stringify(payload),
      contentType: "application/json",
    };
  },
  buildEmbedding(_ctx: AttemptContext, payload): UpstreamRequest {
    return {
      url: `${BASE}/v1/embeddings`,
      method: "POST",
      headers: {},
      body: JSON.stringify(payload),
      contentType: "application/json",
    };
  },
  buildImage(_ctx: AttemptContext, payload): UpstreamRequest {
    return {
      url: `${BASE}/v1/images/generations`,
      method: "POST",
      headers: {},
      body: JSON.stringify({ prompt: payload.prompt, ...payload.params }),
      contentType: "application/json",
    };
  },
  buildAudio(_ctx: AttemptContext, payload): UpstreamRequest {
    return {
      url: `${BASE}/v1/audio/speech`,
      method: "POST",
      headers: {},
      body: JSON.stringify(payload),
      contentType: "application/json",
    };
  },
  buildVideoCreate(ctx: AttemptContext, params): UpstreamRequest {
    const headers: Record<string, string> = {};
    // 与真实适配器保持一致：只有声明支持幂等创建的渠道才带幂等键
    if (ctx.idempotencyKey && videoIdempotentCreate(ctx.channel)) headers["idempotency-key"] = ctx.idempotencyKey;
    return { url: `${BASE}/v1/videos`, method: "POST", headers, body: JSON.stringify(params), contentType: "application/json" };
  },
  buildVideoPoll(_ctx: AttemptContext, providerTaskId: string): UpstreamRequest {
    return { url: `${BASE}/v1/videos/${encodeURIComponent(providerTaskId)}`, method: "GET", headers: {} };
  },
  buildVideoContent(_ctx: AttemptContext, providerTaskId: string): UpstreamRequest {
    return { url: `${BASE}/v1/videos/${encodeURIComponent(providerTaskId)}/content`, method: "GET", headers: {} };
  },
  buildVideoCancel(_ctx: AttemptContext, providerTaskId: string): UpstreamRequest {
    return { url: `${BASE}/v1/videos/${encodeURIComponent(providerTaskId)}`, method: "DELETE", headers: {} };
  },
  buildHealthProbe(_ctx: AttemptContext): UpstreamRequest {
    return { url: `${BASE}/v1/models`, method: "GET", headers: {} };
  },
  normalizeChat(res: UpstreamResponse): NormalizedResponse {
    return { ...res, usage: readOpenAiUsage(parseJson(res.body)) };
  },
  normalizeStream(res: UpstreamStream): Response {
    return new Response(res.stream, {
      status: res.status,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    });
  },
  classify(status: number): { kind: ErrorKind; retryable: boolean } {
    return classifyHttp(status);
  },
};

function behaviorOf(ctx: AttemptContext): { behavior: string; delayMs: number } {
  const options = safeOptions(ctx.channel.provider_options);
  return {
    behavior: typeof options.mockBehavior === "string" ? options.mockBehavior : "ok",
    delayMs: Number(options.mockDelayMs ?? 0) || 0,
  };
}

/** 视频创建/取消/轮询的专用行为：未配置时回落到 mockBehavior，保持旧测试语义不变 */
function videoBehaviorOf(
  ctx: AttemptContext,
  key: "mockCreateBehavior" | "mockCancelBehavior" | "mockPollBehavior",
): string {
  const options = safeOptions(ctx.channel.provider_options);
  if (typeof options[key] === "string" && options[key]) return options[key];
  return behaviorOf(ctx).behavior;
}

function errorResult(status: number, message: string, type?: string) {
  return {
    status,
    headers: { "content-type": "application/json" },
    contentType: "application/json",
    requestId: null,
    body: Buffer.from(JSON.stringify({ error: type ? { message, type } : { message } }), "utf8"),
  };
}

function jsonResult(status: number, payload: unknown) {
  return {
    status,
    headers: { "content-type": "application/json" },
    contentType: "application/json",
    // 与真实上游一致：成功响应带一个可追踪的请求 ID（任务表会保存它用于对账）
    requestId: `mock_${randomBytes(6).toString("hex")}`,
    body: Buffer.from(JSON.stringify(payload), "utf8"),
  };
}

async function applyDelay(ctx: AttemptContext): Promise<void> {
  const { delayMs } = behaviorOf(ctx);
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
}

/* ------------------------------ 视频任务的不确定行为 ------------------------------ */

/**
 * 幂等键 → 上游任务 ID。
 *
 * 只在渠道声明 `videoIdempotentCreate=true` 时写入，用来模拟「上游按幂等键去重」。
 * 未声明的渠道每次创建都会得到新 ID —— 这也是测试「不得盲目重试」的依据：
 * 一旦代码真的重试，就会多出一个上游任务。
 */
const idempotentTasks = new Map<string, string>();
let videoSeq = 0;

function nextVideoId(): string {
  videoSeq += 1;
  // 保持 `vid_<base36 毫秒>` 前缀：mockGateway 的轮询分支用 parseInt(...,36) 推算创建时间，
  // 因此序列号放在下划线之后（parseInt 会在非 base36 字符处停止）。
  return `vid_${Date.now().toString(36)}_${videoSeq.toString(36)}`;
}

function idempotencyKeyOf(ctx: AttemptContext, req: UpstreamRequest): string | null {
  if (!videoIdempotentCreate(ctx.channel)) return null;
  const raw = req.headers["idempotency-key"];
  return typeof raw === "string" && raw ? `${ctx.channel.id}:${raw}` : null;
}

async function runMockVideoCreate(ctx: AttemptContext, req: UpstreamRequest) {
  const behavior = videoBehaviorOf(ctx, "mockCreateBehavior");
  await applyDelay(ctx);

  if (behavior === "auth_error") return errorResult(401, "mock 渠道模拟鉴权失败");
  // 500 一律 ambiguous：即使带 JSON 错误体，也不能证明上游没建任务（Phase 5.3I）
  if (behavior === "error500") return errorResult(500, "mock 渠道模拟上游故障", "upstream_error");
  // 400 + Provider 自己的请求级错误类型 = 明确拒绝（可验证的拒绝语义）
  if (behavior === "error400") return errorResult(400, "mock 渠道模拟参数错误", "invalid_request_error");
  if (behavior === "error403") return errorResult(403, "mock 渠道模拟权限不足", "permission_error");
  if (behavior === "error429") return errorResult(429, "mock 渠道模拟限流", "rate_limit_error");
  // 400 但只有网关自造错误类型 = 无法证明未受理
  if (behavior === "error400_relay") return errorResult(400, "mock 中转层参数错误", "new_api_error");
  if (behavior === "timeout") throw new ChannelFetchError("timeout", "mock 渠道模拟创建超时");
  if (behavior === "no_id") return jsonResult(200, { object: "video", status: "queued" });

  const storeKey = idempotencyKeyOf(ctx, req);

  if (behavior === "error500_created") {
    // 中转层把上游超时包装成自己的 JSON 500，但上游其实已经建好任务。
    // 这是 Phase 5.3I 要防的核心场景：绝不能据此退款。
    if (storeKey) {
      const existing = idempotentTasks.get(storeKey);
      if (existing) {
        return jsonResult(200, { id: existing, object: "video", status: "queued", idempotent_reuse: true });
      }
      idempotentTasks.set(storeKey, nextVideoId());
    }
    return errorResult(500, "mock 渠道模拟：上游已创建但中转层返回 500", "upstream_error");
  }

  if (behavior === "create_then_timeout") {
    // 上游其实已经建好任务，但响应永远回不去：这正是「结果未知」的现场。
    // 若该幂等键已有记录，说明这是重放 —— 上游按幂等语义返回同一个任务。
    if (storeKey) {
      const existing = idempotentTasks.get(storeKey);
      if (existing) {
        return jsonResult(200, { id: existing, object: "video", status: "queued", idempotent_reuse: true });
      }
      idempotentTasks.set(storeKey, nextVideoId());
    }
    throw new ChannelFetchError("timeout", "mock 渠道模拟：任务已创建但响应丢失");
  }

  if (storeKey) {
    const existing = idempotentTasks.get(storeKey);
    if (existing) {
      return jsonResult(200, { id: existing, object: "video", status: "queued", idempotent_reuse: true });
    }
    const id = nextVideoId();
    idempotentTasks.set(storeKey, id);
    return jsonResult(200, { id, object: "video", status: "queued", created_at: Math.floor(Date.now() / 1000) });
  }

  return jsonResult(200, { id: nextVideoId(), object: "video", status: "queued", created_at: Math.floor(Date.now() / 1000) });
}

async function runMockVideoCancel(ctx: AttemptContext, req: UpstreamRequest) {
  const behavior = videoBehaviorOf(ctx, "mockCancelBehavior");
  await applyDelay(ctx);

  if (behavior === "cancel_unsupported") return errorResult(405, "mock 渠道不支持取消");
  if (behavior === "cancel_fail") return errorResult(500, "mock 渠道模拟取消失败");
  if (behavior === "cancel_timeout") throw new ChannelFetchError("timeout", "mock 渠道模拟取消超时");
  if (behavior === "cancel_completed") return jsonResult(409, { status: "succeeded", error: { message: "任务已完成，无法取消" } });
  // Phase 5.3I：取消成功与费用是两件事，费用必须由上游显式给出。
  // Phase 5.3J 修正：零费用必须是「显式最终 + 币种 + 单位」的完整信号，
  // 只有缺一项，服务端就必须按 charge_unknown 处理（这里故意保留各种残缺形态）。
  if (behavior === "cancel_ok_no_charge") {
    return jsonResult(200, {
      status: "canceled",
      canceled: true,
      charged: false,
      cost_cents: 0,
      currency: "CNY",
      unit: "cent",
      final: true,
    });
  }
  if (behavior === "cancel_zero_usd") {
    return jsonResult(200, { status: "canceled", charged: false, cost: 0, currency: "USD", unit: "yuan", final: true });
  }
  if (behavior === "cancel_zero_no_currency") {
    return jsonResult(200, { status: "canceled", charged: false, cost: 0, unit: "yuan", final: true });
  }
  if (behavior === "cancel_zero_nonfinal") {
    return jsonResult(200, { status: "canceled", charged: false, cost: 0, currency: "CNY", unit: "yuan", final: false });
  }
  if (behavior === "cancel_zero_unconfirmed") {
    return jsonResult(200, { status: "canceled", charged: false, cost: 0, currency: "CNY", unit: "yuan" });
  }
  if (behavior === "cancel_zero_cents_no_currency") {
    return jsonResult(200, { status: "canceled", charged: true, cost_cents: 0, final: true });
  }
  if (behavior === "cancel_ok_partial") {
    return jsonResult(200, { status: "canceled", canceled: true, charged: true, partial: true, cost_cents: 12, currency: "CNY", unit: "cent", final: true });
  }
  if (behavior === "cancel_ok_full") {
    return jsonResult(200, { status: "canceled", canceled: true, charged: true, cost_cents: 30, currency: "CNY", unit: "cent", final: true });
  }
  // 非人民币 / 非分单位：金额存在但不可结算（Phase 5.3J）
  if (behavior === "cancel_ok_usd") return jsonResult(200, { status: "canceled", charged: true, cost: 1.5, currency: "USD", unit: "yuan" });
  if (behavior === "cancel_ok_yuan") return jsonResult(200, { status: "canceled", charged: true, cost: 0.12, currency: "CNY", unit: "yuan" });
  // 金额未最终确定：上游说还会更新
  if (behavior === "cancel_ok_nonfinal") return jsonResult(200, { status: "canceled", charged: true, cost_cents: 20, final: false });
  // 默认：只说明任务停了，不说明是否收费
  return jsonResult(200, { status: "canceled", canceled: true });
}

async function runMockVideoPoll(ctx: AttemptContext, req: UpstreamRequest) {
  const behavior = videoBehaviorOf(ctx, "mockPollBehavior");
  await applyDelay(ctx);

  if (behavior === "poll_missing") return errorResult(404, "mock 渠道模拟上游任务不存在");
  if (behavior === "poll_running") return jsonResult(200, { status: "processing", progress: 30 });
  if (behavior === "poll_failed") return jsonResult(200, { status: "failed" });
  if (behavior === "poll_succeeded") return jsonResult(200, { status: "succeeded" });
  // 已完成 + 显式费用：用于验证「already_finished 也能按实际费用结算」
  if (behavior === "poll_succeeded_charged") return jsonResult(200, { status: "succeeded", charged: true, cost_cents: 25 });
  if (behavior === "poll_succeeded_free") return jsonResult(200, { status: "succeeded", charged: false, cost_cents: 0 });
  if (behavior === "poll_error") return errorResult(500, "mock 渠道模拟轮询失败");

  const result = await mockGateway(req.url.replace(BASE, ""), { method: req.method });
  return {
    status: result.status,
    headers: { "content-type": result.contentType },
    contentType: result.contentType,
    requestId: result.requestId,
    body: result.body,
  };
}

/** 非流式：由 executor 在 provider_type=mock 时直接调用 */
export async function runMock(ctx: AttemptContext, req: UpstreamRequest) {
  const path = req.url.replace(BASE, "") || "/v1/models";
  const method = req.method.toUpperCase();

  if (path === "/v1/videos" && method === "POST") return runMockVideoCreate(ctx, req);
  if (path.startsWith("/v1/videos/") && method === "DELETE") return runMockVideoCancel(ctx, req);
  if (path.startsWith("/v1/videos/") && method === "GET" && !path.endsWith("/content")) {
    return runMockVideoPoll(ctx, req);
  }

  const { behavior } = behaviorOf(ctx);
  if (behavior === "auth_error") return errorResult(401, "mock 渠道模拟鉴权失败");
  if (behavior === "error500") return errorResult(500, "mock 渠道模拟上游故障");
  if (behavior === "error400") return errorResult(400, "mock 渠道模拟参数错误");
  await applyDelay(ctx);
  if (behavior === "timeout") throw new ChannelFetchError("timeout", "mock 渠道模拟超时");

  const result = await mockGateway(path, { method: req.method });
  return {
    status: result.status,
    headers: { "content-type": result.contentType },
    contentType: result.contentType,
    requestId: result.requestId,
    body: result.body,
  };
}

/** 流式：仅用于 chat_stream */
export async function runMockStream(ctx: AttemptContext, req: UpstreamRequest) {
  const { behavior } = behaviorOf(ctx);
  if (behavior === "auth_error" || behavior === "error500") {
    const status = behavior === "auth_error" ? 401 : 500;
    return {
      ...errorResult(status, behavior === "auth_error" ? "mock 渠道模拟鉴权失败" : "mock 渠道模拟上游故障"),
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      }),
    };
  }
  await applyDelay(ctx);
  const response = mockChatStream(req.body);
  return {
    status: response.status,
    headers: { "content-type": "text/event-stream" },
    contentType: "text/event-stream",
    requestId: null,
    stream: response.body!,
  };
}

/** 探活：mock 渠道永远视为可达（真正的失败由 mockBehavior 控制） */
export async function probeMock(ctx: AttemptContext): Promise<{ ok: boolean; status: number; latencyMs: number; error: string | null }> {
  const { behavior } = behaviorOf(ctx);
  if (behavior === "auth_error") return { ok: false, status: 401, latencyMs: 0, error: "鉴权失败（mock）" };
  if (behavior === "error500") return { ok: false, status: 500, latencyMs: 0, error: "上游 5xx（mock）" };
  if (behavior === "timeout") return { ok: false, status: 0, latencyMs: 8000, error: "连接超时（mock）" };
  return { ok: true, status: 200, latencyMs: 0, error: null };
}

export { fetchUpstream };
