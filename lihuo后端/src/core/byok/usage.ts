import { now } from "../../db.ts";
import { execute } from "../../dal/index.ts";

/**
 * BYOK 用量记录。
 *
 * 与平台账务彻底分开：
 * - 不写 channel_model_usage_daily（那是平台渠道成本口径）
 * - reserved_cents / cost_cents / upstream_cost_micros 一律 0
 * - key_source='byok' + byok_key_id 指明来源，便于「最近调用状态」与后续服务费设计
 */

export interface ByokUsageInput {
  userId: number;
  keyId: string;
  model: string;
  endpoint: string;
  providerModel: string | null;
  ok: boolean;
  promptTokens?: number;
  completionTokens?: number;
  requestId?: string | null;
  error?: string | null;
  latencyMs?: number;
}

export async function recordByokUsage(input: ByokUsageInput): Promise<void> {
  const ts = now();
  try {
    await execute(
      `INSERT INTO usage_records
         (user_id, model, endpoint, status, reserved_cents, cost_cents, prompt_tokens, completion_tokens,
          gateway_request_id, channel_id, provider_model, upstream_cost_micros, route_reason,
          key_source, byok_key_id, error, created_at, settled_at)
       VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, NULL, ?, 0, 'byok', 'byok', ?, ?, ?, ?)`,
      [
        input.userId,
        input.model,
        input.endpoint,
        input.ok ? "settled" : "refunded",
        Math.max(0, Math.round(input.promptTokens ?? 0)),
        Math.max(0, Math.round(input.completionTokens ?? 0)),
        input.requestId ?? null,
        input.providerModel ?? null,
        input.keyId,
        input.error ? input.error.slice(0, 500) : null,
        ts,
        ts,
      ],
    );
  } catch {
    // 统计失败不影响调用本身
  }
}
