-- P1-1 统一渠道管理中心 · 迁移脚本
-- 说明：
--   1. 应用启动时会由 src/db.ts 以幂等方式执行同样的 DDL，本文件用于审阅、备份恢复或外部工具迁移。
--   2. 全部语句可重复执行（IF NOT EXISTS）；SQLite 不支持 ADD COLUMN IF NOT EXISTS，
--      故新增列由应用层用 PRAGMA table_info 判断后再执行，见文件末尾注释。
--   3. 金额：售价用整数「分」；上游成本用整数「微分」（1 分 = 1,000,000 微分）。

BEGIN;

CREATE TABLE IF NOT EXISTS channels (
  id                   TEXT PRIMARY KEY,
  name                 TEXT NOT NULL,
  provider_type        TEXT NOT NULL,
  base_url             TEXT NOT NULL DEFAULT '',
  api_key_cipher       TEXT,
  api_key_hint         TEXT NOT NULL DEFAULT '',
  api_key_version      INTEGER NOT NULL DEFAULT 1,
  api_key_updated_at   INTEGER,
  status               TEXT NOT NULL DEFAULT 'enabled',
  priority             INTEGER NOT NULL DEFAULT 100,
  weight               INTEGER NOT NULL DEFAULT 100,
  max_concurrency      INTEGER NOT NULL DEFAULT 16,
  timeout_ms           INTEGER NOT NULL DEFAULT 120000,
  connect_timeout_ms   INTEGER NOT NULL DEFAULT 10000,
  extra_headers        TEXT NOT NULL DEFAULT '{}',
  provider_options     TEXT NOT NULL DEFAULT '{}',
  health_status        TEXT NOT NULL DEFAULT 'unknown',
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_health_check_at INTEGER,
  last_error           TEXT,
  source               TEXT NOT NULL DEFAULT 'manual',
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_channels_status ON channels(status, priority DESC);

CREATE TABLE IF NOT EXISTS channel_models (
  id                        INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id                TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  model_id                  TEXT NOT NULL,
  provider_model            TEXT NOT NULL,
  enabled                   INTEGER NOT NULL DEFAULT 1,
  context_length            INTEGER,
  max_output_tokens         INTEGER,
  supports_streaming        INTEGER NOT NULL DEFAULT 1,
  supports_vision           INTEGER NOT NULL DEFAULT 0,
  supports_tools            INTEGER NOT NULL DEFAULT 0,
  supports_video            INTEGER NOT NULL DEFAULT 0,
  upstream_in_micros_per_1k  INTEGER NOT NULL DEFAULT 0,
  upstream_out_micros_per_1k INTEGER NOT NULL DEFAULT 0,
  upstream_call_micros      INTEGER NOT NULL DEFAULT 0,
  params_override           TEXT NOT NULL DEFAULT '{}',
  created_at                INTEGER NOT NULL,
  updated_at                INTEGER NOT NULL,
  UNIQUE (channel_id, provider_model)
);
CREATE INDEX IF NOT EXISTS idx_channel_models_model ON channel_models(model_id, enabled);
CREATE INDEX IF NOT EXISTS idx_channel_models_channel ON channel_models(channel_id);

CREATE TABLE IF NOT EXISTS route_decisions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id     TEXT,
  user_id        INTEGER,
  endpoint       TEXT NOT NULL,
  model_id       TEXT NOT NULL,
  channel_id     TEXT,
  provider_model TEXT,
  attempt        INTEGER NOT NULL DEFAULT 1,
  reason         TEXT NOT NULL,
  candidates     TEXT NOT NULL DEFAULT '[]',
  status         TEXT NOT NULL,
  error_code     TEXT,
  latency_ms     INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_route_created ON route_decisions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_route_channel ON route_decisions(channel_id, created_at DESC);

CREATE TABLE IF NOT EXISTS channel_model_usage_daily (
  channel_id            TEXT NOT NULL,
  day                   INTEGER NOT NULL,
  model_id              TEXT NOT NULL,
  requests              INTEGER NOT NULL DEFAULT 0,
  success               INTEGER NOT NULL DEFAULT 0,
  failed                INTEGER NOT NULL DEFAULT 0,
  prompt_tokens         INTEGER NOT NULL DEFAULT 0,
  completion_tokens     INTEGER NOT NULL DEFAULT 0,
  upstream_cost_micros  INTEGER NOT NULL DEFAULT 0,
  sales_cents           INTEGER NOT NULL DEFAULT 0,
  latency_sum_ms        INTEGER NOT NULL DEFAULT 0,
  latency_samples       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (channel_id, day, model_id)
);
CREATE INDEX IF NOT EXISTS idx_channel_usage_day ON channel_model_usage_daily(day, channel_id);

CREATE TABLE IF NOT EXISTS channel_health_checks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  ok         INTEGER NOT NULL,
  status_code INTEGER,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  error      TEXT,
  checked_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_health_channel ON channel_health_checks(channel_id, checked_at DESC);

COMMIT;

-- 既有表增量列（应用层用 PRAGMA table_info 判断后执行，等价语句如下）：
-- ALTER TABLE models ADD COLUMN context_length INTEGER;
-- ALTER TABLE models ADD COLUMN max_output_tokens INTEGER;
-- ALTER TABLE models ADD COLUMN supports_vision INTEGER NOT NULL DEFAULT 0;
-- ALTER TABLE models ADD COLUMN supports_tools INTEGER NOT NULL DEFAULT 0;
-- ALTER TABLE models ADD COLUMN supports_video INTEGER NOT NULL DEFAULT 0;
-- ALTER TABLE usage_records ADD COLUMN channel_id TEXT;
-- ALTER TABLE usage_records ADD COLUMN provider_model TEXT;
-- ALTER TABLE usage_records ADD COLUMN upstream_cost_micros INTEGER NOT NULL DEFAULT 0;
-- ALTER TABLE usage_records ADD COLUMN route_reason TEXT;
-- ALTER TABLE tasks ADD COLUMN channel_id TEXT;
-- ALTER TABLE tasks ADD COLUMN provider_model TEXT;
