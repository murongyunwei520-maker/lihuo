import type {
  AttemptContext,
  ChatPayload,
  EmbeddingPayload,
  ErrorKind,
  ImagePayload,
  NormalizedResponse,
  Operation,
  ProviderAdapter,
  UpstreamRequest,
  UpstreamResponse,
  UpstreamStream,
} from "../types.ts";
import { classifyHttp, mapSse, parseJson, sseResponse } from "./base.ts";
import { safeOptions } from "./openai.ts";

/**
 * Google Gemini（Generative Language API）。
 * 差异点：模型名在 URL 里、内容用 parts、system 用 systemInstruction、鉴权用 x-goog-api-key。
 * 流式只支持 SSE（?alt=sse），这里统一映射成 OpenAI 帧。
 */

export class GeminiAdapter implements ProviderAdapter {
  type = "gemini" as const;

  supports(op: Operation): boolean {
    return ["chat", "chat_stream", "embedding", "image", "health"].includes(op);
  }

  private root(ctx: AttemptContext): string {
    return apiRootV1Beta(ctx.channel.base_url, safeOptions(ctx.channel.provider_options).apiRoot);
  }

  private headers(ctx: AttemptContext): Record<string, string> {
    return {
      ...(ctx.apiKey ? { "x-goog-api-key": ctx.apiKey } : {}),
      "content-type": "application/json",
    };
  }

  buildChat(ctx: AttemptContext, payload: ChatPayload, stream: boolean): UpstreamRequest {
    const system = payload.messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n\n");
    const contents = payload.messages
      .filter((message) => message.role !== "system")
      .map((message) => ({
        role: message.role === "assistant" ? "model" : "user",
        parts: [{ text: message.content }],
      }));
    if (contents.length === 0) contents.push({ role: "user", parts: [{ text: "(empty)" }] });

    const body: Record<string, unknown> = {
      contents,
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      generationConfig: {
        ...(payload.temperature !== null && payload.temperature !== undefined ? { temperature: payload.temperature } : {}),
        ...(payload.maxTokens ? { maxOutputTokens: payload.maxTokens } : {}),
        ...(payload.stop ? { stopSequences: payload.stop } : {}),
        ...(payload.native?.generationConfig && typeof payload.native.generationConfig === "object"
          ? (payload.native.generationConfig as Record<string, unknown>)
          : {}),
      },
    };

    const model = encodeURIComponent(ctx.providerModel);
    return {
      url: stream
        ? `${this.root(ctx)}/models/${model}:streamGenerateContent?alt=sse`
        : `${this.root(ctx)}/models/${model}:generateContent`,
      method: "POST",
      headers: this.headers(ctx),
      body: JSON.stringify(body),
      contentType: "application/json",
    };
  }

  buildEmbedding(ctx: AttemptContext, payload: EmbeddingPayload): UpstreamRequest {
    const text = Array.isArray(payload.input) ? payload.input.join("\n") : payload.input;
    return {
      url: `${this.root(ctx)}/models/${encodeURIComponent(ctx.providerModel)}:embedContent`,
      method: "POST",
      headers: this.headers(ctx),
      body: JSON.stringify({
        model: `models/${ctx.providerModel}`,
        content: { parts: [{ text }] },
        ...(payload.dimensions ? { outputDimensionality: payload.dimensions } : {}),
      }),
      contentType: "application/json",
    };
  }

  buildImage(ctx: AttemptContext, payload: ImagePayload): UpstreamRequest {
    if (payload.multipart) {
      // Gemini 的图生图同样走 generateContent，但需要 inlineData；这里只接受 JSON 调用
      throw new Error("Gemini 渠道暂不支持 multipart 图片编辑");
    }
    return {
      url: `${this.root(ctx)}/models/${encodeURIComponent(ctx.providerModel)}:generateContent`,
      method: "POST",
      headers: this.headers(ctx),
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: payload.prompt }] }],
        generationConfig: {
          responseModalities: ["TEXT", "IMAGE"],
          ...(payload.params.size ? { imageConfig: { aspectRatio: sizeToAspect(payload.params.size) } } : {}),
        },
      }),
      contentType: "application/json",
    };
  }

  buildAudio(): never {
    throw new Error("Gemini 渠道暂不支持语音合成");
  }

  buildVideoCreate(): never {
    throw new Error("Gemini 渠道暂不支持视频生成");
  }

  buildVideoPoll(): never {
    throw new Error("Gemini 渠道暂不支持视频生成");
  }

  buildVideoContent(): never {
    throw new Error("Gemini 渠道暂不支持视频生成");
  }

  buildVideoCancel(): never {
    throw new Error("Gemini 渠道暂不支持视频生成");
  }

  buildHealthProbe(ctx: AttemptContext): UpstreamRequest {
    return {
      url: `${this.root(ctx)}/models?pageSize=1`,
      method: "GET",
      headers: this.headers(ctx),
      timeoutMs: 8000,
      connectTimeoutMs: 4000,
    };
  }

  normalizeChat(res: UpstreamResponse): NormalizedResponse {
    const payload = parseJson(res.body) as GeminiResponse | null;
    if (!payload) return { ...res, usage: null };
    const content = extractText(payload);
    const usage = readUsage(payload);
    const normalized = {
      id: `gemini_${Date.now().toString(36)}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: mapFinish(payload.candidates?.[0]?.finishReason),
        },
      ],
      usage: { prompt_tokens: usage.promptTokens, completion_tokens: usage.completionTokens },
    };
    return {
      ...res,
      body: Buffer.from(JSON.stringify(normalized), "utf8"),
      contentType: "application/json",
      usage,
    };
  }

  normalizeEmbedding(res: UpstreamResponse): NormalizedResponse {
    const payload = parseJson(res.body) as { embedding?: { values?: number[] } } | null;
    const values = payload?.embedding?.values ?? [];
    const normalized = {
      object: "list",
      data: [{ object: "embedding", index: 0, embedding: values }],
      usage: { prompt_tokens: 0, total_tokens: 0 },
    };
    return {
      ...res,
      body: Buffer.from(JSON.stringify(normalized), "utf8"),
      contentType: "application/json",
      usage: null,
    };
  }

  normalizeImage(res: UpstreamResponse): NormalizedResponse {
    const payload = parseJson(res.body) as GeminiResponse | null;
    const images: Array<{ b64_json: string }> = [];
    for (const part of payload?.candidates?.[0]?.content?.parts ?? []) {
      if (part.inlineData?.data) images.push({ b64_json: part.inlineData.data });
    }
    const normalized = { created: Math.floor(Date.now() / 1000), data: images };
    return {
      ...res,
      body: Buffer.from(JSON.stringify(normalized), "utf8"),
      contentType: "application/json",
      usage: null,
    };
  }

  normalizeStream(res: UpstreamStream): Response {
    const stream = mapSse(res.stream, (event) => {
      const payload = event as GeminiResponse;
      const text = extractText(payload);
      const usage = readUsage(payload);
      const out: string[] = [];
      if (text) out.push(JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] }));
      const finish = payload.candidates?.[0]?.finishReason;
      if (finish) {
        out.push(
          JSON.stringify({
            choices: [{ index: 0, delta: {}, finish_reason: mapFinish(finish) }],
            ...(usage.promptTokens || usage.completionTokens
              ? { usage: { prompt_tokens: usage.promptTokens, completion_tokens: usage.completionTokens } }
              : {}),
          }),
        );
      }
      return out;
    });
    return sseResponse(stream, res.status);
  }

  classify(status: number, _body: Buffer): { kind: ErrorKind; retryable: boolean } {
    return classifyHttp(status);
  }
}

interface GeminiResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string; inlineData?: { mimeType?: string; data?: string } }> };
    finishReason?: string;
  }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
}

function apiRootV1Beta(baseUrl: string, override: unknown): string {
  if (typeof override === "string" && override.trim()) return override.trim().replace(/\/+$/, "");
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (!base) return "";
  if (/\/v1beta$/i.test(base)) return base;
  return `${base}/v1beta`;
}

function extractText(payload: GeminiResponse): string {
  return (payload.candidates?.[0]?.content?.parts ?? [])
    .map((part) => part.text ?? "")
    .join("");
}

function readUsage(payload: GeminiResponse): { promptTokens: number; completionTokens: number } {
  return {
    promptTokens: Number(payload.usageMetadata?.promptTokenCount ?? 0) || 0,
    completionTokens: Number(payload.usageMetadata?.candidatesTokenCount ?? 0) || 0,
  };
}

function mapFinish(reason: string | undefined): string {
  if (!reason) return "stop";
  if (reason === "MAX_TOKENS") return "length";
  return "stop";
}

function sizeToAspect(size: unknown): string {
  const raw = String(size ?? "");
  if (raw === "1792x1024" || raw === "1536x1024") return "16:9";
  if (raw === "1024x1792" || raw === "1024x1536") return "9:16";
  return "1:1";
}

export const geminiAdapter = new GeminiAdapter();
