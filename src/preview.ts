// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { constants } from "node:fs";
import { isUtf8 } from "node:buffer";
import os from "node:os";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { markdownCites, markdownPaths } from "../web/rich.js";
import { AdeError } from "./agents/common.js";

const extensions = new Map(Object.entries({
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  apng: "image/apng", jfif: "image/jpeg", ico: "image/x-icon",
  webp: "image/webp", bmp: "image/bmp", avif: "image/avif", svg: "image/svg+xml",
  md: "text/markdown", markdown: "text/markdown",
  htm: "text/html", html: "text/html", csv: "text/csv", tsv: "text/tab-separated-values", json: "application/json",
}));
const source = /^(txt|log|diff|patch|js|mjs|cjs|jsx|ts|tsx|css|scss|less|vue|xml|yaml|yml|sql|py|go|rs|java|kt|swift|cpp|c|h|cs|rb|toml|sh|ps1)$/;
const projectSource = /^(mts|cts|svelte|kts|gradle|cc|hpp|dart|php|lua|jsonc|ini|properties|rsx|proto|graphql)$/;
const refused = () => new AdeError(403, "只能预览当前授权项目中由 Agent 引用的普通文件。");

export { markdownCites as cited };

export function safePart(part: string) {
  return !!part && !part.startsWith(".") && !/[.\s]$|[\x00-\x1f\x7f<>:"\\|?*\/]|~\d+(?:\.|$)/.test(part)
    && !/^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³]|node_modules)(?: *\.|$)/i.test(part)
    && !/(?:^|[-_. ])(?:credentials?|secrets?|tokens?|auth|passwords?|passwd|id_(?:rsa|dsa|ecdsa|ed25519)|api[-_]?keys?|private[-_]?keys?|env|keystore|netrc|pem|pfx|p12|key)(?:[-_. ]|$)/i.test(part);
}

export const DOWNLOAD_MAX_BYTES = 256 * 1024 * 1024;
export const DOWNLOAD_CHUNK_BYTES = 384 * 1024;

const downloadExtensions = new Map(Object.entries({
  apk: "application/vnd.android.package-archive",
  exe: "application/vnd.microsoft.portable-executable",
  msi: "application/x-msi",
  dmg: "application/x-apple-diskimage",
  zip: "application/zip",
  "7z": "application/x-7z-compressed",
  rar: "application/vnd.rar",
  gz: "application/gzip",
  tgz: "application/gzip",
  tar: "application/x-tar",
  xz: "application/x-xz",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  wasm: "application/wasm",
}));
const blockedDownloadExtension = /\.(?:jks|bks|kdbx|ppk|ovpn|age|gpg|asc)$/i;

export function downloadableFile(file: string) {
  return !blockedDownloadExtension.test(file);
}

export function downloadMime(file: string) {
  const known = fileType(file, true)?.mime;
  if (known) return known;
  const extension = extname(file).slice(1).toLowerCase();
  return downloadExtensions.get(extension) ?? "application/octet-stream";
}

export function fileType(file: string, project = true) {
  const extension = extname(file).slice(1).toLowerCase();
  const plain = source.test(extension) || (project && (projectSource.test(extension) ||
    /^(?:readme|license|makefile|dockerfile|go\.mod)$/i.test(basename(file))));
  const mime = extensions.get(extension) ?? (plain ? "text/plain" : undefined);
  if (!mime) return;
  const binary = mime === "application/pdf" || (mime.startsWith("image/") && extension !== "svg");
  return { mime, binary };
}

// The Markdown lexer has already decoded the URL once. Never unescape it a second time.
function localPath(request: string) {
  let value = request.replace(/\\/g, "/");
  if (process.platform === "win32") value = value.replace(/^\/mnt\/([a-z])\//i, "$1:/");
  const body = process.platform === "win32" ? value.replace(/^[a-z]:\//i, "") : value;
  if (!body || /[\x00-\x1f\x7f<>:"|?*]/.test(body) || value.startsWith("//") ||
      value.split("/").includes("..")) return;
  return value;
}

async function readArtifact(root: string, rel: string) {
  // Re-anchor the path to the original grant. Windows CLI output may change the drive or directory casing.
  const { name, mime, size, encoding, content } = await readGrantedFile(root, resolve(root, rel), false);
  return { name, mime, size, encoding, content };
}

function artifactLocation(root: string, request: string) {
  const alias = /^(?:sandbox:\/mnt\/data\/|attachment:)/i.exec(request);
  const value = localPath(request.slice(alias?.[0].length ?? 0));
  if (!value || (alias && isAbsolute(value))) throw refused();
  const rel = relative(root, resolve(root, value));
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
    throw new AdeError(403, "文件不在当前授权项目中。请让 Agent 将产物保存到项目目录，并返回项目相对路径。");
  return {rel,alias};
}

// A handoff often labels the same file both "index.html" and "demo/index.html".
// Only disambiguate a missing bare name from explicit paths in that same
// message. Never search the disk, cross the project boundary or guess a folder.
function qualifiedCitation(root: string, text: string, request: string) {
  if (!safePart(request) || request.length > 255) return;
  const matches = new Map<string,string>();
  for (const path of markdownPaths(text)) {
    if (path === request || basename(path) !== request) continue;
    try {
      const {rel,alias} = artifactLocation(root,path);
      if (alias || !rel.includes(sep) || !rel.split(sep).every(safePart)) continue;
      matches.set(rel,path);
    } catch { /* Non-project paths are never candidates. */ }
  }
  return matches.size === 1 ? matches.values().next().value : undefined;
}

// Only probe references already authorized by this exact reply. Never follow
// links, scan a directory by basename, or inspect private provider folders.
export async function missingTeamFiles(root: string, text: string) {
  const missing: string[] = [];
  await Promise.all([...markdownPaths(text)].slice(0,24).map(async path => {
    try {
      const parts = artifactLocation(root,path).rel.split(sep);
      if (parts.length > 32 || !parts.every(safePart)) return;
      let current = root;
      for (const part of parts) {
        current = resolve(current,part);
        if ((await lstat(current)).isSymbolicLink()) return;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && !qualifiedCitation(root,text,path)) missing.push(path);
    }
  }));
  return missing;
}

// A document is never itself a file grant. Only include ordinary CSS and
// JavaScript files explicitly cited in an already completed task this round.
export async function htmlCompanions(root:string, request:string, html:string, sources:string[]) {
  const entry = artifactLocation(root,request).rel;
  const folder = resolve(root,entry,"..");
  const linked = new Set([...html.matchAll(/<(?:script|link)\b[^<>]*?\s(?:href|src)\s*=\s*["'](?:\.\/)?([^"'<>\/\\?#]+\.(?:css|js))(?:[?#][^"'<>]*)?["']/gi)].map(m=>m[1]));
  const candidates = new Map<string,string>();
  for (const source of sources) for (const path of markdownPaths(source)) {
    if (!/\.(css|js)$/i.test(path) || candidates.size >= 16) continue;
    try {
      const {rel} = artifactLocation(root,path);
      const name = basename(rel);
      if (relative(folder,resolve(root,rel)) === name && safePart(name) && linked.has(name))
        candidates.set(name,rel);
    } catch { /* References outside the project confer no access. */ }
  }
  const assets: {name:string;content:string}[] = [];
  let size = Buffer.byteLength(html);
  for (const [name,rel] of candidates) {
    try {
      const file = await readArtifact(root,rel);
      if (file.encoding !== "utf8" || size + file.size > 960 * 1024) continue;
      size += file.size;
      assets.push({name,content:file.content});
    } catch { /* A missing or restricted companion cannot block the HTML source. */ }
  }
  return assets;
}

// Only for paths from an already authorized artifact version, never a client
// request. A saved path is not Markdown. Reapply the same location, file type,
// symlink and secret checks as the original read.
export function readStoredArtifactSource(root: string, savedPath: string) {
  return readArtifact(root, artifactLocation(root, savedPath).rel);
}

export async function previewFile(root: string, text: string, request: unknown) {
  return (await previewArtifact(root,text,request)).file;
}

export async function previewArtifact(root: string, text: string, request: unknown) {
  if (typeof request !== "string" || !markdownCites(text, request)) throw refused();
  const {rel,alias} = artifactLocation(root, request);
  try {
    return {file:await readArtifact(root, rel), path:request};
  } catch (error) {
    if (alias && error instanceof AdeError && error.status === 404)
      throw new AdeError(404, "项目中没有这个附件。请让 Agent 将文件保存到当前项目，并返回本机路径。");
    if (error instanceof AdeError && error.status === 404) {
      const path = qualifiedCitation(root,text,request);
      if (path) return {file:await readArtifact(root,artifactLocation(root,path).rel),path};
    }
    throw error;
  }
}

const invalidRevealPart = /[.\s]$|[\x00-\x1f\x7f<>:"\\|?*\/]|^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?: *\.|$)/i;
async function locateInRoot(root: string, rel: string) {
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) throw refused();
  const parts = rel.split(sep);
  if (parts.length > 32 || parts.some(p => !p || p === "." || p === ".." || invalidRevealPart.test(p)))
    throw refused();
  const file = resolve(root, rel);
  let current = root;
  for (const part of parts) {
    current = resolve(current, part);
    let stat;
    try {
      stat = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new AdeError(404, "文件不存在或已被移除。");
      throw refused();
    }
    if (stat.isSymbolicLink() || (current === file ? !(stat.isFile() || stat.isDirectory()) : !stat.isDirectory()))
      throw refused();
  }
  const real = await realpath(file);
  if (relative(file, real) !== "") throw refused();
  return real;
}

// Desktop-only folder reveal: stays strictly inside the authorized workspace
// with no symlink traversal, without reading or executing file contents.
export async function locateArtifact(root: string, text: string, request: unknown) {
  if (typeof request !== "string" || !markdownCites(text, request)) throw refused();
  const { rel, alias } = artifactLocation(root, request);
  try {
    return await locateInRoot(root, rel);
  } catch (error) {
    if (alias && error instanceof AdeError && error.status === 404)
      throw new AdeError(404, "项目中没有这个附件。请让 Agent 将文件保存到当前项目，并返回本机路径。");
    if (error instanceof AdeError && error.status === 404) {
      const path = qualifiedCitation(root, text, request);
      if (path) return await locateInRoot(root, artifactLocation(root, path).rel);
    }
    throw error;
  }
}

export async function locateWorkspaceFile(root: string, request: unknown) {
  if (typeof request !== "string") throw refused();
  const { rel } = artifactLocation(root, request);
  return locateInRoot(root, rel);
}

// Eligibility only. No file existence probes, directory searches, or reads before desktop confirmation.
function generatedPath(text: string, request: unknown) {
  if (typeof request !== "string" || !markdownCites(text, request)) return;
  const path = localPath(request);
  if (!path) return;
  const home = os.homedir();
  const file = path.startsWith("~/") ? resolve(home, path.slice(2)) : path;
  if (!isAbsolute(file) || (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(file))) return;
  const type = fileType(file, false);
  if (!type?.binary || !type.mime.startsWith("image/")) return;
  for (const folder of [".codex/generated_images", ".gemini/antigravity/brain"]) {
    const root = resolve(home, folder);
    const rel = relative(root, file);
    if (!isAbsolute(rel) && rel.split(sep).every(safePart)) return { home, root, rel };
  }
}

export function generatedRoot(text: string, request: unknown): string | undefined {
  return generatedPath(text, request)?.root;
}

async function checkGeneratedRoot(home: string, root: string) {
  try {
    let current = home;
    for (const part of relative(home, root).split(sep)) {
      current = resolve(current, part);
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw refused();
    }
    if (relative(root, await realpath(root)) !== "") throw refused();
  } catch {
    throw refused();
  }
}

function imageSignature(mime: string, bytes: Buffer) {
  const tag = (start: number, end: number) => bytes.toString("latin1", start, end);
  switch (mime) {
    case "image/png":
    case "image/apng": return tag(0, 8) === "\x89PNG\r\n\x1a\n" && tag(12, 16) === "IHDR";
    case "image/jpeg": return tag(0, 3) === "\xff\xd8\xff";
    case "image/gif": return /^GIF8[79]a$/.test(tag(0, 6));
    case "image/webp": return tag(0, 4) === "RIFF" && tag(8, 12) === "WEBP";
    case "image/bmp": return tag(0, 2) === "BM";
    case "image/avif": return tag(4, 8) === "ftyp" && /avif|avis/.test(tag(8, 48));
    case "image/x-icon": return tag(0, 4) === "\0\0\x01\0";
    default: return false;
  }
}

// The caller must obtain approval for this exact image on this request, never for a whole folder.
export async function previewGenerated(text: string, request: unknown, approvedRoot: string) {
  const path = generatedPath(text, request);
  if (!path || approvedRoot !== path.root) throw refused();
  await checkGeneratedRoot(path.home, path.root);
  const result = await readArtifact(path.root, path.rel);
  await checkGeneratedRoot(path.home, path.root);
  if (!imageSignature(result.mime, Buffer.from(result.content.slice(0, 64), "base64")))
    throw new AdeError(415, "文件不是可识别的图片格式，请让 Agent 检查生成结果。");
  return result;
}

function checkSecretText(text: string) {
  if (/-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_|AIza|AKIA)[\w.-]{12,}/i.test(text) ||
      /\bBearer\s+[\w.=/-]{12,}/i.test(text) ||
      /\b(?:api[_-]?key|password|access[_-]?token|client[_-]?secret|aws_secret_access_key)["']?\s*[:=]\s*["'][^"'\r\n]{8,}["']/i.test(text) ||
      /^[+-]?\s*(?:api[_-]?key|password|access[_-]?token|client[_-]?secret|aws_secret_access_key)\s*[:=]\s*[^\s"']{8,}/im.test(text))
    throw new AdeError(403, "文件可能包含访问密钥，请在电脑上查看。");
}

export function checkText(text: string) {
  if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text) || Buffer.from(text).toString() !== text) throw new AdeError(415, "无法以文本方式打开此文件。");
  checkSecretText(text);
}

// Git review may include one known project skill document. Do not open the
// surrounding hidden directories to file browsing, editing or reply previews.
export function skillDocument(path: string) {
  const match = /^\.(?:agents|agent|codex|claude|gemini)\/skills\/([\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,95})\/SKILL\.md$/u.exec(path);
  return !!match && safePart(match[1]);
}

export async function readGrantedFile(root: string, file: string, project: boolean | "review" = true, textMiB: 1 | 4 = 1) {
  const rel = relative(root, file);
  const parts = rel.split(sep);
  const skill = project === "review" && skillDocument(parts.join("/"));
  if (!rel || isAbsolute(rel) || (!skill && !parts.every(safePart))) throw refused();
  const type = fileType(file, !!project);
  if (!type) throw new AdeError(415, "暂不支持此文件格式，请在电脑上查看。");
  const { mime, binary } = type;
  const maxMiB = binary ? (mime.startsWith("image/") ? 16 : 8) : textMiB;
  const limit = maxMiB * 1024 * 1024;
  try {
    let current = root;
    for (const part of rel.split(sep)) {
      current = resolve(current, part);
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || (current === file ? !stat.isFile() : !stat.isDirectory())) throw refused();
    }
    if (relative(file, await realpath(file)) !== "") throw refused();
    const prior = await lstat(file, { bigint: true });
    if (!prior.isFile() || prior.nlink !== 1n) throw refused();
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    try {
      const info = await handle.stat({ bigint: true });
      // Windows may report dev=0 on lstat even though fstat has the volume
      // serial. Always compare the file ID and creation time on that path.
      const changedVolume = prior.dev !== info.dev && !(process.platform === "win32" && prior.dev === 0n);
      if (!info.isFile() || changedVolume || info.ino !== prior.ino || info.nlink !== 1n ||
          info.birthtimeNs !== prior.birthtimeNs ||
          relative(file, await realpath(file)) !== "") throw refused();
      if (info.size > limit) throw new AdeError(413, (binary ? "文件" : "文本") + "超过 " + maxMiB + " MiB，请在电脑上查看。");
      const bytes = Buffer.alloc(Number(info.size));
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new AdeError(409, "文件正在更新，请重试。");
        offset += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      if (after.ctimeNs !== info.ctimeNs || after.mtimeNs !== info.mtimeNs || after.size !== info.size || after.nlink !== 1n)
        throw new AdeError(409, "文件正在更新，请重试。");
      if (!binary && (bytes.includes(0) || !isUtf8(bytes))) throw new AdeError(415, "无法以文本方式打开此文件。");
      const content = bytes.toString(binary ? "base64" : "utf8");
      if (!binary) checkText(content);
      return { name: basename(file), mime, size: bytes.length, encoding: binary ? "base64" : "utf8", content, info };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof AdeError) throw error;
    throw new AdeError(404, "文件不存在或无法读取，请确认 Agent 已保存文件。");
  }
}

export async function readGrantedFileChunk(
  root: string,
  file: string,
  offset = 0,
  length = DOWNLOAD_CHUNK_BYTES,
  expectedFingerprint?: string
) {
  const rel = relative(root, file);
  const parts = rel.split(sep);
  if (!rel || isAbsolute(rel) || parts.length > 32 || !parts.every(safePart) || !downloadableFile(file))
    throw refused();
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || length > DOWNLOAD_CHUNK_BYTES)
    throw new AdeError(400, "下载分片参数无效。");
  const textLike = fileType(file, true)?.binary === false;
  const mime = downloadMime(file);
  try {
    let current = root;
    for (const part of parts) {
      current = resolve(current, part);
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || (current === file ? !stat.isFile() : !stat.isDirectory())) throw refused();
    }
    if (relative(file, await realpath(file)) !== "") throw refused();
    const prior = await lstat(file, { bigint: true });
    if (!prior.isFile() || prior.nlink !== 1n) throw refused();
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    try {
      const info = await handle.stat({ bigint: true });
      const changedVolume = prior.dev !== info.dev && !(process.platform === "win32" && prior.dev === 0n);
      if (!info.isFile() || changedVolume || info.ino !== prior.ino || info.nlink !== 1n ||
          info.birthtimeNs !== prior.birthtimeNs ||
          relative(file, await realpath(file)) !== "") throw refused();
      const size = Number(info.size);
      if (!Number.isSafeInteger(size) || size > DOWNLOAD_MAX_BYTES)
        throw new AdeError(413, "文件超过 256 MiB，无法通过手机端下载，请在电脑上获取。");
      const fingerprint = `${info.ino}:${info.birthtimeNs}:${info.ctimeNs}:${info.mtimeNs}:${info.size}`;
      if (expectedFingerprint && expectedFingerprint !== fingerprint)
        throw new AdeError(409, "文件在下载过程中已变化，请重新下载。");
      if (offset > size) throw new AdeError(400, "下载偏移超出文件大小。");
      const want = Math.min(length, size - offset);
      const bytes = Buffer.alloc(want);
      let readTotal = 0;
      while (readTotal < want) {
        const { bytesRead } = await handle.read(bytes, readTotal, want - readTotal, offset + readTotal);
        if (!bytesRead) throw new AdeError(409, "文件正在更新，请重试。");
        readTotal += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      if (after.ctimeNs !== info.ctimeNs || after.mtimeNs !== info.mtimeNs || after.size !== info.size || after.nlink !== 1n)
        throw new AdeError(409, "文件正在更新，请重试。");
      if (textLike && want > 0 && !bytes.includes(0)) {
        // Scan text chunks so large source/config files cannot bypass secret checks via download.
        checkSecretText(bytes.toString("utf8"));
      }
      return {
        name: basename(file),
        mime,
        size,
        offset,
        bytes: want,
        encoding: "base64" as const,
        chunk: want > 0 ? bytes.toString("base64") : "",
        eof: offset + want >= size,
        fingerprint,
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof AdeError) throw error;
    throw new AdeError(404, "文件不存在或无法读取，请确认 Agent 已保存文件。");
  }
}

export async function downloadArtifactChunk(
  root: string,
  text: string,
  request: unknown,
  offset = 0,
  length = DOWNLOAD_CHUNK_BYTES,
  expectedFingerprint?: string
) {
  if (typeof request !== "string" || !markdownCites(text, request)) throw refused();
  const { rel, alias } = artifactLocation(root, request);
  try {
    return await readGrantedFileChunk(root, resolve(root, rel), offset, length, expectedFingerprint);
  } catch (error) {
    if (alias && error instanceof AdeError && error.status === 404)
      throw new AdeError(404, "项目中没有这个附件。请让 Agent 将文件保存到当前项目，并返回本机路径。");
    if (error instanceof AdeError && error.status === 404) {
      const path = qualifiedCitation(root, text, request);
      if (path) {
        return await readGrantedFileChunk(
          root,
          resolve(root, artifactLocation(root, path).rel),
          offset,
          length,
          expectedFingerprint
        );
      }
    }
    throw error;
  }
}
