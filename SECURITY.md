# Security Policy

My Mate ADE can run coding agents, execute shell commands and expose a local machine to a paired phone over LAN, USB or a relay. Security reports are taken seriously.

## Reporting a vulnerability

**Please do not open a public issue for security problems.**

Use GitHub's private reporting: open the repository's **Security** tab → **Report a vulnerability**. Include:

- affected version (`package.json` version or release tag) and platform (Windows / Android / relay);
- steps to reproduce or a proof of concept;
- impact (e.g. remote command execution, pairing bypass, data disclosure, relay abuse).

We aim to acknowledge reports within 3 working days and to ship a fix or mitigation for confirmed high-severity issues within 30 days. We will credit you in the release notes unless you prefer otherwise.

## Scope

In scope:

- desktop host (`src/`), including phone pairing, device permissions, shell grants and the local IPC surface;
- web / Android client (`web/`, `android/`);
- relay implementations (`scripts/serve-relay.mjs`, `cloudflare-relay/`);
- release artifacts published on GitHub Releases.

Out of scope:

- vulnerabilities in third-party agent CLIs (Codex, Claude Code, Gemini CLI, Antigravity) — report those upstream;
- attacks that require an already compromised OS account on the desktop;
- denial of service against the free public relay by volume alone (please still tell us if you find a cheap amplification).

## Supported versions

Only the latest release receives security fixes during the 0.x series.

## Hardening notes for users

- Pairing links and QR codes are one-time secrets valid for 5 minutes; never share them.
- Revoke lost phones from the desktop **Phone connection** panel.
- Never commit relay tokens (`MY_MATE_ADE_RELAY_TOKEN`), EMQX accounts or your Electron user-data directory.
- Account and environment permissions are scoped to the selected task or checkout. Treat a headless `--access shell` connection as administrative access. Test scripts can change files and use the desktop user's network permissions.
- Desktop and web chat drafts are encrypted on the device with a non-exportable browser key. Scripts with the same origin and access to that profile can still read drafts. Clear site data on shared machines. Android persistence is opt-in.
- Compare publisher fingerprints from an independent source. Keep signing keys out of release assets, source exports and issue attachments. See the [release checklist](docs/release-checklist.md).
