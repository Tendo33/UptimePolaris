-- Allow SMTP channels. / 支持 SMTP 通知。
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check CHECK (type IN (
  'telegram','feishu','slack','discord','webhook','apprise','serverchan','qqbot','smtp'
));
