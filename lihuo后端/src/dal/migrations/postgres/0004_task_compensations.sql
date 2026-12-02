-- =============================================================================
-- Phase 5.3H：上游补偿与核对（version 0004）
--
-- 为什么需要这张表：
--   视频任务的上游调用有三个「说不清」的时刻：
--     1. 创建请求超时/连接中断 —— 上游可能已经建好任务；
--     2. 上游已返回任务 ID，但本地落库失败或进程崩溃；
--     3. 用户取消时上游不支持取消 / 取消失败 / 取消超时。
--   这三种情况下，「退款」和「继续计费」都可能是错的。此前的实现只有
--   tasks.result / usage_records.error 两个自由文本字段，无法表达
--   「核对了几次、看到什么、下次什么时候再看」，因此单独建表。
--
-- 边界（重要）：
--   - 本表**不**持有金额、**不**改余额；钱仍在 usage_records 里，
--     状态迁移只走 reserved → review → settled/refunded。
--   - status 语义：pending（待核对）/ checking（核对中，带租约）/
--     needs_attention（已查清但必须人工处置）/ resolved（无需处置）/
--     exhausted（重试耗尽，仍需人工）。
--
-- 类型约定与 baseline 一致：时间/计数 → BIGINT，JSON → TEXT。
-- 不修改 0001/0002/0003：历史迁移保持不可变。
-- =============================================================================

CREATE TABLE IF NOT EXISTS task_compensations (
  id                  TEXT PRIMARY KEY,
  -- 幂等去重键：同一件事（同一任务/同一条预扣）只允许一条
  dedupe_key          TEXT NOT NULL,
  -- create_unknown | persist_unconfirmed | cancel_unconfirmed | orphan_upstream
  kind                TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending',
  user_id             BIGINT NOT NULL REFERENCES users(id),
  usage_record_id     BIGINT,
  task_id             TEXT,
  model               TEXT NOT NULL,
  endpoint            TEXT NOT NULL DEFAULT '',
  provider_type       TEXT,
  channel_id          TEXT,
  provider_model      TEXT,
  provider_task_id    TEXT,
  provider_request_id TEXT,
  -- 创建时使用的稳定幂等键：进程崩溃后据此向上游「重放」以确认是否已创建
  idempotency_key     TEXT,
  attempts            BIGINT NOT NULL DEFAULT 0,
  last_error          TEXT,
  provider_result     TEXT,
  next_check_at       BIGINT NOT NULL,
  lease_owner         TEXT,
  lease_until         BIGINT,
  created_at          BIGINT NOT NULL,
  updated_at          BIGINT NOT NULL,
  resolved_at         BIGINT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_compensation_dedupe ON task_compensations(dedupe_key);
CREATE INDEX IF NOT EXISTS idx_compensation_due ON task_compensations(status, next_check_at);
CREATE INDEX IF NOT EXISTS idx_compensation_usage ON task_compensations(usage_record_id);
