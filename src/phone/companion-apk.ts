// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { zipEntries } from "../adapter-archives.js";
import buildFiles from "../build-files.cjs";
import { hostBuild } from "../build-identity.js";

type Identity = { version?: string; source_fingerprint?: string; status: string };
type Candidate = { path: string; filename: string; source_fingerprint?: string; verifiedBytes?: Buffer; issue?: string };
const blocked = (issue: string): Candidate => ({ path: "", filename: "", issue });
const mismatch = "安装包与当前运行的桌面构建不一致，已停止提供下载。";

// Validate bytes without extracting anything. The digest detects damaged or
// replaced files. Publisher identity is verified separately at release time.
function matchesClient(root: string, apk: Buffer, version: string, source_fingerprint: string) {
  const stamp = "globalThis.adeClientBuild = Object.freeze(" + JSON.stringify({version, source_fingerprint}) + ");\n";
  const expected = new Set(buildFiles.runtimePaths(root).filter(path => path.startsWith("web/")));
  const seen = new Set<string>();
  for (const {rawName, slice, method, uncompressedSize} of zipEntries(apk, root, true)) {
    if (seen.has(rawName) || rawName.includes("\\") || /(^|\/)hosted-relay\.local\.json$/i.test(rawName)) return false;
    seen.add(rawName);
    if (!rawName.startsWith("assets/web/")) continue;
    const rel = rawName.slice(7);
    if (!expected.delete(rel)) return false;
    let target = readFileSync(join(root, rel));
    if (rel === "web/index.html")
      target = Buffer.from(target.toString("utf8").replace("connect-src 'self'", "connect-src 'self' ws: wss:"));
    if (target.length !== uncompressedSize || (method !== 0 && method !== 8)) return false;
    const bytes = method === 0 ? slice : inflateRawSync(slice, {maxOutputLength: Math.max(1, target.length)});
    if (!target.equals(bytes) || (rel === "web/build-info.js" && bytes.toString("utf8") !== stamp)) return false;
  }
  return !expected.size && ["AndroidManifest.xml", "classes.dex", "assets/web/build-info.js", "assets/web/index.html"]
    .every(name => seen.has(name));
}

export function companionApk(root: string, extraDirs: string[] = [], build: (refresh?: boolean) => Identity = hostBuild) {
  const dirs = [...new Set([join(root, "dist"), ...extraDirs])];
  const cache = new Map<string, { key: string; result: Candidate }>();
  return (download = false): Candidate | undefined => {
    const {version, source_fingerprint, status} = build(download);
    if (status !== "current" || !version || !/^\d+\.\d+\.\d+$/.test(version) ||
        !source_fingerprint || !/^[a-f0-9]{64}$/.test(source_fingerprint)) return blocked(mismatch);
    let failure: Candidate | undefined;
    for (const flavor of ["release", "debug"]) {
      const filename = "My-Mate-ADE-" + version + "-" + flavor + ".apk";
      for (const dir of dirs) {
        const path = join(dir, filename);
        try {
          const stat = lstatSync(path, {throwIfNoEntry: false});
          if (!stat) continue;
          const checksum = lstatSync(path + ".sha256");
          if (!stat.isFile() || !checksum.isFile() || !stat.size || stat.size > 128 * 1024 * 1024 || checksum.size > 512)
            throw Error("Invalid APK");
          const key = [source_fingerprint, stat.size, stat.ctimeMs, stat.mtimeMs, checksum.ctimeMs, checksum.mtimeMs].join("/");
          const cached = cache.get(path);
          if (!download && cached?.key === key) {
            if (!cached.result.issue) return cached.result;
            failure = cached.result;
            continue;
          }
          const bytes = readFileSync(path);
          const proof = readFileSync(path + ".sha256", "utf8").trim().split(/[ \t]+/);
          const valid = (proof.length === 1 || (proof.length === 2 && proof[1] === filename)) &&
            createHash("sha256").update(bytes).digest("hex") === proof[0].toLowerCase();
          const result: Candidate = !valid ? blocked("安装包 SHA-256 不一致，已停止提供下载。")
            : matchesClient(root, bytes, version, source_fingerprint) ? {path, filename, source_fingerprint} : blocked(mismatch);
          cache.set(path, {key, result});
          // Serve the exact snapshot we checked, even if the path changes
          // between displaying a QR code and receiving the download request.
          if (!result.issue) return download ? {...result, verifiedBytes: bytes} : result;
          failure = result;
        } catch {
          failure = blocked("无法校验安装包或其 SHA-256 文件，已停止提供下载。");
        }
      }
    }
    return failure;
  };
}
