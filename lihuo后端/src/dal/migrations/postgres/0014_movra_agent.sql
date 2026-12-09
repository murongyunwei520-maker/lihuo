CREATE TABLE IF NOT EXISTS movra_agent_threads (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  running INTEGER NOT NULL DEFAULT 0,
  payload TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS idx_movra_agent_threads_project
  ON movra_agent_threads (user_id, project_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS movra_agent_settings (
  id INTEGER PRIMARY KEY,
  payload TEXT NOT NULL
);
