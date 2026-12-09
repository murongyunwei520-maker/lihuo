CREATE TABLE IF NOT EXISTS bridge_task_bindings (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  binding_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  UNIQUE (binding_id, request_id)
);
CREATE TABLE IF NOT EXISTS bridge_action_grants (
  token_hash TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES bridge_task_bindings(task_id) ON DELETE CASCADE,
  lease_token BIGINT NOT NULL,
  operation TEXT NOT NULL,
  resource TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bridge_grants_exp ON bridge_action_grants(expires_at);
CREATE TABLE IF NOT EXISTS bridge_action_challenges (
  nonce_hash TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES bridge_task_bindings(task_id) ON DELETE CASCADE,
  action_hash TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bridge_challenges_exp ON bridge_action_challenges(expires_at);
CREATE TABLE IF NOT EXISTS bridge_child_leases (
  task_id TEXT NOT NULL REFERENCES bridge_task_bindings(task_id) ON DELETE CASCADE,
  child_id TEXT NOT NULL,
  token BIGINT NOT NULL,
  status TEXT NOT NULL,
  lease_until BIGINT,
  PRIMARY KEY(task_id,child_id)
);
