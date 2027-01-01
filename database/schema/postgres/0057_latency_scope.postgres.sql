ALTER TABLE agent_latency_targets ADD COLUMN group_ids TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agent_latency_targets ADD COLUMN excluded_agent_ids TEXT NOT NULL DEFAULT '[]';
