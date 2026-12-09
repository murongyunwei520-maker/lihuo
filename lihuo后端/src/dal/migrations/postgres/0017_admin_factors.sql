CREATE TABLE IF NOT EXISTS admin_grants (
  token_hash TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, scope_hash TEXT NOT NULL, expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_factors (
  user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE, public_key TEXT NOT NULL, counter BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_verified_sessions (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_admin_grants_user ON admin_grants(user_id);
CREATE INDEX IF NOT EXISTS idx_admin_grants_exp ON admin_grants(expires_at);
CREATE TABLE IF NOT EXISTS admin_recoveries (
  id TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  claim_hash TEXT NOT NULL, factor_id TEXT NOT NULL, approval_key TEXT, owner_hash TEXT, approved_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_admin_recoveries_user ON admin_recoveries(user_id);
CREATE TABLE IF NOT EXISTS admin_owner_counters (
  credential_id TEXT PRIMARY KEY, counter BIGINT NOT NULL
);