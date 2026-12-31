-- Allow SMTP channels. / 支持 SMTP 通知。
CREATE TABLE notifications_new (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  type             TEXT NOT NULL CHECK (type IN (
                     'telegram','feishu','slack','discord','webhook','apprise','serverchan','qqbot','smtp'
                   )),
  config_json      TEXT NOT NULL,
  active           INTEGER NOT NULL DEFAULT 1,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  event_kinds      TEXT NOT NULL DEFAULT '["monitor_state","ai_state","agent_resource"]',
  source_types     TEXT NOT NULL DEFAULT '["local"]',
  ai_channel_ids   TEXT NOT NULL DEFAULT '[]',
  subscription_ids TEXT NOT NULL DEFAULT '[]'
);

INSERT INTO notifications_new
  (id, name, type, config_json, active, created_at, updated_at, event_kinds, source_types, ai_channel_ids, subscription_ids)
  SELECT id, name, type, config_json, active, created_at, updated_at, event_kinds, source_types, ai_channel_ids, subscription_ids
  FROM notifications;

DROP TABLE notifications;

ALTER TABLE notifications_new RENAME TO notifications;
