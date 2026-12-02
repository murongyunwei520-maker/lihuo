-- 媒体任务关联扩展：只加可空列，不改既有语义与租约字段。
-- 旧任务保持 NULL；回滚可直接 DROP COLUMN（SQLite 侧同理，但需重建表，故不提供自动回滚）。

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS asset_id TEXT,
  ADD COLUMN IF NOT EXISTS membership_grant_id TEXT;

CREATE INDEX IF NOT EXISTS idx_tasks_type ON tasks(user_id, type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_asset ON tasks(asset_id) WHERE asset_id IS NOT NULL;
