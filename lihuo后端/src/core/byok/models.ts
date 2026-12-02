import { randomBytes } from "node:crypto";

import { now, parseJson } from "../../db.ts";
import { execute, queryAll, queryOne } from "../../dal/index.ts";
import { ApiError } from "../../http/context.ts";
import { CAPABILITY_PARAMS, getModel, type Capability, type ModelRecord } from "../registry.ts";
import { parseByokProvider, type ByokProvider } from "./providers.ts";

/**
 * 用户自定义逻辑模型。
 *
 * 与平台 models 完全隔离：
 * - 只属于创建者，所有查询都带 user_id；
 * - 不进 /api/models、不进平台渠道绑定、不进价格表；
 * - capability / provider 显式声明，禁止按名称推断；
 * - 上游模型 ID 不在这里，由 user_key_models.provider_model 按渠道绑定。
 */

export type UserModelCapability = "text" | "image" | "audio";
export const USER_MODEL_CAPABILITIES: UserModelCapability[] = ["text", "image", "audio"];

export interface UserModelRecord {
  id: string;
  user_id: number;
  name: string;
  provider_type: ByokProvider;
  capability: UserModelCapability;
  supports_streaming: number;
  supports_vision: number;
  supports_tools: number;
  context_length: number | null;
  max_output_tokens: number | null;
  supported_parameters: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  binding_count?: number;
}

export interface LogicalModel {
  source: "platform" | "user";
  id: string;
  displayName: string;
  capability: Capability;
  streaming: boolean;
  vision: boolean;
  tools: boolean;
  video: boolean;
  contextLength: number | null;
  maxOutputTokens: number | null;
  supportedParameters: string[];
  /** 仅用户模型有；平台模型由连接决定 Provider */
  providerType?: ByokProvider;
  protocol?: "openai" | "anthropic" | "gemini";
}

export interface UserModelInput {
  name: string;
  providerType: string;
  capability: string;
  supportsStreaming?: boolean;
  supportsVision?: boolean;
  supportsTools?: boolean;
  contextLength?: number | null;
  maxOutputTokens?: number | null;
  supportedParameters?: string[];
}

export interface UserModelPatch {
  name?: string;
  supportsStreaming?: boolean;
  supportsVision?: boolean;
  supportsTools?: boolean;
  contextLength?: number | null;
  maxOutputTokens?: number | null;
  supportedParameters?: string[];
}

export function protocolForProvider(provider: ByokProvider): "openai" | "anthropic" | "gemini" {
  if (provider === "anthropic") return "anthropic";
  if (provider === "gemini") return "gemini";
  return "openai";
}

function rowName(value: unknown, field = "名称"): string {
  const name = String(value ?? "").trim();
  if (!name) throw new ApiError(400, "invalid_name", `${field}不能为空`);
  if (name.length > 60) throw new ApiError(400, "invalid_name", `${field}最多 60 个字符`);
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new ApiError(400, "invalid_name", `${field}不能包含控制字符`);
  return name;
}

function parseCapability(value: unknown): UserModelCapability {
  const capability = String(value ?? "");
  if (!USER_MODEL_CAPABILITIES.includes(capability as UserModelCapability)) {
    throw new ApiError(400, "capability_not_supported", "自定义模型只支持 text / image / audio，视频与向量暂不开放");
  }
  return capability as UserModelCapability;
}

function parseOptionalInt(value: unknown, field: string, min = 1, max = 100_000_000): number | null {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new ApiError(400, "invalid_param", `${field} 必须是 ${min}–${max} 的整数`);
  }
  return number;
}

function parseParams(value: unknown, capability: UserModelCapability): string[] {
  const allowed = new Set(CAPABILITY_PARAMS[capability]);
  if (value === undefined) return [...allowed];
  if (!Array.isArray(value)) throw new ApiError(400, "invalid_parameters", "supportedParameters 必须是数组");
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) throw new ApiError(400, "invalid_parameters", "参数名必须是非空字符串");
    const name = item.trim();
    if (!allowed.has(name)) throw new ApiError(400, "invalid_parameters", `能力 ${capability} 不支持参数：${name}`);
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

async function isNameTaken(userId: number, name: string, excludeId?: string): Promise<boolean> {
  const row = await queryOne<{ id: string }>(
    `SELECT id FROM user_models WHERE user_id = ? AND name = ? AND deleted_at IS NULL${excludeId ? " AND id <> ?" : ""}`,
    excludeId ? [userId, name, excludeId] : [userId, name],
  );
  return Boolean(row);
}

export async function getUserModel(userId: number, id: string): Promise<UserModelRecord | null> {
  return (
    (await queryOne<UserModelRecord>(`SELECT * FROM user_models WHERE id = ? AND user_id = ? AND deleted_at IS NULL`, [id, userId])) ??
    null
  );
}

export async function listUserModels(userId: number): Promise<UserModelRecord[]> {
  return queryAll<UserModelRecord>(
    `SELECT um.*,
       (SELECT COUNT(*) FROM user_key_models ukm WHERE ukm.model_id = um.id) AS binding_count
     FROM user_models um
     WHERE um.user_id = ? AND um.deleted_at IS NULL
     ORDER BY um.created_at DESC`,
    [userId],
  );
}

export async function countUserModels(userId: number): Promise<number> {
  const row = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM user_models WHERE user_id = ? AND deleted_at IS NULL`, [userId]);
  return Number(row?.n ?? 0);
}

export async function createUserModel(userId: number, input: UserModelInput): Promise<UserModelRecord> {
  const name = rowName(input.name);
  const provider = parseByokProvider(input.providerType);
  const capability = parseCapability(input.capability);
  if (await isNameTaken(userId, name)) throw new ApiError(409, "user_model_name_taken", "同名模型已存在");

  const streaming = input.supportsStreaming ?? capability === "text";
  const vision = capability === "text" ? Boolean(input.supportsVision) : false;
  const tools = capability === "text" ? Boolean(input.supportsTools) : false;
  const contextLength = parseOptionalInt(input.contextLength, "contextLength");
  const maxOutputTokens = parseOptionalInt(input.maxOutputTokens, "maxOutputTokens");
  const params = parseParams(input.supportedParameters, capability);
  const id = `um_${randomBytes(6).toString("hex")}`;
  const ts = now();

  await execute(
    `INSERT INTO user_models
       (id, user_id, name, provider_type, capability, supports_streaming, supports_vision, supports_tools,
        context_length, max_output_tokens, supported_parameters, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    [
      id,
      userId,
      name,
      provider,
      capability,
      streaming ? 1 : 0,
      vision ? 1 : 0,
      tools ? 1 : 0,
      contextLength,
      maxOutputTokens,
      JSON.stringify(params),
      ts,
      ts,
    ],
  );
  return (await getUserModel(userId, id))!;
}

export async function updateUserModel(userId: number, id: string, patch: UserModelPatch): Promise<UserModelRecord> {
  const existing = await getUserModel(userId, id);
  if (!existing) throw new ApiError(404, "user_model_not_found", "自定义模型不存在");

  const sets: string[] = [];
  const values: unknown[] = [];

  if (patch.name !== undefined) {
    const name = rowName(patch.name);
    if (await isNameTaken(userId, name, id)) throw new ApiError(409, "user_model_name_taken", "同名模型已存在");
    sets.push("name = ?");
    values.push(name);
  }
  for (const [field, column] of [
    ["supportsStreaming", "supports_streaming"],
    ["supportsVision", "supports_vision"],
    ["supportsTools", "supports_tools"],
  ] as Array<[keyof UserModelPatch, string]>) {
    if (patch[field] === undefined) continue;
    if (typeof patch[field] !== "boolean") throw new ApiError(400, "invalid_param", `${field} 必须是布尔值`);
    sets.push(`${column} = ?`);
    values.push(patch[field] ? 1 : 0);
  }
  for (const [field, column] of [
    ["contextLength", "context_length"],
    ["maxOutputTokens", "max_output_tokens"],
  ] as Array<[keyof UserModelPatch, string]>) {
    if (patch[field] === undefined) continue;
    const value = parseOptionalInt(patch[field], field);
    sets.push(`${column} = ?`);
    values.push(value);
  }
  if (patch.supportedParameters !== undefined) {
    sets.push("supported_parameters = ?");
    values.push(JSON.stringify(parseParams(patch.supportedParameters, existing.capability)));
  }
  if (!sets.length) throw new ApiError(400, "no_changes", "没有需要更新的字段");

  sets.push("updated_at = ?");
  values.push(now(), id, userId);
  await execute(`UPDATE user_models SET ${sets.join(", ")} WHERE id = ? AND user_id = ? AND deleted_at IS NULL`, values);
  return (await getUserModel(userId, id))!;
}

export async function deleteUserModel(userId: number, id: string): Promise<void> {
  const existing = await getUserModel(userId, id);
  if (!existing) throw new ApiError(404, "user_model_not_found", "自定义模型不存在");

  const bound = await queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM user_key_models ukm
     JOIN user_api_keys k ON k.id = ukm.key_id
     WHERE ukm.model_id = ? AND k.user_id = ? AND k.deleted_at IS NULL`,
    [id, userId],
  );
  if (Number(bound?.n ?? 0) > 0) {
    throw new ApiError(409, "user_model_in_use", "该模型仍绑定在渠道上，请先解除绑定");
  }
  await execute(`UPDATE user_models SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?`, [now(), now(), id, userId]);
}

export function logicalFromPlatform(model: ModelRecord): LogicalModel {
  return {
    source: "platform",
    id: model.modelId,
    displayName: model.displayName,
    capability: model.capability,
    streaming: model.streaming,
    vision: model.supportsVision,
    tools: model.supportsTools,
    video: model.supportsVideo,
    contextLength: model.contextLength,
    maxOutputTokens: model.maxOutputTokens,
    supportedParameters: model.supportedParameters,
  };
}

export function logicalFromUser(model: UserModelRecord): LogicalModel {
  return {
    source: "user",
    id: model.id,
    displayName: model.name,
    capability: model.capability as Capability,
    streaming: Boolean(model.supports_streaming),
    vision: Boolean(model.supports_vision),
    tools: Boolean(model.supports_tools),
    video: false,
    contextLength: model.context_length,
    maxOutputTokens: model.max_output_tokens,
    supportedParameters: parseJson<string[]>(model.supported_parameters, []),
    providerType: model.provider_type,
    protocol: protocolForProvider(model.provider_type),
  };
}

/** 平台模型：不检查 enabled（BYOK 不继承平台上架状态），只要求存在 */
export async function resolveLogicalModel(userId: number, modelId: string): Promise<LogicalModel | null> {
  const model = await getModel(modelId);
  if (model) return logicalFromPlatform(model);
  const userModel = await getUserModel(userId, modelId);
  return userModel ? logicalFromUser(userModel) : null;
}

export function userModelView(model: UserModelRecord) {
  return {
    id: model.id,
    source: "user" as const,
    name: model.name,
    providerType: model.provider_type,
    protocol: protocolForProvider(model.provider_type),
    capability: model.capability,
    supportsStreaming: Boolean(model.supports_streaming),
    supportsVision: Boolean(model.supports_vision),
    supportsTools: Boolean(model.supports_tools),
    contextLength: model.context_length,
    maxOutputTokens: model.max_output_tokens,
    supportedParameters: parseJson<string[]>(model.supported_parameters, []),
    bindingCount: Number(model.binding_count ?? 0),
    createdAt: model.created_at,
    updatedAt: model.updated_at,
  };
}
