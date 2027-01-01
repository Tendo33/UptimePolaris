# 通知指南

[English](#english)

监控状态变化、Agent 资源阈值规则和外部订阅异常会触发通知。建议先确认监控已有正常上报，再配置通知渠道并发送测试消息验证。

## 配置渠道

在 `/admin` 的通知管理中新增渠道，填写名称、类型、凭据、消息语言与分组范围，保存后发送“测试”确认收件，再启用渠道。

| 类型 | 必填配置 | 说明 |
| --- | --- | --- |
| Telegram | `bot_token`、`chat_id` | Bot 须具备向目标会话发消息权限 |
| 飞书 | `webhook_url` | 机器人 HTTPS Webhook |
| Slack | `webhook_url` | Incoming Webhook URL（非频道名） |
| Discord | `webhook_url` | 频道 HTTPS Webhook |
| Webhook | `url` | 发送 JSON；可选 `secret` 发送 `Authorization: Bearer <secret>` |
| Apprise | `url`，加 `key` 或 `urls` | `url` 为 Apprise 服务地址；有状态填 `key`，无状态填目标列表 `urls` |
| SMTP | `host`、`username`、`password`、`from`、`to` | 可选 `port`（默认 465）及 `encryption`（默认 `auto`）。支持 PLAIN 和 LOGIN。可选 `cc` 和 `subject`。 |
| Server酱 | `sendkey` | 格式为 `sctp<数字>t<令牌>` |

SMTP 主机只填域名。收件人和抄送使用英文逗号分隔的纯邮箱地址，合计最多 20 个，地址彼此可见。主题可用 `[Ops] {{title}}` 插入本地化标题。加密方式默认自动（465、2465 使用隐式 TLS，其他端口强制 STARTTLS），也可手动选择 TLS 或 STARTTLS。仅在加密连接上认证，不支持明文。请使用专用应用密码。密码使用 AES-256-GCM 加密保存，接口不返回密码或密文。编辑时留空会保留密码，更改主机、端口、加密方式或用户名时须重新输入。测试成功表示服务器已接收，请另行确认收件。

在管理界面选择 SMTP，填写主机、用户名、密码、发件人和收件人，保存后发送测试通知。无需单独设置 SMTP 密钥。Worker 使用现有的 `ADMIN_TOKEN` 派生专用密钥；Go 使用现有凭据密钥，SQLite 默认首次使用时自动生成，PostgreSQL 需配置共享的 `POLARIS_AI_KEY_FILE`。未配置共享密钥不会阻止 Go 启动，也不影响其他通知渠道。此时无法保存 SMTP 配置或发送邮件。请妥善备份原有密钥，更换后需重新输入密码。

可选环境变量 `SMTP_ALLOWED_HOSTS` 可限制允许访问的主机，多个完整主机名用英文逗号分隔，不支持通配符。留空时仅允许 465、587、2465、2525、2587。其他端口（1–65535，25 除外）需要明确列出主机和端口，如 `smtp.example.org:1465`。Go 拒绝包含非公网地址的 DNS 结果；Worker 遵循 Cloudflare TCP 套接字的目标地址限制。

HTTP 投递目标必须为合法 HTTPS URL；勿把渠道凭据写进公开监控名或维护文案。

## 出站代理（Go）

[配置出站代理](configuration.md#go-出站代理)后，每个渠道可以跟随全局设置、指定代理或直连。先保存渠道，再点「测试」。测试、正式投递和重试都使用该渠道的设置，与监控项选择的代理无关。SMTP 仍会检查允许的地址及端口，并验证邮件服务器的 TLS 证书。

## 消息语言

每个渠道单独保存消息语言（新建默认当前界面语言，后续切换后台语言不影响已保存渠道），支持 `en-US`、`zh-CN`、`zh-TW`、`zh-HK`、`ja-JP`、`ko-KR`、`fr-FR`、`pt-BR`、`ru-RU`。

标题、状态与字段标签按所选语言生成；监控名与原始错误详情保持原文（URL 中的账号凭据与查询参数会自动脱敏）。Webhook 的 `text` 字段使用所选语言，结构化字段保持固定格式。

## 分组范围与路由

监控与 AI 渠道支持三种策略：**使用全局规则**、**指定通知渠道**和**关闭通知**。

- **全局规则**：在通知管理配置允许的事件类别、来源与监控分组（默认仅收本地网站、模型与 Agent 资源事件；接收外部订阅需手动勾选来源）。AI 事件与订阅无普通分组，限定了分组的渠道不会匹配它们。
- **空分组陷阱**：渠道分组范围为**空**表示匹配全部监控（含未分组）。删除监控分组后，若某渠道关联的分组被删空，它会转为接收全部监控告警，变更分组后务必复核渠道范围。
- **指定渠道**：绕过全局分组范围，仍受监控开关、渠道启用状态和维护窗口限制。可使用后台“接收范围预览”提前核对（不会发送消息）。

## 维护静默与重试

- **单监控告警策略**：每条监控可单独覆盖连续失败报警次数（`1–10`）、连续成功恢复次数（`1–10`）、持续故障重复提醒间隔（关闭或 `1–604800` 秒）与父监控依赖。当父监控处于故障状态时，子监控告警会被自动抑制；父监控恢复后若子监控仍处于故障状态，则会补发告警。
- **维护静默**：开启手动或计划维护窗口期间自动通知暂停；窗口结束时仍异常的监控按当前状态触发，已恢复的历史事件不集中补发。Worker 另支持 `AUTOMATIC_NOTIFICATIONS_DISABLED=true` 暂停自动通知（Go 不读此变量；测试发送不受影响）。
- **重试机制**：事件按监控与渠道顺序入队投递，失败按退避策略最多重试 **8 次**或保留 **7 天**。网络重试可能产生重复消息，接收端需容忍重复。

## 常见排查

- **测试成功但故障不发**：检查渠道启用状态、分组范围、维护窗口、自动通知开关及是否满足失败确认次数/Agent 持续时间。Worker 日志中 `notify_unmatched` 表示未匹配到渠道，`notify_failed` 表示投递失败。
- **Telegram / Webhook 无响应**：核对凭据、群组权限、HTTPS 状态与提供商返回错误（HTTP 200 但业务报错仍算失败）。

## English

Notifications fire on monitor transitions, Agent resource rules, and subscription issues. Verify healthy checks first, then add a channel, send a test, and check group scope.

### Providers and setup

Add channels under `/admin` Notifications, configure language and group scope, run **Test** to verify delivery, then enable the channel.

| Provider | Required fields | Notes |
| --- | --- | --- |
| Telegram | `bot_token`, `chat_id` | Bot must have permission to post in the chat |
| Feishu | `webhook_url` | Bot HTTPS webhook |
| Slack | `webhook_url` | Incoming Webhook URL (not channel name) |
| Discord | `webhook_url` | Channel HTTPS webhook |
| Webhook | `url` | JSON POST; optional `secret` sends `Authorization: Bearer <secret>` |
| Apprise | `url` + (`key` or `urls`) | `url` is the Apprise service; use `key` (stateful) or `urls` (stateless) |
| SMTP | `host`, `username`, `password`, `from`, `to` | Optional `port` (default `465`), `encryption` (default `auto`), `cc` and `subject`. |
| ServerChan | `sendkey` | `sctp<number>t<token>` format |

For SMTP, enter a DNS hostname without a scheme or port. Use bare ASCII addresses separated by commas, with up to 20 recipients across To and Cc. Recipients see both lists. The default subject is the localized event title. A template such as `[Ops] {{title}}` adds a prefix. Enter a decimal port (1–65535 except 25). The API accepts an integer or a decimal string and stores it as a string. With `encryption: "auto"` (default), ports 465 and 2465 use implicit TLS and all others require STARTTLS. Select `tls` or `starttls` explicitly to override the port convention. A failed upgrade stops delivery before authentication. Authentication prefers PLAIN and also supports LOGIN. Use an app password if your provider requires one. Plaintext, port 25, OAuth-only providers and unauthenticated relays are unsupported.

Use a dedicated app password. Passwords are stored using AES-256-GCM. The API returns only a password presence flag for this field. Leave the password blank to retain it when editing the same host, port, encryption setting and username. Changing any of these requires a fresh password. Protect database exports and keep the key separate. On Workers the destination must accept outbound TCP connections from Cloudflare. A successful test means the SMTP server accepted the message. Check inbox delivery separately.

In the admin dashboard, select **Notifications → Add notification → SMTP**. Enter the relay hostname, username, app password, sender and recipients. Save and send a test. No SMTP-specific key is required.

Polaris derives a separate SMTP key from the existing credential source. Workers use `ADMIN_TOKEN`. Go uses the shared credential file used for AI and two-factor authentication. SQLite creates the file on first use by default. On PostgreSQL, set `POLARIS_AI_KEY_FILE` to use SMTP. An unavailable credential key prevents SMTP configuration and delivery. Go can still start and use other notification channels. Back up the credential source separately from the database. After rotating it, re-enter the SMTP passwords.

By default only 465, 587, 2465, 2525 and 2587 are available. For custom ports set `SMTP_ALLOWED_HOSTS` to a comma-separated list, e.g. `smtp.example.org,relay.example.org:1465`. A bare hostname permits the five common ports on that host. A host:port pair permits only that endpoint. Once set, the list excludes unlisted hosts. Wildcards and IP literals are unsupported. Go rejects mixed private/public DNS answers and connects to a validated address with hostname verification. Workers use Cloudflare TCP socket destination restrictions.

Maximum UTF-8 byte lengths are 256 for the username, 1024 for the password, 512 for the subject template, and 5500 for To and Cc combined.

HTTP targets require valid HTTPS URLs. Keep channel credentials out of public monitor names and maintenance text.

### Outbound proxy (Go)

After [configuring outbound proxies](configuration.md#go-outbound-proxies), choose the global setting, a named proxy or a direct connection for each channel. Save before using **Test**. Tests, deliveries and retries use the channel’s route, independent of the monitor. SMTP still checks allowed destinations and ports and verifies the mail server’s TLS certificate.

### Message language

Each channel saves its own language (`en-US`, `zh-CN`, `zh-TW`, `zh-HK`, `ja-JP`, `ko-KR`, `fr-FR`, `pt-BR`, `ru-RU`), independent of later UI locale changes. Titles, states, and labels localize; monitor names and raw redacted details stay untranslated. Webhook `text` localizes while structured keys stay fixed.

### Scope and routing

Monitors and AI channels support **Use global rules**, **Choose channels**, and **Off**:
- Global rules match event type, source (tick **external subscriptions** to receive subscription alerts), and monitor group (AI and subscription events have no group and do not match group-restricted channels).
- **Empty group list matches all monitors** (including ungrouped). Review channel scopes after deleting monitor groups so channels do not silently expand to all monitors.
- Explicit channels bypass global scope while still honoring enabled states and maintenance windows. Use recipient preview to verify matching safely.

### Maintenance and retries

- **Per-monitor alert rules**: individual monitors can override consecutive failure (`1–10`) and recovery (`1–10`) thresholds, enable ongoing outage repeat reminders (`1–604800` s), and set a parent monitor dependency to suppress downstream alerts while the parent is down (re-alerting if still down after parent recovery).
- Active maintenance suppresses automatic alerts without replaying recovered events afterward. Worker also supports `AUTOMATIC_NOTIFICATIONS_DISABLED=true` (Go ignores it; manual tests still send).
- Failed deliveries retry with backoff up to **8 attempts** or **7 days** (at-least-once delivery). Inspect `notify_unmatched` and `notify_failed` in Worker logs when troubleshooting.
