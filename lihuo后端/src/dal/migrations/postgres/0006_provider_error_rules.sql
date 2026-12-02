-- =============================================================================
-- Phase 5.3J：Provider 级错误拒绝语义（version 0006）
--
-- 背景：Phase 5.3I 用「401/403/429 + OpenAI error.type 白名单」判定未受理，
-- 但这套规则不能跨 Provider 推广 —— 同一个 401，官方是「鉴权失败没建任务」，
-- 中转商可能是「上游通道异常」。把拒绝语义变成按 Provider/渠道维护、带证据、
-- 带版本的规则表；未验证的规则只读不用，永远不会触发自动退款。
--
-- semantics：not_accepted | unknown
-- status   ：unverified（默认，不可用于自动退款）| verified | disabled
--
-- 不修改 0001-0005：历史迁移保持不可变。
-- =============================================================================

CREATE TABLE IF NOT EXISTS provider_error_rules (
  id            TEXT PRIMARY KEY,
  -- 去重键：scope:provider:channel:min-max:errorType
  dedupe_key    TEXT NOT NULL,
  -- provider（该 Provider 下所有渠道）| channel（单渠道覆盖）
  scope         TEXT NOT NULL,
  provider_type TEXT NOT NULL,
  channel_id    TEXT,
  status_min    BIGINT NOT NULL,
  status_max    BIGINT NOT NULL,
  -- 匹配 error.type / error.code（小写）；NULL 表示该状态段内任意类型
  error_type    TEXT,
  semantics     TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'unverified',
  evidence      TEXT,
  note          TEXT,
  version       BIGINT NOT NULL DEFAULT 1,
  verified_at   BIGINT,
  verified_by   BIGINT,
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_error_rule_dedupe ON provider_error_rules(dedupe_key);
CREATE INDEX IF NOT EXISTS idx_error_rule_lookup
  ON provider_error_rules(provider_type, channel_id, status);
