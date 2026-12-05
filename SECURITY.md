# Security Policy

[简体中文](#安全策略)

## Supported Versions

Security fixes are provided for the active development branch and the latest stable release series:

| Version | Supported |
| --- | --- |
| `main` | Yes |
| `v0.3.x` (latest) | Yes |
| `< v0.3.0` | No |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities in public GitHub issues, pull requests, or discussions.

Use GitHub Private Vulnerability Reporting to submit a private advisory directly to the maintainers:

- [Report a vulnerability privately](https://github.com/XingLingQAQ/UptimePolaris/security/advisories/new)

Include as much of the following as possible to help us reproduce and assess the issue quickly:

- Affected version, deployment mode (Cloudflare Worker or Go backend), and storage backend (D1, SQLite, or PostgreSQL)
- Clear reproduction steps or a minimal proof of concept
- Expected impact and any suggested remediation

## Response & Disclosure Timeline

- **Initial acknowledgment**: within 3 business days
- **Triage & status update**: within 7 days, including severity assessment and remediation plan
- **Coordinated disclosure**: we aim to release a fix before public disclosure and will credit reporters if desired

## Self-Hosted Security & Least-Privilege Checklist

When operating Uptime Polaris in production, follow this baseline:

1. **Run with least privilege (non-root)**
   - The official Docker image (`ghcr.io/xinglingqaq/uptimepolaris`) runs as a distroless non-root user (`65532:65532`). Avoid overriding it to `root`.
   - For native Go deployments, run `polaris` under a dedicated unprivileged service account, and restrict the data directory (`0700`) and secret files such as `database.json` and `ai-credential.key` (`0600`).
2. **Enforce HTTPS and trusted reverse-proxy boundaries**
   - Always terminate TLS in front of the Go backend (reverse proxy or CDN) and redirect HTTP to HTTPS.
   - Only trust proxy/identity headers when traffic is strictly routed through a trusted reverse proxy. When using Cloudflare Access (`AUTH_MODE=cloudflare-access`), configure `AUTH_CF_TEAM_DOMAIN`, `AUTH_CF_AUDIENCE`, and an explicit `AUTH_ALLOWED_IDENTITIES` allowlist.
3. **Enable admin 2FA (TOTP) and protect recovery codes**
   - Enable RFC 6238 TOTP two-factor authentication for administrator accounts in `/admin`, and store one-time recovery codes offline in a secure password manager.
   - Keep login rate limiting (`security.loginMaxAttempts` / `security.loginWindowSec`) and an appropriate session TTL (`security.sessionTtlDays`) enabled.
4. **Protect strong random secrets and encryption keys**
   - Use a high-entropy random string for `ADMIN_TOKEN` / `POLARIS_ADMIN_TOKEN`.
   - Back up the AI/subscription credential encryption key (`ai-credential.key` for SQLite, `POLARIS_AI_KEY_FILE` — 32 raw random bytes with `0600` permissions — for Go + PostgreSQL, or `ADMIN_TOKEN` for Worker) alongside your database. Avoid rotating `ADMIN_TOKEN` without a migration plan, as encrypted database/channel credentials depend on it.
5. **Keep sensitive host and management surfaces private by default**
   - Public host hardware details (`site.showPublicAgentHardware`), remote agent commands (`security.allowAgentCommands`), and Prometheus metrics export (`metrics.enabled`) are disabled by default. Only enable them when needed and protect exposed endpoints with strong tokens or access controls.
6. **Verify official release artifacts before deploying**
   - Verify binary integrity with `SHA256SUMS.txt`:
     ```bash
     sha256sum -c SHA256SUMS.txt --ignore-missing
     ```
   - Verify build provenance with the [GitHub CLI](https://cli.github.com/):
     ```bash
     gh attestation verify polaris-<version>-<os>-<arch> --repo XingLingQAQ/UptimePolaris
     ```
   - Official container images on GHCR include signed build provenance and SBOM attestations that can be inspected before rollout.

---

# 安全策略

[English](#security-policy)

## 支持的版本

仅对当前主分支及最新稳定版本系列提供安全更新：

| 版本 | 是否支持安全更新 |
| --- | --- |
| `main` | 支持 |
| `v0.3.x`（最新版） | 支持 |
| `< v0.3.0` | 不再支持 |

## 私有漏洞上报方式

**请勿**在公开的 GitHub Issue、Pull Request 或讨论区披露安全漏洞。

请通过 GitHub Private Vulnerability Reporting（私有安全公告）私密提交：

- [私密提交安全漏洞报告](https://github.com/XingLingQAQ/UptimePolaris/security/advisories/new)

提交时请尽量附带以下信息，以便快速复现与评估：

- 受影响的版本号、部署方式（Cloudflare Worker 或 Go 后端）与数据库类型（D1 / SQLite / PostgreSQL）
- 清晰的复现步骤或最小化 PoC
- 潜在影响范围及修复建议（如有）

## 响应与披露预期

- **首次确认**：3 个工作日内确认收到报告
- **评估与进展同步**：7 天内反馈危害评估与修复计划
- **协调披露**：在修复版本发布后再进行公开披露；如上报者愿意，我们将在安全公告中致谢

## 自托管安全与最小权限部署清单

在生产环境部署 Uptime Polaris 时，建议落实以下安全基线：

1. **非 root 最小权限运行**
   - 官方 Docker 镜像（`ghcr.io/xinglingqaq/uptimepolaris`）基于 distroless 非 root 用户（`65532:65532`）运行，请勿覆盖为 `root`。
   - 原生部署 Go 后端时，使用专用非特权系统账号运行 `polaris`，并将数据目录权限设为 `0700`、`database.json` 与 `ai-credential.key` 等凭据文件权限设为 `0600`。
2. **强制 HTTPS 与可信反向代理边界**
   - 生产环境务必通过反向代理或 CDN 终止 TLS 并强制跳转 HTTPS。
   - 仅在受信任的反向代理后传递可信代理头；启用 Cloudflare Access（`AUTH_MODE=cloudflare-access`）时，须配置 `AUTH_CF_TEAM_DOMAIN`、`AUTH_CF_AUDIENCE` 以及明确的 `AUTH_ALLOWED_IDENTITIES` 白名单。
3. **开启管理员 2FA（TOTP）并妥善保管恢复码**
   - 在 `/admin` 为管理员账号开启基于 RFC 6238 的 TOTP 两步验证，并将一次性恢复码离线妥善保存。
   - 保持登录限流（`security.loginMaxAttempts` / `security.loginWindowSec`）与合理的会话有效期（`security.sessionTtlDays`）。
4. **强随机密钥与 AI 凭据加密密钥保护**
   - `ADMIN_TOKEN` / `POLARIS_ADMIN_TOKEN` 使用高熵随机字符串。
   - 妥善备份 AI 与订阅凭据加密密钥（Go + SQLite 为数据目录下的 `ai-credential.key`；Go + PostgreSQL 为 `POLARIS_AI_KEY_FILE` 指定的 32 字节原始随机文件，权限 `0600`；Worker 复用 `ADMIN_TOKEN`）。不要在无迁移方案的情况下直接轮换 `ADMIN_TOKEN`，以免已加密连接或渠道凭据无法解密。
5. **节点信息与高危能力默认不公开**
   - 公开页面节点硬件细节（`site.showPublicAgentHardware`）、远程 Agent 指令下发（`security.allowAgentCommands`）与 Prometheus `/metrics` 指标导出默认关闭；仅在受控环境按需开启，并配合强 Bearer Token 或访问控制。
6. **部署前校验官方发布产物**
   - 使用 `SHA256SUMS.txt` 校验二进制文件完整性：
     ```bash
     sha256sum -c SHA256SUMS.txt --ignore-missing
     ```
   - 使用 [GitHub CLI](https://cli.github.com/) 校验 GitHub Build Provenance Attestation（构建溯源证明）：
     ```bash
     gh attestation verify polaris-<version>-<os>-<arch> --repo XingLingQAQ/UptimePolaris
     ```
   - 发布至 GHCR 的官方容器镜像同样附带构建溯源（Provenance）与 SBOM 证明，可在上线前校验。
