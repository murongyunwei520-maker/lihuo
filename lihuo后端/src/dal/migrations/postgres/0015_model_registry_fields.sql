-- Keep the PostgreSQL registry compatible with model validation and access checks.
ALTER TABLE models
  ADD COLUMN channel TEXT NOT NULL DEFAULT 'api',
  ADD COLUMN constraints TEXT NOT NULL DEFAULT '{}',
  ADD COLUMN capability_detail TEXT NOT NULL DEFAULT '[]',
  ADD COLUMN access_tier TEXT NOT NULL DEFAULT 'free';
