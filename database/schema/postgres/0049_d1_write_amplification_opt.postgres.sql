DROP INDEX IF EXISTS idx_agent_latency_samples_retention;
DROP INDEX IF EXISTS idx_monitor_probe_samples_time;
DROP INDEX IF EXISTS idx_agent_probe_jobs_deadline;

CREATE TABLE machine_history_5m (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  bucket_ts BIGINT NOT NULL,
  cpu_avg DOUBLE PRECISION, cpu_max DOUBLE PRECISION, mem_pct_avg DOUBLE PRECISION, mem_pct_max DOUBLE PRECISION,
  load_1_avg DOUBLE PRECISION, load_5_avg DOUBLE PRECISION,
  sample_count INTEGER, duration_sec INTEGER, quality TEXT,
  net_up_bytes BIGINT, net_down_bytes BIGINT, network_duration_sec INTEGER,
  cpu_samples DOUBLE PRECISION, mem_samples DOUBLE PRECISION,
  minute_mask INTEGER NOT NULL DEFAULT 0,
  load_1_samples DOUBLE PRECISION NOT NULL DEFAULT 0, load_5_samples DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id,bucket_ts)
);

INSERT INTO machine_history_5m (agent_id,bucket_ts,cpu_avg,cpu_max,mem_pct_avg,mem_pct_max,load_1_avg,load_5_avg,sample_count,duration_sec,quality,net_up_bytes,net_down_bytes,network_duration_sec,cpu_samples,mem_samples,minute_mask,load_1_samples,load_5_samples)
SELECT agent_id,(bucket_ts / 300) * 300,
  SUM(cpu_avg * cpu_samples) / NULLIF(SUM(CASE WHEN cpu_avg IS NOT NULL THEN cpu_samples ELSE 0 END), 0),MAX(cpu_max),
  SUM(mem_pct_avg * mem_samples) / NULLIF(SUM(CASE WHEN mem_pct_avg IS NOT NULL THEN mem_samples ELSE 0 END), 0),MAX(mem_pct_max),
  SUM(load_1_avg * sample_count) / NULLIF(SUM(CASE WHEN load_1_avg IS NOT NULL THEN sample_count ELSE 0 END), 0),
  SUM(load_5_avg * sample_count) / NULLIF(SUM(CASE WHEN load_5_avg IS NOT NULL THEN sample_count ELSE 0 END), 0),
  SUM(sample_count),SUM(duration_sec),MIN(quality),SUM(net_up_bytes),SUM(net_down_bytes),SUM(network_duration_sec),
  SUM(cpu_samples),SUM(mem_samples),bit_or(1 << ((bucket_ts % 300) / 60)::integer),
  SUM(CASE WHEN load_1_avg IS NOT NULL THEN COALESCE(sample_count,0) ELSE 0 END),
  SUM(CASE WHEN load_5_avg IS NOT NULL THEN COALESCE(sample_count,0) ELSE 0 END)
FROM machine_history GROUP BY agent_id,(bucket_ts / 300) * 300;

DROP TABLE machine_history;
ALTER TABLE machine_history_5m RENAME TO machine_history;
CREATE INDEX IF NOT EXISTS idx_machine_history_bucket ON machine_history(bucket_ts);
