-- 会员、权益与 Mock 支付（对应 SQLite 侧 db.ts 同名表，字段/索引保持一致）。
-- 全部为新增表，不修改既有表，可安全回滚（DROP 顺序：子表 → 父表）。

CREATE TABLE IF NOT EXISTS membership_plans (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  subtitle     TEXT NOT NULL DEFAULT '',
  price_cents  BIGINT NOT NULL,
  days         INTEGER NOT NULL,
  tier         TEXT NOT NULL DEFAULT 'member',
  credit_cents BIGINT NOT NULL DEFAULT 0,
  entitlements TEXT NOT NULL DEFAULT '{}',
  badge        TEXT,
  enabled      INTEGER NOT NULL DEFAULT 1,
  sort_order   INTEGER NOT NULL DEFAULT 0,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS membership_orders (
  id            TEXT PRIMARY KEY,
  user_id       BIGINT NOT NULL REFERENCES users(id),
  plan_id       TEXT NOT NULL,
  plan_name     TEXT NOT NULL,
  price_cents   BIGINT NOT NULL,
  days          INTEGER NOT NULL,
  credit_cents  BIGINT NOT NULL DEFAULT 0,
  tier          TEXT NOT NULL,
  entitlements  TEXT NOT NULL DEFAULT '{}',
  status        TEXT NOT NULL,
  provider      TEXT NOT NULL DEFAULT 'mock',
  provider_order_id TEXT,
  paid_at       BIGINT,
  refunded_at   BIGINT,
  credit_transaction_id BIGINT,
  remark        TEXT,
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_morders_user ON membership_orders(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_morders_status ON membership_orders(status, created_at DESC);

CREATE TABLE IF NOT EXISTS memberships (
  id          TEXT PRIMARY KEY,
  user_id     BIGINT NOT NULL REFERENCES users(id),
  plan_id     TEXT NOT NULL,
  order_id    TEXT NOT NULL,
  tier        TEXT NOT NULL,
  started_at  BIGINT NOT NULL,
  expires_at  BIGINT NOT NULL,
  status      TEXT NOT NULL,
  auto_renew  INTEGER NOT NULL DEFAULT 1,
  created_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships(user_id, status, expires_at DESC);

CREATE TABLE IF NOT EXISTS entitlement_grants (
  id              BIGSERIAL PRIMARY KEY,
  membership_id   TEXT NOT NULL REFERENCES memberships(id),
  user_id         BIGINT NOT NULL REFERENCES users(id),
  entitlement_key TEXT NOT NULL,
  total           BIGINT NOT NULL,
  used            BIGINT NOT NULL DEFAULT 0,
  period_start    BIGINT NOT NULL,
  period_end      BIGINT NOT NULL,
  created_at      BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_grants_member ON entitlement_grants(membership_id, entitlement_key);

CREATE TABLE IF NOT EXISTS payment_events (
  id           BIGSERIAL PRIMARY KEY,
  provider     TEXT NOT NULL,
  event_id     TEXT NOT NULL,
  order_id     TEXT NOT NULL,
  status       TEXT NOT NULL,
  amount_cents BIGINT NOT NULL,
  created_at   BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payevents_unique ON payment_events(provider, event_id);
