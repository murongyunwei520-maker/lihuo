import { ApiError } from "../../../http/context.ts";
import type { ErrorKind, NormalizedResponse, UpstreamResponse, UpstreamStream } from "../types.ts";

/**
 * 适配器公共工具：只做协议层的小事，不掺业务判断。
 */

/** 拼出 API 根路径：已带版本号就不再重复；可用 providerOptions.apiRoot 覆盖 */
export function apiRoot(baseUrl: string, version: "v1" | "v1beta", override?: unknown): string {
  if (typeof override === "string" && override.trim()) return override.trim().replace(/\/+$/, "");
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (!base) return "";
  if (/\/(v1|v1beta)$/i.test(base)) return base;
  return `${base}/${version}`;
}

export function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
}

export interface OpenAiUsageShape {
  prompt_tokens?: number;
  completion_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
}

export function readOpenAiUsage(payload: unknown): { promptTokens: number; completionTokens: number } {
  const usage = (payload as { usage?: OpenAiUsageShape } | null)?.usage;
  if (!usage) return { promptTokens: 0, completionTokens: 0 };
  return {
    promptTokens: Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0,
    completionTokens: Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0,
  };
}

/** 统一成 OpenAI 形状的错误体；调用方只负责把它作为 4xx/5xx 透传 */
export function errorBody(message: string, type = "upstream_error"): Buffer {
  return Buffer.from(JSON.stringify({ error: { message: message.slice(0, 500), type } }), "utf8");
}

export function upstreamMessage(body: Buffer): string {
  const payload = parseJson(body);
  if (payload) {
    const record = payload as { error?: { message?: string } | string; message?: string };
    if (typeof record.error === "string") return record.error;
    if (record.error && typeof record.error === "object" && record.error.message) return String(record.error.message);
    if (typeof record.message === "string") return record.message;
  }
  return body.toString("utf8").slice(0, 300);
}

export function classifyHttp(status: number): { kind: ErrorKind; retryable: boolean } {
  if (status === 401 || status === 403) return { kind: "auth", retryable: true };
  if (status === 404) return { kind: "model_missing", retryable: true };
  if (status === 408) return { kind: "timeout", retryable: true };
  if (status === 429) return { kind: "rate_limit", retryable: true };
  if (status >= 500) return { kind: "server", retryable: true };
  if (status >= 400) return { kind: "client", retryable: false };
  return { kind: "unknown", retryable: false };
}

export function sseResponse(stream: ReadableStream<Uint8Array>, status = 200): Response {
  return new Response(stream, {
    status,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform" },
  });
}

/** 原样转发 OpenAI 形状的 SSE（New-API / OpenAI / 自建兼容层） */
export function passthroughStream(res: UpstreamStream): Response {
  return sseResponse(res.stream, res.status);
}

/**
 * 把任意 SSE 事件流映射成 OpenAI 帧。
 * map 返回若干条已经序列化好的 data 负载；返回空数组表示该事件不产出内容。
 */
export function mapSse(
  source: ReadableStream<Uint8Array>,
  map: (event: unknown) => string[],
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let canceled = false;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (canceled) break;
          buffer += decoder.decode(value, { stream: true });
          let index: number;
          while ((index = buffer.indexOf("\n\n")) >= 0) {
            const frame = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            for (const rawLine of frame.split(/\r?\n/)) {
              if (!rawLine.startsWith("data:")) continue;
              const data = rawLine.slice(5).trim();
              if (!data || data === "[DONE]") continue;
              let event: unknown;
              try {
                event = JSON.parse(data);
              } catch {
                continue;
              }
              for (const out of map(event)) controller.enqueue(encoder.encode(`data: ${out}\n\n`));
            }
          }
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel(reason) {
      canceled = true;
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

export function assertOperationSupported(provider: string, op: string): never {
  throw new ApiError(400, "provider_unsupported_operation", `Provider ${provider} 不支持 ${op} 操作`);
}

export function emptyResponse(res: UpstreamResponse, payload: unknown): NormalizedResponse {
  return { ...res, body: Buffer.from(JSON.stringify(payload), "utf8"), usage: null };
}
