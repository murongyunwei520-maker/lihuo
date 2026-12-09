CREATE TABLE IF NOT EXISTS agent_devices (
  id TEXT PRIMARY KEY,
  public_key TEXT NOT NULL UNIQUE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revoked_at BIGINT
);
CREATE TABLE IF NOT EXISTS agent_device_challenges (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  nonce TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_device_bindings (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES agent_devices(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  secret_hash TEXT NOT NULL UNIQUE,
  UNIQUE(device_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_agent_device_sessions ON agent_device_bindings(session_id);

CREATE TABLE IF NOT EXISTS agent_read_grants (
  token_hash TEXT PRIMARY KEY,
  binding_id TEXT NOT NULL REFERENCES agent_device_bindings(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  resource TEXT NOT NULL,
  origin TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_read_exp ON agent_read_grants(expires_at);
