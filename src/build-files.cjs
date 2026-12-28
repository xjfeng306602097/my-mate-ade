// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// Shared by the release tools, the running host and the offline doctor. Never
// include local relay settings, profile data, generated archives or Git state.
const { createHash } = require("node:crypto");
const { existsSync, readFileSync, readdirSync } = require("node:fs");
const { join } = require("node:path");

function filesUnder(root, dir, keep) {
  const files = [];
  if (!existsSync(join(root, dir))) return files;
  for (const item of readdirSync(join(root, dir), { withFileTypes: true })) {
    const rel = dir + "/" + item.name;
    if (item.isDirectory()) files.push(...filesUnder(root, rel, keep));
    else if (item.isFile() && keep(rel)) files.push(rel);
  }
  return files;
}

function digest(files, read) {
  const hash = createHash("sha256");
  for (const path of files.sort()) {
    const sum = createHash("sha256").update(read(path)).digest("hex");
    hash.update(path + "\0" + sum + "\n");
  }
  return { sha256: hash.digest("hex"), file_count: files.length };
}

function sourceDigest(root) {
  const inputs = ["package.json", "package-lock.json", "tsconfig.json", "LICENSE", "NOTICE",
    "scripts/ade-cli.mjs", "scripts/prepare-preview.mjs", "scripts/prepare-terminal.mjs",
    "scripts/prepare-editor.mjs", "scripts/codemirror-entry.mjs", "scripts/editor-intelligence.mjs", "scripts/editor-language.mjs",
    "scripts/build-info.mjs", "scripts/build-android.mjs", "scripts/verify-release-signatures.mjs", "scripts/verify-macos-release.mjs", "scripts/verify-windows-release.ps1", "scripts/build-windows-job.mjs",
    "scripts/package-windows.ps1", "scripts/windows-installer.cs", "scripts/windows-cli.cs", "scripts/package-unix.mjs",
    "scripts/stage-companions.mjs", "cloudflare-relay/worker.mjs", "cloudflare-relay/wrangler.jsonc"];
  return digest([
    ...inputs.filter(f => existsSync(join(root, f))),
    ...filesUnder(root, "src", f => !/\.(test|spec)\./i.test(f)),
    ...filesUnder(root, "web", f => f !== "web/build-info.js" && !f.startsWith("web/vendor/") && !/\.(test|spec)\./i.test(f)),
    ...filesUnder(root, "android/src", () => true),
  ], path => readFileSync(join(root, path)));
}

function runtimeFile(path) {
  return path === "package.json" || path === "scripts/ade-cli.mjs" || path === "dist/agents/ade-job.exe" ||
    /^web\/.*\.(js|css|html|svg|png|webmanifest|LICENSE\.txt)$/.test(path) || /^dist\/.*\.(js|cjs)$/.test(path);
}

function runtimePaths(root, cliOnly = false) {
  return ["package.json", "scripts/ade-cli.mjs", ...filesUnder(root, "web", runtimeFile),
    ...filesUnder(root, "dist", f => runtimeFile(f) && !(cliOnly && f.endsWith(".exe")))];
}

function runtimeDigest(root, cliOnly = false) {
  return digest(runtimePaths(root, cliOnly), path => readFileSync(join(root, path)));
}

function runtimeEntries(paths, read) {
  return digest([...paths].filter(runtimeFile), read);
}

module.exports = { sourceDigest, runtimeDigest, runtimeEntries, runtimePaths, runtimeFile };
