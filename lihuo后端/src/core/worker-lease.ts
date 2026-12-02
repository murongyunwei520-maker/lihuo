/**
 * 数据库协调的 Worker 租约（跨实例互斥 + fencing token）。
 *
 * 用途：只给「同一时刻必须只有一个实例执行」的周期任务（例如孤儿预扣回收）。
 * 不适合任务轮询这类可以并行的 Worker —— 那些靠任务行上的原子认领即可。
 *
 * 为什么不用进程内变量：
 *   `let running = false` 只能防住同一个进程内的 setInterval 重叠，多实例时
 *   两个进程会各自跑一份。唯一性必须落在数据库上。
 *
 * fencing token：
 *   每次成功抢占 token +1。持有者续约、释放、以及任何「以租约身份写业务数据」
 *   的操作都必须带 token。旧持有者即使进程还活着，只要 token 不匹配就无法写入，
 *   这正是「失去租约后不得继续提交结果」的实现方式。
 */

import { now } from "../db.ts";
import { execute, queryOne } from "../dal/index.ts";

export interface WorkerLease {
  name: string;
  owner: string;
  token: number;
  expiresAt: number;
}

/** 抢租约：已过期或不存在才能拿到；抢占失败返回 null（不是异常） */
export async function acquireWorkerLease(name: string, owner: string, ttlSeconds: number): Promise<WorkerLease | null> {
  const ts = now();
  const expiresAt = ts + Math.max(1, ttlSeconds);

  // 一条语句完成「不存在则插入 / 已过期则接管」：
  // - PostgreSQL：ON CONFLICT 会锁住该行，两个实例并发抢占时后者等待，
  //   等前者提交后条件重新求值（expires_at 已变成未来），返回 0 行；
  // - SQLite：单写者，语句本身原子。
  const claimed = await execute(
    `INSERT INTO worker_leases (name, owner, token, expires_at, heartbeat_at, updated_at)
     VALUES (?, ?, 1, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET
       owner = excluded.owner,
       token = worker_leases.token + 1,
       expires_at = excluded.expires_at,
       heartbeat_at = excluded.heartbeat_at,
       updated_at = excluded.updated_at
     WHERE worker_leases.expires_at <= ?`,
    [name, owner, expiresAt, ts, ts, ts],
  );
  if (claimed.affectedRows === 0) return null;

  // 读回 token：抢占成功的那个实例才能读到 owner=自己 的记录
  const row = await queryOne<{ token: number; expires_at: number }>(
    `SELECT token, expires_at FROM worker_leases WHERE name = ? AND owner = ?`,
    [name, owner],
  );
  if (!row) return null;
  return { name, owner, token: Number(row.token), expiresAt: Number(row.expires_at) };
}

/** 续约：只有仍持有租约（owner + token 都匹配）才成功 */
export async function renewWorkerLease(lease: WorkerLease, ttlSeconds: number): Promise<boolean> {
  const ts = now();
  const expiresAt = ts + Math.max(1, ttlSeconds);
  const renewed = await execute(
    `UPDATE worker_leases SET expires_at = ?, heartbeat_at = ?, updated_at = ?
      WHERE name = ? AND owner = ? AND token = ?`,
    [expiresAt, ts, ts, lease.name, lease.owner, lease.token],
  );
  if (renewed.affectedRows === 1) {
    lease.expiresAt = expiresAt;
    return true;
  }
  return false;
}

/** 主动释放：只删自己持有的那条 */
export async function releaseWorkerLease(lease: WorkerLease): Promise<void> {
  await execute(`DELETE FROM worker_leases WHERE name = ? AND owner = ? AND token = ?`, [
    lease.name,
    lease.owner,
    lease.token,
  ]);
}

/** 只读查询（运维/测试用） */
export async function readWorkerLease(name: string): Promise<{
  owner: string;
  token: number;
  expiresAt: number;
  heartbeatAt: number;
} | null> {
  const row = await queryOne<{ owner: string; token: number; expires_at: number; heartbeat_at: number }>(
    `SELECT owner, token, expires_at, heartbeat_at FROM worker_leases WHERE name = ?`,
    [name],
  );
  if (!row) return null;
  return {
    owner: row.owner,
    token: Number(row.token),
    expiresAt: Number(row.expires_at),
    heartbeatAt: Number(row.heartbeat_at),
  };
}

export interface WithWorkerLeaseOptions {
  /** 租约时长（秒）；续约间隔为其三分之一 */
  ttlSeconds?: number;
  /** 抢占失败时是否等待重试 */
  wait?: boolean;
}

/**
 * 以租约身份执行一段工作：抢占 → 周期续约 → 执行 → 释放。
 *
 * - 抢占失败且 `wait=false`：返回 `{ ran: false }`，调用方按「本轮跳过」处理；
 * - 续约失败（被别人接管）：通过 `shouldStop()` 通知任务尽快收尾，返回 `{ ran: true, lostLease: true }`；
 * - 任务自身抛错：原样抛出，但租约一定在 finally 里释放（未释放也会在 ttl 后自然过期）。
 */
export async function withWorkerLease(
  name: string,
  owner: string,
  fn: (control: { shouldStop: () => boolean; lease: WorkerLease }) => Promise<void>,
  options: WithWorkerLeaseOptions = {},
): Promise<{ ran: boolean; lostLease: boolean }> {
  const ttlSeconds = options.ttlSeconds ?? 60;
  const lease = await acquireWorkerLease(name, owner, ttlSeconds);
  if (!lease) return { ran: false, lostLease: false };

  let lostLease = false;
  const timer = setInterval(
    () => {
      void renewWorkerLease(lease, ttlSeconds)
        .then((ok) => {
          if (!ok) lostLease = true;
        })
        .catch(() => {
          // 续约时数据库不可用：保守地视为丢失，让任务尽快收尾
          lostLease = true;
        });
    },
    Math.max(1, Math.floor(ttlSeconds / 3)) * 1000,
  );
  timer.unref?.();

  try {
    await fn({ shouldStop: () => lostLease, lease });
    return { ran: true, lostLease };
  } finally {
    clearInterval(timer);
    try {
      await releaseWorkerLease(lease);
    } catch {
      // 释放失败不影响结论：租约会在 ttl 后自然过期
    }
  }
}
