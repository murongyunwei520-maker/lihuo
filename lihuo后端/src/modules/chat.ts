import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { env } from "../env.ts";
import { gatewayRequest, gatewayStreamRequest } from "../core/gateway.ts";
import { getTokenPrice, requireUsableModel } from "../core/registry.ts";
import { chatCompletion, chatCompletionStream } from "../core/channel/executor.ts";
import { computeUpstreamCostMicros, recordChannelAttempt } from "../core/channel/usage.ts";
import { sanitizeUpstreamMessage } from "../core/upstream.ts";
import { byokBuffered, byokStream } from "../core/byok/executor.ts";
import { admitByok } from "../core/byok/quota/service.ts";
import { decryptUserKey, recordKeyCall, resolveUserKey } from "../core/byok/keys.ts";
import { refund, reserve, settle } from "./billing.ts";
import { queryOne } from "../dal/index.ts";
import { ApiError, asObject, asString, ok, requireUser } from "../http/context.ts";

/**
 * 对话（文本）
 * ------------------------------------------------------------
 * 计费按 token：预扣用「估算值」，结算用上游返回的真实 usage，
 * 预扣多了退回、少了补扣（不让余额为负）。
 *
 * 两个端点：/api/chat 一次性返回，/api/chat/stream 走 SSE。
 * 流式帧格式与前端 chatStream() 约定一致：
 *   data: {"delta":"..."} / data: {"done":true,...} / data: [DONE]
 *
 * P1：请求交给渠道执行器，按渠道绑定选路上游；模型没有绑定时自动回退到 legacy 单网关。
 * P1-2：keySource="byok" 时改用用户自己的密钥，不扣平台额度、不计入渠道成本。
 */

type ChatMessage = { role: "system" | "user" | "assistant"; content: string };
type KeySource = "platform" | "byok";

interface ParsedChat {
  model: string;
  messages: ChatMessage[];
  temperature: number | null;
  maxTokens: number | null;
  keySource: KeySource;
  apiKeyId: string | null;
}

/** 客户端不得在模型请求里携带真实密钥 */
const FORBIDDEN_KEY_FIELDS = ["apiKey", "api_key", "apikey", "authorization", "Authorization", "token", "accessToken"];

function parseChat(body: unknown): ParsedChat {
  const input = asObject(body);
  for (const field of FORBIDDEN_KEY_FIELDS) {
    if (input[field] !== undefined) {
      throw new ApiError(400, "api_key_in_request", "模型请求里不能携带密钥，请改用 keySource + apiKeyId");
    }
  }
  const model = asString(input.model, "model", { max: 120 });
  const raw = input.messages;
  if (!Array.isArray(raw) || raw.length === 0) throw new ApiError(400, "invalid_messages", "messages 不能为空");
  if (raw.length > 100) throw new ApiError(400, "invalid_messages", "单次对话最多 100 条消息");

  const messages: ChatMessage[] = raw.map((item) => {
    const message = asObject(item);
    const role = String(message.role || "");
    if (!["system", "user", "assistant"].includes(role)) throw new ApiError(400, "invalid_messages", "role 只能是 system / user / assistant");
    if (typeof message.content !== "string") throw new ApiError(400, "invalid_messages", "content 必须是字符串");
    return { role: role as ChatMessage["role"], content: message.content };
  });

  const totalChars = messages.reduce((sum, message) => sum + message.content.length, 0);
  if (totalChars > 60_000) throw new ApiError(400, "invalid_messages", "单次对话内容过长");

  const keySource: KeySource = input.keySource === "byok" ? "byok" : "platform";
  // byokChannelId 是渠道化后的正式字段；apiKeyId 保留为 P1-2 兼容别名
  const rawChannelId = input.byokChannelId ?? input.apiKeyId;
  const apiKeyId = typeof rawChannelId === "string" && rawChannelId.trim() ? rawChannelId.trim().slice(0, 64) : null;
  if (keySource === "platform" && apiKeyId) {
    throw new ApiError(400, "key_source_mismatch", "byokChannelId 只能与 keySource=byok 一起使用");
  }

  return {
    model,
    messages,
    temperature: typeof input.temperature === "number" ? input.temperature : null,
    maxTokens: typeof input.maxTokens === "number" ? Math.min(8000, Math.max(1, Math.floor(input.maxTokens))) : null,
    keySource,
    apiKeyId,
  };
}

function estimateCents(price: { inCentsPer1k: number; outCentsPer1k: number }, messages: ChatMessage[], maxTokens: number | null): number {
  const chars = messages.reduce((sum, message) => sum + message.content.length, 0);
  const promptTokens = Math.ceil(chars / 2); // 中英混排大致 2 字符/token，偏保守
  const outTokens = maxTokens ?? 1024;
  return Math.ceil((promptTokens / 1000) * price.inCentsPer1k) + Math.ceil((outTokens / 1000) * price.outCentsPer1k);
}

function costOf(price: { inCentsPer1k: number; outCentsPer1k: number }, promptTokens: number, completionTokens: number): number {
  return Math.ceil((promptTokens / 1000) * price.inCentsPer1k) + Math.ceil((completionTokens / 1000) * price.outCentsPer1k);
}

function readUsage(payload: unknown): { promptTokens: number; completionTokens: number } {
  const usage = (payload as { usage?: { prompt_tokens?: number; completion_tokens?: number } } | null)?.usage;
  return { promptTokens: Number(usage?.prompt_tokens ?? 0), completionTokens: Number(usage?.completion_tokens ?? 0) };
}

function upstreamText(payload: unknown): string {
  const choices = (payload as { choices?: Array<{ message?: { content?: string } }> } | null)?.choices;
  return choices?.[0]?.message?.content ?? "";
}

function legacyRequestBody(parsed: ParsedChat, stream: boolean): string {
  return JSON.stringify({
    model: parsed.model,
    messages: parsed.messages,
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
    ...(parsed.temperature !== null ? { temperature: parsed.temperature } : {}),
    ...(parsed.maxTokens !== null ? { max_tokens: parsed.maxTokens } : {}),
  });
}

async function balanceOf(userId: number): Promise<number> {
  const row = await queryOne<{ quota_cents: number }>(`SELECT quota_cents FROM users WHERE id = ?`, [userId]);
  return Number(row?.quota_cents ?? 0);
}

/* ------------------------------ BYOK 分支 ------------------------------ */

function contentLengthOf(req: FastifyRequest): number | null {
  const raw = req.headers["content-length"];
  if (typeof raw !== "string" || !raw.trim()) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function idempotencyKeyOf(req: FastifyRequest): string | null {
  const raw = req.headers["idempotency-key"];
  return typeof raw === "string" && raw.trim() ? raw.trim().slice(0, 200) : null;
}

async function byokChat(req: FastifyRequest, reply: FastifyReply, parsed: ParsedChat) {
  const userId = req.user!.id;
  const key = await resolveUserKey(userId, parsed.apiKeyId);
  const plain = decryptUserKey(key);
  const started = Date.now();
  const admission = await admitByok({
    userId,
    category: "chat",
    endpoint: "chat",
    modelId: parsed.model,
    modelSource: parsed.model.startsWith("um_") ? "user" : "platform",
    requestId: req.id,
    idempotencyKey: idempotencyKeyOf(req),
    contentLength: contentLengthOf(req),
  });

  try {
    const result = await byokBuffered({
      userId,
      key,
      apiKey: plain,
      modelId: parsed.model,
      capability: "text",
      op: "chat",
      endpoint: "chat",
      timeoutMs: admission.limits.requestTimeoutMs,
      maxResponseBytes: admission.limits.maxResponseBytes,
      payload: {
        kind: "chat",
        chat: { messages: parsed.messages, temperature: parsed.temperature, maxTokens: parsed.maxTokens },
      },
    });
    await recordKeyCall(userId, key.id, true);
    const payload = JSON.parse(result.body.toString("utf8")) as unknown;
    const usage = result.usage ?? readUsage(payload);
    return ok(reply, {
      content: upstreamText(payload),
      model: parsed.model,
      requestId: result.requestId,
      usage: {
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.promptTokens + usage.completionTokens,
      },
      costCents: 0,
      balanceCents: await balanceOf(userId),
      keySource: "byok" as const,
      keyId: key.id,
      latencyMs: Date.now() - started,
    });
  } catch (err) {
    await recordKeyCall(userId, key.id, false);
    throw err;
  } finally {
    await admission.release();
  }
}

async function byokChatStream(req: FastifyRequest, reply: FastifyReply, parsed: ParsedChat) {
  const userId = req.user!.id;
  const key = await resolveUserKey(userId, parsed.apiKeyId);
  const plain = decryptUserKey(key);
  const admission = await admitByok({
    userId,
    category: "stream",
    endpoint: "chat/stream",
    modelId: parsed.model,
    modelSource: parsed.model.startsWith("um_") ? "user" : "platform",
    requestId: req.id,
    idempotencyKey: idempotencyKeyOf(req),
    contentLength: contentLengthOf(req),
  });
  let heartbeat: NodeJS.Timeout | null = null;

  let streamed;
  try {
    heartbeat = setInterval(() => void admission.heartbeat().catch(() => undefined), 60_000);
    heartbeat.unref?.();
    streamed = await byokStream({
      userId,
      key,
      apiKey: plain,
      modelId: parsed.model,
      capability: "text",
      op: "chat_stream",
      endpoint: "chat/stream",
      required: { streaming: true },
      timeoutMs: admission.limits.requestTimeoutMs,
      maxResponseBytes: admission.limits.maxResponseBytes,
      idleTimeoutMs: admission.limits.streamIdleTimeoutMs,
      maxDurationMs: admission.limits.streamMaxDurationMs,
      payload: {
        kind: "chat",
        chat: { messages: parsed.messages, temperature: parsed.temperature, maxTokens: parsed.maxTokens },
      },
    });
  } catch (err) {
    if (heartbeat) clearInterval(heartbeat);
    await admission.release();
    await recordKeyCall(userId, key.id, false);
    throw err;
  }

  const upstream = streamed.response;
  if (!upstream.ok || !upstream.body) {
    await recordKeyCall(userId, key.id, false);
    streamed.release();
    throw new ApiError(502, "upstream_error", "上游返回异常");
  }

  reply.hijack();
  const raw = reply.raw;
  const corsHeaders: Record<string, string> = {};
  for (const [key2, value] of Object.entries(reply.getHeaders())) {
    if (!key2.startsWith("access-control-") && key2 !== "vary") continue;
    if (typeof value === "string") corsHeaders[key2] = value;
    else if (Array.isArray(value)) corsHeaders[key2] = value.join(", ");
  }
  raw.writeHead(200, {
    ...corsHeaders,
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });

  const send = (data: unknown) => raw.write(`data: ${JSON.stringify(data)}\n\n`);
  let closed = false;
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let usage = { promptTokens: 0, completionTokens: 0 };

  req.raw.on("close", () => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    void admission.release().catch(() => undefined);
    streamed.release();
    try {
      raw.end();
    } catch {
      /* 已关闭 */
    }
  });

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index: number;
      while ((index = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          let chunk: { choices?: Array<{ delta?: { content?: string } }> };
          try {
            chunk = JSON.parse(data) as typeof chunk;
          } catch {
            continue;
          }
          const delta = chunk.choices?.[0]?.delta?.content;
          if (delta) send({ delta });
          const read = readUsage(chunk);
          if (read.promptTokens || read.completionTokens) usage = read;
        }
      }
    }
    await recordKeyCall(userId, key.id, true);
    send({
      done: true,
      requestId: streamed.requestId,
      usage: {
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.promptTokens + usage.completionTokens,
      },
      costCents: 0,
      balanceCents: balanceOf(userId),
      keySource: "byok",
    });
    raw.write("data: [DONE]\n\n");
    raw.end();
  } catch (err) {
    await recordKeyCall(userId, key.id, false);
    if (!closed) {
      send({ error: { code: "stream_failed", message: (err as Error).message } });
      raw.end();
    }
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    await admission.release();
    streamed.release();
    try {
      await reader.cancel();
    } catch {
      /* 已关闭 */
    }
  }
}

export default async function chatRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/chat", { preHandler: requireUser }, async (req, reply) => {
    const parsed = parseChat(req.body);
    if (parsed.keySource === "byok") return byokChat(req, reply, parsed);
    await requireUsableModel(parsed.model, "text");

    const price = await getTokenPrice(parsed.model);
    if (!price) throw new ApiError(400, "model_not_priced", `模型 ${parsed.model} 未设置 token 价格`);

    const idemKey = (req.headers["idempotency-key"] as string | undefined)?.slice(0, 100) || null;
    const { recordId } = await reserve({
      userId: req.user!.id,
      cents: estimateCents(price, parsed.messages, parsed.maxTokens),
      model: parsed.model,
      endpoint: "chat",
      idempotencyKey: idemKey,
    });

    const started = Date.now();
    try {
      const result = await chatCompletion({
        modelId: parsed.model,
        payload: { messages: parsed.messages, temperature: parsed.temperature, maxTokens: parsed.maxTokens },
        call: { userId: req.user!.id, requestId: req.id },
        legacy: () =>
          gatewayRequest("/v1/chat/completions", {
            method: "POST",
            body: legacyRequestBody(parsed, false),
            contentType: "application/json",
          }),
      });

      if (result.status < 200 || result.status >= 300) {
        await refund(recordId, "upstream_error");
        throw new ApiError(
          result.status >= 500 ? 502 : result.status,
          "upstream_error",
          sanitizeUpstreamMessage(result.body).slice(0, 300),
        );
      }

      const payload = JSON.parse(result.body.toString("utf8")) as unknown;
      const usage = result.usage ?? readUsage(payload);
      const cost = costOf(price, usage.promptTokens, usage.completionTokens);
      const upstreamCostMicros = result.legacy
        ? 0
        : computeUpstreamCostMicros({
            inMicrosPer1k: result.rates.inMicrosPer1k,
            outMicrosPer1k: result.rates.outMicrosPer1k,
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
          });
      const settled = await settle(recordId, {
        costCents: cost,
        gatewayRequestId: result.requestId,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        channelId: result.channelId,
        providerModel: result.providerModel,
        upstreamCostMicros,
        routeReason: result.routeReason,
      });
      if (result.channelId) {
        await recordChannelAttempt({
          channelId: result.channelId,
          modelId: parsed.model,
          ok: true,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          upstreamCostMicros,
          salesCents: cost,
          latencyMs: Date.now() - started,
        });
      }

      return ok(reply, {
        content: upstreamText(payload),
        model: parsed.model,
        requestId: result.requestId,
        usage: { promptTokens: usage.promptTokens, completionTokens: usage.completionTokens, totalTokens: usage.promptTokens + usage.completionTokens },
        costCents: cost,
        balanceCents: settled.balanceCents,
        keySource: "platform" as const,
        latencyMs: Date.now() - started,
      });
    } catch (error) {
      // 预扣只要没有结算就必须退回（网关超时、无可用渠道等 ApiError 也要退）
      await refund(recordId, (error as Error).message);
      if (!(error instanceof ApiError)) {
        throw new ApiError(502, "upstream_error", (error as Error).message);
      }
      throw error;
    }
  });

  app.post("/api/chat/stream", { preHandler: requireUser }, async (req, reply) => {
    const parsed = parseChat(req.body);
    if (parsed.keySource === "byok") return byokChatStream(req, reply, parsed);
    await requireUsableModel(parsed.model, "text");

    const price = await getTokenPrice(parsed.model);
    if (!price) throw new ApiError(400, "model_not_priced", `模型 ${parsed.model} 未设置 token 价格`);

    const { recordId } = await reserve({
      userId: req.user!.id,
      cents: estimateCents(price, parsed.messages, parsed.maxTokens),
      model: parsed.model,
      endpoint: "chat/stream",
      idempotencyKey: null,
    });

    let streamed;
    try {
      streamed = await chatCompletionStream({
        modelId: parsed.model,
        payload: { messages: parsed.messages, temperature: parsed.temperature, maxTokens: parsed.maxTokens },
        call: { userId: req.user!.id, requestId: req.id },
        legacy: async () => {
          const response = await gatewayStreamRequest("/v1/chat/completions", {
            method: "POST",
            body: legacyRequestBody(parsed, true),
            contentType: "application/json",
            signal: AbortSignal.timeout(env.gateway.timeoutMs),
          });
          return {
            response,
            requestId: response.headers.get("x-oneapi-request-id") ?? response.headers.get("x-request-id") ?? null,
          };
        },
      });
    } catch (error) {
      await refund(recordId, (error as Error).message);
      throw error;
    }

    const upstream = streamed.response;
    if (!upstream.ok || !upstream.body) {
      await refund(recordId, "upstream_error");
      streamed.release();
      const text = await upstream.text().catch(() => "");
      throw new ApiError(upstream.status >= 500 ? 502 : upstream.status, "upstream_error", sanitizeUpstreamMessage(Buffer.from(text)).slice(0, 300));
    }

    reply.hijack();
    const raw = reply.raw;
    // hijack 之后 reply.header() 设的响应头不会自动带过来，CORS 必须手动补，否则浏览器丢弃整个流
    const corsHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(reply.getHeaders())) {
      if (!key.startsWith("access-control-") && key !== "vary") continue;
      if (typeof value === "string") corsHeaders[key] = value;
      else if (Array.isArray(value)) corsHeaders[key] = value.join(", ");
    }
    raw.writeHead(200, {
      ...corsHeaders,
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });

    const send = (data: unknown) => raw.write(`data: ${JSON.stringify(data)}\n\n`);
    let settled = false;
    let closed = false;
    // 断开/异常时触发的退款：由 finally 统一 await，避免 fire-and-forget 丢错误
    let refundTask: Promise<number> | null = null;
    const started = Date.now();

    // 客户端断开：上游也要停，未结算的直接退款
    req.raw.on("close", () => {
      if (closed) return;
      closed = true;
      if (!settled) refundTask = refund(recordId, "client_aborted");
      streamed.release();
      try {
        raw.end();
      } catch {
        /* 已关闭 */
      }
    });

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let usage = { promptTokens: 0, completionTokens: 0 };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let index: number;
        while ((index = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (!data || data === "[DONE]") continue;

            let chunk: { choices?: Array<{ delta?: { content?: string } }> };
            try {
              chunk = JSON.parse(data) as typeof chunk;
            } catch {
              continue;
            }
            const delta = chunk.choices?.[0]?.delta?.content;
            if (delta) send({ delta });
            const read = readUsage(chunk);
            if (read.promptTokens || read.completionTokens) usage = read;
          }
        }
      }

      const cost = costOf(price, usage.promptTokens, usage.completionTokens);
      const upstreamCostMicros = streamed.legacy
        ? 0
        : computeUpstreamCostMicros({
            inMicrosPer1k: streamed.rates.inMicrosPer1k,
            outMicrosPer1k: streamed.rates.outMicrosPer1k,
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
          });
      const result = await settle(recordId, {
        costCents: cost,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        channelId: streamed.channelId,
        providerModel: streamed.providerModel,
        upstreamCostMicros,
        routeReason: streamed.routeReason,
      });
      if (streamed.channelId) {
        await recordChannelAttempt({
          channelId: streamed.channelId,
          modelId: parsed.model,
          ok: true,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          upstreamCostMicros,
          salesCents: cost,
          latencyMs: Date.now() - started,
        });
      }
      settled = true;
      send({
        done: true,
        requestId: streamed.requestId,
        usage: { promptTokens: usage.promptTokens, completionTokens: usage.completionTokens, totalTokens: usage.promptTokens + usage.completionTokens },
        costCents: cost,
        balanceCents: result.balanceCents,
        keySource: "platform",
      });
      raw.write("data: [DONE]\n\n");
      raw.end();
    } catch (error) {
      if (!settled) refundTask = refund(recordId, (error as Error).message);
      settled = true;
      if (!closed) {
        send({ error: { code: "stream_failed", message: (error as Error).message } });
        raw.end();
      }
    } finally {
      streamed.release();
      try {
        await reader.cancel();
      } catch {
        /* 已关闭 */
      }
      if (refundTask) await refundTask;
    }
  });
}
