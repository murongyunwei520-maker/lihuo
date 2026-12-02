/**
 * 上游结果的**判定**（Phase 5.3H 建立，Phase 5.3I 收紧）。
 *
 * 这一层只回答三个问题，不碰数据库、不发请求：
 *   1. 上游到底受理了没有？（accepted / not_accepted / unknown）
 *   2. 取消到底成功没有？（cancelled / already_finished / unsupported / failed / unknown）
 *   3. 上游到底收钱了没有？（no_charge / partial / full / charge_unknown）
 *
 * 5.3I 的关键收紧（相对 5.3H）：
 *   - **5xx 一律 unknown**，即使响应体是 JSON 错误。5.3H 曾把「带 JSON 错误体的 5xx」
 *     当作「上游应用层明确拒绝」，但中转层完全可能把上游超时包装成自己的 JSON 500，
 *     这条假设会让平台在上游已经建好任务时错误退款。
 *   - **4xx 也不再默认 not_accepted**：只有 Provider 自己的错误类型（OpenAI 形状的
 *     invalid_request_error 等）或鉴权/限流层（401/403/429）才允许判定未受理；
 *     中转层的通用错误码、无法解析的响应体一律 unknown。
 *   - **取消成功 ≠ 零费用**：费用单独解析，没有显式费用字段就是 charge_unknown。
 */

import { ApiError } from "../http/context.ts";

/* ------------------------------ 通用 ------------------------------ */

export type Acceptance = "accepted" | "not_accepted" | "unknown";

export interface OutcomeVerdict {
  outcome: Acceptance;
  /** 稳定的机器可读码：写入 tasks.error_code / 幂等记录 / 审计 */
  code: string;
  /** 给人看的简短说明（已脱敏，不含地址与密钥） */
  detail: string;
  /** 上游 HTTP 状态（无响应时为 null） */
  httpStatus: number | null;
}

function bodyText(body: Buffer | null | undefined): string {
  if (!body || body.byteLength === 0) return "";
  return body.toString("utf8").slice(0, 4000);
}

function parseObject(body: Buffer | null | undefined): Record<string, unknown> | null {
  const text = bodyText(body).trim();
  if (!text.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 响应体是否是「应用层的结构化错误」（只用于展示，不作为受理证据） */
export function hasErrorEnvelope(body: Buffer | null | undefined): boolean {
  const parsed = parseObject(body);
  if (!parsed) return false;
  return "error" in parsed || "message" in parsed || "detail" in parsed || "errors" in parsed;
}

/**
 * Provider 自己给出的「请求级拒绝」错误类型。
 *
 * 来源：OpenAI 兼容协议的 error.type 取值（invalid_request_error / authentication_error /
 * permission_error / not_found_error / unprocessable_entity_error 等）。这些错误由
 * 上游在**创建资源之前**的参数校验/鉴权阶段返回，属于可验证的拒绝语义。
 *
 * 不在这个集合里的类型（包括缺省）一律视为无法证明未受理。
 */
const PROVIDER_REJECTION_TYPES = new Set([
  "invalid_request_error",
  "authentication_error",
  "permission_error",
  "not_found_error",
  "unprocessable_entity_error",
  "invalid_api_key",
  "unsupported_parameter",
  "unsupported_value",
  "invalid_value",
]);

/** 中转/网关自己的错误类型：这类响应不能证明上游没受理 */
const RELAY_ERROR_TYPES = new Set([
  "new_api_error",
  "one_api_error",
  "oneapi_error",
  "system_error",
  "upstream_error",
  "channel_error",
  "relay_error",
  "gateway_error",
  "proxy_error",
  "api_error",
]);

export interface ErrorEnvelopeInfo {
  /** error.type 或 error.code（小写） */
  type: string | null;
  /** 是否为中转层自造错误 */
  relay: boolean;
  /** 是否命中 Provider 请求级拒绝语义 */
  providerRejection: boolean;
}

/** 解析错误体里的 type/code，用于判断是否具备「明确拒绝」语义 */
export function errorEnvelopeInfo(body: Buffer | null | undefined): ErrorEnvelopeInfo {
  const parsed = parseObject(body);
  const error = parsed?.error;
  const record = (error && typeof error === "object" ? error : parsed) as Record<string, unknown> | null;
  const rawType = record?.type ?? record?.code;
  const type = typeof rawType === "string" ? rawType.trim().toLowerCase() : null;
  if (!type) return { type: null, relay: false, providerRejection: false };
  return {
    type,
    relay: RELAY_ERROR_TYPES.has(type),
    providerRejection: PROVIDER_REJECTION_TYPES.has(type),
  };
}

/** 上游响应里是否明确给出了「已结束」的状态 */
export function terminalStatusIn(body: Buffer | null | undefined): string | null {
  const parsed = parseObject(body);
  const raw = parsed?.status ?? parsed?.state;
  if (typeof raw !== "string") return null;
  const status = raw.toLowerCase();
  const terminal = ["succeeded", "completed", "success", "failed", "error", "cancelled", "canceled"];
  return terminal.includes(status) ? status : null;
}

/** 从创建响应体里取任务 ID：兼容 id / task_id / data.id 三种常见形状 */
export function parseProviderTaskId(body: Buffer | null | undefined): string | null {
  const parsed = parseObject(body);
  if (!parsed) return null;
  const candidate =
    parsed.id ?? parsed.task_id ?? parsed.taskId ?? (parsed.data as Record<string, unknown> | undefined)?.id;
  if (typeof candidate === "string" && candidate.trim()) return candidate.trim().slice(0, 200);
  if (typeof candidate === "number" && Number.isFinite(candidate)) return String(candidate);
  return null;
}

/* ------------------------------ 创建：受理判定 ------------------------------ */

/**
 * 这些错误码表示请求**没有**（也不可能）到达上游业务层：
 * 选路失败、渠道密钥不可读、地址非法、网关未配置、适配器不支持该操作。
 * 只有这一组允许直接判定 not_accepted。
 */
const NEVER_SENT_CODES = new Set([
  "no_available_channel",
  "no_capable_channel",
  "provider_unsupported_operation",
  "channel_key_unreadable",
  "channel_disabled",
  "invalid_base_url",
  "unsafe_base_url",
  "dns_failed",
  "gateway_not_configured",
  "model_not_priced",
  "insufficient_balance",
  "daily_cap_exceeded",
]);

/** 该错误码是否表示「请求根本没发出去」——这类错误应原样回给调用方 */
export function isNeverSentCode(code: string): boolean {
  return NEVER_SENT_CODES.has(code);
}

/** 传输层不确定的错误码：请求可能已经发出，也可能已经被受理 */
const AMBIGUOUS_TRANSPORT_CODES = new Set([
  "upstream_timeout",
  "gateway_timeout",
  "upstream_unreachable",
  "gateway_unreachable",
  "gateway_response_too_large",
]);

/**
 * 创建失败（抛异常）的判定。
 *
 * 判定依据只有错误码分组，不看错误文案：
 * - 明确「请求没发出去」→ not_accepted；
 * - 其余（超时、连接中断、未分类异常）→ unknown。
 */
export function classifyCreateError(err: unknown): OutcomeVerdict {
  const apiError = err instanceof ApiError ? err : null;
  const code = apiError?.code ?? "unknown";
  const detail = (apiError?.message ?? (err as Error)?.message ?? "上游调用失败").slice(0, 200);

  if (NEVER_SENT_CODES.has(code)) {
    return { outcome: "not_accepted", code: `provider_create_rejected:${code}`, detail, httpStatus: apiError?.status ?? null };
  }
  if (AMBIGUOUS_TRANSPORT_CODES.has(code)) {
    return { outcome: "unknown", code: `create_unknown:${code}`, detail, httpStatus: apiError?.status ?? null };
  }
  // 未分类异常：可能是网络中断、也可能是代码缺陷，一律不假定「没创建」
  return { outcome: "unknown", code: `create_unknown:${code}`, detail, httpStatus: apiError?.status ?? null };
}

/**
 * 创建返回非 2xx 时的判定（Phase 5.3I 建立，Phase 5.3J 收紧到「无规则即未知」）。
 *
 * 5.3I 曾用「401/403/429 + OpenAI error.type 白名单」判定未受理；5.3J 起这条全局规则
 * 被移除 —— 同一个 401 在不同 Provider/中转商下的语义可能完全不同。
 *
 * 现在的唯一入口是 `ctx`：
 *   - `verifiedNotAccepted: true` 表示该 Provider/渠道存在**已验证**的拒绝规则，
 *     这时 4xx 才允许判定 not_accepted（可退款）；
 *   - 其余一切 4xx 都是 unknown。
 *
 * 5xx / 3xx / 408 / 409 / 425 永远 unknown。
 */
export interface RejectionContext {
  /** 是否存在已验证、语义为 not_accepted 的 Provider/渠道规则 */
  verifiedNotAccepted?: boolean;
  /** 命中的规则 ID（写入审计与幂等记录） */
  ruleId?: string | null;
  /** 规则匹配结果说明（no_matching_rule / rule_unverified / rule_verified:xxx） */
  ruleReason?: string;
}

export function classifyCreateHttp(
  status: number,
  body: Buffer | null | undefined,
  ctx: RejectionContext = {},
): OutcomeVerdict {
  const info = errorEnvelopeInfo(body);
  // 只有结构化的 JSON 响应才可能是 Provider 自己的答复；HTML/空体多半来自中间层
  const structured = parseObject(body) !== null;
  const ruleNote = ctx.ruleReason ? `；规则=${ctx.ruleReason}` : "；无可用拒绝规则";
  const detail = info.type
    ? `上游返回 ${status}（${info.relay ? "中转层错误" : `type=${info.type}`}）${ruleNote}`
    : `上游返回 ${status}${ruleNote}`;

  if (status >= 500) {
    return { outcome: "unknown", code: `create_unknown:http_${status}`, detail, httpStatus: status };
  }
  if (status === 408 || status === 409 || status === 425) {
    return { outcome: "unknown", code: `create_unknown:http_${status}`, detail, httpStatus: status };
  }
  if (status >= 400 && status < 500) {
    // 即使有已验证规则，中转层自造的错误也不能证明上游未受理：
    // 这类响应可能来自中转商自己的限流/超时包装，上游可能已经建好任务。
    if (ctx.verifiedNotAccepted && structured && !info.relay) {
      return {
        outcome: "not_accepted",
        code: `provider_create_rejected:http_${status}`,
        detail,
        httpStatus: status,
      };
    }
    // 未验证的拒绝语义：只能当作未知
    return { outcome: "unknown", code: `create_unknown:http_${status}`, detail, httpStatus: status };
  }
  // 3xx：executor 已拒绝跟随重定向，这里只可能是异常路径
  return { outcome: "unknown", code: `create_unknown:http_${status}`, detail, httpStatus: status };
}

/** 2xx 但拿不到任务 ID：上游可能已经建好任务，只是响应形状不符 */
export function classifyCreateMissingId(status: number, body: Buffer | null | undefined): OutcomeVerdict {
  return {
    outcome: "unknown",
    code: "create_unknown:missing_task_id",
    detail: `上游返回 ${status} 但没有任务 ID`,
    httpStatus: status,
  };
}

/* ------------------------------ 取消 ------------------------------ */

export type CancelOutcome = "cancelled" | "already_finished" | "unsupported" | "failed" | "unknown";

export interface CancelVerdict {
  outcome: CancelOutcome;
  detail: string;
  httpStatus: number | null;
}

/** 这些错误码说明「取消请求没有到达上游」，但上游任务状态依旧未知 */
const CANCEL_NEVER_SENT = new Set([
  "no_available_channel",
  "no_capable_channel",
  "channel_key_unreadable",
  "channel_disabled",
  "invalid_base_url",
  "unsafe_base_url",
  "dns_failed",
  "gateway_not_configured",
]);

export function classifyCancelHttp(status: number, body: Buffer | null | undefined): CancelVerdict {
  const terminal = terminalStatusIn(body);

  if (status >= 200 && status < 300) {
    return { outcome: "cancelled", detail: `上游已接受取消（HTTP ${status}）`, httpStatus: status };
  }
  if (status === 404 || status === 410) {
    return { outcome: "already_finished", detail: `上游无此任务（HTTP ${status}）`, httpStatus: status };
  }
  if (status === 405 || status === 501) {
    return { outcome: "unsupported", detail: `Provider 不支持取消（HTTP ${status}）`, httpStatus: status };
  }
  if (status === 409 && terminal) {
    return { outcome: "already_finished", detail: `上游任务已处于 ${terminal}`, httpStatus: status };
  }
  if (status === 408 || status === 425) {
    return { outcome: "unknown", detail: `取消请求状态未知（HTTP ${status}）`, httpStatus: status };
  }
  if (status >= 500) {
    return { outcome: "failed", detail: `上游取消失败（HTTP ${status}）`, httpStatus: status };
  }
  return { outcome: "failed", detail: `上游拒绝取消（HTTP ${status}）`, httpStatus: status };
}

export function classifyCancelError(err: unknown): CancelVerdict {
  const apiError = err instanceof ApiError ? err : null;
  const code = apiError?.code ?? "";
  const detail = (apiError?.message ?? (err as Error)?.message ?? "取消请求失败").slice(0, 200);

  if (code === "provider_unsupported_operation") {
    return { outcome: "unsupported", detail, httpStatus: apiError?.status ?? null };
  }
  if (CANCEL_NEVER_SENT.has(code)) {
    return { outcome: "failed", detail: `取消请求未发出：${detail}`, httpStatus: apiError?.status ?? null };
  }
  if (code === "upstream_timeout" || code === "gateway_timeout") {
    return { outcome: "unknown", detail: `取消请求超时：${detail}`, httpStatus: apiError?.status ?? null };
  }
  return { outcome: "unknown", detail: `取消结果未知：${detail}`, httpStatus: apiError?.status ?? null };
}

/** 只有 `cancelled` 允许继续讨论「能不能自动退款」 */
export function cancelAllowsAutoRefund(outcome: CancelOutcome): boolean {
  return outcome === "cancelled";
}

/** 需要人工/后台继续核对的取消结论 */
export function cancelNeedsReview(outcome: CancelOutcome): boolean {
  return outcome !== "cancelled";
}

/* ------------------------------ 费用 ------------------------------ */

/**
 * 费用结论（Phase 5.3I 建立，5.3J 增加币种/单位/最终性，5.3J 修正收紧零费用）。
 *
 * 取消成功只能证明「任务停了」，不能证明「没有计费」；而「有金额」也不等于
 * 「可以直接入账」—— 币种不同、单位不同、金额还会更新，都不能当结算依据。
 *
 * 5.3J 修正的核心：**零费用不是一个可以由单个字段推出的结论**。
 * `cost: 0` 可能只是「本次响应还没算出钱」，缺币种时连「0 什么」都不知道。
 * 因此 `no_charge_confirmed` 必须同时满足五个条件（见 confirmZero），
 * 否则一律 `charge_unknown` → 人工复核。宁可多一次人工，不可错退一笔钱。
 */
export type ChargeOutcome =
  | "no_charge_confirmed"
  | "partial_charge_confirmed"
  | "full_charge_confirmed"
  | "charge_unknown";

/**
 * 结论来源：
 * - `provider`：由上游响应解析得出，零费用必须有已验证的费用合同支撑；
 * - `internal_no_task`：本地从未拿到 providerTaskId，即可证明没有上游任务，
 *   因而不存在上游费用。这是内部不变式，不依赖任何渠道声明。
 */
export type ChargeSource = "provider" | "internal_no_task";

export interface ChargeSignal {
  outcome: ChargeOutcome;
  /** 已换算成离火结算币种（人民币分）的金额；无法可靠换算时为 null */
  costCents: number | null;
  /** 原始币种（CNY / USD / 未知） */
  currency: string | null;
  /** 原始单位（cent / yuan / 未知） */
  unit: string | null;
  /** 上游是否明确声明这是最终金额 */
  isFinal: boolean;
  /** 结论是否建立在「该渠道费用合同已验证」之上（零费用自动退款的必要条件） */
  contractVerified: boolean;
  source: ChargeSource;
  /** 判定依据（字段名 + 原始值），用于审计与人工核对 */
  evidence: string;
  /** 无法结算的具体原因（币种未知、单位未知、金额未最终确定等） */
  reason: string | null;
}

export interface ChargeContext {
  /** 该渠道的费用能力（video_fee_query / video_cancel_fee_query）是否已验证 */
  contractVerified?: boolean;
  /** 命中的验证能力，仅用于审计追溯 */
  contractRef?: string | null;
}

function chargeUnknown(reason: string, evidence: string, contractVerified = false): ChargeSignal {
  return {
    outcome: "charge_unknown",
    costCents: null,
    currency: null,
    unit: null,
    isFinal: false,
    contractVerified,
    source: "provider",
    evidence,
    reason,
  };
}

/**
 * 内部不变式：本地从未拿到 providerTaskId → 创建请求没有产生上游任务 → 没有上游费用。
 *
 * 单独标记来源，是为了让审计能区分「渠道合同确认免费」与「根本没有调用上游」，
 * 避免把这条捷径当成通用的零费用依据。
 */
export function noUpstreamTaskCharge(): ChargeSignal {
  return {
    outcome: "no_charge_confirmed",
    costCents: 0,
    currency: "CNY",
    unit: "cent",
    isFinal: true,
    contractVerified: false,
    source: "internal_no_task",
    evidence: "no_upstream_task",
    reason: null,
  };
}

function readNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim())) return Number(value.trim());
  return null;
}

/** 只接受整数分的字段：小数说明单位可能不是「分」，不能直接入账 */
function readIntCents(value: unknown): number | null {
  const n = readNumber(value);
  if (n === null) return null;
  return Number.isInteger(n) ? n : null;
}

function readCurrency(parsed: Record<string, unknown>, billing: Record<string, unknown>): string | null {
  const raw = parsed.currency ?? billing.currency;
  if (typeof raw !== "string") return null;
  const value = raw.trim().toUpperCase();
  return value || null;
}

function readUnit(parsed: Record<string, unknown>, billing: Record<string, unknown>): string | null {
  const raw = parsed.unit ?? billing.unit;
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  return value || null;
}

/**
 * 从上游响应体解析费用信号。
 *
 * 有金额（> 0）时：
 *   - `*_cost_cents`（整数分）→ 人民币分；`cost` + `currency` + `unit` 只有 CNY 才换算；
 *   - `final: false` → 金额还会变，按未知处理；`charged: true` 但没金额 → 未知。
 *
 * 零费用（= 0 / charged:false / charge:none）时**必须同时满足**：
 *   1. 该渠道费用合同已验证（`ctx.contractVerified`）；
 *   2. 金额确实是 0（并且没有与之矛盾的「正数金额」字段）；
 *   3. 币种显式给出且为 CNY（缺失绝不默认成 CNY）；
 *   4. 单位显式（有金额字段时）且属于 cent / yuan；
 *   5. 上游显式声明 `final: true`（缺省不算最终确认）。
 *
 * 任一条不满足都返回 `charge_unknown`，调用方只能转人工复核，不得自动退款。
 */
export function parseChargeSignal(body: Buffer | null | undefined, ctx: ChargeContext = {}): ChargeSignal {
  const contractVerified = ctx.contractVerified === true;
  const parsed = parseObject(body);
  if (!parsed) return chargeUnknown("no_fee_fields", "未提供费用字段", contractVerified);

  const billing = (parsed.billing && typeof parsed.billing === "object" ? parsed.billing : {}) as Record<string, unknown>;
  const usage = (parsed.usage && typeof parsed.usage === "object" ? parsed.usage : {}) as Record<string, unknown>;

  const charged = parsed.charged ?? billing.charged;
  const chargeLabel = String(parsed.charge ?? billing.status ?? "").toLowerCase();
  const finalFlag = parsed.final ?? billing.final;
  const partialFlag = parsed.partial === true || billing.partial === true || chargeLabel === "partial";
  const currency = readCurrency(parsed, billing);
  const unit = readUnit(parsed, billing);

  const centsField = readIntCents(parsed.cost_cents) ?? readIntCents(billing.cost_cents) ?? readIntCents(usage.cost_cents);
  const centsRaw = readNumber(parsed.cost_cents) ?? readNumber(billing.cost_cents) ?? readNumber(usage.cost_cents);
  const amount = readNumber(parsed.cost) ?? readNumber(billing.cost) ?? readNumber(parsed.amount);

  /** 零费用结论的唯一出口：五个条件缺一不可 */
  const confirmZero = (evidence: string, opts: { allowUnits: string[]; requireUnit: boolean }): ChargeSignal => {
    if (!contractVerified) {
      return chargeUnknown("fee_contract_unverified", `${evidence}；渠道费用合同未验证`, false);
    }
    if (finalFlag === false) return chargeUnknown("amount_not_final", `${evidence}；final=false`, true);
    if (finalFlag !== true) return chargeUnknown("finality_unconfirmed", `${evidence}；未声明 final=true`, true);
    if (!currency) return chargeUnknown("currency_missing", `${evidence}；未提供币种`, true);
    if (currency !== "CNY") return chargeUnknown(`currency_unsupported:${currency}`, `${evidence}；币种=${currency}`, true);
    if (!unit && opts.requireUnit) return chargeUnknown("unit_missing", `${evidence}；未提供单位`, true);
    if (unit && !opts.allowUnits.includes(unit)) {
      return chargeUnknown(`unit_unsupported:${unit}`, `${evidence}；单位=${unit}`, true);
    }
    return {
      outcome: "no_charge_confirmed",
      costCents: 0,
      currency: "CNY",
      unit: "cent",
      isFinal: true,
      contractVerified: true,
      source: "provider",
      evidence,
      reason: null,
    };
  };

  // 1) 明确的免费标记（charged=false / charge=none）
  //    与「正数金额」同时出现说明上游自相矛盾，不能挑对自己有利的那个解释。
  if (charged === false || chargeLabel === "none" || chargeLabel === "no_charge") {
    if ((centsRaw !== null && centsRaw > 0) || (amount !== null && amount > 0)) {
      return chargeUnknown(
        "contradictory_charge_fields",
        `charged=${String(charged)} charge=${chargeLabel} cents=${String(centsRaw)} amount=${String(amount)}`,
        contractVerified,
      );
    }
    return confirmZero(
      `charged=${String(charged)} charge=${chargeLabel} currency=${currency ?? "-"} unit=${unit ?? "-"} final=${String(finalFlag)}`,
      { allowUnits: ["cent", "yuan"], requireUnit: false },
    );
  }

  // 2) 分字段：字段名本身说明单位是「分」，出现小数说明这个字段不可信
  if (centsRaw !== null && centsField === null) {
    return chargeUnknown("unit_implausible", `cost_cents=${centsRaw} 不是整数分`, contractVerified);
  }

  if (centsField !== null) {
    if (centsField === 0) {
      return confirmZero(
        `cost_cents=0 currency=${currency ?? "-"} unit=${unit ?? "-"} final=${String(finalFlag)}`,
        { allowUnits: ["cent"], requireUnit: false },
      );
    }
    if (finalFlag === false) {
      return chargeUnknown("amount_not_final", `cost_cents=${centsField} final=false`, contractVerified);
    }
    return {
      outcome: partialFlag ? "partial_charge_confirmed" : "full_charge_confirmed",
      costCents: centsField,
      currency: "CNY",
      unit: "cent",
      isFinal: true,
      contractVerified,
      source: "provider",
      evidence: `cost_cents=${centsField} partial=${partialFlag}`,
      reason: null,
    };
  }

  // 3) 通用金额 + 币种 + 单位：只有人民币才允许换算
  if (amount !== null && amount > 0) {
    if (finalFlag === false) {
      return chargeUnknown("amount_not_final", `amount=${amount} final=false`, contractVerified);
    }
    if (currency !== "CNY") {
      return chargeUnknown(`currency_unsupported:${currency ?? "unknown"}`, `amount=${amount} currency=${currency ?? "unknown"}`, contractVerified);
    }
    if (unit !== "cent" && unit !== "yuan") {
      return chargeUnknown(`unit_unsupported:${unit ?? "unknown"}`, `amount=${amount} unit=${unit ?? "unknown"}`, contractVerified);
    }
    const cents = unit === "yuan" ? Math.round(amount * 100) : Math.round(amount);
    return {
      outcome: partialFlag ? "partial_charge_confirmed" : "full_charge_confirmed",
      costCents: cents,
      currency: "CNY",
      unit: "cent",
      isFinal: true,
      contractVerified,
      source: "provider",
      evidence: `amount=${amount} currency=CNY unit=${unit} partial=${partialFlag}`,
      reason: null,
    };
  }

  // 4) 金额为 0：单位必须显式给出，否则不知道「0 元」还是「0 分」
  if (amount === 0) {
    return confirmZero(`amount=0 currency=${currency ?? "-"} unit=${unit ?? "-"} final=${String(finalFlag)}`, {
      allowUnits: ["cent", "yuan"],
      requireUnit: true,
    });
  }

  if (charged === true) {
    return chargeUnknown("amount_missing", "charged=true 但缺少金额", contractVerified);
  }
  return chargeUnknown("no_fee_fields", "未提供费用字段", contractVerified);
}

/**
 * 只有「确认零费用」才允许自动全额退款。
 *
 * 两个合法来源：
 *   1. Provider 明确返回零费用，且渠道费用合同已验证；
 *   2. 内部不变式证明从未创建上游任务（noUpstreamTaskCharge）。
 * 其余任何情况（含合同未验证的零费用）一律不行。
 */
export function chargeAllowsFullRefund(signal: ChargeSignal): boolean {
  if (signal.outcome !== "no_charge_confirmed") return false;
  return signal.contractVerified === true || signal.source === "internal_no_task";
}

/** 有可结算金额：必须是最新确定的、人民币、分为单位 */
export function chargeHasAmount(signal: ChargeSignal): boolean {
  return (
    (signal.outcome === "partial_charge_confirmed" || signal.outcome === "full_charge_confirmed") &&
    signal.costCents !== null &&
    signal.isFinal &&
    signal.currency === "CNY" &&
    signal.unit === "cent"
  );
}

/* ------------------------------ 上游任务状态 ------------------------------ */

export type ProviderTaskState = "running" | "succeeded" | "failed" | "missing" | "unknown";

/** 把轮询响应映射成「上游任务处于什么状态」 */
export function classifyProviderState(status: number, body: Buffer | null | undefined): ProviderTaskState {
  if (status === 404 || status === 410) return "missing";
  if (status < 200 || status >= 300) return "unknown";
  const parsed = parseObject(body);
  if (!parsed) return "unknown";
  const raw = String(parsed.status ?? parsed.state ?? "").toLowerCase();
  if (["succeeded", "completed", "success"].includes(raw)) return "succeeded";
  if (["failed", "error", "cancelled", "canceled"].includes(raw)) return "failed";
  if (raw) return "running";
  return "unknown";
}
