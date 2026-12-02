/**
 * 上游补偿与核对（Phase 5.3H）。
 *
 * 解决的问题：视频任务的上游调用存在「说不清」的窗口 ——
 *   - 创建请求超时 / 连接中断，上游可能已经建好任务；
 *   - 上游已返回 taskId，但本地落库失败或进程崩溃；
 *   - 用户取消时上游不支持取消 / 取消失败 / 取消超时。
 *
 * 设计边界（重要，避免账务被二次修改）：
 *   1. 本模块**不持有金额**，也**不直接改余额**。钱始终在 usage_records 里，
 *      状态迁移只走 reserved → review → settled / refunded。
 *   2. 唯一允许的自动退款：`create_unknown` 通过幂等重放**确认上游从未创建**
 *      （明确 4xx 拒绝）。其余情况一律只给结论、不动账，等人工处置。
 *   3. 每条补偿都有 dedupe_key，重复的取消/落库失败不会产生多条记录；
 *      核对进度用 lease_owner + lease_until 做 CAS，多个 Worker 不会同时处理同一条。
 *
 * 对外入口：
 *   - recordCompensation   记录一次「需要核对」的事实（幂等）
 *   - runCompensationPass  扫一批到期记录并核对（可手动调用，便于测试）
 *   - start/stopTaskCompensationWorker  生产环境的周期执行（全局唯一租约）
 */

import { randomUUID } from "node:crypto";

import { env } from "../env.ts";
import { now, parseJson } from "../db.ts";
import { execute, queryAll, queryOne, transaction } from "../dal/index.ts";
import { auditSystem } from "../core/audit.ts";
import { withWorkerLease } from "../core/worker-lease.ts";
import { gatewayRequest } from "../core/gateway.ts";
import { pollVideoTask } from "../core/channel/executor.ts";
import { classifyProviderState, type ProviderTaskState } from "../core/upstream-outcome.ts";

/** 补偿类型：一条记录只描述一件事 */
export type CompensationKind =
  /** 创建请求结果未知（超时、响应丢失、2xx 无 ID） */
  | "create_unknown"
  /** 上游已创建，但本地落库失败 / 被回收，取消结果也未确认 */
  | "persist_unconfirmed"
  /** 用户取消，但上游取消未确认 */
  | "cancel_unconfirmed";

export type CompensationStatus = "pending" | "checking" | "needs_attention" | "resolved" | "exhausted";

export interface CompensationRow {
  id: string;
  dedupe_key: string;
  kind: CompensationKind;
  status: CompensationStatus;
  user_id: number;
  usage_record_id: number | null;
  task_id: string | null;
  model: string;
  endpoint: string;
  provider_type: string | null;
  channel_id: string | null;
  provider_model: string | null;
  provider_task_id: string | null;
  provider_request_id: string | null;
  idempotency_key: string | null;
  attempts: number;
  last_error: string | null;
  provider_result: string | null;
  next_check_at: number;
  lease_owner: string | null;
  lease_until: number | null;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
}

export interface RecordCompensationInput {
  kind: CompensationKind;
  userId: number;
  model: string;
  endpoint?: string;
  usageRecordId?: number | null;
  taskId?: string | null;
  providerType?: string | null;
  channelId?: string | null;
  providerModel?: string | null;
  providerTaskId?: string | null;
  providerRequestId?: string | null;
  idempotencyKey?: string | null;
  lastError?: string | null;
  providerResult?: unknown;
  /** 首次核对时间；默认 60 秒后 */
  nextCheckAt?: number;
  /** 已经可以确定无法自动核对（例如 Provider 无幂等能力）→ 直接进入人工队列 */
  needsAttention?: boolean;
}

/** 去重键：同一任务 / 同一条预扣的同一类事件只允许一条 */
export function dedupeKeyOf(kind: CompensationKind, taskId: string | null, usageRecordId: number | null): string {
  return `${kind}:${taskId ?? "-"}:${usageRecordId ?? "-"}`;
}

/**
 * 记录一条待核对事实。
 *
 * 幂等：dedupe_key 唯一索引 + ON CONFLICT DO NOTHING；
 * 已存在时把新的证据合并进去（provider_task_id 等），不新建记录。
 */
export async function recordCompensation(input: RecordCompensationInput): Promise<string> {
  const ts = now();
  const id = `cmp_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const dedupe = dedupeKeyOf(input.kind, input.taskId ?? null, input.usageRecordId ?? null);
  const status: CompensationStatus = input.needsAttention ? "needs_attention" : "pending";
  const nextCheckAt = input.needsAttention ? ts : (input.nextCheckAt ?? ts + 60);

  await execute(
    `INSERT INTO task_compensations
       (id, dedupe_key, kind, status, user_id, usage_record_id, task_id, model, endpoint,
        provider_type, channel_id, provider_model, provider_task_id, provider_request_id, idempotency_key,
        attempts, last_error, provider_result, next_check_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
     ON CONFLICT(dedupe_key) DO NOTHING`,
    [
      id,
      dedupe,
      input.kind,
      status,
      input.userId,
      input.usageRecordId ?? null,
      input.taskId ?? null,
      input.model,
      input.endpoint ?? "",
      input.providerType ?? null,
      input.channelId ?? null,
      input.providerModel ?? null,
      input.providerTaskId ?? null,
      input.providerRequestId ?? null,
      input.idempotencyKey ?? null,
      input.lastError ? input.lastError.slice(0, 500) : null,
      input.providerResult === undefined ? null : JSON.stringify(input.providerResult).slice(0, 4000),
      nextCheckAt,
      ts,
      ts,
    ],
  );

  const row = await queryOne<{ id: string }>(`SELECT id FROM task_compensations WHERE dedupe_key = ?`, [dedupe]);
  return row?.id ?? id;
}

/** 后续才知道的上游标识补写进已有补偿（例如落库失败后拿到了 taskId） */
export async function attachProviderTask(
  compensationId: string,
  input: {
    providerTaskId?: string | null;
    providerRequestId?: string | null;
    channelId?: string | null;
    providerModel?: string | null;
    providerType?: string | null;
    taskId?: string | null;
  },
): Promise<void> {
  await execute(
    `UPDATE task_compensations
        SET provider_task_id = COALESCE(?, provider_task_id),
            provider_request_id = COALESCE(?, provider_request_id),
            channel_id = COALESCE(?, channel_id),
            provider_model = COALESCE(?, provider_model),
            provider_type = COALESCE(?, provider_type),
            task_id = COALESCE(?, task_id),
            updated_at = ?
      WHERE id = ?`,
    [
      input.providerTaskId ?? null,
      input.providerRequestId ?? null,
      input.channelId ?? null,
      input.providerModel ?? null,
      input.providerType ?? null,
      input.taskId ?? null,
      now(),
      compensationId,
    ],
  );
}

export async function getCompensation(id: string): Promise<CompensationRow | undefined> {
  return queryOne<CompensationRow>(`SELECT * FROM task_compensations WHERE id = ?`, [id]);
}

export async function listCompensations(filter: {
  status?: string;
  kind?: string;
  usageRecordId?: number | null;
  taskId?: string | null;
  limit?: number;
} = {}): Promise<CompensationRow[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter.kind) {
    clauses.push("kind = ?");
    params.push(filter.kind);
  }
  if (filter.usageRecordId) {
    clauses.push("usage_record_id = ?");
    params.push(filter.usageRecordId);
  }
  if (filter.taskId) {
    clauses.push("task_id = ?");
    params.push(filter.taskId);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return queryAll<CompensationRow>(
    `SELECT * FROM task_compensations ${where} ORDER BY created_at DESC LIMIT ?`,
    [...params, Math.max(1, Math.min(200, filter.limit ?? 50))],
  );
}

/* ------------------------------ 认领与核对 ------------------------------ */

const LEASE_SECONDS = 90;

/**
 * 认领到期的补偿记录。
 *
 * 与任务认领同构：PostgreSQL 用 FOR UPDATE SKIP LOCKED，SQLite 用条件 UPDATE + affectedRows。
 * `status='checking' 且租约过期` 也要能被重新认领，否则一个崩掉的 Worker 会把记录永久卡住。
 */
export async function claimCompensations(owner: string, limit: number): Promise<CompensationRow[]> {
  const ts = now();
  return transaction(async (tx) => {
    const due = await tx.queryAll<CompensationRow>(
      `SELECT * FROM task_compensations
        WHERE (status = 'pending' AND next_check_at <= ?)
           OR (status = 'checking' AND (lease_until IS NULL OR lease_until <= ?))
        ORDER BY next_check_at LIMIT ?`,
      [ts, ts, limit],
      { lock: "update-skip-locked" },
    );

    const claimed: CompensationRow[] = [];
    for (const row of due) {
      const res = await tx.execute(
        `UPDATE task_compensations
            SET status = 'checking', lease_owner = ?, lease_until = ?, attempts = attempts + 1, updated_at = ?
          WHERE id = ?
            AND (status = 'pending' OR (status = 'checking' AND (lease_until IS NULL OR lease_until <= ?)))`,
        [owner, ts + LEASE_SECONDS, ts, row.id, ts],
      );
      if (res.affectedRows === 1) {
        claimed.push({ ...row, status: "checking", lease_owner: owner, lease_until: ts + LEASE_SECONDS, attempts: row.attempts + 1 });
      }
    }
    return claimed;
  });
}

/** 结束一次核对：带 fencing（owner 必须仍是自己） */
async function finish(
  row: CompensationRow,
  owner: string,
  update: { status: CompensationStatus; providerResult?: unknown; lastError?: string | null; nextCheckAt?: number },
): Promise<boolean> {
  const ts = now();
  const resolvedAt = update.status === "resolved" ? ts : null;
  const res = await execute(
    `UPDATE task_compensations
        SET status = ?, provider_result = COALESCE(?, provider_result), last_error = COALESCE(?, last_error),
            next_check_at = ?, lease_owner = NULL, lease_until = NULL, updated_at = ?,
            resolved_at = COALESCE(?, resolved_at)
      WHERE id = ? AND status = 'checking' AND lease_owner = ?`,
    [
      update.status,
      update.providerResult === undefined ? null : JSON.stringify(update.providerResult).slice(0, 4000),
      update.lastError ? update.lastError.slice(0, 500) : null,
      update.nextCheckAt ?? ts + backoffSeconds(row.attempts),
      ts,
      resolvedAt,
      row.id,
      owner,
    ],
  );
  return res.affectedRows === 1;
}

function backoffSeconds(attempts: number): number {
  const base = env.video.compensationBackoffSeconds;
  // 指数退避但封顶 30 分钟：核对频率要够低以免打扰上游，也要够高以便及时结案
  return Math.min(1800, base * Math.max(1, Math.min(8, attempts)));
}

/** 读一次上游任务状态；不做任何账务动作 */
async function readProviderState(row: CompensationRow): Promise<{ state: ProviderTaskState; httpStatus: number | null; detail: string }> {
  if (!row.provider_task_id) return { state: "unknown", httpStatus: null, detail: "缺少上游任务 ID" };
  const path = `/v1/videos/${encodeURIComponent(row.provider_task_id)}`;
  try {
    const res = row.channel_id
      ? await pollVideoTask({
          modelId: row.model,
          providerTaskId: row.provider_task_id,
          pinnedChannelId: row.channel_id,
          call: { userId: row.user_id, requestId: row.provider_request_id },
          legacy: () => gatewayRequest(path),
        })
      : await gatewayRequest(path);
    return {
      state: classifyProviderState(res.status, res.body),
      httpStatus: res.status,
      detail: `HTTP ${res.status}`,
    };
  } catch (err) {
    return { state: "unknown", httpStatus: null, detail: (err as Error).message.slice(0, 200) };
  }
}

/**
 * 核对一条记录。
 *
 * 结论只有四种去向：
 *   - resolved         ：确认无需处置（例如幂等重放被明确拒绝、任务已结束且账务已人工处理）
 *   - needs_attention  ：查清了，但必须人来决定（上游仍在跑、已完成、任务不存在）
 *   - pending          ：还没查清，按退避继续
 *   - exhausted        ：重试次数耗尽
 */
async function checkOne(row: CompensationRow, owner: string, actor: string): Promise<void> {
  const attemptsExhausted = row.attempts >= env.video.compensationMaxAttempts;

  /* ---------- 1. 已知上游任务 ID：直接问上游 ---------- */
  if (row.provider_task_id) {
    const observed = await readProviderState(row);
    const usage = row.usage_record_id
      ? await queryOne<{ status: string }>(`SELECT status FROM usage_records WHERE id = ?`, [row.usage_record_id])
      : undefined;

    if (observed.state === "running") {
      if (attemptsExhausted) {
        await finish(row, owner, {
          status: "exhausted",
          providerResult: { state: observed.state, httpStatus: observed.httpStatus, at: now() },
          lastError: "上游任务长时间未结束，核对次数已耗尽",
        });
        await auditSystem("compensation.exhausted", `compensation:${row.id}`, {
          kind: row.kind,
          taskId: row.task_id,
          providerTaskId: row.provider_task_id,
          attempts: row.attempts,
          actor,
        });
        return;
      }
      await finish(row, owner, {
        status: "pending",
        providerResult: { state: observed.state, httpStatus: observed.httpStatus, at: now(), usageStatus: usage?.status ?? null },
      });
      return;
    }

    // 已结束 / 不存在 / 查不清：都要人来判，核对器只提供证据。
    // moneyRisk = 本地已经退款，但上游可能已经产出（succeeded）—— 必须人工核账。
    const moneyRisk = usage?.status === "refunded" && observed.state === "succeeded";
    await finish(row, owner, {
      status: "needs_attention",
      providerResult: {
        state: observed.state,
        httpStatus: observed.httpStatus,
        detail: observed.detail,
        usageStatus: usage?.status ?? null,
        moneyRisk,
        at: now(),
      },
    });
    await auditSystem("compensation.needs_attention", `compensation:${row.id}`, {
      kind: row.kind,
      taskId: row.task_id,
      providerTaskId: row.provider_task_id,
      providerState: observed.state,
      usageStatus: usage?.status ?? null,
      moneyRisk: Boolean(moneyRisk),
      attempts: row.attempts,
      actor,
    });
    if (moneyRisk) {
      await auditSystem("compensation.money_risk", `compensation:${row.id}`, {
        note: "本地已退款，但上游任务可能仍在执行；禁止再次自动退款，需人工核账",
        providerTaskId: row.provider_task_id,
      });
    }
    return;
  }

  /* ---------- 2. 没有上游任务 ID：只能靠「幂等重放」问清楚 ---------- */
  // 这里不做重放。重放会真的发起创建请求，必须由 tasks.ts 在确认渠道幂等能力后执行，
  // 否则就成了「盲目重试创建」。核对器只负责把它标成需要人工。
  await finish(row, owner, {
    status: "needs_attention",
    providerResult: { state: "unknown", detail: "缺少上游任务 ID，无法核对；需人工到上游后台确认", at: now() },
  });
  await auditSystem("compensation.needs_attention", `compensation:${row.id}`, {
    kind: row.kind,
    taskId: row.task_id,
    idempotencyKey: row.idempotency_key,
    note: "无上游任务 ID，无法自动核对",
    attempts: row.attempts,
    actor,
  });
}

export interface CompensationPassReport {
  scanned: number;
  needsAttention: number;
  resolved: number;
  pending: number;
  exhausted: number;
  failed: number;
}

/**
 * 扫一批到期补偿并核对。
 *
 * 只产出「结论 + 证据」，不做任何账务动作：钱的状态由管理员在 review 队列里处置。
 * 这样可以保证「核对器永远不会重复退款/重复结算」。
 */
export async function runCompensationPass(
  options: { limit?: number; actor?: string; owner?: string } = {},
): Promise<CompensationPassReport> {
  const limit = Math.max(1, Math.min(100, options.limit ?? 20));
  const owner = options.owner ?? `comp-${process.pid}`;
  const actor = options.actor ?? owner;
  const report: CompensationPassReport = {
    scanned: 0,
    needsAttention: 0,
    resolved: 0,
    pending: 0,
    exhausted: 0,
    failed: 0,
  };

  const rows = await claimCompensations(owner, limit);
  for (const row of rows) {
    report.scanned += 1;
    try {
      await checkOne(row, owner, actor);
      const after = await getCompensation(row.id);
      if (after?.status === "needs_attention") report.needsAttention += 1;
      else if (after?.status === "resolved") report.resolved += 1;
      else if (after?.status === "exhausted") report.exhausted += 1;
      else report.pending += 1;
    } catch (err) {
      report.failed += 1;
      await finish(row, owner, { status: "pending", lastError: (err as Error).message }).catch(() => undefined);
    }
  }
  return report;
}

/* ------------------------------ 后台 Worker ------------------------------ */

let timer: NodeJS.Timeout | null = null;
let running = false;
const WORKER_NAME = "video.compensation_reconcile";
const WORKER_ID = `compensation:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;

export function startTaskCompensationWorker(log: {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
}): void {
  if (timer) return;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const result = await withWorkerLease(
        WORKER_NAME,
        WORKER_ID,
        async ({ shouldStop }) => {
          if (shouldStop()) return;
          const report = await runCompensationPass({ actor: WORKER_ID });
          if (report.needsAttention || report.exhausted || report.failed) {
            log.warn({ ...report }, "上游补偿核对：存在需要人工处置的记录");
          }
        },
        { ttlSeconds: 120 },
      );
      if (result.lostLease) log.warn({ worker: WORKER_NAME }, "补偿核对租约已被接管，本轮提前结束");
    } catch (err) {
      log.warn({ err: (err as Error)?.message ?? String(err) }, "上游补偿核对失败，将重试");
    } finally {
      running = false;
    }
  };
  timer = setInterval(() => {
    void tick();
  }, Math.max(10, env.video.compensationIntervalSeconds) * 1000);
  timer.unref?.();
  void tick();
}

export function stopTaskCompensationWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
  running = false;
}

/** 测试/运维：把一条补偿直接置为人工队列（带原因） */
export async function escalateCompensation(id: string, note: string): Promise<boolean> {
  const res = await execute(
    `UPDATE task_compensations SET status = 'needs_attention', last_error = ?, updated_at = ?
      WHERE id = ? AND status IN ('pending','checking','exhausted')`,
    [note.slice(0, 500), now(), id],
  );
  return res.affectedRows === 1;
}

/** 测试/运维：读取补偿记录里的 provider_result（JSON 文本） */
export function compensationResult(row: CompensationRow): Record<string, unknown> | null {
  return parseJson<Record<string, unknown> | null>(row.provider_result, null);
}
