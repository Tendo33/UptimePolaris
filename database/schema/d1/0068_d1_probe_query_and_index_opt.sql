CREATE INDEX IF NOT EXISTS idx_monitor_probe_samples_monitor_sched
  ON monitor_probe_samples(monitor_id, scheduled_at);

DROP INDEX IF EXISTS idx_agent_probe_jobs_poll;

DROP INDEX IF EXISTS idx_agent_probe_jobs_observed;
CREATE INDEX idx_agent_probe_jobs_observed
  ON agent_probe_jobs(monitor_id, agent_id, observed_at DESC)
  WHERE state = 'completed';
