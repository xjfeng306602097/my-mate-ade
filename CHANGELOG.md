# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.0.0] - 2026-12-28

- Reset public release baseline version to **1.0.0** across desktop, CLI, Node.js SDK, Android (`versionCode` `10000`), iOS (`CURRENT_PROJECT_VERSION` `10000`), and Scoop/WinGet/Homebrew packaging manifests.

- Switched the entire repository (including the DAG orchestrator, SDK, desktop, web, Android and iOS sources) to the **Apache License, Version 2.0**, with root `NOTICE`, `TRADEMARK.md`, contributor license terms in `CONTRIBUTING.md`, and standard `SPDX-License-Identifier: Apache-2.0` headers on first-party source files.
- In single-agent project chats, each message can grant the selected harness access to its native browser tools or one project-approved browser MCP server. Browser choice, including Edge when connected, follows that tool's configuration. ADE no longer bundles a browser driver or supplies a local browser to raw HTTP model endpoints. Older grants require fresh confirmation.
- The desktop checks the Android companion's digest, build identity and web assets before offering a download. The download serves the bytes checked for that request.
- OpenAI and Anthropic compatible providers now stream text in ordinary sessions and DAG nodes. Interrupted, refused or truncated responses leave the task incomplete. Single JSON responses remain supported.
- First-run guidance covers installation, sign-in, selecting an authorized project and trying an editable example.
- Android reports background scheduling gaps, host heartbeat age, blocked notification channels and manufacturer-specific battery settings.
- GitHub pull requests support line comments, paginated replies and resolving or reopening a discussion after confirming its current revision.
- The workbench supports draggable terminal panes and offline JavaScript and TypeScript diagnostics, completion, formatting and definition lookup. Each Windows shell runs in a separate helper process.
- Signed public Windows installations can opt into stable updates on normal exit. Publishing a release draft requires matched artifacts, Windows and Android publisher checks and a notarized Mac archive.
- Added an iOS 17 SwiftUI client project, a standalone Node.js SDK and versioned workflow templates with a preview before installation.

- Terminal tabs per project scale with the machine: 4 by default, 6 with 8 cores and 16 GB, 8 with 12 cores and 32 GB. `MY_MATE_ADE_TERMINAL_TABS` (1-12) overrides it, and the workbench reads the limit from the host.
- Archive and raw-binary extraction for managed adapters moved from `src/adapters.ts` to `src/adapter-archives.ts`. Behavior is unchanged.
- Two tests that failed under full-suite load on Windows now tolerate slow mock CLIs and transient `.git/objects` locks.
- Android: when the app starts and cannot reach the desktop, the full-screen wait shows a countdown to the next automatic retry and retries at least every 5 seconds until the first connection (previously up to 15 seconds with no visible retry). The button is now labeled 「立即重试」.
- Android: returning from the background now refreshes the overview as soon as the link is back. A forced sync requested while the link was still down used to block the reconnect sync, leaving the page on 「正在恢复连接…」 for about 35 seconds.
- DAG live streaming: in-session DAG tasks now stream multi-line incremental Markdown, live tool activity, redacted test output and human-readable independent review progress directly in the main card and node details; `Sessions` caches live step previews in memory across reconnects and polling updates; completed nodes expose inline expandable results during execution and readable Markdown cards on delivery, with the final delivery report expanded by default.

### 0.8.19 release candidate

- Tournament adoption now records original and current test outcomes and requires explicit delivery confirmation. Project changes invalidate the displayed outcome.
- Desktop and CLI startup check the running files. Windows Setup tests an isolated staged copy, preserves local relay settings and keeps a reversible backup.
- Encrypted chat drafts and request receipts survive reconnects. The main task input accepts up to 24,000 UTF-16 code units.
- Worktree tasks can use a scoped account grant. DAG nodes can wait for quota or use a different explicitly assigned account.
- Android reconnects on default network changes, rechecks foreground liveness and restores the opt-in encrypted session position. Android persists notification receipts before returning and removes them in the same write as the paired host.
- Workbench tests support desktop approval, cancellation and source locations. File drafts and preview settings follow the checkout.
- Cross-host nodes can wait for dependencies, start approved services and retest selected files against the agreed commit.
- Public release checks inspect Windows and Android signer certificates, timestamps, embedded artifacts, package identity and source history. Local debug builds remain test artifacts.

### Added
- Cross-provider context budget migration (`compact` / `standard` / `extended` presets or byte/char budgets) on mid-session Agent switches, `session.handoff_summary` (up to 20,000 chars), and `ade handoff <id> [--budget ...]` / `ade send --context-budget`.
- Isolated multi-account profiles, CLI login, quota window isolation and per-node DAG account binding across all four native CLI agents (`codex`, `claude`, `gemini` and `antigravity`).
- Full GitLab MR (`prDiff`, `replies`, `prCiLog` failed pipeline job trace with secret redaction, `review`) and Gitee PR (`prDiff`, `replies`, `review`) parity, plus one-click local Workbench test failure attribution and targeted DAG rework.
- Encrypted IndexedDB (`AES-GCM-256`) persistence for unsaved Workbench code editor file drafts across reloads with automatic external-change conflict detection, and fast 1.8-second mobile socket probing on cellular/Wi-Fi network transitions.
- Zero-config `ade up` (`ade open`) launcher with automatic port fallback, plus CLI `ade playbooks export|import|delete` and `ade plugins catalog|install|uninstall` workflows.
- Isolated Codex, Claude Code and Gemini CLI accounts with project grants, quota warnings and per-account cooldowns.
- Optional service startup in linked Git worktrees with desktop confirmation, loopback ports, readiness checks and automatic cleanup.
- Desktop comparisons of static tournament pages at three sizes, reviewed plugin checks and optional retesting after adoption.
- Cross-host assignments for matching Git commits with file-by-file integration into a new local worktree.
- On-demand CodeMirror editing, text and diff pagination, terminal names, split layout recall and preview diagnostics.
- Android task receipts, opt-in PWA reminders and a non-root headless container build.
- Tournament candidates can run the same project tests after desktop approval and receive an optional anonymized review. Compare file diffs, preview selections, combine files, switch candidates or undo the adoption.
- The multi-host panel groups active tasks and pending approvals, flags stale hosts and checks requests again before approval. The agent setup page shows the next step based on local checks.
- Dual-target desktop builds carry a matching Android APK. The npm CLI includes the relay worker and configuration for `ade relay deploy --dry-run`.

### Fixed
- CLI `ade send` and `ade resume` retries with the same `--request-id` now reconcile accepted prior revisions idempotently without returning 409 or re-running the Agent, while still rejecting altered payloads.
- Android background monitoring refreshes `ConnectionService` liveness on healthy 15-second pulses and retains notification tap routes across concurrent sync or foreground resume transitions.
- Tournament isolation reports actionable `.gitignore` / `git stash` local guidance when untracked `.local` or sensitive files block worker copy preparation, and the Workbench Files tab supports bounded project-wide filename and line content search (`project.search`).
- WinGet and Scoop now launch a console executable from the Windows ZIP. Public exports verify the compiled CLI and update both build stamps for their release metadata.
- Oversize messages keep the complete instruction for correction. Remote retries reconcile receipts against the original pairing.
- Preview references omit URL credentials, queries and fragments. Reopening a terminal respects the per-project limit.
- Release checks compare packaged code, embedded Windows ZIPs, shared client assets and distribution checksums.
- Tournament adoption verifies patch contents and explicit deletions, then rolls back file changes if saving the session fails. Incomplete snapshots cannot be opened as historical copies.
- The workbench keeps unsaved buffers in memory across panel and layout changes and surfaces disk conflicts. Live Preview reports the measured screenshot refresh rate.

## [0.8.17] - 2026-12-21

### Changed
- Collaboration starts with a goal, automatic assignment and optional plan confirmation. Advanced settings stay available in a collapsible section. The preview follows the selected review, parallelism and test settings.
- The chat card and workbench count the same tasks. The delivery summary lists file changes and unfinished work, with the full flow and handoffs available on demand.
- Reusing a workflow now plans for the new goal by default. Strict blueprints retain their instructions and acceptance criteria.

### Fixed
- Instructions stay bound to the selected task and attempt. Oversized drafts are kept for editing. Sending to a different task requires an explicit choice.
- Editing a paused collaboration keeps it paused. Skipping or removing tasks shows the downstream impact. A retry or follow-up respects manual skips.
- Removing a gate cannot silently activate mutually exclusive branches or lower a required quorum. Strict playbook exports and imports preserve conditional edges.
- Recording preview evidence keeps active tasks running. Retrying a branch invalidates obsolete fallback results, and changing an accepted plan requires a fresh review.
- Concurrent agents receive replies for their own requests. Consultations respect call budgets and read-only access, and dependent tasks wait for delegated work to finish.

## [0.8.16] - 2026-12-17

### Added
- **Queue Image & File Attachments**: Queued follow-up messages now support image and text attachments (including image-only turns without text), with inline attachment preview chips in the queue strip and full attachment delivery on automatic or resumed send.
- **Browser & iOS PWA E2EE Pairing**: Added PNG PWA icons (`apple-touch-icon.png`, `icon-192.png`, `icon-512.png`) and pure-browser Web Crypto (`AES-GCM-256`) + IndexedDB vault (`web/browser-vault.js`) so iOS Safari / PWA clients can pair via `mymate://pair#...` and connect over E2EE relay, EMQX, or LAN without the Android shell.
- **Unified Headless E2EE & Cross-Platform Ops**: Added `ade serve --e2ee` (`--mobile-port`, `--mobile-mode`, `--relay-origin`) with QR/pairing link output, `ade service [systemd|launchd] [--install]` background service generator, Linux passphrase-encrypted credential codec fallback (`MY_MATE_ADE_VAULT_PASSPHRASE`) with XDG autostart (`src/linux-autostart.ts`), macOS CI (`check-macos`), Linux `.desktop` entry, and macOS `--dmg` packaging.
- **Workspace & Session Ergonomics**: Project pinning and drag-and-drop reordering, live steering indicator bubble (`本轮纠偏`), attachment thumbnail fallbacks with in-preview remove/clear actions, and automatic desktop folder reveal (`file.reveal`) for unpreviewable binaries.

### Fixed
- **Workbench & Composer Layout Overlap**: Split the workbench header into a dedicated project/action bar (`.wb-head`) and full-width scrollable tab bar (`.wb-tabbar`) so tabs never collide; replaced the rigid narrow `@container` grid in the composer footer with a responsive flex-wrap layout so permission capsules, menus, and send/stop/steer buttons never stack on top of each other.
- **Queued Full-Access Retention**: Preserved explicit `Full access` grants when messages are queued during an active turn.

## [0.8.15] - 2026-12-16

### Added
- **Paseo-Inspired Mobile & Desktop UI/UX**: Redesigned sidebar top pill (`显示` / `Hosts`), deterministic colored project initial badges, clean status dots, three slide-up bottom sheets (`显示` grouping/sorting/filtering, `Hosts` quick switcher, `更多` live usage/archives/schedules/ecosystem/projects/help), Two-Scope grouped Settings (`此设备` + `主机` with host switcher header), and iOS/PWA safe-area & touch ergonomics.
- **Managed ACP Binary Installer & Agent Matrix Verification**: Pure-Node Zip Slip-protected archive extractor and one-click Desktop binary installer (`adapter.install`), noisy stdout banner tolerance for `npx`/`uvx` ACP subprocesses, `scripts/verify-agent-matrix.mjs` (`docs/agent-compatibility-matrix.md`), and `scripts/verify-upgrade-rollback.mjs`.
- **Full WeCom (企业微信) Official Encrypted Callback Protocol**: `GET` `echostr` SHA1 + AES-256-CBC URL challenge verification and encrypted XML `<Encrypt>` decryption with CorpID validation.
- **Playbook Export Scope Choice**: Frontend dialog for multi-round rework sessions letting users export either the full original workflow blueprint (`workflow`, default) or only the latest repair step (`latest_repair`).
- **Verified Release Manifests Pipeline**: Real SHA-256 computation in `scripts/generate-manifests.mjs` (`--strict`, `SHA256SUMS.txt`), `auditPublicArchive` leak check in `scripts/audit-release-pack.mjs`, and automated CI manifest release job.

### Fixed
- **P0 ACP Top-5 & Doctor**: Aligned `TOP_ADAPTER_IDS` (`aider-acp`, `cline-acp`) so `probeTop5()` never throws 404; fixed `ade doctor` auto-SQLite launch and eliminated false-positive `aider`/`cline` detection via `ollama` fallback.
- **P0 Honest ACP Registry Detection**: Stopped marking uninstalled `npx`/`uvx` presets as `install_detected`; separated `archive_url` from runnable `install_hint` so binary cards never copy Chinese text as an install command.
- **P0 Cross-Restart Parallel Rework**: Privately persisted active `WaveProof` under `<store>/team-proofs/<id>.json` across `awaiting_review`/`needs_fix`/`ready`/`planned` restarts while preserving strict human-edit conflict blocking and immediate cleanup on pause/cancel/accept/delete/archive.
- **P0 Headless Webhook Hardening**: `ade serve` now enforces mandatory webhook secret by default (403 fail-closed unless `--allow-insecure-local-webhook` on loopback), dispatches under scoped `webhook:<channel>:<id>` actor (never unconditional `desktop`), and enforces `--access read` read-only boundaries.

## [0.8.14] - 2026-12-16

### Added
- **P0 Release & Package Isolation**: Independent `v0.8.14` version bump, strict `package.json` `files` whitelist (~1.4 MiB clean runtime npm tarball excluding `.zip`/`.apk`/personal configs), `-Profile public|personal` isolation (`-personal` suffix for local builds with personal relay), and automated `npm run audit:release` check in Windows & Linux CI.
- **P1 ACP Registry, Compatibility Matrix & Cross-Platform CLI**: Official ACP Registry sync (`adapter.registry.sync`), real JSON-RPC `initialize` handshake & HTTP endpoint probing (`adapter.probe` + top-5 batch probe), persisted capability/limitation matrix, `ade doctor` environment checker, `/healthz` headless readiness probe, and dismissible 3-step first-run onboarding guide.
- **P2 Strict Blueprint Execution & Multi-Host Git Workbench**: Dual blueprint execution modes (`strict` preserves exact nodes/dependencies/write_scope/review_after/criteria and skips planner rewrite; `replan` lets lead model adapt), explicit unavailable-model warnings & replacement, built-in `issue-to-pr-strict` showcase blueprint, GitHub + GitLab (`glab`) + Gitee Issue/PR/MR parsing & worktree checkout with stacked PR target branch selection, and IDE-grade inline file editor (line numbers, Ctrl+F search, cursor status bar, discard, resizer double-click reset).
- **P3 Domestic Chat Bidirectional Bridge, Curated Plugin Catalog & Update Channels**: Inbound Feishu (`url_verification` + event callback), DingTalk (HMAC-SHA256 signature verification), and WeCom webhook parser & `/approve` · `/reject` · `/status` · task dispatcher (`trigger.inbound_receive` + `ade serve` `POST /webhook/:channel/:triggerId`), curated one-click declarative plugin catalog (`plugin.catalog` / `plugin.install_catalog`), and Stable / Beta update channels with full SemVer prerelease comparison.

## [0.8.5] - 2026-12-10

### Added
- Open-source scaffolding: `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, issue / PR templates.
- GitHub Actions: CI (`npm run check` + secret scan) and tag-triggered release for the Windows portable package and the optional Android APK.
- English README (`README.en.md`).

### Changed
- While a turn is running, typing turns the stop button into a queue-send button (Enter also queues); the separate "加入队列" row is gone. Live steering, when available, appears next to it only while there is text.
- Queued messages show as a collapsible "排队中 · N 条" strip above the input. Expand it to edit any pending message in place, withdraw it or move it up before it is sent.

### Removed
- Built-in dictation and read-aloud (desktop `System.Speech`, Android recognizer/TTS bridge, the voice setting). Use the input method's own voice key instead (for example Win + H).

## [0.8.4]

First version prepared for public release. See `README.md` for the feature overview.
