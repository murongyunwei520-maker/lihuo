import { now, parseJson } from "../../../db.ts";
import { execute, queryAll, queryOne, transaction } from "../../../dal/index.ts";
import { env } from "../../../env.ts";
import { ApiError } from "../../../http/context.ts";

/**
 * BYOK 配额计划与用户有效限额。
 *
 * 数值全部来自 byok_quota_plans / users.byok_quota_overrides；
 * env 只用于 seed 默认计划和全局硬上限，不直接参与每次请求计算。
 */

export interface QuotaLimits {
  qps: number;
  burst: number;
  maxConcurrent: number;
  dailyRequests: number;
  imageDaily: number;
  imageConcurrent: number;
  audioDaily: number;
  audioConcurrent: number;
  streamConcurrent: number;
  streamIdleTimeoutMs: number;
  streamMaxDurationMs: number;
  requestTimeoutMs: number;
  maxChatRequestBytes: number;
  maxImageRequestBytes: number;
  maxAudioRequestBytes: number;
  maxResponseBytes: number;
}

export interface QuotaPlan extends QuotaLimits {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  isDefault: boolean;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface GlobalQuotaLimits {
  qps: number;
  burst: number;
  maxConcurrent: number;
  dailyRequests: number;
  imageDaily: number;
  imageConcurrent: number;
  audioDaily: number;
  audioConcurrent: number;
  streamConcurrent: number;
}

export interface EffectiveQuota {
  plan: QuotaPlan;
  limits: QuotaLimits;
  overrides: Partial<QuotaLimits>;
  /** quotaPlanId 为空时表示使用默认计划 */
  planId: string | null;
}

interface PlanRow {
  id: string;
  name: string;
  description: string;
  enabled: number;
  is_default: number;
  version: number;
  qps: number;
  burst: number;
  max_concurrent: number;
  daily_requests: number;
  image_daily: number;
  image_concurrent: number;
  audio_daily: number;
  audio_concurrent: number;
  stream_concurrent: number;
  stream_idle_timeout_ms: number;
  stream_max_duration_ms: number;
  request_timeout_ms: number;
  max_chat_request_bytes: number;
  max_image_request_bytes: number;
  max_audio_request_bytes: number;
  max_response_bytes: number;
  created_at: number;
  updated_at: number;
}

const LIMIT_FIELDS: Array<[keyof QuotaLimits, keyof PlanRow]> = [
  ["qps", "qps"],
  ["burst", "burst"],
  ["maxConcurrent", "max_concurrent"],
  ["dailyRequests", "daily_requests"],
  ["imageDaily", "image_daily"],
  ["imageConcurrent", "image_concurrent"],
  ["audioDaily", "audio_daily"],
  ["audioConcurrent", "audio_concurrent"],
  ["streamConcurrent", "stream_concurrent"],
  ["streamIdleTimeoutMs", "stream_idle_timeout_ms"],
  ["streamMaxDurationMs", "stream_max_duration_ms"],
  ["requestTimeoutMs", "request_timeout_ms"],
  ["maxChatRequestBytes", "max_chat_request_bytes"],
  ["maxImageRequestBytes", "max_image_request_bytes"],
  ["maxAudioRequestBytes", "max_audio_request_bytes"],
  ["maxResponseBytes", "max_response_bytes"],
];

export const QUOTA_LIMIT_KEYS = LIMIT_FIELDS.map(([key]) => key);

function planFromRow(row: PlanRow): QuotaPlan {
  const limits = {} as QuotaLimits;
  for (const [key, column] of LIMIT_FIELDS) limits[key] = Number(row[column]);
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    enabled: Boolean(row.enabled),
    isDefault: Boolean(row.is_default),
    version: row.version,
    ...limits,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function planView(plan: QuotaPlan) {
  return {
    id: plan.id,
    name: plan.name,
    description: plan.description,
    enabled: plan.enabled,
    isDefault: plan.isDefault,
    version: plan.version,
    qps: plan.qps,
    burst: plan.burst,
    maxConcurrent: plan.maxConcurrent,
    dailyRequests: plan.dailyRequests,
    imageDaily: plan.imageDaily,
    imageConcurrent: plan.imageConcurrent,
    audioDaily: plan.audioDaily,
    audioConcurrent: plan.audioConcurrent,
    streamConcurrent: plan.streamConcurrent,
    streamIdleTimeoutMs: plan.streamIdleTimeoutMs,
    streamMaxDurationMs: plan.streamMaxDurationMs,
    requestTimeoutMs: plan.requestTimeoutMs,
    maxChatRequestBytes: plan.maxChatRequestBytes,
    maxImageRequestBytes: plan.maxImageRequestBytes,
    maxAudioRequestBytes: plan.maxAudioRequestBytes,
    maxResponseBytes: plan.maxResponseBytes,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  };
}

export async function listQuotaPlans(includeDisabled = true): Promise<QuotaPlan[]> {
  const rows = await queryAll<PlanRow>(
    `SELECT * FROM byok_quota_plans ${includeDisabled ? "" : "WHERE enabled = 1"} ORDER BY is_default DESC, created_at ASC`,
  );
  return rows.map(planFromRow);
}

export async function getQuotaPlan(id: string): Promise<QuotaPlan | null> {
  const row = await queryOne<PlanRow>(`SELECT * FROM byok_quota_plans WHERE id = ?`, [id]);
  return row ? planFromRow(row) : null;
}

export async function getDefaultQuotaPlan(): Promise<QuotaPlan | null> {
  const row = await queryOne<PlanRow>(`SELECT * FROM byok_quota_plans WHERE is_default = 1 AND enabled = 1 LIMIT 1`);
  return row ? planFromRow(row) : null;
}

/** 允许 -1 表示「不限制」的计数字段 */
const COUNT_LIMIT_KEYS: Array<keyof QuotaLimits> = [
  "qps",
  "burst",
  "maxConcurrent",
  "dailyRequests",
  "imageDaily",
  "imageConcurrent",
  "audioDaily",
  "audioConcurrent",
  "streamConcurrent",
];

const UNLIMITED = Number.MAX_SAFE_INTEGER;

function validateLimitValue(field: keyof QuotaLimits, value: number): number {
  if (!Number.isInteger(value) || value < -1) {
    throw new ApiError(400, "invalid_quota_value", `${field} 必须是 >= -1 的整数`);
  }
  if (!COUNT_LIMIT_KEYS.includes(field) && value < 1) {
    throw new ApiError(400, "invalid_quota_value", `${field} 必须 >= 1`);
  }
  if ((field === "qps" || field === "burst") && value === 0) {
    throw new ApiError(400, "invalid_quota_value", `${field} 必须 >= 1，或使用 -1 表示不限制`);
  }
  return value;
}

/**
 * 把 -1（不限制）换成有限的大数再交给存储层：
 * Lua 里 `count >= -1` 会恒真，直接传 -1 会把「不限制」误判成「一律拒绝」。
 */
export function toStoreLimits<T extends object>(limits: T): T {
  const out = { ...limits } as Record<string, unknown>;
  for (const key of COUNT_LIMIT_KEYS) {
    const value = out[key];
    if (typeof value === "number" && value < 0) out[key] = UNLIMITED;
  }
  return out as T;
}

function assertWithinGlobal(field: keyof QuotaLimits, value: number): void {
  const cap = Number(env.byokQuota.global[field as keyof GlobalQuotaLimits] ?? -1);
  if (cap >= 0 && value > cap) {
    throw new ApiError(400, "quota_exceeds_global", `${field} 不能超过全局硬上限 ${cap}`);
  }
}

function capToGlobal(field: keyof QuotaLimits, value: number, global: GlobalQuotaLimits): number {
  const cap = Number(global[field as keyof GlobalQuotaLimits] ?? -1);
  if (cap < 0) return value;
  if (value < 0 || value > cap) return cap;
  return value;
}

function limitsFromPlan(plan: QuotaPlan): QuotaLimits {
  const limits = {} as QuotaLimits;
  for (const [key] of LIMIT_FIELDS) limits[key] = plan[key];
  return limits;
}

export async function resolveEffectiveQuota(userId: number): Promise<EffectiveQuota | null> {
  const user = await queryOne<{ byok_quota_plan_id: string | null; byok_quota_overrides: string | null }>(
    `SELECT byok_quota_plan_id, byok_quota_overrides FROM users WHERE id = ? AND deleted_at IS NULL`,
    [userId],
  );
  if (!user) return null;

  const assigned = user.byok_quota_plan_id ? await getQuotaPlan(user.byok_quota_plan_id) : null;
  const plan = assigned && assigned.enabled ? assigned : await getDefaultQuotaPlan();
  if (!plan) throw new ApiError(503, "byok_quota_plan_missing", "BYOK 默认配额计划未配置");

  const rawOverrides = parseJson<Record<string, unknown>>(user.byok_quota_overrides, {});
  const overrides: Partial<QuotaLimits> = {};
  const global = env.byokQuota.global;
  const limits = limitsFromPlan(plan);

  for (const [key] of LIMIT_FIELDS) {
    if (rawOverrides[key] === undefined) continue;
    const value = validateLimitValue(key, Number(rawOverrides[key]));
    overrides[key] = value;
    limits[key] = capToGlobal(key, value, global);
  }
  // 即使没有用户覆盖，也要把计划值限制在全局硬上限内
  for (const [key] of LIMIT_FIELDS) {
    limits[key] = capToGlobal(key, limits[key], global);
  }

  return { plan, limits, overrides, planId: user.byok_quota_plan_id };
}

export async function seedDefaultQuotaPlan(log?: { info: (obj: unknown, msg?: string) => void }): Promise<void> {
  const existing = await getQuotaPlan("byok-default");
  if (existing) return;

  const d = env.byokQuota.default;
  const ts = now();
  await transaction(async (db) => {
    await db.execute(`UPDATE byok_quota_plans SET is_default = 0 WHERE is_default = 1`);
    await db.execute(
      `INSERT INTO byok_quota_plans
         (id, name, description, enabled, is_default, version,
          qps, burst, max_concurrent, daily_requests,
          image_daily, image_concurrent, audio_daily, audio_concurrent,
          stream_concurrent, stream_idle_timeout_ms, stream_max_duration_ms,
          request_timeout_ms, max_chat_request_bytes, max_image_request_bytes,
          max_audio_request_bytes, max_response_bytes, created_at, updated_at)
       VALUES ('byok-default', '默认 BYOK 计划', '系统初始化默认值，可在管理端调整', 1, 1, 1,
         ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        d.qps,
        d.burst,
        d.maxConcurrent,
        d.dailyRequests,
        d.imageDaily,
        d.imageConcurrent,
        d.audioDaily,
        d.audioConcurrent,
        d.streamConcurrent,
        d.streamIdleTimeoutMs,
        d.streamMaxDurationMs,
        d.requestTimeoutMs,
        d.maxChatRequestBytes,
        d.maxImageRequestBytes,
        d.maxAudioRequestBytes,
        d.maxResponseBytes,
        ts,
        ts,
      ],
    );
  });
  log?.info({ planId: "byok-default" }, "已写入 BYOK 默认配额计划");
}

export interface PlanInput extends QuotaLimits {
  id: string;
  name: string;
  description?: string;
  enabled?: boolean;
  isDefault?: boolean;
}

export async function createQuotaPlan(input: PlanInput): Promise<QuotaPlan> {
  if (!/^[a-zA-Z0-9_-]{2,64}$/.test(input.id)) {
    throw new ApiError(400, "invalid_plan_id", "计划 ID 只能包含字母、数字、下划线和短横线（2–64 位）");
  }
  if (await getQuotaPlan(input.id)) throw new ApiError(409, "quota_plan_exists", "计划 ID 已存在");
  if (input.isDefault && input.enabled === false) {
    throw new ApiError(400, "default_plan_must_be_enabled", "默认计划必须启用");
  }
  const values: number[] = [];
  for (const [key] of LIMIT_FIELDS) {
    const value = validateLimitValue(key, input[key]);
    assertWithinGlobal(key, value);
    values.push(value);
  }
  const ts = now();
  await transaction(async (db) => {
    if (input.isDefault) await db.execute(`UPDATE byok_quota_plans SET is_default = 0 WHERE is_default = 1`);
    await db.execute(
      `INSERT INTO byok_quota_plans
         (id, name, description, enabled, is_default, version,
          qps, burst, max_concurrent, daily_requests,
          image_daily, image_concurrent, audio_daily, audio_concurrent,
          stream_concurrent, stream_idle_timeout_ms, stream_max_duration_ms,
          request_timeout_ms, max_chat_request_bytes, max_image_request_bytes,
          max_audio_request_bytes, max_response_bytes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [input.id, input.name, input.description ?? "", input.enabled === false ? 0 : 1, input.isDefault ? 1 : 0, ...values, ts, ts],
    );
  });
  return (await getQuotaPlan(input.id))!;
}

export async function updateQuotaPlan(
  id: string,
  patch: Partial<QuotaLimits> & { name?: string; description?: string; enabled?: boolean; isDefault?: boolean },
): Promise<QuotaPlan> {
  const existing = await getQuotaPlan(id);
  if (!existing) throw new ApiError(404, "quota_plan_not_found", "配额计划不存在");
  if (existing.isDefault && patch.enabled === false) {
    throw new ApiError(400, "default_plan_must_be_enabled", "默认计划不能停用，请先设置其他计划为默认");
  }
  if (existing.isDefault && patch.isDefault === false) {
    throw new ApiError(400, "default_plan_undeletable", "默认计划不能取消默认，请先把其他计划设为默认");
  }

  const sets: string[] = [];
  const values: unknown[] = [];
  if (patch.name !== undefined) {
    sets.push("name = ?");
    values.push(String(patch.name).trim().slice(0, 80));
  }
  if (patch.description !== undefined) {
    sets.push("description = ?");
    values.push(String(patch.description).slice(0, 300));
  }
  if (patch.enabled !== undefined) {
    sets.push("enabled = ?");
    values.push(patch.enabled ? 1 : 0);
  }
  if (patch.isDefault !== undefined) {
    if (patch.isDefault) await execute(`UPDATE byok_quota_plans SET is_default = 0 WHERE is_default = 1`);
    sets.push("is_default = ?");
    values.push(patch.isDefault ? 1 : 0);
  }
  for (const [key, column] of LIMIT_FIELDS) {
    if (patch[key] === undefined) continue;
    const value = validateLimitValue(key, Number(patch[key]));
    assertWithinGlobal(key, value);
    sets.push(`${column} = ?`);
    values.push(value);
  }
  if (!sets.length) throw new ApiError(400, "no_changes", "没有需要更新的字段");
  sets.push("version = version + 1", "updated_at = ?");
  values.push(now(), id);
  await execute(`UPDATE byok_quota_plans SET ${sets.join(", ")} WHERE id = ?`, values);
  return (await getQuotaPlan(id))!;
}

export async function deleteQuotaPlan(id: string): Promise<void> {
  const plan = await getQuotaPlan(id);
  if (!plan) throw new ApiError(404, "quota_plan_not_found", "配额计划不存在");
  if (plan.isDefault) throw new ApiError(400, "default_plan_undeletable", "默认计划不能删除，请先设置其他计划为默认");
  const refs = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM users WHERE byok_quota_plan_id = ?`, [id]);
  if (Number(refs?.n ?? 0) > 0) {
    throw new ApiError(409, "quota_plan_in_use", `仍有 ${refs?.n} 个用户使用该计划，请先解除绑定`);
  }
  await execute(`DELETE FROM byok_quota_plans WHERE id = ?`, [id]);
}

export async function assignUserQuota(
  userId: number,
  planId: string | null,
  overrides: Partial<QuotaLimits>,
): Promise<EffectiveQuota> {
  const user = await queryOne<{ id: number }>(`SELECT id FROM users WHERE id = ? AND deleted_at IS NULL`, [userId]);
  if (!user) throw new ApiError(404, "user_not_found", "用户不存在");
  if (planId) {
    const plan = await getQuotaPlan(planId);
    if (!plan) throw new ApiError(404, "quota_plan_not_found", "配额计划不存在");
    if (!plan.enabled) throw new ApiError(400, "quota_plan_disabled", "配额计划已停用");
  }
  for (const [key] of LIMIT_FIELDS) {
    if (overrides[key] === undefined) continue;
    const value = validateLimitValue(key, Number(overrides[key]));
    assertWithinGlobal(key, value);
  }
  await execute(
    `UPDATE users SET byok_quota_plan_id = ?, byok_quota_overrides = ?, updated_at = ? WHERE id = ?`,
    [planId, JSON.stringify(overrides), now(), userId],
  );
  const effective = await resolveEffectiveQuota(userId);
  if (!effective) throw new ApiError(404, "user_not_found", "用户不存在");
  return effective;
}

export async function userQuotaAssignment(userId: number): Promise<{
  planId: string | null;
  overrides: Partial<QuotaLimits>;
  effective: EffectiveQuota;
} | null> {
  const effective = await resolveEffectiveQuota(userId);
  if (!effective) return null;
  return { planId: effective.planId, overrides: effective.overrides, effective };
}
