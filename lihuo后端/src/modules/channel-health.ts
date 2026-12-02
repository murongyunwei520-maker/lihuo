import type { FastifyBaseLogger } from "fastify";

import { now } from "../db.ts";
import { execute, queryAll, queryOne } from "../dal/index.ts";
import { env } from "../env.ts";
import { ApiError } from "../http/context.ts";
import { probeChannel } from "../core/channel/executor.ts";
import type { ChannelModelRecord, ChannelRecord } from "../core/channel/types.ts";

/**
 * 渠道健康检查。
 *
 * 省额度原则：只调用各家的「列模型」接口（不计费），单次 8s 超时，
 * 默认 15 分钟一轮、单渠道最小间隔 5 分钟，且每轮最多检查 5 个渠道。
 */

let timer: NodeJS.Timeout | null = null;
let running = false;
const MAX_PER_TICK = 5;
const RETENTION_SECONDS = 7 * 86400;

export interface HealthResult {
  channelId: string;
  ok: boolean;
  status: number;
  latencyMs: number;
  error: string | null;
  checkedAt: number;
  healthStatus: string;
}

export async function runHealthCheck(channelId: string, options: { force?: boolean } = {}): Promise<HealthResult> {
  const channel = await queryOne<ChannelRecord>(`SELECT * FROM channels WHERE id = ?`, [channelId]);
  if (!channel) throw new ApiError(404, "channel_not_found", "渠道不存在");

  const ts = now();
  if (!options.force && channel.last_health_check_at && ts - channel.last_health_check_at < env.channels.healthMinGapSeconds) {
    throw new ApiError(
      429,
      "health_check_too_frequent",
      `健康检查过于频繁，单渠道最小间隔 ${env.channels.healthMinGapSeconds} 秒（可显式 force）`,
    );
  }

  const binding =
    (await queryOne<ChannelModelRecord>(
      `SELECT * FROM channel_models WHERE channel_id = ? AND enabled = 1 ORDER BY id LIMIT 1`,
      [channelId],
    )) ?? null;

  const probe = await probeChannel(channel, binding, binding?.model_id ?? "probe");

  // 401/403 属于配置性错误，直接摘除；其它错误按连续失败次数升级
  const authFailure = probe.status === 401 || probe.status === 403;
  const failures = probe.ok ? 0 : channel.consecutive_failures + 1;
  const healthStatus = probe.ok
    ? "healthy"
    : authFailure || failures >= env.channels.failureThreshold
      ? "unhealthy"
      : "degraded";

  // 异步化后健康检查可能与更新的检查/流量失败交错：
  // 只在本次检查时间不早于已记录时间时落库，避免迟到的旧结果覆盖新状态。
  await execute(
    `UPDATE channels SET health_status = ?, consecutive_failures = ?, last_health_check_at = ?, last_error = ?, updated_at = ?
     WHERE id = ? AND (last_health_check_at IS NULL OR last_health_check_at <= ?)`,
    [healthStatus, failures, ts, probe.error ? probe.error.slice(0, 300) : null, ts, channelId, ts],
  );
  await execute(
    `INSERT INTO channel_health_checks (channel_id, ok, status_code, latency_ms, error, checked_at) VALUES (?, ?, ?, ?, ?, ?)`,
    [channelId, probe.ok ? 1 : 0, probe.status || null, probe.latencyMs, probe.error ? probe.error.slice(0, 500) : null, ts],
  );

  return {
    channelId,
    ok: probe.ok,
    status: probe.status,
    latencyMs: probe.latencyMs,
    error: probe.error,
    checkedAt: ts,
    healthStatus,
  };
}

async function tick(log: FastifyBaseLogger): Promise<void> {
  const ts = now();
  const channels = await queryAll<ChannelRecord>(
    `SELECT * FROM channels WHERE status = 'enabled' ORDER BY last_health_check_at IS NOT NULL, last_health_check_at LIMIT ?`,
    [MAX_PER_TICK * 4],
  );

  let checked = 0;
  for (const channel of channels) {
    if (checked >= MAX_PER_TICK) break;
    if (channel.last_health_check_at && ts - channel.last_health_check_at < env.channels.healthMinGapSeconds) continue;
    try {
      const result = await runHealthCheck(channel.id, { force: true });
      checked += 1;
      if (!result.ok) log.warn({ channelId: channel.id, status: result.status, error: result.error }, "渠道健康检查失败");
    } catch (err) {
      log.warn({ channelId: channel.id, err: (err as Error).message }, "渠道健康检查异常");
    }
  }

  try {
    await execute(`DELETE FROM channel_health_checks WHERE checked_at < ?`, [ts - RETENTION_SECONDS]);
    // 路由日志保留 30 天，避免无限增长
    await execute(`DELETE FROM route_decisions WHERE created_at < ?`, [ts - 30 * 86400]);
  } catch {
    /* 清理失败不影响主流程 */
  }
}

export function startChannelHealthWorker(log: FastifyBaseLogger): void {
  if (timer) return;
  const intervalMs = Math.max(60, env.channels.healthIntervalSeconds) * 1000;
  // 启动后延迟 30s，避开冷启动与迁移
  const first = setTimeout(() => {
    void tick(log).catch(() => undefined);
  }, 30_000);
  first.unref?.();

  timer = setInterval(() => {
    if (running) return;
    running = true;
    void tick(log)
      .catch((err) => {
        log.warn({ err: (err as Error)?.message ?? String(err) }, "渠道健康检查循环异常");
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref?.();
}

export function stopChannelHealthWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
