// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// Safe extraction of managed adapter downloads: ZIP, tar.gz/tar.xz and raw executables.
// Every path is checked for traversal, links and size before anything is written.
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { inflateRawSync } from "node:zlib";
import { AdeError } from "./agents/index.js";

const SAFE_BIN_RE = /^[a-z0-9._-]+$/i;

export const MAX_ARCHIVE_FILES = 1024;
export const MAX_ARCHIVE_UNCOMPRESSED = 256 * 1024 * 1024;
export const MAX_MANAGED_DOWNLOAD_BYTES = 128 * 1024 * 1024;

function assertSafeRelativeArchiveEntry(rawName: string): string {
  const normalized = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
  if (
    !normalized ||
    rawName.startsWith("/") ||
    rawName.startsWith("\\") ||
    /^[A-Za-z]:/.test(rawName) ||
    normalized.includes("\0")
  ) {
    throw new AdeError(400, `归档包含非法路径：${rawName}`);
  }
  const parts = normalized.split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === "..")) {
    throw new AdeError(400, `归档包含路径穿越条目：${rawName}`);
  }
  return parts.join("/");
}

/**
 * Pure-Node safe ZIP extractor (supports Store=0 and Deflate=8).
 * Enforces strict Zip Slip protection, rejects symlinks, and caps entry count and total size.
 */
export function* zipEntries(buf: Buffer, destDir: string, inspectOnly = false) {
  const rootResolved = resolve(destDir);
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the tail
  const minEocd = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new AdeError(400, "ZIP 归档结构无效（缺少中央目录结尾标记）。");
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (entryCount > MAX_ARCHIVE_FILES || cdOffset + cdSize > buf.length) {
    throw new AdeError(400, "ZIP 归档条目数量或大小超出安全限制。");
  }

  let cursor = cdOffset;
  for (let idx = 0; idx < entryCount; idx++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new AdeError(400, "ZIP 中央目录损坏。");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttr = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new AdeError(400, `ZIP 归档包含禁止的符号链接：${rawName}`);
    }
    if (rawName.endsWith("/") || rawName.endsWith("\\")) {
      const safeRelDir = assertSafeRelativeArchiveEntry(rawName.slice(0, -1));
      const fullDir = resolve(rootResolved, safeRelDir);
      if (!fullDir.startsWith(rootResolved + sep)) throw new AdeError(400, `ZIP 目录越界：${rawName}`);
      if (!inspectOnly) mkdirSync(fullDir, { recursive: true, mode: 0o700 });
      continue;
    }

    const safeRel = assertSafeRelativeArchiveEntry(rawName);
    const targetPath = resolve(rootResolved, safeRel);
    if (!targetPath.startsWith(rootResolved + sep)) {
      throw new AdeError(400, `ZIP 条目越界：${rawName}`);
    }
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new AdeError(400, `ZIP 文件头损坏：${rawName}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    if (inspectOnly && (buf.readUInt16LE(localHeaderOffset + 8) !== method ||
        buf.subarray(localHeaderOffset + 30, localHeaderOffset + 30 + localNameLen).toString("utf8") !== rawName))
      throw new AdeError(400, "ZIP 文件头与中央目录不匹配。");
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) throw new AdeError(400, `ZIP 数据段截断：${rawName}`);

    const slice = buf.subarray(dataStart, dataEnd);
    yield {slice, method, uncompressedSize, externalAttr, targetPath, rawName};
  }
}

export function extractZipSafely(buf: Buffer, destDir: string): void {
  let totalBytes = 0;
  for (const {slice, method, uncompressedSize, externalAttr, targetPath, rawName} of zipEntries(buf,destDir)) {
    let output: Buffer;
    if (method === 0) {
      output = slice;
    } else if (method === 8) {
      output = inflateRawSync(slice, { maxOutputLength: MAX_ARCHIVE_UNCOMPRESSED - totalBytes });
    } else {
      throw new AdeError(400, `ZIP 使用了不支持的压缩算法（${method}）：${rawName}`);
    }
    if (uncompressedSize && output.length !== uncompressedSize) {
      throw new AdeError(400, `ZIP 解压校验长度不一致：${rawName}`);
    }
    totalBytes += output.length;
    if (totalBytes > MAX_ARCHIVE_UNCOMPRESSED) {
      throw new AdeError(400, "ZIP 解压后体积超出 256 MiB 安全上限。");
    }
    mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
    writeFileSync(targetPath, output, { mode: (externalAttr >>> 16) & 0o111 ? 0o755 : 0o644 });
  }
}

export function isRawExecutableBuffer(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  // PE/COFF (.exe): "MZ"
  if (buf[0] === 0x4d && buf[1] === 0x5a) return true;
  // ELF: 0x7F "ELF"
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true;
  // Mach-O (64-bit / 32-bit / Universal fat binary)
  const magic = buf.readUInt32BE(0);
  if (magic === 0xcffaedfe || magic === 0xfeedfacf || magic === 0xcefaedfe || magic === 0xfeedface || magic === 0xcafebabe) {
    return true;
  }
  // Shebang script (#!)
  if (buf[0] === 0x23 && buf[1] === 0x21) return true;
  return false;
}

export type ParsedTarVerboseLine =
  | { type: string; kind: "file" | "dir"; size: number }
  | { type: string; kind: "forbidden" };

const GNU_TAR_LINE_RE =
  /^[^\s/]+\/[^\s/]+\s+(\d+)\s+(?:\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s+[+-]\d{4})?|\S+\s+\d{1,2}\s+(?:\d{2}:\d{2}(?::\d{2})?|\d{4}))\s/;
const BSD_TAR_LINE_RE =
  /^\d+\s+\S+\s+\S+\s+(\d+)\s+(?:\S+\s+\d{1,2}\s+(?:\d{2}:\d{2}(?::\d{2})?|\d{4})|\d{1,2}\s+\S+\s+(?:\d{2}:\d{2}(?::\d{2})?|\d{4})|\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?)\s/;

export function parseTarVerboseLine(rawLine: string): ParsedTarVerboseLine | null {
  const line = String(rawLine ?? "").replace(/\r$/, "");
  const modeMatch = /^(\S)[rwxstST-]{9}[.+@]?\s+(.+)$/.exec(line);
  if (!modeMatch) return null;
  const type = modeMatch[1];
  if (type !== "-" && type !== "d") {
    return { type, kind: "forbidden" };
  }
  if (type === "d") {
    return { type, kind: "dir", size: 0 };
  }
  const rest = modeMatch[2];
  const m = GNU_TAR_LINE_RE.exec(rest) ?? BSD_TAR_LINE_RE.exec(rest);
  if (!m) return null;
  const sizeStr = m[1];
  if (!/^\d{1,12}$/.test(sizeStr)) return null;
  const size = Number(sizeStr);
  if (!Number.isSafeInteger(size) || size < 0) return null;
  return { type, kind: "file", size };
}

function listTarVerbose(archiveFile: string, flag: string, env: NodeJS.ProcessEnv): string {
  try {
    return execFileSync("tar", ["--numeric-owner", `-tv${flag}f`, archiveFile], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      timeout: 60_000,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
  } catch (err) {
    const stderr = String((err as { stderr?: unknown })?.stderr ?? "");
    if (/unrecognized|unknown|invalid option|illegal option/i.test(stderr)) {
      return execFileSync("tar", [`-tv${flag}f`, archiveFile], {
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        timeout: 60_000,
        stdio: ["ignore", "pipe", "pipe"],
        env,
      });
    }
    throw err;
  }
}

function verifyExtractedTree(destDir: string, ignorePath: string | undefined, label: string): void {
  const rootResolved = resolve(destDir);
  const skipResolved = ignorePath ? resolve(ignorePath) : "";
  let fileCount = 0;
  let totalBytes = 0;
  const stack = [rootResolved];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const ent of readdirSync(cur)) {
      const full = join(cur, ent);
      if (skipResolved && resolve(full) === skipResolved) continue;
      const st = lstatSync(full);
      if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
        throw new AdeError(400, `${label} 解压结果包含禁止的符号链接或特殊文件。`);
      }
      if (st.isFile()) {
        if (st.nlink > 1) {
          throw new AdeError(400, `${label} 解压结果包含禁止的硬链接条目。`);
        }
        fileCount++;
        totalBytes += st.size;
        if (fileCount > MAX_ARCHIVE_FILES || totalBytes > MAX_ARCHIVE_UNCOMPRESSED) {
          throw new AdeError(400, `${label} 解压结果数量或总大小超出安全上限。`);
        }
      } else {
        stack.push(full);
      }
    }
  }
}

export function extractTarFileSafely(archiveFile: string, destDir: string, mode: "gz" | "xz", ignorePath?: string): void {
  const flag = mode === "xz" ? "J" : "z";
  const label = mode === "xz" ? "tar.xz" : "tar.gz";
  const env = { ...process.env, LC_ALL: "C", LANG: "C" };
  let listing: string;
  let namesRaw: string;
  try {
    listing = listTarVerbose(archiveFile, flag, env);
    namesRaw = execFileSync("tar", [`-t${flag}f`, archiveFile], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      timeout: 60_000,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
  } catch (err) {
    if (err instanceof AdeError) throw err;
    throw new AdeError(400, `无法读取 ${label} 归档列表，归档可能损坏或当前环境不支持该格式。`);
  }
  const lines = listing.split(/\r?\n/).filter(Boolean);
  if (!lines.length) throw new AdeError(400, `${label} 归档为空。`);
  if (lines.length > MAX_ARCHIVE_FILES) throw new AdeError(400, `${label} 归档条目数量超出上限。`);
  let totalUncompressed = 0;
  for (const line of lines) {
    const parsed = parseTarVerboseLine(line);
    if (!parsed) {
      throw new AdeError(400, `${label} 归档列表格式无法解析，已拒绝解压。`);
    }
    if (parsed.kind === "forbidden") {
      throw new AdeError(400, `${label} 归档包含禁止的符号链接、硬链接或特殊设备条目。`);
    }
    if (parsed.kind === "file") {
      totalUncompressed += parsed.size;
      if (totalUncompressed > MAX_ARCHIVE_UNCOMPRESSED) {
        throw new AdeError(400, `${label} 归档解压总大小超出安全上限。`);
      }
    }
  }
  const names = namesRaw.split(/\r?\n/).filter(Boolean);
  if (names.length !== lines.length) {
    throw new AdeError(400, `${label} 归档条目计数不一致，已拒绝解压。`);
  }
  for (const rawName of names) {
    const normalized = rawName.replace(/\\/g, "/");
    const cleaned = normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
    if (!cleaned || cleaned === ".") continue;
    assertSafeRelativeArchiveEntry(cleaned.replace(/^(?:\.\/)+/, ""));
  }
  try {
    execFileSync("tar", [`-x${flag}f`, archiveFile, "-C", destDir], {
      stdio: "ignore",
      timeout: 60_000,
      env,
    });
  } catch {
    throw new AdeError(400, `解压 ${label} 归档失败。`);
  }
  verifyExtractedTree(destDir, ignorePath, label);
}

function extractTarSafely(buf: Buffer, destDir: string, mode: "gz" | "xz"): void {
  const ext = mode === "xz" ? ".download.tar.xz" : ".download.tar.gz";
  const archiveFile = join(destDir, ext);
  writeFileSync(archiveFile, buf, { mode: 0o600 });
  try {
    extractTarFileSafely(archiveFile, destDir, mode, archiveFile);
  } finally {
    rmSync(archiveFile, { force: true });
  }
}

export function extractTarGzSafely(buf: Buffer, destDir: string): void {
  extractTarSafely(buf, destDir, "gz");
}

export function extractTarXzSafely(buf: Buffer, destDir: string): void {
  extractTarSafely(buf, destDir, "xz");
}

export function resolveRawBinaryTarget(destDir: string, targetName: string): { rootResolved: string; fullPath: string } {
  const cleanName = basename(String(targetName || "").replace(/\\/g, "/")).trim();
  const stem = cleanName.replace(/\.(?:exe|cmd|bat|bin)$/i, "");
  if (!cleanName || !SAFE_BIN_RE.test(stem)) {
    throw new AdeError(400, `无效的裸二进制目标文件名：${targetName}`);
  }
  const rootResolved = resolve(destDir);
  const fullPath = resolve(rootResolved, cleanName);
  if (!fullPath.startsWith(rootResolved + sep)) {
    throw new AdeError(400, `裸二进制目标路径越界：${targetName}`);
  }
  return { rootResolved, fullPath };
}

export function assertNotHtmlHead(head: Buffer): void {
  const headText = head.toString("utf8").trimStart().toLowerCase();
  if (headText.startsWith("<!doctype") || headText.startsWith("<html")) {
    throw new AdeError(400, "下载内容为 HTML 网页而非可执行二进制文件，请检查下载地址或登录权限。");
  }
}

export function installRawBinarySafely(buf: Buffer, destDir: string, targetName: string): string {
  if (!buf.length || buf.length > MAX_MANAGED_DOWNLOAD_BYTES) {
    throw new AdeError(400, "下载的裸二进制体积无效或超出 128 MiB 安全上限。");
  }
  assertNotHtmlHead(buf.subarray(0, Math.min(256, buf.length)));
  const { rootResolved, fullPath } = resolveRawBinaryTarget(destDir, targetName);
  mkdirSync(rootResolved, { recursive: true, mode: 0o700 });
  writeFileSync(fullPath, buf, { mode: 0o755 });
  if (process.platform !== "win32") {
    try { chmodSync(fullPath, 0o755); } catch { /* ignore */ }
  }
  return fullPath;
}
