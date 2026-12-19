-- Widen the notification provider CHECK constraint to include QQ Official Bot (`qqbot`).
-- 扩展通知渠道类型约束以支持 QQ 官方机器人（`qqbot`）。
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check CHECK (type IN (
  'telegram','feishu','slack','discord','webhook','apprise','serverchan','qqbot'
));
