# API 参考

[English](#english)

本文列出集成与自动化常用的 HTTP 接口、认证方式、核心请求字段与错误码。

## 目录

- [认证与会话](#认证与会话)
- [初始化数据库契约](#初始化数据库契约)
- [公开接口](#公开接口)
- [展示与主题](#展示与主题)
- [监控与 Push](#监控与-push)
- [AI 渠道与模型](#ai-渠道与模型)
- [Worker Queue](#worker-queue)
- [Agent 管理](#agent-管理)
- [统一分组管理](#统一分组管理)
- [外部订阅](#外部订阅)
- [通知、设置与运维](#通知设置与运维)
- [错误码说明](#错误码说明)

## 认证与会话

本文路径相对于站点入口。[子路径部署](deployment.md#子路径部署)时，在每个路径前加上挂载前缀，例如 `GET /polaris/api/overview`。

管理接口支持已登录会话 Cookie、独立 API 令牌或管理员主令牌（Worker 为 `ADMIN_TOKEN`，Go 为 `POLARIS_ADMIN_TOKEN`）。自动化脚本请使用独立令牌：

```http
Authorization: Bearer <独立 API 令牌>
Content-Type: application/json
```

Cookie 按域名隔离（跨展示域名访问 `/admin` 需分别登录）。监控 `id` 为管理用 UUID，`num_id` 为公开路径数字 ID；Push 与 Agent Token 为各对象独立凭据。

- `GET /api/auth/session`、`POST /api/auth/login`、`POST /api/auth/logout`、`POST /api/auth/setup`（不开放公开注册）。
- **外部认证**（Go 与 Worker 均支持）：`/api/auth/session` 另返回 `authentication`（`local`、`bearer`、`trusted-header`、`cloudflare-access`、`null`）和 `externalAuth`（`{ mode }` 或 `null`）；`POST /api/auth/external` 在退出后重新验证上游凭据并恢复外部登录（禁用返回 `404`，无效凭据 `401`，跨源 `403`）；外部会话改本地密码返回 `403 external_account_managed`。`/setup` 完成前外部身份一律不生效，管理路由返回 `401`。详见[外部认证](external-auth.md)。

### 脚本使用独立 API 令牌

在 **设置 → 安全 → 管理 API 令牌** 中选择「创建令牌」，填写用途和本地过期时间，按需勾选写入权限。默认只读、30 天后到期。令牌仅在创建时显示一次，请立即放入密钥管理工具。脚本直接发送上面的请求头，不调用登录接口，也不携带 Cookie。网页登录仍需已配置的双重验证。

| 权限 | 可用操作 |
| --- | --- |
| `read`（必选） | `GET /api/overview`、`GET /api/monitors`、`GET /api/admin/agents`、`GET /api/admin/agent-latency-targets`。监控和 Agent 列表仅返回基本信息和状态，不含监控目标、请求头、凭据或诊断消息。 |
| `monitors:write` | `POST /api/monitors` 创建非 Push 监控；`PUT /api/monitors/:id` 更新 `name`、`active`、`interval_sec`、`timeout_ms`、`warn_days`；`DELETE /api/monitors/:id` 删除。 |
| `agents:write` | `POST /api/admin/agents/:id/rename`、`/active`、`/probe`，`DELETE /api/admin/agents/:id`；`POST /api/admin/agent-latency-targets`、`PUT` 或 `DELETE /api/admin/agent-latency-targets/:id`。同时暂停关联监控还需 `monitors:write`。 |

例如，为现有监控改名时，只需用监控的 UUID 发送 `PUT /api/monitors/:id`，正文为 `{"name":"香港入口"}`。独立令牌不能签发其他令牌、修改系统设置或下发 Agent 命令。令牌无效、过期或已撤销返回 `401`，权限不足返回 `403 insufficient_scope`。

仅管理员会话或主令牌可使用 `/api/admin/auth/tokens`：`GET` 列出元数据，`POST` 传入 `name`（1–80 个字符）、`scopes`（如 `["read","monitors:write"]`）和 `expires_at`（未来的 Unix 秒），返回 `{item, token}`。`last_used_at` 未使用时为 `null`，使用后最多每分钟更新一次。轮换时先切换脚本并验证，再从设置中撤销旧令牌或调用 `DELETE /api/admin/auth/tokens/:id`。撤销后新请求立即失效。

## 初始化数据库契约

`needsSetup: true` 时，`GET /api/auth/session` 返回 `setupDatabase`（永不暴露连接串）；Worker 另返回 `setupRequirements`（`{ key, required, ok }`：`database`、`config`、`adminToken`、`themes`、`analytics`、`analyticsSql`）。

| `setupDatabase` 字段 | 类型 | 含义 |
| --- | --- | --- |
| `types` | `("d1" \| "sqlite" \| "postgres")[]` | 当前后端可用数据库类型 |
| `defaultType` | `"d1" \| "sqlite" \| "postgres"` | 默认数据库类型 |
| `postgresConfigured` | `boolean` | 是否有可复用 PostgreSQL 连接 |
| `postgresUrlEditable` | `boolean` | 是否允许提交新 PostgreSQL URL（写账号后锁定） |
| `configurationId` | `string?` | KV 配置同步标识 |

初始化调用顺序：
1. **Worker 数据库配置** `POST /api/auth/setup/database`：提交 `{ credential, database: { type, url? } }`，返回 `{ ok: true, type, configurationId? }`（不建账号）。若返回 `configurationId`，需轮询 `/api/auth/session` 直到一致再进入下一步。
2. **创建管理员** `POST /api/auth/setup`：提交 `credential`、`username`、`password` 及可选 `database`（省略或留空 `url` 沿用已验证连接）。写账号开始后锁定数据库类型与 URL（租约最长 10 分钟），中断需用原账号密码续接。

初始化错误码：`400`（`invalid_database_type`、`invalid_database_url`）、`409`（`setup_in_progress`、`setup_complete`）、`503`（`deployment_incomplete`、`credential_unconfigured`、`database_connection_failed`、`database_initialization_failed`、`database_configuration_failed`）。

## 公开接口

匿名 `GET /api/capabilities` 返回 `runtime`、`probeSource`、支持的监控类型、间隔/超时边界与主题存储支持。

公开 GET 端点（机器页关闭时机器接口返回 `404`；维护状态 `no-store`，其余符合条件的 Worker 响应缓存 15 秒）：
- `/api/public/health`、`/api/public/status`、`/api/public/status/detail`、`/api/public/config`、`/api/public/maintenance`
- `/api/public/monitors`、`/api/public/monitors/:numId`、`/api/public/agent/detail/:numId`
- `/api/public/servers`、`/api/public/servers/:id`、`/api/public/agents/:id/latency`（`range=1h|6h|24h|7d`，默认 `24h`）、`/api/public/theme`、`/api/public/icon`、`/api/public/monitor-icon?id=:numId`
- `/api/public/ai/models`、`/api/public/ai/models/:id`、`/api/public/subscriptions/items`、`/api/public/subscriptions/items/:id`
- `/api/public/badge/status.svg`、`/api/public/badge/monitors/:numId.svg`（支持 `metric=status|uptime`、`style=flat|flat-square`、`label`）
- `/api/public/incidents`、`/api/public/feed.rss`、`/api/public/feed.atom`（公开事件公告与 RSS/Atom 订阅源）
- `GET /metrics`（开启 `metrics.enabled` 后使用只读 `metrics.token` 或管理 Bearer Token 访问，返回 Prometheus 文本格式）

```sh
curl --fail-with-body 'https://status.example.com/api/public/status'
```

- 公开机器及延迟区间接口在有公开延迟目标、且该 Agent 关闭探测时返回 `latency_probes_paused: true`。历史样本仍可读。
- 心跳状态：`0` DOWN、`1` UP、`2` WARN、`4` PENDING（无延迟 `ping: null`）。`monitorGroups` 仅包含有公开监控的分组；未分组置于末尾（`id: 0`、`name: null`、`isUngrouped: true`）。
- Agent 上报中的 `load.*`、`connections.*`、`process` 无法采集时传 `null`（`0` 表示实测为零）。
- Worker 历史响应带 `history_status`（`ready`、`unconfigured`、`unavailable`）和 `history_sampled`；`/api/admin/agents/:id/detail` 另含数据库归档 `history_daily` 与 `history_daily_sampled`。

## 展示与主题

- `GET / PUT /api/admin/presentation`：读写生效配置（`agentEnabled`、`aiEnabled`、`aiOnMonitorPage`、`workerService`、`domains`、`pages`）与并发 `revision`（冲突返回 `409 presentation_conflict`）。
- 页面可配 `theme`（`null` 或 `{ short, version, theme }`）、`themeOptions`、`headCode`（≤16 KiB UTF-8）和 `contentHtml`（≤32 KiB UTF-8）。预览请求（`?preview=monitor|agent|ai`）需认证且不走缓存。
- 主题包管理：`GET /api/themes`、`POST /api/themes/install`（JSON `url` 或 `Content-Type: application/zip`）、`GET /api/themes/:short/preview`、`GET /api/themes/:short/update-check`、`DELETE /api/themes/:short`。

## 监控与 Push

| 方法与路径 | 用途 |
| --- | --- |
| `GET / POST /api/monitors` | 列表 / 创建（返回 201 `id`，Push 另返回 `push_token`） |
| `GET /api/monitors/:numId/icon` | 管理端读取同步图标（不受公开范围限制） |
| `POST /api/monitors/push-credentials` | 预生成 Push UUID v4 `id` 与 48 位小写十六进制 `push_token` |
| `PUT / DELETE /api/monitors/:id` | 修改 / 删除监控 |
| `POST /api/monitors/:id/check` & `.../check` | 立即检查（拒绝暂停、Push、Agent 主机/来源） / 测试请求体配置 |
| `POST /api/monitors/visibility` | 批量切换公开状态 `{ "ids": ["..."], "is_public": false }`（`1–500` 条） |

```sh
curl --fail-with-body -X POST \
  'https://status.example.com/api/monitors' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"name":"网站健康","type":"http","target":"https://example.com/health","method":"GET","expected_status":"200-299","interval_sec":60,"timeout_ms":10000}'
```

- 常用字段：`name`、`type`、`target`、`method`、`expected_status`、`keyword`、`interval_sec`、`timeout_ms`、`check_ssl`、`check_domain`、`check_dns`、`agent_id`、`is_public`（默认 `true`）、`warn_days`（`1–365`）、`options_json`、`group_id`、`tag_ids`。
- `options_json` 可配置 `headers`、`auth`、`jsonPath`、`jsonExpected`、`maxLatencyMs`、`check_source`（`worker`、`server` 或 `{ "type": "agent", "agent_id": "UUID" }`）、UDP/TCP `send`/`expect`/`encoding`、`dns`、或 Agent `alerts`（`cpu`/`memory`/`disk`/`load`，`duration_sec` `1–86400`，`recovery_pct` `1–99`）。Go 原生配置示例见 [Go 后端说明](../backends/go/README.md#原生探测与-api)。
- UDP 的 `options_json.quic_version_negotiation` 为布尔值。设为 `true` 时，省略 `send`、`expect` 和 `encoding`；使用 Go 原生来源，或选择同时上报 `probe_udp` 和 `probe_quic_vn` 的 Agent。Worker 只支持 Agent 来源。省略或设为 `false` 时使用自定义报文。
- 域名：`{"type":"rdap","name":"注册到期","target":"example.com","interval_sec":86400,"warn_days":30}`。证书和域名附加项的独立预警天数分别为 `options_json.sslWarnDays` 和 `options_json.domainWarnDays`（1–365 的整数，未设置时采用 `warn_days`）。
- Go 原生单节点：HTTP 指定 `httpVersion`（字符串 `1.1`、`2` 或 `3`）；TLS 可设 `tlsVersion`（`1.2`、`1.3`）、`alpn`、`tlsFingerprint`（叶证书 DER 的 SHA-256，64 位十六进制）。独立 DNS 显式传输可选 `udp/tcp/doh/dot/doq`，必须填写解析器；可设 `exact`、`expectedSet`（最多 64 条）和 `compareResolver`。
- 标准 DoH 示例：`{"dns":{"transport":"doh","resolver":"https://cloudflare-dns.com/dns-query","recordType":"A","requireAD":true}}`。Go 和 Worker 的单节点原生独立 DNS 使用二进制 POST。`requireAD` 可省略；启用时依赖可信解析器的 DNSSEC 验证结果。Worker 的自动模式和 DNS 附加项仍使用 HTTPS JSON 接口。
- [服务协议与探测来源](usage.md#服务协议与探测来源)的 `type`：`quic`（可设 `alpn`、`serverName`）、`ntp`（`maxOffsetMs`）、`stun`、`socks5`、`http_proxy`、`ftp`、`ftps`、`sftp`、`pop3`、`amqp`、`ldap`、`memcached`、`mongodb`、`snmp`。SFTP 必填 `username`、`password` 和 `host_key_fingerprint`；SNMPv2c 用 `password` 传只读团体字。字段在 `options_json` 内；新增接收凭据的 Agent、变更目标或 SFTP 身份时需重新提交凭据。Worker 上的 `quic`、`ntp`、`stun`、`snmp` 只能使用 Agent。
- Go 单节点 `socks5` / `http_proxy` 可设置 `options_json.proxyHealth: true`。需要运维先设置 `POLARIS_PROXY_HEALTH_URL`，且 `target` 必须是本机回环代理地址（带端口）。监控配置不接受转发 URL。参见[本机代理检查](usage.md#检查本机代理的端到端可用性)。
- SSH：`type` 为 `ssh`，`target` 可填 `host`、`host:port`、`[IPv6]` 或 `[IPv6]:port`，默认端口 22。`options_json.host_key_fingerprint` 可选，使用 OpenSSH 无填充的 `SHA256:` 指纹。Worker 和 Go 支持原生探测；Agent 来源需上报 `probe_ssh`。不传入登录凭据。参见 [SSH 监控](usage.md#ssh)。
- **Push 上报**：`POST /api/public/push/:id`（Header `Authorization: Bearer <push_token>`，`Content-Type: application/json`，体长 ≤4096 字节），Body 为 `{"status":1,"message":"..."}`（`status` 为 `0|1|2`，默认 `1`；`message` ≤200 Unicode 字符）。`GET` 返回 `405`；认证或类型错误返回 `401`。

## AI 渠道与模型

Cookie 写请求要求同源，AI 功能关闭时手动调用返回 `409 ai_disabled`。

| 方法与路径 | 用途 |
| --- | --- |
| `GET / POST /api/admin/ai/channels` | 列表 / 创建（`{ name, baseUrl, protocol, apiKey }`） |
| `GET / PUT / DELETE /api/admin/ai/channels/:id` | 读取（含解密 `headers`，不含 `apiKey`）/ 更新（带 `revision`）/ 删除（`{ revision }`） |
| `POST /api/admin/ai/channels/:id/test` & `GET .../models` | 检查连接 / 拉取模型（≤15 s、10 页、10000 项、2 MiB；失败 `502 ai_models_unavailable`） |
| `GET / POST /api/admin/ai/models` | 列表（含 `live` 状态）/ 创建 |
| `GET / PUT / DELETE /api/admin/ai/models/:id` | 读取 / 更新（完整配置 + `revision`）/ 删除（`{ revision }`） |
| `POST /api/admin/ai/models/:id/check` & `GET .../history?days=7` | 手动检查（`{ revision, channelRevision, confirmPaid: true }`）/ 历史（`days` `1–90`） |
| `GET /api/public/ai/models` / `/:id` / `/:id/history` | 公开读取（未启用或私有返回 `404`） |

约束：`protocol` 支持 `openai`、`openai_responses`、`anthropic`、`gemini`（不兼容模型名返回 `400 invalid_ai_model_id`）；`headers` JSON ≤64 KiB（受保护头返回 `400 invalid_ai_headers`）；`notificationChannelIds` 设在渠道上（最多 32 个）；`request` 含 `prompt`（≤2000 字符）、`maxOutputTokens`（`1–4096`）、`expectedText`（≤200 字符）及可选 `body`（≤64 KiB、嵌套 ≤32 层）。变更必须使用 `revision`（冲突 `409 revision_conflict`），勿提交 `live.revision`。

## Worker Queue

仅 Worker 提供（返回 `CheckQueueStatus`）：`GET /api/admin/check-queue`、`POST /api/admin/check-queue/probe`（`{ revision }`，返回 `202` 后轮询至 `passed`）、`PUT /api/admin/check-queue`（`{ revision, enabled }`，仅 `canEnable=true` 可开启）。

## Agent 管理

延迟目标：`GET /api/admin/agent-latency-targets` 列出目标，`POST` 创建，`PUT /api/admin/agent-latency-targets/:id` 更新。`agent_ids` 与 `group_ids` 取并集，两者均为空时匹配全部主机，再减去 `excluded_agent_ids`。每个列表最多 500 个 ID。仅绑定分组时可传 `{"agent_ids":[],"group_ids":["group-id"]}`。删除主机或分组后，目标保留原 ID，不自动扩大范围。更换绑定时请明确传入新列表。

公开端点：`/api/public/agent/manifest`、`/download/:file`、`/capabilities`。Agent 上报、任务和配置接口强制校验机器 Token。

| 方法与路径 | 用途 |
| --- | --- |
| `GET / POST /api/admin/agents` | 列表 / 登记（`name`、可选 `probe_enabled`、`is_public`，返回 201 `{ id, token }`） |
| `POST /api/admin/agents/check-update` | 查最新稳定版（缓存 5 分钟；失败 `502 agent_update_unavailable`） |
| `POST /api/admin/agents/visibility` | 批量公开控制（≤500 条；机器页关闭返回 `409 agent_page_disabled`） |
| `POST /api/admin/agents/:id/rename` / `/active` / `/probe` | 改名 / 启停 / 开关探测 |
| `DELETE /api/admin/agents/:id` | 删除机器及采样（仍被监控引用返回 `409 agent_in_use`） |
| `GET /api/admin/agents/:id/detail` | 管理详情（Worker 含 `history_daily`） |
| `GET / PUT /api/admin/agents/:id/config` | 读写 7 字段运行配置（提交 `expected_revision`，冲突 `409 agent_config_conflict`） |
| `POST / GET /api/admin/agents/:id/commands` | 下发指令（`re_report`、`restart`、`upgrade`；Worker 202 / Go 200）/ 查记录 |
| `POST /api/admin/agents/batch-commands` | 批量指令（Worker 上限 100，Go 上限 500） |
| `/api/admin/agent-groups`、`/api/admin/agent-tags` | `GET` 列表；`POST` 新建；`PUT /:id` 修改；`DELETE /:id` 删除（机器页关闭返回 `409 agent_page_disabled`，重名 `409 name_exists`） |
| `PUT /api/admin/agents/:id/taxonomy` | 绑定分组与标签（`{ group_id, tag_ids }`，标签 ≤50 个） |

### GPU 与硬件温度上报

`report.params` 可选携带 `gpus` 和 `sensors` 数组。字段缺省或为 `null` 时忽略，保留此前读数；传 `[]` 清空该项。旧版 Agent 不需要增加字段。管理详情响应在有记录时返回顶层 `gpus_json`、`sensors_json`（JSON 字符串），无记录时省略。

| 字段 | 范围与格式 |
| --- | --- |
| `gpus` | 最多 16 项。每项必填 `index`（唯一整数，0–65535）和 `name`；可选 `vendor` |
| `util_pct` | 0–100 |
| `mem_used_bytes` / `mem_total_bytes` | 0–9007199254740991 的整数；同时提供时，已用量不得超过总量 |
| GPU `temp_c` / `power_w` | −100–250 °C / 0–10000 W |
| `sensors` | 最多 64 项。每项必填 `name`、`temp_c`（−100–250 °C）；可选 `kind` 为 `cpu`、`disk`、`gpu` 或 `other` |

名称与厂商最多 128 个 Unicode 字符，不能为空或包含控制字符。所有数值必须有限；GPU 指标可缺省或为 `null`。非法类型、数值或超限数组会使整帧上报被拒绝，额外属性不保存。后台仅在数组非空时显示对应卡片，温度达到 85 °C 时标黄。

这两项始终仅供管理员查看。`/api/public/agent/detail/:numId` 和 `/api/public/servers/:id` 均省略它们，开启 `site.showPublicAgentHardware` 也不会公开。

### Docker / Podman 容器上报 / Container telemetry

`report.params.containers` 为可选数组，最多 256 项。缺省或 `null` 保留此前读数，`[]` 显式清空。超限、重复 ID 或非法元素使整帧返回 `400`，未知属性不保存。旧版 Agent 无需增加字段。

| 字段 / Field | 范围与格式 / Validation |
| --- | --- |
| `id` | 必填，同帧唯一，1–64 个 Unicode 码点 / Required, unique per frame, 1–64 Unicode code points |
| `name` | 必填，1–128 个 Unicode 码点 / Required, 1–128 Unicode code points |
| `image` | 可选，1–256 个 Unicode 码点，不接受 `null` / Optional, 1–256 Unicode code points; not nullable |
| `runtime` | 必填 / Required: `docker`、`podman` |
| `state` | 必填 / Required: `running`、`exited`、`restarting`、`paused`、`dead`、`created`、`unknown` |
| `health` | 可选 / Optional: `healthy`、`unhealthy`、`starting`、`none`；不接受 `null` / not nullable |
| `cpu_pct` | 有限数，0–100000，多核允许超过 100% / Finite number, 0–100000; multicore values may exceed 100% |
| `mem_used_bytes` / `mem_limit_bytes` | 安全整数，0–9007199254740991 / Safe integers, 0–9007199254740991 |
| `restart_count` | 整数，0–1000000 / Integer, 0–1000000 |
| `uptime_sec` | 整数，0–3153600000 / Integer, 0–3153600000 |

字符串不得为空白或包含控制字符。所有数值指标可缺省或为 `null`，未知值不会作为零显示。管理详情 `GET /api/admin/agents/:id/detail` 在有记录时返回顶层 `containers_json`（JSON 字符串）。容器卡片仅在数据非空且有效时出现，支持筛选，默认显示前 8 项。

The optional `containers` array preserves stored readings when omitted or `null`; an empty array clears them. Invalid elements, duplicate IDs or more than 256 entries reject the entire frame with `400`. Unknown properties are discarded. Strings must be nonblank and contain no control characters. Numeric metrics may be omitted or `null`.

容器信息始终仅供管理员查看。公开接口 `/api/public/agent/detail/:numId` 和 `/api/public/servers/:id` 永远省略 `containers_json`，即使开启 `site.showPublicAgentHardware` 也不会公开。

Only the administrator detail endpoint returns the top-level JSON string `containers_json` when stored. Both public detail endpoints always omit container data, including when `site.showPublicAgentHardware` is enabled.

## 统一分组管理

`GET /api/admin/groups`、`POST /api/admin/groups`（`{ name, weight, type }`，`type` 为 `monitor`/`agent`/`common`）、`PUT /api/admin/groups/:key`（`:key` 为 `monitor:UUID` 或 `agent:UUID`；有损改型须带 `confirm_membership_reset: true`）、`DELETE /api/admin/groups/:key?scope=all`、`PUT /api/admin/groups/:key/members`（`≤500` 个未归属 ID，已归属返回 `409 group_members_assigned`）。

## 外部订阅

列表分页参数 `offset`、`limit`（默认 50，最大 200），`category` 为 `website` 或 `model`：
- 目录与仓库：`GET / POST /api/admin/subscription-catalog` (`/refresh`)、`POST / DELETE /api/admin/subscription-repositories` (`/:id`，最多 8 个)、`POST / DELETE /api/admin/subscription-configs/import` (`/:configId`)、`POST .../preview` + `GET .../subscription-previews/:previewId`（202 轮询，10 分钟有效）。
- 订阅管理：`GET / POST /api/admin/subscriptions`（支持幂等 `requestId`）、`GET / PATCH / DELETE /:id`（带 `revision`）、`GET / PATCH /:id/items`（最多 100 项）、`POST /:id/sync` + `GET .../subscription-runs/:runId`、`GET /:id/runs` / `/config` / `/config/export`、`POST .../config/check-update` & `.../preview`（`rollback:true`） & `PUT .../config`（ID 变更须带 `confirmIdentityChange:true`）。
- 公开读取：`GET /api/public/subscriptions/items`、`/:id/history`、`/icons/:id`。

## 通知、设置与运维

- **出站代理（Go）**：管理员使用 `GET /api/admin/outbound-proxies` 查看 `default` 和 `proxies`（仅 `name`、`protocol`）。Go 单节点原生监控在 `options_json.outboundProxy` 中填写已配置的名称或 `direct`，省略该选项即跟随全局。通知渠道使用顶层 `outbound_proxy`；更新渠道时省略表示保持原值，传空字符串恢复全局设置。不要提交代理 URL 或凭据。见[配置与协议限制](configuration.md#go-出站代理)。
- **事件公告**：`GET / POST /api/admin/incidents`、`GET / PATCH / DELETE /api/admin/incidents/:id`、`POST /api/admin/incidents/:id/updates`（追加时间线更新）。
- **通知**：`GET / POST /api/notifications`、`PUT / DELETE /:id`、`POST /:id/test`（校验返回体 `ok` 与 `error`；不存在时 Worker 返回 200 `ok:false`，Go 返回 404）、`POST /api/notifications/resolve`、`/stats`、`/deliveries`。
- **设置与运维**：`GET / PUT /api/admin/settings`、`DELETE /:key`、`GET /api/admin/usage`、`GET /api/admin/version`（Worker，缓存 6 小时，`?refresh=1` 1 分钟）、`POST /api/cron/tick`、`/api/cron/sync`（执行实际任务，非健康检查）。

## 错误码说明

错误响应格式为 `{ "error": "<code>", ... }`：`400` 参数无效、`401` 凭据无效/未登录、`403` 权限或开关限制、`404` 不存在或未公开、`405` 方法错误、`409` 版本/状态冲突、`413`/`415` 体积或类型错误、`429` 限流（看 `Retry-After`）、`5xx` 后端或上游故障（失败的写请求勿盲目重放）。

## English

Reference for primary HTTP endpoints, authentication, payload fields, and error codes.

### Authentication and setup

Paths are relative to the site root. For a [subpath deployment](deployment.md#deploy-under-a-subpath), prepend the mount to each path, e.g. `GET /polaris/api/overview`.

Management endpoints accept a session cookie, a scoped API token or the administrator token (`ADMIN_TOKEN` on Worker; `POLARIS_ADMIN_TOKEN` on Go). Sessions are per-hostname. Monitor `id` is a UUID for admin writes; `num_id` is the numeric public ID.

- Auth routes: `GET /api/auth/session`, `POST /api/auth/login`, `POST /api/auth/logout`, `POST /api/auth/setup` (no open registration). With external auth enabled (Go or Worker), `POST /api/auth/external` restores external sign-in (`404` disabled, `401` invalid, `403` cross-origin; local edits return `403 external_account_managed`). External identities stay inactive until `/setup` completes and management routes return `401` before then. See [External authentication](external-auth.md#english).
- **Setup contract**: when `needsSetup: true`, `/api/auth/session` includes `setupDatabase` (never exposing URLs) and, on Worker, `setupRequirements`. Worker runs `POST /api/auth/setup/database` (poll `/api/auth/session` until `configurationId` matches) before `POST /api/auth/setup` (10-minute max lease). Errors: `400` (`invalid_database_type`, `invalid_database_url`), `409` (`setup_in_progress`, `setup_complete`), `503` (`deployment_incomplete`, `credential_unconfigured`, `database_connection_failed`, `database_initialization_failed`, `database_configuration_failed`).

#### Scoped API tokens for automation

In **Settings → Security → Admin API tokens**, select **Create token**, enter its purpose and local expiry time, and grant only the access required. The defaults are read-only and 30 days. Copy the token to a secret manager before closing the dialog. Scripts send `Authorization: Bearer <token>` without a cookie or a login request. Web sign-in still requires the configured second factor.

| Scope | Allowed operations |
| --- | --- |
| `read` (required) | `GET /api/overview`, `GET /api/monitors`, `GET /api/admin/agents` and `GET /api/admin/agent-latency-targets`. Monitor and agent lists return basic fields and status, not monitor targets, request headers, credentials or diagnostic messages. |
| `monitors:write` | `POST /api/monitors` for non-Push monitors; `PUT /api/monitors/:id` for `name`, `active`, `interval_sec`, `timeout_ms` and `warn_days`; `DELETE /api/monitors/:id`. |
| `agents:write` | `POST /api/admin/agents/:id/rename`, `/active` or `/probe`; `DELETE /api/admin/agents/:id`; `POST /api/admin/agent-latency-targets`, `PUT` or `DELETE /api/admin/agent-latency-targets/:id`. Pausing related monitors also requires `monitors:write`. |

For example, rename a monitor with `PUT /api/monitors/:id` using its UUID and the body `{"name":"Edge gateway"}`. Scoped tokens cannot issue other tokens, change system settings or run Agent commands. Invalid, expired or revoked tokens return `401`; missing permissions return `403 insufficient_scope`.

Only an administrator session or the administrator token can manage `/api/admin/auth/tokens`. `GET` lists metadata. `POST` takes `name` (1–80 characters), `scopes` (e.g. `["read","monitors:write"]`) and `expires_at` (future Unix seconds), returning `{item, token}` once. `last_used_at` is initially `null` and updates at most once per minute. To rotate, switch the script to a new token, verify it, then revoke the old one in settings or with `DELETE /api/admin/auth/tokens/:id`. Revocation blocks new requests immediately.

### Public, presentation, and themes

- `GET /api/capabilities` exposes runtime, probe sources, monitor types, limits, and theme support.
- Public GET routes: `/api/public/health`, `/api/public/status`, `/api/public/status/detail`, `/api/public/config`, `/api/public/maintenance` (`no-store`), `/api/public/monitors`, `/api/public/monitors/:numId`, `/api/public/agent/detail/:numId`, `/api/public/servers`, `/api/public/servers/:id` (`404` when machine page disabled), `/api/public/theme`, `/api/public/icon`, `/api/public/monitor-icon?id=:numId`, `/api/public/ai/models`, `/api/public/ai/models/:id`, `/api/public/subscriptions/items`, `/api/public/subscriptions/items/:id`, `/api/public/badge/status.svg`, `/api/public/badge/monitors/:numId.svg`, `/api/public/incidents`, `/api/public/feed.rss`, `/api/public/feed.atom`. When `metrics.enabled` is on, `GET /metrics` exports Prometheus metrics with a read-only `metrics.token` (or admin) Bearer token. Status codes: `0` DOWN, `1` UP, `2` WARN, `4` PENDING (`ping: null` when absent). Uncollected Agent metrics (`load.*`, `connections.*`, `process`) are `null`. Worker history carries `history_status` and `history_sampled`.
- `GET /api/public/agents/:id/latency` accepts `range=1h|6h|24h|7d` (default `24h`). Public machine and latency responses include `latency_probes_paused: true` only when the Agent has a public latency target and probing is off. Historical samples remain readable.
- Presentation & themes: `GET / PUT /api/admin/presentation` (`revision` concurrency, `409 presentation_conflict`; `headCode` ≤16 KiB, `contentHtml` ≤32 KiB); `GET /api/themes`, `POST /api/themes/install`, `GET /api/themes/:short/preview`, `GET /api/themes/:short/update-check`, `DELETE /api/themes/:short`.

### Monitors, Push, and AI

- Monitors: `GET / POST /api/monitors`, `GET /api/monitors/:numId/icon`, `POST /api/monitors/push-credentials`, `PUT / DELETE /api/monitors/:id`, `POST /api/monitors/:id/check`, `POST /api/monitors/check`, `POST /api/monitors/visibility` (`1–500` IDs).
- RDAP: `{"type":"rdap","name":"Registration","target":"example.com","interval_sec":86400,"warn_days":30}`. Override the certificate and domain add-on thresholds with `options_json.sslWarnDays` and `options_json.domainWarnDays` (integers 1–365, defaulting to `warn_days`).
- Single Go source: HTTP accepts `httpVersion` (string `1.1`, `2` or `3`). TLS accepts `tlsVersion` (`1.2` or `1.3`), `alpn` and `tlsFingerprint` (64 hex digits, SHA-256 of the DER leaf certificate). For standalone DNS, an explicit transport (`udp/tcp/doh/dot/doq`) requires a resolver. Optional assertions: `exact`, `expectedSet` (up to 64 entries), `compareResolver`.
- Standard DoH options: `{"dns":{"transport":"doh","resolver":"https://cloudflare-dns.com/dns-query","recordType":"A","requireAD":true}}`. Single native Go or Worker DNS monitors send a binary POST. Optional `requireAD` trusts the recursive resolver to validate DNSSEC. The Worker default mode and DNS add-ons still use the JSON API over HTTPS.
- [Service checks](usage.md#service-protocols-and-probe-sources): `quic` (optional `alpn` and `serverName`), `ntp` (`maxOffsetMs`), `stun`, `socks5`, `http_proxy`, `ftp`, `ftps`, `sftp`, `pop3`, `amqp`, `ldap`, `memcached`, `mongodb` and `snmp`. SFTP requires `username`, `password` and `host_key_fingerprint`. For SNMPv2c, pass a read-only community in `password`. Put these fields in `options_json`. Supply credentials again when adding a new Agent or changing the destination or SFTP identity. On Workers, `quic`, `ntp`, `stun` and `snmp` require Agent sources.
- Single-node Go `socks5` and `http_proxy` monitors accept `options_json.proxyHealth: true` when the operator sets `POLARIS_PROXY_HEALTH_URL`. Set `target` to the local proxy’s loopback address and port. The monitor does not accept a forwarding URL. See [local proxy checks](usage.md#verify-a-local-proxy-end-to-end).
- SSH: Set `type` to `ssh` and `target` to `host`, `host:port`, `[IPv6]`, or `[IPv6]:port` (default port 22). The optional `options_json.host_key_fingerprint` is an unpadded OpenSSH `SHA256:` fingerprint. Worker and Go probe natively; Agent sources must advertise `probe_ssh`. No login credentials are accepted. See [SSH monitoring](usage.md#ssh-1).
- UDP mode: Set the boolean `options_json.quic_version_negotiation` to `true` and omit `send`, `expect`, and `encoding`. Use a native Go source or an Agent advertising both `probe_udp` and `probe_quic_vn`. Worker requires an Agent source. Omit the option or set it to `false` for custom UDP packets.
- Push: `POST /api/public/push/:id` with `Authorization: Bearer <push_token>`, `Content-Type: application/json`, ≤4096 bytes, `{"status":1,"message":"..."}` (`GET` → `405`; auth/type errors → `401`).
- AI (`409 ai_disabled` when off): `GET / POST /api/admin/ai/channels`, `GET / PUT / DELETE /api/admin/ai/channels/:id`, `POST .../test`, `GET .../models`; `GET / POST /api/admin/ai/models`, `GET / PUT / DELETE /api/admin/ai/models/:id`, `POST .../check` (`{ revision, channelRevision, confirmPaid: true }`), `GET .../history?days=7` (`1–90`); public `GET /api/public/ai/models`, `/:id`, `/:id/history`. Use `revision` for writes (never `live.revision`).

### Queue, Agents, groups, and subscriptions

Latency targets: list or create with `GET` or `POST /api/admin/agent-latency-targets`. Update with `PUT /api/admin/agent-latency-targets/:id`. The union of `agent_ids` and `group_ids` selects agents; two empty lists mean all agents. `excluded_agent_ids` takes priority. Each list accepts up to 500 IDs. For group-only targeting use `{"agent_ids":[],"group_ids":["group-id"]}`. Deleting an agent or group leaves its ID in the list so the scope does not expand. Send a replacement list to change the binding.

Optional hardware telemetry in `report.params`: `gpus` accepts up to 16 entries with a unique integer `index` (0–65535), required `name`, optional `vendor`, and optional nullable metrics `util_pct` (0–100), `mem_used_bytes` / `mem_total_bytes` (safe nonnegative integers, used ≤ total), `temp_c` (−100–250 °C), and `power_w` (0–10000 W). `sensors` accepts up to 64 entries with required `name` and `temp_c` (−100–250 °C), plus optional `kind`: `cpu`, `disk`, `gpu`, or `other`. Names and vendors contain 1–128 Unicode characters, cannot be blank, and cannot contain control characters. All numbers must be finite. Invalid values reject the report; unknown properties are discarded.

Omitted or `null` arrays leave stored readings unchanged; `[]` clears them. Existing Agents need no new fields. The admin detail response includes top-level `gpus_json` / `sensors_json` strings only when stored. Nonempty arrays appear in admin hardware cards; temperatures ≥85 °C receive a warning color. Both public detail endpoints omit this telemetry, including when `site.showPublicAgentHardware` is enabled.

- **Worker Queue**: `GET /api/admin/check-queue`, `POST .../probe` (`202`), `PUT /api/admin/check-queue` (`{ revision, enabled }`).
- **Agents**: public `/api/public/agent/manifest`, `/api/public/agent/download/:file`, `/api/public/agent/capabilities`; admin `GET / POST /api/admin/agents`, `POST /api/admin/agents/check-update`, `POST /api/admin/agents/visibility` (≤500), `POST /api/admin/agents/:id/rename`, `/active`, `/probe`, `DELETE /api/admin/agents/:id` (`409 agent_in_use`), `GET /api/admin/agents/:id/detail`, `GET / PUT /api/admin/agents/:id/config` (`expected_revision`), `POST` / `GET /api/admin/agents/:id/commands` (Worker `202` / Go `200`), `POST /api/admin/agents/batch-commands` (100 Worker / 500 Go), `/api/admin/agent-groups`, `/api/admin/agent-tags`, `PUT /api/admin/agents/:id/taxonomy`.
- **Groups**: `GET / POST /api/admin/groups`, `PUT /api/admin/groups/:key` (`confirm_membership_reset: true` on destructive conversions), `DELETE /api/admin/groups/:key?scope=all`, `PUT /api/admin/groups/:key/members` (`≤500`).
- **Subscriptions** (`offset`, `limit` max 200; `website` | `model`): `/api/admin/subscription-catalog` (`/refresh`), `/subscription-repositories`, `/subscription-configs/import`, `/preview` (`202` + poll), `/api/admin/subscriptions` (`/:id`, `/:id/items`, `/:id/sync`, `/:id/runs`, `/:id/config`, `/export`, `/check-update`, `/preview`, `PUT .../config`), public `/api/public/subscriptions/items`, `/:id/history`, `/icons/:id`.

### Notifications, settings, ops, and errors

- **Outbound proxies (Go)**: admins can read `GET /api/admin/outbound-proxies` for `default` and `proxies` (only `name` and `protocol`). For a native single-source Go monitor, set `options_json.outboundProxy` to a profile name or `direct`. Omit the option to inherit the default. For a channel, set the top-level `outbound_proxy`; on update, omission keeps the current selection and an empty string restores inheritance. Do not send a proxy URL or credentials. See [configuration and protocol limits](configuration.md#go-outbound-proxies).
- Incidents: `GET / POST /api/admin/incidents`, `GET / PATCH / DELETE /api/admin/incidents/:id`, `POST /api/admin/incidents/:id/updates`.
- Notifications: `GET / POST /api/notifications`, `PUT / DELETE /:id`, `POST /:id/test` (check `ok` and `error`), `POST /api/notifications/resolve`, `/stats`, `/deliveries`.
- Settings & ops: `GET / PUT /api/admin/settings`, `DELETE /:key`, `GET /api/admin/usage`, `GET /api/admin/version` (Worker), `POST /api/cron/tick`, `/api/cron/sync`.
- Error codes (`{ "error": "<code>" }`): `400` bad input, `401` auth error, `403` forbidden/disabled, `404` missing/private, `405` wrong method, `409` conflict, `413`/`415` size/type, `429` rate limit, `5xx` server error.
