#!/usr/bin/env node
/**
 * Copies web/ assets into ios/www/ (or --out <dir>) for a lightweight iOS WKWebView / Capacitor shell,
 * expanding index.html CSP `connect-src 'self'` -> `connect-src 'self' ws: wss:` to match Android & PhoneHost.
 *
 * Usage:
 *   node scripts/prepare-ios-web.mjs [--check] [--out <dir>]
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const REQUIRED_WEB = [
  "index.html",
  "app.js",
  "client.js",
  "remote.js",
  "protocol.js",
  "browser-vault.js",
  "manifest.webmanifest",
  "sw.js",
  "logo.svg",
  "apple-touch-icon.png",
  "icon-192.png",
  "icon-512.png",
];
const ASSET_EXT_RE = /\.(js|css|svg|png|html|txt|webmanifest)$/i;

export function validateIosScaffold(repoRoot = root) {
  const errors = [];
  const cfgPath = join(repoRoot, "ios", "capacitor.config.json");
  if (!existsSync(cfgPath)) {
    errors.push("Missing ios/capacitor.config.json");
  } else {
    try {
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      if (cfg.appId !== "com.mymate.ade") errors.push(`Unexpected capacitor appId: ${cfg.appId}`);
      if (cfg.webDir !== "www") errors.push(`Unexpected capacitor webDir: ${cfg.webDir}`);
      if (!Array.isArray(cfg.server?.allowNavigation) || cfg.server.allowNavigation.length !== 0) {
        errors.push("capacitor server.allowNavigation must stay an empty array (restrict WebView navigation).");
      }
    } catch (err) {
      errors.push(`Invalid ios/capacitor.config.json: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const webDir = join(repoRoot, "web");
  for (const rel of REQUIRED_WEB) {
    if (!existsSync(join(webDir, rel))) errors.push(`Missing required web asset: web/${rel}`);
  }
  const indexPath = join(webDir, "index.html");
  if (existsSync(indexPath) && !readFileSync(indexPath, "utf8").includes("connect-src 'self'")) {
    errors.push("web/index.html missing expected `connect-src 'self'` CSP directive.");
  }
  return { ok: errors.length === 0, errors };
}

export function syncIosWebAssets(repoRoot = root, outDir = join(repoRoot, "ios", "www"), { skipVendor = false } = {}) {
  const check = validateIosScaffold(repoRoot);
  if (!check.ok) throw new Error(check.errors.join("\n"));
  if (!skipVendor) {
    execFileSync(process.execPath, [join(repoRoot, "scripts", "prepare-preview.mjs")], { stdio: "inherit" });
    execFileSync(process.execPath, [join(repoRoot, "scripts", "prepare-terminal.mjs")], { stdio: "inherit" });
  }
  const target = resolve(outDir);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  let count = 0;
  function walk(srcDir, relPrefix) {
    for (const ent of readdirSync(srcDir, { withFileTypes: true })) {
      const src = join(srcDir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(src, rel);
      } else if (ent.isFile() && ASSET_EXT_RE.test(ent.name) && !/(?:\.d\.ts|\.(?:test|spec)\.)/i.test(ent.name)) {
        const dst = join(target, rel);
        mkdirSync(dirname(dst), { recursive: true });
        if (rel === "index.html") {
          const html = readFileSync(src, "utf8");
          writeFileSync(dst, html.replace("connect-src 'self'", "connect-src 'self' ws: wss:"), "utf8");
        } else {
          copyFileSync(src, dst);
        }
        count++;
      }
    }
  }
  walk(join(repoRoot, "web"), "");
  return { outDir: target, count };
}

function main() {
  const checkOnly = process.argv.includes("--check");
  const outIdx = process.argv.indexOf("--out");
  const outDir = outIdx >= 0 && process.argv[outIdx + 1] ? resolve(process.argv[outIdx + 1]) : join(root, "ios", "www");
  if (checkOnly) {
    const res = validateIosScaffold(root);
    if (!res.ok) {
      for (const e of res.errors) console.error("  - " + e);
      process.exit(1);
    }
    console.log(`iOS scaffold check passed (${REQUIRED_WEB.length} required web assets + capacitor.config.json).`);
    return;
  }
  const res = syncIosWebAssets(root, outDir);
  console.log(`Synced ${res.count} web assets to ${res.outDir} (CSP expanded for ws:/wss:).`);
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  main();
}
