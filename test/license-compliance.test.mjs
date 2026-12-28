// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

function walkFiles(relDir, predicate, out = []) {
  const abs = join(root, relDir);
  if (!existsSync(abs)) return out;
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) walkFiles(rel, predicate, out);
    else if (entry.isFile() && predicate(rel)) out.push(rel);
  }
  return out;
}

test("Repository-wide Apache-2.0 license, NOTICE, TRADEMARK.md, manifests, and UI stay consistent", () => {
  const license = readFileSync(join(root, "LICENSE"), "utf8");
  assert.match(license, /Apache License\s+Version 2\.0, January 2004/);
  assert.match(license, /END OF TERMS AND CONDITIONS/);

  const notice = readFileSync(join(root, "NOTICE"), "utf8");
  assert.match(notice, /My Mate ADE/);
  assert.match(notice, /Copyright 2026 shaw1993/);

  const trademark = readFileSync(join(root, "TRADEMARK.md"), "utf8");
  assert.match(trademark, /Section 6 \(Trademarks\)/);
  assert.match(trademark, /com\.mymate\.ade/);

  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(pkg.license, "Apache-2.0");
  assert.equal(pkg.author, "shaw1993");
  for (const legal of ["LICENSE", "NOTICE", "TRADEMARK.md"]) {
    assert.ok(pkg.files.includes(legal), `package.json files missing ${legal}`);
  }

  const sdkPkg = JSON.parse(readFileSync(join(root, "sdk/package.json"), "utf8"));
  assert.equal(sdkPkg.license, "Apache-2.0");
  assert.equal(sdkPkg.author, "shaw1993");
  assert.ok(sdkPkg.files.includes("LICENSE"));
  assert.ok(sdkPkg.files.includes("NOTICE"));

  const scoop = JSON.parse(readFileSync(join(root, "packaging/scoop/my-mate-ade.json"), "utf8"));
  assert.equal(scoop.license, "Apache-2.0");
  const winget = readFileSync(join(root, "packaging/winget/MyMate.ADE.yaml"), "utf8");
  assert.match(winget, /^License:\s*Apache-2\.0$/m);
  assert.match(winget, /^Publisher:\s*shaw1993$/m);
  assert.match(readFileSync(join(root, "scripts/generate-manifests.mjs"), "utf8"), /Publisher:\s*shaw1993/);
  assert.match(readFileSync(join(root, "scripts/windows-installer.cs"), "utf8"), /SetValue\("Publisher",\s*"shaw1993"/);

  const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
  assert.match(dockerfile, /org\.opencontainers\.image\.licenses="Apache-2\.0"/);
  assert.match(dockerfile, /NOTICE/);
  assert.match(readFileSync(join(root, ".dockerignore"), "utf8"), /^!NOTICE$/m);

  const settingsJs = readFileSync(join(root, "web/settings.js"), "utf8");
  assert.match(settingsJs, /Apache-2\.0 License/);
  assert.doesNotMatch(settingsJs, /MIT License/);

  assert.match(readFileSync(join(root, "CONTRIBUTING.md"), "utf8"), /Apache License, Version 2\.0/);
  assert.match(readFileSync(join(root, "README.md"), "utf8"), /Apache-2\.0/);
  assert.match(readFileSync(join(root, "README.en.md"), "utf8"), /Apache License, Version 2\.0/);
  assert.match(readFileSync(join(root, "android/licenses/NOTICE.txt"), "utf8"), /Copyright 2026 shaw1993/);
});

test("Desktop packagers carry NOTICE/TRADEMARK and keep third-party MIT templates decoupled from root LICENSE", () => {
  const unixScript = readFileSync(join(root, "scripts/package-unix.mjs"), "utf8");
  assert.match(unixScript, /NOTICE/);
  assert.match(unixScript, /TRADEMARK\.md/);
  assert.match(unixScript, /MIT_LICENSE_TEMPLATE/);
  assert.doesNotMatch(unixScript, /readFileSync\(join\(root,\s*"LICENSE"\)/);

  const winScript = readFileSync(join(root, "scripts/package-windows.ps1"), "utf8");
  assert.match(winScript, /'NOTICE'/);
  assert.match(winScript, /'TRADEMARK\.md'/);
  assert.match(winScript, /\$mitTemplate/);
  assert.match(winScript, /AssemblyCompany\("shaw1993"\)/);
  assert.doesNotMatch(winScript, /AssemblyCompany\("My Mate contributors"\)/);
  assert.doesNotMatch(winScript, /Get-Content -LiteralPath \(Join-Path \$root 'LICENSE'\)/);
});

test("First-party source files declare shaw1993 copyright and SPDX-License-Identifier: Apache-2.0 without displacing line-1 directives", () => {
  const targets = [
    ...walkFiles("src", (p) => /\.(?:ts|cjs|mjs|js)$/.test(p)),
    ...walkFiles("web", (p) => !p.startsWith("web/vendor/") && p !== "web/build-info.js" && p.endsWith(".js")),
    "scripts/ade-cli.mjs",
    "cloudflare-relay/worker.mjs",
    ...walkFiles("android/src/main/java", (p) => p.endsWith(".java")),
    ...walkFiles("ios", (p) => p.endsWith(".swift")),
  ];
  assert.ok(targets.length >= (existsSync(join(root, "src/dag/team.ts")) ? 200 : 150));
  const missingSpdx = [];
  const missingCopyright = [];
  for (const rel of targets) {
    const raw = readFileSync(join(root, rel), "utf8");
    const lines = raw.split(/\r?\n/).slice(0, 5);
    if (!lines.some((l) => /SPDX-License-Identifier:\s*Apache-2\.0\b/.test(l))) {
      missingSpdx.push(rel);
    }
    if (!lines.some((l) => /^\/\/\s*Copyright 2026 shaw1993\b/.test(l))) {
      missingCopyright.push(rel);
    }
    if (rel === "scripts/ade-cli.mjs") assert.ok(lines[0].startsWith("#!"), "shebang must remain on line 1");
    if (rel === "ios/Package.swift") assert.ok(lines[0].startsWith("// swift-tools-version:"), "swift-tools-version must remain on line 1");
  }
  assert.deepEqual(missingSpdx, []);
  assert.deepEqual(missingCopyright, []);
});
