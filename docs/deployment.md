# 部署指南

[English](#english)

本文说明如何部署 Uptime Polaris 的 Cloudflare Worker 后端。自有服务器或 Docker 部署见 [Go 后端说明](../backends/go/README.md)。

## 目录

- [Fork 部署（推荐）](#fork-部署推荐)
- [一键按钮部署](#一键按钮部署)
- [手动 CLI 部署](#手动-cli-部署)
- [域名与反向代理](#域名与反向代理)
- [子路径部署](#子路径部署)
- [PostgreSQL 连接要求](#postgresql-连接要求)
- [从 D1 迁移到 PostgreSQL](#从-d1-迁移到-postgresql)

## Fork 部署（推荐）

1. Fork 本仓库到你的 GitHub 账号。
2. 在 Cloudflare 控制台打开 **Workers & Pages → Create application → GitHub**，选择该仓库：
   - 构建命令：`npm run build`
   - 部署命令：`npm run deploy`
3. 部署完成后访问站点进入 `/setup`，按提示在 Worker 设置中添加绑定与密钥：
   - **`CONFIG`（KV，必需）**：在 **Settings → Bindings** 添加，用于保存配置与设置。
   - **`UPTIME`（Analytics Engine，必需）**：先在账号内开启 Analytics Engine，再添加名为 `UPTIME` 的数据集绑定。
   - **`ADMIN_TOKEN`（Secret，必需）**：在 **Settings → Variables and Secrets** 添加长随机字符串。
   - **`DB`（D1，可选）**：需要使用 D1 时绑定；不绑定时默认使用 PostgreSQL。
   - **`THEMES`（R2，可选）**：安装第三方主题时需要，可稍后补充。
4. 在 Cloudflare 保存并部署后，回到 `/setup` 点击“重新检查”，通过后完成数据库配置与管理员创建。

**多账号构建提示**：若 Workers Builds 使用的 `CLOUDFLARE_API_TOKEN` 可访问多个账号，请在构建变量中设置 `CLOUDFLARE_ACCOUNT_ID`，以便 `npm run deploy` 保留你在控制台绑定的资源。后续升级直接在 GitHub 点击 **Sync fork** 即可自动重新部署。

## 一键按钮部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/XingLingQAQ/UptimePolaris)

一键按钮会新建独立仓库（非 Fork，后续无法通过 Sync fork 同步上游）：

1. 点击按钮并连接 Cloudflare 与 GitHub，确认账号、仓库名与 Worker 名不与现有服务冲突。
2. 保持构建命令 `npm run build`、部署命令 `npm run deploy`，按提示填入随机 `ADMIN_TOKEN`。
3. 部署后打开站点，按 [Fork 部署](#fork-部署推荐) 中的说明绑定 `CONFIG`、`UPTIME` 等资源并完成 `/setup`。

## 手动 CLI 部署

本地需准备 Node.js 24 与 npm，并在仓库根目录安装依赖：

```sh
npm ci && npm --prefix frontend ci
```

手动部署使用两份独立配置（与根目录 `wrangler.jsonc` 无关；直接跑 `npx wrangler` 时 JSONC 优先级更高）：
- `backends/worker/cloudflare.config.ts`：CF CLI 部署配置。
- `backends/worker/wrangler.toml`：D1 数据库与用户管理 CLI 配置。

### 创建资源与部署

```sh
npx cf auth login
npx cf d1 create --name uptime-polaris               # 使用 D1 时执行
npx cf r2 buckets create --name uptime-polaris-themes # 使用第三方主题时执行
```

1. 在 `cloudflare.config.ts` 和 `wrangler.toml` 中填入对应的 `CONFIG` KV ID、`UPTIME` 数据集及可选资源（仅用 PostgreSQL 时删掉 `DB` 绑定并设 `DATABASE_TYPE = "postgres"`）。勿修改绑定变量名。
2. 在 `.secrets/production.json`（已 gitignore）中配置随机密钥：

```json
{
  "ADMIN_TOKEN": "replace-with-a-long-random-secret"
}
```

3. 执行部署；使用 D1 时先初始化表结构：

```sh
npm run deploy -- --secrets-file .secrets/production.json
npx wrangler login && npm run db:init
```

## 域名与反向代理

在 Worker 设置中绑定自定义域名即可直接提供服务。若前端套用反向代理：
- 保留原始 `Host` 请求头；
- 为 `/api/public/agent/*` 放行 WebSocket；
- 勿将 `/api/*` 重写为 HTML 页面。

更换域名后，需在已安装的各台 Agent 中更新 `endpoint` 并重启服务。

## 子路径部署

要让 Uptime Polaris 和其他应用共用域名，例如访问 `https://status.example.com/polaris/`，请把 `POLARIS_BASE_PATH` 设为 `/polaris/`。同一份前端即可使用，无需重新构建。留空或设为 `/` 则部署在根路径。

- **Go**：启动时加 `--base-path /polaris`，或设置上述环境变量后重启。Docker 使用 `-e POLARIS_BASE_PATH=/polaris`；使用随附的 Compose 时，在 `.env` 中设置该变量并同时更新应用和更新器。
- **Cloudflare Workers**：在 Workers Builds 的构建变量中设置 `POLARIS_BASE_PATH`，然后重新部署。手动使用 `npm run deploy` 时，在执行命令的环境中设置该变量。若直接用 Wrangler，在 `[vars]` 中设置该变量，并将 `[assets]` 的 `run_worker_first` 改为 `true`。只改运行时变量而不更新路由，刷新后台时可能加载错误的首页。与其他应用共用域名时，仅把对应的子路径路由交给此 Worker。

支持 `/ops/polaris/` 等多级路径，末尾的斜杠可省略。每段可用英文字母、数字、`-`、`_` 和非首位的 `.`，不能使用独立的 `agent` 或 `push` 段。前缀对所有展示域名生效。Cookie 的路径为 `/polaris/`，同一域名下只部署互相信任的应用。

**Nginx 示例**：在 `http` 中用 `map $http_upgrade $connection_upgrade { default upgrade; '' close; }` 定义连接变量，在 HTTPS 站点的 `server` 中加入以下配置。`proxy_pass` 的端口后**不要加斜杠**，让后端收到完整的 `/polaris/...`。不需要 `proxy_redirect` 或前端页面回退。仅当 Go 后端只允许可信代理访问时才启用 `--trust-proxy`。

```nginx
location = /polaris { return 308 /polaris/$is_args$args; }
location ^~ /polaris/ {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
}
```

首次访问 `/polaris/setup`，完成后打开 `/polaris/admin`。从根路径迁移时，重新登录，更新已有 Agent 的 `endpoint` 为 `https://status.example.com/polaris/api/public/agent` 并重启 Agent。同步更新 Push 上报、API 脚本、徽章、订阅和 Prometheus 抓取地址。Go 的健康检查改为 `/polaris/api/public/health`。

## PostgreSQL 连接要求

```text
postgresql://user:password@db.example.com:5432/polaris?sslmode=verify-full
```

- 使用 `postgres://` 或 `postgresql://`，包含用户名、非空密码、公网可达主机和库名（密码中的 `@`、`:`、`/`、`?`、`#` 等字符须做 URL 编码）。
- 查询参数仅支持 `sslmode`（`verify-full` 或 `require`，省略时默认 `verify-full`）。
- 已有空库可在 `/setup` 直接填写并自动建表；已有历史数据库缺少迁移时，在终端设置 `DATABASE_URL` 并执行 `npm run db:migrate:postgres`。

## 从 D1 迁移到 PostgreSQL

后台 **设置 → 迁移到 PostgreSQL** 支持一次性复制 D1 业务表到空 PostgreSQL 库（单表上限 5,000 行、合计 10,000 行，不含 R2 主题和历史曲线）：

1. **备份并准备目标库**：准备专用的空 PostgreSQL 库，迁移期间禁止其他进程写入。
2. **停止源库写入**：暂停定时检查、Push、Agent 上报与后台变更，直到切换完成。
3. **检查并复制**：在设置页填入目标连接串，点击“检查数据库”确认后开始复制（若超时或断线，重试前务必先确认目标库事务是否已提交）。
4. **切换配置**：在 Worker 设置 `DATABASE_TYPE=postgres` 和 `DATABASE_URL` Secret；若 `CONFIG` KV 中存在 `database` 键，先备份后删除，防止旧的 D1 选择覆盖变量。
5. **恢复服务**：部署生效后验证数据与连通性，再恢复监控检查与流量。

## English

This guide covers deploying Uptime Polaris on Cloudflare Workers. For server or Docker hosting, see the [Go backend guide](../backends/go/README.md#english).

### Contents

- [Deploy a fork (recommended)](#deploy-a-fork-recommended)
- [Deploy with the Cloudflare button](#deploy-with-the-cloudflare-button)
- [Manual CLI deployment](#manual-cli-deployment)
- [Custom domains and reverse proxies](#custom-domains-and-reverse-proxies)
- [Deploy under a subpath](#deploy-under-a-subpath)
- [PostgreSQL connection requirements](#postgresql-connection-requirements)
- [Migrate from D1 to PostgreSQL](#migrate-from-d1-to-postgresql)

### Deploy a fork (recommended)

1. Fork this repository to your GitHub account.
2. In Cloudflare **Workers & Pages → Create application → GitHub**, select your fork:
   - Build command: `npm run build`
   - Deploy command: `npm run deploy`
3. Open `/setup` after the first deploy and add the missing Worker bindings/secrets:
   - **`CONFIG` (KV, required)**: under **Settings → Bindings**, stores configuration and settings.
   - **`UPTIME` (Analytics Engine, required)**: enable Analytics Engine on your account, then add the `UPTIME` dataset binding.
   - **`ADMIN_TOKEN` (Secret, required)**: under **Settings → Variables and Secrets**, set a long random string.
   - **`DB` (D1, optional)**: bind a D1 database if desired; otherwise PostgreSQL is used.
   - **`THEMES` (R2, optional)**: required only for third-party themes.
4. Save and redeploy in Cloudflare, click **Re-check** on `/setup`, then complete database and admin setup.

If `CLOUDFLARE_API_TOKEN` spans multiple accounts during Workers Builds, set `CLOUDFLARE_ACCOUNT_ID` in build variables so `npm run deploy` preserves your dashboard bindings. Upgrade forks via **Sync fork** on GitHub.

### Deploy with the Cloudflare button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/XingLingQAQ/UptimePolaris)

The button creates a standalone repository (not a fork, so **Sync fork** is unavailable):

1. Authorize Cloudflare and GitHub and pick a unique Worker name.
2. Keep `npm run build` / `npm run deploy` and supply a random `ADMIN_TOKEN`.
3. Add `CONFIG`, `UPTIME`, and optional bindings as described in [Deploy a fork](#deploy-a-fork-recommended), then finish `/setup`.

### Manual CLI deployment

Requires Node.js 24 and npm (`npm ci && npm --prefix frontend ci`). Edit `backends/worker/cloudflare.config.ts` (CF CLI) and `backends/worker/wrangler.toml` (D1/user CLI tools)—separate from root `wrangler.jsonc`.

```sh
npx cf auth login
npx cf d1 create --name uptime-polaris               # Optional: for D1
npx cf r2 buckets create --name uptime-polaris-themes # Optional: for themes
```

1. Fill in `CONFIG` KV ID, `UPTIME` dataset, and optional resources in both config files without renaming binding keys (for PostgreSQL only, remove `DB` and set `DATABASE_TYPE = "postgres"`).
2. Create gitignored `.secrets/production.json` with `{"ADMIN_TOKEN": "..."}`.
3. Deploy and (if using D1) initialize schema:

```sh
npm run deploy -- --secrets-file .secrets/production.json
npx wrangler login && npm run db:init
```

### Custom domains and reverse proxies

Bind your production domain in Worker settings. If fronting with a reverse proxy, preserve `Host`, allow WebSocket upgrades on `/api/public/agent/*`, and never rewrite `/api/*` to HTML. Update `endpoint` and restart existing Agents after changing domains.

### Deploy under a subpath

To serve Uptime Polaris at `https://status.example.com/polaris/` alongside other apps, set `POLARIS_BASE_PATH=/polaris/`. The same frontend build works at either location. Leave the variable empty or set it to `/` for the root path.

- **Go**: start with `--base-path /polaris`, or set the environment variable and restart. For Docker, pass `-e POLARIS_BASE_PATH=/polaris`. With the provided Compose file, set the variable in `.env` and recreate both the app and the updater.
- **Cloudflare Workers**: set `POLARIS_BASE_PATH` in Workers Builds build variables and redeploy. For manual `npm run deploy`, set it in the deployment environment. With direct Wrangler deployments, set the variable in `[vars]` and set `run_worker_first = true` in `[assets]`. Changing the runtime variable alone can leave the console loading the root page on refresh. On a shared hostname, route only the intended subpath to this Worker.

Nested paths such as `/ops/polaris/` work with or without the trailing slash. Each segment may contain ASCII letters, digits, `-`, `_` and non-leading dots. The segments `agent` and `push` are reserved. The prefix applies to all presentation domains. Cookies use `Path=/polaris/`; share an origin only with trusted apps.

**Nginx example**: define `map $http_upgrade $connection_upgrade { default upgrade; '' close; }` in the `http` block. Add these locations to the HTTPS `server` block. **Omit the trailing slash after the port** in `proxy_pass` so the backend receives the full `/polaris/...` path. No `proxy_redirect` or SPA fallback is needed. Enable Go's `--trust-proxy` only if the backend is accessible exclusively through trusted proxies.

```nginx
location = /polaris { return 308 /polaris/$is_args$args; }
location ^~ /polaris/ {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
}
```

Open `/polaris/setup` for first-time setup and `/polaris/admin` for the console. When moving an existing site, sign in again, set each Agent's `endpoint` to `https://status.example.com/polaris/api/public/agent` and restart the Agent. Update Push URLs, API scripts, badges, feeds and Prometheus targets. Use `/polaris/api/public/health` for Go health checks.

### PostgreSQL connection requirements

```text
postgresql://user:password@db.example.com:5432/polaris?sslmode=verify-full
```

- Must use `postgres://` or `postgresql://` with username, non-empty percent-encoded password, public host, and database name.
- Only `sslmode=verify-full` (default) or `sslmode=require` is supported.
- Empty databases initialize during `/setup`; to migrate an existing database, run `npm run db:migrate:postgres` with `DATABASE_URL` exported.

### Migrate from D1 to PostgreSQL

**Settings → Migrate to PostgreSQL** copies D1 tables once to an empty PostgreSQL database (max 5,000 rows per table, 10,000 total; excludes R2 themes and Analytics Engine history):

1. Prepare an exclusive empty PostgreSQL database and back up D1.
2. Stop all source writes (checks, Push, Agents, admin edits) until cutover completes.
3. Enter the PostgreSQL URL under **Settings → Migrate to PostgreSQL**, check tables, and copy (if disconnected, verify target state before retrying).
4. Set `DATABASE_TYPE=postgres` and `DATABASE_URL` secret on the Worker; back up and delete any `database` key in `CONFIG` KV.
5. Deploy, confirm PostgreSQL connectivity, and resume traffic.
