/**
 * 孤儿预扣回收（Phase 5.3D）。
 *
 * 背景：预扣（usage_records.status = 'reserved'）之后进程崩溃、上游超时、
 * 任务卡死，都会留下「钱扣了但永远不结算」的记录。回收器负责把这些钱还回去，
 * 但**不能凭时间瞎退**：
 *
 *   - 有任务且任务仍在跑、租约有效 / 心跳新鲜 → 跳过（可能只是慢）
 *   - 有任务且租约过期、心跳也停了 → 抢过租约（CAS）后置失败并退款（同事务）
 *   - 有任务且已 failed / canceled，但预扣还是 reserved → 属于漏退，补退
 *   - 有任务且已 succeeded，预扣却还是 reserved → **不退款**，转人工（退了等于白送）
 *   - 没有任何任务关联，且预扣超过宽限期 → 判定为孤儿，退款
 *
 * 所有动作都幂等：退款依赖 status='reserved' → 'refunded' 的原子迁移，
 * 任务状态迁移带 lease_token 的 CAS。多实例同时跑也不会重复退款。
 */

import { now } from "../db.ts";
import { execute, queryAll, queryOne, transaction } from "../dal/index.ts";
import { auditSystem } from "../core/audit.ts";
import { withWorkerLease } from "../core/worker-lease.ts";
import { refund } from "./billing.ts";

/** 预扣至少放了这么久才可能被视为孤儿（同步请求失败也会在这之前自行退款） */
const DEFAULT_GRACE_SECONDS = 600;
/** 任务租约过期后再等这么久仍无心跳，才认定 Worker 已死 */
const LEASE_GRACE_SECONDS = 60;
const BATCH_LIMIT = 50;
const WORKER_NAME = "billing.orphan_reconcile";

export interface ReconcileReport {
  scanned: number;
  refunded: number;
  reviewed: number;
  skipped: number;
  failed: number;
}

interface OrphanRow {
  id: number;
  user_id: number;
  model: string;
  endpoint: string;
  reserved_cents: number;
  created_at: number;
}

interface TaskRef {
  id: string;
  status: string;
  lease_until: number | null;
  lease_heartbeat_at: number | null;
  lease_token: number;
}

/**
 * 扫一批孤儿预扣并处理。
 *
 * 该函数自身可并发执行（每个决策都用条件更新兜底），
 * 生产环境由 `startBillingReconcileWorker` 用数据库租约串行化，减少无谓竞争。
 */
export async function reconcileOrphanReservations(
  options: { graceSeconds?: number; limit?: number; actor?: string } = {},
): Promise<ReconcileReport> {
  const grace = Math.max(60, options.graceSeconds ?? DEFAULT_GRACE_SECONDS);
  const limit = Math.max(1, Math.min(200, options.limit ?? BATCH_LIMIT));
  const actor = options.actor ?? "reconciler";
  const ts = now();
  const report: ReconcileReport = { scanned: 0, refunded: 0, reviewed: 0, skipped: 0, failed: 0 };

  const candidates = await queryAll<OrphanRow>(
    `SELECT id, user_id, model, endpoint, reserved_cents, created_at
       FROM usage_records
      WHERE status = 'reserved' AND created_at <= ?
      ORDER BY id
      LIMIT ?`,
    [ts - grace, limit],
  );

  for (const record of candidates) {
    report.scanned += 1;
    try {
      const task = await queryOne<TaskRef>(
        `SELECT id, status, lease_until, lease_heartbeat_at, lease_token
           FROM tasks WHERE usage_record_id = ? ORDER BY created_at DESC LIMIT 1`,
        [record.id],
      );

      /* ---------------- 没有任何任务：典型的「预扣后崩溃」 ---------------- */
      if (!task) {
        const amount = await refund(record.id, "orphan_no_task");
        if (amount > 0) {
          report.refunded += 1;
          await auditSystem("billing.orphan_refund", `usage:${record.id}`, {
            reason: "no_task",
            amountCents: amount,
            userId: record.user_id,
            model: record.model,
            endpoint: record.endpoint,
            ageSeconds: ts - record.created_at,
            actor,
          });
        } else {
          report.skipped += 1;
        }
        continue;
      }

      /* ---------------- 任务仍在进行：先看租约与心跳 ---------------- */
      if (task.status === "running" || task.status === "queued" || task.status === "cancel_requested") {
        const leaseAlive = task.lease_until !== null && task.lease_until > ts - LEASE_GRACE_SECONDS;
        const heartbeatAlive =
          task.lease_heartbeat_at !== null && task.lease_heartbeat_at > ts - LEASE_GRACE_SECONDS;
        if (leaseAlive || heartbeatAlive) {
          // 还在正常执行：不能因为「超过固定时间」就退款
          report.skipped += 1;
          continue;
        }

        // 租约过期且无心跳：用 CAS 抢过来置失败并退款（同事务）
        const settled = await transaction(async () => {
          const moved = await execute(
            `UPDATE tasks SET status = 'failed', error_code = 'lease_expired',
                    finished_at = ?, lease_until = NULL, lease_owner = NULL
              WHERE id = ? AND status IN ('running','queued','cancel_requested')
                AND lease_token = ?
                AND (lease_until IS NULL OR lease_until <= ?)`,
            [ts, task.id, task.lease_token, ts - LEASE_GRACE_SECONDS],
          );
          if (moved.affectedRows === 0) return { won: false, amount: 0 };
          const amount = await refund(record.id, "lease_expired");
          return { won: true, amount };
        });

        if (!settled.won) {
          // 被别的实例接手了，交给它继续
          report.skipped += 1;
          continue;
        }
        if (settled.amount > 0) {
          report.refunded += 1;
          await auditSystem("billing.orphan_refund", `usage:${record.id}`, {
            reason: "lease_expired",
            taskId: task.id,
            amountCents: settled.amount,
            userId: record.user_id,
            leaseUntil: task.lease_until,
            heartbeatAt: task.lease_heartbeat_at,
            actor,
          });
        } else {
          report.skipped += 1;
        }
        continue;
      }

      /* ---------------- 任务已失败 / 取消：属于漏退，补退 ---------------- */
      if (task.status === "failed" || task.status === "canceled") {
        const amount = await refund(record.id, `missed_refund:${task.status}`);
        if (amount > 0) {
          report.refunded += 1;
          await auditSystem("billing.orphan_refund", `usage:${record.id}`, {
            reason: "missed_refund",
            taskId: task.id,
            taskStatus: task.status,
            amountCents: amount,
            userId: record.user_id,
            actor,
          });
        } else {
          report.skipped += 1;
        }
        continue;
      }

      /* ---------------- 任务已成功但预扣未结算：不能退，转人工 ---------------- */
      if (task.status === "succeeded") {
        const marked = await execute(
          `UPDATE usage_records SET status = 'review', review_reason = ?
            WHERE id = ? AND status = 'reserved'`,
          ["orphan_review:task_succeeded_unsettled", record.id],
        );
        if (marked.affectedRows === 1) {
          report.reviewed += 1;
          await auditSystem("billing.orphan_review", `usage:${record.id}`, {
            reason: "task_succeeded_unsettled",
            taskId: task.id,
            amountCents: record.reserved_cents,
            userId: record.user_id,
            note: "任务已成功但预扣未结算，退款会造成免费调用，需人工核对",
          });
        } else {
          report.skipped += 1;
        }
        continue;
      }

      // 未知状态：不冒险，计入待观察（保持 reserved，下次再判）
      report.skipped += 1;
    } catch {
      // 单条失败不影响整批；下次运行会重新处理（退款/迁移都幂等）
      report.failed += 1;
    }
  }

  return report;
}

/* ------------------------------ 后台 Worker ------------------------------ */

let timer: NodeJS.Timeout | null = null;
let running = false;
const WORKER_ID = `reconcile:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;

export function startBillingReconcileWorker(log: {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
}): void {
  if (timer) return;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      // 全局唯一：多实例同时启动时只有拿到数据库租约的实例执行
      const result = await withWorkerLease(
        WORKER_NAME,
        WORKER_ID,
        async ({ shouldStop }) => {
          if (shouldStop()) return;
          const report = await reconcileOrphanReservations({ actor: WORKER_ID });
          if (report.refunded || report.reviewed) {
            log.info({ ...report }, "孤儿预扣回收完成");
          }
        },
        { ttlSeconds: 120 },
      );
      if (!result.ran) log.info({ worker: WORKER_NAME }, "未获得回收租约，本轮跳过");
      if (result.lostLease) log.warn({ worker: WORKER_NAME }, "回收租约已被接管，本轮提前结束");
    } catch (err) {
      log.warn({ err: (err as Error)?.message ?? String(err) }, "孤儿预扣回收失败，将重试");
    } finally {
      running = false;
    }
  };
  timer = setInterval(() => {
    void tick();
  }, 60_000);
  timer.unref?.();
  void tick();
}

export function stopBillingReconcileWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
  running = false;
}
