-- =============================================================================
-- Phase 5.3：任务租约与 Worker 协调（version 0002）
--
-- 为什么需要：
--   1. 任务认领要防「两个实例同时认领同一个任务」，并在旧 Worker 失联后允许接管；
--      仅有 lease_until 无法阻止「失去租约的旧 Worker 迟到的写入」——需要 fencing token。
--   2. 必须全局唯一执行的周期任务（孤儿预扣回收）需要一个跨实例的数据库租约。
--
-- 类型约定与 baseline 一致：时间 → BIGINT（unix 秒），计数 → BIGINT，布尔 → SMALLINT。
-- 不修改 0001_baseline.sql：历史迁移保持不可变。
-- =============================================================================

/* ---------------- 任务租约 ---------------- */

-- 租约归属：哪个实例/进程当前持有该任务
ALTER TABLE tasks ADD COLUMN lease_owner TEXT;

-- fencing token：每次被认领 +1。旧 Worker 的写操作必须带 token，
-- 失配即表示租约已过期并被他人接管，写入必须被拒绝。
ALTER TABLE tasks ADD COLUMN lease_token BIGINT NOT NULL DEFAULT 0;

-- 最后一次续租时间：判断「租约过期」时与 lease_until 一起看，避免只看创建时间误退款
ALTER TABLE tasks ADD COLUMN lease_heartbeat_at BIGINT;

/* ---------------- 全局 Worker 租约 ---------------- */

CREATE TABLE IF NOT EXISTS worker_leases (
  name         TEXT PRIMARY KEY,
  owner        TEXT NOT NULL,
  token        BIGINT NOT NULL,
  expires_at   BIGINT NOT NULL,
  heartbeat_at BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL
);

/* ---------------- 预扣状态扫描 ---------------- */

-- 孤儿预扣回收：WHERE status = 'reserved' AND created_at < ?
-- 对账聚合也按 (status, created_at) 过滤
CREATE INDEX IF NOT EXISTS idx_usage_status ON usage_records(status, created_at);
