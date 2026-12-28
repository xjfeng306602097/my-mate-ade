// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

type PkgMeta = {
  version?: string;
  repository?: string | { url?: string };
};

function readPkgMeta(): PkgMeta {
  try {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as PkgMeta;
  } catch {
    return {};
  }
}

function readAppVersion(): string {
  const pkg = readPkgMeta();
  if (typeof pkg.version === "string" && pkg.version.trim()) return pkg.version.trim();
  return "1.0.0";
}

function resolveGithubRepo(): string {
  const envRepo = process.env.MY_MATE_ADE_GITHUB_REPO?.trim();
  if (envRepo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(envRepo)) return envRepo;
  const pkg = readPkgMeta();
  const rawRepo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url || "";
  const m = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(rawRepo);
  if (m) return m[1];
  return "my-mate-ade/my-mate-ade";
}

export const APP_VERSION: string = readAppVersion();

export type UpdateChannel = "stable" | "beta";

export function compareSemver(a: string, b: string): number {
  const split = (v: string) => {
    const cleaned = v.trim().replace(/^v/i, "");
    const dash = cleaned.indexOf("-");
    const core = (dash >= 0 ? cleaned.slice(0, dash) : cleaned)
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
    const pre = dash >= 0 ? cleaned.slice(dash + 1).split(".") : [];
    return { core, pre };
  };
  const pa = split(a);
  const pb = split(b);
  for (let i = 0; i < 3; i++) {
    const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1; // stable > prerelease
  if (!pb.pre.length) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia) ? Number(ia) : NaN;
    const nb = /^\d+$/.test(ib) ? Number(ib) : NaN;
    if (!Number.isNaN(na) && !Number.isNaN(nb)) {
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (ia !== ib) {
      return ia > ib ? 1 : -1;
    }
  }
  return 0;
}

export type ReleaseArtifactTarget = {
  id: string;
  target: "desktop" | "mobile" | "sdk";
  platform: string;
  os: NodeJS.Platform | "android" | "any";
  arch: string;
  kind?: "installer";
  signed_release?: boolean;
  required: boolean;
  filename: string;
};

// Keep aligned with scripts/build-release.mjs getReleaseArtifacts() and .github/workflows/release.yml.
export function getReleaseArtifactTargets(version: string): ReleaseArtifactTarget[] {
  const cleanVer = version.trim().replace(/^v/i, "");
  return [
    { id: "windows-x64", target: "desktop", platform: "windows-x64", os: "win32", arch: "x64", required: true, filename: `My-Mate-ADE-${cleanVer}-Windows-x64.zip` },
    { id: "windows-x64-setup", target: "desktop", platform: "windows-x64", os: "win32", arch: "x64", kind: "installer", required: true, filename: `My-Mate-ADE-${cleanVer}-Windows-x64-Setup.exe` },
    { id: "macos-arm64", target: "desktop", platform: "macos-arm64", os: "darwin", arch: "arm64", required: true, filename: `My-Mate-ADE-${cleanVer}-macOS-arm64.zip` },
    { id: "linux-x64", target: "desktop", platform: "linux-x64", os: "linux", arch: "x64", required: true, filename: `My-Mate-ADE-${cleanVer}-Linux-x64.tar.gz` },
    { id: "android-release", target: "mobile", platform: "android", os: "android", arch: "any", signed_release: true, required: false, filename: `My-Mate-ADE-${cleanVer}-release.apk` },
    { id: "android-debug", target: "mobile", platform: "android", os: "android", arch: "any", signed_release: false, required: false, filename: `My-Mate-ADE-${cleanVer}-debug.apk` },
    { id: "node-sdk", target: "sdk", platform: "node", os: "any", arch: "any", required: false, filename: `my-mate-ade-sdk-${cleanVer}.tgz` },
  ];
}

export type PublicReleaseDownloads = {
  windows_x64: string;
  windows_x64_setup: string;
  macos_arm64: string;
  linux_x64: string;
  android_apk: string;
  android_release_apk: string;
  sha256sums_url: string;
  manifest_url: string;
  recommended_url: string;
  recommended_filename: string;
  recommended_available: boolean;
  available_assets?: string[];
};

function candidateArtifactsForHost(
  cleanVer: string,
  platform: NodeJS.Platform,
  arch: string,
  includeExtended: boolean
): string[] {
  if (platform === "darwin") {
    if (arch === "arm64") return [`My-Mate-ADE-${cleanVer}-macOS-arm64.zip`];
    return includeExtended && arch === "x64" ? [`My-Mate-ADE-${cleanVer}-macOS-x64.zip`] : [];
  }
  if (platform === "linux") {
    if (arch === "x64") return [`My-Mate-ADE-${cleanVer}-Linux-x64.tar.gz`];
    return includeExtended && arch === "arm64" ? [`My-Mate-ADE-${cleanVer}-Linux-arm64.tar.gz`] : [];
  }
  if (platform === "win32") {
    if (arch === "x64") {
      return [`My-Mate-ADE-${cleanVer}-Windows-x64.zip`, `My-Mate-ADE-${cleanVer}-Windows-x64-Setup.exe`];
    }
    if (arch === "arm64") {
      return includeExtended
        ? [`My-Mate-ADE-${cleanVer}-Windows-arm64.zip`, `My-Mate-ADE-${cleanVer}-Windows-x64.zip`, `My-Mate-ADE-${cleanVer}-Windows-x64-Setup.exe`]
        : [`My-Mate-ADE-${cleanVer}-Windows-x64.zip`];
    }
    return [];
  }
  return [];
}

export function resolvePlatformArtifactName(
  version: string,
  platform: NodeJS.Platform = process.platform,
  arch?: string,
  publishedAssets?: readonly string[]
): string {
  const cleanVer = version.trim().replace(/^v/i, "");
  const effectiveArch = arch ?? (platform === process.platform ? process.arch : platform === "darwin" ? "arm64" : "x64");
  if (Array.isArray(publishedAssets)) {
    const published = new Set(publishedAssets.map((a) => String(a || "").trim()).filter(Boolean));
    for (const candidate of candidateArtifactsForHost(cleanVer, platform, effectiveArch, true)) {
      if (published.has(candidate)) return candidate;
    }
    return "";
  }
  const official = new Set(getReleaseArtifactTargets(cleanVer).map((t) => t.filename));
  for (const candidate of candidateArtifactsForHost(cleanVer, platform, effectiveArch, false)) {
    if (official.has(candidate)) return candidate;
  }
  return "";
}

export function resolvePublicDownloadUrls(
  repo: string,
  version: string,
  platform: NodeJS.Platform = process.platform,
  arch?: string,
  publishedAssets?: readonly string[]
): PublicReleaseDownloads {
  const cleanVer = version.trim().replace(/^v/i, "");
  const base = `https://github.com/${repo}/releases/download/v${cleanVer}`;
  const targets = new Map(getReleaseArtifactTargets(cleanVer).map((t) => [t.id, t.filename]));
  const windows_x64 = `${base}/${targets.get("windows-x64")}`;
  const windows_x64_setup = `${base}/${targets.get("windows-x64-setup")}`;
  const macos_arm64 = `${base}/${targets.get("macos-arm64")}`;
  const linux_x64 = `${base}/${targets.get("linux-x64")}`;
  const android_apk = `${base}/${targets.get("android-debug")}`;
  const android_release_apk = `${base}/${targets.get("android-release")}`;
  const recommended_filename = resolvePlatformArtifactName(cleanVer, platform, arch, publishedAssets);
  const recommended_available = Boolean(recommended_filename);
  const recommended_url = recommended_available ? `${base}/${recommended_filename}` : "";
  return {
    windows_x64,
    windows_x64_setup,
    macos_arm64,
    linux_x64,
    android_apk,
    android_release_apk,
    sha256sums_url: `${base}/SHA256SUMS.txt`,
    manifest_url: `${base}/release-manifest.json`,
    recommended_url,
    recommended_filename,
    recommended_available,
    ...(Array.isArray(publishedAssets) ? { available_assets: [...new Set(publishedAssets.map((a) => String(a || "").trim()).filter(Boolean))] } : {}),
  };
}

export function parseSha256Sums(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of String(raw || "").split(/\r?\n/)) {
    const m = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (!m) continue;
    const name = m[2].trim();
    if (out.has(name)) throw Object.assign(new Error("校验清单中存在重复的文件名，已停止下载。"), {status:422});
    out.set(name, m[1].toLowerCase());
  }
  return out;
}

export function verifyArtifactChecksum(bytes: Buffer | Uint8Array, expectedSha256: string): { ok: boolean; actual: string; expected: string } {
  const actual = createHash("sha256").update(bytes).digest("hex");
  const expected = String(expectedSha256 || "").trim().toLowerCase();
  return { ok: /^[a-f0-9]{64}$/.test(expected) && actual === expected, actual, expected };
}

const SAFE_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?$/;
const SAFE_ARTIFACT_NAME_RE = /^My-Mate-ADE-[0-9A-Za-z._-]{1,96}\.(?:zip|exe|tar\.gz|dmg|apk)$/;
const ZERO_SHA256 = "0".repeat(64);
const MAX_UPDATE_BYTES = 256 * 1024 * 1024;
const MAX_SUMS_BYTES = 1024 * 1024;

export function writeAllSync(fd: number, data: Uint8Array): void {
  let offset = 0;
  while (offset < data.byteLength) {
    const written = writeSync(fd, data, offset, data.byteLength - offset);
    if (written <= 0) {
      throw new Error("写入磁盘失败（写入字节数为 0）。");
    }
    offset += written;
  }
}

export async function hashFileChunked(filePath: string, highWaterMark = 256 * 1024): Promise<{ sha256: string; size: number }> {
  const hasher = createHash("sha256");
  let size = 0;
  const stream = createReadStream(filePath, { highWaterMark });
  for await (const chunk of stream) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Uint8Array);
    size += buf.byteLength;
    hasher.update(buf);
  }
  return { sha256: hasher.digest("hex"), size };
}

// ponytail: in-process single-flight map; cross-process concurrency stays safe via unique tmpPath + atomic rename.
const inFlightDownloads = new Map<string, { source: string; promise: Promise<VerifiedUpdateDownload> }>();

export type VerifiedUpdateDownload = {
  ok: true;
  version: string;
  filename: string;
  path: string;
  sha256: string;
  size: number;
  verified: true;
  reused?: boolean;
  message: string;
};

export function resolveUpdateFileInStore(storeDir: string, rawPath: string): string {
  const updatesRoot = resolve(storeDir, "updates");
  if (!existsSync(updatesRoot)) {
    throw Object.assign(new Error("本机尚未下载更新包。"), { status: 404 });
  }
  const realRoot = realpathSync(updatesRoot);
  const candidate = resolve(rawPath);
  if (!existsSync(candidate)) {
    throw Object.assign(new Error("找不到已下载的更新安装包。"), { status: 404 });
  }
  const realTarget = realpathSync(candidate);
  if (!realTarget.startsWith(realRoot + sep)) {
    throw Object.assign(new Error("仅允许访问 ADE 更新缓存目录内的文件。"), { status: 403 });
  }
  return realTarget;
}

export async function downloadAndVerifyRelease(opts: {
  storeDir: string;
  version: string;
  repo?: string;
  filename?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  publishedAssets?: readonly string[];
  maxBytes?: number;
  baseUrlOverride?: string;
  allowLocalhostUrl?: boolean;
  fetchFn?: typeof fetch;
}): Promise<VerifiedUpdateDownload> {
  const cleanVer = String(opts.version || "").trim().replace(/^v/i, "");
  if (!SAFE_VERSION_RE.test(cleanVer)) {
    throw Object.assign(new Error(`无效的版本号：${opts.version}`), { status: 400 });
  }
  const repo = typeof opts.repo === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(opts.repo.trim())
    ? opts.repo.trim()
    : resolveGithubRepo();
  const targetPlatform = opts.platform ?? process.platform;
  const targetArch = opts.arch ?? (targetPlatform === process.platform ? process.arch : targetPlatform === "darwin" ? "arm64" : "x64");
  const filename = opts.filename?.trim() || resolvePlatformArtifactName(cleanVer, targetPlatform, targetArch, opts.publishedAssets);
  if (!filename) {
    throw Object.assign(
      new Error(`当前平台（${targetPlatform}/${targetArch}）暂无官方预构建更新包，请前往 Releases 页面下载或使用 npm/源码方式更新。`),
      { status: 400 }
    );
  }
  if (!SAFE_ARTIFACT_NAME_RE.test(filename)) {
    throw Object.assign(new Error(`非法更新包文件名：${filename}`), { status: 400 });
  }
  const maxBytes = typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
    ? Math.min(Math.floor(opts.maxBytes), MAX_UPDATE_BYTES)
    : MAX_UPDATE_BYTES;
  const baseUrl = (opts.baseUrlOverride?.trim() || `https://github.com/${repo}/releases/download/v${cleanVer}`).replace(/\/+$/, "");
  const assertSafeUrl = (rawUrl: string) => {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw Object.assign(new Error("更新下载地址无效。"), { status: 400 });
    }
    const isLocal = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1" || parsed.hostname === "[::1]";
    if (parsed.protocol !== "https:" && !(opts.allowLocalhostUrl && parsed.protocol === "http:" && isLocal)) {
      throw Object.assign(new Error("出于安全限制，仅允许通过 HTTPS 下载更新包。"), { status: 400 });
    }
    return parsed.toString();
  };

  const sumsUrl = assertSafeUrl(`${baseUrl}/SHA256SUMS.txt`);
  const archiveUrl = assertSafeUrl(`${baseUrl}/${filename}`);
  const targetDir = join(resolve(opts.storeDir), "updates", `v${cleanVer}`);
  const targetPath = join(targetDir, filename);
  const sidecarPath = `${targetPath}.sha256`;
  const sidecarLabel = `${filename}.sha256`;
  const checkFolders = () => {
    for (const folder of [dirname(targetDir),targetDir]) {
      const entry = lstatSync(folder, {throwIfNoEntry:false});
      if (entry && !entry.isDirectory()) {
        throw Object.assign(new Error("更新缓存目录无效，请在电脑上检查目录或链接。"), {status:409});
      }
    }
  };
  const assertRegularOrMissing = (filePath: string, label: string) => {
    const stat = lstatSync(filePath, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) {
      const kind = stat.isDirectory() ? "同名目录" : "非普通文件";
      throw Object.assign(new Error(`更新缓存目标 ${label} 已存在${kind}，已拒绝覆盖且未删除现有内容，请先手动处理。`), { status: 409 });
    }
    return stat;
  };
  const flightKey = process.platform === "win32" ? resolve(targetPath).toLowerCase() : resolve(targetPath);
  const sourceKey = `${repo}|${baseUrl}`;
  const existingFlight = inFlightDownloads.get(flightKey);
  if (existingFlight) {
    if (existingFlight.source === sourceKey) return existingFlight.promise;
    throw Object.assign(new Error("该更新包正在下载中，请稍候重试。"), { status: 409 });
  }

  const run = async (): Promise<VerifiedUpdateDownload> => {
    checkFolders();
    assertRegularOrMissing(targetPath, filename);
    const fetchImpl = opts.fetchFn ?? fetch;

    const sumsRes = await fetchImpl(sumsUrl, {
      headers: { "user-agent": `my-mate-ade/${APP_VERSION}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!sumsRes.ok) {
      await sumsRes.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`无法获取 SHA256SUMS.txt 校验清单（HTTP ${sumsRes.status}），已中止下载。`), { status: 502 });
    }
    if (sumsRes.url) {
      try {
        assertSafeUrl(sumsRes.url);
      } catch (err) {
        await sumsRes.body?.cancel?.().catch(() => {});
        throw err;
      }
    }
    const sumsLen = Number.parseInt(sumsRes.headers?.get?.("content-length") || "", 10);
    if (Number.isFinite(sumsLen) && sumsLen > MAX_SUMS_BYTES) {
      await sumsRes.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error("SHA256SUMS.txt 校验清单体积超出 1 MiB 安全上限。"), { status: 400 });
    }
    const sumsText = await sumsRes.text();
    if (Buffer.byteLength(sumsText, "utf8") > MAX_SUMS_BYTES) {
      throw Object.assign(new Error("SHA256SUMS.txt 校验清单体积超出 1 MiB 安全上限。"), { status: 400 });
    }
    const sumsMap = parseSha256Sums(sumsText);
    const expectedHash = sumsMap.get(filename);
    if (!expectedHash || expectedHash === ZERO_SHA256) {
      throw Object.assign(new Error(`校验清单中缺少 ${filename} 的有效 SHA-256 哈希，拒绝下载未校验安装包。`), { status: 422 });
    }

    checkFolders();
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });

    // Reuse already-downloaded regular file if its chunked SHA-256 matches the authoritative manifest.
    const existingStat = assertRegularOrMissing(targetPath, filename);
    if (existingStat) {
      if (existingStat.nlink === 1 && existingStat.size > 0 && existingStat.size <= maxBytes) {
        const { sha256: existingSha, size: existingSize } = await hashFileChunked(targetPath);
        checkFolders();
        if (existingSha === expectedHash && existingSize === existingStat.size) {
          return {
            ok: true,
            version: cleanVer,
            filename,
            path: targetPath,
            sha256: existingSha,
            size: existingSize,
            verified: true,
            reused: true,
            message: `v${cleanVer} 更新包已在本地且通过 SHA-256 校验（${existingSha.slice(0, 12)}…）。`,
          };
        }
      }
      assertRegularOrMissing(targetPath, filename);
      assertRegularOrMissing(sidecarPath, sidecarLabel);
      rmSync(targetPath, { force: true });
      rmSync(sidecarPath, { force: true });
    }
    assertRegularOrMissing(sidecarPath, sidecarLabel);

    const res = await fetchImpl(archiveUrl, {
      headers: { "user-agent": `my-mate-ade/${APP_VERSION}` },
      signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`下载更新包失败（HTTP ${res.status}）。`), { status: 502 });
    }
    if (res.url) {
      try {
        assertSafeUrl(res.url);
      } catch (err) {
        await res.body?.cancel?.().catch(() => {});
        throw err;
      }
    }
    const rawContentLen = res.headers?.get?.("content-length") || "";
    const contentLen = /^\d+$/.test(rawContentLen.trim()) ? Number.parseInt(rawContentLen.trim(), 10) : NaN;
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error("更新包体积超出安全上限。"), { status: 400 });
    }
    checkFolders();
    const suffix = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    const tmpPath = `${targetPath}.tmp-${suffix}`;
    const tmpShaPath = `${targetPath}.sha256.tmp-${suffix}`;
    const hasher = createHash("sha256");
    let totalBytes = 0;
    let fd: number | null = null;
    try {
      fd = openSync(tmpPath, "wx", 0o600);
      const reader = res.body?.getReader?.();
      if (reader) {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value?.byteLength) continue;
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
              await reader.cancel().catch(() => {});
              throw Object.assign(new Error("更新包体积超出安全上限。"), { status: 400 });
            }
            hasher.update(value);
            writeAllSync(fd, value);
          }
        } finally {
          reader.releaseLock();
        }
      } else {
        const bytes = Buffer.from(await res.arrayBuffer());
        totalBytes = bytes.length;
        if (totalBytes > maxBytes) {
          throw Object.assign(new Error("更新包体积超出安全上限。"), { status: 400 });
        }
        if (totalBytes) {
          hasher.update(bytes);
          writeAllSync(fd, bytes);
        }
      }
      if (!totalBytes) {
        throw Object.assign(new Error("更新包体积无效或为空。"), { status: 400 });
      }
      if (Number.isFinite(contentLen) && contentLen > 0 && totalBytes !== contentLen) {
        throw Object.assign(
          new Error(`更新包下载不完整（期望 ${contentLen} 字节，实际接收 ${totalBytes} 字节）。`),
          { status: 502 }
        );
      }
      if (fstatSync(fd).size !== totalBytes) {
        throw Object.assign(new Error("更新包磁盘写入不完整，已中止安装。"), { status: 500 });
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      const actual = hasher.digest("hex");
      if (actual !== expectedHash) {
        throw Object.assign(
          new Error(`更新包 SHA-256 校验失败（期望 ${expectedHash.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…），已拒绝落盘。`),
          { status: 422 }
        );
      }
      checkFolders();
      assertRegularOrMissing(targetPath, filename);
      assertRegularOrMissing(sidecarPath, sidecarLabel);
      renameSync(tmpPath, targetPath);
      writeFileSync(tmpShaPath, `${actual}  ${filename}\n`, { mode: 0o600, flag:"wx" });
      renameSync(tmpShaPath, sidecarPath);
      return {
        ok: true,
        version: cleanVer,
        filename,
        path: targetPath,
        sha256: actual,
        size: totalBytes,
        verified: true,
        message: `已下载并完成 SHA-256 完整性校验：${filename}（${actual.slice(0, 12)}…）。`,
      };
    } catch (err) {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      checkFolders();
      rmSync(tmpPath, { force: true });
      rmSync(tmpShaPath, { force: true });
      throw err;
    }
  };

  const promise = run();
  inFlightDownloads.set(flightKey, { source: sourceKey, promise });
  try {
    return await promise;
  } finally {
    if (inFlightDownloads.get(flightKey)?.promise === promise) {
      inFlightDownloads.delete(flightKey);
    }
  }
}

export type UpdateCheckResult = {
  current: string;
  latest: string;
  channel: UpdateChannel;
  prerelease?: boolean;
  has_update: boolean;
  status: "update_available" | "up_to_date" | "unpublished" | "unreachable";
  repo: string;
  releases_url: string;
  downloads?: PublicReleaseDownloads;
  published_at?: string;
  notes?: string;
  message: string;
};

export async function checkLatestRelease(
  fetchFn: typeof fetch = fetch,
  repoOverride?: string,
  channel: UpdateChannel = "stable",
  host?: { platform?: NodeJS.Platform; arch?: string }
): Promise<UpdateCheckResult> {
  const effectiveChannel: UpdateChannel = channel === "beta" ? "beta" : "stable";
  const candidate = typeof repoOverride === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoOverride.trim())
    ? repoOverride.trim()
    : resolveGithubRepo();
  const releasesUrl = `https://github.com/${candidate}/releases`;
  const apiUrl = effectiveChannel === "beta"
    ? `https://api.github.com/repos/${candidate}/releases?per_page=10`
    : `https://api.github.com/repos/${candidate}/releases/latest`;
  try {
    const res = await fetchFn(apiUrl, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": `my-mate-ade/${APP_VERSION}`,
      },
      signal: AbortSignal.timeout(6000),
    });
    if (res.status === 404) {
      return {
        current: APP_VERSION,
        latest: APP_VERSION,
        channel: effectiveChannel,
        has_update: false,
        status: "unpublished",
        repo: candidate,
        releases_url: releasesUrl,
        message: `当前本机版本 v${APP_VERSION}（${effectiveChannel === "beta" ? "测试版通道" : "稳定版通道"} · 仓库尚未发布公开 Release）。`,
      };
    }
    if (!res.ok) {
      return {
        current: APP_VERSION,
        latest: APP_VERSION,
        channel: effectiveChannel,
        has_update: false,
        status: "unreachable",
        repo: candidate,
        releases_url: releasesUrl,
        message: `检查更新失败（GitHub HTTP ${res.status}），可前往 Releases 页面查看。`,
      };
    }
    type GhRelease = {
      tag_name?: string;
      html_url?: string;
      published_at?: string;
      body?: string;
      draft?: boolean;
      prerelease?: boolean;
      assets?: Array<{ name?: string }>;
    };
    let picked: GhRelease | undefined;
    if (effectiveChannel === "beta") {
      const list = (await res.json()) as unknown;
      const releases = Array.isArray(list)
        ? (list as GhRelease[]).filter((r) => r && !r.draft && typeof r.tag_name === "string" && r.tag_name.trim())
        : [];
      releases.sort((x, y) => compareSemver(String(y.tag_name || ""), String(x.tag_name || "")));
      picked = releases[0];
      if (!picked) {
        return {
          current: APP_VERSION,
          latest: APP_VERSION,
          channel: effectiveChannel,
          has_update: false,
          status: "unpublished",
          repo: candidate,
          releases_url: releasesUrl,
          message: `当前本机版本 v${APP_VERSION}（测试版通道暂无公开版本）。`,
        };
      }
    } else {
      picked = (await res.json()) as GhRelease;
    }
    const rawTag = typeof picked?.tag_name === "string" ? picked.tag_name.trim() : "";
    const latest = rawTag.replace(/^v/i, "") || APP_VERSION;
    const safeUrl = typeof picked?.html_url === "string" && /^https:\/\/github\.com\//i.test(picked.html_url)
      ? picked.html_url
      : releasesUrl;
    const hasUpdate = compareSemver(latest, APP_VERSION) > 0;
    const notes = typeof picked?.body === "string" && picked.body.trim()
      ? picked.body.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "").trim().slice(0, 400)
      : undefined;
    const publishedAssets = Array.isArray(picked?.assets)
      ? picked.assets.map((a) => (typeof a?.name === "string" ? a.name.trim() : "")).filter(Boolean)
      : undefined;
    const channelTag = effectiveChannel === "beta" ? (picked?.prerelease ? "Beta 测试版" : "Beta 通道") : "稳定版";
    return {
      current: APP_VERSION,
      latest,
      channel: effectiveChannel,
      ...(picked?.prerelease ? { prerelease: true } : {}),
      has_update: hasUpdate,
      status: hasUpdate ? "update_available" : "up_to_date",
      repo: candidate,
      releases_url: safeUrl,
      downloads: resolvePublicDownloadUrls(candidate, latest, host?.platform, host?.arch, publishedAssets),
      ...(typeof picked?.published_at === "string" ? { published_at: picked.published_at } : {}),
      ...(notes ? { notes } : {}),
      message: hasUpdate
        ? `发现新版本 v${latest}（${channelTag} · 当前 v${APP_VERSION}）。`
        : `已是${channelTag}最新 v${APP_VERSION}。`,
    };
  } catch {
    return {
      current: APP_VERSION,
      latest: APP_VERSION,
      channel: effectiveChannel,
      has_update: false,
      status: "unreachable",
      repo: candidate,
      releases_url: releasesUrl,
      message: "无法连接 GitHub Releases，请检查网络后重试。",
    };
  }
}
