# My Mate ADE v0.8.19 Agent Compatibility Matrix

Last verified: 2026-12-23T01:35:50.242Z · Host: `win32/x64`

## 1. Native Built-in CLI Agents (Full Isolation, Permissions & DAG Support)

| Agent | Local Detection | Status | Capabilities |
|---|---|---|---|
| `codex` | Detected | `signed_in` | Plan, Inspect, Write, Isolated Worktree, Multi-Agent DAG |
| `claude` | Detected | `signed_in` | Plan, Inspect, Write, Isolated Worktree, Multi-Agent DAG |
| `gemini` | Detected | `unverified` | Plan, Inspect, Write, Isolated Worktree, Multi-Agent DAG |
| `antigravity` | Detected | `unverified` | Plan, Inspect, Write, Isolated Worktree, Multi-Agent DAG |

## 2. Official ACP Registry & Catalog Installability Coverage

- Endpoint: `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`
- Reachable: **Yes**
- Remote entries parsed: **46** (Imported: 42, Builtin Covered: 3, Platform Incompatible: 1, Skipped: 0)
- Imported distributions on `win32/x64`: `npx=21`, `binary=19`, `uvx=2`
- Catalog installability explanations: **77 / 77** presets explain platform + real format installability (`{"managed_binary":19,"manual_cli":29,"api_key_env":4,"local_service":1,"runner_npx":21,"runner_uvx":2,"manual_archive":1}`).
- Four-stage onboarding readiness: **已收录 (`cataloged`) → 可启动 (`launchable`) → 已握手 (`handshaked`) → 已完成任务 (`task_verified`)**.
- Exact ID priority: Exact saved/catalog IDs always resolve before legacy aliases (`aider`/`cline`).
- TLS certificate diagnostics: **PASS** (explicit code + `NODE_EXTRA_CA_CERTS` guidance without disabling TLS verification).

## 3. Top-5 External Agents — Live Host Detection (`probeTop5`)

| Adapter ID | Readiness Stage | Probe Status | Summary |
|---|---|---|---|
| `opencode` | 已收录 (`cataloged`) | `unavailable` | 已收录，尚未安装「OpenCode (ACP)」可执行文件，可点击「下载并安装」（.zip）。 |
| `aider-acp` | 已收录 (`cataloged`) | `unavailable` | 已收录，未在 PATH 中找到命令「aider」，安装参考：uv tool install aider-chat。 |
| `cline-acp` | 已收录 (`cataloged`) | `unavailable` | 已收录，未在 PATH 中找到命令「cline」，安装参考：npm install -g cline。 |
| `deepseek-chat` | 已收录 (`cataloged`) | `unavailable` | 缺少环境变量 DEEPSEEK_API_KEY（HTTP 适配器仅支持只读对话与规划）。 |
| `ollama-local` | 已收录 (`cataloged`) | `unavailable` | 目标端口拒绝连接（127.0.0.1:11434）（ECONNREFUSED）。 |

## 4. Top-5 External Agents — 6-Stage Lifecycle Verification (Protocol Harness)

> Verified locally against protocol-faithful ACP stdio and OpenAI-compatible HTTP harnesses (no external paid keys required; live host readiness is reported separately in Section 3 above).

| Agent | 新装 | 登录 / 鉴权 | 首答 | 写入确认 / 只读说明 | 续聊 | 升级 |
|---|---|---|---|---|---|---|
| `opencode` (OpenCode (ACP)) | PASS (托管 .zip 解压注册 → 可启动) | PASS (未登录拦截后认证握手 v1.0.0 → 已握手) | PASS (首答完成 → 已完成任务) | PASS (默认拒绝写入 reject_once，用户确认 allow_once 放行) | PASS (session/load 同线程 sess-opencodeacp-1 续聊) | PASS (v1.0.0 → v1.1.0 托管覆盖升级，保留验证态并可续聊) |
| `aider-acp` (Aider (ACP)) | PASS (托管 .zip 解压注册 → 可启动) | PASS (未登录拦截后认证握手 v1.0.0 → 已握手) | PASS (首答完成 → 已完成任务) | PASS (默认拒绝写入 reject_once，用户确认 allow_once 放行) | PASS (session/load 同线程 sess-aideracp-1 续聊) | PASS (v1.0.0 → v1.1.0 托管覆盖升级，保留验证态并可续聊) |
| `cline-acp` (Cline CLI (ACP)) | PASS (托管 .zip 解压注册 → 可启动) | PASS (未登录拦截后认证握手 v1.0.0 → 已握手) | PASS (首答完成 → 已完成任务) | PASS (默认拒绝写入 reject_once，用户确认 allow_once 放行) | PASS (session/load 同线程 sess-clinecliacp-1 续聊) | PASS (v1.0.0 → v1.1.0 托管覆盖升级，保留验证态并可续聊) |
| `deepseek-chat` (DeepSeek (HTTP)) | PASS (免二进制安装，HTTP 端点注册) | PASS (缺 ADE_AUDIT_KEY_DEEPSEEK_CHAT 清晰阻断，配置后 /models 握手通过) | PASS (首答完成 → 已完成任务) | PASS (只读说明清晰，强拒 isolated 写入与 Full access) | PASS (多轮 messages[] 上下文续聊 turns=3) | PASS (模型 deepseek-chat → deepseek-reasoner 升级保留适配器与验证态) |
| `ollama-local` (Ollama Local (HTTP)) | PASS (免二进制安装，HTTP 端点注册) | PASS (免 Key 本机服务 /models 握手通过) | PASS (首答完成 → 已完成任务) | PASS (只读说明清晰，强拒 isolated 写入与 Full access) | PASS (多轮 messages[] 上下文续聊 turns=3) | PASS (模型 qwen2.5-coder:7b → qwen2.5-coder:14b 升级保留适配器与验证态) |
