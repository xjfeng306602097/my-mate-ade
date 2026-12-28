# Contributing to My Mate ADE

Thanks for your interest! Issues and pull requests in English or Chinese are both welcome. / 欢迎用中文或英文提交 Issue 和 PR。

## Development setup

Requirements: Node.js 22.13+ (22.12 works), npm 10, Windows x64 for the desktop package. Android builds need JDK 17+ and Android SDK platform 35 / build-tools 35.0.0.

```powershell
npm ci
npm run dev      # build + launch Electron
npm run check    # syntax checks, TypeScript build and Node tests
npm run android  # optional: build the debug APK
```

Tests use temporary directories and simulated local processes; they never call paid models.

> Tip: if you are running ADE from the same checkout (e.g. you use it daily with a paired phone), run tests from a separate clone. `npm run build` rewrites `dist/`, which the running app loads from.

## Pull requests

1. Open an issue first for anything larger than a bug fix, so we can agree on the approach.
2. Keep PRs focused; one logical change per PR.
3. Run `npm run check` and make sure it passes.
4. Add or update tests under `test/` for behavior changes.
5. Update `README.md` / `CHANGELOG.md` when user-visible behavior changes.
6. Never include credentials, relay tokens, pairing links or personal user-data in code, tests, screenshots or logs.

## Areas that need extra care

Changes touching these areas get a stricter review — please describe the threat model in the PR:

- `src/phone/` (pairing, encryption, permissions, shell grants)
- relays (`scripts/serve-relay.mjs`, `cloudflare-relay/`)
- anything that runs shell commands or writes outside a project directory

## Reporting security issues

See [SECURITY.md](SECURITY.md). Do not file public issues for vulnerabilities.

## License & Contributor Terms

My Mate ADE is licensed under the [Apache License, Version 2.0](LICENSE).

By submitting any Contribution (including pull requests, patches, issues, or documentation) to this repository, you agree to the following terms:

1. **Inbound = Outbound (Apache-2.0 Section 5)**: Your Contribution is intentionally submitted for inclusion under the terms of the [Apache License, Version 2.0](LICENSE) (including the copyright license in Section 2 and the patent license in Section 3), without any additional terms or conditions, unless covered by a separate written agreement with the project maintainers.
2. **Rights & Origin (Developer Certificate of Origin)**: You represent that you have the legal right to submit the Contribution — either you created it yourself, or you have permission from your employer or the original author to submit it under Apache-2.0, and any third-party code included is clearly attributed and compatible with Apache-2.0. You are encouraged to sign off your commits with `git commit -s` (`Signed-off-by: Your Name <email>`).
3. **Attribution & Trademarks**: Contributions remain subject to the project's [NOTICE](NOTICE) file and [Trademark Policy](TRADEMARK.md); submitting a Contribution does not grant permission to use My Mate ADE trademarks or brand assets.
