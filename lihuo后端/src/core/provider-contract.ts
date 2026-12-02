/**
 * Provider 契约：错误拒绝语义 + 能力矩阵（Phase 5.3J）。
 *
 * 两条硬规则：
 *   1. **没有经过验证的规则，一律按 unknown 处理**。HTTP 状态码、OpenAI 兼容的
 *      `error.type` 都只是线索，不是证据；只有在本表里留下证据并通过验证的规则，
 *      才允许把「4xx」翻译成「未受理 → 可退款」。
 *   2. **Provider 之间不共享规则**。规则按 provider_type 或具体渠道存放，绝不自动
 *      复制；同一个 401 在不同 Provider 下可以有完全不同的语义。
 *
 * 能力矩阵只描述「适配器声明 + 验证记录」，不表示上游真的具备该能力：
 * `verified` 必须来自 `provider_capability_verifications` 的真实证据。
 */

import { env } from "../env.ts";
import { now } from "../db.ts";
import { execute, queryAll, queryOne } from "../dal/index.ts";
import { newId } from "./session.ts";
import { adapterFor } from "./channel/providers/index.ts";
import type { Operation, ProviderType } from "./channel/types.ts";

/* ------------------------------ 错误规则 ------------------------------ */

export type RuleScope = "provider" | "channel";
export type RuleSemantics = "not_accepted" | "unknown";
export type RuleStatus = "unverified" | "verified" | "disabled";

export interface ErrorRuleRow {
  id: string;
  dedupe_key: string;
  scope: RuleScope;
  provider_type: string;
  channel_id: string | null;
  status_min: number;
  status_max: number;
  error_type: string | null;
  semantics: RuleSemantics;
  status: RuleStatus;
  evidence: string | null;
  note: string | null;
  version: number;
  verified_at: number | null;
  verified_by: number | null;
  created_at: number;
  updated_at: number;
}

export interface RejectionMatch {
  /** 命中的规则；没命中为 null */
  rule: ErrorRuleRow | null;
  /** 只有 verified 且 semantics=not_accepted 才是 not_accepted */
  semantics: RuleSemantics;
  reason: string;
}

function dedupeKeyOf(input: {
  scope: RuleScope;
  providerType: string;
  channelId: string | null;
  statusMin: number;
  statusMax: number;
  errorType: string | null;
}): string {
  return [input.scope, input.providerType, input.channelId ?? "-", `${input.statusMin}-${input.statusMax}`, input.errorType ?? "*"].join(
    ":",
  );
}

/**
 * 匹配最具体的规则。
 *
 * 优先级：渠道 > Provider；指定 error.type > 任意类型；状态区间更窄 > 更宽。
 * 只返回一条 —— 调用方不需要理解规则层级。
 */
export async function matchRejectionRule(input: {
  providerType: string | null;
  channelId: string | null;
  httpStatus: number;
  errorType: string | null;
}): Promise<RejectionMatch> {
  if (!input.providerType) {
    return { rule: null, semantics: "unknown", reason: "no_provider_type" };
  }

  // 不能用 NUL 之类的哨兵值占位：PostgreSQL 拒绝字符串里的 \u0000，
  // 有 error_type 时才拼接条件（参数化，不拼值）。
  const params: unknown[] = [input.providerType, input.httpStatus, input.httpStatus, input.channelId];
  let typeClause = "";
  if (input.errorType) {
    typeClause = " AND (error_type IS NULL OR error_type = ?)";
    params.push(input.errorType.toLowerCase());
  } else {
    typeClause = " AND error_type IS NULL";
  }

  const rows = await queryAll<ErrorRuleRow>(
    `SELECT * FROM provider_error_rules
      WHERE provider_type = ?
        AND status IN ('verified','unverified')
        AND status_min <= ? AND status_max >= ?
        AND (channel_id IS NULL OR channel_id = ?)${typeClause}`,
    params,
  );

  if (rows.length === 0) {
    return { rule: null, semantics: "unknown", reason: "no_matching_rule" };
  }

  const scored = rows
    .map((rule) => {
      let score = 0;
      if (rule.channel_id && rule.channel_id === input.channelId) score += 100;
      if (rule.error_type) score += 10;
      score += Math.max(0, 10 - (rule.status_max - rule.status_min));
      if (rule.status === "verified") score += 1;
      return { rule, score };
    })
    .sort((a, b) => b.score - a.score);

  const best = scored[0].rule;
  if (best.status !== "verified") {
    // 规则存在但没验证：只作为「有人尝试过」的证据，不产生任何账务影响
    return { rule: best, semantics: "unknown", reason: "rule_unverified" };
  }
  return { rule: best, semantics: best.semantics, reason: `rule_verified:${best.id}` };
}

/**
 * 新建规则，默认 `unverified`。
 *
 * 刻意不提供「创建即验证」的参数：验证必须是一个独立动作，带证据、带操作人。
 */
export async function createErrorRule(input: {
  scope: RuleScope;
  providerType: string;
  channelId?: string | null;
  statusMin: number;
  statusMax: number;
  errorType?: string | null;
  semantics: RuleSemantics;
  note?: string | null;
  operatorId?: number | null;
}): Promise<{ id: string; created: boolean }> {
  const id = `rule_${newId()}`;
  const ts = now();
  const dedupe = dedupeKeyOf({
    scope: input.scope,
    providerType: input.providerType,
    channelId: input.channelId ?? null,
    statusMin: input.statusMin,
    statusMax: input.statusMax,
    errorType: input.errorType ?? null,
  });
  const res = await execute(
    `INSERT INTO provider_error_rules
       (id, dedupe_key, scope, provider_type, channel_id, status_min, status_max, error_type,
        semantics, status, evidence, note, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unverified', NULL, ?, 1, ?, ?)
     ON CONFLICT(dedupe_key) DO NOTHING`,
    [
      id,
      dedupe,
      input.scope,
      input.providerType,
      input.channelId ?? null,
      input.statusMin,
      input.statusMax,
      input.errorType ? input.errorType.toLowerCase() : null,
      input.semantics,
      input.note ? input.note.slice(0, 500) : null,
      ts,
      ts,
    ],
  );
  if (res.affectedRows === 0) {
    const existing = await queryOne<{ id: string }>(`SELECT id FROM provider_error_rules WHERE dedupe_key = ?`, [dedupe]);
    return { id: existing?.id ?? id, created: false };
  }
  return { id, created: true };
}

/** 验证 / 停用一条规则：必须带证据，记录操作人与版本 +1 */
export async function verifyErrorRule(input: {
  id: string;
  status: "verified" | "disabled";
  evidence?: string | null;
  operatorId: number | null;
}): Promise<boolean> {
  const ts = now();
  const res = await execute(
    `UPDATE provider_error_rules
        SET status = ?, evidence = COALESCE(?, evidence), version = version + 1,
            verified_at = ?, verified_by = ?, updated_at = ?
      WHERE id = ? AND status <> ?`,
    [input.status, input.evidence ? input.evidence.slice(0, 4000) : null, ts, input.operatorId, ts, input.id, input.status],
  );
  return res.affectedRows === 1;
}

export async function listErrorRules(filter: {
  providerType?: string | null;
  channelId?: string | null;
  status?: string | null;
}): Promise<ErrorRuleRow[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.providerType) {
    clauses.push("provider_type = ?");
    params.push(filter.providerType);
  }
  if (filter.channelId) {
    clauses.push("(channel_id = ? OR channel_id IS NULL)");
    params.push(filter.channelId);
  }
  if (filter.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return queryAll<ErrorRuleRow>(
    `SELECT * FROM provider_error_rules ${where} ORDER BY provider_type, status_min, id LIMIT 200`,
    params,
  );
}

/* ------------------------------ 能力矩阵 ------------------------------ */

export type CapabilityId =
  | "video_create"
  | "video_task_query"
  | "video_cancel"
  | "video_final_state"
  | "video_fee_query"
  | "video_cancel_fee_query"
  | "video_idempotent_create";

export const CAPABILITY_LABELS: Record<CapabilityId, string> = {
  video_create: "创建任务",
  video_task_query: "查询任务",
  video_cancel: "取消任务",
  video_final_state: "查询最终状态",
  video_fee_query: "查询实际费用",
  video_cancel_fee_query: "取消后查询费用",
  video_idempotent_create: "创建请求幂等",
};

const CAPABILITY_OPS: Record<CapabilityId, Operation | null> = {
  video_create: "video_create",
  video_task_query: "video_poll",
  video_cancel: "video_cancel",
  video_final_state: "video_poll",
  video_fee_query: null,
  video_cancel_fee_query: null,
  video_idempotent_create: "video_create",
};

/** 费用查询能力的文档依据：目前没有任何 Provider 在其公开契约里承诺返回费用 */
const FEE_NOT_DOCUMENTED = "Provider 公开契约未承诺返回费用字段；只能在有实测证据后标记 verified";

export interface CapabilityEntry {
  capability: CapabilityId;
  label: string;
  /** 适配器是否实现了对应操作 */
  adapterSupported: boolean;
  /** 最近一次验证记录 */
  verification: { status: string; evidence: string; verifiedAt: number } | null;
  /** 有效等级：verified | not_tested | unsupported */
  level: "verified" | "not_tested" | "unsupported";
  note: string;
}

export interface ContractMatrix {
  providerType: string;
  channelId: string;
  capabilities: CapabilityEntry[];
  fee: {
    /** 是否已知能拿到「最终、同币种、同单位」的费用 */
    queryable: boolean;
    currency: string | null;
    unit: string | null;
    note: string;
  };
}

/**
 * 组装某个渠道的能力矩阵。
 *
 * `level` 的判定顺序：适配器不支持 → unsupported；有 verified 记录 → verified；
 * 其余一律 not_tested —— 绝不把「配置声明」或「适配器实现了」当成已验证。
 */
export async function contractMatrix(channel: {
  id: string;
  provider_type: string;
  provider_options: string;
}): Promise<ContractMatrix> {
  const capabilities: CapabilityEntry[] = [];

  for (const capability of Object.keys(CAPABILITY_LABELS) as CapabilityId[]) {
    const op = CAPABILITY_OPS[capability];
    let adapterSupported = false;
    try {
      const adapter = adapterFor(channel.provider_type as ProviderType);
      if (op) {
        adapterSupported = adapter.supports(op);
      } else {
        // 费用字段来自「查询任务 / 取消任务」的响应，不单独占一个 op：
        // 只要适配器能轮询或取消，就有机会解析费用
        adapterSupported = adapter.supports("video_poll") || adapter.supports("video_cancel");
      }
    } catch {
      adapterSupported = false;
    }

    const verification = await queryOne<{ status: string; evidence: string; verified_at: number }>(
      `SELECT status, evidence, verified_at FROM provider_capability_verifications
        WHERE channel_id = ? AND capability = ?
        ORDER BY verified_at DESC, created_at DESC LIMIT 1`,
      [channel.id, capability],
    );

    let level: CapabilityEntry["level"] = "not_tested";
    let note = FEE_NOT_DOCUMENTED;
    if (!adapterSupported) {
      level = "unsupported";
      note = "适配器未实现该操作";
    } else if (verification?.status === "verified") {
      level = "verified";
      note = "有验证记录";
    } else if (verification?.status === "failed") {
      level = "unsupported";
      note = "验证结论为不可用";
    } else {
      note = op ? "适配器已实现，但未在真实环境验证" : FEE_NOT_DOCUMENTED;
    }

    capabilities.push({
      capability,
      label: CAPABILITY_LABELS[capability],
      adapterSupported,
      verification: verification
        ? { status: verification.status, evidence: verification.evidence, verifiedAt: verification.verified_at }
        : null,
      level,
      note,
    });
  }

  const feeEntry = capabilities.find((item) => item.capability === "video_fee_query");
  return {
    providerType: channel.provider_type,
    channelId: channel.id,
    capabilities,
    fee: {
      queryable: feeEntry?.level === "verified",
      currency: feeEntry?.level === "verified" ? "CNY" : null,
      unit: feeEntry?.level === "verified" ? "cent" : null,
      note: FEE_NOT_DOCUMENTED,
    },
  };
}

/**
 * 费用信号可信度（Phase 5.3J 修正）。
 *
 * 零费用自动退款是一个**钱的决策**，不能只凭响应体里出现 `cost: 0`：
 * 必须先证明「这个渠道确实会把费用（含零费用）如实、最终地返回」。
 * 证明方式与其它能力一致 —— `provider_capability_verifications` 里有 verified 记录。
 *
 * 只认这两项能力：
 *   - `video_fee_query`：任务查询响应里带费用；
 *   - `video_cancel_fee_query`：取消响应里带费用。
 * 任一已验证即视为「该渠道的费用字段可作为账务依据」；没有记录/未验证/验证失败
 * 一律不采信，零费用只能进人工复核。
 */
export const FEE_CONTRACT_CAPABILITIES = ["video_fee_query", "video_cancel_fee_query"] as const;

export interface FeeContractStatus {
  verified: boolean;
  /** 命中的已验证能力 */
  capability: string | null;
  reason: string;
}

export async function feeContractStatus(channelId: string | null): Promise<FeeContractStatus> {
  // legacy 单网关没有渠道概念，也就没有可验证的合同 → 不采信
  if (!channelId) return { verified: false, capability: null, reason: "no_channel" };

  const rows = await queryAll<{ capability: string; status: string; verified_at: number }>(
    `SELECT capability, status, verified_at FROM provider_capability_verifications
      WHERE channel_id = ? AND capability IN ('video_fee_query','video_cancel_fee_query')
      ORDER BY verified_at DESC, created_at DESC`,
    [channelId],
  );

  // 每个能力只看最新一条：重新验证失败必须能推翻此前的 verified
  const latest = new Map<string, string>();
  for (const row of rows) {
    if (!latest.has(row.capability)) latest.set(row.capability, row.status);
  }
  for (const [capability, status] of latest) {
    if (status === "verified") return { verified: true, capability, reason: `verified:${capability}` };
  }
  return {
    verified: false,
    capability: null,
    reason: latest.size > 0 ? "fee_capability_not_verified" : "no_fee_capability_record",
  };
}

/** 当前是否有任何渠道被验证过「能拿到费用」——用于报告与告警口径 */
export async function anyVerifiedFeeChannel(): Promise<boolean> {
  const row = await queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM provider_capability_verifications
      WHERE capability IN ('video_fee_query','video_cancel_fee_query') AND status = 'verified'`,
  );
  return Number(row?.n ?? 0) > 0;
}

/** 规则总览：给管理端与报告用的计数 */
export async function ruleSummary(): Promise<Array<{ providerType: string; verified: number; unverified: number; disabled: number }>> {
  const rows = await queryAll<{ provider_type: string; status: string; n: number }>(
    `SELECT provider_type, status, COUNT(*) AS n FROM provider_error_rules GROUP BY provider_type, status`,
  );
  const map = new Map<string, { providerType: string; verified: number; unverified: number; disabled: number }>();
  for (const row of rows) {
    const item = map.get(row.provider_type) ?? { providerType: row.provider_type, verified: 0, unverified: 0, disabled: 0 };
    if (row.status === "verified") item.verified = Number(row.n);
    else if (row.status === "unverified") item.unverified = Number(row.n);
    else if (row.status === "disabled") item.disabled = Number(row.n);
    map.set(row.provider_type, item);
  }
  return [...map.values()];
}

/** 配置提示：当前是否处于「没有任何已验证拒绝规则」的最保守状态 */
export async function hasVerifiedRejectionRules(): Promise<boolean> {
  const row = await queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM provider_error_rules WHERE status = 'verified' AND semantics = 'not_accepted'`,
  );
  return Number(row?.n ?? 0) > 0;
}

export const PROVIDER_CONTRACT_VERSION = "2026-11-25";
export const CONTRACT_ENV_NOTE = env.nodeEnv;
