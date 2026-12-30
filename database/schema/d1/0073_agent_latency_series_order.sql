-- Put the tie-breaker next to the timestamp so the latest-samples read can stop at its limit.
-- 将并列时间的排序键放在时间戳之后，使最近样本查询达到上限即可停止。
DROP INDEX idx_agent_latency_samples_series;
CREATE INDEX idx_agent_latency_samples_series
  ON agent_latency_samples(agent_id, target_id, checked_at, id, success, latency_ms);
