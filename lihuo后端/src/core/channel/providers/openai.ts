import { ApiError } from "../../../http/context.ts";
import { encodeMultipart } from "../channel-fetch.ts";
import type {
  AttemptContext,
  AudioPayload,
  ChatPayload,
  EmbeddingPayload,
  ErrorKind,
  ImagePayload,
  NormalizedResponse,
  Operation,
  ProviderAdapter,
  ProviderType,
  UpstreamRequest,
  UpstreamResponse,
  UpstreamStream,
} from "../types.ts";
import { videoIdempotentCreate } from "../capabilities.ts";
import { mapVideoParamsForUpstream } from "../video-params.ts";
import { apiRoot, classifyHttp, parseJson, passthroughStream, readOpenAiUsage } from "./base.ts";

/**
 * OpenAI 兼容协议（OpenAI 官方 / New-API / 自建中转）。
 * 这里保持「原样透传」：不做字段翻译，避免丢失厂商扩展参数。
 */

const OPS: Operation[] = [
  "chat",
  "chat_stream",
  "embedding",
  "image",
  "audio_speech",
  "video_create",
  "video_poll",
  "video_content",
  "video_cancel",
  "health",
];

export class OpenAiAdapter implements ProviderAdapter {
  type: ProviderType;

  constructor(type: ProviderType = "openai") {
    this.type = type;
  }

  supports(op: Operation): boolean {
    return OPS.includes(op);
  }

  protected root(ctx: AttemptContext): string {
    const options = safeOptions(ctx.channel.provider_options);
    return apiRoot(ctx.channel.base_url, "v1", options.apiRoot);
  }

  protected auth(ctx: AttemptContext): Record<string, string> {
    if (!ctx.apiKey) return {};
    return { authorization: `Bearer ${ctx.apiKey}` };
  }

  protected headers(ctx: AttemptContext): Record<string, string> {
    return { ...this.auth(ctx), "content-type": "application/json" };
  }

  buildChat(ctx: AttemptContext, payload: ChatPayload, stream: boolean): UpstreamRequest {
    const override = paramsOverride(ctx);
    const body: Record<string, unknown> = {
      ...override,
      model: ctx.providerModel,
      messages: payload.messages,
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
      ...(payload.temperature !== null && payload.temperature !== undefined ? { temperature: payload.temperature } : {}),
      ...(payload.maxTokens !== null && payload.maxTokens !== undefined ? { max_tokens: payload.maxTokens } : {}),
      ...(payload.stop ? { stop: payload.stop } : {}),
      ...(payload.tools ? { tools: payload.tools } : {}),
      ...(payload.native ?? {}),
    };
    return {
      url: `${this.root(ctx)}/chat/completions`,
      method: "POST",
      headers: this.headers(ctx),
      body: JSON.stringify(body),
      contentType: "application/json",
    };
  }

  buildEmbedding(ctx: AttemptContext, payload: EmbeddingPayload): UpstreamRequest {
    return {
      url: `${this.root(ctx)}/embeddings`,
      method: "POST",
      headers: this.headers(ctx),
      body: JSON.stringify({
        ...paramsOverride(ctx),
        model: ctx.providerModel,
        input: payload.input,
        ...(payload.dimensions ? { dimensions: payload.dimensions } : {}),
      }),
      contentType: "application/json",
    };
  }

  buildImage(ctx: AttemptContext, payload: ImagePayload): UpstreamRequest {
    if (payload.multipart) {
      const fields: Record<string, string> = { model: ctx.providerModel, prompt: payload.prompt };
      for (const [key, value] of Object.entries(payload.params)) {
        if (key === "model" || key === "prompt" || value === undefined || value === null) continue;
        fields[key] = typeof value === "string" ? value : JSON.stringify(value);
      }
      const encoded = encodeMultipart(fields, payload.files);
      return {
        url: `${this.root(ctx)}/images/edits`,
        method: "POST",
        headers: { ...this.auth(ctx) },
        body: encoded.body,
        contentType: encoded.contentType,
      };
    }
    return {
      url: `${this.root(ctx)}/images/generations`,
      method: "POST",
      headers: this.headers(ctx),
      body: JSON.stringify({ ...paramsOverride(ctx), ...payload.params, model: ctx.providerModel, prompt: payload.prompt }),
      contentType: "application/json",
    };
  }

  buildAudio(ctx: AttemptContext, payload: AudioPayload): UpstreamRequest {
    return {
      url: `${this.root(ctx)}/audio/speech`,
      method: "POST",
      headers: this.headers(ctx),
      body: JSON.stringify({ ...paramsOverride(ctx), ...payload.params, model: ctx.providerModel, input: payload.input }),
      contentType: "application/json",
    };
  }

  buildVideoCreate(ctx: AttemptContext, params: Record<string, unknown>): UpstreamRequest {
    const headers = this.headers(ctx);
    // 只有声明支持幂等创建的渠道才带 Idempotency-Key：
    // 未声明时上游多半会忽略它，带上去只会让人误以为「重试是安全的」
    if (ctx.idempotencyKey && videoIdempotentCreate(ctx.channel)) {
      headers["idempotency-key"] = ctx.idempotencyKey;
    }
    // 内部统一命名 → 上游字段名。默认只把 duration 改成 seconds，
    // 其余改名必须由渠道 providerOptions.videoParamMap 显式声明（Phase 5 P0-2）。
    const mapped = mapVideoParamsForUpstream(params, ctx.channel.provider_options);
    return {
      url: `${this.root(ctx)}/videos`,
      method: "POST",
      headers,
      body: JSON.stringify({ ...paramsOverride(ctx), ...mapped.params, model: ctx.providerModel }),
      contentType: "application/json",
    };
  }

  buildVideoPoll(ctx: AttemptContext, providerTaskId: string): UpstreamRequest {
    return {
      url: `${this.root(ctx)}/videos/${encodeURIComponent(providerTaskId)}`,
      method: "GET",
      headers: { ...this.auth(ctx) },
    };
  }

  buildVideoContent(ctx: AttemptContext, providerTaskId: string): UpstreamRequest {
    return {
      url: `${this.root(ctx)}/videos/${encodeURIComponent(providerTaskId)}/content`,
      method: "GET",
      headers: { ...this.auth(ctx) },
    };
  }

  buildVideoCancel(ctx: AttemptContext, providerTaskId: string): UpstreamRequest {
    return {
      url: `${this.root(ctx)}/videos/${encodeURIComponent(providerTaskId)}`,
      method: "DELETE",
      headers: { ...this.auth(ctx) },
    };
  }

  buildHealthProbe(ctx: AttemptContext): UpstreamRequest {
    return {
      url: `${this.root(ctx)}/models`,
      method: "GET",
      headers: { ...this.auth(ctx) },
      timeoutMs: 8000,
      connectTimeoutMs: 4000,
    };
  }

  normalizeChat(res: UpstreamResponse): NormalizedResponse {
    return { ...res, usage: readOpenAiUsage(parseJson(res.body)) };
  }

  normalizeStream(res: UpstreamStream): Response {
    return passthroughStream(res);
  }

  classify(status: number, _body: Buffer): { kind: ErrorKind; retryable: boolean } {
    return classifyHttp(status);
  }
}

export function safeOptions(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function paramsOverride(ctx: AttemptContext): Record<string, unknown> {
  const parsed = safeOptions(ctx.binding.params_override);
  return parsed;
}

export function unsupported(provider: string, op: string): never {
  throw new ApiError(400, "provider_unsupported_operation", `Provider ${provider} 不支持 ${op} 操作`);
}

/**
 * 自定义兼容接口：协议仍是 OpenAI 形状，但鉴权头不一定是 Bearer。
 * providerOptions 支持：
 *   { "authHeader": "x-api-key", "authPrefix": "", "apiRoot": "https://host/openai/v1" }
 */
export class CustomAdapter extends OpenAiAdapter {
  constructor() {
    super("custom");
  }

  supports(op: Operation): boolean {
    // 自定义中转默认可做对话/向量/图片；音频与视频要显式确认，避免误路由
    return ["chat", "chat_stream", "embedding", "image", "health"].includes(op);
  }

  protected auth(ctx: AttemptContext): Record<string, string> {
    if (!ctx.apiKey) return {};
    const options = safeOptions(ctx.channel.provider_options);
    const header = typeof options.authHeader === "string" && options.authHeader ? options.authHeader : "authorization";
    const prefix = typeof options.authPrefix === "string" ? options.authPrefix : "Bearer ";
    return { [header.toLowerCase()]: `${prefix}${ctx.apiKey}` };
  }
}

export const openAiAdapter = new OpenAiAdapter("openai");
export const newApiAdapter = new OpenAiAdapter("newapi");
export const customAdapter = new CustomAdapter();
