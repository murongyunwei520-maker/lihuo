import { createHash, randomUUID } from "node:crypto";

import { now } from "../../../db.ts";
import { execute, queryAll, queryOne } from "../../../dal/index.ts";
import { env } from "../../../env.ts";
import { ApiError } from "../../../http/context.ts";
import type { QuotaCategory } from "./store.ts";
import { getQuotaStore, quotaDay, quotaResetAt, type DailyCounts, type UsageSnapshot } from "./store.ts";
import { resolveEffectiveQuota, toStoreLimits, type EffectiveQuota, type QuotaLimits } from "./plans.ts";

/**
 * BYOK 配额服务：准入、释放、日用量账本/镜像、用户可见快照。
 *
 * 设计约定：
 * - Redis 是实时计数权威；byok_quota_admissions 是持久化 WAL；
 * - 账本写入失败则不接受请求（503），避免“已计入但无法恢复”；
 * - 日聚合由后台 worker 绝对值 upsert，重复执行不重复入账；
 * - 不记录 Key、Prompt、请求体、响应体。
 */

export interface ByokAdmission {
  leaseId: string;
  limits: QuotaLimits;
  resetAt: number;
  release(): Promise<void>;
  heartbeat(): Promise<void>;
}

export interface AdmitByokInput {
  userId: number;
  category: QuotaCategory;
  endpoint: string;
  modelId: string;
  modelSource: "platform" | "user";
  requestId: string;
  idempotencyKey?: string | null;
  contentLength?: number | null;
}

function hashIdempotency(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function requestLimit(category: QuotaCategory, limits: QuotaLimits): number {
  if (category === "image") return limits.maxImageRequestBytes;
  if (category === "audio") return limits.maxAudioRequestBytes;
  return limits.maxChatRequestBytes;
}

function quotaError(result: {
  dimension: string;
  limit: number;
  observed: number;
  retryAfter: number;
  resetAt: number;
}): ApiError {
  const message =
    result.dimension === "qps" || result.dimension === "global_qps"
      ? "请求过于频繁，请稍后重试"
      : result.dimension.includes("daily")
        ? "今日 BYOK 配额已用完"
        : result.dimension.includes("concurrent")
          ? "当前 BYOK 并发请求过多"
          : "BYOK 资源配额已用完";
  return new ApiError(429, "byok_quota_exceeded", message, {
    dimension: result.dimension,
    limit: result.limit,
    observed: result.observed,
    retryAfterSeconds: Math.max(1, Math.ceil(result.retryAfter)),
    resetAt: result.resetAt,
  });
}

async function recordQuotaEvent(input: {
  requestId: string;
  userId: number;
  dimension: string;
  outcome: "rejected" | "timeout" | "allowed" | "released";
  limit?: number;
  observed?: number;
  endpoint: string;
  modelId: string;
  modelSource: string;
  retryAfter?: number;
}): Promise<void> {
  try {
    await execute(
      `INSERT INTO byok_quota_events
         (request_id, user_id, dimension, outcome, limit_value, observed, endpoint, model_id, model_source, retry_after, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.requestId,
        input.userId,
        input.dimension,
        input.outcome,
        input.limit ?? null,
        input.observed ?? null,
        input.endpoint,
        input.modelId,
        input.modelSource,
        input.retryAfter ?? null,
        now(),
      ],
    );
  } catch {
    // 事件记录失败不影响主流程
  }
}

async function recordAdmission(input: {
  requestId: string;
  userId: number;
  day: number;
  category: QuotaCategory;
  idempotencyHash: string | null;
}): Promise<void> {
  // ON CONFLICT DO NOTHING 在 SQLite(>=3.24) 与 PostgreSQL 上等价于 INSERT OR IGNORE
  const inserted = await execute(
    `INSERT INTO byok_quota_admissions
       (request_id, user_id, day, category, idempotency_key_hash, counted, created_at, mirrored_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, NULL)
     ON CONFLICT DO NOTHING`,
    [input.requestId, input.userId, input.day, input.category, input.idempotencyHash, now()],
  );
  if (inserted.affectedRows === 0) {
    // Redis 已做一次幂等检查；DB 冲突通常意味着 Redis 丢失后重复请求
    throw new ApiError(409, "duplicate_request", "该请求已处理过（重复的 Idempotency-Key）");
  }
}

async function assertIdempotencyNotUsed(userId: number, idempotencyHash: string | null): Promise<void> {
  if (!idempotencyHash) return;
  const row = await queryOne<{ request_id: string }>(
    `SELECT request_id FROM byok_quota_admissions WHERE user_id = ? AND idempotency_key_hash = ? LIMIT 1`,
    [userId, idempotencyHash],
  );
  if (row) throw new ApiError(409, "duplicate_request", "该请求已处理过（重复的 Idempotency-Key）");
}

export async function admitByok(input: AdmitByokInput): Promise<ByokAdmission> {
  const effective = await resolveEffectiveQuota(input.userId);
  if (!effective) throw new ApiError(401, "unauthenticated", "用户不存在或已删除");

  if (!env.byokQuota.enforce) {
    return {
      leaseId: "shadow",
      limits: effective.limits,
      resetAt: quotaResetAt(),
      release: async () => undefined,
      heartbeat: async () => undefined,
    };
  }

  if (input.contentLength !== null && input.contentLength !== undefined) {
    const limit = requestLimit(input.category, effective.limits);
    if (limit >= 0 && input.contentLength > limit) {
      throw new ApiError(413, "byok_payload_too_large", "BYOK 请求体超过当前计划上限", {
        limit,
        observed: input.contentLength,
      });
    }
  }

  const idempotencyHash = input.idempotencyKey ? hashIdempotency(input.idempotencyKey) : null;
  // Fastify req.id 只在单进程内唯一；加随机后缀保证多实例账本 request_id 不冲突。
  const ledgerRequestId = `${input.requestId}:${randomUUID().slice(0, 8)}`;
  try {
    await assertIdempotencyNotUsed(input.userId, idempotencyHash);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(503, "byok_quota_unavailable", "BYOK 配额账本暂不可用，请稍后重试");
  }

  const day = quotaDay();
  const store = getQuotaStore();
  try {
    await store.ensureDay(input.userId, day, () => loadDailyCounts(input.userId, day));
  } catch {
    throw new ApiError(503, "byok_quota_unavailable", "BYOK 配额服务暂不可用，请稍后重试");
  }

  const leaseId = randomUUID();
  let result;
  try {
    result = await store.admit({
      userId: input.userId,
      day,
      category: input.category,
      // -1 在存储层会误判为「恒超限」，先归一化成有限大数
      limits: toStoreLimits(effective.limits),
      global: toStoreLimits(env.byokQuota.global),
      leaseId,
      requestId: input.requestId,
      idempotencyHash,
      leaseTtlMs:
        input.category === "stream"
          ? Math.max(effective.limits.streamMaxDurationMs, effective.limits.requestTimeoutMs) + 60_000
          : effective.limits.requestTimeoutMs + 30_000,
    });
  } catch {
    throw new ApiError(503, "byok_quota_unavailable", "BYOK 配额服务暂不可用，请稍后重试");
  }

  if (!result.allowed) {
    if ("duplicate" in result && result.duplicate) {
      throw new ApiError(409, "duplicate_request", "该请求已处理过（重复的 Idempotency-Key）");
    }
    const error = quotaError(result);
    await recordQuotaEvent({
      requestId: ledgerRequestId,
      userId: input.userId,
      dimension: result.dimension,
      outcome: "rejected",
      limit: result.limit,
      observed: result.observed,
      endpoint: input.endpoint,
      modelId: input.modelId,
      modelSource: input.modelSource,
      retryAfter: result.retryAfter,
    });
    throw error;
  }

  try {
    await recordAdmission({
      requestId: ledgerRequestId,
      userId: input.userId,
      day,
      category: input.category,
      idempotencyHash,
    });
  } catch (err) {
    await store.release({ userId: input.userId, category: input.category, leaseId }).catch(() => undefined);
    if (err instanceof ApiError) throw err;
    throw new ApiError(503, "byok_quota_unavailable", "BYOK 配额账本暂不可用，请稍后重试");
  }

  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await store.release({ userId: input.userId, category: input.category, leaseId }).catch(() => undefined);
  };

  return {
    leaseId,
    limits: effective.limits,
    resetAt: result.resetAt,
    release,
    heartbeat: () => store.heartbeat({ userId: input.userId, category: input.category, leaseId }),
  };
}

export async function getByokUsage(userId: number): Promise<UsageSnapshot> {
  const day = quotaDay();
  const store = getQuotaStore();
  try {
    // Redis 重启后日 key 可能丢失：读之前先按账本恢复，避免展示成 0 / 被误判为新的一天
    await store.ensureDay(userId, day, () => loadDailyCounts(userId, day));
    return await store.usage(userId, day);
  } catch {
    const counts = await loadDailyCounts(userId, day);
    return { ...counts, concurrent: 0, streams: 0 };
  }
}

export async function loadDailyCounts(userId: number, day: number): Promise<DailyCounts> {
  const rows = await queryAll<{ category: string; n: number }>(
    `SELECT category, COUNT(*) AS n FROM byok_quota_admissions WHERE user_id = ? AND day = ? GROUP BY category`,
    [userId, day],
  );
  if (rows.length) {
    const counts: DailyCounts = { requests: 0, chat: 0, image: 0, audio: 0, stream: 0 };
    for (const row of rows) {
      const n = Number(row.n);
      counts.requests += n;
      if (row.category === "chat") counts.chat += n;
      else if (row.category === "image") counts.image += n;
      else if (row.category === "audio") counts.audio += n;
      else if (row.category === "stream") counts.stream += n;
    }
    return counts;
  }
  const mirror = await queryOne<{
    requests: number;
    chat_requests: number;
    image_requests: number;
    audio_requests: number;
    stream_requests: number;
  }>(`SELECT * FROM byok_quota_usage_daily WHERE user_id = ? AND day = ?`, [userId, day]);
  return mirror
    ? {
        requests: mirror.requests,
        chat: mirror.chat_requests,
        image: mirror.image_requests,
        audio: mirror.audio_requests,
        stream: mirror.stream_requests,
      }
    : { requests: 0, chat: 0, image: 0, audio: 0, stream: 0 };
}

/** 后台镜像：从账本绝对值重算日用量，幂等 upsert；失败留待下一轮重试 */
export async function flushQuotaMirror(limit = 200): Promise<number> {
  const rows = await queryAll<{ id: number; user_id: number; day: number }>(
    `SELECT id, user_id, day FROM byok_quota_admissions WHERE mirrored_at IS NULL ORDER BY id LIMIT ?`,
    [limit],
  );
  if (!rows.length) return 0;

  const groups = new Map<string, { userId: number; day: number; ids: number[] }>();
  for (const row of rows) {
    const key = `${row.user_id}:${row.day}`;
    const group = groups.get(key) ?? { userId: row.user_id, day: row.day, ids: [] };
    group.ids.push(row.id);
    groups.set(key, group);
  }

  let mirrored = 0;
  for (const group of groups.values()) {
    const counts = await loadDailyCounts(group.userId, group.day);
    const ts = now();
    await execute(
      `INSERT INTO byok_quota_usage_daily
         (user_id, day, requests, chat_requests, image_requests, audio_requests, stream_requests, rejected, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT(user_id, day) DO UPDATE SET
         requests = excluded.requests,
         chat_requests = excluded.chat_requests,
         image_requests = excluded.image_requests,
         audio_requests = excluded.audio_requests,
         stream_requests = excluded.stream_requests,
         updated_at = excluded.updated_at`,
      [group.userId, group.day, counts.requests, counts.chat, counts.image, counts.audio, counts.stream, ts],
    );
    const placeholders = group.ids.map(() => "?").join(",");
    const changed = await execute(
      `UPDATE byok_quota_admissions SET mirrored_at = ? WHERE id IN (${placeholders}) AND mirrored_at IS NULL`,
      [ts, ...group.ids],
    );
    mirrored += changed.affectedRows;
  }
  return mirrored;
}

/**
 * 启动预热：Redis 模式下提前建连，避免首个 BYOK 请求撞上连接建立而误判 503。
 * Redis 不可用时不阻塞启动；BYOK 请求会按设计返回 503，平台渠道不受影响。
 */
export async function warmupQuotaStore(log?: {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
}): Promise<void> {
  if (env.byokQuota.driver !== "redis") return;
  try {
    await getQuotaStore().health();
    log?.info({ driver: "redis" }, "BYOK 配额 Redis 已连接");
  } catch (err) {
    log?.warn({ err: (err as Error).message }, "BYOK 配额 Redis 暂不可用，BYOK 请求将返回 503");
  }
}

/** 账本与事件保留 30 天；日聚合长期保留 */
const LEDGER_RETENTION_DAYS = 30;
let lastPruneAt = 0;

export async function pruneQuotaLedger(force = false): Promise<number> {
  // now() 单位是秒；quotaDay 需要毫秒
  const ts = now();
  if (!force && ts - lastPruneAt < 3600) return 0;
  lastPruneAt = ts;
  const cutoffSeconds = ts - LEDGER_RETENTION_DAYS * 86_400;
  const cutoffDay = quotaDay(cutoffSeconds * 1000);
  const cutoffTs = cutoffSeconds;
  const admissions = await execute(`DELETE FROM byok_quota_admissions WHERE day < ?`, [cutoffDay]);
  const events = await execute(`DELETE FROM byok_quota_events WHERE created_at < ?`, [cutoffTs]);
  return admissions.affectedRows + events.affectedRows;
}

let mirrorTimer: NodeJS.Timeout | null = null;
let mirrorRunning = false;

export function startQuotaMirrorWorker(log?: {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
}): void {
  if (mirrorTimer) return;
  const tick = async () => {
    if (mirrorRunning) return;
    mirrorRunning = true;
    try {
      const count = await flushQuotaMirror();
      if (count > 0) log?.info({ count }, "BYOK 日用量已镜像");
      const pruned = await pruneQuotaLedger();
      if (pruned > 0) log?.info({ pruned }, "BYOK 配额账本已清理");
    } catch (err) {
      log?.warn({ err: (err as Error).message }, "BYOK 日用量镜像失败，将重试");
    } finally {
      mirrorRunning = false;
    }
  };
  mirrorTimer = setInterval(() => {
    // tick 自身已捕获全部异常；这里再加一层，杜绝 unhandledRejection
    void tick().catch((err) => log?.warn({ err: (err as Error)?.message ?? String(err) }, "BYOK 镜像循环异常"));
  }, 5000);
  mirrorTimer.unref?.();
  void tick().catch(() => undefined);
}

export function stopQuotaMirrorWorker(): void {
  if (mirrorTimer) clearInterval(mirrorTimer);
  mirrorTimer = null;
  // 允许 stop 后重新 start：上一次 tick 的 finally 可能还没执行
  mirrorRunning = false;
}

export async function getQuotaSnapshot(userId: number): Promise<{
  effective: EffectiveQuota;
  usage: UsageSnapshot;
  resetAt: number;
}> {
  const effective = await resolveEffectiveQuota(userId);
  if (!effective) throw new ApiError(401, "unauthenticated", "用户不存在或已删除");
  return { effective, usage: await getByokUsage(userId), resetAt: quotaResetAt() };
}
