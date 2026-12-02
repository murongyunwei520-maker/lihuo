import { now } from "../../db.ts";
import { execute, queryAll, queryOne, transaction, type AsyncDatabase } from "../../dal/index.ts";
import { ApiError } from "../../http/context.ts";
import { byokAad, decryptByokSecret, encryptByokSecret, byokHint } from "./key-box.ts";
import type { ByokProvider } from "./providers.ts";

/**
 * BYOK 密钥数据访问层。
 *
 * 铁律：每条查询都带 user_id 条件；跨用户一律按「不存在」处理（404），不泄露资源是否真实存在。
 * 密文只在需要发起上游调用时解密，不进任何返回结构。
 */

export interface UserKeyRecord {
  id: string;
  user_id: number;
  name: string;
  provider_type: ByokProvider;
  base_url: string;
  api_key_cipher: string | null;
  api_key_hint: string;
  api_key_version: number;
  is_default: number;
  last_test_at: number | null;
  last_test_ok: number | null;
  last_error: string | null;
  last_used_at: number | null;
  last_call_status: string | null;
  call_count: number;
  fail_count: number;
  models_migrated_at: number | null;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface KeyModelRecord {
  id: number;
  key_id: string;
  model_id: string;
  provider_model: string;
  model_source: string;
  enabled: number;
  created_at: number;
  updated_at: number;
}

export async function listUserKeys(userId: number): Promise<UserKeyRecord[]> {
  return queryAll<UserKeyRecord>(
    `SELECT * FROM user_api_keys WHERE user_id = ? AND deleted_at IS NULL ORDER BY is_default DESC, created_at DESC`,
    [userId],
  );
}

export async function getUserKey(userId: number, keyId: string): Promise<UserKeyRecord | null> {
  return (
    (await queryOne<UserKeyRecord>(
      `SELECT * FROM user_api_keys WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
      [keyId, userId],
    )) ?? null
  );
}

export async function countUserKeys(userId: number): Promise<number> {
  const row = await queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM user_api_keys WHERE user_id = ? AND deleted_at IS NULL`,
    [userId],
  );
  return Number(row?.n ?? 0);
}

export async function createUserKey(input: {
  userId: number;
  id: string;
  name: string;
  provider: ByokProvider;
  baseUrl: string;
  plainKey: string;
  isDefault?: boolean;
}): Promise<UserKeyRecord> {
  const ts = now();
  const cipher = encryptByokSecret(input.plainKey, byokAad(input.id, 1));
  await transaction(async (tx) => {
    await tx.execute(
      `INSERT INTO user_api_keys
         (id, user_id, name, provider_type, base_url, api_key_cipher, api_key_hint, api_key_version,
          is_default, last_test_at, last_test_ok, last_error, last_used_at, last_call_status,
          call_count, fail_count, deleted_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, NULL, NULL, NULL, NULL, NULL, 0, 0, NULL, ?, ?)`,
      [
        input.id,
        input.userId,
        input.name,
        input.provider,
        input.baseUrl,
        cipher,
        byokHint(input.plainKey),
        ts,
        ts,
      ],
    );
    const hasDefault = await tx.queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM user_api_keys WHERE user_id = ? AND is_default = 1 AND deleted_at IS NULL`,
      [input.userId],
    );
    if (input.isDefault || Number(hasDefault?.n ?? 0) === 0) await promoteDefault(tx, input.userId, input.id);
  });
  return (await getUserKey(input.userId, input.id))!;
}

/** 每个用户最多一个默认 Key */
async function promoteDefault(db: AsyncDatabase, userId: number, keyId: string): Promise<void> {
  await db.execute(`UPDATE user_api_keys SET is_default = 0, updated_at = ? WHERE user_id = ? AND is_default = 1`, [now(), userId]);
  await db.execute(`UPDATE user_api_keys SET is_default = 1, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL`, [now(), keyId, userId]);
}

export async function setDefaultUserKey(userId: number, keyId: string): Promise<UserKeyRecord> {
  const key = await getUserKey(userId, keyId);
  if (!key) throw new ApiError(404, "byok_key_not_found", "密钥不存在");
  await transaction(async (tx) => promoteDefault(tx, userId, keyId));
  return (await getUserKey(userId, keyId))!;
}

export async function updateUserKey(
  userId: number,
  keyId: string,
  patch: { name?: string; baseUrl?: string },
): Promise<UserKeyRecord> {
  const key = await getUserKey(userId, keyId);
  if (!key) throw new ApiError(404, "byok_key_not_found", "密钥不存在");
  const sets: string[] = [];
  const values: unknown[] = [];
  if (patch.name !== undefined) {
    sets.push("name = ?");
    values.push(patch.name);
  }
  if (patch.baseUrl !== undefined) {
    sets.push("base_url = ?");
    values.push(patch.baseUrl);
    // 换了地址，之前的探活结果作废
    sets.push("last_test_at = NULL", "last_test_ok = NULL", "last_error = NULL");
  }
  if (!sets.length) throw new ApiError(400, "no_changes", "没有需要更新的字段");
  sets.push("updated_at = ?");
  values.push(now(), keyId, userId);
  await execute(`UPDATE user_api_keys SET ${sets.join(", ")} WHERE id = ? AND user_id = ? AND deleted_at IS NULL`, values);
  return (await getUserKey(userId, keyId))!;
}

/** 换 Key：版本 +1、密文覆盖，旧密文立即失效 */
export async function rotateUserKey(userId: number, keyId: string, plainKey: string): Promise<UserKeyRecord> {
  const key = await getUserKey(userId, keyId);
  if (!key) throw new ApiError(404, "byok_key_not_found", "密钥不存在");
  const version = key.api_key_version + 1;
  const cipher = encryptByokSecret(plainKey, byokAad(keyId, version));
  await execute(
    `UPDATE user_api_keys SET api_key_cipher = ?, api_key_hint = ?, api_key_version = ?, updated_at = ?,
       last_test_at = NULL, last_test_ok = NULL, last_error = NULL
     WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
    [cipher, byokHint(plainKey), version, now(), keyId, userId],
  );
  return (await getUserKey(userId, keyId))!;
}

/** 删除：软删除并清空密文；默认 Key 顺延到最近一个 */
export async function deleteUserKey(userId: number, keyId: string): Promise<void> {
  const key = await getUserKey(userId, keyId);
  if (!key) throw new ApiError(404, "byok_key_not_found", "密钥不存在");
  await transaction(async (tx) => {
    await tx.execute(
      `UPDATE user_api_keys SET api_key_cipher = NULL, deleted_at = ?, is_default = 0, updated_at = ?
       WHERE id = ? AND user_id = ?`,
      [now(), now(), keyId, userId],
    );
    if (key.is_default) {
      const next = await tx.queryOne<{ id: string }>(
        `SELECT id FROM user_api_keys WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
        [userId],
      );
      if (next) await promoteDefault(tx, userId, next.id);
    }
  });
}

/** 取用密钥：指定 id 或该用户的默认 Key */
export async function resolveUserKey(userId: number, keyId: string | null): Promise<UserKeyRecord> {
  if (keyId) {
    const key = await getUserKey(userId, keyId);
    if (!key) throw new ApiError(404, "byok_key_not_found", "密钥不存在或已删除");
    return key;
  }
  const fallback = await queryOne<UserKeyRecord>(
    `SELECT * FROM user_api_keys WHERE user_id = ? AND is_default = 1 AND deleted_at IS NULL LIMIT 1`,
    [userId],
  );
  if (!fallback) throw new ApiError(400, "byok_no_default_key", "还没有设置默认密钥，请先在「我的密钥」中添加");
  return fallback;
}

export function decryptUserKey(key: UserKeyRecord): string {
  if (!key.api_key_cipher) {
    throw new ApiError(400, "byok_key_missing", "该密钥没有可用的凭据，请重新保存");
  }
  return decryptByokSecret(key.api_key_cipher, byokAad(key.id, key.api_key_version));
}

export async function recordKeyCall(userId: number, keyId: string, ok: boolean): Promise<void> {
  await execute(
    `UPDATE user_api_keys SET last_used_at = ?, last_call_status = ?, call_count = call_count + 1,
       fail_count = fail_count + ?, updated_at = ?
     WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
    [now(), ok ? "success" : "failed", ok ? 0 : 1, now(), keyId, userId],
  );
}

export async function recordKeyTest(userId: number, keyId: string, ok: boolean, error: string | null): Promise<void> {
  await execute(
    `UPDATE user_api_keys SET last_test_at = ?, last_test_ok = ?, last_error = ?, updated_at = ?
     WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
    [now(), ok ? 1 : 0, error ? error.slice(0, 300) : null, now(), keyId, userId],
  );
}

/** 最近调用记录（只含用量与状态，不含任何密钥内容） */
export async function keyUsage(
  userId: number,
  keyId: string,
  limit: number,
): Promise<Array<{
  id: number;
  model: string;
  endpoint: string;
  status: string;
  prompt_tokens: number;
  completion_tokens: number;
  gateway_request_id: string | null;
  error: string | null;
  created_at: number;
}>> {
  return queryAll(
    `SELECT id, model, endpoint, status, prompt_tokens, completion_tokens, gateway_request_id, error, created_at
     FROM usage_records
     WHERE user_id = ? AND byok_key_id = ? AND key_source = 'byok'
     ORDER BY id DESC LIMIT ?`,
    [userId, keyId, limit],
  );
}

/* ------------------------------ 渠道模型映射 ------------------------------ */

export async function listKeyModels(keyId: string): Promise<KeyModelRecord[]> {
  return queryAll<KeyModelRecord>(
    `SELECT * FROM user_key_models WHERE key_id = ? ORDER BY model_id`,
    [keyId],
  );
}

/** 整体替换某渠道的模型映射；删除的模型即视为禁用，不再回退平台映射 */
export async function replaceKeyModels(
  userId: number,
  keyId: string,
  models: Array<{ modelId: string; providerModel: string; enabled: boolean; modelSource?: "catalog" | "custom" }>,
): Promise<KeyModelRecord[]> {
  const key = await getUserKey(userId, keyId);
  if (!key) throw new ApiError(404, "byok_key_not_found", "渠道不存在");

  const seen = new Set<string>();
  const clean = models.filter((item) => {
    if (!item.modelId || seen.has(item.modelId)) return false;
    seen.add(item.modelId);
    return true;
  });

  await transaction(async (tx) => {
    await tx.execute(`DELETE FROM user_key_models WHERE key_id = ?`, [keyId]);
    const ts = now();
    for (const item of clean) {
      await tx.execute(
        `INSERT INTO user_key_models (key_id, model_id, provider_model, model_source, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          keyId,
          item.modelId,
          item.providerModel,
          item.modelSource === "custom" ? "custom" : "catalog",
          item.enabled ? 1 : 0,
          ts,
          ts,
        ],
      );
    }
    // 只要用户主动保存过一次模型列表，就不再自动补齐
    await tx.execute(`UPDATE user_api_keys SET models_migrated_at = ?, updated_at = ? WHERE id = ?`, [ts, ts, keyId]);
  });
  return listKeyModels(keyId);
}

/** 单条可用映射：调用时必须命中，不做平台映射回退 */
export async function resolveKeyModel(keyId: string, modelId: string): Promise<KeyModelRecord | null> {
  return (
    (await queryOne<KeyModelRecord>(
      `SELECT * FROM user_key_models WHERE key_id = ? AND model_id = ? AND enabled = 1`,
      [keyId, modelId],
    )) ?? null
  );
}

/**
 * 兼容迁移：P1-2 的旧 Key 没有模型表，首次启动/首次读取时从平台同 Provider 映射补齐一次。
 * 用 models_migrated_at 做标记：即使用户后来删空，也不会再次自动补回。
 */
export async function migrateLegacyKeyModels(keyId: string, provider: string): Promise<number> {
  const key = await queryOne<{ models_migrated_at: number | null }>(
    `SELECT models_migrated_at FROM user_api_keys WHERE id = ? AND deleted_at IS NULL`,
    [keyId],
  );
  if (!key || key.models_migrated_at !== null) return 0;

  const rows = await queryAll<{ model_id: string; provider_model: string }>(
    `SELECT cm.model_id, cm.provider_model FROM channel_models cm
     JOIN channels c ON c.id = cm.channel_id
     WHERE c.provider_type = ?
     ORDER BY (c.status = 'enabled') DESC, cm.enabled DESC, cm.id ASC`,
    [provider],
  );
  const deduped = new Map<string, string>();
  for (const row of rows) {
    if (!deduped.has(row.model_id)) deduped.set(row.model_id, row.provider_model);
  }

  await transaction(async (tx) => {
    const ts = now();
    for (const [modelId, providerModel] of deduped) {
      await tx.execute(
        `INSERT INTO user_key_models (key_id, model_id, provider_model, model_source, enabled, created_at, updated_at)
         VALUES (?, ?, ?, 'catalog', 1, ?, ?)
         ON CONFLICT(key_id, model_id) DO NOTHING`,
        [keyId, modelId, providerModel, ts, ts],
      );
    }
    await tx.execute(`UPDATE user_api_keys SET models_migrated_at = ?, updated_at = ? WHERE id = ?`, [ts, ts, keyId]);
  });
  return deduped.size;
}
