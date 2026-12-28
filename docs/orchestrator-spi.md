# Pluggable DAG Orchestrator SPI (`spi-v1`)

The entire My Mate ADE repository — including the local IDE workbench, Agent CLI / ACP adapters, red-team permission governance, E2EE mobile companion, and the built-in multi-agent DAG orchestrator — is open source under the **Apache License, Version 2.0** (see [LICENSE](../LICENSE) and [NOTICE](../NOTICE)).

At the architectural layer, ADE keeps the core host **zero-statically-coupled** to the built-in DAG orchestrator through a clean `OrchestratorEngine` SPI (`spi-v1`). This allows downstream adopters to plug in custom or external orchestration engines (local sidecars, enterprise policy engines, or cloud control planes) or optionally export a stripped core-only build (`--edition community`).

## 1. Runtime vs. Pluggable Orchestrator Boundary

| Layer | Edition | Included Modules |
| --- | --- | --- |
| **Core Runtime (Apache-2.0)** | Community & Full | Single-agent sessions (Codex / Claude Code / Gemini CLI / Antigravity + ACP extensions), queue & live steer, file checkpoints & rewind, IDE workbench (editor, split terminals, Git/PR desk, live preview, confirmed project tests), permissions & multi-device grants, MCP / Hooks / Plugins / Triggers, E2EE mobile relay (Cloudflare Workers / multi-tenant WSS / EMQX / Quick Tunnel), and the `OrchestratorEngine` SPI (`src/orchestrator-spi.ts`, `src/orchestrator-loader.ts`). |
| **Built-in DAG Orchestrator (Apache-2.0)** | Full (default public release) | `src/dag/**` (14 modules: 1–24 node DAG planner & scheduler, isolated parallel writes & `WaveProof`, adaptive concurrency & budget metering, review gates, replanning, delegation, mailbox, tournament blind review), `src/ci-rework.ts` (CI failure attribution & minimal rework scope), and `src/orchestrator-engine.ts` (the single SPI bridge). |

Core runtime files have **zero static imports** of `src/dag/*`, `src/ci-rework.ts`, or `src/orchestrator-engine.ts`.

## 2. Dynamic Engine Loader (`src/orchestrator-loader.ts`)

Host-side resolution order (never controllable from RPC payloads or project files):

1. `MY_MATE_ADE_ORCHESTRATOR_ENGINE=none` (or `disabled` / `community`): forces the Community stub engine even inside a full workspace (useful for local verification).
2. `MY_MATE_ADE_ORCHESTRATOR_ENGINE=/abs/path/to/engine.mjs`: loads an external closed-source engine module exporting `createOrchestratorEngine()` that passes `validateOrchestratorEngine()` (`protocol: "spi-v1"`). Symlinks and relative paths are rejected.
3. Built-in `./orchestrator-engine.js`: automatically loaded when present (Full / Pro build).
4. Fallback: `createCommunityOrchestratorEngine()` (`edition: "community"`, `loaded: false`).

In Community mode:
- `overview` reports `edition: "community"`, `orchestrator_engine.loaded: false`, and sets all `team_*`, `tournament_*`, `ci_rework_supported`, and `node_workspaces` capability flags to `false`.
- The web & mobile UI hides DAG / team / CI-rework controls automatically when `team_dag !== true`.
- Any direct RPC call to `workflow.*`, `session.create({ team })`, `session.command({ action: "team" })`, or `tournament.visual` returns `403` cleanly.
- Historical session files remain readable without crashing.

## 3. Exporting the Clean Community Repository

```bash
npm run build
npm run release:export-community -- --out ../my-mate-ade-public --repo <owner>/<repo>
```

The exporter (`scripts/export-public-release.mjs --edition community`):
- Physically omits `src/dag/**`, `dist/dag/**`, `src/ci-rework.ts`, `dist/ci-rework.js`, `src/orchestrator-engine.ts`, `dist/orchestrator-engine.js`, `scripts/benchmark-r09.mjs`, and proprietary DAG test suites.
- Sets `"private": false` and `"adeEdition": "community"` in the exported `package.json` only (never modifies the local private workspace or active tunnel).
- Recomputes Community-only source and runtime build fingerprints (`web/build-info.js`, `dist/cli-build-info.json`).
- Creates a clean single-commit orphan `main` branch and verifies `scan-secrets.mjs --strict-history` and `npm pack --dry-run` (asserting 0 leaked credentials and 0 proprietary DAG files).

## 4. Evolution to Phase-2 True Black-Box Engines

Because `src/core.ts` and `src/agents/index.ts` talk exclusively to `OrchestratorEngine` (`spi-v1`), you can upgrade the closed-source engine without changing open-core code or mobile clients:

- **Native Binary / Sidecar (Offline Black-Box)**: Compile the DAG planner, scheduler, policy, and conflict logic in Rust or Go as a local binary (or N-API `.node` addon), ship a thin `spi-v1` bridge JS file, and point `MY_MATE_ADE_ORCHESTRATOR_ENGINE` to it. Preserves ADE's local-first privacy guarantee.
- **Cloud Control Plane (SaaS Black-Box)**: Keep the open-source host as the local Data Plane (running Agent CLIs and managing worktrees), while a thin `spi-v1` adapter delegates DAG decomposition, routing, review verdicts, and rework decisions to a hosted API.
