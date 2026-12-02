import { randomBytes } from "node:crypto";

import { now } from "../../db.ts";
import { execute, queryAll, queryOne, transaction } from "../../dal/index.ts";
import { env } from "../../env.ts";
import { channelAad, encryptChannelSecret, secretHint } from "./secret-box.ts";
import type { ChannelModelRecord, ChannelRecord } from "./types.ts";

/**
 * 兼容迁移：把 P0 的全局 NEW_API_* 配置迁移成「默认渠道」。
 *
 * - 只在 channels 为空时执行一次，之后由管理员在后台维护
 * - 旧环境变量保留不动，随时可以回退（删除渠道即回到 legacy 直连）
 * - 密钥加密落库，日志只打印渠道 ID 与掩码
 */
export async function ensureDefaultChannel(log: {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
}): Promise<void> {
  const existing = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM channels`);
  if (Number(existing?.n ?? 0) > 0) return;

  const models = await queryAll<{ model_id: string; capability: string }>(`SELECT model_id, capability FROM models ORDER BY model_id`);
  const ts = now();

  if (env.gateway.mock && env.channels.allowMock) {
    const id = `ch_${randomBytes(6).toString("hex")}`;
    await insertChannel({
      id,
      name: "本地 Mock 渠道",
      providerType: "mock",
      baseUrl: "mock://upstream",
      apiKey: null,
      hint: "",
      providerOptions: { mockBehavior: "ok" },
      source: "migrated",
      ts,
    });
    for (const model of models) await insertBinding(id, model.model_id, model.capability, ts);
    log.info({ channelId: id, bindings: models.length }, "已创建 mock 默认渠道（仅本地/测试）");
    return;
  }

  if (!env.gateway.apiKey) {
    log.warn({}, "没有可迁移的 New-API 配置（NEW_API_KEY 为空），渠道列表为空；未绑定的模型将继续走 legacy 直连");
    return;
  }

  const id = `ch_${randomBytes(6).toString("hex")}`;
  const hint = secretHint(env.gateway.apiKey);
  const cipher = encryptChannelSecret(env.gateway.apiKey, channelAad(id, 1));
  await insertChannel({
    id,
    name: "New-API（默认）",
    providerType: "newapi",
    baseUrl: env.gateway.baseUrl,
    apiKey: cipher,
    hint,
    providerOptions: {},
    source: "migrated",
    ts,
  });
  for (const model of models) await insertBinding(id, model.model_id, model.capability, ts);
  log.info({ channelId: id, bindings: models.length, hint }, "已把 New-API 配置迁移为默认渠道");
}

async function insertChannel(input: {
  id: string;
  name: string;
  providerType: string;
  baseUrl: string;
  apiKey: string | null;
  hint: string;
  providerOptions: Record<string, unknown>;
  source: string;
  ts: number;
}): Promise<void> {
  await transaction(async (db) => {
    const channel: ChannelRecord | undefined = await db.queryOne<ChannelRecord>(`SELECT * FROM channels WHERE id = ?`, [input.id]);
    if (channel) return;
    await db.execute(
      `INSERT INTO channels
         (id, name, provider_type, base_url, api_key_cipher, api_key_hint, api_key_version, api_key_updated_at,
          status, priority, weight, max_concurrency, timeout_ms, connect_timeout_ms, extra_headers, provider_options,
          health_status, consecutive_failures, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'enabled', 100, 100, 32, ?, 10000, '{}', ?, 'unknown', 0, ?, ?, ?)`,
      [
        input.id,
        input.name,
        input.providerType,
        input.baseUrl,
        input.apiKey,
        input.hint,
        input.ts,
        env.gateway.timeoutMs,
        JSON.stringify(input.providerOptions),
        input.source,
        input.ts,
        input.ts,
      ],
    );
  });
}

async function insertBinding(channelId: string, modelId: string, capability: string, ts: number): Promise<void> {
  const existing = await queryOne<ChannelModelRecord>(
    `SELECT * FROM channel_models WHERE channel_id = ? AND provider_model = ?`,
    [channelId, modelId],
  );
  if (existing) return;
  await execute(
    `INSERT INTO channel_models
       (channel_id, model_id, provider_model, enabled, supports_streaming, supports_vision, supports_tools, supports_video,
        upstream_in_micros_per_1k, upstream_out_micros_per_1k, upstream_call_micros, params_override, created_at, updated_at)
     VALUES (?, ?, ?, 1, ?, 0, 0, ?, 0, 0, 0, '{}', ?, ?)`,
    [channelId, modelId, modelId, capability === "text" ? 1 : 0, capability === "video" ? 1 : 0, ts, ts],
  );
}
