import { now } from "../../db.ts";
import { execute, queryAll } from "../../dal/index.ts";

/**
 * 渠道用量与成本。
 * 售价（分）与上游成本（微分）分开累计，毛利 = 售价 - 成本，两者不做任何换算覆盖。
 */

export function dayOf(ts: number = now()): number {
  return Math.floor(ts / 86400);
}

export interface AttemptUsage {
  channelId: string;
  modelId: string;
  ok: boolean;
  promptTokens?: number;
  completionTokens?: number;
  upstreamCostMicros?: number;
  salesCents?: number;
  latencyMs?: number;
}

export async function recordChannelAttempt(input: AttemptUsage): Promise<void> {
  const ts = now();
  try {
    await execute(
      `INSERT INTO channel_model_usage_daily
         (channel_id, day, model_id, requests, success, failed, prompt_tokens, completion_tokens,
          upstream_cost_micros, sales_cents, latency_sum_ms, latency_samples)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(channel_id, day, model_id) DO UPDATE SET
         requests = channel_model_usage_daily.requests + 1,
         success = channel_model_usage_daily.success + excluded.success,
         failed = channel_model_usage_daily.failed + excluded.failed,
         prompt_tokens = channel_model_usage_daily.prompt_tokens + excluded.prompt_tokens,
         completion_tokens = channel_model_usage_daily.completion_tokens + excluded.completion_tokens,
         upstream_cost_micros = channel_model_usage_daily.upstream_cost_micros + excluded.upstream_cost_micros,
         sales_cents = channel_model_usage_daily.sales_cents + excluded.sales_cents,
         latency_sum_ms = channel_model_usage_daily.latency_sum_ms + excluded.latency_sum_ms,
         latency_samples = channel_model_usage_daily.latency_samples + 1`,
      [
        input.channelId,
        dayOf(ts),
        input.modelId,
        input.ok ? 1 : 0,
        input.ok ? 0 : 1,
        Math.max(0, Math.round(input.promptTokens ?? 0)),
        Math.max(0, Math.round(input.completionTokens ?? 0)),
        Math.max(0, Math.round(input.upstreamCostMicros ?? 0)),
        Math.max(0, Math.round(input.salesCents ?? 0)),
        Math.max(0, Math.round(input.latencyMs ?? 0)),
      ],
    );
  } catch {
    // 统计失败不能影响主链路（账务仍以 usage_records 为准）
  }
}

export interface ChannelUsageRow {
  channelId: string;
  requests: number;
  success: number;
  failed: number;
  promptTokens: number;
  completionTokens: number;
  upstreamCostMicros: number;
  salesCents: number;
  avgLatencyMs: number;
  grossMarginMicros: number;
}

interface RawUsageRow {
  channel_id: string;
  requests: number;
  success: number;
  failed: number;
  prompt_tokens: number;
  completion_tokens: number;
  upstream_cost_micros: number;
  sales_cents: number;
  latency_sum_ms: number;
  latency_samples: number;
}

function shapeUsage(row: RawUsageRow): ChannelUsageRow {
  const samples = Number(row.latency_samples ?? 0);
  return {
    channelId: row.channel_id,
    requests: Number(row.requests ?? 0),
    success: Number(row.success ?? 0),
    failed: Number(row.failed ?? 0),
    promptTokens: Number(row.prompt_tokens ?? 0),
    completionTokens: Number(row.completion_tokens ?? 0),
    upstreamCostMicros: Number(row.upstream_cost_micros ?? 0),
    salesCents: Number(row.sales_cents ?? 0),
    avgLatencyMs: samples ? Math.round(Number(row.latency_sum_ms ?? 0) / samples) : 0,
    grossMarginMicros: Number(row.sales_cents ?? 0) * 1_000_000 - Number(row.upstream_cost_micros ?? 0),
  };
}

export async function channelUsageSummary(channelId: string | null, days: number): Promise<ChannelUsageRow[]> {
  const since = dayOf() - Math.max(1, Math.min(90, days)) + 1;
  const where = channelId ? "WHERE day >= ? AND channel_id = ?" : "WHERE day >= ?";
  const params = channelId ? [since, channelId] : [since];
  const rows = await queryAll<RawUsageRow>(
    `SELECT channel_id, SUM(requests) AS requests, SUM(success) AS success, SUM(failed) AS failed,
            SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens,
            SUM(upstream_cost_micros) AS upstream_cost_micros, SUM(sales_cents) AS sales_cents,
            SUM(latency_sum_ms) AS latency_sum_ms, SUM(latency_samples) AS latency_samples
     FROM channel_model_usage_daily ${where}
     GROUP BY channel_id ORDER BY channel_id`,
    params,
  );
  return rows.map(shapeUsage);
}

export interface ModelUsageRow {
  modelId: string;
  requests: number;
  success: number;
  failed: number;
  promptTokens: number;
  completionTokens: number;
  upstreamCostMicros: number;
  salesCents: number;
}

export async function modelUsageSummary(channelId: string, days: number): Promise<ModelUsageRow[]> {
  const since = dayOf() - Math.max(1, Math.min(90, days)) + 1;
  const rows = await queryAll<{
    model_id: string;
    requests: number;
    success: number;
    failed: number;
    prompt_tokens: number;
    completion_tokens: number;
    upstream_cost_micros: number;
    sales_cents: number;
  }>(
    `SELECT model_id, SUM(requests) AS requests, SUM(success) AS success, SUM(failed) AS failed,
            SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens,
            SUM(upstream_cost_micros) AS upstream_cost_micros, SUM(sales_cents) AS sales_cents
     FROM channel_model_usage_daily WHERE channel_id = ? AND day >= ?
     GROUP BY model_id ORDER BY requests DESC`,
    [channelId, since],
  );
  return rows.map((row) => ({
    modelId: row.model_id,
    requests: Number(row.requests ?? 0),
    success: Number(row.success ?? 0),
    failed: Number(row.failed ?? 0),
    promptTokens: Number(row.prompt_tokens ?? 0),
    completionTokens: Number(row.completion_tokens ?? 0),
    upstreamCostMicros: Number(row.upstream_cost_micros ?? 0),
    salesCents: Number(row.sales_cents ?? 0),
  }));
}

/** 按 token 与单价计算上游成本（微分），四舍五入到整数 */
export function computeUpstreamCostMicros(input: {
  inMicrosPer1k: number;
  outMicrosPer1k: number;
  promptTokens: number;
  completionTokens: number;
}): number {
  return Math.round(
    (input.promptTokens / 1000) * input.inMicrosPer1k + (input.completionTokens / 1000) * input.outMicrosPer1k,
  );
}
