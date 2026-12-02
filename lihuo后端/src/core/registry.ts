import { now, parseJson } from "../db.ts";
import { execute, queryAll, queryOne } from "../dal/index.ts";
import { ApiError } from "../http/context.ts";

/**
 * 模型注册表：网关切"有什么"，这里回答"怎么用、多少钱、能不能用"。
 * 三条硬规则：能力参数白名单、上架必须有价、调用入口同样校验。
 */

export type Capability = "text" | "image" | "video" | "audio" | "embedding";

/** 调用渠道：api = 走网关直接调上游；bridge = 走桌面端浏览器桥接（豆包 / Dola） */
export type ModelChannelKind = "api" | "bridge";

/** 会员权限档位：free 所有登录用户可用；member 需会员；admin 仅管理员 */
export type ModelAccessTier = "free" | "member" | "admin";

/**
 * 单个参数的约束。前端据此渲染控件、裁剪选项：
 * - enum  ：下拉/胶囊，options 是真实可用值（面板没这项时 supported=false，前端隐藏）
 * - range ：滑块/数字，min/max 为真实范围
 */
export type ParamConstraint =
  | { type: "enum"; options: string[]; default?: unknown; supported?: boolean }
  | { type: "range"; min: number; max: number; step?: number; default?: number };

export interface ModelRecord {
  modelId: string;
  displayName: string;
  provider: string;
  description: string;
  capability: Capability;
  supportedParameters: string[];
  defaultParameters: Record<string, unknown>;
  streaming: boolean;
  contextLength: number | null;
  maxOutputTokens: number | null;
  supportsVision: boolean;
  supportsTools: boolean;
  supportsVideo: boolean;
  /** 前端既有字段别名（只读，等价于 supportsVision / supportsTools） */
  vision: boolean;
  toolCalling: boolean;
  enabled: boolean;
  /** 绑定的渠道数；0 表示仍走 legacy 单网关 */
  channelCount: number;
  /** 能力来源：channels = 由启用渠道取并集；declared = 模型自身声明的老数据 */
  capabilitySource: "channels" | "declared";
  /** 调用渠道（api / bridge） */
  channel: ModelChannelKind;
  /** 参数约束：比例、时长、清晰度、数量等真实取值范围 */
  constraints: Record<string, ParamConstraint>;
  /** 能力细项：text-to-image / image-to-image / text-to-video / image-to-video */
  capabilityDetails: string[];
  /** 会员权限档位 */
  accessTier: ModelAccessTier;
}

export const CAPABILITY_PARAMS: Record<Capability, string[]> = {
  text: ["temperature", "top_p", "max_tokens", "stream", "stop", "frequency_penalty", "presence_penalty", "seed", "response_format"],
  image: ["size", "quality", "style", "n", "background", "output_format"],
  // 内部统一命名（Phase 5 P0-2）：与画布节点配置一一对应；
  // 上游字段名由渠道适配器/渠道映射负责转换（见 core/channel/video-params.ts）。
  video: ["duration", "size", "aspect_ratio", "resolution", "generate_audio", "watermark", "mode", "seed", "fps"],
  audio: ["voice", "format", "speed", "language"],
  embedding: ["dimensions", "encoding_format"],
};

export const CAPABILITY_DEFAULTS: Record<Capability, Record<string, unknown>> = {
  text: { temperature: 0.7, top_p: 1 },
  image: { size: "1024x1024", n: 1 },
  video: { duration: 5, aspect_ratio: "16:9" },
  audio: { format: "mp3" },
  embedding: {},
};

interface ModelRow {
  model_id: string;
  display_name: string;
  provider: string;
  description: string;
  capability: string;
  supported_parameters: string;
  default_parameters: string;
  streaming: number;
  context_length: number | null;
  max_output_tokens: number | null;
  supports_vision: number;
  supports_tools: number;
  supports_video: number;
  channel: string;
  constraints: string;
  capability_detail: string;
  access_tier: string;
  enabled: number;
  channel_count?: number | null;
  ch_streaming?: number | null;
  ch_vision?: number | null;
  ch_tools?: number | null;
  ch_video?: number | null;
}

/**
 * 能力以渠道为准：有绑定时取「启用且渠道启用的绑定」的并集，
 * 没有绑定的老模型才回退到 models 上的声明值。
 */
const MODEL_SELECT = `
  SELECT m.*,
    (SELECT COUNT(*) FROM channel_models cm WHERE cm.model_id = m.model_id) AS channel_count,
    (SELECT MAX(cm.supports_streaming) FROM channel_models cm JOIN channels c ON c.id = cm.channel_id
      WHERE cm.model_id = m.model_id AND cm.enabled = 1 AND c.status = 'enabled') AS ch_streaming,
    (SELECT MAX(cm.supports_vision) FROM channel_models cm JOIN channels c ON c.id = cm.channel_id
      WHERE cm.model_id = m.model_id AND cm.enabled = 1 AND c.status = 'enabled') AS ch_vision,
    (SELECT MAX(cm.supports_tools) FROM channel_models cm JOIN channels c ON c.id = cm.channel_id
      WHERE cm.model_id = m.model_id AND cm.enabled = 1 AND c.status = 'enabled') AS ch_tools,
    (SELECT MAX(cm.supports_video) FROM channel_models cm JOIN channels c ON c.id = cm.channel_id
      WHERE cm.model_id = m.model_id AND cm.enabled = 1 AND c.status = 'enabled') AS ch_video
  FROM models m
`;

function shape(row: ModelRow): ModelRecord {
  const channelCount = Number(row.channel_count ?? 0);
  const fromChannels = channelCount > 0;
  const vision = fromChannels ? Boolean(row.ch_vision) : Boolean(row.supports_vision);
  const tools = fromChannels ? Boolean(row.ch_tools) : Boolean(row.supports_tools);
  return {
    modelId: row.model_id,
    displayName: row.display_name,
    provider: row.provider,
    description: row.description,
    capability: row.capability as Capability,
    supportedParameters: parseJson<string[]>(row.supported_parameters, []),
    defaultParameters: parseJson<Record<string, unknown>>(row.default_parameters, {}),
    streaming: fromChannels ? Boolean(row.ch_streaming) : Boolean(row.streaming),
    contextLength: row.context_length ?? null,
    maxOutputTokens: row.max_output_tokens ?? null,
    supportsVision: vision,
    supportsTools: tools,
    supportsVideo: fromChannels ? Boolean(row.ch_video) : Boolean(row.supports_video),
    vision,
    toolCalling: tools,
    enabled: Boolean(row.enabled),
    channelCount,
    capabilitySource: fromChannels ? "channels" : "declared",
    channel: row.channel === "bridge" ? "bridge" : "api",
    constraints: parseJson<Record<string, ParamConstraint>>(row.constraints, {}),
    capabilityDetails: parseJson<string[]>(row.capability_detail, []),
    accessTier: row.access_tier === "member" || row.access_tier === "admin" ? row.access_tier : "free",
  };
}

export async function getModel(modelId: string): Promise<ModelRecord | null> {
  const row = await queryOne<ModelRow>(`${MODEL_SELECT} WHERE m.model_id = ?`, [modelId]);
  return row ? shape(row) : null;
}

export async function listModels(includeDisabled = false): Promise<ModelRecord[]> {
  const rows = await queryAll<ModelRow>(
    `${MODEL_SELECT} ${includeDisabled ? "" : "WHERE m.enabled = 1"} ORDER BY m.capability, m.model_id`,
  );
  return rows.map(shape);
}

export async function generationPriceOf(modelId: string): Promise<{ centsPerCall: number; enabled: boolean } | null> {
  const row = await queryOne<{ cents_per_call: number; enabled: number }>(
    `SELECT cents_per_call, enabled FROM generation_prices WHERE model = ?`,
    [modelId],
  );
  return row ? { centsPerCall: row.cents_per_call, enabled: Boolean(row.enabled) } : null;
}

/** 调用前校验：已注册、已上架、能力匹配、已配价 */
export async function requireUsableModel(modelId: string, capability: Capability): Promise<ModelRecord> {
  const model = await getModel(modelId);
  if (!model) throw new ApiError(400, "model_not_registered", `模型未注册：${modelId}`);
  if (!model.enabled) throw new ApiError(400, "model_disabled", `模型未上架：${modelId}`);
  if (model.capability !== capability) {
    throw new ApiError(400, "capability_mismatch", `模型 ${modelId} 的能力是 ${model.capability}，不能用于 ${capability}`);
  }
  return model;
}

/** 只允许白名单参数透传上游；未知参数直接 400，避免"传了但没生效" */
export function pickParams(model: ModelRecord, input: Record<string, unknown>, allow: string[]): Record<string, unknown> {
  const allowed = new Set([...model.supportedParameters, ...allow]);
  const out: Record<string, unknown> = {};
  const rejected: string[] = [];

  for (const [key, value] of Object.entries(input)) {
    if (key === "model" || value === undefined) continue;
    if (allowed.has(key)) out[key] = value;
    else rejected.push(key);
  }

  if (rejected.length) {
    throw new ApiError(400, "unsupported_parameter", `模型 ${model.modelId} 不支持参数：${rejected.join(", ")}`);
  }
  return out;
}

export async function createModel(input: {
  modelId: string;
  displayName?: string;
  provider?: string;
  description?: string;
  capability: Capability;
  supportedParameters?: string[];
  defaultParameters?: Record<string, unknown>;
  contextLength?: number | null;
  maxOutputTokens?: number | null;
  supportsVision?: boolean;
  supportsTools?: boolean;
  supportsVideo?: boolean;
  enabled?: boolean;
  centsPerCall?: number;
  price?: { inCentsPer1k: number; outCentsPer1k: number };
}): Promise<ModelRecord> {
  if (!input.modelId.trim()) throw new ApiError(400, "invalid_model_id", "modelId 必填");
  if (input.modelId.startsWith("um_")) {
    throw new ApiError(400, "reserved_model_id", "um_ 前缀保留给用户自定义模型，请换一个 ID");
  }
  if (await getModel(input.modelId)) throw new ApiError(409, "model_exists", "模型已存在");

  const ts = now();
  await execute(
    `INSERT INTO models (model_id, display_name, provider, description, capability, supported_parameters, default_parameters,
       streaming, context_length, max_output_tokens, supports_vision, supports_tools, supports_video, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 0, ?, ?)`,
    [
      input.modelId,
      input.displayName || input.modelId,
      input.provider ?? "",
      input.description ?? "",
      input.capability,
      JSON.stringify(input.supportedParameters ?? CAPABILITY_PARAMS[input.capability]),
      JSON.stringify(input.defaultParameters ?? CAPABILITY_DEFAULTS[input.capability]),
      input.contextLength ?? null,
      input.maxOutputTokens ?? null,
      input.supportsVision ? 1 : 0,
      input.supportsTools ? 1 : 0,
      input.supportsVideo ? 1 : 0,
      ts,
      ts,
    ],
  );

  if (input.price) await setTokenPrice(input.modelId, input.price.inCentsPer1k, input.price.outCentsPer1k);
  if (input.centsPerCall !== undefined) await setGenerationPrice(input.modelId, input.centsPerCall, true);
  if (input.enabled) await setModelEnabled(input.modelId, true);
  return (await getModel(input.modelId))!;
}

export async function updateModel(modelId: string, patch: Record<string, unknown>): Promise<ModelRecord> {
  const model = await getModel(modelId);
  if (!model) throw new ApiError(404, "model_not_found", "模型不存在");

  if (patch.enabled !== undefined) await setModelEnabled(modelId, Boolean(patch.enabled));

  const sets: string[] = [];
  const values: unknown[] = [];
  if (typeof patch.displayName === "string") {
    sets.push("display_name = ?");
    values.push(patch.displayName);
  }
  if (typeof patch.description === "string") {
    sets.push("description = ?");
    values.push(patch.description);
  }
  if (Array.isArray(patch.supportedParameters)) {
    sets.push("supported_parameters = ?");
    values.push(JSON.stringify(patch.supportedParameters));
  }
  if (patch.defaultParameters && typeof patch.defaultParameters === "object") {
    sets.push("default_parameters = ?");
    values.push(JSON.stringify(patch.defaultParameters));
  }
  // 注册中心字段（P3）：渠道类型、参数约束、能力细项、会员权限
  if (patch.channel === "api" || patch.channel === "bridge") {
    sets.push("channel = ?");
    values.push(patch.channel);
  }
  if (patch.constraints && typeof patch.constraints === "object") {
    sets.push("constraints = ?");
    values.push(JSON.stringify(patch.constraints));
  }
  if (Array.isArray(patch.capabilityDetails)) {
    sets.push("capability_detail = ?");
    values.push(JSON.stringify(patch.capabilityDetails));
  }
  if (patch.accessTier === "free" || patch.accessTier === "member" || patch.accessTier === "admin") {
    sets.push("access_tier = ?");
    values.push(patch.accessTier);
  }
  for (const [field, column] of [
    ["contextLength", "context_length"],
    ["maxOutputTokens", "max_output_tokens"],
  ] as Array<[string, string]>) {
    if (patch[field] === undefined) continue;
    if (patch[field] === null) {
      sets.push(`${column} = NULL`);
      continue;
    }
    const value = Number(patch[field]);
    if (!Number.isInteger(value) || value < 1) throw new ApiError(400, "invalid_param", `${field} 必须是正整数`);
    sets.push(`${column} = ?`);
    values.push(value);
  }
  for (const [field, column] of [
    ["supportsVision", "supports_vision"],
    ["supportsTools", "supports_tools"],
    ["supportsVideo", "supports_video"],
  ] as Array<[string, string]>) {
    if (patch[field] === undefined) continue;
    if (typeof patch[field] !== "boolean") throw new ApiError(400, "invalid_param", `${field} 必须是布尔值`);
    sets.push(`${column} = ?`);
    values.push(patch[field] ? 1 : 0);
  }
  if (typeof patch.centsPerCall === "number") await setGenerationPrice(modelId, patch.centsPerCall, true);
  if (patch.price && typeof patch.price === "object") {
    const price = patch.price as { inCentsPer1k?: unknown; outCentsPer1k?: unknown };
    await setTokenPrice(modelId, Number(price.inCentsPer1k ?? 0), Number(price.outCentsPer1k ?? 0));
  }

  if (sets.length) {
    sets.push("updated_at = ?");
    values.push(now(), modelId);
    await execute(`UPDATE models SET ${sets.join(", ")} WHERE model_id = ?`, values);
  }
  return (await getModel(modelId))!;
}

export async function setModelEnabled(modelId: string, enabled: boolean): Promise<void> {
  const model = await getModel(modelId);
  if (!model) throw new ApiError(404, "model_not_found", "模型不存在");
  if (enabled) {
    if (model.capability === "text") {
      if (!(await getTokenPrice(modelId))) throw new ApiError(400, "price_required", "文本模型上架前必须先设置 token 价格");
    } else {
      const price = await generationPriceOf(modelId);
      if (!price || !price.enabled) throw new ApiError(400, "price_required", "上架前必须先设置按次价格");
    }
  }
  await execute(`UPDATE models SET enabled = ?, updated_at = ? WHERE model_id = ?`, [enabled ? 1 : 0, now(), modelId]);
}

export async function getTokenPrice(modelId: string): Promise<{ inCentsPer1k: number; outCentsPer1k: number } | null> {
  const row = await queryOne<{ in_cents_per_1k: number; out_cents_per_1k: number }>(
    `SELECT in_cents_per_1k, out_cents_per_1k FROM model_prices WHERE model = ?`,
    [modelId],
  );
  return row ? { inCentsPer1k: row.in_cents_per_1k, outCentsPer1k: row.out_cents_per_1k } : null;
}

export async function setGenerationPrice(modelId: string, centsPerCall: number, enabled = true): Promise<void> {
  if (!Number.isInteger(centsPerCall) || centsPerCall < 0) throw new ApiError(400, "invalid_price", "价格必须是非负整数（分/次）");
  await execute(
    `INSERT INTO generation_prices (model, cents_per_call, enabled, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(model) DO UPDATE SET cents_per_call = excluded.cents_per_call, enabled = excluded.enabled, updated_at = excluded.updated_at`,
    [modelId, centsPerCall, enabled ? 1 : 0, now()],
  );
}

export async function setTokenPrice(modelId: string, inCentsPer1k: number, outCentsPer1k: number): Promise<void> {
  if (!Number.isInteger(inCentsPer1k) || !Number.isInteger(outCentsPer1k) || inCentsPer1k < 0 || outCentsPer1k < 0) {
    throw new ApiError(400, "invalid_price", "价格必须是非负整数（分/1K tokens）");
  }
  await execute(
    `INSERT INTO model_prices (model, in_cents_per_1k, out_cents_per_1k, enabled, updated_at) VALUES (?, ?, ?, 1, ?)
     ON CONFLICT(model) DO UPDATE SET in_cents_per_1k = excluded.in_cents_per_1k,
       out_cents_per_1k = excluded.out_cents_per_1k, enabled = 1, updated_at = excluded.updated_at`,
    [modelId, inCentsPer1k, outCentsPer1k, now()],
  );
}

export async function deleteModel(modelId: string): Promise<void> {
  const refs = await queryOne<{ n: number }>(
    `SELECT (SELECT COUNT(*) FROM channel_models WHERE model_id = ?)
          + (SELECT COUNT(*) FROM user_key_models WHERE model_id = ? AND model_source = 'catalog') AS n`,
    [modelId, modelId],
  );
  if (Number(refs?.n ?? 0) > 0) {
    throw new ApiError(409, "model_in_use", "该模型仍被渠道或用户绑定，请先下架并解除绑定");
  }
  const r = await execute(`DELETE FROM models WHERE model_id = ?`, [modelId]);
  if (r.affectedRows === 0) throw new ApiError(404, "model_not_found", "模型不存在");
  await execute(`DELETE FROM generation_prices WHERE model = ?`, [modelId]);
}
