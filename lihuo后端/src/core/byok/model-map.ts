import type { ChannelModelRecord } from "../channel/types.ts";
import { getModel } from "../registry.ts";
import { logicalFromPlatform, logicalFromUser, getUserModel, type LogicalModel } from "./models.ts";
import { resolveKeyModel, type KeyModelRecord, type UserKeyRecord } from "./keys.ts";

/**
 * BYOK 渠道的模型解析：
 * 只认用户自己配置的 user_key_models，不再回退平台映射（用户删除即禁用）。
 * - catalog 绑定：能力位来自平台 models，但 BYOK 不要求 enabled/价格；
 * - custom 绑定：能力位、Provider、参数全部来自 user_models。
 */

export interface ByokTarget {
  binding: ChannelModelRecord;
  logical: LogicalModel;
}

function bindingOf(key: UserKeyRecord, mapping: KeyModelRecord, logical: LogicalModel): ChannelModelRecord {
  return {
    id: mapping.id,
    channel_id: key.id,
    model_id: logical.id,
    provider_model: mapping.provider_model,
    enabled: 1,
    context_length: logical.contextLength,
    max_output_tokens: logical.maxOutputTokens,
    supports_streaming: logical.streaming ? 1 : 0,
    supports_vision: logical.vision ? 1 : 0,
    supports_tools: logical.tools ? 1 : 0,
    supports_video: logical.video ? 1 : 0,
    upstream_in_micros_per_1k: 0,
    upstream_out_micros_per_1k: 0,
    upstream_call_micros: 0,
    params_override: "{}",
    created_at: mapping.created_at,
    updated_at: mapping.updated_at,
  };
}

export async function resolveByokTarget(key: UserKeyRecord, modelId: string): Promise<ByokTarget | null> {
  const mapping = await resolveKeyModel(key.id, modelId);
  if (!mapping) return null;

  let logical: LogicalModel | null = null;
  if (mapping.model_source === "custom") {
    const userModel = await getUserModel(key.user_id, modelId);
    if (userModel) logical = logicalFromUser(userModel);
  } else {
    const platformModel = await getModel(modelId);
    if (platformModel) logical = logicalFromPlatform(platformModel);
  }
  if (!logical) return null;
  return { binding: bindingOf(key, mapping, logical), logical };
}

/** 兼容旧调用：只返回绑定；能力校验请用 resolveByokTarget */
export async function byokBindingFor(key: UserKeyRecord, modelId: string): Promise<ChannelModelRecord | null> {
  return (await resolveByokTarget(key, modelId))?.binding ?? null;
}
