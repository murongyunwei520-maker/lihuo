-- =============================================================================
-- Phase 5.3I：客户端请求幂等 + Provider 能力验证（version 0005）
--
-- 为什么需要两张新表：
--   1. request_idempotency
--      Phase 5.3H 依赖 usage_records 的 (user_id, idempotency_key) 唯一索引，
--      它只能保证「不重复扣款」，不能保存原请求的处理结果，也无法区分接口。
--      客户端超时后重试时，服务端只能返回 409，客户端只好换新键重来 —— 于是
--      又创建一个上游任务。本表把「一个逻辑请求」的完整生命周期持久化下来：
--      同键重试直接返回原结果，不再创建第二个任务。
--
--   2. provider_capability_verifications
--      「渠道配置写了支持幂等」不等于上游真的按幂等键去重。把「声明」和
--      「验证」分开记录：只有留下证据的验证记录才允许在结果未知时自动重放。
--
-- 类型约定与 baseline 一致：时间/计数 → BIGINT，JSON → TEXT。
-- 不修改 0001-0004：历史迁移保持不可变。
-- =============================================================================

CREATE TABLE IF NOT EXISTS request_idempotency (
  id                TEXT PRIMARY KEY,
  user_id           BIGINT NOT NULL REFERENCES users(id),
  endpoint          TEXT NOT NULL,
  idempotency_key   TEXT NOT NULL,
  -- 请求指纹（sha256），用于识别「同一个键配了不同参数」
  fingerprint       TEXT NOT NULL,
  -- creating | accepted | unknown | not_accepted | abandoned
  status            TEXT NOT NULL,
  -- accepted | not_accepted | unknown（上游受理状态，与请求状态分开记录）
  acceptance        TEXT,
  task_id           TEXT,
  usage_record_id   BIGINT,
  provider_type     TEXT,
  provider_task_id  TEXT,
  attempts          BIGINT NOT NULL DEFAULT 0,
  -- 原请求返回给客户端的 HTTP 状态与错误码：同键重试必须返回同样的结论
  response_status   BIGINT,
  response_code     TEXT,
  last_error        TEXT,
  unknown_reason    TEXT,
  created_at        BIGINT NOT NULL,
  updated_at        BIGINT NOT NULL,
  expires_at        BIGINT,
  UNIQUE (user_id, endpoint, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_idempotency_task ON request_idempotency(task_id);
CREATE INDEX IF NOT EXISTS idx_idempotency_status ON request_idempotency(status, updated_at);

CREATE TABLE IF NOT EXISTS provider_capability_verifications (
  id             TEXT PRIMARY KEY,
  channel_id     TEXT NOT NULL,
  provider_type  TEXT NOT NULL,
  capability     TEXT NOT NULL,
  -- verified | failed
  status         TEXT NOT NULL,
  -- 验证证据（JSON 文本）：方法、观察到的上游行为、时间、操作人
  evidence       TEXT NOT NULL,
  note           TEXT,
  verified_by    BIGINT,
  verified_at    BIGINT NOT NULL,
  created_at     BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_capability_latest
  ON provider_capability_verifications(channel_id, capability, verified_at);
