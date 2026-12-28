// Copy only the files used by the desktop CLI and the Android pairing panel.
// Standalone packagers opt in with MY_MATE_ADE_BUNDLE_APK=release (or debug).
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareWebAssets, readSha256Sidecar, readZipFileMap, sha256File } from "./build-release.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

export function stageCompanions(appDir, flavor, repoRoot = root) {
  const relay = join(appDir, "cloudflare-relay");
  mkdirSync(relay, { recursive: true });
  for (const name of ["worker.mjs", "wrangler.jsonc"]) {
    copyFileSync(join(repoRoot, "cloudflare-relay", name), join(relay, name));
  }
  if (!flavor) return;
  const { version } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  if (!/^\d+\.\d+\.\d+$/.test(version) || !["release", "debug"].includes(flavor)) {
    throw new Error("Invalid version or MY_MATE_ADE_BUNDLE_APK (expected release or debug)");
  }
  const filename = `My-Mate-ADE-${version}-${flavor}.apk`;
  const apk = join(repoRoot, "dist", filename);
  const hash = readSha256Sidecar(apk + ".sha256");
  if (!hash || !lstatSync(apk).isFile() || sha256File(apk) !== hash) throw new Error(`Missing or mismatched SHA-256 for ${filename}`);
  const files = readZipFileMap(apk);
  if (!files.has("AndroidManifest.xml") || !files.has("classes.dex") ||
      [...files.keys()].some((name) => /(?:^|\/)hosted-relay\.local\.json$/i.test(name))) {
    throw new Error(`Invalid Android application or personal relay configuration in ${filename}`);
  }
  const web = join(appDir, "web");
  const desktopWeb = new Map();
  for (const rel of readdirSync(web, { recursive: true })) {
    const full = join(web, rel);
    if (lstatSync(full).isFile()) desktopWeb.set("resources/app/web/" + rel.replaceAll("\\", "/"), readFileSync(full));
  }
  const parity = compareWebAssets(desktopWeb, files);
  if (!parity.ok) throw new Error(`Cannot bundle stale APK ${filename}: ${parity.errors.join("\n")}`);
  const dest = join(appDir, "dist", filename);
  copyFileSync(apk, dest);
  if (sha256File(dest) !== hash) throw new Error(`APK changed while packaging ${filename}`);
  writeFileSync(dest + ".sha256", hash + "  " + filename + "\n", "ascii");
  return { filename, sha256: hash, shared_files: parity.shared_files };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = stageCompanions(process.argv[2], process.env.MY_MATE_ADE_BUNDLE_APK);
  if (result) console.log(`Bundled ${result.filename} (${result.shared_files} matching assets, SHA-256 ${result.sha256})`);
}
