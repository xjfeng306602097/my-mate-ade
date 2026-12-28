import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import buildFiles from "../src/build-files.cjs";

const root = fileURLToPath(new URL("../", import.meta.url));
export function clientInfo(repo) {
  const { version } = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  return { version, source_fingerprint: buildFiles.sourceDigest(repo).sha256 };
}
export const clientScript = info => "globalThis.adeClientBuild = Object.freeze(" + JSON.stringify(info) + ");\n";

export function writeClientBuild(repo) {
  const info = clientInfo(repo);
  writeFileSync(join(repo, "web", "build-info.js"), clientScript(info));
  return info;
}

export const runtimeModules = [
  "dist/core.js", "dist/main.js", "dist/tournament-selection.js", "dist/task-cli.js", "dist/task-client.js",
  "dist/orchestrator-spi.js", "dist/orchestrator-loader.js", "dist/project-tests.js", "dist/ci-log.js",
  "dist/atomic-publish.js", "dist/playbook-schema.js",
  "dist/build-files.cjs", "dist/build-identity.js", "dist/install-check.js", "dist/tournament-suite.js",
  "dist/workbench-checks.js", "dist/host-graph.js", "dist/integration-checks.js", "dist/preload.cjs",
  "dist/compat-stream.js", "dist/sdk.js", "dist/desktop-updates.js",
  "dist/agents/browser-access.js", "dist/agents/codex-browser.js",
  "dist/github-review.js", "dist/playbook-bundle.js", "dist/phone/companion-apk.js",
  "dist/terminal-bridge.js", "dist/terminal-worker.js", "web/first-task.js",
  "web/terminal-layout.js", "web/github-review.js", "web/vendor/editor.js",
  "web/vendor/editor-language.js", "web/vendor/editor.LICENSE.txt",
  "web/index.html", "web/app.js", "web/build-info.js", "web/limits.js", "web/chat-drafts.js", "web/workbench-checks.js",
];

function validateStamp(previous, info, runtime) {
  if (previous.source_fingerprint !== info.source_fingerprint || previous.version !== info.version ||
      previous.runtime_fingerprint !== runtime.sha256 || previous.runtime_files !== runtime.file_count ||
      !Number.isFinite(Date.parse(previous.built_at))) throw Error("Stale or inconsistent host build. Run npm run build.");
  return previous;
}

export function checkPackagedBuild(repo, paths, read, manifest) {
  const info = clientInfo(repo);
  if (read("web/build-info.js").toString("utf8") !== clientScript(info))
    throw Error("Packaged client fingerprint differs from the current source.");
  return validateStamp(JSON.parse(read(manifest).toString("utf8")), info, buildFiles.runtimeEntries(paths, read));
}

function writeStamp(file, data) {
  const tmp = file + "." + randomUUID() + ".tmp";
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
  renameSync(tmp, file);
}

// Fingerprint the final staged tree, including the packaged CLI and launcher.
// The web stamp is written before compilation so a source change during the
// build cannot silently give an older executable the new source identity.
export function writeHostBuild(repo, app, checkOnly = false) {
  const info = clientInfo(repo);
  for (const name of [...runtimeModules,
    ...(process.platform === "win32" ? ["dist/agents/ade-job.exe"] : [])]) {
    if (!existsSync(join(app, name))) throw Error("Missing runtime file: " + name);
  }
  if (readFileSync(join(app, "web/build-info.js"), "utf8") !== clientScript(info))
    throw Error("Client and source fingerprint differ. Rebuild the client and host together.");
  const runtime = buildFiles.runtimeDigest(app);
  const file = join(app, "dist", "build-info.json");
  const data = { ...info, built_at: new Date().toISOString(), runtime_fingerprint: runtime.sha256, runtime_files: runtime.file_count };
  // tar -O concatenates members in archive order. Record their lengths so
  // verifiers can recompute the runtime digest in one bounded, read-only pass.
  if (process.platform === "linux" && resolve(repo) !== resolve(app)) {
    data.runtime_sizes = Object.fromEntries(buildFiles.runtimePaths(app).sort().map(name=>[name,statSync(join(app,name)).size]));
  }
  // npm deliberately excludes executable binaries. Never let its smaller
  // manifest mask a missing launcher in a desktop distribution or checkout.
  if (resolve(repo) === resolve(app)) {
    const cliFile = join(app, "dist", "cli-build-info.json");
    const cli = buildFiles.runtimeDigest(app, true);
    if (checkOnly) validateStamp(JSON.parse(readFileSync(cliFile, "utf8")), info, cli);
    else writeStamp(cliFile, { ...data, runtime_fingerprint:cli.sha256, runtime_files:cli.file_count });
  }
  if (checkOnly) return validateStamp(JSON.parse(readFileSync(file, "utf8")), info, runtime);
  writeStamp(file, data);
  return data;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , arg, target] = process.argv;
  if (arg === "--client") writeClientBuild(root);
  else {
    const info = writeHostBuild(root, resolve((arg === "--check" ? target : arg) || root), arg === "--check");
    console.log("ADE", info.version, info.source_fingerprint.slice(0, 12), info.runtime_files, "runtime files");
  }
}
