/**
 * 渠道与适配器的公共类型。
 *
 * 约定：
 * - 渠道（Channel）只描述「怎么连上游」，不描述「卖什么」
 * - 绑定（ChannelModel）描述「这个渠道能提供哪个逻辑模型、上游叫什么、成本多少」
 * - 适配器只负责协议翻译，不参与选路、计费、鉴权存储
 */

export type ProviderType = "openai" | "anthropic" | "gemini" | "newapi" | "custom" | "mock";

export const PROVIDER_TYPES: ProviderType[] = ["openai", "anthropic", "gemini", "newapi", "custom", "mock"];

export type ChannelStatus = "enabled" | "disabled";
export type HealthStatus = "unknown" | "healthy" | "degraded" | "unhealthy";

export type Capability = "text" | "image" | "video" | "audio" | "embedding";

/** 一个上游请求的完整描述：适配器产出，channel-fetch 执行 */
export interface UpstreamRequest {
  signal?: AbortSignal;
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Buffer | string;
  contentType?: string;
  /** 覆盖渠道默认超时 */
  timeoutMs?: number;
  connectTimeoutMs?: number;
  /** 流式空闲超时（socket 无数据）；不传则用 timeoutMs */
  idleTimeoutMs?: number;
  /** 流式/请求总时长硬上限 */
  maxDurationMs?: number;
}

export interface UpstreamResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  requestId: string | null;
  contentType: string;
}

export interface NormalizedResponse extends UpstreamResponse {
  /** 上游返回的 usage（已归一化为 OpenAI 字段） */
  usage: { promptTokens: number; completionTokens: number } | null;
}

/** 流式上游响应（SSE） */
export interface UpstreamStream {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  contentType: string;
  requestId: string | null;
  stream: ReadableStream<Uint8Array>;
}

/** 归一化后的对话请求：业务层只认这一种，由适配器翻译成各家格式 */
export interface ChatPayload {
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  temperature?: number | null;
  maxTokens?: number | null;
  stop?: string[] | null;
  tools?: unknown[] | null;
  /** 厂商私有参数：只透传给适配器，不参与白名单校验 */
  native?: Record<string, unknown>;
}

export interface EmbeddingPayload {
  input: string | string[];
  dimensions?: number | null;
}

export interface ImagePayload {
  prompt: string;
  params: Record<string, unknown>;
  files: Array<{ field: string; buffer: Buffer; mime: string; filename: string }>;
  multipart: boolean;
}

export interface AudioPayload {
  input: string;
  params: Record<string, unknown>;
}

export type Operation =
  | "chat"
  | "chat_stream"
  | "embedding"
  | "image"
  | "audio_speech"
  | "video_create"
  | "video_poll"
  | "video_content"
  | "video_cancel"
  | "health";

/** 各操作的重试策略：决定故障时能不能换渠道重投 */
export type RetryPolicy = "safe" | "connect_only" | "never";

export interface AttemptContext {
  channel: ChannelRecord;
  binding: ChannelModelRecord;
  /** 已解密的密钥，仅在本次请求内存中存在 */
  apiKey: string;
  providerModel: string;
  logicalModel: string;
  /**
   * 本次请求的幂等键（Phase 5.3H）。
   * 只有声明支持幂等创建的渠道才会把它写进上游请求头；
   * 同一任务的重试必须复用同一个值，否则等于放行重复创建。
   */
  idempotencyKey?: string | null;
}

export interface ProviderAdapter {
  type: ProviderType;
  supports(op: Operation): boolean;
  buildChat(ctx: AttemptContext, payload: ChatPayload, stream: boolean): UpstreamRequest;
  buildEmbedding(ctx: AttemptContext, payload: EmbeddingPayload): UpstreamRequest;
  buildImage(ctx: AttemptContext, payload: ImagePayload): UpstreamRequest;
  buildAudio(ctx: AttemptContext, payload: AudioPayload): UpstreamRequest;
  buildVideoCreate(ctx: AttemptContext, params: Record<string, unknown>): UpstreamRequest;
  buildVideoPoll(ctx: AttemptContext, providerTaskId: string): UpstreamRequest;
  buildVideoContent(ctx: AttemptContext, providerTaskId: string): UpstreamRequest;
  buildVideoCancel(ctx: AttemptContext, providerTaskId: string): UpstreamRequest;
  buildHealthProbe(ctx: AttemptContext): UpstreamRequest;
  /** 把非 OpenAI 响应归一化成 OpenAI 形状（二进制端点原样返回） */
  normalizeChat(res: UpstreamResponse): NormalizedResponse;
  /** 可选：向量端点归一化（Gemini） */
  normalizeEmbedding?(res: UpstreamResponse): NormalizedResponse;
  /** 可选：图片端点归一化（Gemini inlineData → b64_json） */
  normalizeImage?(res: UpstreamResponse): NormalizedResponse;
  /** 把非 OpenAI 的 SSE 流转成 OpenAI 帧 */
  normalizeStream(res: UpstreamStream): Response;
  classify(status: number, body: Buffer): { kind: ErrorKind; retryable: boolean };
}

export type ErrorKind = "auth" | "rate_limit" | "server" | "client" | "model_missing" | "network" | "timeout" | "unknown";

export interface ChannelRecord {
  id: string;
  name: string;
  provider_type: ProviderType;
  base_url: string;
  api_key_cipher: string | null;
  api_key_hint: string;
  api_key_version: number;
  api_key_updated_at: number | null;
  status: ChannelStatus;
  priority: number;
  weight: number;
  max_concurrency: number;
  timeout_ms: number;
  connect_timeout_ms: number;
  extra_headers: string;
  provider_options: string;
  health_status: HealthStatus;
  consecutive_failures: number;
  last_health_check_at: number | null;
  last_error: string | null;
  source: string;
  created_at: number;
  updated_at: number;
}

export interface ChannelModelRecord {
  id: number;
  channel_id: string;
  model_id: string;
  provider_model: string;
  enabled: number;
  context_length: number | null;
  max_output_tokens: number | null;
  supports_streaming: number;
  supports_vision: number;
  supports_tools: number;
  supports_video: number;
  upstream_in_micros_per_1k: number;
  upstream_out_micros_per_1k: number;
  upstream_call_micros: number;
  params_override: string;
  created_at: number;
  updated_at: number;
}

/** 选路时对每个候选的判定结果，用于 route_decisions.candidates */
export interface CandidateEvaluation {
  channelId: string;
  channelName: string;
  providerType: ProviderType;
  providerModel: string;
  priority: number;
  weight: number;
  inflight: number;
  eligible: boolean;
  reason: string;
}

export interface RouteSelection {
  channel: ChannelRecord;
  binding: ChannelModelRecord;
  reason: "pinned" | "priority" | "weighted";
  candidates: CandidateEvaluation[];
}

/** 上游成本单价快照，随结果回传给计费层 */
export interface UpstreamCostRates {
  inMicrosPer1k: number;
  outMicrosPer1k: number;
  callMicros: number;
}

export const ZERO_COST: UpstreamCostRates = { inMicrosPer1k: 0, outMicrosPer1k: 0, callMicros: 0 };

/** 把「分」换算成「微分」：1 分 = 1,000,000 微分 */
export function centsToMicros(value: number): number {
  return Math.round(value * 1_000_000);
}

export function microsToCents(value: number): number {
  return value / 1_000_000;
}
