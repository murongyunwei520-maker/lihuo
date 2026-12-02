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
import { apiRoot, classifyHttp, mapSse, parseJson, sseResponse, upstreamMessage } from "./base.ts";
import { safeOptions } from "./openai.ts";

/**
 * Anthropic Messages API。
 * 差异点：system 是顶层字段、max_tokens 必填、content 是 block 数组、SSE 事件名不同。
 * 归一化后仍是 OpenAI 的 choices[].message.content / delta.content，业务层无感知。
 */

const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 1024;

export class AnthropicAdapter implements ProviderAdapter {
  type = "anthropic" as const;

  supports(op: Operation): boolean {
    return ["chat", "chat_stream", "health"].includes(op);
  }

  private root(ctx: AttemptContext): string {
    return apiRoot(ctx.channel.base_url, "v1", safeOptions(ctx.channel.provider_options).apiRoot);
  }

  private headers(ctx: AttemptContext): Record<string, string> {
    return {
      ...(ctx.apiKey ? { "x-api-key": ctx.apiKey } : {}),
      "anthropic-version": String(safeOptions(ctx.channel.provider_options).anthropicVersion ?? ANTHROPIC_VERSION),
      "content-type": "application/json",
    };
  }

  buildChat(ctx: AttemptContext, payload: ChatPayload, stream: boolean): UpstreamRequest {
    const system = payload.messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n\n");
    const messages = payload.messages
      .filter((message) => message.role !== "system")
      .map((message) => ({ role: message.role === "assistant" ? "assistant" : "user", content: message.content }));
    if (messages.length === 0) messages.push({ role: "user", content: "(empty)" });

    const body: Record<string, unknown> = {
      model: ctx.providerModel,
      max_tokens: payload.maxTokens ?? DEFAULT_MAX_TOKENS,
      messages,
      stream,
      ...(system ? { system } : {}),
      ...(payload.temperature !== null && payload.temperature !== undefined ? { temperature: payload.temperature } : {}),
      ...(payload.stop ? { stop_sequences: payload.stop } : {}),
      ...(payload.tools ? { tools: payload.tools } : {}),
      ...(payload.native ?? {}),
    };

    return {
      url: `${this.root(ctx)}/messages`,
      method: "POST",
      headers: this.headers(ctx),
      body: JSON.stringify(body),
      contentType: "application/json",
    };
  }

  buildEmbedding(): never {
    throw new Error("Anthropic 不支持 embeddings");
  }

  buildImage(): never {
    throw new Error("Anthropic 不支持图片生成");
  }

  buildAudio(): never {
    throw new Error("Anthropic 不支持语音合成");
  }

  buildVideoCreate(): never {
    throw new Error("Anthropic 不支持视频生成");
  }

  buildVideoPoll(): never {
    throw new Error("Anthropic 不支持视频生成");
  }

  buildVideoContent(): never {
    throw new Error("Anthropic 不支持视频生成");
  }

  buildVideoCancel(): never {
    throw new Error("Anthropic 不支持视频生成");
  }

  buildHealthProbe(ctx: AttemptContext): UpstreamRequest {
    const headers = this.headers(ctx);
    delete headers["content-type"];
    return {
      url: `${this.root(ctx)}/models`,
      method: "GET",
      headers,
      timeoutMs: 8000,
      connectTimeoutMs: 4000,
    };
  }

  normalizeChat(res: UpstreamResponse): NormalizedResponse {
    const payload = parseJson(res.body) as
      | { content?: Array<{ type?: string; text?: string }>; usage?: { input_tokens?: number; output_tokens?: number }; stop_reason?: string }
      | null;
    if (!payload) {
      return { ...res, usage: null };
    }
    const content = (payload.content ?? [])
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("");
    const normalized = {
      id: `msg_${Date.now().toString(36)}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: "",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: mapStopReason(payload.stop_reason),
        },
      ],
      usage: {
        prompt_tokens: Number(payload.usage?.input_tokens ?? 0),
        completion_tokens: Number(payload.usage?.output_tokens ?? 0),
      },
    };
    return {
      ...res,
      body: Buffer.from(JSON.stringify(normalized), "utf8"),
      contentType: "application/json",
      usage: { promptTokens: normalized.usage.prompt_tokens, completionTokens: normalized.usage.completion_tokens },
    };
  }

  normalizeStream(res: UpstreamStream): Response {
    let promptTokens = 0;
    let completionTokens = 0;
    const stream = mapSse(res.stream, (event) => {
      const evt = event as {
        type?: string;
        message?: { usage?: { input_tokens?: number } };
        delta?: { type?: string; text?: string; stop_reason?: string };
        usage?: { output_tokens?: number };
      };
      if (evt.type === "message_start") {
        promptTokens = Number(evt.message?.usage?.input_tokens ?? 0);
        return [];
      }
      if (evt.type === "content_block_delta" && evt.delta?.type === "text_delta" && evt.delta.text) {
        return [JSON.stringify({ choices: [{ index: 0, delta: { content: evt.delta.text } }] })];
      }
      if (evt.type === "message_delta") {
        completionTokens = Number(evt.usage?.output_tokens ?? completionTokens);
        return [
          JSON.stringify({
            choices: [{ index: 0, delta: {}, finish_reason: mapStopReason(evt.delta?.stop_reason) }],
            usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
          }),
        ];
      }
      if (evt.type === "error") {
        return [JSON.stringify({ error: { message: upstreamMessage(Buffer.from(JSON.stringify(evt))), type: "upstream_error" } })];
      }
      return [];
    });
    return sseResponse(stream, res.status);
  }

  classify(status: number, body: Buffer): { kind: ErrorKind; retryable: boolean } {
    const base = classifyHttp(status);
    if (status === 400) {
      // Anthropic 用 400 + invalid_request_error 表达参数问题；只有鉴权相关才值得换渠道
      const message = upstreamMessage(body).toLowerCase();
      if (message.includes("credit") || message.includes("billing") || message.includes("quota")) {
        return { kind: "rate_limit", retryable: true };
      }
    }
    return base;
  }
}

function mapStopReason(reason: string | undefined): string {
  if (reason === "max_tokens") return "length";
  if (reason === "tool_use") return "tool_calls";
  if (reason === "end_turn" || reason === "stop_sequence" || !reason) return "stop";
  return "stop";
}

export const anthropicAdapter = new AnthropicAdapter();
