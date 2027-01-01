# Agent 手册

[English](#english)

`polaris-agent` 是 Uptime Polaris 的主机探针，日常短命令为 `pa`，两者操作同一套程序、配置与服务。

## 目录

- [安装与首次上报](#安装与首次上报)
- [安装模式](#安装模式)
- [服务管理](#服务管理)
- [全局命令修复](#全局命令修复)
- [本地配置](#本地配置)
- [远程配置与指令](#远程配置与指令)
- [更新、回滚与卸载](#更新回滚与卸载)
- [主机扩展指标、账单配额与出向延迟](#主机扩展指标账单配额与出向延迟)
- [指标与连通说明](#指标与连通说明)

## 安装与首次上报

首次指标上报前，机器及其 Agent 主机监控仅在后台可见，状态为等待首次上报。完成上报后，已启用且设为公开的资源自动显示在公开页。停用机器时，若有关联的运行中主机监控，确认窗口默认勾选同时暂停；取消勾选则这些监控仍运行，可能显示为离线故障。重新启用机器不会自动恢复已暂停的监控。

1. 在后台 **设置 → 展示设置** 开启机器展示页（如未开启），进入 **Agent 管理** 新建机器。
2. 在正式访问域名下复制对应平台的安装命令并在目标机器执行（系统级安装需管理员权限）。
3. 运行 `pa status` 确认状态，回到控制台查看首次上报。

**提示**：在控制台登记机器后，还需在监控页面新建 **Agent 主机** 监控才会统计在线率与触发资源告警，或在主动监控（支持 HTTP、HTTP 链路、TCP、SSH、RDAP、UDP、ICMP、DNS、TLS、WebSocket 及 Redis/PostgreSQL/MySQL/gRPC/SMTP/IMAP/MQTT，以及[服务协议检查](usage.md#服务协议与探测来源)）中将其选为“检查来源”（支持单节点，或在多节点联合拨测中绑定 2–8 个节点参与共识判定）。删除监控不会删除机器与历史采样。

使用 SSH 或 RDAP 时，请选择分别上报 `probe_ssh` 或 `probe_rdap` 能力的在线 Agent。若缺少对应能力，请升级 Agent 并等待下一次上报。

[子路径部署](deployment.md#子路径部署)时，安装命令会自动填入完整端点，例如 `https://status.example.com/polaris/api/public/agent`。手动配置 `endpoint` 时也要保留 `/api/public/agent`，不能只填 `/polaris/`。

Linux / macOS 系统安装示例：

```sh
curl -fsSL 'https://raw.githubusercontent.com/XingLingQAQ/Polaris-Agent/main/install.sh' | sh -s -- --endpoint 'https://status.example.com' --token 'TOKEN' --mode 'system'
```

Windows PowerShell 示例：

```powershell
& ([scriptblock]::Create((irm 'https://raw.githubusercontent.com/XingLingQAQ/Polaris-Agent/main/install.ps1'))) -Endpoint 'https://status.example.com' -Token 'TOKEN'
```

目标机器需能访问 `raw.githubusercontent.com` 和 GitHub Releases（自动/手动更新另需访问 GitHub API）。每台机器使用独立 Token；安装命令含凭据，切勿公开分享或截图。

## 安装模式

| 模式 | 适用平台 | 说明 |
| --- | --- | --- |
| `system` | Linux、macOS、Windows | 系统级服务（systemd/OpenRC/launchd/管理员计划任务） |
| `user` | Linux、macOS、Windows | 当前用户服务（Linux 需 `systemd --user`；macOS 注销后停止） |
| `manual` | Linux、macOS、Windows | 仅准备程序与配置，手动前台运行 |
| `docker` | Linux（Compose v2） | 生成并启动 Compose 容器（默认仅采集容器资源视图） |

默认安装目录：POSIX `system` 为 `/usr/local/lib/polaris-agent`，`user` 为 `~/.local/lib/polaris-agent`，Windows 位于 ProgramData 或 LocalAppData。请勿删除配置同目录的 `install.json`。

## 服务管理

```sh
pa status            # 查看服务状态
pa start             # 启动服务
pa stop              # 停止服务
pa restart           # 重启服务（支持 --dry-run 预览）
pa logs              # 查看最后 50 行日志
pa logs -f           # 实时跟踪日志
pa logs -n 200       # 查看指定行数（1–10000）
```

系统级安装可能需要管理员权限（如 `sudo pa restart`）。手动模式无服务管理器时使用前台启动（勿在服务运行中重复启动）：

```sh
polaris-agent run --config /path/to/config.json
```

## 全局命令修复

若终端提示找不到 `pa`，先重开终端刷新 `PATH`；仍不可用时用安装路径下的二进制检查或重注册：

```sh
/path/to/polaris-agent command status --config /path/to/config.json
/path/to/polaris-agent command register --scope user --config /path/to/config.json
```

可用参数：`--scope user|system`、`--directory PATH`、`--no-path`、`--dry-run`。`command unregister` 仅移除命令包装器，不会卸载 Agent。

## 本地配置

配置优先级：**CLI 参数 > `POLARIS_AGENT_*` 环境变量 > JSON 配置文件**。

```json
{
  "endpoint": "https://status.example.com",
  "token": "replace-with-machine-token",
  "sample_interval": 5,
  "report_interval": 60,
  "include_nics": [],
  "exclude_nics": ["lo"],
  "include_mounts": [],
  "exclude_mounts": [],
  "auto_update": false,
  "insecure": false
}
```

| 字段 | 默认值 / 用途 | CLI / 环境变量 |
| --- | --- | --- |
| `endpoint` | 站点 origin 或 Agent 端点（必填） | `--endpoint` / `POLARIS_AGENT_ENDPOINT` |
| `token` | 机器凭据（必填） | `--token` / `POLARIS_AGENT_TOKEN` |
| `sample_interval` | `5` 秒 | `--sample-interval` / `POLARIS_AGENT_SAMPLE_INTERVAL` |
| `report_interval` | `60` 秒（未显式指定时自适应：Go 按采样实时上报，Worker 60 秒） | `--report-interval` / `POLARIS_AGENT_REPORT_INTERVAL` |
| `include_nics` / `exclude_nics` | 网卡过滤（JSON 数组；CLI/环境逗号分隔） | `--include-nics` 等 / `POLARIS_AGENT_*` |
| `include_mounts` / `exclude_mounts` | 挂载点过滤 | `--include-mounts` 等 / `POLARIS_AGENT_*` |
| `auto_update` | `false`（托管安装可用） | `--auto-update=true` / `POLARIS_AGENT_AUTO_UPDATE` |
| `insecure` | `false`（跳过上报与控制连接证书校验，仅限排查） | `--insecure=true` / `POLARIS_AGENT_INSECURE` |
| `log_file` | 可选日志路径 | `--log-file` |

须满足 `1 <= sample_interval <= report_interval <= 1800`。请保留安装器写入的元数据字段，切勿手改或填入未定义字段。

## 远程配置与指令

需先在控制台开启 **设置 → 安全 → 允许远程 Agent 指令**，且机器在线。

- **远程同步**：支持同步采样/上报间隔、4 组过滤列表（每组 ≤32 项）及 `auto_update`。若主机通过 CLI 参数或环境变量显式覆盖了配置，远程修改会因冲突被拒，需先修改本地启动参数并重启。
- **远程指令**：支持 `re_report`（立即上报）、`restart`（重启）和 `upgrade`（升级）。`restart` 与 `upgrade` 仅限托管安装可用，不支持执行任意 Shell 命令。

## 更新、回滚与卸载

- **控制台更新**：点击“检查更新”仅拉取版本列表（无需机器在线）；有新版本时可在机器在线且开启远程指令后点击“升级”。
- **本地命令**：

```sh
pa update     # 下载校验并升级到最新稳定版
pa rollback   # 回退到本机保留的上一版二进制（不回滚服务端数据）
```

Docker 部署需重建容器升级，不支持就地更新。`run`、`update`、`rollback` 不支持 `--dry-run`。

**卸载**：

```sh
pa uninstall             # 系统安装需提权（sudo / 管理员 PowerShell）；支持 --dry-run 与 --yes
```

Docker 部署请在宿主机执行 `docker compose down`。也可使用原安装脚本带 `--uninstall` / `-Uninstall`（保持与安装时相同的权限、模式和目录）卸载。卸载本机程序不会自动删除控制台条目。

## 主机扩展指标、账单配额与出向延迟

- **主机概览与扩展指标**：当探针检测到公网 IPv4 / IPv6 出口时，公开机器页（`/servers`）与后台展示 `V4` / `V6` / `V4+V6` 双栈标识，并提供列表、卡片、看板与地图视图查看 CPU、内存、磁盘、实时网速、硬件与容器摘要。
- **账单与月流量配额**：
  - 在 **Agent 管理** 编辑机器时可记录账单周期（月付、季付、半年付、年付、多年付或一次性）、金额与币种（如 USD、CNY、EUR 等）及到期日期，列表与详情页显示续费倒计时，临近到期时可触发提醒。
  - 支持按主机配置月度流量上限与每月重置日，可选 **仅入站**、**仅出站** 或 **双向合计** 三种统计口径，实时展示已用占比并在达到预警/超额阈值时触发告警。
- **出向延迟探测**：
  - 在后台 **设置** 的全局出向延迟预设模板库中，可统一维护常用的 TCP / ICMP 探测目标（例如三网骨干节点或核心业务入口）；
  - 在机器编辑抽屉中套用预设或添加自定义目标。打开 **拨测节点** 开关并保存后才会采集新样本；关闭时，机器卡片和详情页会标明探测已暂停，并保留历史。
  - 新目标默认只绑定当前主机。要让新成员自动继承，清空 **指定主机** 并选择 **指定分组**。同时选择主机和分组时，两者都会执行；**排除主机** 优先。打开 **全部主机** 可覆盖整个机群。
  - 对共享目标使用 **排除本机** 或 **恢复本机**，不会改变其他机器的绑定。打开 **管理全部目标** 可调整未分配给当前主机的目标，也可删除共享目标。编辑共享目标会影响所有绑定主机。
  - 机器卡片的丢包率使用当前端点最近最多 20 个样本，状态方格最多显示最近 6 次。修改协议、主机或端口会开始一段新统计，不会删除历史样本；改名不会重置统计。

## 指标与连通说明

- **指标语义**：Windows 负载为平滑处理器队列长度，与 Linux/macOS 系统平均负载不可直接横向对比；无权限或平台不支持的指标显示 `—`。
- **缓存与重传**：Agent 优先走 WebSocket 上报，受限时回退 HTTP；短时断网数据会暂存内存并在重连后补传，长时间断网或异常退出可能丢失未确认样本。
- **地区探测**：启动时绕过 HTTP 环境代理通过真实出口网卡探测公网 IP 与地区（Windows 排除常见隧道虚拟网卡），上报连接本身仍尊重环境代理。
- **失联阈值**：`上报间隔 × 3`（限制在 `30–3600` 秒内；默认 60 秒上报时约 180 秒失联）。
- **多节点联合拨测**：多个在线且开启探测的 Agent 可与后端主节点共同绑定到同一条主动监控（2–8 个节点），按多数派、全挂或任一挂策略判定状态。Agent 失联、停用或样本过期时会自动排除出本轮共识计票；所有节点均不可用时状态保持待定，不会误报为目标故障。详情见[使用手册](usage.md#多节点联合拨测与共识判定)。

## English

`polaris-agent` is the host agent for Uptime Polaris, with `pa` as its short command. Both operate the same binary, config, and service.

### Install and first report

Before the first metrics report, the machine and its Agent host monitors remain visible only in the console, waiting for a report. Enabled resources marked public appear automatically afterward. Pausing a machine with active linked host monitors opens a confirmation with “also pause” selected by default. Deselecting it leaves those monitors running and may show offline failures. Re-enabling the machine does not automatically resume paused monitors.

1. Enable the machine page under **Settings → Presentation**, then add a machine under **Agent management**.
2. Copy the platform install command from your production origin and run it on the target host (elevated for `system` mode).
3. Run `pa status` and confirm the first report in `/admin`.

For a [subpath deployment](deployment.md#deploy-under-a-subpath), the console supplies the full endpoint, e.g. `https://status.example.com/polaris/api/public/agent`. When setting `endpoint` manually, include `/api/public/agent` rather than stopping at `/polaris/`.

Adding a machine registers credentials only—create an **Agent** monitor for uptime and resource alerts, or select the machine as **Check source** on a supported active monitor (HTTP, HTTP chain, TCP, SSH, RDAP, UDP, ICMP, DNS, TLS, WebSocket, Redis, PostgreSQL, MySQL, gRPC, SMTP, IMAP, MQTT and [service checks](usage.md#service-protocols-and-probe-sources)) as a single source or within a 2–8 node multi-probe consensus check.

For SSH or RDAP, select an online Agent reporting `probe_ssh` or `probe_rdap` respectively. If the capability is missing, update the Agent and wait for its next report.

Linux / macOS:

```sh
curl -fsSL 'https://raw.githubusercontent.com/XingLingQAQ/Polaris-Agent/main/install.sh' | sh -s -- --endpoint 'https://status.example.com' --token 'TOKEN' --mode 'system'
```

Windows PowerShell:

```powershell
& ([scriptblock]::Create((irm 'https://raw.githubusercontent.com/XingLingQAQ/Polaris-Agent/main/install.ps1'))) -Endpoint 'https://status.example.com' -Token 'TOKEN'
```

Hosts need access to `raw.githubusercontent.com` and GitHub Releases (plus GitHub API for updates). Use one token per machine and keep install commands private.

### Installation modes

- `system`: system service (`systemd`/OpenRC/`launchd`/elevated Windows Task Scheduler).
- `user`: user service (`systemd --user` on Linux; stops at logout on macOS).
- `manual`: prepares binary and config for foreground runs (`polaris-agent run --config ...`).
- `docker`: Linux Compose v2 deployment (reports container view unless host resources are mounted).

Do not delete `install.json` next to your configuration file.

### Service management & global command

```sh
pa status            # show service status
pa start             # start the service
pa stop              # stop the service
pa restart           # restart the service (--dry-run previews)
pa logs              # last 50 log lines
pa logs -f           # follow logs
pa logs -n 200       # print a given number of lines (1–10000)
```

If `pa` is missing from `PATH`, reopen the shell or run `/path/to/polaris-agent command status --config ...` and `command register --scope user --config ...`. `command unregister` removes only the wrapper.

### Local configuration

Precedence: **CLI flags > `POLARIS_AGENT_*` env vars > JSON file**.

Key fields: `endpoint`, `token`, `sample_interval` (default `5`), `report_interval` (default `60`; adapts to Go per-sample or Worker `60` s unless explicit), `include_nics`/`exclude_nics`, `include_mounts`/`exclude_mounts`, `auto_update` (`false`), `insecure` (`false`, reporting/control TLS skip for troubleshooting only), `log_file`. Constraints: `1 <= sample_interval <= report_interval <= 1800`.

### Remote configuration and commands

Requires **Settings → Security → Allow remote Agent commands** enabled and an online Agent.

- Syncs intervals, NIC/mount filters, and `auto_update` (CLI/env overrides on the host reject conflicting remote updates).
- Supported commands: `re_report`, `restart`, and `upgrade` (`restart`/`upgrade` require a supervised install; arbitrary shell commands are not supported).

### Update, rollback, and uninstall

- `pa update` (GitHub HTTPS download + SHA-256 verify) and `pa rollback` (restores previous local binary only). Docker updates by rebuilding the container.
- `pa uninstall` (elevated for `system`; supports `--dry-run` and `--yes`), or `install.sh --uninstall` / `install.ps1 -Uninstall` with the same scope/directory. Use `docker compose down` for Docker installs.

### Host overview, billing quotas, and outbound latency

- **Host overview and extended telemetry**: when the agent detects public IPv4 and/or IPv6 egress, `/servers` and `/admin` display `V4`, `V6`, or `V4+V6` dual-stack indicators alongside list, card, board, and map views covering CPU, memory, disk, live network throughput, hardware, and container summaries.
- **Billing and monthly traffic quotas**:
  - In **Agent management**, record each host's billing cycle, price, currency (such as USD, CNY, EUR), and expiration date to track renewal countdowns and receive upcoming-expiry reminders.
  - Configure a monthly data allowance, reset day, and accounting mode (**inbound only**, **outbound only**, or **bidirectional total**) per host, with live usage bars and threshold alerts.
- **Outbound latency checks**: apply a TCP or ICMP preset from **Settings**, or add a custom target in the machine editor. Enable probing and save to collect new samples. When probing is off, machine cards and detail pages show that probing is paused and keep the historical readings.
  - New targets default to this agent. To follow group membership, clear **Selected agents** and choose **Groups**. Selecting both includes individual agents and group members. **All agents** covers the entire fleet. Exclusions always take priority.
  - Use **Exclude here** or **Restore here** to change only this agent. **Manage all targets** shows unassigned targets and allows shared targets to be deleted. Editing a shared target affects all assigned agents.
- Machine cards calculate packet loss from up to 20 recent samples for the current endpoint and display up to six recent results in the status strip. Changing the protocol, host, or port starts a fresh series without deleting older samples. Renaming the target keeps the current series.

### Metrics & connectivity

- Windows load (processor queue length) is not directly comparable to Unix load averages; unavailable metrics show `—`.
- Prefers WebSocket with HTTP fallback and short-term in-memory buffering on disconnects.
- Region discovery bypasses HTTP env proxies (ignoring virtual tunnels on Windows) while reporting traffic honors configured proxies.
- Offline timeout is `3 × report_interval` clamped to `30–3600` s (~180 s default).
- **Multi-node consensus probing**: 2–8 nodes (combining online Agents and the primary backend node) can be assigned to one active monitor with majority, all-down, or any-down consensus. Offline, disabled, or expired Agents are excluded from voting; if no node is available, the monitor stays pending rather than firing a false outage alert. See [Usage](usage.md#multi-node-probing-and-consensus).
