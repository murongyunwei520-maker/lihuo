/**
 * 渠道能力判定（Phase 5.3H 建立，Phase 5.3I 区分「声明」与「验证」）。
 *
 * 幂等创建的立场：
 *   - **默认不认为支持**。判断错误的代价是重复创建上游任务、双倍扣费；
 *   - `declared` 只是渠道配置里的声明，不能当作上游行为保证；
 *   - 只有在 `provider_capability_verifications` 里留下证据的 `verified`，
 *     才允许在「结果未知」时自动重放创建请求。
 *
 * 依赖约束：本文件只依赖 env 与 DAL，不 import 任何适配器 —— 适配器要 import 它，
 * 反向依赖会形成循环。
 */

import { env } from "../../env.ts";
import { now } from "../../db.ts";
import { execute, queryOne } from "../../dal/index.ts";
import { newId } from "../session.ts";

export type CapabilityLevel = "verified" | "declared" | "unsupported" | "unknown";

export const VIDEO_IDEMPOTENT_CREATE = "video_idempotent_create";

function parseOptions(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** 配置层面是否声明支持幂等创建（决定「要不要发 Idempotency-Key」） */
export function videoIdempotentCreate(channel: { provider_options: string }): boolean {
  const options = parseOptions(channel.provider_options);
  if (typeof options.videoIdempotentCreate === "boolean") return options.videoIdempotentCreate;
  return env.video.idempotentCreate;
}

export interface VerificationRow {
  id: string;
  channel_id: string;
  provider_type: string;
  capability: string;
  status: "verified" | "failed";
  evidence: string;
  note: string | null;
  verified_by: number | null;
  verified_at: number;
  created_at: number;
}

/** 某渠道某能力的最新验证记录（按时间取最后一条） */
export async function latestVerification(
  channelId: string,
  capability: string,
): Promise<VerificationRow | undefined> {
  return queryOne<VerificationRow>(
    `SELECT * FROM provider_capability_verifications
      WHERE channel_id = ? AND capability = ?
      ORDER BY verified_at DESC, created_at DESC LIMIT 1`,
    [channelId, capability],
  );
}

/**
 * 解析渠道能力等级。
 *
 * 优先级（从高到低）：显式关闭 > 验证结论 > 配置声明 > 未验证。
 * 「验证失败」会覆盖配置声明 —— 既然实测不幂等，就不能再自动重放。
 */
export async function capabilityLevel(
  channel: { id: string; provider_options: string },
  capability: string = VIDEO_IDEMPOTENT_CREATE,
): Promise<CapabilityLevel> {
  const options = parseOptions(channel.provider_options);
  const declared = options.videoIdempotentCreate;
  if (declared === false) return "unsupported";

  const latest = await latestVerification(channel.id, capability);
  if (latest?.status === "verified") return "verified";
  if (latest?.status === "failed") return "unsupported";

  if (declared === true || env.video.idempotentCreate) return "declared";
  return "unknown";
}

/**
 * 记录一次人工验证。
 *
 * 这里刻意不做「自动验证」：验证需要真实调用上游，未经授权不能发起可能收费的请求。
 * 管理员在确认上游「同一幂等键返回同一任务 ID」后，把证据写进记录。
 */
export async function recordVerification(input: {
  channelId: string;
  providerType: string;
  capability?: string;
  status: "verified" | "failed";
  evidence: string;
  note?: string | null;
  operatorId: number | null;
}): Promise<string> {
  const id = `cap_${newId()}`;
  const ts = now();
  await execute(
    `INSERT INTO provider_capability_verifications
       (id, channel_id, provider_type, capability, status, evidence, note, verified_by, verified_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.channelId,
      input.providerType,
      input.capability ?? VIDEO_IDEMPOTENT_CREATE,
      input.status,
      input.evidence.slice(0, 4000),
      input.note ? input.note.slice(0, 500) : null,
      input.operatorId ?? null,
      ts,
      ts,
    ],
  );
  return id;
}

export interface ReplayEligibility {
  allowed: boolean;
  /** 各候选渠道的能力等级，用于审计与报告 */
  channels: Array<{ channelId: string; level: CapabilityLevel }>;
  reason: string;
}

/**
 * 是否允许对这批候选渠道做「幂等重放」。
 *
 * 必须在**所有**可用视频渠道都是 verified 时才允许：重放时选路可能换渠道，
 * 只要有一家不去重，重放就会真的创建出第二个任务。
 */
export async function replayEligibility(
  candidates: Array<{ id: string; provider_options: string }>,
): Promise<ReplayEligibility> {
  if (candidates.length === 0) {
    return { allowed: false, channels: [], reason: "no_channel" };
  }
  const levels: Array<{ channelId: string; level: CapabilityLevel }> = [];
  for (const channel of candidates) {
    levels.push({ channelId: channel.id, level: await capabilityLevel(channel) });
  }
  const notVerified = levels.filter((item) => item.level !== "verified");
  if (notVerified.length > 0) {
    return {
      allowed: false,
      channels: levels,
      reason: `channels_not_verified:${notVerified.map((item) => `${item.channelId}=${item.level}`).join(",")}`,
    };
  }
  return { allowed: true, channels: levels, reason: "all_verified" };
}
