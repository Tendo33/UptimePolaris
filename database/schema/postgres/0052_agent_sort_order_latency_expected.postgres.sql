-- Agent manual sort order and latency target expected baseline.
-- Agent 手动排序字段与延迟目标期望延迟基线。
ALTER TABLE agents
  ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0
  CHECK (sort_order BETWEEN -2147483648 AND 2147483647);

ALTER TABLE agent_latency_targets
  ADD COLUMN IF NOT EXISTS expected_ms INTEGER
  CHECK (expected_ms IS NULL OR (expected_ms BETWEEN 1 AND 15000 AND expected_ms <= timeout_ms));

DROP INDEX IF EXISTS idx_agent_latency_samples_series;
CREATE INDEX idx_agent_latency_samples_series
  ON agent_latency_samples(agent_id, target_id, checked_at, success, latency_ms, id);
