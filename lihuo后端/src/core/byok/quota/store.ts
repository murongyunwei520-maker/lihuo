import { Redis } from "ioredis";

import { env } from "../../../env.ts";
import type { GlobalQuotaLimits, QuotaLimits } from "./plans.ts";

export type QuotaCategory = "chat" | "stream" | "image" | "audio";

export interface DailyCounts {
  requests: number;
  chat: number;
  image: number;
  audio: number;
  stream: number;
}

export interface AdmissionInput {
  userId: number;
  day: number;
  category: QuotaCategory;
  limits: QuotaLimits;
  global: GlobalQuotaLimits;
  leaseId: string;
  requestId: string;
  idempotencyHash: string | null;
  /** 租约 TTL；默认 requestTimeout + 30s */
  leaseTtlMs?: number;
}

export type AdmissionResult =
  | { allowed: true; leaseId: string; resetAt: number }
  | { allowed: false; duplicate: true }
  | {
      allowed: false;
      duplicate?: false;
      dimension: string;
      limit: number;
      observed: number;
      retryAfter: number;
      resetAt: number;
    };

export interface UsageSnapshot extends DailyCounts {
  concurrent: number;
  streams: number;
}

export interface QuotaStore {
  readonly driver: "memory" | "redis";
  admit(input: AdmissionInput): Promise<AdmissionResult>;
  release(input: { userId: number; category: QuotaCategory; leaseId: string }): Promise<void>;
  heartbeat(input: { userId: number; category: QuotaCategory; leaseId: string }): Promise<void>;
  usage(userId: number, day: number): Promise<UsageSnapshot>;
  ensureDay(userId: number, day: number, load: () => Promise<DailyCounts>): Promise<void>;
  health(): Promise<void>;
  close(): Promise<void>;
}

export function quotaDay(nowMs = Date.now()): number {
  const date = new Date(nowMs);
  return date.getUTCFullYear() * 10000 + (date.getUTCMonth() + 1) * 100 + date.getUTCDate();
}

export function quotaResetAt(nowMs = Date.now()): number {
  const date = new Date(nowMs);
  return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1) / 1000);
}

function categoryConcurrentLimits(limits: QuotaLimits, category: QuotaCategory): number {
  if (category === "image") return limits.imageConcurrent;
  if (category === "audio") return limits.audioConcurrent;
  if (category === "stream") return limits.streamConcurrent;
  return limits.maxConcurrent;
}

function globalCategoryDaily(global: GlobalQuotaLimits, category: QuotaCategory): number {
  if (category === "image") return global.imageDaily;
  if (category === "audio") return global.audioDaily;
  if (category === "stream") return global.dailyRequests;
  return global.dailyRequests;
}

function globalCategoryConcurrent(global: GlobalQuotaLimits, category: QuotaCategory): number {
  if (category === "image") return global.imageConcurrent;
  if (category === "audio") return global.audioConcurrent;
  if (category === "stream") return global.streamConcurrent;
  return global.maxConcurrent;
}

function emptyCounts(): DailyCounts {
  return { requests: 0, chat: 0, image: 0, audio: 0, stream: 0 };
}

function addCategory(counts: DailyCounts, category: QuotaCategory): void {
  counts.requests += 1;
  if (category === "chat") counts.chat += 1;
  else if (category === "image") counts.image += 1;
  else if (category === "audio") counts.audio += 1;
  else counts.stream += 1;
}

/* ------------------------------ memory ------------------------------ */

class MemoryQuotaStore implements QuotaStore {
  readonly driver = "memory" as const;
  private readonly buckets = new Map<number, { tokens: number; ts: number }>();
  private globalBucket = { tokens: Number.POSITIVE_INFINITY, ts: 0 };
  private readonly days = new Map<string, DailyCounts>();
  private readonly globalDays = new Map<number, DailyCounts>();
  private readonly leases = new Map<string, Map<string, number>>();
  private readonly idem = new Map<string, number>();

  private pruneLeases(key: string, nowSec: number): void {
    const map = this.leases.get(key);
    if (!map) return;
    for (const [leaseId, expiresAt] of map) if (expiresAt <= nowSec) map.delete(leaseId);
    if (!map.size) this.leases.delete(key);
  }

  private countLeases(key: string, nowSec: number): number {
    this.pruneLeases(key, nowSec);
    return this.leases.get(key)?.size ?? 0;
  }

  private addLease(key: string, leaseId: string, expiresAt: number): void {
    const map = this.leases.get(key) ?? new Map<string, number>();
    map.set(leaseId, expiresAt);
    this.leases.set(key, map);
  }

  private evaluateToken(
    key: number,
    qps: number,
    burst: number,
    nowSec: number,
  ): { ok: boolean; retry: number; tokens: number; ts: number } {
    if (qps < 0) return { ok: true, retry: 0, tokens: Number.POSITIVE_INFINITY, ts: nowSec };
    const current = this.buckets.get(key) ?? { tokens: burst, ts: nowSec };
    const tokens = Math.min(burst, current.tokens + (nowSec - current.ts) * qps);
    if (tokens < 1) {
      return { ok: false, retry: Math.max(1, Math.ceil((1 - tokens) / Math.max(qps, 0.001))), tokens, ts: nowSec };
    }
    return { ok: true, retry: 0, tokens, ts: nowSec };
  }

  private evaluateGlobalToken(
    qps: number,
    burst: number,
    nowSec: number,
  ): { ok: boolean; retry: number; tokens: number; ts: number } {
    if (qps < 0) return { ok: true, retry: 0, tokens: Number.POSITIVE_INFINITY, ts: nowSec };
    if (!Number.isFinite(this.globalBucket.tokens)) {
      this.globalBucket = { tokens: burst, ts: nowSec };
    }
    const tokens = Math.min(burst, this.globalBucket.tokens + (nowSec - this.globalBucket.ts) * qps);
    if (tokens < 1) {
      return { ok: false, retry: Math.max(1, Math.ceil((1 - tokens) / Math.max(qps, 0.001))), tokens, ts: nowSec };
    }
    return { ok: true, retry: 0, tokens, ts: nowSec };
  }

  async admit(input: AdmissionInput): Promise<AdmissionResult> {
    const nowSec = Date.now() / 1000;
    const resetAt = quotaResetAt();
    const dayKey = `${input.userId}:${input.day}`;
    const counts = this.days.get(dayKey) ?? emptyCounts();
    const globalCounts = this.globalDays.get(input.day) ?? emptyCounts();
    const userAllKey = `u:${input.userId}:all`;
    const userCatKey = `u:${input.userId}:${input.category}`;
    const globalAllKey = "g:all";
    const globalCatKey = `g:${input.category}`;

    if (input.idempotencyHash) {
      const key = `${input.userId}:${input.idempotencyHash}`;
      const expiry = this.idem.get(key) ?? 0;
      if (expiry > nowSec) return { allowed: false, duplicate: true };
    }

    const userToken = this.evaluateToken(input.userId, input.limits.qps, input.limits.burst, nowSec);
    if (!userToken.ok) {
      return { allowed: false, dimension: "qps", limit: input.limits.qps, observed: 0, retryAfter: userToken.retry, resetAt };
    }
    const globalToken = this.evaluateGlobalToken(input.global.qps, input.global.burst, nowSec);
    if (!globalToken.ok) {
      return { allowed: false, dimension: "global_qps", limit: input.global.qps, observed: 0, retryAfter: globalToken.retry, resetAt };
    }
    if (input.limits.dailyRequests >= 0 && counts.requests >= input.limits.dailyRequests) {
      return { allowed: false, dimension: "daily_requests", limit: input.limits.dailyRequests, observed: counts.requests, retryAfter: resetAt - Math.floor(nowSec), resetAt };
    }
    const catDaily = input.category === "image" ? input.limits.imageDaily : input.category === "audio" ? input.limits.audioDaily : input.limits.dailyRequests;
    const catUsed = input.category === "image" ? counts.image : input.category === "audio" ? counts.audio : input.category === "stream" ? counts.stream : counts.chat;
    if (catDaily >= 0 && catUsed >= catDaily) {
      return { allowed: false, dimension: `${input.category}_daily`, limit: catDaily, observed: catUsed, retryAfter: resetAt - Math.floor(nowSec), resetAt };
    }
    if (input.global.dailyRequests >= 0 && globalCounts.requests >= input.global.dailyRequests) {
      return { allowed: false, dimension: "global_daily", limit: input.global.dailyRequests, observed: globalCounts.requests, retryAfter: resetAt - Math.floor(nowSec), resetAt };
    }
    const globalCatDaily = globalCategoryDaily(input.global, input.category);
    const globalCatUsed = input.category === "image" ? globalCounts.image : input.category === "audio" ? globalCounts.audio : input.category === "stream" ? globalCounts.stream : globalCounts.chat;
    if (globalCatDaily >= 0 && globalCatUsed >= globalCatDaily) {
      return { allowed: false, dimension: `global_${input.category}_daily`, limit: globalCatDaily, observed: globalCatUsed, retryAfter: resetAt - Math.floor(nowSec), resetAt };
    }
    const userAll = this.countLeases(userAllKey, nowSec);
    if (input.limits.maxConcurrent >= 0 && userAll >= input.limits.maxConcurrent) {
      return { allowed: false, dimension: "concurrent", limit: input.limits.maxConcurrent, observed: userAll, retryAfter: 1, resetAt };
    }
    const userCatLimit = categoryConcurrentLimits(input.limits, input.category);
    const userCat = this.countLeases(userCatKey, nowSec);
    if (userCatLimit >= 0 && userCat >= userCatLimit) {
      return { allowed: false, dimension: `${input.category}_concurrent`, limit: userCatLimit, observed: userCat, retryAfter: 1, resetAt };
    }
    const globalAll = this.countLeases(globalAllKey, nowSec);
    if (input.global.maxConcurrent >= 0 && globalAll >= input.global.maxConcurrent) {
      return { allowed: false, dimension: "global_concurrent", limit: input.global.maxConcurrent, observed: globalAll, retryAfter: 1, resetAt };
    }
    const globalCatLimit = globalCategoryConcurrent(input.global, input.category);
    const globalCat = this.countLeases(globalCatKey, nowSec);
    if (globalCatLimit >= 0 && globalCat >= globalCatLimit) {
      return { allowed: false, dimension: `global_${input.category}_concurrent`, limit: globalCatLimit, observed: globalCat, retryAfter: 1, resetAt };
    }

    this.buckets.set(input.userId, { tokens: userToken.tokens - 1, ts: userToken.ts });
    this.globalBucket = { tokens: globalToken.tokens - 1, ts: globalToken.ts };
    addCategory(counts, input.category);
    addCategory(globalCounts, input.category);
    this.days.set(dayKey, counts);
    this.globalDays.set(input.day, globalCounts);
    const leaseTtl = (input.leaseTtlMs ?? input.limits.requestTimeoutMs + 30_000) / 1000;
    this.addLease(userAllKey, input.leaseId, nowSec + leaseTtl);
    this.addLease(userCatKey, input.leaseId, nowSec + leaseTtl);
    this.addLease(globalAllKey, input.leaseId, nowSec + leaseTtl);
    this.addLease(globalCatKey, input.leaseId, nowSec + leaseTtl);
    if (input.idempotencyHash) this.idem.set(`${input.userId}:${input.idempotencyHash}`, nowSec + 86400);
    return { allowed: true, leaseId: input.leaseId, resetAt };
  }

  async release(input: { userId: number; category: QuotaCategory; leaseId: string }): Promise<void> {
    this.leases.get(`u:${input.userId}:all`)?.delete(input.leaseId);
    this.leases.get(`u:${input.userId}:${input.category}`)?.delete(input.leaseId);
    this.leases.get("g:all")?.delete(input.leaseId);
    this.leases.get(`g:${input.category}`)?.delete(input.leaseId);
  }

  async heartbeat(input: { userId: number; category: QuotaCategory; leaseId: string }): Promise<void> {
    const nowSec = Date.now() / 1000;
    const ttl = 180;
    for (const key of [`u:${input.userId}:all`, `u:${input.userId}:${input.category}`, "g:all", `g:${input.category}`]) {
      this.leases.get(key)?.set(input.leaseId, nowSec + ttl);
    }
  }

  async usage(userId: number, day: number): Promise<UsageSnapshot> {
    const counts = this.days.get(`${userId}:${day}`) ?? emptyCounts();
    return {
      ...counts,
      concurrent: this.countLeases(`u:${userId}:all`, Date.now() / 1000),
      streams: this.countLeases(`u:${userId}:stream`, Date.now() / 1000),
    };
  }

  async ensureDay(): Promise<void> {
    // memory 驱动没有 Redis 丢失问题
  }

  async health(): Promise<void> {
    // 测试驱动永远可用
  }

  async close(): Promise<void> {
    // no-op
  }

  /** 仅测试/诊断用 */
  reset(): void {
    this.buckets.clear();
    this.globalBucket = { tokens: Number.POSITIVE_INFINITY, ts: 0 };
    this.days.clear();
    this.globalDays.clear();
    this.leases.clear();
    this.idem.clear();
  }
}

/* ------------------------------ redis ------------------------------ */

class RedisQuotaStore implements QuotaStore {
  readonly driver = "redis" as const;
  private readonly client: Redis;
  private readonly prefix: string;

  constructor() {
    this.prefix = `${env.byokQuota.keyPrefix}:{byok}`;
    this.client = new Redis(env.byokQuota.redisUrl || "redis://127.0.0.1:6379", {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      connectTimeout: 2000,
      enableReadyCheck: true,
    });
    this.client.on("error", () => {
      // 由 health/admit 捕获并转 503；避免 ioredis 未处理 error 事件
    });
  }

  private async ready(): Promise<void> {
    if (this.client.status === "wait") await this.client.connect();
  }

  private key(name: string): string {
    return `${this.prefix}:${name}`;
  }

  private keys(input: AdmissionInput): string[] {
    const user = input.userId;
    const day = input.day;
    const category = input.category;
    return [
      this.key(`tb:u:${user}`),
      this.key("tb:g"),
      this.key(`day:u:${user}:${day}`),
      this.key(`day:g:${day}`),
      this.key(`lease:u:${user}:all`),
      this.key(`lease:u:${user}:${category}`),
      this.key("lease:g:all"),
      this.key(`lease:g:${category}`),
      this.key(`idem:u:${user}:${input.idempotencyHash ?? "none"}`),
    ];
  }

  async admit(input: AdmissionInput): Promise<AdmissionResult> {
    await this.ready();
    const catDaily = input.category === "image" ? input.limits.imageDaily : input.category === "audio" ? input.limits.audioDaily : input.limits.dailyRequests;
    const globalCatDaily = globalCategoryDaily(input.global, input.category);
    const userCatLimit = categoryConcurrentLimits(input.limits, input.category);
    const globalCatLimit = globalCategoryConcurrent(input.global, input.category);
    const leaseTtlSec = Math.ceil((input.leaseTtlMs ?? input.limits.requestTimeoutMs + 30_000) / 1000);
    const globalLeaseTtlSec = leaseTtlSec + 30;
    const args = [
      input.userId,
      input.category,
      input.day,
      input.limits.qps,
      input.limits.burst,
      input.limits.maxConcurrent,
      input.limits.dailyRequests,
      catDaily,
      userCatLimit,
      input.leaseId,
      leaseTtlSec,
      input.global.qps,
      input.global.burst,
      input.global.maxConcurrent,
      input.global.dailyRequests,
      globalCatDaily,
      globalCatLimit,
      globalLeaseTtlSec,
      input.idempotencyHash ? 1 : 0,
    ];
    const { ADMIT_SCRIPT } = await import("./lua.ts");
    const raw = (await this.client.eval(ADMIT_SCRIPT, 9, ...this.keys(input), ...args)) as unknown[];
    const code = Number(raw?.[0]);
    if (code === 2) return { allowed: false, duplicate: true };
    if (code === 1) return { allowed: true, leaseId: input.leaseId, resetAt: Number(raw?.[2] ?? quotaResetAt()) };
    return {
      allowed: false,
      duplicate: false,
      dimension: String(raw?.[1] ?? "unknown"),
      limit: Number(raw?.[2] ?? 0),
      observed: Number(raw?.[3] ?? 0),
      retryAfter: Number(raw?.[4] ?? 1),
      resetAt: quotaResetAt(),
    };
  }

  async release(input: { userId: number; category: QuotaCategory; leaseId: string }): Promise<void> {
    await this.ready();
    const { RELEASE_SCRIPT } = await import("./lua.ts");
    await this.client.eval(
      RELEASE_SCRIPT,
      4,
      this.key(`lease:u:${input.userId}:all`),
      this.key(`lease:u:${input.userId}:${input.category}`),
      this.key("lease:g:all"),
      this.key(`lease:g:${input.category}`),
      input.leaseId,
    );
  }

  async heartbeat(input: { userId: number; category: QuotaCategory; leaseId: string }): Promise<void> {
    await this.ready();
    const { HEARTBEAT_SCRIPT } = await import("./lua.ts");
    const { env: currentEnv } = await import("../../../env.ts");
    const ttl = Math.ceil((currentEnv.byokQuota.default.streamMaxDurationMs + 180_000) / 1000);
    await this.client.eval(
      HEARTBEAT_SCRIPT,
      4,
      this.key(`lease:u:${input.userId}:all`),
      this.key(`lease:u:${input.userId}:${input.category}`),
      this.key("lease:g:all"),
      this.key(`lease:g:${input.category}`),
      input.leaseId,
      ttl,
      ttl + 30,
    );
  }

  async usage(userId: number, day: number): Promise<UsageSnapshot> {
    await this.ready();
    const raw = (await this.client.hgetall(this.key(`day:u:${userId}:${day}`))) as Record<string, string>;
    const concurrent = Number(await this.client.zcard(this.key(`lease:u:${userId}:all`)));
    const streams = Number(await this.client.zcard(this.key(`lease:u:${userId}:stream`)));
    return {
      requests: Number(raw.total ?? 0),
      chat: Number(raw.chat ?? 0),
      image: Number(raw.image ?? 0),
      audio: Number(raw.audio ?? 0),
      stream: Number(raw.stream ?? 0),
      concurrent,
      streams,
    };
  }

  async ensureDay(userId: number, day: number, load: () => Promise<DailyCounts>): Promise<void> {
    await this.ready();
    const dayKey = this.key(`day:u:${userId}:${day}`);
    if (await this.client.exists(dayKey)) return;
    const lockKey = this.key(`day:init:u:${userId}:${day}`);
    const locked = await this.client.set(lockKey, "1", "EX", 10, "NX");
    if (!locked) {
      for (let i = 0; i < 20; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (await this.client.exists(dayKey)) return;
      }
      throw new Error("BYOK 日计数初始化超时");
    }
    try {
      const counts = await load();
      await this.client
        .multi()
        .hset(dayKey, {
          total: counts.requests,
          chat: counts.chat,
          image: counts.image,
          audio: counts.audio,
          stream: counts.stream,
        })
        .expire(dayKey, 172800)
        .del(lockKey)
        .exec();
    } catch (err) {
      await this.client.del(lockKey);
      throw err;
    }
  }

  async health(): Promise<void> {
    await this.ready();
    await this.client.ping();
  }

  async close(): Promise<void> {
    await this.client.quit().catch(() => undefined);
  }
}

let store: QuotaStore | null = null;

export function getQuotaStore(): QuotaStore {
  if (store) return store;
  store = env.byokQuota.driver === "redis" ? new RedisQuotaStore() : new MemoryQuotaStore();
  return store;
}

export function resetMemoryQuotaStore(): void {
  if (store instanceof MemoryQuotaStore) store.reset();
}
