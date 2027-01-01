/**
 * GENERATED FILE - do not edit by hand.
 *
 * The D1 schema, as statements, embedded for `backends/worker/src/lib/db/bootstrap.ts` to apply
 * on the first request against an empty database. Written by
 * `scripts/db/build-schema-bootstrap.mjs` from `database/schema/d1/*.sql`, which remain
 * the source of truth; `test/db/schema-bootstrap.test.mjs` fails if this copy and
 * those files disagree.
 *
 * Regenerate with `npm run schema:build`.
 *
 * 自动生成的 D1 迁移语句，供 backends/worker/src/lib/db/bootstrap.ts 在空库首次请求时执行。
 * scripts/db/build-schema-bootstrap.mjs 从作为真实来源的 database/schema/d1/*.sql 生成本文件；
 * test/db/schema-bootstrap.test.mjs 会检查两者是否一致。使用 npm run schema:build 重新生成。
 */

export interface BootstrapFile {
  /** The migration's filename, as the ledger records it. / 迁移记录表中的文件名。 */
  name: string;
  statements: readonly string[];
}

/**
 * The migration ledger, matching the one `wrangler d1 migrations apply` writes.
 *
 * Same table and columns on purpose: an operator who runs `npm run db:init`
 * afterwards must find this ledger already correct rather than a second,
 * parallel record of what has been applied.
 * 迁移记录表与 wrangler d1 migrations apply 的表及列一致；操作员后续运行 npm run db:init
 * 时会找到正确的现有记录，而非另一份并行记录。
 */
export const LEDGER_DDL = "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)";

/** Every D1 migration, in application order. / 按执行顺序排列的全部 D1 迁移。 */
export const BOOTSTRAP_FILES: readonly BootstrapFile[] = [
  {
    name: "0001_init.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS monitors (\n  id              TEXT PRIMARY KEY,\n  name            TEXT    NOT NULL,\n  type            TEXT    NOT NULL CHECK (type IN ('http', 'tcp')),\n  target          TEXT    NOT NULL,\n  method          TEXT    NOT NULL DEFAULT 'GET',\n  expected_status TEXT    NOT NULL DEFAULT '200-299',\n  keyword         TEXT,\n  interval_sec    INTEGER NOT NULL DEFAULT 60,\n  timeout_ms      INTEGER NOT NULL DEFAULT 10000,\n  warn_days       INTEGER NOT NULL DEFAULT 14,\n  active          INTEGER NOT NULL DEFAULT 1,\n  created_at      INTEGER NOT NULL,\n  updated_at      INTEGER NOT NULL\n)",
      "CREATE TABLE IF NOT EXISTS live_state (\n  id         TEXT PRIMARY KEY,\n  json       TEXT    NOT NULL,\n  updated_at INTEGER NOT NULL\n) WITHOUT ROWID",
      "CREATE TABLE IF NOT EXISTS monitor_uptime (\n  monitor_id TEXT PRIMARY KEY,\n  days_json  TEXT    NOT NULL,\n  updated_at INTEGER NOT NULL\n) WITHOUT ROWID",
      "CREATE TABLE IF NOT EXISTS events (\n  id         INTEGER PRIMARY KEY AUTOINCREMENT,\n  monitor_id TEXT    NOT NULL,\n  status     INTEGER NOT NULL,\n  message    TEXT,\n  created_at INTEGER NOT NULL\n)",
      "CREATE INDEX IF NOT EXISTS idx_events_monitor ON events(monitor_id, created_at DESC)",
    ],
  },
  {
    name: "0002_ui_support.sql",
    statements: [
      "ALTER TABLE monitors ADD COLUMN num_id INTEGER",
      "UPDATE monitors SET num_id = rowid WHERE num_id IS NULL",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_monitors_num_id ON monitors(num_id)",
      "CREATE TABLE IF NOT EXISTS heartbeat_ring (\n  id         TEXT PRIMARY KEY,\n  json       TEXT    NOT NULL,\n  updated_at INTEGER NOT NULL\n) WITHOUT ROWID",
    ],
  },
  {
    name: "0003_auth.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS users (\n  id            TEXT PRIMARY KEY,\n  username      TEXT    NOT NULL,\n  password_hash TEXT    NOT NULL,\n  created_at    INTEGER NOT NULL,\n  updated_at    INTEGER NOT NULL,\n  failed_count  INTEGER NOT NULL DEFAULT 0,\n  locked_until  INTEGER NOT NULL DEFAULT 0\n)",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username COLLATE NOCASE)",
      "CREATE TABLE IF NOT EXISTS sessions (\n  token_hash TEXT PRIMARY KEY,\n  user_id    TEXT    NOT NULL,\n  created_at INTEGER NOT NULL,\n  expires_at INTEGER NOT NULL,\n  user_agent TEXT\n) WITHOUT ROWID",
      "CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)",
      "CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)",
    ],
  },
  {
    name: "0005_monitor_addons.sql",
    statements: [
      "ALTER TABLE monitors ADD COLUMN check_ssl    INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE monitors ADD COLUMN check_domain INTEGER NOT NULL DEFAULT 0",
    ],
  },
  {
    name: "0006_notifications.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS notifications (\n  id          TEXT PRIMARY KEY,\n  name        TEXT NOT NULL,\n  type        TEXT NOT NULL CHECK (type IN ('telegram','feishu')),\n  config_json TEXT NOT NULL,\n  active      INTEGER NOT NULL DEFAULT 1,\n  created_at  INTEGER NOT NULL,\n  updated_at  INTEGER NOT NULL\n)",
    ],
  },
  {
    name: "0007_notification_providers.sql",
    statements: [
      "CREATE TABLE notifications_new (\n  id          TEXT PRIMARY KEY,\n  name        TEXT NOT NULL,\n  type        TEXT NOT NULL CHECK (type IN (\n                'telegram','feishu','slack','discord','webhook','apprise','serverchan'\n              )),\n  config_json TEXT NOT NULL,\n  active      INTEGER NOT NULL DEFAULT 1,\n  created_at  INTEGER NOT NULL,\n  updated_at  INTEGER NOT NULL\n)",
      "INSERT INTO notifications_new\n  SELECT id, name, type, config_json, active, created_at, updated_at FROM notifications",
      "DROP TABLE notifications",
      "ALTER TABLE notifications_new RENAME TO notifications",
    ],
  },
  {
    name: "0008_monitor_types.sql",
    statements: [
      "ALTER TABLE monitors ADD COLUMN options_json TEXT NOT NULL DEFAULT '{}'",
      "ALTER TABLE monitors ADD COLUMN push_token TEXT",
      "CREATE TABLE monitors_new (\n  id              TEXT PRIMARY KEY,\n  num_id          INTEGER,\n  name            TEXT    NOT NULL,\n  type            TEXT    NOT NULL CHECK (type IN ('http', 'tcp', 'push')),\n  target          TEXT    NOT NULL,\n  method          TEXT    NOT NULL DEFAULT 'GET',\n  expected_status TEXT    NOT NULL DEFAULT '200-299',\n  keyword         TEXT,\n  interval_sec    INTEGER NOT NULL DEFAULT 60,\n  timeout_ms      INTEGER NOT NULL DEFAULT 10000,\n  warn_days       INTEGER NOT NULL DEFAULT 14,\n  check_ssl       INTEGER NOT NULL DEFAULT 0,\n  check_domain    INTEGER NOT NULL DEFAULT 0,\n  options_json    TEXT    NOT NULL DEFAULT '{}',\n  push_token      TEXT,\n  active          INTEGER NOT NULL DEFAULT 1,\n  created_at      INTEGER NOT NULL,\n  updated_at      INTEGER NOT NULL\n)",
      "INSERT INTO monitors_new\n  (id, num_id, name, type, target, method, expected_status, keyword,\n   interval_sec, timeout_ms, warn_days, check_ssl, check_domain,\n   options_json, push_token, active, created_at, updated_at)\n  SELECT\n   id, num_id, name, type, target, method, expected_status, keyword,\n   interval_sec, timeout_ms, warn_days, check_ssl, check_domain,\n   options_json, push_token, active, created_at, updated_at\n  FROM monitors",
      "DROP TABLE monitors",
      "ALTER TABLE monitors_new RENAME TO monitors",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_monitors_num_id ON monitors(num_id)",
      "CREATE TABLE IF NOT EXISTS push_heartbeats (\n  monitor_id TEXT PRIMARY KEY,\n  ts         INTEGER NOT NULL,\n  status     INTEGER NOT NULL,\n  msg        TEXT NOT NULL DEFAULT '',\n  ping       INTEGER NOT NULL DEFAULT 0\n)",
      "CREATE INDEX IF NOT EXISTS idx_monitors_push_token ON monitors(push_token)",
    ],
  },
  {
    name: "0009_groups_tags.sql",
    statements: [
      "ALTER TABLE monitors ADD COLUMN group_id TEXT",
      "CREATE TABLE IF NOT EXISTS monitor_groups (\n  id         TEXT PRIMARY KEY,\n  name       TEXT NOT NULL,\n  weight     INTEGER NOT NULL DEFAULT 0,\n  created_at INTEGER NOT NULL,\n  updated_at INTEGER NOT NULL\n)",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_monitor_groups_name ON monitor_groups(name)",
      "CREATE TABLE IF NOT EXISTS tags (\n  id         TEXT PRIMARY KEY,\n  name       TEXT NOT NULL,\n  color      TEXT NOT NULL DEFAULT '#006FEE',\n  created_at INTEGER NOT NULL,\n  updated_at INTEGER NOT NULL\n)",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_tags_name ON tags(name)",
      "CREATE TABLE IF NOT EXISTS monitor_tags (\n  monitor_id TEXT NOT NULL,\n  tag_id     TEXT NOT NULL,\n  PRIMARY KEY (monitor_id, tag_id)\n)",
      "CREATE INDEX IF NOT EXISTS idx_monitor_tags_tag ON monitor_tags(tag_id)",
      "CREATE INDEX IF NOT EXISTS idx_monitors_group ON monitors(group_id)",
    ],
  },
  {
    name: "0010_notification_groups.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS notification_groups (\n  notification_id TEXT NOT NULL,\n  group_id        TEXT NOT NULL,\n  PRIMARY KEY (notification_id, group_id)\n)",
      "CREATE INDEX IF NOT EXISTS idx_notification_groups_group ON notification_groups(group_id)",
    ],
  },
  {
    name: "0011_dns_as_addon.sql",
    statements: [
      "ALTER TABLE monitors ADD COLUMN check_dns INTEGER NOT NULL DEFAULT 0",
    ],
  },
  {
    name: "0012_agent_monitors.sql",
    statements: [
      "ALTER TABLE monitors ADD COLUMN agent_token TEXT",
      "CREATE TABLE monitors_new (\n  id              TEXT PRIMARY KEY,\n  num_id          INTEGER,\n  name            TEXT    NOT NULL,\n  type            TEXT    NOT NULL CHECK (type IN ('http', 'tcp', 'push', 'agent')),\n  target          TEXT    NOT NULL,\n  method          TEXT    NOT NULL DEFAULT 'GET',\n  expected_status TEXT    NOT NULL DEFAULT '200-299',\n  keyword         TEXT,\n  interval_sec    INTEGER NOT NULL DEFAULT 60,\n  timeout_ms      INTEGER NOT NULL DEFAULT 10000,\n  warn_days       INTEGER NOT NULL DEFAULT 14,\n  check_ssl       INTEGER NOT NULL DEFAULT 0,\n  check_domain    INTEGER NOT NULL DEFAULT 0,\n  check_dns       INTEGER NOT NULL DEFAULT 0,\n  options_json    TEXT    NOT NULL DEFAULT '{}',\n  push_token      TEXT,\n  agent_token     TEXT,\n  group_id        TEXT,\n  active          INTEGER NOT NULL DEFAULT 1,\n  created_at      INTEGER NOT NULL,\n  updated_at      INTEGER NOT NULL\n)",
      "INSERT INTO monitors_new\n  (id, num_id, name, type, target, method, expected_status, keyword,\n   interval_sec, timeout_ms, warn_days, check_ssl, check_domain, check_dns,\n   options_json, push_token, agent_token, group_id, active, created_at, updated_at)\n  SELECT\n   id, num_id, name, type, target, method, expected_status, keyword,\n   interval_sec, timeout_ms, warn_days, check_ssl, check_domain, check_dns,\n   options_json, push_token, agent_token, group_id, active, created_at, updated_at\n  FROM monitors",
      "DROP TABLE monitors",
      "ALTER TABLE monitors_new RENAME TO monitors",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_monitors_num_id ON monitors(num_id)",
      "CREATE INDEX IF NOT EXISTS idx_monitors_push_token ON monitors(push_token)",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_monitors_agent_token\n  ON monitors(agent_token) WHERE agent_token IS NOT NULL",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_monitors_push_token_unique\n  ON monitors(push_token) WHERE push_token IS NOT NULL",
      "CREATE TABLE IF NOT EXISTS machine_live (\n  monitor_id TEXT PRIMARY KEY REFERENCES monitors(id) ON DELETE CASCADE,\n\n  os TEXT,\n  arch TEXT,\n  kernel TEXT,\n  cpu_model TEXT,\n  cpu_cores INTEGER,\n\n  cpu_usage REAL,\n  mem_used INTEGER,\n  mem_total INTEGER,\n  swap_used INTEGER,\n  swap_total INTEGER,\n  load_1 REAL,\n  load_5 REAL,\n  load_15 REAL,\n  disk_used INTEGER,\n  disk_total INTEGER,\n  net_up_rate INTEGER,\n  net_down_rate INTEGER,\n  net_up_total INTEGER,\n  net_down_total INTEGER,\n  connections_tcp INTEGER,\n  connections_udp INTEGER,\n  process_count INTEGER,\n  uptime INTEGER,\n  message TEXT,\n\n  reported_at INTEGER,\n  updated_at INTEGER NOT NULL\n)",
      "CREATE TABLE IF NOT EXISTS machine_history (\n  monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,\n  bucket_ts INTEGER NOT NULL,\n\n  cpu_avg REAL,\n  cpu_max REAL,\n  mem_pct_avg REAL,\n  mem_pct_max REAL,\n  load_1_avg REAL,\n  load_5_avg REAL,\n\n  PRIMARY KEY (monitor_id, bucket_ts)\n) WITHOUT ROWID",
    ],
  },
  {
    name: "0014_agent_extras.sql",
    statements: [
      "ALTER TABLE machine_live ADD COLUMN public_ip     TEXT",
      "ALTER TABLE machine_live ADD COLUMN isp           TEXT",
      "ALTER TABLE machine_live ADD COLUMN region        TEXT",
      "ALTER TABLE machine_live ADD COLUMN virtualization TEXT",
    ],
  },
  {
    name: "0015_agent_nics_mounts.sql",
    statements: [
      "ALTER TABLE machine_live ADD COLUMN interfaces_json TEXT",
      "ALTER TABLE machine_live ADD COLUMN mounts_json      TEXT",
    ],
  },
  {
    name: "0016_housekeeping.sql",
    statements: [
      "CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC)",
      "CREATE TABLE IF NOT EXISTS pending_notifications (\n  id           TEXT PRIMARY KEY,\n  event_id     TEXT NOT NULL,\n  channel_id   TEXT NOT NULL,\n  payload_json TEXT NOT NULL,\n  created_at   INTEGER NOT NULL,\n  UNIQUE(event_id, channel_id)\n)",
    ],
  },
  {
    name: "0017_agent_transport.sql",
    statements: [
      "ALTER TABLE machine_live ADD COLUMN transport TEXT",
    ],
  },
  {
    name: "0018_themes.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS themes (\n  short        TEXT PRIMARY KEY,\n  name         TEXT NOT NULL,\n  version      TEXT NOT NULL,\n  description  TEXT,\n  author       TEXT,\n  source_url   TEXT,\n  manifest_json TEXT NOT NULL,\n  is_active    INTEGER NOT NULL DEFAULT 0,\n  installed_at INTEGER NOT NULL,\n  updated_at   INTEGER NOT NULL\n)",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_themes_one_active\n  ON themes(is_active) WHERE is_active = 1",
    ],
  },
  {
    name: "0019_theme_catalogs.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS theme_catalogs (\n  url        TEXT PRIMARY KEY,\n  name       TEXT,\n  position   INTEGER NOT NULL DEFAULT 0,\n  fetched_at INTEGER,\n  theme_count INTEGER,\n  added_at   INTEGER NOT NULL\n)",
      "CREATE INDEX IF NOT EXISTS idx_theme_catalogs_position\n  ON theme_catalogs(position, added_at)",
    ],
  },
  {
    name: "0020_theme_settings.sql",
    statements: [

    ],
  },
  {
    name: "0021_agent_aggregate_availability.sql",
    statements: [
      "ALTER TABLE machine_live ADD COLUMN version TEXT",
      "ALTER TABLE machine_live ADD COLUMN public_ipv6 TEXT",
      "ALTER TABLE machine_live ADD COLUMN report_interval_secs INTEGER",
      "ALTER TABLE machine_history ADD COLUMN sample_count INTEGER",
      "ALTER TABLE machine_history ADD COLUMN duration_sec INTEGER",
      "ALTER TABLE machine_history ADD COLUMN quality TEXT",
      "ALTER TABLE machine_history ADD COLUMN net_up_bytes INTEGER",
      "ALTER TABLE machine_history ADD COLUMN net_down_bytes INTEGER",
      "ALTER TABLE machine_history ADD COLUMN network_duration_sec INTEGER",
      "CREATE TABLE agent_uptime_daily (\n  monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,\n  day TEXT NOT NULL,\n  total INTEGER NOT NULL,\n  up INTEGER NOT NULL,\n  warn INTEGER NOT NULL,\n  last_minute_ts INTEGER NOT NULL,\n  PRIMARY KEY (monitor_id, day)\n) WITHOUT ROWID",
    ],
  },
  {
    name: "0022_agent_alerts_outbox.sql",
    statements: [
      "ALTER TABLE pending_notifications ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE pending_notifications ADD COLUMN next_attempt INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE pending_notifications ADD COLUMN lease_until INTEGER NOT NULL DEFAULT 0",
      "CREATE INDEX IF NOT EXISTS idx_pending_notifications_due ON pending_notifications(next_attempt, lease_until, created_at)",
    ],
  },
  {
    name: "0024_agent_probe_jobs.sql",
    statements: [
      "ALTER TABLE machine_live ADD COLUMN probe_capabilities TEXT",
      "CREATE TABLE IF NOT EXISTS agent_probe_jobs (\n  run_id TEXT PRIMARY KEY,\n  monitor_id TEXT NOT NULL,\n  agent_id TEXT NOT NULL,\n  target TEXT NOT NULL,\n  probe_type TEXT NOT NULL CHECK (probe_type IN ('http', 'tcp')),\n  method TEXT NOT NULL,\n  options_json TEXT NOT NULL,\n  expected_status TEXT NOT NULL,\n  keyword TEXT,\n  timeout_ms INTEGER NOT NULL,\n  interval_sec INTEGER NOT NULL,\n  scheduled_at INTEGER NOT NULL,\n  source_version TEXT NOT NULL,\n  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'completed', 'expired')),\n  lease_token TEXT,\n  lease_until INTEGER,\n  attempts INTEGER NOT NULL DEFAULT 0,\n  observed_at INTEGER,\n  status INTEGER,\n  status_code INTEGER,\n  latency_ms REAL,\n  message TEXT,\n  completed_at INTEGER,\n  consumed_at INTEGER,\n  UNIQUE (monitor_id, scheduled_at)\n)",
      "CREATE INDEX IF NOT EXISTS idx_agent_probe_jobs_poll\n  ON agent_probe_jobs(agent_id, state, scheduled_at)",
      "CREATE INDEX IF NOT EXISTS idx_agent_probe_jobs_latest\n  ON agent_probe_jobs(monitor_id, state, completed_at DESC)",
    ],
  },
  {
    name: "0025_theme_versions.sql",
    statements: [
      "ALTER TABLE themes ADD COLUMN id TEXT",
      "ALTER TABLE themes ADD COLUMN active_version TEXT",
      "ALTER TABLE themes ADD COLUMN previous_active_version TEXT",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_themes_id ON themes(id)",
      "CREATE TABLE IF NOT EXISTS theme_versions (\n  id TEXT NOT NULL,\n  version TEXT NOT NULL,\n  digest TEXT NOT NULL,\n  prefix TEXT NOT NULL,\n  manifest_json TEXT NOT NULL,\n  installed_at INTEGER NOT NULL,\n  PRIMARY KEY (id, version, digest)\n)",
      "CREATE INDEX IF NOT EXISTS idx_theme_versions_latest ON theme_versions(id, installed_at DESC)",
    ],
  },
  {
    name: "0026_cron_tick_lease.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS cron_tick_lease (\n  id               INTEGER PRIMARY KEY CHECK (id = 1),\n  owner            TEXT,\n  lease_until      INTEGER NOT NULL DEFAULT 0,\n  completed_minute INTEGER NOT NULL DEFAULT -1\n)",
    ],
  },
  {
    name: "0027_auth_setup.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS auth_login_limits (\n  key_hash TEXT PRIMARY KEY,\n  attempts INTEGER NOT NULL,\n  window_started INTEGER NOT NULL,\n  locked_until INTEGER NOT NULL DEFAULT 0\n)",
      "CREATE INDEX IF NOT EXISTS idx_auth_login_limits_window_started\n  ON auth_login_limits(window_started)",
      "CREATE TABLE IF NOT EXISTS auth_setup_state (\n  id INTEGER PRIMARY KEY CHECK (id = 1),\n  completed INTEGER NOT NULL DEFAULT 0,\n  claim_id TEXT\n)",
      "INSERT INTO auth_setup_state (id, completed, claim_id)\nSELECT 1,\n  CASE WHEN EXISTS (\n    SELECT 1 FROM users\n  ) THEN 1 ELSE 0 END,\n  NULL\nWHERE NOT EXISTS (SELECT 1 FROM auth_setup_state WHERE id = 1)",
    ],
  },
  {
    name: "0029_agent_commands.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS agent_commands (\n  id             TEXT PRIMARY KEY,\n  agent_id       TEXT NOT NULL,\n  action         TEXT NOT NULL CHECK (action IN ('upgrade', 'restart', 're_report')),\n  queued_at      INTEGER NOT NULL,\n  state          TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'completed', 'expired')),\n  lease_token    TEXT,\n  lease_until    INTEGER,\n  attempts       INTEGER NOT NULL DEFAULT 0,\n  ok             INTEGER,\n  message        TEXT,\n  completed_at   INTEGER,\n  issued_by      TEXT\n)",
      "CREATE INDEX IF NOT EXISTS idx_agent_commands_poll\n  ON agent_commands(agent_id, state, queued_at)",
      "CREATE INDEX IF NOT EXISTS idx_agent_commands_recent\n  ON agent_commands(agent_id, queued_at DESC)",
    ],
  },
  {
    name: "0030_agent_check_update.sql",
    statements: [
      "CREATE TABLE agent_commands_new (\n  id             TEXT PRIMARY KEY,\n  agent_id       TEXT NOT NULL,\n  action         TEXT NOT NULL CHECK (action IN ('upgrade', 'restart', 're_report', 'check_update')),\n  queued_at      INTEGER NOT NULL,\n  state          TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'completed', 'expired')),\n  lease_token    TEXT,\n  lease_until    INTEGER,\n  attempts       INTEGER NOT NULL DEFAULT 0,\n  ok             INTEGER,\n  message        TEXT,\n  completed_at   INTEGER,\n  issued_by      TEXT\n)",
      "INSERT INTO agent_commands_new\n  (id, agent_id, action, queued_at, state, lease_token, lease_until, attempts, ok, message, completed_at, issued_by)\n  SELECT\n   id, agent_id, action, queued_at, state, lease_token, lease_until, attempts, ok, message, completed_at, issued_by\n  FROM agent_commands",
      "DROP TABLE agent_commands",
      "ALTER TABLE agent_commands_new RENAME TO agent_commands",
      "CREATE INDEX IF NOT EXISTS idx_agent_commands_poll\n  ON agent_commands(agent_id, state, queued_at)",
      "CREATE INDEX IF NOT EXISTS idx_agent_commands_recent\n  ON agent_commands(agent_id, queued_at DESC)",
    ],
  },
  {
    name: "0031_notification_deliveries.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS notification_deliveries (\n  id           TEXT PRIMARY KEY,\n  channel_id   TEXT NOT NULL,\n  monitor_id   TEXT,\n  monitor_name TEXT,\n  status       INTEGER NOT NULL,\n  ok           INTEGER NOT NULL,\n  latency_ms   INTEGER NOT NULL,\n  error        TEXT,\n  created_at   INTEGER NOT NULL\n)",
      "CREATE INDEX IF NOT EXISTS idx_notification_deliveries_created\n  ON notification_deliveries(created_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_notification_deliveries_channel\n  ON notification_deliveries(channel_id, created_at DESC)",
    ],
  },
  {
    name: "0032_usage_daily.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS usage_daily (\n  day               TEXT PRIMARY KEY,\n  rows_read         INTEGER NOT NULL DEFAULT 0,\n  rows_written      INTEGER NOT NULL DEFAULT 0,\n  statements        INTEGER NOT NULL DEFAULT 0,\n  ticks             INTEGER NOT NULL DEFAULT 0,\n  peak_subrequests  INTEGER NOT NULL DEFAULT 0,\n  updated_at        INTEGER NOT NULL\n)",
    ],
  },
  {
    name: "0034_site_icon.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS site_icon (\n  singleton     INTEGER NOT NULL PRIMARY KEY CHECK (singleton = 1),\n  bytes         BLOB NOT NULL,\n  content_type  TEXT NOT NULL,\n  byte_size     INTEGER NOT NULL,\n  filename      TEXT,\n  updated_at    INTEGER NOT NULL\n)",
    ],
  },
  {
    name: "0035_user_avatars.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS user_avatars (\n  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,\n  data_url TEXT NOT NULL,\n  version TEXT NOT NULL,\n  updated_at INTEGER NOT NULL\n)",
    ],
  },
  {
    name: "0036_agent_runtime_config.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS agent_runtime_configs (\n  monitor_id TEXT PRIMARY KEY REFERENCES monitors(id) ON DELETE CASCADE,\n  desired_json TEXT,\n  desired_revision TEXT,\n  reported_json TEXT,\n  applied_revision TEXT,\n  last_error TEXT,\n  updated_at INTEGER NOT NULL\n)",
    ],
  },
  {
    name: "0037_agent_registry_visibility.sql",
    statements: [
      "CREATE TABLE agents (\n  id TEXT PRIMARY KEY,\n  name TEXT NOT NULL,\n  token TEXT NOT NULL UNIQUE,\n  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),\n  group_id TEXT REFERENCES monitor_groups(id) ON DELETE SET NULL,\n  options_json TEXT NOT NULL DEFAULT '{}',\n  created_at INTEGER NOT NULL,\n  updated_at INTEGER NOT NULL\n)",
      "INSERT INTO agents (id,name,token,active,group_id,options_json,created_at,updated_at)\n  SELECT id,name,agent_token,active,group_id,\n    json_object('probe_enabled',json(CASE WHEN json_extract(options_json,'$.probe_enabled')=0 THEN 'false' ELSE 'true' END)),created_at,updated_at\n  FROM monitors WHERE type='agent'",
      "ALTER TABLE monitors ADD COLUMN agent_id TEXT REFERENCES agents(id) ON DELETE RESTRICT",
      "ALTER TABLE monitors ADD COLUMN is_public INTEGER NOT NULL DEFAULT 1 CHECK (is_public IN (0, 1))",
      "UPDATE monitors SET agent_id=id, options_json=json_remove(options_json,'$.probe_enabled') WHERE type='agent'",
      "UPDATE monitors SET agent_id=json_extract(options_json,'$.check_source.agent_id') WHERE type IN ('http','tcp') AND json_extract(options_json,'$.check_source.type')='agent'",
      "CREATE INDEX idx_monitors_agent_id ON monitors(agent_id)",
      "CREATE INDEX idx_monitors_public_active ON monitors(is_public,active)",
      "CREATE TABLE machine_live_separated (\n  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,\n\n  os TEXT,\n  arch TEXT,\n  kernel TEXT,\n  cpu_model TEXT,\n  cpu_cores INTEGER,\n\n  cpu_usage REAL,\n  mem_used INTEGER,\n  mem_total INTEGER,\n  swap_used INTEGER,\n  swap_total INTEGER,\n  load_1 REAL,\n  load_5 REAL,\n  load_15 REAL,\n  disk_used INTEGER,\n  disk_total INTEGER,\n  net_up_rate INTEGER,\n  net_down_rate INTEGER,\n  net_up_total INTEGER,\n  net_down_total INTEGER,\n  connections_tcp INTEGER,\n  connections_udp INTEGER,\n  process_count INTEGER,\n  uptime INTEGER,\n  message TEXT,\n\n  reported_at INTEGER,\n  updated_at INTEGER NOT NULL\n, public_ip     TEXT, isp           TEXT, region        TEXT, virtualization TEXT, interfaces_json TEXT, mounts_json      TEXT, transport TEXT, version TEXT, public_ipv6 TEXT, report_interval_secs INTEGER, probe_capabilities TEXT)",
      "INSERT INTO machine_live_separated (agent_id,os,arch,kernel,cpu_model,cpu_cores,cpu_usage,mem_used,mem_total,swap_used,swap_total,load_1,load_5,load_15,disk_used,disk_total,net_up_rate,net_down_rate,net_up_total,net_down_total,connections_tcp,connections_udp,process_count,uptime,message,reported_at,updated_at,public_ip,isp,region,virtualization,interfaces_json,mounts_json,transport,version,public_ipv6,report_interval_secs,probe_capabilities) SELECT monitor_id,os,arch,kernel,cpu_model,cpu_cores,cpu_usage,mem_used,mem_total,swap_used,swap_total,load_1,load_5,load_15,disk_used,disk_total,net_up_rate,net_down_rate,net_up_total,net_down_total,connections_tcp,connections_udp,process_count,uptime,message,reported_at,updated_at,public_ip,isp,region,virtualization,interfaces_json,mounts_json,transport,version,public_ipv6,report_interval_secs,probe_capabilities FROM machine_live",
      "DROP TABLE machine_live",
      "ALTER TABLE machine_live_separated RENAME TO machine_live",
      "CREATE TABLE machine_history_separated (\n  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,\n  bucket_ts INTEGER NOT NULL,\n\n  cpu_avg REAL,\n  cpu_max REAL,\n  mem_pct_avg REAL,\n  mem_pct_max REAL,\n  load_1_avg REAL,\n  load_5_avg REAL, sample_count INTEGER, duration_sec INTEGER, quality TEXT, net_up_bytes INTEGER, net_down_bytes INTEGER, network_duration_sec INTEGER,\n\n  PRIMARY KEY (agent_id, bucket_ts)\n) WITHOUT ROWID",
      "INSERT INTO machine_history_separated (agent_id,bucket_ts,cpu_avg,cpu_max,mem_pct_avg,mem_pct_max,load_1_avg,load_5_avg,sample_count,duration_sec,quality,net_up_bytes,net_down_bytes,network_duration_sec) SELECT monitor_id,bucket_ts,cpu_avg,cpu_max,mem_pct_avg,mem_pct_max,load_1_avg,load_5_avg,sample_count,duration_sec,quality,net_up_bytes,net_down_bytes,network_duration_sec FROM machine_history",
      "DROP TABLE machine_history",
      "ALTER TABLE machine_history_separated RENAME TO machine_history",
      "CREATE TABLE agent_runtime_configs_separated (\n  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,\n  desired_json TEXT,\n  desired_revision TEXT,\n  reported_json TEXT,\n  applied_revision TEXT,\n  last_error TEXT,\n  updated_at INTEGER NOT NULL\n)",
      "INSERT INTO agent_runtime_configs_separated (agent_id,desired_json,desired_revision,reported_json,applied_revision,last_error,updated_at) SELECT monitor_id,desired_json,desired_revision,reported_json,applied_revision,last_error,updated_at FROM agent_runtime_configs",
      "DROP TABLE agent_runtime_configs",
      "ALTER TABLE agent_runtime_configs_separated RENAME TO agent_runtime_configs",
      "DROP INDEX idx_monitors_agent_token",
      "ALTER TABLE monitors DROP COLUMN agent_token",
      "ALTER TABLE agent_probe_jobs ADD COLUMN check_ssl INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE agent_probe_jobs ADD COLUMN check_domain INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE agent_probe_jobs ADD COLUMN check_dns INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE agent_probe_jobs ADD COLUMN warn_days INTEGER NOT NULL DEFAULT 14",
      "ALTER TABLE agent_probe_jobs ADD COLUMN requested_addons_json TEXT NOT NULL DEFAULT '{}'",
      "ALTER TABLE agent_probe_jobs ADD COLUMN addons_json TEXT",
    ],
  },
  {
    name: "0038_agent_inventory.sql",
    statements: [
      "ALTER TABLE agents DROP COLUMN group_id",
    ],
  },
  {
    name: "0039_agent_network_probes.sql",
    statements: [
      "CREATE TABLE saved_agent_uptime AS SELECT * FROM agent_uptime_daily",
      "DROP TABLE agent_uptime_daily",
      "CREATE TABLE monitors_agent_protocols (\n  id              TEXT PRIMARY KEY,\n  num_id          INTEGER,\n  name            TEXT    NOT NULL,\n  type            TEXT    NOT NULL CHECK (type IN ('http', 'tcp', 'udp', 'icmp', 'push', 'agent')),\n  target          TEXT    NOT NULL,\n  method          TEXT    NOT NULL DEFAULT 'GET',\n  expected_status TEXT    NOT NULL DEFAULT '200-299',\n  keyword         TEXT,\n  interval_sec    INTEGER NOT NULL DEFAULT 60,\n  timeout_ms      INTEGER NOT NULL DEFAULT 10000,\n  warn_days       INTEGER NOT NULL DEFAULT 14,\n  check_ssl       INTEGER NOT NULL DEFAULT 0,\n  check_domain    INTEGER NOT NULL DEFAULT 0,\n  check_dns       INTEGER NOT NULL DEFAULT 0,\n  options_json    TEXT    NOT NULL DEFAULT '{}',\n  push_token      TEXT,\n  group_id        TEXT,\n  active          INTEGER NOT NULL DEFAULT 1,\n  created_at      INTEGER NOT NULL,\n  updated_at      INTEGER NOT NULL\n, agent_id TEXT REFERENCES agents(id) ON DELETE RESTRICT, is_public INTEGER NOT NULL DEFAULT 1 CHECK (is_public IN (0, 1)))",
      "INSERT INTO monitors_agent_protocols (id,num_id,name,type,target,method,expected_status,keyword,interval_sec,timeout_ms,warn_days,check_ssl,check_domain,check_dns,options_json,push_token,group_id,active,created_at,updated_at,agent_id,is_public) SELECT id,num_id,name,type,target,method,expected_status,keyword,interval_sec,timeout_ms,warn_days,check_ssl,check_domain,check_dns,options_json,push_token,group_id,active,created_at,updated_at,agent_id,is_public FROM monitors",
      "DROP TABLE monitors",
      "ALTER TABLE monitors_agent_protocols RENAME TO monitors",
      "CREATE UNIQUE INDEX idx_monitors_num_id ON monitors(num_id)",
      "CREATE INDEX idx_monitors_push_token ON monitors(push_token)",
      "CREATE UNIQUE INDEX idx_monitors_push_token_unique\n  ON monitors(push_token) WHERE push_token IS NOT NULL",
      "CREATE INDEX idx_monitors_agent_id ON monitors(agent_id)",
      "CREATE INDEX idx_monitors_public_active ON monitors(is_public,active)",
      "CREATE TABLE agent_uptime_daily (\n  monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,\n  day TEXT NOT NULL,\n  total INTEGER NOT NULL,\n  up INTEGER NOT NULL,\n  warn INTEGER NOT NULL,\n  last_minute_ts INTEGER NOT NULL,\n  PRIMARY KEY (monitor_id, day)\n) WITHOUT ROWID",
      "INSERT INTO agent_uptime_daily (monitor_id,day,total,up,warn,last_minute_ts) SELECT monitor_id,day,total,up,warn,last_minute_ts FROM saved_agent_uptime",
      "DROP TABLE saved_agent_uptime",
      "CREATE TABLE agent_probe_jobs_protocols (\n  run_id TEXT PRIMARY KEY,\n  monitor_id TEXT NOT NULL,\n  agent_id TEXT NOT NULL,\n  target TEXT NOT NULL,\n  probe_type TEXT NOT NULL CHECK (probe_type IN ('http', 'tcp', 'udp', 'icmp')),\n  method TEXT NOT NULL,\n  options_json TEXT NOT NULL,\n  expected_status TEXT NOT NULL,\n  keyword TEXT,\n  timeout_ms INTEGER NOT NULL,\n  interval_sec INTEGER NOT NULL,\n  scheduled_at INTEGER NOT NULL,\n  source_version TEXT NOT NULL,\n  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'completed', 'expired')),\n  lease_token TEXT,\n  lease_until INTEGER,\n  attempts INTEGER NOT NULL DEFAULT 0,\n  observed_at INTEGER,\n  status INTEGER,\n  status_code INTEGER,\n  latency_ms REAL,\n  message TEXT,\n  completed_at INTEGER,\n  consumed_at INTEGER, check_ssl INTEGER NOT NULL DEFAULT 0, check_domain INTEGER NOT NULL DEFAULT 0, check_dns INTEGER NOT NULL DEFAULT 0, warn_days INTEGER NOT NULL DEFAULT 14, requested_addons_json TEXT NOT NULL DEFAULT '{}', addons_json TEXT,\n  UNIQUE (monitor_id, scheduled_at)\n)",
      "INSERT INTO agent_probe_jobs_protocols (run_id,monitor_id,agent_id,target,probe_type,method,options_json,expected_status,keyword,timeout_ms,interval_sec,scheduled_at,source_version,state,lease_token,lease_until,attempts,observed_at,status,status_code,latency_ms,message,completed_at,consumed_at,check_ssl,check_domain,check_dns,warn_days,requested_addons_json,addons_json) SELECT run_id,monitor_id,agent_id,target,probe_type,method,options_json,expected_status,keyword,timeout_ms,interval_sec,scheduled_at,source_version,state,lease_token,lease_until,attempts,observed_at,status,status_code,latency_ms,message,completed_at,consumed_at,check_ssl,check_domain,check_dns,warn_days,requested_addons_json,addons_json FROM agent_probe_jobs",
      "DROP TABLE agent_probe_jobs",
      "ALTER TABLE agent_probe_jobs_protocols RENAME TO agent_probe_jobs",
      "CREATE INDEX idx_agent_probe_jobs_poll\n  ON agent_probe_jobs(agent_id, state, scheduled_at)",
      "CREATE INDEX idx_agent_probe_jobs_latest\n  ON agent_probe_jobs(monitor_id, state, completed_at DESC)",
    ],
  },
  {
    name: "0040_presentation.sql",
    statements: [
      "CREATE TABLE presentation_state (id TEXT PRIMARY KEY, published_json TEXT NOT NULL, draft_json TEXT NOT NULL, revision TEXT NOT NULL, updated_at INTEGER NOT NULL)",
      "CREATE TABLE agent_groups (id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE,weight INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)",
      "CREATE TABLE agent_tags (id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE,color TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)",
      "ALTER TABLE agents ADD COLUMN group_id TEXT REFERENCES agent_groups(id) ON DELETE SET NULL",
      "CREATE TABLE agent_tag_links (agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,tag_id TEXT NOT NULL REFERENCES agent_tags(id) ON DELETE CASCADE,PRIMARY KEY(agent_id,tag_id))",
      "CREATE INDEX idx_agents_group ON agents(group_id)",
      "CREATE INDEX idx_agent_tags_lookup ON agent_tag_links(tag_id)",
      "DROP INDEX idx_themes_one_active",
      "ALTER TABLE themes DROP COLUMN previous_active_version",
      "ALTER TABLE themes DROP COLUMN active_version",
      "ALTER TABLE themes DROP COLUMN is_active",
    ],
  },
  {
    name: "0041_theme_operations.sql",
    statements: [
      "ALTER TABLE themes ADD COLUMN deleting INTEGER NOT NULL DEFAULT 0",
      "CREATE TABLE theme_operations (id TEXT PRIMARY KEY, token TEXT NOT NULL, expires_at INTEGER NOT NULL)",
    ],
  },
  {
    name: "0042_settings_visibility.sql",
    statements: [
      "ALTER TABLE agents ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0 CHECK(is_public IN (0,1))",
      "UPDATE agents SET is_public=1 WHERE EXISTS (\n  SELECT 1 FROM presentation_state p WHERE p.id='main' AND (\n    (json_extract(p.published_json,'$.pages.agent.selection')='selected' AND agents.id IN (SELECT value FROM json_each(p.published_json,'$.pages.agent.ids'))) OR\n    (json_extract(p.published_json,'$.pages.agent.selection')='groups' AND agents.group_id IN (SELECT value FROM json_each(p.published_json,'$.pages.agent.groupIds'))) OR\n    (json_extract(p.published_json,'$.pages.agent.selection')='tags' AND EXISTS (SELECT 1 FROM agent_tag_links l WHERE l.agent_id=agents.id AND l.tag_id IN (SELECT value FROM json_each(p.published_json,'$.pages.agent.tagIds'))))\n  )\n)",
      "CREATE INDEX idx_agents_public_active ON agents(is_public,active)",
      "UPDATE presentation_state SET published_json=json_object(\n  'agentEnabled',json(CASE WHEN json_extract(published_json,'$.agentEnabled')=1 THEN 'true' ELSE 'false' END),\n  'workerService',json_extract(published_json,'$.workerService'),\n  'domains',json_extract(published_json,'$.domains'),\n  'pages',json_object(\n    'monitor',json_object('theme',json_extract(published_json,'$.pages.monitor.theme'),'themeOptions',json_extract(published_json,'$.pages.monitor.themeOptions')),\n    'agent',json_object('theme',json_extract(published_json,'$.pages.agent.theme'),'themeOptions',json_extract(published_json,'$.pages.agent.themeOptions'))\n  )),revision='settings-v2-'||updated_at",
      "ALTER TABLE presentation_state DROP COLUMN draft_json",
      "ALTER TABLE presentation_state RENAME COLUMN published_json TO config_json",
    ],
  },
  {
    name: "0043_presentation_refinements.sql",
    statements: [
      "UPDATE presentation_state SET config_json=json_set(config_json,'$.domains',json((\n  SELECT json_group_array(json_object('hostname',json_extract(value,'$.hostname'),'page',json_extract(value,'$.page')))\n  FROM json_each(presentation_state.config_json,'$.domains')\n))),revision='refinements-'||revision",
    ],
  },
  {
    name: "0044_agent_history_daily.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS agent_history_daily (\n  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,\n  days_json TEXT NOT NULL,\n  updated_at INTEGER NOT NULL\n) WITHOUT ROWID",
    ],
  },
  {
    name: "0045_ai_management.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS ai_channels (\n  id TEXT PRIMARY KEY,\n  name TEXT NOT NULL UNIQUE,\n  base_url TEXT NOT NULL,\n  protocol TEXT NOT NULL CHECK (protocol = 'openai'),\n  credential_ciphertext TEXT NOT NULL,\n  revision TEXT NOT NULL,\n  created_at BIGINT NOT NULL,\n  updated_at BIGINT NOT NULL\n)",
      "CREATE TABLE IF NOT EXISTS ai_models (\n  id TEXT PRIMARY KEY,\n  channel_id TEXT NOT NULL REFERENCES ai_channels(id) ON DELETE CASCADE,\n  name TEXT NOT NULL,\n  model_id TEXT NOT NULL,\n  interval_sec INTEGER NOT NULL CHECK (interval_sec BETWEEN 60 AND 86400),\n  timeout_ms INTEGER NOT NULL CHECK (timeout_ms BETWEEN 1000 AND 60000 AND timeout_ms < interval_sec * 1000),\n  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),\n  is_public INTEGER NOT NULL CHECK (is_public IN (0, 1)),\n  revision TEXT NOT NULL,\n  created_at BIGINT NOT NULL,\n  updated_at BIGINT NOT NULL,\n  UNIQUE (channel_id, model_id),\n  UNIQUE (channel_id, name)\n)",
    ],
  },
  {
    name: "0046_ai_runtime.sql",
    statements: [
      "ALTER TABLE ai_models ADD COLUMN notification_channel_ids TEXT NOT NULL DEFAULT '[]'",
      "CREATE TABLE IF NOT EXISTS ai_runtime (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, revision TEXT NOT NULL)",
      "INSERT INTO ai_runtime(id,json,revision) VALUES(1,'{\"models\":{},\"channels\":{}}','initial')",
      "CREATE TABLE IF NOT EXISTS ai_daily (model_id TEXT PRIMARY KEY REFERENCES ai_models(id) ON DELETE CASCADE, days_json TEXT NOT NULL)",
    ],
  },
  {
    name: "0047_check_queue.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS check_queue_control (id INTEGER PRIMARY KEY CHECK(id=1),json TEXT NOT NULL,revision TEXT NOT NULL)",
      "INSERT INTO check_queue_control(id,json,revision) VALUES(1,'{\"enabled\":false,\"generation\":\"initial\",\"verification\":null,\"pending\":{},\"lastEnqueuedAt\":null,\"lastProcessedAt\":null,\"lastError\":null}','initial')",
    ],
  },
  {
    name: "0048_ai_protocols.sql",
    statements: [
      "PRAGMA defer_foreign_keys = ON",
      "CREATE TABLE ai_channels_new (\n  id TEXT PRIMARY KEY,\n  name TEXT NOT NULL UNIQUE,\n  base_url TEXT NOT NULL,\n  protocol TEXT NOT NULL CHECK (protocol IN ('openai', 'openai_responses', 'anthropic', 'gemini')),\n  credential_ciphertext TEXT NOT NULL,\n  revision TEXT NOT NULL,\n  created_at BIGINT NOT NULL,\n  updated_at BIGINT NOT NULL\n)",
      "CREATE TABLE ai_models_new (\n  id TEXT PRIMARY KEY,\n  channel_id TEXT NOT NULL REFERENCES ai_channels_new(id) ON DELETE CASCADE,\n  name TEXT NOT NULL,\n  model_id TEXT NOT NULL,\n  interval_sec INTEGER NOT NULL CHECK (interval_sec BETWEEN 60 AND 86400),\n  timeout_ms INTEGER NOT NULL CHECK (timeout_ms BETWEEN 1000 AND 60000 AND timeout_ms < interval_sec * 1000),\n  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),\n  is_public INTEGER NOT NULL CHECK (is_public IN (0, 1)),\n  revision TEXT NOT NULL,\n  created_at BIGINT NOT NULL,\n  updated_at BIGINT NOT NULL,\n  notification_channel_ids TEXT NOT NULL DEFAULT '[]',\n  UNIQUE (channel_id, model_id),\n  UNIQUE (channel_id, name)\n)",
      "CREATE TABLE ai_daily_new (\n  model_id TEXT PRIMARY KEY REFERENCES ai_models_new(id) ON DELETE CASCADE,\n  days_json TEXT NOT NULL\n)",
      "INSERT INTO ai_channels_new SELECT id,name,base_url,protocol,credential_ciphertext,revision,created_at,updated_at FROM ai_channels",
      "INSERT INTO ai_models_new SELECT id,channel_id,name,model_id,interval_sec,timeout_ms,enabled,is_public,revision,created_at,updated_at,notification_channel_ids FROM ai_models",
      "INSERT INTO ai_daily_new SELECT model_id,days_json FROM ai_daily",
      "DROP TABLE ai_daily",
      "DROP TABLE ai_models",
      "DROP TABLE ai_channels",
      "ALTER TABLE ai_channels_new RENAME TO ai_channels",
      "ALTER TABLE ai_models_new RENAME TO ai_models",
      "ALTER TABLE ai_daily_new RENAME TO ai_daily",
      "PRAGMA defer_foreign_keys = OFF",
    ],
  },
  {
    name: "0049_ai_request_options.sql",
    statements: [
      "ALTER TABLE ai_channels ADD COLUMN headers_ciphertext TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE ai_channels ADD COLUMN header_names_json TEXT NOT NULL DEFAULT '[]'",
      "ALTER TABLE ai_models ADD COLUMN request_json TEXT NOT NULL DEFAULT '{\"prompt\":\"Reply OK.\",\"maxOutputTokens\":64,\"expectedText\":\"\"}'",
    ],
  },
  {
    name: "0050_ai_presentation.sql",
    statements: [
      "UPDATE presentation_state SET config_json=json_set(config_json,\n  '$.aiEnabled',json(CASE WHEN EXISTS(SELECT 1 FROM ai_channels) THEN 'true' ELSE 'false' END),\n  '$.aiOnMonitorPage',json('true'),\n  '$.pages.ai',json('{\"theme\":null,\"themeOptions\":{}}')),\n  revision='ai-pages-'||revision WHERE id='main'",
      "INSERT INTO presentation_state(id,config_json,revision,updated_at)\nSELECT 'main','{\"agentEnabled\":false,\"aiEnabled\":true,\"aiOnMonitorPage\":true,\"workerService\":\"uptime-polaris\",\"domains\":[],\"pages\":{\"monitor\":{\"theme\":null,\"themeOptions\":{}},\"agent\":{\"theme\":null,\"themeOptions\":{}},\"ai\":{\"theme\":null,\"themeOptions\":{}}}}','ai-pages-initial',0\nWHERE EXISTS(SELECT 1 FROM ai_channels) AND NOT EXISTS(SELECT 1 FROM presentation_state WHERE id='main')",
    ],
  },
  {
    name: "0051_ai_check_revisions.sql",
    statements: [
      "ALTER TABLE ai_channels ADD COLUMN check_revision TEXT NOT NULL DEFAULT ''",
      "UPDATE ai_channels SET check_revision=revision",
      "ALTER TABLE ai_models ADD COLUMN check_revision TEXT NOT NULL DEFAULT ''",
      "UPDATE ai_models SET check_revision=revision",
    ],
  },
  {
    name: "0052_notification_routing.sql",
    statements: [
      "ALTER TABLE ai_channels ADD COLUMN notification_channel_ids TEXT NOT NULL DEFAULT '[]'",
      "ALTER TABLE ai_models DROP COLUMN notification_channel_ids",
    ],
  },
  {
    name: "0053_subscriptions.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS subscriptions (\n  id TEXT PRIMARY KEY,\n  json TEXT NOT NULL,\n  revision TEXT NOT NULL,\n  sync_revision TEXT NOT NULL,\n  enabled INTEGER NOT NULL DEFAULT 1,\n  next_due BIGINT NOT NULL DEFAULT 0,\n  lease_token TEXT,\n  lease_until BIGINT NOT NULL DEFAULT 0\n)",
      "CREATE INDEX IF NOT EXISTS subscriptions_due ON subscriptions(enabled,next_due)",
      "CREATE TABLE IF NOT EXISTS subscription_items (\n  id TEXT PRIMARY KEY,\n  subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,\n  source_id TEXT NOT NULL,\n  json TEXT NOT NULL,\n  revision TEXT NOT NULL,\n  selected INTEGER NOT NULL DEFAULT 0,\n  is_public INTEGER NOT NULL DEFAULT 0,\n  UNIQUE(subscription_id,source_id)\n)",
      "CREATE INDEX IF NOT EXISTS subscription_items_public ON subscription_items(is_public,subscription_id)",
      "CREATE TABLE IF NOT EXISTS subscription_documents (\n  kind TEXT NOT NULL,\n  id TEXT NOT NULL,\n  subscription_id TEXT,\n  json TEXT NOT NULL,\n  expires_at BIGINT NOT NULL DEFAULT 0,\n  PRIMARY KEY(kind,id)\n)",
      "CREATE INDEX IF NOT EXISTS subscription_documents_expiry ON subscription_documents(expires_at)",
      "CREATE INDEX IF NOT EXISTS subscription_documents_owner ON subscription_documents(subscription_id,kind)",
      "ALTER TABLE ai_channels ADD COLUMN notification_enabled INTEGER NOT NULL DEFAULT 1",
      "ALTER TABLE notifications ADD COLUMN event_kinds TEXT NOT NULL DEFAULT '[\"monitor_state\",\"ai_state\",\"agent_resource\"]'",
      "ALTER TABLE notifications ADD COLUMN source_types TEXT NOT NULL DEFAULT '[\"local\"]'",
      "ALTER TABLE notifications ADD COLUMN ai_channel_ids TEXT NOT NULL DEFAULT '[]'",
      "ALTER TABLE notifications ADD COLUMN subscription_ids TEXT NOT NULL DEFAULT '[]'",
    ],
  },
  {
    name: "0054_agent_hardware.sql",
    statements: [
      "ALTER TABLE machine_live ADD COLUMN gpus_json TEXT",
      "ALTER TABLE machine_live ADD COLUMN sensors_json TEXT",
    ],
  },
  {
    name: "0055_agent_containers.sql",
    statements: [
      "ALTER TABLE machine_live ADD COLUMN containers_json TEXT",
    ],
  },
  {
    name: "0056_monitor_consensus.sql",
    statements: [
      "CREATE TABLE agent_probe_jobs_consensus (\n  run_id TEXT PRIMARY KEY,\n  monitor_id TEXT NOT NULL,\n  agent_id TEXT NOT NULL,\n  target TEXT NOT NULL,\n  probe_type TEXT NOT NULL CHECK (probe_type IN ('http', 'tcp', 'udp', 'icmp')),\n  method TEXT NOT NULL,\n  options_json TEXT NOT NULL,\n  expected_status TEXT NOT NULL,\n  keyword TEXT,\n  timeout_ms INTEGER NOT NULL,\n  interval_sec INTEGER NOT NULL,\n  scheduled_at INTEGER NOT NULL,\n  source_version TEXT NOT NULL,\n  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'completed', 'expired')),\n  lease_token TEXT,\n  lease_until INTEGER,\n  attempts INTEGER NOT NULL DEFAULT 0,\n  observed_at INTEGER,\n  status INTEGER,\n  status_code INTEGER,\n  latency_ms REAL,\n  message TEXT,\n  completed_at INTEGER,\n  consumed_at INTEGER, check_ssl INTEGER NOT NULL DEFAULT 0, check_domain INTEGER NOT NULL DEFAULT 0, check_dns INTEGER NOT NULL DEFAULT 0, warn_days INTEGER NOT NULL DEFAULT 14, requested_addons_json TEXT NOT NULL DEFAULT '{}', addons_json TEXT,\n  UNIQUE (monitor_id, agent_id, scheduled_at)\n)",
      "INSERT INTO agent_probe_jobs_consensus (run_id,monitor_id,agent_id,target,probe_type,method,options_json,expected_status,keyword,timeout_ms,interval_sec,scheduled_at,source_version,state,lease_token,lease_until,attempts,observed_at,status,status_code,latency_ms,message,completed_at,consumed_at,check_ssl,check_domain,check_dns,warn_days,requested_addons_json,addons_json) SELECT run_id,monitor_id,agent_id,target,probe_type,method,options_json,expected_status,keyword,timeout_ms,interval_sec,scheduled_at,source_version,state,lease_token,lease_until,attempts,observed_at,status,status_code,latency_ms,message,completed_at,consumed_at,check_ssl,check_domain,check_dns,warn_days,requested_addons_json,addons_json FROM agent_probe_jobs",
      "DROP TABLE agent_probe_jobs",
      "ALTER TABLE agent_probe_jobs_consensus RENAME TO agent_probe_jobs",
      "CREATE INDEX idx_agent_probe_jobs_poll\n  ON agent_probe_jobs(agent_id, state, scheduled_at)",
      "CREATE INDEX idx_agent_probe_jobs_latest\n  ON agent_probe_jobs(monitor_id, state, completed_at DESC)",
      "CREATE TABLE IF NOT EXISTS monitor_probe_samples (\n  monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,\n  node_id TEXT NOT NULL,\n  scheduled_at BIGINT NOT NULL,\n  source_version TEXT NOT NULL,\n  observed_at BIGINT NOT NULL,\n  status INTEGER NOT NULL CHECK (status IN (0,1,2)),\n  latency_ms DOUBLE PRECISION NOT NULL,\n  PRIMARY KEY (monitor_id,node_id,scheduled_at)\n)",
      "CREATE INDEX IF NOT EXISTS idx_monitor_probe_samples_time ON monitor_probe_samples(observed_at)",
    ],
  },
  {
    name: "0057_ai_checks.sql",
    statements: [
      "ALTER TABLE ai_models ADD COLUMN input_price_per_million REAL CHECK (input_price_per_million BETWEEN 0 AND 1000000)",
      "ALTER TABLE ai_models ADD COLUMN output_price_per_million REAL CHECK (output_price_per_million BETWEEN 0 AND 1000000)",
    ],
  },
  {
    name: "0058_http_chain.sql",
    statements: [
      "CREATE TABLE saved_chain_agent_uptime AS SELECT * FROM agent_uptime_daily",
      "CREATE TABLE saved_chain_probe_samples AS SELECT * FROM monitor_probe_samples",
      "DROP TABLE agent_uptime_daily",
      "DROP TABLE monitor_probe_samples",
      "CREATE TABLE monitors_http_chain (\n  id TEXT PRIMARY KEY,\n  num_id INTEGER,\n  name TEXT NOT NULL,\n  type TEXT NOT NULL CHECK (type IN ('http','http_chain','tcp','udp','icmp','push','agent')),\n  target TEXT NOT NULL,\n  method TEXT NOT NULL DEFAULT 'GET',\n  expected_status TEXT NOT NULL DEFAULT '200-299',\n  keyword TEXT,\n  interval_sec INTEGER NOT NULL DEFAULT 60,\n  timeout_ms INTEGER NOT NULL DEFAULT 10000,\n  warn_days INTEGER NOT NULL DEFAULT 14,\n  check_ssl INTEGER NOT NULL DEFAULT 0,\n  check_domain INTEGER NOT NULL DEFAULT 0,\n  check_dns INTEGER NOT NULL DEFAULT 0,\n  options_json TEXT NOT NULL DEFAULT '{}',\n  push_token TEXT,\n  group_id TEXT,\n  active INTEGER NOT NULL DEFAULT 1,\n  created_at INTEGER NOT NULL,\n  updated_at INTEGER NOT NULL,\n  agent_id TEXT REFERENCES agents(id) ON DELETE RESTRICT,\n  is_public INTEGER NOT NULL DEFAULT 1 CHECK (is_public IN (0,1))\n)",
      "INSERT INTO monitors_http_chain (id,num_id,name,type,target,method,expected_status,keyword,interval_sec,timeout_ms,warn_days,check_ssl,check_domain,check_dns,options_json,push_token,group_id,active,created_at,updated_at,agent_id,is_public)\nSELECT id,num_id,name,type,target,method,expected_status,keyword,interval_sec,timeout_ms,warn_days,check_ssl,check_domain,check_dns,options_json,push_token,group_id,active,created_at,updated_at,agent_id,is_public FROM monitors",
      "DROP TABLE monitors",
      "ALTER TABLE monitors_http_chain RENAME TO monitors",
      "CREATE UNIQUE INDEX idx_monitors_num_id ON monitors(num_id)",
      "CREATE INDEX idx_monitors_push_token ON monitors(push_token)",
      "CREATE UNIQUE INDEX idx_monitors_push_token_unique ON monitors(push_token) WHERE push_token IS NOT NULL",
      "CREATE INDEX idx_monitors_agent_id ON monitors(agent_id)",
      "CREATE INDEX idx_monitors_public_active ON monitors(is_public,active)",
      "CREATE TABLE agent_uptime_daily (\n  monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,\n  day TEXT NOT NULL,\n  total INTEGER NOT NULL,\n  up INTEGER NOT NULL,\n  warn INTEGER NOT NULL,\n  last_minute_ts INTEGER NOT NULL,\n  PRIMARY KEY (monitor_id,day)\n) WITHOUT ROWID",
      "INSERT INTO agent_uptime_daily SELECT * FROM saved_chain_agent_uptime",
      "DROP TABLE saved_chain_agent_uptime",
      "CREATE TABLE monitor_probe_samples (\n  monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,\n  node_id TEXT NOT NULL,\n  scheduled_at BIGINT NOT NULL,\n  source_version TEXT NOT NULL,\n  observed_at BIGINT NOT NULL,\n  status INTEGER NOT NULL CHECK (status IN (0,1,2)),\n  latency_ms DOUBLE PRECISION NOT NULL,\n  PRIMARY KEY (monitor_id,node_id,scheduled_at)\n)",
      "INSERT INTO monitor_probe_samples SELECT * FROM saved_chain_probe_samples",
      "DROP TABLE saved_chain_probe_samples",
      "CREATE INDEX idx_monitor_probe_samples_time ON monitor_probe_samples(observed_at)",
    ],
  },
  {
    name: "0059_status_operations.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS incidents (\n  id TEXT PRIMARY KEY,\n  title TEXT NOT NULL,\n  status TEXT NOT NULL CHECK(status IN ('investigating','identified','monitoring','resolved')),\n  impact TEXT NOT NULL CHECK(impact IN ('none','minor','major','critical')),\n  is_public INTEGER NOT NULL DEFAULT 0 CHECK(is_public IN (0,1)),\n  monitor_ids TEXT NOT NULL DEFAULT '[]',\n  created_at BIGINT NOT NULL,\n  updated_at BIGINT NOT NULL,\n  resolved_at BIGINT\n)",
      "CREATE INDEX IF NOT EXISTS idx_incidents_public_updated ON incidents(is_public,updated_at DESC,id)",
      "CREATE TABLE IF NOT EXISTS incident_updates (\n  id TEXT PRIMARY KEY,\n  incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,\n  status TEXT NOT NULL CHECK(status IN ('investigating','identified','monitoring','resolved')),\n  message TEXT NOT NULL,\n  created_at BIGINT NOT NULL\n)",
      "CREATE INDEX IF NOT EXISTS idx_incident_updates_timeline ON incident_updates(incident_id,created_at,id)",
    ],
  },
  {
    name: "0060_middleware.sql",
    statements: [
      "CREATE TABLE saved_middleware_agent_uptime AS SELECT * FROM agent_uptime_daily",
      "CREATE TABLE saved_middleware_probe_samples AS SELECT * FROM monitor_probe_samples",
      "DROP TABLE agent_uptime_daily",
      "DROP TABLE monitor_probe_samples",
      "CREATE TABLE monitors_middleware (\n  id TEXT PRIMARY KEY,\n  num_id INTEGER,\n  name TEXT NOT NULL,\n  type TEXT NOT NULL CHECK (type IN ('http','http_chain','tcp','udp','icmp','push','agent','dns','tls','websocket','redis','postgres','mysql','grpc','smtp','imap','mqtt')),\n  target TEXT NOT NULL,\n  method TEXT NOT NULL DEFAULT 'GET',\n  expected_status TEXT NOT NULL DEFAULT '200-299',\n  keyword TEXT,\n  interval_sec INTEGER NOT NULL DEFAULT 60,\n  timeout_ms INTEGER NOT NULL DEFAULT 10000,\n  warn_days INTEGER NOT NULL DEFAULT 14,\n  check_ssl INTEGER NOT NULL DEFAULT 0,\n  check_domain INTEGER NOT NULL DEFAULT 0,\n  check_dns INTEGER NOT NULL DEFAULT 0,\n  options_json TEXT NOT NULL DEFAULT '{}',\n  push_token TEXT,\n  group_id TEXT,\n  active INTEGER NOT NULL DEFAULT 1,\n  created_at INTEGER NOT NULL,\n  updated_at INTEGER NOT NULL,\n  agent_id TEXT REFERENCES agents(id) ON DELETE RESTRICT,\n  is_public INTEGER NOT NULL DEFAULT 1 CHECK (is_public IN (0,1))\n)",
      "INSERT INTO monitors_middleware (id,num_id,name,type,target,method,expected_status,keyword,interval_sec,timeout_ms,warn_days,check_ssl,check_domain,check_dns,options_json,push_token,group_id,active,created_at,updated_at,agent_id,is_public)\nSELECT id,num_id,name,type,target,method,expected_status,keyword,interval_sec,timeout_ms,warn_days,check_ssl,check_domain,check_dns,options_json,push_token,group_id,active,created_at,updated_at,agent_id,is_public FROM monitors",
      "DROP TABLE monitors",
      "ALTER TABLE monitors_middleware RENAME TO monitors",
      "CREATE UNIQUE INDEX idx_monitors_num_id ON monitors(num_id)",
      "CREATE INDEX idx_monitors_push_token ON monitors(push_token)",
      "CREATE UNIQUE INDEX idx_monitors_push_token_unique ON monitors(push_token) WHERE push_token IS NOT NULL",
      "CREATE INDEX idx_monitors_agent_id ON monitors(agent_id)",
      "CREATE INDEX idx_monitors_public_active ON monitors(is_public,active)",
      "CREATE TABLE agent_uptime_daily (\n  monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,\n  day TEXT NOT NULL,\n  total INTEGER NOT NULL,\n  up INTEGER NOT NULL,\n  warn INTEGER NOT NULL,\n  last_minute_ts INTEGER NOT NULL,\n  PRIMARY KEY (monitor_id,day)\n) WITHOUT ROWID",
      "INSERT INTO agent_uptime_daily SELECT * FROM saved_middleware_agent_uptime",
      "DROP TABLE saved_middleware_agent_uptime",
      "CREATE TABLE monitor_probe_samples (\n  monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,\n  node_id TEXT NOT NULL,\n  scheduled_at BIGINT NOT NULL,\n  source_version TEXT NOT NULL,\n  observed_at BIGINT NOT NULL,\n  status INTEGER NOT NULL CHECK (status IN (0,1,2)),\n  latency_ms DOUBLE PRECISION NOT NULL,\n  PRIMARY KEY (monitor_id,node_id,scheduled_at)\n)",
      "INSERT INTO monitor_probe_samples SELECT * FROM saved_middleware_probe_samples",
      "DROP TABLE saved_middleware_probe_samples",
      "CREATE INDEX idx_monitor_probe_samples_time ON monitor_probe_samples(observed_at)",
    ],
  },
  {
    name: "0061_host_monitor.sql",
    statements: [
      "ALTER TABLE agents ADD COLUMN has_ipv4 INTEGER NOT NULL DEFAULT 0 CHECK (has_ipv4 IN (0,1))",
      "ALTER TABLE agents ADD COLUMN has_ipv6 INTEGER NOT NULL DEFAULT 0 CHECK (has_ipv6 IN (0,1))",
      "ALTER TABLE agents ADD COLUMN billing_amount DOUBLE PRECISION CHECK (billing_amount >= 0)",
      "ALTER TABLE agents ADD COLUMN billing_currency TEXT DEFAULT 'USD'",
      "ALTER TABLE agents ADD COLUMN billing_cycle TEXT CHECK (billing_cycle IN ('monthly','quarterly','semiannual','annual','biennial','triennial','one_time','free'))",
      "ALTER TABLE agents ADD COLUMN billing_expires_at TEXT",
      "ALTER TABLE agents ADD COLUMN billing_auto_renew INTEGER NOT NULL DEFAULT 0 CHECK (billing_auto_renew IN (0,1))",
      "ALTER TABLE agents ADD COLUMN billing_alert_days INTEGER CHECK (billing_alert_days BETWEEN 0 AND 365)",
      "ALTER TABLE agents ADD COLUMN billing_public INTEGER NOT NULL DEFAULT 0 CHECK (billing_public IN (0,1))",
      "ALTER TABLE agents ADD COLUMN traffic_quota_bytes BIGINT CHECK (traffic_quota_bytes BETWEEN 0 AND 9007199254740991)",
      "ALTER TABLE agents ADD COLUMN traffic_quota_mode TEXT NOT NULL DEFAULT 'both' CHECK (traffic_quota_mode IN ('both','tx','rx'))",
      "ALTER TABLE agents ADD COLUMN traffic_reset_day INTEGER NOT NULL DEFAULT 1 CHECK (traffic_reset_day BETWEEN 1 AND 28)",
      "ALTER TABLE agents ADD COLUMN traffic_alert_percent DOUBLE PRECISION CHECK (traffic_alert_percent BETWEEN 1 AND 100)",
      "CREATE TABLE IF NOT EXISTS agent_traffic_state (\n  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,\n  cycle_start BIGINT NOT NULL, cycle_end BIGINT NOT NULL, reset_day INTEGER NOT NULL,\n  last_observed_at BIGINT NOT NULL, last_tx DOUBLE PRECISION NOT NULL, last_rx DOUBLE PRECISION NOT NULL,\n  tx_bytes DOUBLE PRECISION NOT NULL DEFAULT 0, rx_bytes DOUBLE PRECISION NOT NULL DEFAULT 0\n)",
      "CREATE TABLE IF NOT EXISTS agent_host_alerts (\n  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,\n  event_key TEXT NOT NULL, created_at BIGINT NOT NULL,\n  PRIMARY KEY (agent_id,event_key)\n)",
      "CREATE TABLE IF NOT EXISTS agent_latency_targets (\n  id TEXT PRIMARY KEY, name TEXT NOT NULL,\n  protocol TEXT NOT NULL CHECK (protocol IN ('tcp','icmp')),\n  host TEXT NOT NULL, port INTEGER,\n  interval_seconds INTEGER NOT NULL DEFAULT 60 CHECK (interval_seconds BETWEEN 15 AND 3600),\n  timeout_ms INTEGER NOT NULL DEFAULT 3000 CHECK (timeout_ms BETWEEN 500 AND 15000),\n  agent_ids TEXT NOT NULL DEFAULT '[]',\n  is_public INTEGER NOT NULL DEFAULT 1 CHECK (is_public IN (0,1)),\n  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),\n  sort_order INTEGER NOT NULL DEFAULT 0,\n  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,\n  CHECK ((protocol='tcp' AND port BETWEEN 1 AND 65535 AND port IS NOT NULL) OR (protocol='icmp' AND port IS NULL))\n)",
      "CREATE TABLE IF NOT EXISTS agent_latency_samples (\n  id TEXT PRIMARY KEY,\n  target_id TEXT NOT NULL REFERENCES agent_latency_targets(id) ON DELETE CASCADE,\n  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,\n  latency_ms DOUBLE PRECISION,\n  success INTEGER NOT NULL CHECK (success IN (0,1)),\n  error TEXT, checked_at TEXT NOT NULL\n)",
      "CREATE INDEX IF NOT EXISTS idx_agent_latency_samples_series ON agent_latency_samples(agent_id,target_id,checked_at)",
      "CREATE INDEX IF NOT EXISTS idx_agent_latency_samples_retention ON agent_latency_samples(checked_at)",
      "ALTER TABLE agent_probe_jobs ADD COLUMN latency_target_id TEXT REFERENCES agent_latency_targets(id) ON DELETE CASCADE",
      "CREATE INDEX IF NOT EXISTS idx_agent_probe_jobs_latency ON agent_probe_jobs(latency_target_id,agent_id,scheduled_at)",
      "UPDATE agents SET has_ipv4=CASE WHEN EXISTS (SELECT 1 FROM machine_live m WHERE m.agent_id=agents.id AND m.public_ip LIKE '%.%') THEN 1 ELSE 0 END, has_ipv6=CASE WHEN EXISTS (SELECT 1 FROM machine_live m WHERE m.agent_id=agents.id AND (m.public_ipv6 LIKE '%:%' OR m.public_ip LIKE '%:%')) THEN 1 ELSE 0 END",
    ],
  },
  {
    name: "0062_agent_probe_capabilities.sql",
    statements: [
      "CREATE TABLE agent_probe_jobs_capabilities (\n  run_id TEXT PRIMARY KEY,\n  monitor_id TEXT NOT NULL,\n  agent_id TEXT NOT NULL,\n  target TEXT NOT NULL,\n  probe_type TEXT NOT NULL CHECK (probe_type IN ('http','tcp','udp','icmp','dns','tls','websocket','http_chain','redis','postgres','mysql','grpc','smtp','imap','mqtt')),\n  method TEXT NOT NULL,\n  options_json TEXT NOT NULL,\n  expected_status TEXT NOT NULL,\n  keyword TEXT,\n  timeout_ms INTEGER NOT NULL,\n  interval_sec INTEGER NOT NULL,\n  scheduled_at INTEGER NOT NULL,\n  source_version TEXT NOT NULL,\n  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'completed', 'expired')),\n  lease_token TEXT,\n  lease_until INTEGER,\n  attempts INTEGER NOT NULL DEFAULT 0,\n  observed_at INTEGER,\n  status INTEGER,\n  status_code INTEGER,\n  latency_ms REAL,\n  message TEXT,\n  completed_at INTEGER,\n  consumed_at INTEGER, check_ssl INTEGER NOT NULL DEFAULT 0, check_domain INTEGER NOT NULL DEFAULT 0, check_dns INTEGER NOT NULL DEFAULT 0, warn_days INTEGER NOT NULL DEFAULT 14, requested_addons_json TEXT NOT NULL DEFAULT '{}', addons_json TEXT,\n  latency_target_id TEXT REFERENCES agent_latency_targets(id) ON DELETE CASCADE,\n  UNIQUE (monitor_id, agent_id, scheduled_at)\n)",
      "INSERT INTO agent_probe_jobs_capabilities (run_id,monitor_id,agent_id,target,probe_type,method,options_json,expected_status,keyword,timeout_ms,interval_sec,scheduled_at,source_version,state,lease_token,lease_until,attempts,observed_at,status,status_code,latency_ms,message,completed_at,consumed_at,check_ssl,check_domain,check_dns,warn_days,requested_addons_json,addons_json,latency_target_id) SELECT run_id,monitor_id,agent_id,target,probe_type,method,options_json,expected_status,keyword,timeout_ms,interval_sec,scheduled_at,source_version,state,lease_token,lease_until,attempts,observed_at,status,status_code,latency_ms,message,completed_at,consumed_at,check_ssl,check_domain,check_dns,warn_days,requested_addons_json,addons_json,latency_target_id FROM agent_probe_jobs",
      "DROP TABLE agent_probe_jobs",
      "ALTER TABLE agent_probe_jobs_capabilities RENAME TO agent_probe_jobs",
      "CREATE INDEX idx_agent_probe_jobs_poll\n  ON agent_probe_jobs(agent_id, state, scheduled_at)",
      "CREATE INDEX idx_agent_probe_jobs_latest\n  ON agent_probe_jobs(monitor_id, state, completed_at DESC)",
      "CREATE INDEX idx_agent_probe_jobs_latency ON agent_probe_jobs(latency_target_id,agent_id,scheduled_at)",
    ],
  },
  {
    name: "0063_runtime_settings.sql",
    statements: [
      "CREATE TABLE runtime_settings (\n  id TEXT PRIMARY KEY CHECK (id='main'),\n  json TEXT NOT NULL,\n  revision TEXT NOT NULL\n)",
      "INSERT INTO runtime_settings(id,json,revision) VALUES('main','{}','initial')",
    ],
  },
  {
    name: "0064_agent_summary_samples.sql",
    statements: [
      "ALTER TABLE machine_history ADD COLUMN cpu_samples REAL",
      "ALTER TABLE machine_history ADD COLUMN mem_samples REAL",
    ],
  },
  {
    name: "0065_d1_read_indexes.sql",
    statements: [
      "CREATE INDEX IF NOT EXISTS idx_agent_probe_jobs_active ON agent_probe_jobs(agent_id, scheduled_at) WHERE state IN ('pending', 'leased')",
      "CREATE INDEX IF NOT EXISTS idx_agent_probe_jobs_observed ON agent_probe_jobs(monitor_id, agent_id, state, observed_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_agent_commands_active ON agent_commands(agent_id, queued_at) WHERE state IN ('pending', 'leased')",
      "CREATE INDEX IF NOT EXISTS idx_agent_host_alerts_created ON agent_host_alerts(created_at)",
      "CREATE INDEX IF NOT EXISTS idx_machine_history_bucket ON machine_history(bucket_ts)",
      "CREATE INDEX IF NOT EXISTS idx_agent_probe_jobs_expired ON agent_probe_jobs(scheduled_at) WHERE state='expired'",
      "CREATE INDEX IF NOT EXISTS idx_agent_probe_jobs_deadline ON agent_probe_jobs((scheduled_at + interval_sec)) WHERE state IN ('pending', 'leased')",
      "CREATE INDEX IF NOT EXISTS idx_agent_probe_jobs_completed ON agent_probe_jobs(completed_at) WHERE state='completed'",
      "DROP INDEX IF EXISTS idx_agent_latency_samples_series",
      "CREATE INDEX idx_agent_latency_samples_series ON agent_latency_samples(agent_id, target_id, checked_at, id)",
    ],
  },
  {
    name: "0066_d1_write_read_optimization.sql",
    statements: [
      "CREATE INDEX IF NOT EXISTS idx_monitors_active_created ON monitors(active, created_at)",
      "CREATE INDEX IF NOT EXISTS idx_agents_active ON agents(active)",
      "CREATE INDEX IF NOT EXISTS idx_agent_commands_terminal ON agent_commands(queued_at) WHERE state IN ('completed', 'expired')",
      "DROP INDEX IF EXISTS idx_agent_probe_jobs_latest",
    ],
  },
  {
    name: "0067_two_factor_auth.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS user_totp (\n  user_id             TEXT    PRIMARY KEY,\n  enabled             INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),\n  secret_ciphertext   TEXT    NOT NULL,\n  recovery_codes_json TEXT    NOT NULL DEFAULT '[]',\n  last_used_step      INTEGER NOT NULL DEFAULT -1,\n  enabled_at          INTEGER,\n  created_at          INTEGER NOT NULL,\n  updated_at          INTEGER NOT NULL\n) WITHOUT ROWID",
      "CREATE TABLE IF NOT EXISTS auth_two_factor_challenges (\n  token_hash TEXT    PRIMARY KEY,\n  user_id    TEXT    NOT NULL,\n  created_at INTEGER NOT NULL,\n  expires_at INTEGER NOT NULL,\n  attempts   INTEGER NOT NULL DEFAULT 0\n) WITHOUT ROWID",
      "CREATE INDEX IF NOT EXISTS idx_auth_2fa_challenges_user ON auth_two_factor_challenges(user_id)",
      "CREATE INDEX IF NOT EXISTS idx_auth_2fa_challenges_expires ON auth_two_factor_challenges(expires_at)",
    ],
  },
  {
    name: "0068_d1_probe_query_and_index_opt.sql",
    statements: [
      "CREATE INDEX IF NOT EXISTS idx_monitor_probe_samples_monitor_sched\n  ON monitor_probe_samples(monitor_id, scheduled_at)",
      "DROP INDEX IF EXISTS idx_agent_probe_jobs_poll",
      "DROP INDEX IF EXISTS idx_agent_probe_jobs_observed",
      "CREATE INDEX idx_agent_probe_jobs_observed\n  ON agent_probe_jobs(monitor_id, agent_id, observed_at DESC)\n  WHERE state = 'completed'",
    ],
  },
  {
    name: "0069_d1_write_amplification_opt.sql",
    statements: [
      "DROP INDEX IF EXISTS idx_agent_latency_samples_retention",
      "DROP INDEX IF EXISTS idx_monitor_probe_samples_time",
      "DROP INDEX IF EXISTS idx_agent_probe_jobs_deadline",
      "CREATE TABLE machine_history_5m (\n  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,\n  bucket_ts INTEGER NOT NULL,\n  cpu_avg REAL, cpu_max REAL, mem_pct_avg REAL, mem_pct_max REAL,\n  load_1_avg REAL, load_5_avg REAL,\n  sample_count INTEGER, duration_sec INTEGER, quality TEXT,\n  net_up_bytes INTEGER, net_down_bytes INTEGER, network_duration_sec INTEGER,\n  cpu_samples REAL, mem_samples REAL,\n  minute_mask INTEGER NOT NULL DEFAULT 0,\n  load_1_samples REAL NOT NULL DEFAULT 0, load_5_samples REAL NOT NULL DEFAULT 0,\n  PRIMARY KEY (agent_id,bucket_ts)\n) WITHOUT ROWID",
      "INSERT INTO machine_history_5m (agent_id,bucket_ts,cpu_avg,cpu_max,mem_pct_avg,mem_pct_max,load_1_avg,load_5_avg,sample_count,duration_sec,quality,net_up_bytes,net_down_bytes,network_duration_sec,cpu_samples,mem_samples,minute_mask,load_1_samples,load_5_samples)\nSELECT agent_id,(bucket_ts / 300) * 300,\n  SUM(CASE WHEN cpu_avg IS NOT NULL THEN cpu_avg * COALESCE(NULLIF(cpu_samples, 0), NULLIF(sample_count, 0), 1) ELSE 0 END) / NULLIF(SUM(CASE WHEN cpu_avg IS NOT NULL THEN COALESCE(NULLIF(cpu_samples, 0), NULLIF(sample_count, 0), 1) ELSE 0 END), 0),MAX(cpu_max),\n  SUM(CASE WHEN mem_pct_avg IS NOT NULL THEN mem_pct_avg * COALESCE(NULLIF(mem_samples, 0), NULLIF(sample_count, 0), 1) ELSE 0 END) / NULLIF(SUM(CASE WHEN mem_pct_avg IS NOT NULL THEN COALESCE(NULLIF(mem_samples, 0), NULLIF(sample_count, 0), 1) ELSE 0 END), 0),MAX(mem_pct_max),\n  SUM(CASE WHEN load_1_avg IS NOT NULL THEN load_1_avg * COALESCE(NULLIF(sample_count, 0), 1) ELSE 0 END) / NULLIF(SUM(CASE WHEN load_1_avg IS NOT NULL THEN COALESCE(NULLIF(sample_count, 0), 1) ELSE 0 END), 0),\n  SUM(CASE WHEN load_5_avg IS NOT NULL THEN load_5_avg * COALESCE(NULLIF(sample_count, 0), 1) ELSE 0 END) / NULLIF(SUM(CASE WHEN load_5_avg IS NOT NULL THEN COALESCE(NULLIF(sample_count, 0), 1) ELSE 0 END), 0),\n  SUM(sample_count),SUM(duration_sec),MIN(quality),SUM(net_up_bytes),SUM(net_down_bytes),SUM(network_duration_sec),\n  SUM(CASE WHEN cpu_avg IS NOT NULL THEN COALESCE(NULLIF(cpu_samples, 0), NULLIF(sample_count, 0), 1) ELSE cpu_samples END),\n  SUM(CASE WHEN mem_pct_avg IS NOT NULL THEN COALESCE(NULLIF(mem_samples, 0), NULLIF(sample_count, 0), 1) ELSE mem_samples END),\n  SUM(1 << ((bucket_ts % 300) / 60)),\n  SUM(CASE WHEN load_1_avg IS NOT NULL THEN COALESCE(NULLIF(sample_count, 0), 1) ELSE 0 END),\n  SUM(CASE WHEN load_5_avg IS NOT NULL THEN COALESCE(NULLIF(sample_count, 0), 1) ELSE 0 END)\nFROM machine_history GROUP BY agent_id,(bucket_ts / 300) * 300",
      "DROP TABLE machine_history",
      "ALTER TABLE machine_history_5m RENAME TO machine_history",
      "CREATE INDEX IF NOT EXISTS idx_machine_history_bucket ON machine_history(bucket_ts)",
    ],
  },
  {
    name: "0070_direct_results.sql",
    statements: [
      "CREATE TABLE monitor_probe_samples_versioned (\n  monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,\n  node_id TEXT NOT NULL,\n  scheduled_at BIGINT NOT NULL,\n  source_version TEXT NOT NULL,\n  observed_at BIGINT NOT NULL,\n  status INTEGER NOT NULL CHECK (status IN (0,1,2)),\n  latency_ms DOUBLE PRECISION NOT NULL,\n  status_code INTEGER NOT NULL DEFAULT 0,\n  message TEXT NOT NULL DEFAULT '',\n  steps_json TEXT NOT NULL DEFAULT 'null',\n  days_left DOUBLE PRECISION,\n  records_json TEXT NOT NULL DEFAULT 'null',\n  addons_json TEXT NOT NULL DEFAULT '{}',\n  PRIMARY KEY (monitor_id,node_id,scheduled_at,source_version)\n)",
      "INSERT INTO monitor_probe_samples_versioned(monitor_id,node_id,scheduled_at,source_version,observed_at,status,latency_ms)\nSELECT monitor_id,node_id,scheduled_at,source_version,observed_at,status,latency_ms FROM monitor_probe_samples",
      "DROP TABLE monitor_probe_samples",
      "ALTER TABLE monitor_probe_samples_versioned RENAME TO monitor_probe_samples",
      "CREATE INDEX idx_monitor_probe_samples_monitor_sched ON monitor_probe_samples(monitor_id,scheduled_at)",
      "ALTER TABLE agent_latency_samples ADD COLUMN target_version TEXT",
      "ALTER TABLE pending_notifications ADD COLUMN lease_token TEXT",
      "ALTER TABLE machine_history ADD COLUMN analytics_mask INTEGER NOT NULL DEFAULT 0",
    ],
  },
  {
    name: "0071_qqbot_notification.sql",
    statements: [
      "CREATE TABLE notifications_new (\n  id               TEXT PRIMARY KEY,\n  name             TEXT NOT NULL,\n  type             TEXT NOT NULL CHECK (type IN (\n                     'telegram','feishu','slack','discord','webhook','apprise','serverchan','qqbot'\n                   )),\n  config_json      TEXT NOT NULL,\n  active           INTEGER NOT NULL DEFAULT 1,\n  created_at       INTEGER NOT NULL,\n  updated_at       INTEGER NOT NULL,\n  event_kinds      TEXT NOT NULL DEFAULT '[\"monitor_state\",\"ai_state\",\"agent_resource\"]',\n  source_types     TEXT NOT NULL DEFAULT '[\"local\"]',\n  ai_channel_ids   TEXT NOT NULL DEFAULT '[]',\n  subscription_ids TEXT NOT NULL DEFAULT '[]'\n)",
      "INSERT INTO notifications_new\n  (id, name, type, config_json, active, created_at, updated_at, event_kinds, source_types, ai_channel_ids, subscription_ids)\n  SELECT id, name, type, config_json, active, created_at, updated_at, event_kinds, source_types, ai_channel_ids, subscription_ids\n  FROM notifications",
      "DROP TABLE notifications",
      "ALTER TABLE notifications_new RENAME TO notifications",
    ],
  },
  {
    name: "0072_agent_sort_order_latency_expected.sql",
    statements: [
      "ALTER TABLE agents\n  ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0\n  CHECK (sort_order BETWEEN -2147483648 AND 2147483647)",
      "ALTER TABLE agent_latency_targets\n  ADD COLUMN expected_ms INTEGER\n  CHECK (expected_ms IS NULL OR (expected_ms BETWEEN 1 AND 15000 AND expected_ms <= timeout_ms))",
      "DROP INDEX IF EXISTS idx_agent_latency_samples_series",
      "CREATE INDEX idx_agent_latency_samples_series\n  ON agent_latency_samples(agent_id, target_id, checked_at, success, latency_ms, id)",
    ],
  },
  {
    name: "0073_agent_latency_series_order.sql",
    statements: [
      "DROP INDEX idx_agent_latency_samples_series",
      "CREATE INDEX idx_agent_latency_samples_series\n  ON agent_latency_samples(agent_id, target_id, checked_at, id, success, latency_ms)",
    ],
  },
  {
    name: "0074_ssh_monitors.sql",
    statements: [
      "CREATE TABLE saved_ssh_agent_uptime_daily AS SELECT * FROM agent_uptime_daily",
      "DROP TABLE agent_uptime_daily",
      "CREATE TABLE saved_ssh_monitor_probe_samples AS SELECT * FROM monitor_probe_samples",
      "DROP TABLE monitor_probe_samples",
      "CREATE TABLE monitors_ssh (\n  id TEXT PRIMARY KEY,\n  num_id INTEGER,\n  name TEXT NOT NULL,\n  type TEXT NOT NULL CHECK (type IN ('http','http_chain','tcp','ssh','rdap','udp','icmp','push','agent','dns','tls','websocket','redis','postgres','mysql','grpc','smtp','imap','mqtt','quic','ntp','stun','socks5','http_proxy','ftp','ftps','sftp','pop3','amqp','ldap','memcached','mongodb','snmp')),\n  target TEXT NOT NULL,\n  method TEXT NOT NULL DEFAULT 'GET',\n  expected_status TEXT NOT NULL DEFAULT '200-299',\n  keyword TEXT,\n  interval_sec INTEGER NOT NULL DEFAULT 60,\n  timeout_ms INTEGER NOT NULL DEFAULT 10000,\n  warn_days INTEGER NOT NULL DEFAULT 14,\n  check_ssl INTEGER NOT NULL DEFAULT 0,\n  check_domain INTEGER NOT NULL DEFAULT 0,\n  check_dns INTEGER NOT NULL DEFAULT 0,\n  options_json TEXT NOT NULL DEFAULT '{}',\n  push_token TEXT,\n  group_id TEXT,\n  active INTEGER NOT NULL DEFAULT 1,\n  created_at INTEGER NOT NULL,\n  updated_at INTEGER NOT NULL,\n  agent_id TEXT REFERENCES agents(id) ON DELETE RESTRICT,\n  is_public INTEGER NOT NULL DEFAULT 1 CHECK (is_public IN (0,1))\n)",
      "INSERT INTO monitors_ssh (id,num_id,name,type,target,method,expected_status,keyword,interval_sec,timeout_ms,warn_days,check_ssl,check_domain,check_dns,options_json,push_token,group_id,active,created_at,updated_at,agent_id,is_public)\nSELECT id,num_id,name,type,target,method,expected_status,keyword,interval_sec,timeout_ms,warn_days,check_ssl,check_domain,check_dns,options_json,push_token,group_id,active,created_at,updated_at,agent_id,is_public FROM monitors",
      "DROP TABLE monitors",
      "ALTER TABLE monitors_ssh RENAME TO monitors",
      "CREATE UNIQUE INDEX idx_monitors_num_id ON monitors(num_id)",
      "CREATE INDEX idx_monitors_push_token ON monitors(push_token)",
      "CREATE UNIQUE INDEX idx_monitors_push_token_unique ON monitors(push_token) WHERE push_token IS NOT NULL",
      "CREATE INDEX idx_monitors_agent_id ON monitors(agent_id)",
      "CREATE INDEX idx_monitors_public_active ON monitors(is_public,active)",
      "CREATE INDEX idx_monitors_active_created ON monitors(active, created_at)",
      "CREATE TABLE agent_uptime_daily (\n  monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,\n  day TEXT NOT NULL,\n  total INTEGER NOT NULL,\n  up INTEGER NOT NULL,\n  warn INTEGER NOT NULL,\n  last_minute_ts INTEGER NOT NULL,\n  PRIMARY KEY (monitor_id,day)\n) WITHOUT ROWID",
      "INSERT INTO agent_uptime_daily (monitor_id,day,total,up,warn,last_minute_ts)\nSELECT monitor_id,day,total,up,warn,last_minute_ts FROM saved_ssh_agent_uptime_daily",
      "DROP TABLE saved_ssh_agent_uptime_daily",
      "CREATE TABLE \"monitor_probe_samples\" (\n  monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,\n  node_id TEXT NOT NULL,\n  scheduled_at BIGINT NOT NULL,\n  source_version TEXT NOT NULL,\n  observed_at BIGINT NOT NULL,\n  status INTEGER NOT NULL CHECK (status IN (0,1,2)),\n  latency_ms DOUBLE PRECISION NOT NULL,\n  status_code INTEGER NOT NULL DEFAULT 0,\n  message TEXT NOT NULL DEFAULT '',\n  steps_json TEXT NOT NULL DEFAULT 'null',\n  days_left DOUBLE PRECISION,\n  records_json TEXT NOT NULL DEFAULT 'null',\n  addons_json TEXT NOT NULL DEFAULT '{}',\n  PRIMARY KEY (monitor_id,node_id,scheduled_at,source_version)\n)",
      "INSERT INTO monitor_probe_samples (monitor_id,node_id,scheduled_at,source_version,observed_at,status,latency_ms,status_code,message,steps_json,days_left,records_json,addons_json)\nSELECT monitor_id,node_id,scheduled_at,source_version,observed_at,status,latency_ms,status_code,message,steps_json,days_left,records_json,addons_json FROM saved_ssh_monitor_probe_samples",
      "DROP TABLE saved_ssh_monitor_probe_samples",
      "CREATE INDEX idx_monitor_probe_samples_monitor_sched ON monitor_probe_samples(monitor_id,scheduled_at)",
      "CREATE TABLE agent_probe_jobs_ssh (\n  run_id TEXT PRIMARY KEY,\n  monitor_id TEXT NOT NULL,\n  agent_id TEXT NOT NULL,\n  target TEXT NOT NULL,\n  probe_type TEXT NOT NULL CHECK (probe_type IN ('http','tcp','ssh','rdap','udp','icmp','dns','tls','websocket','http_chain','redis','postgres','mysql','grpc','smtp','imap','mqtt','quic','ntp','stun','socks5','http_proxy','ftp','ftps','sftp','pop3','amqp','ldap','memcached','mongodb','snmp')),\n  method TEXT NOT NULL,\n  options_json TEXT NOT NULL,\n  expected_status TEXT NOT NULL,\n  keyword TEXT,\n  timeout_ms INTEGER NOT NULL,\n  interval_sec INTEGER NOT NULL,\n  scheduled_at INTEGER NOT NULL,\n  source_version TEXT NOT NULL,\n  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'completed', 'expired')),\n  lease_token TEXT,\n  lease_until INTEGER,\n  attempts INTEGER NOT NULL DEFAULT 0,\n  observed_at INTEGER,\n  status INTEGER,\n  status_code INTEGER,\n  latency_ms REAL,\n  message TEXT,\n  completed_at INTEGER,\n  consumed_at INTEGER, check_ssl INTEGER NOT NULL DEFAULT 0, check_domain INTEGER NOT NULL DEFAULT 0, check_dns INTEGER NOT NULL DEFAULT 0, warn_days INTEGER NOT NULL DEFAULT 14, requested_addons_json TEXT NOT NULL DEFAULT '{}', addons_json TEXT,\n  latency_target_id TEXT REFERENCES agent_latency_targets(id) ON DELETE CASCADE,\n  UNIQUE (monitor_id, agent_id, scheduled_at)\n)",
      "INSERT INTO agent_probe_jobs_ssh (run_id,monitor_id,agent_id,target,probe_type,method,options_json,expected_status,keyword,timeout_ms,interval_sec,scheduled_at,source_version,state,lease_token,lease_until,attempts,observed_at,status,status_code,latency_ms,message,completed_at,consumed_at,check_ssl,check_domain,check_dns,warn_days,requested_addons_json,addons_json,latency_target_id)\nSELECT run_id,monitor_id,agent_id,target,probe_type,method,options_json,expected_status,keyword,timeout_ms,interval_sec,scheduled_at,source_version,state,lease_token,lease_until,attempts,observed_at,status,status_code,latency_ms,message,completed_at,consumed_at,check_ssl,check_domain,check_dns,warn_days,requested_addons_json,addons_json,latency_target_id FROM agent_probe_jobs",
      "DROP TABLE agent_probe_jobs",
      "ALTER TABLE agent_probe_jobs_ssh RENAME TO agent_probe_jobs",
      "CREATE INDEX idx_agent_probe_jobs_latency ON agent_probe_jobs(latency_target_id,agent_id,scheduled_at)",
      "CREATE INDEX idx_agent_probe_jobs_active ON agent_probe_jobs(agent_id, scheduled_at) WHERE state IN ('pending', 'leased')",
      "CREATE INDEX idx_agent_probe_jobs_expired ON agent_probe_jobs(scheduled_at) WHERE state='expired'",
      "CREATE INDEX idx_agent_probe_jobs_completed ON agent_probe_jobs(completed_at) WHERE state='completed'",
      "CREATE INDEX idx_agent_probe_jobs_observed\n  ON agent_probe_jobs(monitor_id, agent_id, observed_at DESC)\n  WHERE state = 'completed'",
    ],
  },
  {
    name: "0075_agent_latency_endpoint.sql",
    statements: [
      "ALTER TABLE agent_latency_targets ADD COLUMN endpoint_epoch TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE agent_latency_samples ADD COLUMN endpoint_epoch TEXT NOT NULL DEFAULT ''",
      "CREATE INDEX idx_agent_latency_samples_endpoint\n  ON agent_latency_samples(agent_id, target_id, endpoint_epoch, checked_at, id, success, latency_ms)",
    ],
  },
  {
    name: "0076_smtp_notification.sql",
    statements: [
      "CREATE TABLE notifications_new (\n  id               TEXT PRIMARY KEY,\n  name             TEXT NOT NULL,\n  type             TEXT NOT NULL CHECK (type IN (\n                     'telegram','feishu','slack','discord','webhook','apprise','serverchan','qqbot','smtp'\n                   )),\n  config_json      TEXT NOT NULL,\n  active           INTEGER NOT NULL DEFAULT 1,\n  created_at       INTEGER NOT NULL,\n  updated_at       INTEGER NOT NULL,\n  event_kinds      TEXT NOT NULL DEFAULT '[\"monitor_state\",\"ai_state\",\"agent_resource\"]',\n  source_types     TEXT NOT NULL DEFAULT '[\"local\"]',\n  ai_channel_ids   TEXT NOT NULL DEFAULT '[]',\n  subscription_ids TEXT NOT NULL DEFAULT '[]'\n)",
      "INSERT INTO notifications_new\n  (id, name, type, config_json, active, created_at, updated_at, event_kinds, source_types, ai_channel_ids, subscription_ids)\n  SELECT id, name, type, config_json, active, created_at, updated_at, event_kinds, source_types, ai_channel_ids, subscription_ids\n  FROM notifications",
      "DROP TABLE notifications",
      "ALTER TABLE notifications_new RENAME TO notifications",
    ],
  },
  {
    name: "0077_latency_scope.sql",
    statements: [
      "ALTER TABLE agent_latency_targets ADD COLUMN group_ids TEXT NOT NULL DEFAULT '[]'",
      "ALTER TABLE agent_latency_targets ADD COLUMN excluded_agent_ids TEXT NOT NULL DEFAULT '[]'",
    ],
  },
  {
    name: "0078_admin_api_tokens.sql",
    statements: [
      "CREATE TABLE IF NOT EXISTS admin_api_tokens (\n  id TEXT PRIMARY KEY NOT NULL,\n  token_hash TEXT NOT NULL,\n  name TEXT NOT NULL,\n  scopes TEXT NOT NULL,\n  created_at INTEGER NOT NULL,\n  expires_at INTEGER NOT NULL,\n  last_used_at INTEGER\n)",
    ],
  },
];
