# 使用手册

[English](#english)

完成[部署与初始化](deployment.md)后，通过 `/admin` 管理监控与状态页，公开首页 `/` 默认匿名访问。

## 目录

- [添加监控与参数边界](#添加监控与参数边界)
- [监控类型](#监控类型)
- [多节点联合拨测与共识判定](#多节点联合拨测与共识判定)
- [单监控告警策略](#单监控告警策略)
- [附加检查（SSL、域名到期、DNS）](#附加检查ssl域名到期dns)
- [Push 被动上报](#push-被动上报)
- [Agent 主机与代理探测](#agent-主机与代理探测)
- [分组、标签与通知范围](#分组标签与通知范围)
- [公开页面、域名与维护窗口](#公开页面域名与维护窗口)
- [状态页运营与外部对接](#状态页运营与外部对接)
- [账号、站点图标与安全](#账号站点图标与安全)
- [状态定义与公开数据脱敏](#状态定义与公开数据脱敏)

## 添加监控与参数边界

在 `/admin` 的监控管理页面新增监控，填写名称、类型、目标与检查参数，保存后等待首次调度，或对后端原生主动监控点击“立即检查”。

- **Worker 范围**：检查间隔 `60–86400` 秒，超时 `1000–60000` 毫秒。
- **Go 范围**：检查间隔 `5–86400` 秒，超时 `100–120000` 毫秒。
- 站点设置中的默认间隔和超时仅预填新建表单；“失败确认次数”作为全局默认值在运行时生效，可在单监控告警策略中按需覆盖。
- 暂停监控会停止探测并从公开页隐藏；删除监控会清除历史与事件，但不影响关联 Agent。

## 监控类型

### HTTP

配置目标 URL、请求方法（`GET`、`POST`、`PUT`、`PATCH`、`DELETE`、`HEAD`、`OPTIONS`）、预期状态码（如 `200-299` 或 `200,301,302`）、请求头、正文、Basic/Bearer 认证、JSON 路径或响应头断言、最大延迟阈值和检查来源。

跨源重定向注意：跳转跨源时仅保留 `Accept` 和 `User-Agent`，剥离自定义请求头与认证信息，并拒绝跨源保留正文或 HTTPS 降级。需要认证或正文的接口，请直接填写最终 URL。Worker 从 Cloudflare 边缘节点发起探测，内网目标需选用可访问该目标的 Agent 作为检查来源。

### TCP

目标格式为 `host:port`。默认检测端口连通性；填写发送内容与期望响应后可校验业务应答。

### SSH

新建 **SSH** 监控，填写主机名、`host:port` 或带方括号的 IPv6（如 `[2001:db8::1]:2222`）。省略端口时使用 22。公网目标可选 Worker 原生来源；内网目标请选择能访问它的 Go 后端或上报 `probe_ssh` 的在线 Agent。

探测验证服务器在密钥交换中使用的 Ed25519 主机签名，验证后立即断开，不需要 SSH 帐号、密码或用户私钥。建议从可信渠道取得服务器的公钥：例如在服务器上运行 `ssh-keygen -l -E sha256 -f /etc/ssh/ssh_host_ed25519_key.pub`，把输出中的 `SHA256:…` 填入「SSH 主机密钥指纹」。留空只验证对方持有其出示的主机密钥，不确认它是预期服务器。轮换主机密钥后，核对新指纹再更新监控。

服务器需提供 `curve25519-sha256`、`ssh-ed25519`、`aes128-ctr` 或 `aes256-ctr`、`hmac-sha2-256` 或 `hmac-sha2-512`，以及无压缩。

### UDP 与 ICMP Ping

- **Worker**：UDP 与 ICMP 必须选用在线且具备对应能力的 Agent 作为检查来源。
- **Go**：原生支持 UDP；宿主机具备原始套接字权限时原生支持 ICMP。
- **UDP 自定义报文**：目标为 `host:port`，支持 UTF-8 文本或十六进制负载（上限 4096 字节），需收到目标返回报文才算正常。
- **QUIC 版本协商**：新建或编辑 UDP 监控，填写 QUIC 服务的 `host:port`，在「UDP 探测方式」选择「QUIC 版本协商」。Go 可直接探测；使用 Agent 时，选择支持 QUIC 版本协商的在线 Agent。收到匹配的版本协商响应后记录往返时间。可用来确认从所选节点能否收到 Hysteria 2、TUIC 等 QUIC 服务的响应，不验证登录或流量转发。服务端可能限速或不回复此类报文，路径上的网络设备也可能丢弃它们。
- **ICMP**：目标为主机名或 IP（Linux Agent 需原始套接字权限，Windows Agent 通常需管理员权限）。

### 域名到期（RDAP）

要监控尚未建站的域名，直接填注册名，例如 `example.com`。Worker、Go 和支持 `probe_rdap` 的 Agent 都会查询填写的完整名称，不会把子域名自动替换为父域名。默认每天查询一次，提前 30 天预警。注册局返回 404 或已过期时判定为故障；临期、暂停解析、赎回期、待删除、注册局限流或没有有效到期日期时判定为警告。详情会显示注册局提供的注册商与状态。

首次取得注册商、状态列表和有效到期日期时建立基线。之后注册商更换或注册状态增加、移除时，即使监控仍显示正常，也会记录事件；开启告警时会通知。查询失败或资料不完整不覆盖基线。多节点须在同一轮全部返回一致的完整登记资料，才会更新基线。维护期间、父级故障抑制期间或关闭告警时，只记录事件，不补发通知。

### DNS、TLS 与 WebSocket

如果只想在网站监控中看到证书或解析异常，使用附加检查即可。需要独立间隔、告警策略，或检查非 HTTP 端口时，选择独立类型。Worker 原生支持 DNS 和 WebSocket；独立 TLS 需使用 Agent。Go 与支持对应能力的 Agent 可执行以下三种检查：
- **DNS**：目标为主机名，使用系统解析器或指定 `host:port` / DoH 地址，支持 `A`、`AAAA`、`CNAME`、`MX`、`TXT`、`NS` 及子串匹配。
- **TLS**：目标为 `host:port`，可配置 SNI 与证书到期预警天数。
- **WebSocket**：目标为 `ws://` 或 `wss://` URL，可配置请求头、发送消息与预期回复。

**Worker 独立 DNS**：默认使用 HTTPS JSON 接口。要检测标准 DoH 端点，选择「DNS over HTTPS」并填写完整的 HTTPS 解析器地址，如 `https://cloudflare-dns.com/dns-query`。此模式使用二进制 POST，不跟随重定向，也不会回退到 JSON。可要求解析器返回 AD 标志。UDP、TCP、DoT、DoQ 与记录集比对需要 Go。

**Go 单节点高级选项**：HTTP 可指定 HTTP/1.1、HTTP/2 或 HTTP/3；后两种要求 HTTPS，不允许降级。TLS 可限定 1.2 或 1.3、协商的 ALPN 和叶证书 SHA-256 指纹。指纹不能替代证书信任验证，换证后需更新。DNS 可指定 UDP、TCP、DoH、DoT 或 DoQ，按完整值或记录集合断言，也可以比较两个解析器。显式 DoH 不跟随重定向。要求 AD 时请使用可信的加密解析器；检查的是解析器报告的 DNSSEC 结果。

### 服务协议与探测来源

填写主机名、IP 或 `host:port`。IPv6 带端口时使用方括号。这些检查支持单节点和多节点，不支持附加检查。

- **Worker 原生**：SOCKS5、HTTP Proxy、FTP、FTPS、SFTP、POP3、AMQP、LDAP、Memcached、MongoDB。Worker 不能连接 TCP 25 端口。 不支持当前配置时，Worker 来源会置灰。请手动选择已开启拨测、在线且支持该协议的 Agent；没有可用来源时不能测试或保存。
- **Go 原生和 Agent**：支持下表全部类型。部署在 Worker 上时，QUIC、NTP、STUN、SNMP 需要在线且已启用拨测的 Agent。若类型不可选，请先升级 Agent，并等待它上报对应能力。Agent 对下表服务只访问公网地址。
- **凭据**：仅选择受信任的节点。新增接收凭据的 Agent、变更目标或 SFTP 身份时需重新输入凭据。SFTP 请使用受限的专用账号；Worker 要求服务器支持 `curve25519-sha256`、`ssh-ed25519`、`aes128-gcm@openssh.com` 和 SFTP v3。

| 类型 | 默认端口 | 成功条件 |
| --- | --- | --- |
| QUIC | 443/UDP | 完成 TLS 1.3 握手、证书校验和 ALPN 协商（默认 `h3`）；区别于 UDP 版本协商 |
| NTP | 123/UDP | 服务端已同步，且时钟偏差未超过设置值；请先校准监控机时钟 |
| STUN | 3478/UDP | Binding 成功，事务和映射地址有效 |
| SOCKS5 | 1080 | 服务端选定认证方式，不建立转发隧道 |
| HTTP Proxy | 8080 | 本地 `OPTIONS *` 返回带 Via 的 2xx，或 407 和代理认证质询；不转发流量 |
| FTP / FTPS | 21 / 990 | 欢迎语和 QUIT 回复正确；FTPS 使用隐式 TLS |
| SFTP | 22 | 校验指定主机指纹后用专用账号登录，使用 REALPATH 获取工作目录，不写文件 |
| POP3 | 110 / TLS 995 | 欢迎语和 QUIT 回复正确 |
| AMQP | 5672 / TLS 5671 | 收到 AMQP 0-9-1 connection.start |
| LDAP | 389 / TLS 636 | LDAPv3 匿名绑定成功，不查询目录 |
| Memcached | 11211 | 正确响应 version 命令 |
| MongoDB | 27017 | OP_MSG 的 hello 命令成功 |
| SNMP | 161/UDP | 使用只读团体字通过 SNMPv2c 读取 sysUpTime.0；仅用于可信网络 |

#### 检查本机代理的端到端可用性

如果 Hysteria2、TUIC 或其他客户端已经在 Go 后端所在的机器上运行，可通过它的本机 SOCKS5 或 HTTP 代理测试转发路径。认证由该客户端完成，不在 Uptime Polaris 中填写代理账号。

1. 将专用客户端监听在 `127.0.0.1` 或 `::1`，与 Go 后端共享网络命名空间。让健康请求经预期上游转发，并关闭直连回退。
2. 给 Go 后端设置 `POLARIS_PROXY_HEALTH_URL`，例如 `https://health.example.com/polaris`。使用运维控制的域名和默认 HTTPS 端口，不带凭据、查询参数或片段。端点应直接返回 HTTP 200 和正文 `polaris-ok`。
3. 新建 **SOCKS5** 或 **HTTP Proxy** 单节点监控，填写客户端的回环地址和端口，开启 **通过本机客户端检查 HTTPS**。探测会校验证书，不跟随重定向。关闭选项时仍只做协议检查，不转发请求。

### HTTP 多步骤链路（`http_chain`）

Worker 与 Go 后端均原生支持，也支持交由具备 `probe_http_chain` 能力的在线 Agent 单节点或多节点联合执行，适合检查“先登录取令牌、再调业务接口”等连续流程。

- 支持按顺序编排 **2–5 步** HTTP 请求（`GET`、`POST`、`PUT`、`PATCH`、`DELETE`、`HEAD`），每步可单独设置预期状态码（如 `200-299`、`2xx` 或单个状态码）与关键词断言。
- **变量提取与传递**：可从前一步响应的 JSON 点分路径或响应头提取值，并在后续步骤的 URL、请求头或请求体中通过 `{{变量名}}` 引用。提取的变量仅在当次探测内存中生效，不会落盘持久化；若变量标记为敏感值或属于认证请求头，在错误详情与测试输出中会自动脱敏。
- 支持配置单步超时（`100–60000` ms）与总延迟上限，并在编辑界面手动执行分步测试，直接预览每一步的状态码、耗时与提示信息。
- 不支持挂载 SSL、域名或 DNS 附加检查。

### 中间件协议（Redis / PostgreSQL / MySQL / gRPC / SMTP / IMAP / MQTT）

**Go 后端**原生支持下表全部协议。**Worker** 可直接执行 Redis、SMTP、IMAP、MQTT，但无法连接 25 端口，SMTP 请使用 STARTTLS 587 或 TLS 465。其余协议请选择具备相应能力的在线 Agent（支持单节点与多节点共识；不支持挂载 SSL/域名/DNS 附加检查）。目标可直接填写主机名（自动使用对应默认端口）或 `host:port`：

| 协议 | 默认端口（明文） | 默认端口（TLS / STARTTLS） | 可选配置 |
| --- | --- | --- | --- |
| **Redis** | `6379` | TLS `6379` | 用户名、密码、TLS、SNI |
| **PostgreSQL** | `5432` | TLS `5432` | 用户名、数据库名、TLS、SNI |
| **MySQL** | `3306` | TLS `3306` | TLS、SNI |
| **gRPC Health Check** | `50051` | TLS `443` | 服务名（留空查默认服务）、TLS、SNI |
| **SMTP** | `25` | STARTTLS `587` / TLS `465` | TLS 或 STARTTLS（二选一）、SNI |
| **IMAP** | `143` | STARTTLS `143` / TLS `993` | TLS 或 STARTTLS（二选一）、SNI |
| **MQTT** | `1883` | TLS `8883` | Client ID、用户名、密码（设密码须填用户名）、TLS、SNI |

说明：支持自定义 SNI（服务器名）与延迟预警上限；密码保存后不再回显，公开接口与报错消息中均自动脱敏。

### AI 模型

AI 渠道与模型在独立的 **AI 监控** 页面管理，详见 [AI 模型监控](ai-monitoring.md)。

## 多节点联合拨测与共识判定

HTTP、HTTP 链路、TCP、SSH、RDAP、UDP、ICMP、DNS、TLS、WebSocket、上述服务协议和中间件检查支持从单一检查来源切换为**多节点联合拨测**：

- **节点范围**：可绑定 **2–8 个**探测节点，支持将后端主节点与多台具备对应能力的在线 Agent 混合编排。非原生协议以及多节点 UDP/ICMP 只能选择 Agent。代理转发测试和指定传输方式的高级检查仅支持原生单节点。
- **共识策略**：
  - **多数派**：超过半数有效节点判定失败时标记故障；
  - **全挂**：全部有效节点均失败才标记故障；
  - **任一挂**：只要有任一有效节点失败即标记故障。
- **失联隔离**：系统自动区分“目标故障”与“Agent 节点失联”。离线、停用或样本过期的 Agent 不参与本轮共识计票；若全部节点均不可用，监控保持待定（`PENDING`），不会误报为目标故障。
- **多节点详情**：监控详情页按节点与地区展示各探测点状态及延迟对比曲线。

## 单监控告警策略

每条监控可在编辑抽屉的 **告警策略** 区域单独微调触发与通知行为（留空时沿用默认设置）：

- **连续失败报警次数**：`1–10` 次。留空时主动探测继承站点设置中的全局失败确认次数，Push 与 Agent 主机默认为 `1` 次。
- **连续成功恢复次数**：`1–10` 次。留空默认为 `1` 次，适合为易抖动服务增加恢复确认。
- **持续故障重复提醒**：默认关闭；开启后可选择 15 分钟、30 分钟、1 小时、6 小时、24 小时或自定义秒数（`1–604800` 秒，最长 7 天），在监控持续故障期间按固定间隔重复发送提醒。
- **父监控依赖**：可指定同系统内另一条监控作为上游父监控（自动排除自身及会形成环路的后代监控）。当父监控处于故障状态时，自动抑制当前监控告警以防止级联告警风暴；父监控恢复后，若当前监控仍处于故障状态则会补发告警。

## 附加检查（SSL、域名到期、DNS）

Worker 可在 HTTP/TCP 监控下挂载附加检查；Go 还支持挂载在 UDP、TLS 和 WebSocket 下。附加检查与主检查并行，耗时不计入主检查延迟。证书和域名可以分别设置提前预警天数（1–365）。例如证书设为 7 天、域名设为 30 天，两者都剩 20 天时，只有域名预警。独立 TLS 不会再运行证书附加检查。

| 检查项 | 说明 |
| --- | --- |
| **SSL 监控** | 监测证书剩余天数（预警默认 14 天，可设 `1–365`）。Worker 基于公开证书透明度（CT）日志查询，不校验证书链与实时端口；Go 和 Agent 每日执行真实 TLS 握手，同时校验证书链、有效期与主机名。 |
| **域名到期** | 查询注册商公开的域名到期时间。 |
| **DNS** | 支持 `A`、`AAAA`、`CNAME`、`MX`、`TXT`、`NS` 与期望子串匹配。Worker/Agent 默认使用 `https://cloudflare-dns.com/dns-query`，Go 默认使用系统解析器。 |

## Push 被动上报

适用于定时任务、备份脚本与只出不进的内网设备。新建 **Push** 监控后，将页面生成的上报地址与 `PUSH_TOKEN` 配置到脚本定时发送 `POST`：

```sh
curl --fail-with-body -X POST \
  'https://status.example.com/api/public/push/MONITOR_ID' \
  -H "Authorization: Bearer $PUSH_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"status":1,"message":"backup-ok"}'
```

- `status`：整数 `1`（正常）、`0`（故障）、`2`（警告），省略时默认 `1`；`message` 最多 200 个 Unicode 字符。
- 成功返回 `200 {"ok":true}`；超过监控设置的心跳期限未收到上报则标为异常。Push 不测延迟。

## Agent 主机与代理探测

在 **Agent 管理** 添加机器仅做登记，安装并启动 `polaris-agent`（见 [Agent 手册](agents.md)）后：
- 新增 **Agent 主机** 监控并关联该机器，即可监控在线状态与 CPU、内存、磁盘（百分比）及 1 分钟负载（原值，不按核数折算），支持配置持续时间与恢复比例以减少阈值抖动。
- 可为每台主机配置账单与到期提醒、月流量配额以及出向延迟探测目标，详见 [Agent 手册](agents.md#主机扩展指标账单配额与出向延迟)。
- 在支持 Agent 的主动监控的“检查来源”中选择该机器，即可由它代为探测内网服务或参与多节点共识。

## 分组、标签与通知范围

监控分组用于状态页分类展示与通知路由，监控标签用于筛选。开启机器公开页后，后台还会提供机器分组和同名合并的通用分组。

**注意**：删除分组会将其成员移至未分组，并清除通知渠道上的对应关联。如果某个通知渠道的分组列表因此变空，该渠道会转为接收**全部监控**的通知；调整分组后需复核通知配置。

## 公开页面、域名与维护窗口

首次上报前的 Agent 机器及 Agent 主机监控、首次有效心跳前且没有历史观测的 Push 监控，以及首次实际定时检查前的 AI 模型，仅在后台可见。满足就绪条件后，已启用且设为公开的资源会自动出现在公开页；普通主动监控不受此限制。停用 Agent 时，可同时暂停关联的主机监控，避免公开页将计划停用显示为故障。

| 页面 | 路径 | 开关位置 |
| --- | --- | --- |
| 主监控状态页 | `/` | 始终开启 |
| 机器状态页 | `/servers`、`/server/:id` | 设置 → 展示设置 |
| AI 模型页 | `/ai` | 设置 → 展示设置 |

- **独立域名**：先完成 DNS 与后端域名绑定，再在展示设置中将主机名（不含协议、端口、路径）映射到目标页面。域名映射在至少开启一个可选页面（机器页或 AI 页）后生效；各域名的后台登录会话相互独立。
- **机器公开页**：支持搜索、筛选、地图视图、2–4 台机器对比与历史导出；可在列表控制单台机器是否公开展示。主题安装与自定义见[主题指南](themes.md)。
- **维护窗口**：在 **设置 → 维护** 开启手动维护或配置 UTC 计划维护（单次或每周，可跨午夜）。进入维护后公开页切换为维护页，监控探测与 Agent 上报照常运行，自动通知暂缓。

## 状态页运营与外部对接

### SVG 状态徽章

可直接嵌入 README、文档或运维看板，支持全局与单监控两种地址（`:numId` 为监控公开数字 ID）：

- 全局状态：`https://status.example.com/api/public/badge/status.svg`
- 单监控状态：`https://status.example.com/api/public/badge/monitors/:numId.svg`

可选查询参数：
- `metric`：`status`（默认，显示当前状态）或 `uptime`（显示可用率百分比）；
- `style`：`flat`（默认圆角）或 `flat-square`（直角）；
- `label`：自定义左侧标签文字（最多 80 字符）。

### Prometheus 指标导出（`/metrics`）

在后台 **设置** 中开启 Prometheus 指标导出（`metrics.enabled`）并设置只读 Bearer Token（`metrics.token`，16–256 位可见 ASCII 字符；管理 Token 也可读取）。开启后可从 `GET /metrics` 拉取监控状态/延迟/可用率（`polaris_monitor_*`）、在线 Agent 资源（`polaris_agent_*`）与 AI 模型状态/延迟/可用率（`polaris_ai_model_*`）指标。

Prometheus `scrape_configs` 示例：

```yaml
scrape_configs:
  - job_name: uptime-polaris
    scheme: https
    metrics_path: /metrics
    authorization:
      type: Bearer
      credentials: "<你的只读 Metrics Token>"
    static_configs:
      - targets: ["status.example.com"]
```

### 人工事件公告（Incidents）

在后台 **事件公告** 中可手动发布故障或维护通报，选择状态（排查中 `investigating`、已定位 `identified`、观察中 `monitoring`、已恢复 `resolved`）与影响级别（`none`、`minor`、`major`、`critical`），关联受影响监控并控制是否公开展示。处理过程中可不断追加时间线更新，公开公告会自动展示在状态页顶部。

### 公开 RSS / Atom 订阅源

用户或自动化工具可通过以下地址订阅公开事件公告与时间线进展：

- RSS 2.0：`https://status.example.com/api/public/feed.rss`
- Atom：`https://status.example.com/api/public/feed.atom`

## 账号、站点图标与安全

- **站点图标**：在 **设置 → 站点** 可直接上传图标（最大 256 KB），优先级高于配置项中的图标路径。
- **公开 Agent 网卡与挂载点**：在 **设置 → 站点** 提供“公开展示 Agent 网卡与挂载点详情”开关（默认关闭），控制监控详情页（`/monitor/:id`）中的 Agent 视图是否展示 `tailscale0`、`docker0` 等网卡名与磁盘挂载路径（不影响 `/servers` 机器页）；仅建议私有或受访问控制保护的实例开启。
- **账号管理**：在 **设置 → 账户** 修改用户名（`2–32` 位小写字母、数字或 `._-`）、密码（修改后其他设备会话立即失效）及个人头像（PNG/JPEG/WebP，最大 5 MB）。
- **安全与限流**：在 **设置 → 安全** 调整会话有效期、登录失败限流及“允许远程 Agent 指令”开关。忘记密码处理见[常见问题](troubleshooting.md#忘记管理密码)。

## 状态定义与公开数据脱敏

- **状态含义**：`UP`（正常）、`DOWN`（故障或失联）、`WARN`（资源或证书预警）、`PENDING`（待首次有效结果）、已暂停（不参与可用率统计）。可用率按实际观测分钟计算，`WARN` 与 `PENDING` 计入可用，缺口不按正常补齐，分析时需结合覆盖率查看。
- **公开数据脱敏**：匿名接口自动剥离 HTTP 目标中的凭据、查询参数与 fragment，隐藏监控在公开列表、汇总和详情接口均返回排除或 `404`。监控名称、分组名与保留路径仍会公开，Agent Token、私有请求头和认证配置永不外泄。

## English

After [deployment and setup](deployment.md#english), manage monitors at `/admin`. The public page `/` is anonymous by default.

### Contents

- [Creating monitors and limits](#creating-monitors-and-limits)
- [Monitor types](#monitor-types)
- [Multi-node probing and consensus](#multi-node-probing-and-consensus)
- [Per-monitor alert policy](#per-monitor-alert-policy)
- [Add-on checks (SSL, domain expiry, DNS)](#add-on-checks-ssl-domain-expiry-dns)
- [Push monitoring](#push-monitoring)
- [Agent hosts and probe sources](#agent-hosts-and-probe-sources)
- [Groups, tags, and alert scope](#groups-tags-and-alert-scope)
- [Public pages, domains, and maintenance](#public-pages-domains-and-maintenance)
- [Status page operations and integrations](#status-page-operations-and-integrations)
- [Account, site icon, and security](#account-site-icon-and-security)
- [Status rules and data redaction](#status-rules-and-data-redaction)

### Creating monitors and limits

Create monitors under `/admin`, then wait for the next cycle or click **Check now** for backend-run active monitors.

- **Worker**: interval `60–86400` s, timeout `1000–60000` ms.
- **Go**: interval `5–86400` s, timeout `100–120000` ms.
- Default interval and timeout prefill new forms only; failure confirmation retries serve as the runtime default and can be overridden per monitor.
- Pausing stops checks and hides the monitor publicly; deleting permanently clears history and events without removing linked Agents.

### Monitor types

#### HTTP

Configure URL, method (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`), expected status codes (`200-299` or `200,301,302`), headers, body, Basic/Bearer auth, JSON or response-header assertions, max latency, and check source.

Cross-origin redirects strip auth and custom headers (keeping only `Accept` and `User-Agent`) and reject body preservation or HTTPS downgrades; supply the final URL directly when auth or a body is required. Use an online Agent source for private-network endpoints when running on Worker.

#### TCP

Target `host:port`. Checks port reachability by default, with optional send/expect payload matching.

#### SSH

Create an **SSH** monitor and enter a hostname, `host:port`, or a bracketed IPv6 address such as `[2001:db8::1]:2222`. The default port is 22. Use the Worker for public targets. For a private target, choose a Go backend that can reach it or an online Agent advertising `probe_ssh`.

The probe verifies the server's Ed25519 host signature during key exchange, then disconnects without logging in. No SSH username, password, or user private key is needed. Get the fingerprint from a trusted source: for example, run `ssh-keygen -l -E sha256 -f /etc/ssh/ssh_host_ed25519_key.pub` on the server and paste the `SHA256:…` value into **SSH host key fingerprint**. Leaving it blank proves only that the peer holds the host key it presented, not that it is the expected server. When rotating the host key, verify the new fingerprint before updating the monitor.

The server must offer `curve25519-sha256`, `ssh-ed25519`, either `aes128-ctr` or `aes256-ctr`, either `hmac-sha2-256` or `hmac-sha2-512`, and no compression.

#### UDP and ICMP Ping

- **Worker**: requires an online Agent advertising `probe_udp` or `probe_icmp`.
- **Go**: runs UDP natively and supports native ICMP when raw-socket privileges pass at startup.
- **UDP custom packet**: `host:port` target with UTF-8 or hex payload (up to 4096 bytes); requires a reply packet.
- **QUIC Version Negotiation**: Create or edit a UDP monitor, enter the QUIC service's `host:port`, and select **QUIC Version Negotiation** under **UDP probe mode**. Go can probe natively. For an Agent source, choose an online Agent that supports QUIC Version Negotiation. A matching reply records round-trip time. This checks whether a QUIC service such as Hysteria 2 or TUIC responds from the selected source; it does not test login or traffic forwarding. The service may rate-limit or omit replies, and network devices may drop them.
- **ICMP**: hostname or IP (Linux Agents need raw-socket privileges; Windows Agents typically require Administrator elevation).

#### Domain expiry (RDAP)

Enter the registered name, such as `example.com`. Worker, Go and Agents advertising `probe_rdap` query the exact name, even without a website. The default is once a day with a 30-day warning. Expiration and registry 404 responses mean DOWN. Near expiry, hold, inactive, redemption, pending deletion, missing dates or an unavailable registry mean WARN. The details include the registrar and status when provided.

The first response with a registrar, status list, and valid expiry date establishes a baseline. Changing registrar or adding or removing a registration status records an event and sends a notification if alerts are enabled, even when the monitor stays UP. Failed or incomplete lookups leave the baseline intact. For multiple nodes, all configured nodes must return matching, complete registration details in the same round. Maintenance, parent suppression, and disabled alerts still allow an event to be recorded; no notification is sent later for that change.

#### DNS, TLS, and WebSocket

Use add-ons to flag issues on a website. Use a standalone check for a separate schedule or alert policy, or for a non-HTTP service. Worker runs DNS and WebSocket natively; standalone TLS on Worker needs an Agent. Go and capable Agents support all three:
- **DNS**: hostname target with system or custom `host:port`/DoH resolver (`A`, `AAAA`, `CNAME`, `MX`, `TXT`, `NS`, substring match).
- **TLS**: `host:port` target with optional SNI and expiry threshold.
- **WebSocket**: `ws://` or `wss://` URL with optional headers, send payload, and expected reply.

**Standalone DNS on Worker:** The default uses the JSON API over HTTPS. Choose **DNS over HTTPS** and enter the full HTTPS resolver URL, such as `https://cloudflare-dns.com/dns-query`, to test a standard DoH endpoint. This uses binary POST without redirects or JSON fallback. You can require the resolver to set the AD flag. UDP, TCP, DoT, DoQ and record-set comparisons require Go.

**Advanced options on a single Go source:** Select HTTP/1.1, HTTP/2 or HTTP/3. The latter two require HTTPS and do not fall back. TLS can require version 1.2 or 1.3, an ALPN value and the SHA-256 fingerprint of the leaf certificate. Pinning does not bypass trust checks; update the pin after renewal. DNS supports UDP, TCP, DoH, DoT and DoQ, exact values, record sets and comparison with another resolver. Explicit DoH does not follow redirects. Requiring AD trusts the encrypted resolver's DNSSEC validation.

#### Service protocols and probe sources

Enter a host or `host:port` (bracket IPv6 literals with ports). Choose a single source or a multi-node check. These protocols do not support add-ons.

- **Native Worker**: SOCKS5, HTTP Proxy, FTP, FTPS, SFTP, POP3, AMQP, LDAP, Memcached, MongoDB. Workers cannot connect to TCP port 25. If the configuration is unsupported, Worker is disabled. Select an online, probe-enabled Agent that supports the protocol. Test and Save stay disabled until a valid source is selected.
- **Native Go and Agents**: all protocols below. On Workers, QUIC, NTP, STUN and SNMP require an online Agent with probing enabled. If a type is unavailable, upgrade the Agent and wait for it to report its capabilities. Agents only connect to public addresses for these checks.
- **Credentials**: select only trusted nodes. Re-enter credentials when adding an Agent that will receive them or changing the destination or SFTP identity. Use a dedicated, restricted SFTP account. Native Worker checks require `curve25519-sha256`, `ssh-ed25519`, `aes128-gcm@openssh.com` and SFTP v3.

| Type | Default port | Success condition |
| --- | --- | --- |
| QUIC | 443/UDP | TLS 1.3 handshake, certificate and ALPN (default `h3`), beyond UDP version negotiation |
| NTP | 123/UDP | Synchronized server within the optional offset limit. Synchronize the probe clock first. |
| STUN | 3478/UDP | Binding success with matching transaction and valid mapped address |
| SOCKS5 | 1080 | Method selected, no tunnel established |
| HTTP Proxy | 8080 | Local `OPTIONS *` returns 2xx with Via or 407 with a proxy challenge; no forwarding |
| FTP / FTPS | 21 / 990 | Greeting and QUIT succeed; FTPS uses implicit TLS |
| SFTP | 22 | Pinned host key, dedicated account and read-only REALPATH of the working directory |
| POP3 | 110 / TLS 995 | Greeting and QUIT succeed |
| AMQP | 5672 / TLS 5671 | AMQP 0-9-1 connection.start |
| LDAP | 389 / TLS 636 | Anonymous LDAPv3 bind; no directory search |
| Memcached | 11211 | Valid version response |
| MongoDB | 27017 | Successful OP_MSG hello |
| SNMP | 161/UDP | Read sysUpTime.0 with a read-only SNMPv2c community on trusted networks only |

##### Verify a local proxy end to end

If Hysteria2, TUIC, or another client already runs alongside the Go backend, use its local SOCKS5 or HTTP proxy to check the forwarding path. The local client handles authentication; Uptime Polaris does not take its credentials.

1. Bind the dedicated client to `127.0.0.1` or `::1` in the same network namespace as the Go backend. Route the health request through the intended upstream and disable direct fallback.
2. Set `POLARIS_PROXY_HEALTH_URL` on the Go backend, such as `https://health.example.com/polaris`. Use an operator-controlled hostname on the default HTTPS port, without credentials, a query string, or a fragment. The endpoint should return HTTP 200 and the body `polaris-ok` directly.
3. Create a single-node **SOCKS5** or **HTTP Proxy** monitor with the client’s loopback address and port. Enable **Check HTTPS through a local client**. The probe verifies the HTTPS certificate and does not follow redirects. With the option off, the monitor checks the proxy protocol only and does not forward traffic.

#### HTTP multi-step chain (`http_chain`)

Supported natively on both Worker and Go, as well as via online Agents advertising `probe_http_chain` (single-node or multi-node consensus), for multi-request flows such as obtaining a token and calling a follow-up endpoint.

- Runs **2–5 sequential HTTP steps** (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`), each with its own expected status (`200-299`, `2xx`, or a single code) and optional keyword assertion.
- **Variable extraction**: extract values from a previous step's JSON dot-path or response header and reference them with `{{var}}` in later URLs, headers, or bodies. Extracted values exist in memory for that single run only, are never persisted, and sensitive variables or auth headers are automatically redacted from errors and test previews.
- Supports per-step timeout (`100–60000` ms), total latency warning ceiling, and manual step-by-step test previews in the form.
- SSL, domain, and DNS add-ons are not supported.

#### Middleware protocols (Redis, PostgreSQL, MySQL, gRPC, SMTP, IMAP, MQTT)

Go runs every protocol below. Worker runs Redis, SMTP, IMAP and MQTT natively. Worker cannot connect to port 25; choose STARTTLS on 587 or TLS on 465. For the other protocols on Worker, select a capable Agent (single-node or multi-node consensus; SSL/domain/DNS add-ons are not supported). Enter a hostname (using the default port) or `host:port`:

| Protocol | Default plain port | Default TLS / STARTTLS port | Optional settings |
| --- | --- | --- | --- |
| **Redis** | `6379` | TLS `6379` | Username, password, TLS, SNI |
| **PostgreSQL** | `5432` | TLS `5432` | User, database, TLS, SNI |
| **MySQL** | `3306` | TLS `3306` | TLS, SNI |
| **gRPC Health Check** | `50051` | TLS `443` | Service name (blank for default), TLS, SNI |
| **SMTP** | `25` | STARTTLS `587` / TLS `465` | TLS or STARTTLS (mutually exclusive), SNI |
| **IMAP** | `143` | STARTTLS `143` / TLS `993` | TLS or STARTTLS (mutually exclusive), SNI |
| **MQTT** | `1883` | TLS `8883` | Client ID, username, password (requires username), TLS, SNI |

Custom SNI (`serverName`) and latency warning thresholds are supported. Saved passwords are never echoed back and are automatically redacted from public endpoints and error messages.

#### AI models

Managed on the dedicated **AI monitoring** page; see [AI monitoring](ai-monitoring.md#english).

### Multi-node probing and consensus

HTTP, HTTP chain, TCP, SSH, RDAP, UDP, ICMP, DNS, TLS, WebSocket, service checks and middleware checks can bind **2–8 probe nodes** (mixing the primary backend node and capable online Agents; non-native protocols and multi-node UDP/ICMP require capable Agents). Proxy forwarding tests and advanced transport settings require a single native node:

- **Consensus strategies**: **Majority** (over half of valid nodes fail), **All down** (every valid node fails), or **Any down** (at least one valid node fails).
- **Agent-offline isolation**: offline, disabled, or expired Agents are excluded from voting. If all nodes are unavailable, the monitor stays `PENDING` instead of firing a false outage alert.
- Monitor detail pages show per-node and per-region status alongside latency comparison charts.

### Per-monitor alert policy

Each monitor can override alert behavior under **Alert rules** in the editor (leave blank to use defaults):

- **Consecutive failures to alert**: `1–10` (active probes inherit global retries when blank; Push and Agent default to `1`).
- **Consecutive successes to recover**: `1–10` (defaults to `1`).
- **Ongoing outage reminder**: off by default; supports 15m / 30m / 1h / 6h / 24h presets or custom seconds (`1–604800`, up to 7 days) to resend alerts while a monitor stays down.
- **Parent monitor dependency**: select an upstream monitor (automatically excluding itself and cycle-forming descendants). Alerts are suppressed while the parent is down to prevent alert storms, and re-sent if the child is still down after the parent recovers.

### Add-on checks (SSL, domain expiry, DNS)

Attachable to HTTP/TCP on Worker (and also UDP/TLS/WebSocket on Go). Add-ons run alongside the primary check without adding to primary latency. Set certificate and domain warnings independently (1–365 days). With thresholds of 7 and 30 days and 20 days remaining on both, only the domain warns. Standalone TLS does not repeat the certificate check as an add-on.

- **SSL**: default 14-day warning (`1–365`). Worker queries public CT logs without verifying trust chains or live handshakes; Go and Agents perform a daily TLS handshake verifying chain, expiry, and hostname.
- **Domain expiry**: queries public registration expiration dates.
- **DNS**: `A`, `AAAA`, `CNAME`, `MX`, `TXT`, `NS` with substring match (`https://cloudflare-dns.com/dns-query` default on Worker/Agent; system resolver default on Go).

### Push monitoring

For cron jobs, backups, and outbound-only hosts. Save a Push monitor to obtain its reporting URL and `PUSH_TOKEN`:

```sh
curl --fail-with-body -X POST \
  'https://status.example.com/api/public/push/MONITOR_ID' \
  -H "Authorization: Bearer $PUSH_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"status":1,"message":"backup-ok"}'
```

`status` accepts `1` (up, default), `0` (down), or `2` (warning); optional `message` allows up to 200 Unicode characters. Missed deadlines mark the monitor `DOWN`. Push does not measure latency.

### Agent hosts and probe sources

After installing `polaris-agent` ([Agent guide](agents.md#english)):
- Add an **Agent** monitor for uptime and resource rules (CPU/memory/disk % and unnormalized 1-minute load with duration and recovery hysteresis).
- Configure per-host billing & expiry reminders, monthly traffic quotas, and outbound latency checks; see [Agent guide](agents.md#host-overview-billing-quotas-and-outbound-latency).
- Pick the Agent as **Check source** on a supported active monitor to probe internal networks or join multi-node consensus checks.

### Groups, tags, and alert scope

Groups organize status pages and notification scope; tags classify items. Enabling the machine page adds agent and common groups. **Deleting a group moves members to ungrouped and removes channel scope links—if a channel's group list becomes empty, it switches to matching all monitors.**

### Public pages, domains, and maintenance

Agent machines and host monitors stay private until their first report. Push monitors stay private until a valid heartbeat or an existing observation, and AI models until their first actual scheduled check. Once ready, enabled resources marked public appear automatically. Active network monitors are unaffected. When pausing an Agent, also pause its linked host monitors to prevent planned downtime from appearing as an outage.

- `/` (monitors, always on), `/servers` & `/server/:id` (machines, opt-in), `/ai` (AI models, opt-in).
- Configure DNS and backend domain bindings before mapping hostnames (host only, no scheme/port/path) in Presentation settings (domain mappings take effect once the machine or AI page is enabled). Admin sessions are per domain.
- Public machine pages support search, filters, map view, 2–4 machine comparison, and CSV export. See [Themes](themes.md#english) for customization.
- Enable manual or UTC `once`/`weekly` maintenance schedules under **Settings → Maintenance**. Public routes display the maintenance page while checks, Agent reports, and `/admin` continue and automatic alerts pause.

### Status page operations and integrations

#### SVG status badges

Embeddable badges for READMEs and dashboards (`:numId` is the monitor's public numeric ID):

- Global status: `https://status.example.com/api/public/badge/status.svg`
- Single monitor: `https://status.example.com/api/public/badge/monitors/:numId.svg`

Optional query parameters: `metric=status|uptime` (default `status`), `style=flat|flat-square` (default `flat`), and `label=<text>` (up to 80 characters).

#### Prometheus metrics (`/metrics`)

Enable `metrics.enabled` under **Settings** and configure a read-only Bearer token (`metrics.token`, 16–256 printable ASCII characters; the admin token is also accepted). `GET /metrics` exports monitor status/latency/uptime (`polaris_monitor_*`), online Agent resources (`polaris_agent_*`), and AI model status/latency/uptime (`polaris_ai_model_*`).

Example `scrape_configs`:

```yaml
scrape_configs:
  - job_name: uptime-polaris
    scheme: https
    metrics_path: /metrics
    authorization:
      type: Bearer
      credentials: "<your-readonly-metrics-token>"
    static_configs:
      - targets: ["status.example.com"]
```

#### Manual incidents

Publish and manage incidents under `/admin` with status (`investigating`, `identified`, `monitoring`, `resolved`), impact (`none`, `minor`, `major`, `critical`), affected monitors, visibility, and timeline updates. Public incidents appear on the status page.

#### Public RSS and Atom feeds

Subscribe to public incidents and timeline updates via:

- RSS 2.0: `https://status.example.com/api/public/feed.rss`
- Atom: `https://status.example.com/api/public/feed.atom`

### Account, site icon, and security

- **Site icon**: upload an icon (up to 256 KB) under **Settings → Site**, overriding the path setting.
- **Public Agent interfaces & mounts**: under **Settings → Site**, **Show Agent network interfaces and disk mounts publicly** defaults to off to avoid exposing interface names (`tailscale0`, `docker0`) or mount paths on monitor detail pages (`/monitor/:id`, without affecting `/servers`); enable only on private or access-controlled instances.
- **Account**: update username (`2–32` lowercase letters, digits, or `._-`), password (invalidates other sessions), and avatar (`PNG`/`JPEG`/`WebP`, up to 5 MB) under **Settings → Account**.
- **Security**: adjust session TTL, login throttling, and `Allow remote Agent commands` under **Settings → Security**. See [Troubleshooting](troubleshooting.md#english) for lost passwords.

### Status rules and data redaction

- `UP`, `DOWN`, `WARN`, `PENDING`, and Paused (excluded from SLA). Availability counts observed minutes only (`WARN` and `PENDING` count as available); always read coverage alongside availability.
- Public endpoints strip HTTP URL credentials, query strings, and fragments, exclude hidden monitors (`404`), and never expose Agent tokens, private headers, or auth settings. Keep secrets out of names and URL paths.
