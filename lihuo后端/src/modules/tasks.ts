import { hostname } from "node:os";
import { randomUUID } from "node:crypto";

import type { FastifyInstance, FastifyReply } from "fastify";

import { env } from "../env.ts";
import { now, parseJson } from "../db.ts";
import { execute, queryAll, queryOne, transaction } from "../dal/index.ts";
import { gatewayRequest } from "../core/gateway.ts";
import { detectType } from "../core/file-type.ts";
import { safeFetch } from "../core/safe-fetch.ts";
import { sanitizeUpstreamMessage } from "../core/upstream.ts";
import {
  classifyCancelError,
  classifyCancelHttp,
  classifyCreateError,
  classifyCreateHttp,
  classifyCreateMissingId,
  classifyProviderState,
  errorEnvelopeInfo,
  isNeverSentCode,
  noUpstreamTaskCharge,
  parseChargeSignal,
  parseProviderTaskId,
  chargeAllowsFullRefund,
  chargeHasAmount,
  type CancelOutcome,
  type ChargeSignal,
  type ProviderTaskState,
} from "../core/upstream-outcome.ts";
import { replayEligibility } from "../core/channel/capabilities.ts";
import { feeContractStatus, matchRejectionRule } from "../core/provider-contract.ts";
import { videoIdempotentCreate } from "../core/channel/capabilities.ts";
import { generationPriceOf, pickParams, requireUsableModel } from "../core/registry.ts";
import { newId } from "../core/session.ts";
import { storage } from "../core/storage.ts";
import { cancelVideoTask, createVideoTask, fetchVideoContent, pollVideoTask, type BufferedResult } from "../core/channel/executor.ts";
import { recordChannelAttempt } from "../core/channel/usage.ts";
import { auditSystem } from "../core/audit.ts";
import { markUsageReview, refund, reserve, settle } from "./billing.ts";
import { allowsTier } from "./membership.ts";
import { recordCompensation } from "./task-compensation.ts";
import {
  abandonRequest,
  claimRequest,
  fingerprintOf,
  getRequest,
  markAccepted,
  markNotAccepted,
  markUnknown,
  markUnknownByTaskId,
  normalizeIdempotencyKey,
  setAcceptanceByTaskId,
  type RequestRecord,
} from "./request-idempotency.ts";
import { ApiError, asObject, asString, ok, pageOf, requireUser } from "../http/context.ts";

/**
 * 异步任务：视频这类几十秒到几分钟的任务不占 HTTP 连接。
 * 状态机：queued → running →（succeeded | failed | canceled）
 * lease_until 同时充当「下次轮询时间」，进程崩溃后过期任务会被重新捡起。
 */

const POLL_INTERVAL_MS = 2000;
/** 租约时长同时充当「下次轮询时间」：到期后任何实例都能接手 */
export const LEASE_SECONDS = 10;
/** 单次上游轮询可能超过租约，期间必须续租，否则会被别的实例重复认领 */
const HEARTBEAT_MS = 4000;
/** 认领次数上限：正常任务几次就能完成，耗尽说明反复拿不到结果 */
const MAX_ATTEMPTS = 120;
/**
 * 准入占位（status='creating'）的回收宽限：必须长于上游创建请求的最长耗时，
 * 否则可能把「上游正在创建」的请求误判为崩溃。
 *
 * Phase 5.3H：从「经验值」改为可配置，并由网关超时推导默认值（见 env.video）。
 * 非法配置会在启动时被 assertCriticalConfig 拦下，不会静默回退。
 */
const ADMISSION_GRACE_SECONDS = env.video.admissionGraceSeconds;

/**
 * 本进程正在等待上游创建的准入占位。
 *
 * 宽限期只能覆盖「上游请求耗时」，覆盖不了「进程恰好卡在 GC/调度」这类抖动；
 * 进程内再加一道：回收器绝不碰自己正在处理的 creating 行。
 * 跨进程仍由宽限期兜底（这是保守值，不是精确判据）。
 */
const inflightAdmissions = new Set<string>();

/** 上游创建用的稳定幂等键：同一任务的重试必须复用，进程崩溃后也能重新推导出来 */
export function createIdempotencyKey(taskId: string): string {
  return `lihuo-video-${taskId}`;
}

/**
 * 本进程的 Worker 标识：写入 tasks.lease_owner。
 * 主机 + 进程号 + 随机后缀，保证多实例/多进程下不重复。
 */
const WORKER_ID = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

interface TaskRow {
  id: string;
  user_id: number;
  project_id: string | null;
  node_id: string | null;
  type: string;
  model: string;
  status: string;
  provider_task_id: string | null;
  provider_request_id: string | null;
  channel_id: string | null;
  provider_model: string | null;
  request: string;
  result: string | null;
  error_code: string | null;
  attempts: number;
  lease_until: number | null;
  lease_owner: string | null;
  lease_token: number;
  lease_heartbeat_at: number | null;
  usage_record_id: number | null;
  asset_id: string | null;
  membership_grant_id: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

/** 已认领的任务：带上本次租约的 owner 与 token（fencing token） */
type ClaimedTask = TaskRow & { lease_owner: string; lease_token: number; lease_until: number };

function shape(row: TaskRow) {
  return {
    id: row.id,
    type: row.type,
    model: row.model,
    status: row.status,
    providerTaskId: row.provider_task_id,
    projectId: row.project_id,
    nodeId: row.node_id,
    assetId: row.asset_id ?? null,
    membershipGrantId: row.membership_grant_id ?? null,
    attempts: row.attempts,
    result: parseJson<Record<string, unknown> | null>(row.result, null),
    errorCode: row.error_code,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}

/** 当前占用名额的任务数（含正在向上游申请、尚未拿到 taskId 的 creating 占位） */
export async function activeTaskCount(userId: number): Promise<number> {
  const row = await queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM tasks
      WHERE user_id = ? AND type <> 'local_bridge' AND status IN ('creating','queued','running','cancel_requested')`,
    [userId],
  );
  return Number(row?.n ?? 0);
}

export interface AdmissionInput {
  userId: number;
  projectId: string | null;
  nodeId: string | null;
  modelId: string;
  requestJson: string;
  usageRecordId: number;
  /**
   * 客户端请求幂等记录（Phase 5.3I）。
   * 必须与任务行在**同一个事务**里绑定，否则「记录有 task_id 但任务行不存在」
   * 会让恢复逻辑误判成「上游已创建」，而「任务行存在但记录没 task_id」
   * 又会让崩溃后的同键重试多创建一个任务。
   */
  idempotencyRecordId?: string | null;
}

/**
 * 占用一个任务名额：在数据库事务里「锁用户行 → 数活跃任务 → 插入 creating 占位」。
 *
 * 为什么不能只查一次数量：查询与插入之间隔着上游创建请求，并发请求会同时通过检查。
 * 这里把「检查 + 占位」放进同一个事务，并且先锁住用户行：
 * - PostgreSQL：`FOR UPDATE` 让同一用户的准入串行，第二个事务等第一个提交后才能数；
 * - SQLite：写事务本身串行（BEGIN IMMEDIATE），条件天然成立。
 *
 * 上游调用必须在事务提交之后进行，因此插入的是 `creating` 状态：
 * Worker 只认领 `running`，不会把还没有 taskId 的记录拿去轮询。
 */
export async function admitTaskSlot(input: AdmissionInput): Promise<string> {
  return transaction(async (tx) => {
    const user = await tx.queryOne<{ id: number }>(
      `SELECT id FROM users WHERE id = ? AND deleted_at IS NULL`,
      [input.userId],
      { lock: "update" },
    );
    if (!user) throw new ApiError(401, "unauthenticated", "用户不存在");

    const active = await tx.queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM tasks
        WHERE user_id = ? AND type <> 'local_bridge' AND status IN ('creating','queued','running','cancel_requested')`,
      [input.userId],
    );
    if (Number(active?.n ?? 0) >= env.limits.maxConcurrentPerUser) {
      throw new ApiError(429, "too_many_concurrent", `同时进行的任务不能超过 ${env.limits.maxConcurrentPerUser} 个`);
    }

    const taskId = newId("t_");
    const ts = now();
    await tx.execute(
      `INSERT INTO tasks (id, user_id, project_id, node_id, type, model, status, request, attempts, lease_until, usage_record_id, created_at)
       VALUES (?, ?, ?, ?, 'video', ?, 'creating', ?, 0, NULL, ?, ?)`,
      [taskId, input.userId, input.projectId, input.nodeId, input.modelId, input.requestJson, input.usageRecordId, ts],
    );
    if (input.idempotencyRecordId) {
      await tx.execute(
        `UPDATE request_idempotency SET task_id = ?, usage_record_id = ?, updated_at = ?
          WHERE id = ? AND status = 'creating'`,
        [taskId, input.usageRecordId, ts, input.idempotencyRecordId],
      );
    }
    return taskId;
  });
}

/** 上游创建成功：creating → running（带状态条件，重复确认不会覆盖） */
export async function confirmTaskCreated(
  taskId: string,
  userId: number,
  upstream: { providerTaskId: string; requestId: string | null; channelId: string | null; providerModel: string | null },
): Promise<boolean> {
  const ts = now();
  const moved = await execute(
    `UPDATE tasks
        SET status = 'running', provider_task_id = ?, provider_request_id = ?,
            channel_id = ?, provider_model = ?, lease_until = ?, started_at = ?
      WHERE id = ? AND user_id = ? AND status = 'creating'`,
    [
      upstream.providerTaskId,
      upstream.requestId,
      upstream.channelId,
      upstream.providerModel,
      ts + LEASE_SECONDS,
      ts,
      taskId,
      userId,
    ],
  );
  return moved.affectedRows === 1;
}

/**
 * 放弃一次准入：creating → failed（终态，自动释放名额）。
 * 不删除记录：保留失败痕迹便于排查，也让名额释放与状态迁移是同一件事。
 */
export async function abortTaskAdmission(
  taskId: string,
  userId: number,
  code: string,
  detail?: { providerTaskId?: string | null },
): Promise<void> {
  await execute(
    `UPDATE tasks
        SET status = 'failed', error_code = ?, finished_at = ?, lease_until = NULL,
            result = COALESCE(?, result)
      WHERE id = ? AND user_id = ? AND status = 'creating'`,
    [
      code.slice(0, 60),
      now(),
      detail?.providerTaskId ? JSON.stringify({ orphanProviderTaskId: detail.providerTaskId }) : null,
      taskId,
      userId,
    ],
  );
}

/* ------------------------------ 上游结果判定 ------------------------------ */

/**
 * 一次上游创建尝试的业务结论。
 *
 * 三态必须区分清楚（Phase 5.3I 统一命名）：
 * - accepted     ：有可靠证据证明上游已受理；
 * - not_accepted ：有可靠证据证明上游明确拒绝且没有创建任务，可以安全退款；
 * - unknown      ：无法确认，不得退款、不得重新创建。
 */
type UpstreamCreateOutcome =
  | {
      kind: "accepted";
      providerTaskId: string;
      requestId: string | null;
      channelId: string | null;
      providerModel: string | null;
      providerType: string | null;
      /** 上游表示这条创建命中了已有幂等键（说明重试没有产生新任务） */
      reused: boolean;
      attempts: number;
    }
  | {
      kind: "not_accepted";
      code: string;
      detail: string;
      httpStatus: number | null;
      attempts: number;
      /**
       * 选路/配置类错误（没有可用渠道、渠道不支持该操作、密钥不可读…）。
       * 这类错误属于「请求根本没发出去」，必须原样抛给调用方 ——
       * 包成 upstream_error 会丢掉机器可读的错误码，让前端无法区分
       * 「模型没有视频能力」和「上游真出错了」。
       */
      passthrough?: ApiError;
      rejectionRuleId?: string | null;
    }
  | { kind: "unknown"; code: string; detail: string; httpStatus: number | null; attempts: number; rejectionRuleId?: string | null };

interface CreateCallContext {
  userId: number;
  modelId: string;
  params: Record<string, unknown>;
  requestId: string | null;
  idempotencyKey: string;
}

async function providerTypeOf(channelId: string | null): Promise<string | null> {
  if (!channelId) return null;
  const row = await queryOne<{ provider_type: string }>(`SELECT provider_type FROM channels WHERE id = ?`, [channelId]);
  return row?.provider_type ?? null;
}

/** 执行一次上游创建，并把「异常 / 非 2xx / 缺 ID」统一映射成业务结论 */
async function attemptCreateOnce(input: CreateCallContext, attempt: number): Promise<UpstreamCreateOutcome> {
  let res: BufferedResult;
  try {
    res = await createVideoTask({
      modelId: input.modelId,
      params: input.params,
      call: { userId: input.userId, requestId: input.requestId },
      idempotencyKey: input.idempotencyKey,
      legacy: () =>
        gatewayRequest("/v1/videos", {
          method: "POST",
          body: JSON.stringify({ ...input.params, model: input.modelId, prompt: input.params.prompt }),
          contentType: "application/json",
        }),
    });
  } catch (err) {
    const verdict = classifyCreateError(err);
    return {
      kind: verdict.outcome === "not_accepted" ? "not_accepted" : "unknown",
      code: verdict.code,
      detail: verdict.detail,
      httpStatus: verdict.httpStatus,
      attempts: attempt,
      // 选路/配置错误原样抛回，保留机器可读的错误码
      passthrough: err instanceof ApiError && isNeverSentCode(err.code) ? err : undefined,
    };
  }

  if (res.status < 200 || res.status >= 300) {
    // Phase 5.3J：4xx 只有在「该 Provider/渠道存在已验证的拒绝规则」时才允许
    // 判定为未受理；否则一律 unknown（不退款、不重试创建）。
    const providerType = await providerTypeOf(res.channelId);
    const rejection = await matchRejectionRule({
      providerType,
      channelId: res.channelId,
      httpStatus: res.status,
      errorType: errorEnvelopeInfo(res.body).type,
    });
    const verdict = classifyCreateHttp(res.status, res.body, {
      verifiedNotAccepted: rejection.semantics === "not_accepted",
      ruleId: rejection.rule?.id ?? null,
      ruleReason: rejection.reason,
    });
    return {
      kind: verdict.outcome === "not_accepted" ? "not_accepted" : "unknown",
      code: verdict.code,
      detail: sanitizeUpstreamMessage(res.body, `上游返回 ${res.status}`),
      httpStatus: res.status,
      attempts: attempt,
      rejectionRuleId: rejection.rule?.id ?? null,
    };
  }

  const providerTaskId = parseProviderTaskId(res.body);
  if (!providerTaskId) {
    const verdict = classifyCreateMissingId(res.status, res.body);
    return { kind: "unknown", code: verdict.code, detail: verdict.detail, httpStatus: res.status, attempts: attempt };
  }

  return {
    kind: "accepted",
    providerTaskId,
    requestId: res.requestId,
    channelId: res.channelId,
    providerModel: res.providerModel,
    providerType: await providerTypeOf(res.channelId),
    reused: parseJson<{ idempotent_reuse?: boolean }>(res.body.toString("utf8"), {}).idempotent_reuse === true,
    attempts: attempt,
  };
}

/**
 * 是否允许用同一个幂等键「重放」创建请求（Phase 5.3I）。
 *
 * 只有在**所有**可用视频渠道都被**验证过**幂等才允许 —— 配置里写
 * `videoIdempotentCreate: true` 只是声明（declared），不能证明上游真的去重。
 * 重放时选路可能换渠道，只要有一家没验证，重放就可能创建出第二个任务。
 * 拿不到任何渠道（legacy 单网关）时一律不允许。
 */
async function replayCandidates(modelId: string): Promise<Array<{ id: string; provider_options: string }>> {
  return queryAll<{ id: string; provider_options: string }>(
    `SELECT c.id AS id, c.provider_options AS provider_options
       FROM channels c JOIN channel_models m ON m.channel_id = c.id
      WHERE m.model_id = ? AND m.enabled = 1 AND m.supports_video = 1 AND c.status = 'enabled'`,
    [modelId],
  );
}

async function idempotentReplayAllowed(modelId: string): Promise<boolean> {
  const candidates = await replayCandidates(modelId);
  const eligibility = await replayEligibility(candidates);
  return eligibility.allowed;
}

/**
 * 创建上游任务：结果未知时，若渠道支持幂等，用**同一个键**重放一次。
 *
 * 为什么只重放一次：第一次未知已经说明链路不稳，继续重放只会放大上游压力；
 * 一次重放足以把「未知」变成「确定创建 / 确定未创建 / 仍然未知」。
 */
async function createUpstreamTask(input: CreateCallContext): Promise<UpstreamCreateOutcome> {
  const first = await attemptCreateOnce(input, 1);
  if (first.kind !== "unknown") return first;
  if (!(await idempotentReplayAllowed(input.modelId))) return first;

  const second = await attemptCreateOnce(input, 2);
  await auditSystem("video.create_replay", `task-idem:${input.idempotencyKey}`, {
    firstCode: first.code,
    secondKind: second.kind,
    secondCode: second.kind === "accepted" ? null : second.code,
    reused: second.kind === "accepted" ? second.reused : null,
    idempotencyKey: input.idempotencyKey,
  });
  return second;
}

/**
 * 只读观察上游任务状态：用于「上游说任务已结束」时补齐证据。
 *
 * 同时解析费用字段（Phase 5.3I）：任务结束不等于费用已知，
 * 只有上游显式给出金额/免费标记时才作为账务依据。
 */
async function observeProviderTask(input: {
  providerTaskId: string;
  channelId: string | null;
  modelId: string;
  userId: number;
  requestId?: string | null;
}): Promise<{ state: ProviderTaskState; httpStatus: number | null; detail: string; charge: ChargeSignal }> {
  const path = `/v1/videos/${encodeURIComponent(input.providerTaskId)}`;
  // 费用字段是否可采信，取决于该渠道的费用能力是否已验证（5.3J 修正）
  const feeContract = await feeContractStatus(input.channelId);
  try {
    const res = input.channelId
      ? await pollVideoTask({
          modelId: input.modelId,
          providerTaskId: input.providerTaskId,
          pinnedChannelId: input.channelId,
          call: { userId: input.userId, requestId: input.requestId ?? null },
          legacy: () => gatewayRequest(path),
        })
      : await gatewayRequest(path);
    return {
      state: classifyProviderState(res.status, res.body),
      httpStatus: res.status,
      detail: `HTTP ${res.status}`,
      charge: parseChargeSignal(res.body, { contractVerified: feeContract.verified, contractRef: feeContract.capability }),
    };
  } catch (err) {
    return {
      state: "unknown",
      httpStatus: null,
      detail: (err as Error).message.slice(0, 200),
      charge: parseChargeSignal(null, { contractVerified: feeContract.verified, contractRef: feeContract.capability }),
    };
  }
}

export interface CancelAttempt {
  outcome: CancelOutcome;
  detail: string;
  httpStatus: number | null;
  /** 取消响应里显式给出的费用信号（Phase 5.3I）；取消成功不代表免费 */
  charge: ChargeSignal;
}

/**
 * 请求上游取消，并返回**明确结论**（Phase 5.3H 的核心修复）。
 *
 * 旧实现把异常吞掉、调用方照常退款：上游继续跑并计费，离火却已退款。
 * 现在所有分支都必须落到五种结论之一，调用方据此决定钱怎么走。
 */
async function cancelUpstream(input: {
  providerTaskId: string;
  channelId: string | null;
  modelId: string;
  userId: number;
  requestId?: string | null;
}): Promise<CancelAttempt> {
  const path = `/v1/videos/${encodeURIComponent(input.providerTaskId)}`;
  const timeoutMs = env.video.cancelTimeoutMs;
  const feeContract = await feeContractStatus(input.channelId);
  const chargeCtx = { contractVerified: feeContract.verified, contractRef: feeContract.capability };
  try {
    const res = input.channelId
      ? await cancelVideoTask({
          modelId: input.modelId,
          providerTaskId: input.providerTaskId,
          pinnedChannelId: input.channelId,
          call: { userId: input.userId, requestId: input.requestId ?? null },
          timeoutMs,
          legacy: () => gatewayRequest(path, { method: "DELETE", signal: AbortSignal.timeout(timeoutMs) }),
        })
      : await gatewayRequest(path, { method: "DELETE", signal: AbortSignal.timeout(timeoutMs) });
    // 取消结论与费用信号分开解析：200 只说明「任务停了」，不说明「没收费」
    return { ...classifyCancelHttp(res.status, res.body), charge: parseChargeSignal(res.body, chargeCtx) };
  } catch (err) {
    return { ...classifyCancelError(err), charge: parseChargeSignal(null, chargeCtx) };
  }
}

/**
 * 创建结果未知：任务置失败（释放名额），**钱转人工复核**，并留下补偿记录。
 * 绝不在这里退款 —— 上游可能已经建好任务并计费。
 */
async function handleCreateUnknown(input: {
  taskId: string;
  userId: number;
  recordId: number | null;
  modelId: string;
  requestId: string | null;
  idempotencyKey: string;
  verdict: { code: string; detail: string; httpStatus: number | null };
  channelId?: string | null;
  providerModel?: string | null;
  providerType?: string | null;
  source: "create" | "persist" | "reap";
}): Promise<boolean> {
  const moved = await transaction(async () => {
    const res = await execute(
      `UPDATE tasks
          SET status = 'failed', error_code = ?, finished_at = ?, lease_until = NULL,
              result = COALESCE(result, ?)
        WHERE id = ? AND user_id = ? AND status = 'creating'`,
      [
        input.verdict.code.slice(0, 60),
        now(),
        JSON.stringify({ unconfirmed: true, reason: input.verdict.detail, at: now() }),
        input.taskId,
        input.userId,
      ],
    );
    if (res.affectedRows === 0) return false;
    if (input.recordId) await markUsageReview(input.recordId, `create_unconfirmed:${input.source}`);
    return true;
  });

  // 没抢到状态迁移（已被别的路径处理）就不重复建补偿：否则同一件事会出现两条
  if (!moved) return false;

  await recordCompensation({
    kind: "create_unknown",
    userId: input.userId,
    model: input.modelId,
    endpoint: "video-generations",
    usageRecordId: input.recordId,
    taskId: input.taskId,
    providerType: input.providerType ?? null,
    channelId: input.channelId ?? null,
    providerModel: input.providerModel ?? null,
    providerRequestId: input.requestId,
    idempotencyKey: input.idempotencyKey,
    lastError: input.verdict.detail,
    providerResult: { code: input.verdict.code, httpStatus: input.verdict.httpStatus, at: now(), source: input.source },
    // 没有上游任务 ID 时无法自动核对：直接进人工队列，避免"看起来在处理"的假象
    needsAttention: true,
  });

  // 幂等记录同步落到 unknown：同键重试必须返回「结果未知」，不能重新创建上游任务
  await markUnknownByTaskId(input.taskId, {
    code: input.verdict.code,
    detail: input.verdict.detail,
    reason: `create_unknown:${input.source}`,
  });

  await auditSystem("video.create_unconfirmed", `task:${input.taskId}`, {
    code: input.verdict.code,
    detail: input.verdict.detail,
    httpStatus: input.verdict.httpStatus,
    usageRecordId: input.recordId,
    idempotencyKey: input.idempotencyKey,
    source: input.source,
  });
  return true;
}

/**
 * 上游已创建、但本地落库失败：先尝试取消，再按取消结论**和费用结论**决定钱怎么走。
 * - cancelled + 费用零确认（合同已验证） → 置失败 + 全额退款
 * - 其余（含取消成功但费用未知）        → 置失败 + **钱转 review** + 补偿记录（保留 providerTaskId）
 *
 * 导出给测试与运维脚本复用：落库失败在线上很难人为复现，
 * 但它的账务结论必须能被独立验证。
 */
export async function handlePersistFailure(input: {
  taskId: string;
  userId: number;
  recordId: number;
  modelId: string;
  requestId: string | null;
  providerTaskId: string;
  providerRequestId: string | null;
  channelId: string | null;
  providerModel: string | null;
  providerType: string | null;
  idempotencyKey: string;
  cause: string;
}): Promise<CancelAttempt> {
  const attempt = await cancelUpstream({
    providerTaskId: input.providerTaskId,
    channelId: input.channelId,
    modelId: input.modelId,
    userId: input.userId,
    requestId: input.requestId,
  });

  const compensationId = await recordCompensation({
    kind: "persist_unconfirmed",
    userId: input.userId,
    model: input.modelId,
    endpoint: "video-generations",
    usageRecordId: input.recordId,
    taskId: input.taskId,
    providerType: input.providerType,
    channelId: input.channelId,
    providerModel: input.providerModel,
    providerTaskId: input.providerTaskId,
    providerRequestId: input.providerRequestId,
    idempotencyKey: input.idempotencyKey,
    lastError: input.cause,
    providerResult: {
      cancelOutcome: attempt.outcome,
      cancelDetail: attempt.detail,
      chargeOutcome: attempt.charge.outcome,
      chargeReason: attempt.charge.reason,
      chargeEvidence: attempt.charge.evidence,
      at: now(),
    },
  });

  // 上游确实受理过（我们拿到了 providerTaskId）：幂等记录必须收敛为 accepted，
  // 否则同键重试会看到一个「未知」的请求，却对应一个真实存在的上游任务。
  await setAcceptanceByTaskId(input.taskId, "accepted", input.providerTaskId);

  // 取消成功**不等于**没有费用：只有「上游确认停止 + 费用零确认 + 合同已验证」
  // 三者同时成立才允许自动退款（5.3J 修正）。否则钱转人工，补偿记录保留证据。
  const canAutoRefund = attempt.outcome === "cancelled" && chargeAllowsFullRefund(attempt.charge);

  if (canAutoRefund) {
    // 上游已确认停止且费用确认为零 → 允许自动退款；补偿记录保留作为审计证据
    await transaction(async () => {
      const res = await execute(
        `UPDATE tasks
            SET status = 'failed', error_code = 'persist_failed', finished_at = ?, lease_until = NULL,
                result = COALESCE(result, ?)
          WHERE id = ? AND user_id = ? AND status = 'creating'`,
        [
          now(),
          JSON.stringify({ orphanProviderTaskId: input.providerTaskId, cancelOutcome: attempt.outcome }),
          input.taskId,
          input.userId,
        ],
      );
      if (res.affectedRows > 0) await refund(input.recordId, "task_persist_failed");
    });
    await auditSystem("video.persist_failed", `task:${input.taskId}`, {
      providerTaskId: input.providerTaskId,
      cancelOutcome: attempt.outcome,
      chargeOutcome: attempt.charge.outcome,
      chargeEvidence: attempt.charge.evidence,
      refunded: true,
      cause: input.cause,
    });
    return attempt;
  }

  // 取消失败，或取消成功但费用无法确认 → 一律转人工复核
  const reviewCode =
    attempt.outcome === "cancelled"
      ? `persist_charge_unverified:${attempt.charge.reason ?? "unknown"}`
      : `persist_unconfirmed:${attempt.outcome}`;

  await transaction(async () => {
    const res = await execute(
      `UPDATE tasks
          SET status = 'failed', error_code = ?, finished_at = ?, lease_until = NULL,
              result = COALESCE(result, ?)
        WHERE id = ? AND user_id = ? AND status = 'creating'`,
      [
        reviewCode.slice(0, 60),
        now(),
        JSON.stringify({
          orphanProviderTaskId: input.providerTaskId,
          cancelOutcome: attempt.outcome,
          cancelDetail: attempt.detail,
          chargeOutcome: attempt.charge.outcome,
          chargeReason: attempt.charge.reason,
          chargeEvidence: attempt.charge.evidence,
        }),
        input.taskId,
        input.userId,
      ],
    );
    // 只有真正完成失败迁移的那一次才动账；若已被回收器处理则保持原状
    if (res.affectedRows > 0) await markUsageReview(input.recordId, reviewCode);
  });

  // 走到这里钱已转 review，审计里必须写明"没有退款"及具体原因
  await auditSystem("video.persist_unconfirmed", `task:${input.taskId}`, {
    compensationId,
    providerTaskId: input.providerTaskId,
    cancelOutcome: attempt.outcome,
    cancelDetail: attempt.detail,
    chargeOutcome: attempt.charge.outcome,
    chargeReason: attempt.charge.reason,
    chargeEvidence: attempt.charge.evidence,
    refunded: false,
    cause: input.cause,
  });
  return attempt;
}

/* ------------------------------ worker ------------------------------ */

let timer: NodeJS.Timeout | null = null;
let running = false;
/** 准入回收是否正在执行：重放要和上游交互，不能与下一轮回收重叠 */
let reaping = false;

export function startTaskWorker(log: { info: (obj: unknown, msg?: string) => void; warn: (obj: unknown, msg?: string) => void; error: (obj: unknown, msg?: string) => void }): void {
  if (timer) return;
  timer = setInterval(() => {
    // 进程内防重：上一个 tick 没跑完就不再启动（跨实例的唯一性由数据库认领保证）
    if (running) return;
    running = true;
    void tick(log)
      .catch((err) => {
        // 兜底：tick 内部已按任务隔离异常，这里只兜住循环级故障，防止 unhandledRejection
        log.error({ err: (err as Error)?.message ?? String(err) }, "任务轮询循环异常");
      })
      .finally(() => {
        running = false;
      });
  }, POLL_INTERVAL_MS);
  timer.unref?.();
}

export function stopTaskWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
  running = false;
  reaping = false;
}

/**
 * 原子认领到期任务。
 *
 * PostgreSQL：`FOR UPDATE SKIP LOCKED` 让并发实例各自拿到不同的行，互不阻塞；
 * SQLite：DAL 忽略 lock 选项，靠下面的条件 UPDATE + affectedRows 做 CAS（单写者下等效）。
 *
 * 注意：认领必须整体在一个事务里。否则 PG 的行锁一提交就释放，
 * 后续 UPDATE 会退化成「先查后改」，两个实例可能都认为自己抢到了。
 */
export async function claimTasks(owner: string, limit: number): Promise<ClaimedTask[]> {
  const ts = now();
  return transaction(async (tx) => {
    const due = await tx.queryAll<TaskRow>(
      `SELECT * FROM tasks
        WHERE type <> 'local_bridge' AND status = 'running' AND (lease_until IS NULL OR lease_until <= ?)
        ORDER BY created_at LIMIT ?`,
      [ts, limit],
      { lock: "update-skip-locked" },
    );

    const claimed: ClaimedTask[] = [];
    for (const task of due) {
      // lease_token 是 CAS 条件：只有读到的版本仍然有效才抢到。
      // PG 上因为行已被锁住，这里必然成功；SQLite 上则可能被另一个进程抢先。
      const res = await tx.execute(
        `UPDATE tasks
            SET lease_owner = ?, lease_token = lease_token + 1,
                lease_until = ?, lease_heartbeat_at = ?, attempts = attempts + 1
          WHERE id = ? AND status = 'running'
            AND (lease_until IS NULL OR lease_until <= ?) AND lease_token = ?`,
        [owner, ts + LEASE_SECONDS, ts, task.id, ts, task.lease_token],
      );
      if (res.affectedRows === 1) {
        claimed.push({
          ...task,
          lease_owner: owner,
          lease_token: task.lease_token + 1,
          lease_until: ts + LEASE_SECONDS,
          lease_heartbeat_at: ts,
          attempts: task.attempts + 1,
        });
      }
    }
    return claimed;
  });
}

/** 续租：owner + token 任一不匹配即说明租约已被接管 */
export async function renewTaskLease(task: ClaimedTask): Promise<boolean> {
  const ts = now();
  const renewed = await execute(
    `UPDATE tasks SET lease_until = ?, lease_heartbeat_at = ?
      WHERE id = ? AND status = 'running' AND lease_owner = ? AND lease_token = ?`,
    [ts + LEASE_SECONDS, ts, task.id, task.lease_owner, task.lease_token],
  );
  return renewed.affectedRows === 1;
}

/**
 * 回收「申请上游后进程崩溃」留下的 creating 占位（Phase 5.3H 重写）。
 *
 * 旧实现：超宽限期 → 置失败 + 退款。这默认了「没有 taskId 就等于上游没建任务」，
 * 而进程恰好在「上游已创建、还没写回 taskId」时崩溃，就会造成
 * 「上游继续跑并计费、离火已退款」。
 *
 * 新实现只做三件事：
 *   1. 渠道声明了幂等创建 → 用**原幂等键**重放一次，问清楚到底建没建；
 *      建了就把任务恢复到 running（不退款），明确被拒才退款；
 *   2. 渠道没声明幂等 → 不允许重放，名额释放但钱转 review，留补偿记录；
 *   3. 本进程仍在等待上游的占位一律跳过（避免自己回收自己）。
 */
export interface AdmissionReapReport {
  scanned: number;
  recovered: number;
  refunded: number;
  reviewed: number;
  skipped: number;
}

export async function reapAbandonedAdmissions(
  log: { warn: (obj: unknown, msg?: string) => void } = { warn: () => undefined },
): Promise<AdmissionReapReport> {
  const cutoff = now() - ADMISSION_GRACE_SECONDS;
  const rows = await queryAll<TaskRow>(
    `SELECT * FROM tasks WHERE status = 'creating' AND created_at <= ? ORDER BY created_at LIMIT 20`,
    [cutoff],
  );
  const report: AdmissionReapReport = { scanned: 0, recovered: 0, refunded: 0, reviewed: 0, skipped: 0 };

  for (const row of rows) {
    report.scanned += 1;
    if (inflightAdmissions.has(row.id)) {
      // 本进程正在等这个上游响应：宽限期只是经验值，绝不能据此退款
      report.skipped += 1;
      continue;
    }

    try {
      const idempotencyKey = createIdempotencyKey(row.id);
      const replayable = await idempotentReplayAllowed(row.model);

      if (!replayable) {
        const handled = await handleCreateUnknown({
          taskId: row.id,
          userId: row.user_id,
          recordId: row.usage_record_id,
          modelId: row.model,
          requestId: null,
          idempotencyKey,
          verdict: {
            code: "create_unknown:admission_abandoned",
            detail: "准入占位超过宽限期，且可用渠道未声明幂等创建，无法核对上游",
            httpStatus: null,
          },
          source: "reap",
        });
        if (handled) report.reviewed += 1;
        else report.skipped += 1;
        log.warn({ taskId: row.id }, "回收超时未完成的准入占位：转人工核对（不自动退款）");
        continue;
      }

      const params = parseJson<Record<string, unknown>>(row.request, {});
      const outcome = await attemptCreateOnce(
        { userId: row.user_id, modelId: row.model, params, requestId: null, idempotencyKey },
        1,
      );

      if (outcome.kind === "accepted") {
        const confirmed = await confirmTaskCreated(row.id, row.user_id, {
          providerTaskId: outcome.providerTaskId,
          requestId: outcome.requestId,
          channelId: outcome.channelId,
          providerModel: outcome.providerModel,
        });
        if (confirmed) {
          report.recovered += 1;
          // 幂等记录可能停在 unknown（进程崩在写回之前）：重放确认后收敛为 accepted
          await setAcceptanceByTaskId(row.id, "accepted", outcome.providerTaskId);
          await auditSystem("video.admission_recovered", `task:${row.id}`, {
            providerTaskId: outcome.providerTaskId,
            channelId: outcome.channelId,
            reused: outcome.reused,
            idempotencyKey,
          });
          log.warn({ taskId: row.id, providerTaskId: outcome.providerTaskId }, "准入占位已通过幂等重放恢复");
        } else {
          report.skipped += 1;
        }
        continue;
      }

      if (outcome.kind === "not_accepted") {
        const refunded = await transaction(async () => {
          const moved = await execute(
            `UPDATE tasks SET status = 'failed', error_code = ?, finished_at = ?, lease_until = NULL
              WHERE id = ? AND status = 'creating'`,
            [outcome.code.slice(0, 60), now(), row.id],
          );
          if (moved.affectedRows === 0) return false;
          if (row.usage_record_id) await refund(row.usage_record_id, "admission_rejected");
          return true;
        });
        if (refunded) {
          report.refunded += 1;
          await setAcceptanceByTaskId(row.id, "not_accepted");
          await auditSystem("video.admission_rejected", `task:${row.id}`, {
            code: outcome.code,
            detail: outcome.detail,
            usageRecordId: row.usage_record_id,
            idempotencyKey,
          });
        } else {
          report.skipped += 1;
        }
        continue;
      }

      const handled = await handleCreateUnknown({
        taskId: row.id,
        userId: row.user_id,
        recordId: row.usage_record_id,
        modelId: row.model,
        requestId: null,
        idempotencyKey,
        verdict: { code: outcome.code, detail: outcome.detail, httpStatus: outcome.httpStatus },
        channelId: null,
        source: "reap",
      });
      if (handled) report.reviewed += 1;
      else report.skipped += 1;
    } catch (err) {
      report.skipped += 1;
      log.warn({ taskId: row.id, err: (err as Error)?.message ?? String(err) }, "准入占位回收失败，下轮重试");
    }
  }

  return report;
}

async function tick(log: { info: (obj: unknown, msg?: string) => void; warn: (obj: unknown, msg?: string) => void; error: (obj: unknown, msg?: string) => void }): Promise<void> {
  // 回收可能发起「幂等重放」的真实上游请求（最长到渠道超时），不能挡在轮询前面：
  // 否则一次重放会让所有任务的轮询停摆，租约还可能因此过期被别的实例接管。
  if (!reaping) {
    reaping = true;
    void reapAbandonedAdmissions(log)
      .catch((err) => log.warn({ err: (err as Error)?.message ?? String(err) }, "准入占位回收失败，下一轮重试"))
      .finally(() => {
        reaping = false;
      });
  }

  const claimed = await claimTasks(WORKER_ID, 10);
  for (const task of claimed) {
    // 认领次数耗尽：说明反复拿不到结果，按失败结算（退款在 failTask 内与状态迁移同事务）
    if (task.attempts > MAX_ATTEMPTS) {
      await failTask(task, "attempts_exhausted");
      continue;
    }
    try {
      await pollOne(task, log);
    } catch (err) {
      log.error({ taskId: task.id, err: (err as Error).message }, "任务轮询失败");
    }
  }
}

/** 任务类型 → 轮询端点。新增媒体类型时在这里注册，worker 主循环不需要改。 */
export const POLL_ROUTES: Record<string, (providerTaskId: string) => string> = {
  video: (id) => `/v1/videos/${encodeURIComponent(id)}`,
};

async function pollOne(task: ClaimedTask, log: { info: (obj: unknown, msg?: string) => void; warn: (obj: unknown, msg?: string) => void }): Promise<void> {
  if (!task.provider_task_id) return;

  // 长轮询期间持续续租；续租失败（被接管）只需停止写入，fencing 会拦下迟到的提交
  let lostLease = false;
  const heartbeat = setInterval(() => {
    void renewTaskLease(task)
      .then((ok) => {
        if (!ok) lostLease = true;
      })
      .catch(() => {
        lostLease = true;
      });
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  try {
    // 按任务类型选轮询端点：目前只有异步视频有轮询协议；图片/音频/文本若带 provider_task_id
    // 进来，不能拿视频端点去查（会把别人的任务当成自己的），未注册类型直接跳过本轮。
    if (!POLL_ROUTES[task.type]) {
      log.warn({ taskId: task.id, type: task.type }, "该任务类型暂无轮询协议，跳过本轮");
      return;
    }
    const pollPath = POLL_ROUTES[task.type](task.provider_task_id);
    const res = task.channel_id
      ? await pollVideoTask({
          modelId: task.model,
          providerTaskId: task.provider_task_id,
          pinnedChannelId: task.channel_id,
          call: { userId: task.user_id, requestId: task.provider_request_id },
          legacy: () => gatewayRequest(pollPath),
        })
      : await gatewayRequest(pollPath);
    if (res.status < 200 || res.status >= 300) {
      if (res.status === 404) await failTask(task, "provider_task_missing");
      return;
    }

    const payload = parseJson<{ status?: string; url?: string }>(res.body.toString("utf8"), {});
    const status = String(payload.status ?? "").toLowerCase();

    if (["failed", "error", "cancelled", "canceled"].includes(status)) {
      await failTask(task, "provider_failed");
      return;
    }

    if (!["succeeded", "completed", "success"].includes(status)) return;

    // 取产物：优先官方 content 接口，其次响应里的 url
    let buffer: Buffer | null = null;
    let mime = "video/mp4";
    const contentPath = `/v1/videos/${encodeURIComponent(task.provider_task_id)}/content`;
    const content = task.channel_id
      ? await fetchVideoContent({
          modelId: task.model,
          providerTaskId: task.provider_task_id,
          pinnedChannelId: task.channel_id,
          call: { userId: task.user_id, requestId: task.provider_request_id },
          legacy: () => gatewayRequest(contentPath, { maxBytes: env.limits.maxArtifactBytes }),
        })
      : await gatewayRequest(contentPath, { maxBytes: env.limits.maxArtifactBytes });
    if (content.status >= 200 && content.status < 300 && content.body.byteLength > 0) {
      buffer = content.body;
      mime = content.contentType.startsWith("video/") ? content.contentType : mime;
    } else if (payload.url) {
      // 上游返回的 URL 属于不受信任输入：只允许 https、拒绝内网、限制大小与类型
      try {
        const fetched = await safeFetch(payload.url, { maxBytes: env.limits.maxArtifactBytes, timeoutMs: 60_000 });
        if (fetched.status >= 200 && fetched.status < 300 && fetched.body.byteLength > 0) {
          buffer = fetched.body;
          if (fetched.contentType.startsWith("video/")) mime = fetched.contentType;
        }
      } catch (err) {
        log.warn({ taskId: task.id, err: (err as Error).message }, "产物地址下载被拒绝");
      }
    }

    if (!buffer) {
      await failTask(task, "artifact_missing");
      return;
    }

    // 真实类型校验：只收视频，且必须能被识别
    const detected = detectType(buffer.subarray(0, 64 * 1024));
    if (!detected || !detected.mime.startsWith("video/")) {
      await failTask(task, "artifact_invalid");
      return;
    }
    mime = detected.mime;

    // 先把产物落盘并登记，再原子迁移状态：上传失败不会留下「成功但没文件」的任务
    const key = `video:${newId()}`;
    await storage().put(key, buffer, mime);
    await execute(
      `INSERT INTO media (key, user_id, bytes, mime, created_at, confirmed_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [key, task.user_id, buffer.byteLength, mime, now(), now()],
    );

    if (lostLease) {
      // 已知失去租约：不再尝试提交，直接清理本次产物
      await discardArtifact(key);
      log.warn({ taskId: task.id }, "租约已被接管，丢弃本次轮询结果");
      return;
    }

    const upstreamCostMicros =
      task.channel_id && task.provider_model
        ? Number(
            (
              await queryOne<{ upstream_call_micros: number }>(
                `SELECT upstream_call_micros FROM channel_models WHERE channel_id = ? AND provider_model = ?`,
                [task.channel_id, task.provider_model],
              )
            )?.upstream_call_micros ?? 0,
          )
        : 0;
    const costCents = await getPriceCents(task.model);

    /**
     * 完成 + 结算在同一事务：
     * - 状态迁移带 fencing（owner + token），旧 Worker 的迟到提交会命中 0 行；
     * - 结算与状态同生共死，避免「任务成功但预扣永远挂着」。
     */
    const won = await transaction(async () => {
      const ok = await markTaskSucceeded(task, JSON.stringify({ mediaKey: key, mime, bytes: buffer.byteLength }));
      if (!ok) return false;
      if (task.usage_record_id) {
        await settle(task.usage_record_id, {
          costCents,
          gatewayRequestId: task.provider_task_id,
          channelId: task.channel_id,
          providerModel: task.provider_model,
          upstreamCostMicros,
          routeReason: task.channel_id ? "video" : "legacy_fallback",
        });
      }
      return true;
    });

    if (!won) {
      // 取消或已被别的实例接管：清理刚写入的产物即可。
      // 这里**不能退款**——取消路径已经退过；被别人接管时后续结算/退款由新持有者负责，
      // 这里再退一次会把「已成功」的任务变成免费。
      await discardArtifact(key);
      log.info({ taskId: task.id }, "任务已结束或租约丢失，丢弃迟到的产物");
      return;
    }

    if (task.channel_id) {
      await recordChannelAttempt({
        channelId: task.channel_id,
        modelId: task.model,
        ok: true,
        upstreamCostMicros,
        salesCents: costCents,
        latencyMs: task.created_at ? Math.max(0, now() - task.created_at) * 1000 : 0,
      });
    }
    log.info({ taskId: task.id, mediaKey: key }, "任务完成");
  } finally {
    clearInterval(heartbeat);
  }
}

/**
 * 带 fencing 的成功状态迁移：只有「仍是 running 且 owner/token 匹配」才能成功。
 * 返回 false 表示租约已被接管或任务已被取消 —— 调用方不得再动账。
 */
/** 从上游结果里取产物资产 id（创建方写入 result.assetId）；取不到就保持 NULL，不臆造。 */
export function assetIdOfResult(resultJson: string): string | null {
  try {
    const parsed = JSON.parse(resultJson) as Record<string, unknown>;
    const value = parsed?.assetId ?? parsed?.asset_id;
    return typeof value === "string" && value.trim() && value.length <= 64 ? value.trim() : null;
  } catch {
    return null;
  }
}

export async function markTaskSucceeded(task: ClaimedTask, resultJson: string): Promise<boolean> {
  // asset_id 用 COALESCE 写入：已有值不覆盖，缺失时才用结果里的产物补上。
  const claimed = await execute(
    `UPDATE tasks SET status = 'succeeded', result = ?, finished_at = ?, lease_until = NULL, lease_owner = NULL,
            asset_id = COALESCE(asset_id, ?)
      WHERE id = ? AND status = 'running' AND lease_owner = ? AND lease_token = ?`,
    [resultJson, now(), assetIdOfResult(resultJson), task.id, task.lease_owner, task.lease_token],
  );
  return claimed.affectedRows === 1;
}

async function discardArtifact(key: string): Promise<void> {
  await storage().remove(key).catch(() => undefined);
  await execute(`DELETE FROM media WHERE key = ?`, [key]);
}

async function getPriceCents(model: string): Promise<number> {
  return (await generationPriceOf(model))?.centsPerCall ?? 0;
}

export async function failTask(task: ClaimedTask, code: string): Promise<void> {
  // 状态迁移 + 退款在同一事务；两者都带 fencing 条件，旧 Worker 无法把别人接管的任务改失败
  await transaction(async () => {
    const moved = await execute(
      `UPDATE tasks SET status = 'failed', error_code = ?, finished_at = ?, lease_until = NULL, lease_owner = NULL
        WHERE id = ? AND status IN ('running','cancel_requested')
          AND lease_owner = ? AND lease_token = ?`,
      [code, now(), task.id, task.lease_owner, task.lease_token],
    );
    if (moved.affectedRows === 0) return;
    // refund 自身幂等；只有真正完成失败迁移的那一次才可能动账
    if (task.usage_record_id) await refund(task.usage_record_id, code);
  });
}

/**
 * 应用取消结论：只有「上游明确确认 cancelled」**且**「费用零确认」才自动退款；
 * 其余情况一律「任务置 canceled + 钱转 review + 补偿记录」。
 * 取消成功但费用未知（charge_unknown）同样走 review —— 停了不等于没计费。
 *
 * 这里不抛异常：取消接口本身已经返回 200，客户端看到的是「已请求取消」，
 * 真正的账务结论由管理员在 review 队列里处理。
 */
async function applyCancelOutcome(input: {
  task: TaskRow;
  recordId: number | null;
  attempt: CancelAttempt;
  providerState: { state: ProviderTaskState; httpStatus: number | null; detail: string; charge: ChargeSignal } | null;
  /** 本次取消可以依据的费用信号；没有上游任务时由调用方显式声明「确定未产生费用」 */
  charge: ChargeSignal;
}): Promise<{
  moneyStatus: "refunded" | "settled" | "review" | "unchanged";
  chargedCents: number | null;
  chargeOutcome: ChargeSignal["outcome"];
}> {
  const { task, attempt, charge } = input;

  /** 收尾：任务置 canceled，并按结论动账或转人工（同一事务） */
  const settleTask = async (mode: "refund" | "settle" | "review") => {
    const code =
      mode === "review"
        ? // 取消已确认但费用不确认时，用独立错误码，避免运营把它当成「取消失败」
          attempt.outcome === "cancelled"
          ? "cancel_charge_unverified"
          : `cancel_unconfirmed:${attempt.outcome}`
        : mode === "settle"
          ? "canceled_charged"
          : null;

    return transaction(async () => {
      const res = await execute(
        `UPDATE tasks
            SET status = 'canceled', error_code = ?, finished_at = ?, lease_until = NULL, lease_owner = NULL,
                result = COALESCE(result, ?)
          WHERE id = ? AND status = 'cancel_requested'`,
        [
          code ? code.slice(0, 60) : null,
          now(),
          JSON.stringify({
            cancelOutcome: attempt.outcome,
            cancelDetail: attempt.detail,
            chargeOutcome: charge.outcome,
            chargeReason: charge.reason,
            chargeEvidence: charge.evidence,
            chargeContractVerified: charge.contractVerified,
            chargeSource: charge.source,
            providerState: input.providerState ? { state: input.providerState.state, httpStatus: input.providerState.httpStatus } : null,
          }),
          task.id,
        ],
      );
      if (res.affectedRows === 0) return false;
      if (!input.recordId) return true;
      if (mode === "refund") {
        await refund(input.recordId, "canceled");
      } else if (mode === "settle") {
        // 按上游显式给出的实际费用结算；重复调用由 billing 的条件迁移兜底
        await settle(input.recordId, {
          costCents: charge.costCents ?? 0,
          gatewayRequestId: task.provider_task_id,
          channelId: task.channel_id,
          providerModel: task.provider_model,
          routeReason: "video_cancel",
        });
      } else {
        await markUsageReview(input.recordId, code!);
      }
      return true;
    });
  };

  /* ---------- 1. 只有 cancelled / already_finished 才可能自动结账 ---------- */
  const chargeDecidable = attempt.outcome === "cancelled" || attempt.outcome === "already_finished";

  if (chargeDecidable && chargeAllowsFullRefund(charge)) {
    const moved = await settleTask("refund");
    return {
      moneyStatus: moved ? "refunded" : "unchanged",
      chargedCents: moved ? 0 : null,
      chargeOutcome: charge.outcome,
    };
  }

  if (chargeDecidable && chargeHasAmount(charge)) {
    const moved = await settleTask("settle");
    return {
      moneyStatus: moved ? "settled" : "unchanged",
      chargedCents: moved ? charge.costCents : null,
      chargeOutcome: charge.outcome,
    };
  }

  /* ---------- 2. 其余情况：费用未知或取消未确认 → 人工复核 ---------- */
  const moved = await settleTask("review");
  if (!moved) {
    return { moneyStatus: "unchanged", chargedCents: null, chargeOutcome: charge.outcome };
  }

  await recordCompensation({
    kind: "cancel_unconfirmed",
    userId: task.user_id,
    model: task.model,
    endpoint: "video-cancel",
    usageRecordId: input.recordId,
    taskId: task.id,
    channelId: task.channel_id,
    providerModel: task.provider_model,
    providerTaskId: task.provider_task_id,
    providerRequestId: task.provider_request_id,
    idempotencyKey: createIdempotencyKey(task.id),
    lastError: attempt.detail,
    providerResult: {
      cancelOutcome: attempt.outcome,
      cancelHttpStatus: attempt.httpStatus,
      chargeOutcome: charge.outcome,
      chargeReason: charge.reason,
      chargeEvidence: charge.evidence,
      chargeCents: charge.costCents,
      chargeContractVerified: charge.contractVerified,
      chargeSource: charge.source,
      providerState: input.providerState
        ? { state: input.providerState.state, httpStatus: input.providerState.httpStatus }
        : null,
      at: now(),
    },
    // 有上游任务 ID 时可以先让核对器去看一眼；没有就只能人工
    needsAttention: !task.provider_task_id,
  });

  await auditSystem("video.cancel_unconfirmed", `task:${task.id}`, {
    providerTaskId: task.provider_task_id,
    cancelOutcome: attempt.outcome,
    cancelDetail: attempt.detail,
    cancelHttpStatus: attempt.httpStatus,
    chargeOutcome: charge.outcome,
    chargeReason: charge.reason,
    chargeEvidence: charge.evidence,
    chargeCents: charge.costCents,
    chargeContractVerified: charge.contractVerified,
    chargeSource: charge.source,
    usageRecordId: input.recordId,
    refunded: false,
  });

  return { moneyStatus: "review", chargedCents: null, chargeOutcome: charge.outcome };
}

/**
 * 同键重试：把原请求的结论原样返回（Phase 5.3I）。
 *
 * 这里**不**重新创建上游任务，也不重新扣款：
 * - accepted   → 202 + 原 taskId（客户端可以继续轮询任务）
 * - unknown    → 503 + 原 taskId（提示走人工核对，且禁止换新键重复提交）
 * - not_accepted → 原 HTTP 状态与错误码（客户端可以安全地用新键重试）
 */
async function replayIdempotentRequest(reply: FastifyReply, record: RequestRecord) {
  const task = record.task_id
    ? await queryOne<TaskRow>(`SELECT * FROM tasks WHERE id = ?`, [record.task_id])
    : undefined;

  if (record.status === "accepted") {
    return ok(
      reply,
      {
        taskId: record.task_id,
        providerTaskId: record.provider_task_id,
        status: task?.status ?? "running",
        acceptance: "accepted",
        replayed: true,
        requestId: record.id,
      },
      202,
    );
  }

  if (record.status === "unknown") {
    throw new ApiError(503, "task_created_unknown", "原请求结果未确认，费用待人工核对；请勿用新键重复提交", {
      taskId: record.task_id,
      requestId: record.id,
      replayed: true,
      acceptance: "unknown",
    });
  }

  if (record.status === "not_accepted") {
    const status = record.response_status && record.response_status >= 400 ? record.response_status : 409;
    throw new ApiError(status, record.response_code ?? "provider_create_rejected", record.last_error ?? "原请求未被上游受理", {
      taskId: record.task_id,
      requestId: record.id,
      replayed: true,
      acceptance: "not_accepted",
    });
  }

  throw new ApiError(409, "request_in_progress", "原请求仍在处理中，请稍后重试", {
    requestId: record.id,
    taskId: record.task_id,
  });
}

export interface SubmitMediaTaskInput {
  userId: number;
  requestId: string;
  modelId: string;
  /** 模型参数（已去掉业务字段） */
  modelInput: Record<string, unknown>;
  projectId?: string | null;
  nodeId?: string | null;
  idempotencyKey?: string | null;
  /** 与 fastify req.log 兼容；无请求上下文时（如批量脚本）传 console */
  role?: string;
  log: { info: (obj: unknown, msg?: string) => void; warn: (obj: unknown, msg?: string) => void; error: (obj: unknown, msg?: string) => void };
}

export type SubmitMediaTaskResult =
  | { kind: "replay"; record: RequestRecord }
  | { kind: "created"; taskId: string; providerTaskId: string | null; status: "running" };

/**
 * 统一媒体任务提交入口（v1.0 E）。
 * ------------------------------------------------------------
 * 画布、短剧工坊等所有异步视频任务都从这里进入，复用同一套：
 * 参数校验 → 幂等占键 → 预扣 → 准入占位 → 上游创建 → 转正式任务。
 * 任务表、租约与 fencing token 不变；本函数不新建第二套任务系统。
 * 失败一律以 ApiError 抛出，调用方按 status/code 处理。
 */
export async function submitMediaTask(input: SubmitMediaTaskInput): Promise<SubmitMediaTaskResult> {
  const { userId, modelId, modelInput, log } = input;
  const projectId = input.projectId ? input.projectId : null;
  const nodeId = input.nodeId ? input.nodeId : null;
  const endpoint = "video-generations";

  const model = await requireUsableModel(modelId, "video");
  const price = await generationPriceOf(modelId);
  if (!price || !price.enabled) throw new ApiError(400, "model_not_priced", `模型 ${modelId} 未设置按次价格`);
  const params = pickParams(model, modelInput, ["prompt"]);
  // 会员档位在预扣之前判定：无有效会员直接 403，不产生费用（与同步端点一致）
  if (!(await allowsTier(userId, input.role ?? "user", model.accessTier))) {
    throw new ApiError(403, "membership_required", `模型 ${modelId} 需要会员权益`);
  }

  /* ---------- 1) 客户端请求幂等 ---------- */
  const idemKey = normalizeIdempotencyKey(input.idempotencyKey ?? undefined);
  let requestRecord: RequestRecord | null = null;
  if (idemKey) {
    const claim = await claimRequest({
      userId,
      endpoint,
      key: idemKey,
      fingerprint: fingerprintOf({ model: modelId, params, projectId, nodeId }),
    });
    if (claim.kind === "conflict") {
      throw new ApiError(409, "idempotency_key_reused", "该 Idempotency-Key 已用于不同的请求参数", {
        requestId: claim.record.id,
        originalTaskId: claim.record.task_id,
      });
    }
    if (claim.kind === "in_progress") {
      throw new ApiError(409, "request_in_progress", "相同请求正在处理中，请稍后重试或查询原请求状态", {
        requestId: claim.record.id,
        taskId: claim.record.task_id,
        retryAfterSeconds: 30,
      });
    }
    if (claim.kind === "replay") return { kind: "replay", record: claim.record };
    requestRecord = claim.record;
  }

  // 2) 预扣：失败时释放幂等占用
  let recordId: number;
  try {
    ({ recordId } = await reserve({
      userId,
      cents: price.centsPerCall,
      model: modelId,
      endpoint,
      idempotencyKey: idemKey ? `${endpoint}:${idemKey}:${requestRecord?.attempts ?? 1}` : null,
    }));
  } catch (err) {
    if (requestRecord) await abandonRequest(requestRecord.id, err instanceof ApiError ? err.code : "reserve_failed");
    throw err;
  }

  // 3) 事务内占名额；任务行与幂等记录在同一事务里绑定
  let taskId: string;
  try {
    taskId = await admitTaskSlot({
      userId,
      projectId,
      nodeId,
      modelId,
      requestJson: JSON.stringify(params),
      usageRecordId: recordId,
      idempotencyRecordId: requestRecord?.id ?? null,
    });
  } catch (err) {
    await refund(recordId, err instanceof ApiError ? err.code : "admission_failed");
    if (requestRecord) await abandonRequest(requestRecord.id, err instanceof ApiError ? err.code : "admission_failed");
    throw err;
  }

  inflightAdmissions.add(taskId);
  let outcome: UpstreamCreateOutcome;
  try {
    outcome = await createUpstreamTask({
      userId,
      modelId,
      params,
      requestId: input.requestId,
      idempotencyKey: createIdempotencyKey(taskId),
    });
  } finally {
    inflightAdmissions.delete(taskId);
  }

  // 3b) 上游明确未受理：有可靠证据才退款
  if (outcome.kind === "not_accepted") {
    const httpStatus = outcome.httpStatus && outcome.httpStatus >= 400 ? outcome.httpStatus : 502;
    await abortTaskAdmission(taskId, userId, outcome.code);
    await refund(recordId, outcome.code);
    if (requestRecord) {
      await markNotAccepted(requestRecord.id, { taskId, code: outcome.code, httpStatus, detail: outcome.detail });
    }
    await auditSystem("video.rejection_rule_applied", `task:${taskId}`, {
      ruleId: outcome.rejectionRuleId ?? null,
      httpStatus,
      code: outcome.code,
      providerType: "see_rule",
    });
    if (outcome.passthrough) throw outcome.passthrough;
    throw new ApiError(httpStatus >= 500 ? 502 : httpStatus, "upstream_error", outcome.detail);
  }

  // 3c) 结果未知：任务置失败释放名额，但钱不能退
  if (outcome.kind === "unknown") {
    if (requestRecord) {
      await markUnknown(requestRecord.id, { taskId, code: outcome.code, httpStatus: outcome.httpStatus, detail: outcome.detail, reason: "create_unknown" });
    }
    await handleCreateUnknown({
      taskId,
      userId,
      recordId,
      modelId,
      requestId: input.requestId,
      idempotencyKey: createIdempotencyKey(taskId),
      verdict: { code: outcome.code, detail: outcome.detail, httpStatus: outcome.httpStatus },
      source: "create",
    });
    throw new ApiError(503, "task_created_unknown", "上游结果未确认，费用已转入人工核对，请勿重复提交", {
      taskId,
      requestId: requestRecord?.id ?? null,
    });
  }

  // 3d) 上游已创建：转正式任务
  try {
    const confirmed = await confirmTaskCreated(taskId, userId, {
      providerTaskId: outcome.providerTaskId,
      requestId: outcome.requestId,
      channelId: outcome.channelId,
      providerModel: outcome.providerModel,
    });
    if (!confirmed) throw new Error("准入占位已失效（可能已被回收）");
  } catch (err) {
    const cancel = await handlePersistFailure({
      taskId,
      userId,
      recordId,
      modelId,
      requestId: input.requestId,
      providerTaskId: outcome.providerTaskId,
      providerRequestId: outcome.requestId,
      channelId: outcome.channelId,
      providerModel: outcome.providerModel,
      providerType: outcome.providerType,
      idempotencyKey: createIdempotencyKey(taskId),
      cause: (err as Error).message,
    });
    log.error({ taskId, providerTaskId: outcome.providerTaskId, cancelOutcome: cancel.outcome, err: (err as Error).message }, "任务落库失败，已按取消结论处理账务");
    throw new ApiError(503, "task_persist_failed", cancel.outcome === "cancelled" ? "任务创建失败，请稍后重试" : "任务创建结果待核对，费用已冻结");
  }

  if (requestRecord) {
    await markAccepted(requestRecord.id, { taskId, providerType: outcome.providerType, providerTaskId: outcome.providerTaskId, responseStatus: 202 });
  }
  log.info({ taskId, providerTaskId: outcome.providerTaskId, providerRequestId: outcome.requestId, channelId: outcome.channelId, createAttempts: outcome.attempts, idempotentReuse: outcome.reused }, "视频任务已创建");
  return { kind: "created", taskId, providerTaskId: outcome.providerTaskId, status: "running" };
}

/* ------------------------------ 路由 ------------------------------ */

export default async function taskRoutes(app: FastifyInstance): Promise<void> {
  /** 创建视频任务：薄包装，统一走 submitMediaTask（短剧批量等模块也走同一入口） */
  app.post("/api/generate/video-generations", { preHandler: requireUser }, async (req, reply) => {
    const body = asObject(req.body);
    const modelId = asString(body.model, "model", { max: 120 });
    const { projectId: rawProjectId, nodeId: rawNodeId, keySource, byokChannelId, apiKeyId, ...modelInput } = body;
    if (keySource === "byok") {
      throw new ApiError(400, "byok_video_unsupported", "BYOK 目前不支持视频任务，请改用平台额度或自定义渠道");
    }
    if (byokChannelId || apiKeyId) {
      throw new ApiError(400, "key_source_mismatch", "byokChannelId 只能与 keySource=byok 一起使用");
    }
    const result = await submitMediaTask({
      userId: req.user!.id,
      role: req.user!.role,
      requestId: req.id,
      modelId,
      modelInput,
      projectId: rawProjectId ? asString(rawProjectId, "projectId", { max: 64 }) : null,
      nodeId: rawNodeId ? asString(rawNodeId, "nodeId", { max: 64 }) : null,
      idempotencyKey: req.headers["idempotency-key"] as string | undefined,
      log: req.log,
    });
    if (result.kind === "replay") return replayIdempotentRequest(reply, result.record);
    return ok(reply, { taskId: result.taskId, providerTaskId: result.providerTaskId, status: result.status }, 202);
  });

  app.get("/api/tasks", { preHandler: requireUser }, async (req, reply) => {
    const { limit, offset, page } = pageOf(req.query as Record<string, unknown>, 20, 100);
    const query = req.query as Record<string, unknown>;
    const status = String(query.status ?? "");
    const type = String(query.type ?? "");
    const clauses = ["user_id = ?", "type <> 'local_bridge'"];
    const params: unknown[] = [req.user!.id];
    if (status) {
      clauses.push("status = ?");
      params.push(status);
    }
    if (type) {
      clauses.push("type = ?");
      params.push(type);
    }
    const where = clauses.join(" AND ");

    const rows = await queryAll<TaskRow>(`SELECT * FROM tasks WHERE ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM tasks WHERE ${where}`, params);
    return ok(reply, { items: rows.map(shape), total: Number(total?.n ?? 0), page, limit });
  });

  app.get("/api/tasks/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await queryOne<TaskRow>(`SELECT * FROM tasks WHERE id = ? AND user_id = ? AND type <> 'local_bridge'`, [id, req.user!.id]);
    if (!row) throw new ApiError(404, "task_not_found", "任务不存在");
    return ok(reply, shape(row));
  });

  /**
   * 查询某个 Idempotency-Key 的处理状态（Phase 5.3I）。
   *
   * 客户端在超时后应先用它确认原请求是否已经受理，而不是换一个新键重试 ——
   * 换新键会创建第二个上游任务。
   */
  app.get("/api/idempotency/:key", { preHandler: requireUser }, async (req, reply) => {
    const { key } = req.params as { key: string };
    const query = req.query as Record<string, unknown>;
    const endpoint = query.endpoint ? String(query.endpoint).slice(0, 64) : "video-generations";
    const record = await getRequest(req.user!.id, endpoint, key);
    if (!record) throw new ApiError(404, "request_not_found", "没有找到该 Idempotency-Key 对应的请求");
    const task = record.task_id
      ? await queryOne<TaskRow>(`SELECT * FROM tasks WHERE id = ?`, [record.task_id])
      : undefined;
    return ok(reply, {
      requestId: record.id,
      key: record.idempotency_key,
      endpoint: record.endpoint,
      status: record.status,
      acceptance: record.acceptance,
      taskId: record.task_id,
      taskStatus: task?.status ?? null,
      providerTaskId: record.provider_task_id,
      unknownReason: record.unknown_reason,
      createdAt: record.created_at,
      updatedAt: record.updated_at,
    });
  });

  /** 重试已失败/已取消的任务：按原请求参数重新走统一入口，不新建任务系统 */
  app.post("/api/tasks/:id/retry", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const userId = req.user!.id;
    const row = await queryOne<TaskRow>(`SELECT * FROM tasks WHERE id = ? AND user_id = ? AND type <> 'local_bridge'`, [id, userId]);
    if (!row) throw new ApiError(404, "task_not_found", "任务不存在");
    if (!["failed", "canceled"].includes(row.status)) throw new ApiError(409, "not_retryable", "只有失败或已取消的任务可以重试");
    const request = parseJson<Record<string, unknown>>(row.request, {});
    const result = await submitMediaTask({
      userId,
      role: req.user!.role,
      requestId: req.id,
      modelId: row.model,
      modelInput: request,
      projectId: row.project_id,
      nodeId: row.node_id,
      log: req.log,
    });
    if (result.kind === "replay") return replayIdempotentRequest(reply, result.record);
    return ok(reply, { taskId: result.taskId, providerTaskId: result.providerTaskId, status: result.status, retriedFrom: id }, 202);
  });

  app.post("/api/tasks/:id/cancel", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await queryOne<TaskRow>(`SELECT * FROM tasks WHERE id = ? AND user_id = ? AND type <> 'local_bridge'`, [id, req.user!.id]);
    if (!row) throw new ApiError(404, "task_not_found", "任务不存在");
    if (!["queued", "running"].includes(row.status)) throw new ApiError(409, "not_cancelable", "该任务已结束");

    // 先占位：并发取消/完成时只有一个能拿到 cancel_requested
    const claimed = await execute(
      `UPDATE tasks SET status = 'cancel_requested' WHERE id = ? AND user_id = ? AND status IN ('queued','running')`,
      [id, req.user!.id],
    );
    if (claimed.affectedRows === 0) throw new ApiError(409, "not_cancelable", "该任务已结束");

    // 没有上游任务 ID：可以确定上游从未创建过任务，也就不存在任何费用。
    // 这是唯一允许「不做上游取消也全额退款」的场景。
    if (!row.provider_task_id) {
      const applied = await applyCancelOutcome({
        task: row,
        recordId: row.usage_record_id,
        attempt: { outcome: "cancelled", detail: "没有上游任务 ID，本地直接停止", httpStatus: null, charge: noUpstreamTaskCharge() },
        providerState: null,
        // 内部不变式：本地从未拿到 providerTaskId → 没有上游任务 → 没有上游费用。
        // 与「渠道合同确认免费」是两回事，chargeAllowsFullRefund 会识别 source。
        charge: noUpstreamTaskCharge(),
      });
      return ok(reply, { canceled: true, outcome: "cancelled", verified: true, moneyStatus: applied.moneyStatus });
    }

    // 请上游停：只改数据库会让上游继续跑、继续计费。
    // Phase 5.3H：取消结果必须落到五种结论之一，只有 cancelled 才允许自动退款。
    const attempt = await cancelUpstream({
      providerTaskId: row.provider_task_id,
      channelId: row.channel_id,
      modelId: row.model,
      userId: row.user_id,
      requestId: req.id,
    });

    // 上游说"已经结束"时，再取一次最终状态与费用字段：
    // 任务结束不等于费用已知，但上游如果显式给了金额/免费标记，就以它为准。
    const providerState =
      attempt.outcome === "already_finished"
        ? await observeProviderTask({
            providerTaskId: row.provider_task_id,
            channelId: row.channel_id,
            modelId: row.model,
            userId: row.user_id,
            requestId: req.id,
          })
        : null;

    const charge = providerState?.charge ?? attempt.charge;
    const applied = await applyCancelOutcome({
      task: row,
      recordId: row.usage_record_id,
      attempt,
      providerState,
      charge,
    });

    req.log.info(
      {
        taskId: id,
        cancelOutcome: attempt.outcome,
        httpStatus: attempt.httpStatus,
        chargeOutcome: charge.outcome,
        moneyStatus: applied.moneyStatus,
      },
      "任务取消结果",
    );
    return ok(reply, {
      canceled: true,
      outcome: attempt.outcome,
      verified: attempt.outcome === "cancelled",
      chargeOutcome: applied.chargeOutcome,
      moneyStatus: applied.moneyStatus,
      chargedCents: applied.chargedCents,
    });
  });
}
