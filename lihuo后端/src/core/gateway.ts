import { randomBytes } from "node:crypto";

import { env } from "../env.ts";
import { ApiError } from "../http/context.ts";

/**
 * 上游网关客户端。
 * 真实模式：Bearer 平台令牌 + 超时；响应原样带回（可能是 JSON，也可能是二进制）。
 * mock 模式：不访问任何上游，返回固定假数据，供本地与容器验收使用。
 */

export interface GatewayResult {
  status: number;
  body: Buffer;
  contentType: string;
  requestId: string | null;
}

/** 兼容 JSON 字符串与 FormData，避免依赖 DOM 的 BodyInit 类型 */
export type GatewayBody = string | FormData | Uint8Array | ArrayBuffer | Blob;

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const JSON_MODE = { mime: "application/json" };

function gatewayUrl(path: string): URL {
  const url = new URL(env.gateway.baseUrl + path);
  if (env.nodeEnv === "production" && url.protocol !== "https:") throw new ApiError(503, "gateway_tls_required", "生产网关必须使用 HTTPS");
  return url;
}

export async function gatewayRequest(
  path: string,
  init: { method?: string; body?: GatewayBody; contentType?: string; signal?: AbortSignal; maxBytes?: number } = {},
): Promise<GatewayResult> {
  if (env.gateway.mock) return mockGateway(path, init);
  if (!env.gateway.apiKey) throw new ApiError(503, "gateway_not_configured", "上游网关未配置");

  const headers: Record<string, string> = { Authorization: `Bearer ${env.gateway.apiKey}` };
  if (init.contentType) headers["Content-Type"] = init.contentType;

  const signal = init.signal ?? AbortSignal.timeout(env.gateway.timeoutMs);
  let res: Response;
  try {
    res = await fetch(gatewayUrl(path), {
      redirect: env.nodeEnv === "production" ? "error" : "follow",
      method: init.method ?? "GET",
      headers,
      body: init.body as GatewayBody | undefined,
      signal,
    });
  } catch (err) {
    const name = (err as Error).name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw new ApiError(504, "gateway_timeout", "上游响应超时");
    }
    // 不把底层错误（可能含内部地址）回给客户端，细节只留在服务端日志
    throw new ApiError(502, "gateway_unreachable", "上游网关暂时不可用，请稍后重试");
  }

  const maxBytes = init.maxBytes ?? env.limits.maxUpstreamBytes;
  const body = await readLimited(res, maxBytes);

  return {
    status: res.status,
    body,
    contentType: sanitizeContentType(res.headers.get("content-type")),
    requestId: res.headers.get("x-oneapi-request-id") ?? res.headers.get("x-request-id") ?? null,
  };
}

/** 只接受明确的媒体/文本类型，避免上游把 text/html 塞回来 */
function sanitizeContentType(raw: string | null): string {
  const value = (raw ?? "").split(";")[0].trim().toLowerCase();
  if (/^(application\/json|text\/plain|text\/event-stream|application\/octet-stream|image\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+)$/.test(value)) {
    return value;
  }
  return "application/octet-stream";
}

/** 流式读取并限制大小，超限立即断开，避免上游异常响应把内存吃满 */
async function readLimited(res: Response, maxBytes: number): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ApiError(502, "gateway_response_too_large", "上游响应体超过上限");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks);
}

/** 流式请求：返回原始 Response，由调用方按 SSE 解析并转发 */
export async function gatewayStreamRequest(
  path: string,
  init: { method?: string; body?: GatewayBody; contentType?: string; signal?: AbortSignal } = {},
): Promise<Response> {
  if (env.gateway.mock) return mockChatStream(init.body);
  if (!env.gateway.apiKey) throw new ApiError(503, "gateway_not_configured", "上游网关未配置");

  const headers: Record<string, string> = { Authorization: `Bearer ${env.gateway.apiKey}`, Accept: "text/event-stream" };
  if (init.contentType) headers["Content-Type"] = init.contentType;
  try {
    return await fetch(gatewayUrl(path), {
      redirect: env.nodeEnv === "production" ? "error" : "follow",
      method: init.method ?? "POST",
      headers,
      body: init.body as GatewayBody | undefined,
      signal: init.signal ?? AbortSignal.timeout(env.gateway.timeoutMs),
    });
  } catch (err) {
    const name = (err as Error).name;
    if (name === "TimeoutError" || name === "AbortError") throw new ApiError(504, "gateway_timeout", "上游响应超时");
    throw new ApiError(502, "gateway_unreachable", "上游网关暂时不可用，请稍后重试");
  }
}

/* ------------------------------ mock ------------------------------ */

/** mock 的流式对话：三段文本 + 结束帧，用来联调 SSE 链路 */
export function mockChatStream(body: unknown): Response {
  const encoder = new TextEncoder();
  const promptText = (() => {
    try {
      const parsed = JSON.parse(String(body || "{}")) as { messages?: Array<{ content?: string }> };
      return parsed.messages?.map((m) => m.content || "").join("\n") || "";
    } catch {
      return "";
    }
  })();
  const answer = `演示回答（mock）：我收到了 ${promptText.length} 个字符的输入。接入真实网关后这里会逐字返回。`;
  const chunks = [answer.slice(0, 12), answer.slice(12, 28), answer.slice(28)];
  const stream = new ReadableStream({
    async start(controller) {
      for (const delta of chunks) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`),
        );
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      controller.enqueue(
        encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: Math.ceil(promptText.length / 2), completion_tokens: Math.ceil(answer.length / 2) } })}\n\n`),
      );
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** 渠道 mock 适配器复用同一套假数据，保证 mock 模式行为与 P0 一致 */
export async function mockGateway(path: string, init: { method?: string }): Promise<GatewayResult> {
  const method = init.method ?? "GET";

  if (path.startsWith("/v1/images/")) {
    const payload = {
      created: Math.floor(Date.now() / 1000),
      data: [{ b64_json: TINY_PNG.toString("base64"), revised_prompt: "mock" }],
      mock: true,
    };
    return { status: 200, body: Buffer.from(JSON.stringify(payload)), contentType: JSON_MODE.mime, requestId: `mock_${randomBytes(6).toString("hex")}` };
  }

  if (path === "/v1/videos" && method === "POST") {
    const id = `vid_${Date.now().toString(36)}`;
    return {
      status: 200,
      body: Buffer.from(JSON.stringify({ id, object: "video", status: "queued", created_at: Math.floor(Date.now() / 1000) })),
      contentType: JSON_MODE.mime,
      requestId: `mock_${randomBytes(6).toString("hex")}`,
    };
  }

  if (path.startsWith("/v1/videos/") && path.endsWith("/content")) {
    // 带合法 ftyp box 的最小 MP4 头：产物侧会做真实类型识别，假字符串通不过
    const header = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
      0x00, 0x00, 0x00, 0x00, 0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d,
    ]);
    return { status: 200, body: header, contentType: "video/mp4", requestId: null };
  }

  if (path.startsWith("/v1/videos/")) {
    const id = path.split("/")[3] ?? "vid_mock";
    const created = Number.parseInt(id.replace("vid_", ""), 36) || Date.now() - 4000;
    const done = Date.now() - created > 1500;
    return {
      status: 200,
      body: Buffer.from(
        JSON.stringify(
          done
            ? { id, object: "video", status: "succeeded", completed_at: Math.floor(Date.now() / 1000), url: `${env.publicOrigin}/api/media/mock-video` }
            : { id, object: "video", status: "processing", progress: 60 },
        ),
      ),
      contentType: JSON_MODE.mime,
      requestId: null,
    };
  }

  if (path === "/v1/chat/completions") {
    const answer = "演示回答（mock）：这里会返回真实模型输出。";
    return {
      status: 200,
      body: Buffer.from(
        JSON.stringify({
          id: `chatcmpl_${randomBytes(6).toString("hex")}`,
          choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 10, total_tokens: 22 },
        }),
      ),
      contentType: JSON_MODE.mime,
      requestId: `mock_${randomBytes(6).toString("hex")}`,
    };
  }

  if (path === "/v1/audio/speech") {
    return { status: 200, body: Buffer.from("ID3mock-audio-bytes"), contentType: "audio/mpeg", requestId: `mock_${randomBytes(6).toString("hex")}` };
  }

  if (path === "/v1/embeddings") {
    return {
      status: 200,
      body: Buffer.from(JSON.stringify({ data: [{ embedding: Array.from({ length: 8 }, () => 0.1), index: 0 }], mock: true })),
      contentType: JSON_MODE.mime,
      requestId: null,
    };
  }

  return { status: 404, body: Buffer.from(JSON.stringify({ error: { message: `mock 未实现 ${path}` } })), contentType: JSON_MODE.mime, requestId: null };
}
