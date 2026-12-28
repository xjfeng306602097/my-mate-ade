# My Mate ADE

[中文](README.md) · **English** · [Headless container](docs/headless-container.md) · [Project and account guide (Chinese)](docs/operations.zh-CN.md)

A desktop & headless Agent Development Environment that drives the coding agents on your machine — **Codex, Claude Code, Gemini CLI, Antigravity, and agents from the ACP Registry** — turning one conversation into either a governed multi-agent DAG workflow or a parallel **Cross-Agent Tournament** across isolated Git worktrees. Pair an Android app or iOS PWA over end-to-end encryption to monitor and approve work from anywhere.

## Why ADE

- **Governed DAG & Cross-Agent Tournaments** — Let a lead model split complex goals into a 1–24 node DAG with review checkpoints, independent verification, targeted rework and token/call budgets — or race 2–4 models on the *same* prompt in isolated Git worktrees and compare their diffs. Optionally test each candidate or send anonymized text diffs to the lead model for a separate review. Preview the changes, choose individual files, and confirm the write. When a candidate changes the test suite, review separate results against the original and the current tests. File adoption and delivery confirmation are separate actions. You can switch candidates or undo your selection.
- **Broad agent coverage (ACP + native)** — Deep native integrations for Codex, Claude Code, Gemini CLI and Antigravity, plus official ACP Registry sync (OpenCode, Copilot CLI, Aider, Cline, Goose, Qwen Code, Kimi, OpenHands and more) and OpenAI/Anthropic-compatible local endpoints.
- **IDE-grade split workbench** — Syntax-highlighted inline code editor (up to 512 KB, block indent, `:line` jump), dual-pane split terminals with 1-click error handoff, screenshot-based Live Preview with a measured refresh rate, with auto-detected dev ports & DOM element picker, and GitHub / GitLab / Gitee / **Linear / Jira** 1-click isolated worktrees.
- **Fine-grained permissions** — Declarative host/remote RPC boundaries, per-device and per-project 4-tier grants (`none` / `read` / `edit` / `shell`), and mandatory desktop confirmation for project test runners.
- **Anywhere continuity** — E2EE pairing (ephemeral P-256 ECDH + AES-GCM) for Android & iOS Safari PWA over LAN, self-hosted Cloudflare Worker (`ade relay deploy`), or EMQX, plus encrypted Feishu / DingTalk / WeCom chat callbacks.

## 1-minute quick start (from source)

For the first task, follow the setup and sign-in prompts, select a project and check the requested access. The example fills an empty composer for review. Sending remains a separate action.

Build from source on Windows, macOS or Linux with Node.js 22.12 or newer, npm 10 and at least one authenticated agent CLI. Node 22.13 or newer is recommended for the PDF preview dependencies. Platform packages and their signing status depend on the release.

```powershell
# Run these commands in your source checkout
npm ci
npm run dev
```

Pick a project folder, choose an agent, and start a session. Click **Collaborate** (or prefix a message with `/team`) to let ADE plan a multi-agent run.

Choose a running task to send an instruction. When several tasks run together, you must select a recipient. If that task finishes or retries, ADE keeps the draft and asks you to choose again. Skipped tasks and branches that did not run are shown separately from completed work.

Tasks accept up to 24,000 UTF-16 code units including inline context. Web and desktop clients encrypt unsent text on the device, scoped to the host, project and session. Android users can enable the encrypted offline copy. Recheck attachments and the intended recipient after reconnecting.

Use a separate account for a worktree task by adding `--account <id> --authorize-account` to `ade run ... --branch <name>`. You can also bind eligible planned nodes individually. Cross-host groups start from one Git commit. Check dependencies, prepare the environment on approved hosts, then integrate selected files into a new local worktree.

When a Windows build includes the Android APK, scan its download code on the same LAN, then scan the separate pairing code. Unzip the Windows package completely and run `My Mate ADE.exe`.

Run `ade verify-install --json` on an extracted build to exercise a temporary loopback host, pairing and task recovery. Keep a working local connection when changing the host. The Windows installer refuses an active target and keeps the previous program directory for `/ROLLBACK`. Only a matching, trusted release key permits an in-place Android update. See the [release checklist](docs/release-checklist.md).

## Useful commands

| Command | Purpose |
| --- | --- |
| `node scripts/ade-cli.mjs up` | Zero-config one-command Web workbench for the current folder (`--e2ee`, `--no-open`) |
| `npm run dev` | Build and launch the desktop app (Windows / macOS / Linux) |
| `npm run serve -- --cwd --e2ee` | Launch headless Web / iOS PWA server with E2EE QR pairing |
| `node scripts/ade-cli.mjs playbooks export <id>` | Export or `import` shareable `.ade-playbook.json` DAG templates |
| `node scripts/ade-cli.mjs plugins install <id-or-dir>` | Install curated or local zero-script declarative plugin packages |
| `node scripts/ade-cli.mjs relay deploy --dry-run` | Check the Cloudflare Worker build without deploying or changing the relay binding. Wrangler needs Node.js 22.19 or newer |
| `npm run host` | Build and run as a tray background service |
| `npm run check` | Syntax checks, TypeScript/web typecheck and full test suite |
| `npm run android` | Build the debug Android APK |
| `./scripts/package-windows.ps1` | Build the Windows portable zip (after `npm run build`) |
| `npm run relay` | Run a single-host self-hosted WSS relay |
| `npm run relay:hosted` | Run a multi-tenant WSS relay compatible with hosted QR pairing ([guide](docs/self-hosted-relay.md)) |

## Phone connection

The [native SwiftUI project](docs/ios-pwa-and-bridge.md) targets iOS 17 or later and requires Xcode. It supports foreground pairing and task review. The PWA remains available for Web Push. For integrations, see the [Node.js SDK](sdk/README.md), [shareable workflows](examples/templates/), and the [Pluggable Orchestrator SPI](docs/orchestrator-spi.md).

Open **Phone connection** on the desktop and click **Enable & generate QR** to pair immediately over the built-in **free public-beta Cloudflare Workers relays** (primary + backup, E2EE, no SLA; self-hosting is recommended for heavy use). You can override the default at any time with your own Cloudflare Worker (`ade relay deploy`), a self-hosted multi-tenant WSS relay (`npm run relay:hosted`, supporting up to 1 primary + 4 backup routes via `ade relay set <primary> [backup1] [backup2 ...]`), or switch to LAN, USB (`adb reverse`), Cloudflare Quick Tunnel (`npm run setup:tunnel`), or your own HTTPS domain. For personal low-latency connections inside mainland China, each user can also attach their own dedicated free EMQX Cloud Serverless deployment (`npm run emqx -- prepare <host>`). Keep a local recovery path when upgrading an active remote host. See the [connection guide](docs/user-guide.zh-CN.md#android-app), [multi-tenant WSS relay guide](docs/self-hosted-relay.md), and [Cloudflare setup](cloudflare-relay/README.md).

## Data & scope

Sessions and workflows are stored locally under the application data directory (`MATE_ADE_HOME` overrides it). ADE relies on each agent CLI's permissions and the operating system account. Agent CLIs may send requests to their providers.

## Contributing, security & license

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and [TRADEMARK.md](TRADEMARK.md). Licensed under the [Apache License, Version 2.0](LICENSE) (see [NOTICE](NOTICE)).
