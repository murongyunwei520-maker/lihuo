import { Readable } from "node:stream";
import { createInterface } from "node:readline";
import { env } from "../env.ts";
import { ApiError } from "../http/context.ts";
import { getTokenPrice } from "./registry.ts";
import { executeStream } from "./channel/executor.ts";
import { adapterFor } from "./channel/providers/index.ts";
import { computeUpstreamCostMicros, recordChannelAttempt } from "./channel/usage.ts";
import { gatewayStreamRequest } from "./gateway.ts";
import { refund, reserve, settle } from "../modules/billing.ts";

const structuredProviders = ["openai", "newapi", "custom"] as const;
const textProviders = [...structuredProviders, "anthropic", "gemini"] as const;
export const agentProviders = (tools: boolean, vision: boolean) => tools || vision ? structuredProviders : textProviders;
export const agentUsageEndpoint = "agent/model";
export const agentTools = [
  {
    type: "function",
    function: {
      name: "canvas_add_node",
      description: "在当前画布添加文本节点，返回可引用的节点 ID。",
      parameters: {
        type: "object", additionalProperties: false, required: ["title", "text"],
        properties: { title: { type: "string" }, text: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "canvas_connect_nodes",
      description: "连接当前画布中两个已存在的节点。",
      parameters: {
        type: "object", additionalProperties: false, required: ["fromNodeId", "toNodeId"],
        properties: { fromNodeId: { type: "string" }, toNodeId: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "canvas_merge_video",
      description: "按指定顺序合并当前画布中的视频节点，生成一个新视频节点。",
      parameters: {
        type: "object", additionalProperties: false, required: ["nodeIds"],
        properties: { nodeIds: { type: "array", minItems: 2, items: { type: "string" } } },
      },
    },
  },
];

type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type AgentModelMessage =
  | { role: "user" | "system"; content: string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> }
  | { role: "assistant"; content: string; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

type Chunk = {
  error?: unknown;
  choices?: Array<{ delta?: { content?: string; tool_calls?: Array<{
    index: number; id?: string; function?: { name?: string; arguments?: string };
  }> }; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

export async function runAgentModel(input: {
  model: string; messages: AgentModelMessage[]; tools: boolean; vision: boolean;
  maxOutputTokens: number; contextLength: number; budget: number;
  userId: number; key: string; signal: AbortSignal;
  onDelta: (text: string) => void;
}) {
  const { model, messages, maxOutputTokens, userId, key, signal } = input;
  const price = await getTokenPrice(model);
  if (!price) throw new ApiError(400, "model_not_priced", "模型未设置价格");
  const costOf = (prompt: number, completion: number) =>
    Math.ceil(prompt * price.inCentsPer1k / 1000) + Math.ceil(completion * price.outCentsPer1k / 1000);
  const hold = costOf(input.contextLength, maxOutputTokens);
  if (hold > input.budget) throw new ApiError(402, "agent_budget", `模型调用最多预留 ${hold} 分，超过当前剩余审批预算`);
  signal.throwIfAborted();
  const { recordId } = await reserve({ userId, cents: hold, model, endpoint: agentUsageEndpoint, idempotencyKey: key });
  const started = Date.now();

  try {
    signal.throwIfAborted();
    const native = { messages, ...(input.tools ? { parallel_tool_calls: false } : {}) };
    const tools = input.tools ? agentTools : undefined;
    const routed = await executeStream({
      op: "chat_stream", endpoint: agentUsageEndpoint, capability: "text", modelId: model, userId, requestId: key, signal,
      required: { streaming: true, tools: input.tools, vision: input.vision, providers: agentProviders(input.tools, input.vision) },
      build: (ctx) => {
        const adapter = adapterFor(ctx.channel.provider_type);
        const payload = ctx.channel.provider_type === "anthropic" || ctx.channel.provider_type === "gemini"
          ? { messages: messages.flatMap((message) => message.role !== "tool" && typeof message.content === "string"
            ? [{ role: message.role, content: message.content }] : []) }
          : { messages: [], native, tools };
        return adapter.buildChat(ctx, { ...payload, maxTokens: maxOutputTokens }, true);
      },
      legacy: async () => {
        if (!env.gateway.apiKey || env.gateway.mock) throw new ApiError(503, "agent_channel", "请在管理后台配置真实模型渠道");
        const response = await gatewayStreamRequest("/v1/chat/completions", {
          method: "POST", contentType: "application/json",
          body: JSON.stringify({ model, ...native, tools, stream: true, stream_options: { include_usage: true }, max_tokens: maxOutputTokens }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(env.gateway.timeoutMs)]),
        });
        return { response, requestId: response.headers.get("x-oneapi-request-id") ?? response.headers.get("x-request-id") };
      },
    });

    let text = "";
    let finish: string | null = null;
    let usage: Chunk["usage"];
    const calls = new Map<number, ToolCall>();
    try {
      if (!routed.response.ok || !routed.response.body) {
        await routed.response.body?.cancel();
        throw new ApiError(502, "agent_upstream", "模型渠道拒绝了请求");
      }
      const source = Readable.fromWeb(routed.response.body, { encoding: "utf8", signal });
      const lines = createInterface({ input: source, crlfDelay: Infinity });
      let bytes = 0;
      try {
        for await (const line of lines) {
          signal.throwIfAborted();
          bytes += Buffer.byteLength(line) + 1;
          if (bytes > env.limits.maxUpstreamBytes) throw new ApiError(502, "agent_upstream_size", "模型响应超出服务端限制");
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          const chunk = JSON.parse(data) as Chunk;
          if (chunk.error) throw new ApiError(502, "agent_upstream", "模型输出中断");
          usage = chunk.usage ?? usage;
          const choice = chunk.choices?.[0];
          const delta = choice?.delta;
          if (choice?.finish_reason) finish = choice.finish_reason;
          if (typeof delta?.content === "string" && delta.content) {
            text += delta.content;
            input.onDelta(delta.content);
          }
          for (const part of delta?.tool_calls ?? []) {
            const tool = calls.get(part.index) ?? { id: "", type: "function", function: { name: "", arguments: "" } };
            tool.id += part.id ?? "";
            tool.function.name += part.function?.name ?? "";
            tool.function.arguments += part.function?.arguments ?? "";
            calls.set(part.index, tool);
          }
        }
      } finally {
        lines.close();
        source.destroy();
      }
    } finally {
      routed.release();
    }
    signal.throwIfAborted();
    if (!finish) throw new ApiError(502, "agent_incomplete", "模型输出提前结束");
    if (hold > 0 && (!Number.isSafeInteger(usage?.prompt_tokens) || !Number.isSafeInteger(usage?.completion_tokens))) {
      throw new ApiError(502, "agent_usage_missing", "模型未返回可结算的 Token 用量");
    }
    const promptTokens = Math.max(0, usage?.prompt_tokens ?? 0);
    const completionTokens = Math.max(0, usage?.completion_tokens ?? 0);
    const costCents = Math.min(hold, costOf(promptTokens, completionTokens));
    const upstreamCostMicros = computeUpstreamCostMicros({
      inMicrosPer1k: routed.rates.inMicrosPer1k, outMicrosPer1k: routed.rates.outMicrosPer1k,
      promptTokens, completionTokens,
    });
    await settle(recordId, {
      costCents, gatewayRequestId: routed.requestId, promptTokens, completionTokens,
      channelId: routed.channelId, providerModel: routed.providerModel, routeReason: routed.routeReason, upstreamCostMicros,
    });
    if (routed.channelId) await recordChannelAttempt({
      channelId: routed.channelId, modelId: model, ok: true, promptTokens, completionTokens,
      upstreamCostMicros, salesCents: costCents, latencyMs: Date.now() - started,
    }).catch(() => undefined);
    return { text, toolCalls: [...calls.values()], costCents, finish };
  } catch (error) {
    await refund(recordId, "agent_model_interrupted");
    throw error;
  }
}
