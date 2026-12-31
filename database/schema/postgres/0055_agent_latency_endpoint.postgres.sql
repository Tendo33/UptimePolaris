-- Keep observations from different endpoints in separate series without deleting history.
ALTER TABLE agent_latency_targets ADD COLUMN endpoint_epoch TEXT NOT NULL DEFAULT '';
ALTER TABLE agent_latency_samples ADD COLUMN endpoint_epoch TEXT NOT NULL DEFAULT '';
CREATE INDEX idx_agent_latency_samples_endpoint
  ON agent_latency_samples(agent_id, target_id, endpoint_epoch, checked_at, id, success, latency_ms);
