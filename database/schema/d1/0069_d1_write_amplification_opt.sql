DROP INDEX IF EXISTS idx_agent_latency_samples_retention;
DROP INDEX IF EXISTS idx_monitor_probe_samples_time;
DROP INDEX IF EXISTS idx_agent_probe_jobs_deadline;

CREATE TABLE machine_history_5m (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  bucket_ts INTEGER NOT NULL,
  cpu_avg REAL, cpu_max REAL, mem_pct_avg REAL, mem_pct_max REAL,
  load_1_avg REAL, load_5_avg REAL,
  sample_count INTEGER, duration_sec INTEGER, quality TEXT,
  net_up_bytes INTEGER, net_down_bytes INTEGER, network_duration_sec INTEGER,
  cpu_samples REAL, mem_samples REAL,
  minute_mask INTEGER NOT NULL DEFAULT 0,
  load_1_samples REAL NOT NULL DEFAULT 0, load_5_samples REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id,bucket_ts)
) WITHOUT ROWID;

INSERT INTO machine_history_5m (agent_id,bucket_ts,cpu_avg,cpu_max,mem_pct_avg,mem_pct_max,load_1_avg,load_5_avg,sample_count,duration_sec,quality,net_up_bytes,net_down_bytes,network_duration_sec,cpu_samples,mem_samples,minute_mask,load_1_samples,load_5_samples)
SELECT agent_id,(bucket_ts / 300) * 300,
  SUM(CASE WHEN cpu_avg IS NOT NULL THEN cpu_avg * COALESCE(NULLIF(cpu_samples, 0), NULLIF(sample_count, 0), 1) ELSE 0 END) / NULLIF(SUM(CASE WHEN cpu_avg IS NOT NULL THEN COALESCE(NULLIF(cpu_samples, 0), NULLIF(sample_count, 0), 1) ELSE 0 END), 0),MAX(cpu_max),
  SUM(CASE WHEN mem_pct_avg IS NOT NULL THEN mem_pct_avg * COALESCE(NULLIF(mem_samples, 0), NULLIF(sample_count, 0), 1) ELSE 0 END) / NULLIF(SUM(CASE WHEN mem_pct_avg IS NOT NULL THEN COALESCE(NULLIF(mem_samples, 0), NULLIF(sample_count, 0), 1) ELSE 0 END), 0),MAX(mem_pct_max),
  SUM(CASE WHEN load_1_avg IS NOT NULL THEN load_1_avg * COALESCE(NULLIF(sample_count, 0), 1) ELSE 0 END) / NULLIF(SUM(CASE WHEN load_1_avg IS NOT NULL THEN COALESCE(NULLIF(sample_count, 0), 1) ELSE 0 END), 0),
  SUM(CASE WHEN load_5_avg IS NOT NULL THEN load_5_avg * COALESCE(NULLIF(sample_count, 0), 1) ELSE 0 END) / NULLIF(SUM(CASE WHEN load_5_avg IS NOT NULL THEN COALESCE(NULLIF(sample_count, 0), 1) ELSE 0 END), 0),
  SUM(sample_count),SUM(duration_sec),MIN(quality),SUM(net_up_bytes),SUM(net_down_bytes),SUM(network_duration_sec),
  SUM(CASE WHEN cpu_avg IS NOT NULL THEN COALESCE(NULLIF(cpu_samples, 0), NULLIF(sample_count, 0), 1) ELSE cpu_samples END),
  SUM(CASE WHEN mem_pct_avg IS NOT NULL THEN COALESCE(NULLIF(mem_samples, 0), NULLIF(sample_count, 0), 1) ELSE mem_samples END),
  SUM(1 << ((bucket_ts % 300) / 60)),
  SUM(CASE WHEN load_1_avg IS NOT NULL THEN COALESCE(NULLIF(sample_count, 0), 1) ELSE 0 END),
  SUM(CASE WHEN load_5_avg IS NOT NULL THEN COALESCE(NULLIF(sample_count, 0), 1) ELSE 0 END)
FROM machine_history GROUP BY agent_id,(bucket_ts / 300) * 300;

DROP TABLE machine_history;
ALTER TABLE machine_history_5m RENAME TO machine_history;
CREATE INDEX IF NOT EXISTS idx_machine_history_bucket ON machine_history(bucket_ts);
