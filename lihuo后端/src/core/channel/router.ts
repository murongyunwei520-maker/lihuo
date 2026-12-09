import { queryAll, queryOne } from "../../dal/index.ts";
import type {
  CandidateEvaluation,
  Capability,
  ChannelModelRecord,
  ChannelRecord,
  HealthStatus,
  Operation,
  RouteSelection,
} from "./types.ts";
import { inflightOf } from "./concurrency.ts";
import { providerSupports } from "./providers/index.ts";

/**
 * 选路：过滤 → 分优先级 → 同层加权随机。
 * 纯排序部分（rankCandidates）单独导出，便于用固定随机源做单测。
 */

export interface RequiredFeatures {
  providers?: readonly ChannelRecord["provider_type"][];
  streaming?: boolean;
  vision?: boolean;
  tools?: boolean;
  video?: boolean;
}

export interface SelectInput {
  modelId: string;
  op: Operation;
  capability: Capability;
  required?: RequiredFeatures;
  pinnedChannelId?: string | null;
  exclude?: Set<string>;
}

export interface SelectResult {
  selection: RouteSelection | null;
  candidates: CandidateEvaluation[];
  /** 该模型是否存在任何绑定（用于判断能否走 legacy 回退） */
  hasBindings: boolean;
}

interface Rankable {
  channelId: string;
  priority: number;
  weight: number;
  health: HealthStatus;
}

function healthRank(status: HealthStatus): number {
  if (status === "healthy" || status === "unknown") return 0;
  if (status === "degraded") return 1;
  return 2;
}

/** 同优先级内按权重抽取；weight<=0 的候选只在该层没有正权重时兜底参与 */
export function rankCandidates<T extends Rankable>(
  items: T[],
  rand: () => number = Math.random,
): { picked: T | null; reason: "priority" | "weighted"; tier: T[] } {
  if (items.length === 0) return { picked: null, reason: "priority", tier: [] };

  const sorted = [...items].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    const rankDiff = healthRank(a.health) - healthRank(b.health);
    if (rankDiff !== 0) return rankDiff;
    return 0;
  });

  const top = sorted[0];
  const tier = sorted.filter((item) => item.priority === top.priority && healthRank(item.health) === healthRank(top.health));
  if (tier.length === 1) return { picked: tier[0], reason: "priority", tier };

  const positive = tier.filter((item) => item.weight > 0);
  const pool = positive.length ? positive : tier;
  const total = pool.reduce((sum, item) => sum + (positive.length ? item.weight : 1), 0);
  let hit = rand() * total;
  for (const item of pool) {
    hit -= positive.length ? item.weight : 1;
    if (hit <= 0) return { picked: item, reason: "weighted", tier };
  }
  return { picked: pool[pool.length - 1], reason: "weighted", tier };
}

function featureMismatch(binding: ChannelModelRecord, required: RequiredFeatures | undefined): string | null {
  if (!required) return null;
  if (required.streaming && !binding.supports_streaming) return "capability_mismatch:streaming";
  if (required.vision && !binding.supports_vision) return "capability_mismatch:vision";
  if (required.tools && !binding.supports_tools) return "capability_mismatch:tools";
  if (required.video && !binding.supports_video) return "capability_mismatch:video";
  return null;
}

export async function selectChannel(input: SelectInput): Promise<SelectResult> {
  const bindings = await queryAll<ChannelModelRecord>(`SELECT * FROM channel_models WHERE model_id = ?`, [input.modelId]);
  if (bindings.length === 0) return { selection: null, candidates: [], hasBindings: false };

  const channels = await queryAll<ChannelRecord>(`SELECT * FROM channels`);
  const byId = new Map(channels.map((channel) => [channel.id, channel]));
  const exclude = input.exclude ?? new Set<string>();
  const pinned = Boolean(input.pinnedChannelId);
  const evaluations: CandidateEvaluation[] = [];
  const eligible: Array<{ channel: ChannelRecord; binding: ChannelModelRecord; priority: number; weight: number; health: HealthStatus }> = [];

  for (const binding of bindings) {
    const channel = byId.get(binding.channel_id);
    const base: CandidateEvaluation = {
      channelId: binding.channel_id,
      channelName: channel?.name ?? "(已删除)",
      providerType: channel?.provider_type ?? "openai",
      providerModel: binding.provider_model,
      priority: channel?.priority ?? 0,
      weight: channel?.weight ?? 0,
      inflight: inflightOf(binding.channel_id),
      eligible: false,
      reason: "",
    };

    if (!channel) {
      evaluations.push({ ...base, reason: "channel_missing" });
      continue;
    }
    if (channel.status !== "enabled") {
      evaluations.push({ ...base, reason: "channel_disabled" });
      continue;
    }
    if (Number(binding.enabled) !== 1) {
      evaluations.push({ ...base, reason: "binding_disabled" });
      continue;
    }
    if (exclude.has(channel.id)) {
      evaluations.push({ ...base, reason: "excluded_after_failure" });
      continue;
    }
    if (input.pinnedChannelId) {
      if (channel.id !== input.pinnedChannelId) {
        evaluations.push({ ...base, reason: "not_pinned" });
        continue;
      }
    }
    if ((input.required?.providers && !input.required.providers.includes(channel.provider_type)) || !providerSupports(channel.provider_type, input.op)) {
      evaluations.push({ ...base, reason: `provider_unsupported:${input.op}` });
      continue;
    }
    if (channel.health_status === "unhealthy" && !pinned) {
      evaluations.push({ ...base, reason: "unhealthy" });
      continue;
    }
    const mismatch = featureMismatch(binding, input.required);
    if (mismatch) {
      evaluations.push({ ...base, reason: mismatch });
      continue;
    }
    // 任务轮询是固定渠道的：不能因为健康抖动或并发满而中断已在跑的任务
    if (!pinned && channel.max_concurrency > 0 && base.inflight >= channel.max_concurrency) {
      evaluations.push({ ...base, reason: "concurrency_full" });
      continue;
    }

    evaluations.push({ ...base, eligible: true, reason: "eligible" });
    eligible.push({
      channel,
      binding,
      priority: channel.priority,
      weight: channel.weight,
      health: channel.health_status,
    });
  }

  if (eligible.length === 0) return { selection: null, candidates: evaluations, hasBindings: true };

  const ranked = rankCandidates(
    eligible.map((item) => ({
      ...item,
      channelId: item.channel.id,
    })),
  );
  if (!ranked.picked) return { selection: null, candidates: evaluations, hasBindings: true };

  const picked = ranked.picked;
  const reason: RouteSelection["reason"] = input.pinnedChannelId
    ? "pinned"
    : ranked.reason === "priority"
      ? "priority"
      : "weighted";

  return {
    selection: { channel: picked.channel, binding: picked.binding, reason, candidates: evaluations },
    candidates: evaluations,
    hasBindings: true,
  };
}

/** 供管理端展示：某个模型在各渠道上的可用性概览 */
export async function channelCountForModel(modelId: string): Promise<number> {
  const row = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM channel_models WHERE model_id = ?`, [modelId]);
  return Number(row?.n ?? 0);
}

/** 可用渠道数：绑定启用 + 渠道启用 + 未被健康检查摘除 */
export async function availableChannelCount(modelId: string): Promise<number> {
  const row = await queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM channel_models cm
     JOIN channels c ON c.id = cm.channel_id
     WHERE cm.model_id = ? AND cm.enabled = 1 AND c.status = 'enabled' AND c.health_status <> 'unhealthy'`,
    [modelId],
  );
  return Number(row?.n ?? 0);
}
