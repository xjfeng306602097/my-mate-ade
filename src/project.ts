// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { isUtf8 } from "node:buffer";
import {
  accessSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync,
  realpathSync, renameSync, unlinkSync, writeFileSync, type BigIntStats,
} from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, opendir, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { AdeError, clean } from "./agents/common.js";
import { diffPage, pageCursor, readTextPage } from "./project-pages.js";
import { checkoutRef, gitWorkspaces, repository } from "./git-host.js";
import type { Workspaces } from "./workspaces.js";
import {
  checkText,
  DOWNLOAD_CHUNK_BYTES,
  downloadableFile,
  fileType,
  readGrantedFile,
  readGrantedFileChunk,
  safePart,
  skillDocument,
} from "./preview.js";
import { changeFor, countChanges, diffOptions, fullAddition, reviewScope, type Change, type Scope } from "./review.js";

export const MAX_EDIT_BYTES = 512 * 1024;
const maxEdit = MAX_EDIT_BYTES;
const maxItems = 300;
const refused = () => new AdeError(403, "只允许访问当前授权项目中的普通文件和目录。");
const conflict = () => new AdeError(409, "文件已变化。请保留草稿，重新读取后再保存。");
const binary = () => new AdeError(415, "此文件不能作为 UTF-8 文本编辑。");
const oversized = () => new AdeError(413, "编辑内容超过 512 KB，请在电脑上修改。");

function allowed(path: string) {
  return path.length > 0 && path.length <= 2048 && !isAbsolute(path) &&
    Buffer.from(path).toString() === path && path.split("/").every(safePart);
}

function checkDirectory(root: string, folder: string) {
  const rel = relative(root, folder);
  if (isAbsolute(rel)) throw refused();
  let current = root;
  for (const part of rel ? rel.split(sep) : []) {
    if (!safePart(part)) throw refused();
    current = join(current, part);
    if (!lstatSync(current).isDirectory()) throw refused();
  }
  if (relative(realpathSync.native(folder), folder)) throw refused();
}

function editable(path: string, size: number, mode: number) {
  return fileType(path)?.binary === false && size <= maxEdit && !!(mode & 0o222) && !(mode & 0o7000);
}

async function list(root: string, path: string) {
  const folder = resolve(root, path);
  checkDirectory(root, folder);
  const entries = [];
  let scanned = 0, truncated = false;
  for await (const item of await opendir(folder)) {
    if (++scanned > 2000 || entries.length >= maxItems) {
      truncated = true;
      break;
    }
    const name = item.name;
    const child = path ? path + "/" + name : name;
    if (!allowed(child) || item.isSymbolicLink()) continue;
    const stat = await lstat(join(folder, name)).catch(() => undefined);
    if (!stat) continue;
    if (stat.isDirectory()) entries.push({ name, path: child, kind: "directory", size: 0, editable: false });
    else if (stat.isFile() && stat.nlink === 1 && (fileType(name) || downloadableFile(name)))
      entries.push({ name, path: child, kind: "file", size: stat.size, editable: editable(child, stat.size, stat.mode),
          ...(stat.size > maxEdit && fileType(name)?.binary === false ? {pageable:true} : {}) });
  }
  checkDirectory(root, folder);
  entries.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name, "zh-CN", { numeric: true }));
  return { path, entries, truncated };
}

type SearchMatch = { path: string; line: number; preview: string; editable: boolean };

async function search(root: string, rawQuery: unknown) {
  if (typeof rawQuery !== "string") throw new AdeError(400, "请输入要搜索的关键词。");
  const query = rawQuery.trim();
  if (!query || query.length > 160 || /[\x00-\x1f\x7f]/.test(query))
    throw new AdeError(400, "搜索词应为 1 至 160 个可见字符。");
  const needle = query.toLowerCase();
  const matches: SearchMatch[] = [];
  let visited = 0, bytesScanned = 0, truncated = false;
  const maxMatches = 60, maxVisited = 8_000, maxBytes = 16 * 1024 * 1024;
  async function walk(relDir: string, depth: number) {
    if (depth > 24 || truncated) return;
    const folder = resolve(root, relDir);
    checkDirectory(root, folder);
    const items: { name: string; child: string; isDir: boolean }[] = [];
    for await (const item of await opendir(folder)) {
      if (++visited > maxVisited || matches.length >= maxMatches) { truncated = true; return; }
      const child = relDir ? relDir + "/" + item.name : item.name;
      if (!allowed(child) || item.isSymbolicLink()) continue;
      if (item.isDirectory() || item.isFile()) items.push({ name: item.name, child, isDir: item.isDirectory() });
    }
    items.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, "zh-CN", { numeric: true }));
    for (const item of items) {
      if (truncated || matches.length >= maxMatches) { truncated = true; return; }
      const full = join(folder, item.name);
      const stat = await lstat(full).catch(() => undefined);
      if (!stat || stat.isSymbolicLink()) continue;
      if (item.isDir && stat.isDirectory()) {
        await walk(item.child, depth + 1);
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1 || relative(realpathSync.native(full), full)) continue;
      const ft = fileType(item.name);
      if (!ft && !downloadableFile(item.name)) continue;
      const canEdit = editable(item.child, stat.size, stat.mode);
      const pathHit = item.child.toLowerCase().includes(needle);
      let fileMatches = 0;
      if (ft?.binary === false && stat.size > 0 && stat.size <= maxEdit && bytesScanned + stat.size <= maxBytes) {
        const buf = await readFile(full).catch(() => undefined);
        if (buf && isUtf8(buf)) {
          bytesScanned += buf.length;
          const text = buf.toString("utf8").replace(/^\ufeff/, "");
          try {
            checkText(text);
            const lines = text.split(/\r?\n/);
            for (let idx = 0; idx < lines.length && fileMatches < 4 && matches.length < maxMatches; idx++) {
              const rawLine = lines[idx];
              const pos = rawLine.toLowerCase().indexOf(needle);
              if (pos < 0) continue;
              const start = Math.max(0, pos - 36);
              const snippet = (start > 0 ? "…" : "") + rawLine.slice(start, pos + query.length + 72).trim();
              matches.push({ path: item.child, line: idx + 1, preview: clean(snippet).slice(0, 140), editable: canEdit });
              fileMatches++;
            }
          } catch { /* skip non-printable text */ }
        }
      }
      if (pathHit && fileMatches === 0 && matches.length < maxMatches) {
        matches.push({ path: item.child, line: 0, preview: "文件路径匹配", editable: canEdit });
      }
    }
  }
  await walk("", 0);
  checkDirectory(root, root);
  return { query, matches, truncated };
}

// Include the identity as well as the content. A save must not silently
// target a replacement file with the same name, even if it has the same size.
function identity(info: BigIntStats) {
  return [info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs, info.size].join(":");
}

async function read(root: string, path: string) {
  const { info, ...data } = await readGrantedFile(root, resolve(root, path));
  const version = createHash("sha256").update(JSON.stringify([root, path, identity(info)])).update(data.content).digest("hex");
  const bom = data.encoding === "utf8" && data.content.startsWith("\ufeff");
  if (bom) data.content = data.content.slice(1);
  return { info, bom, view: { ...data, path, version, editable: editable(path, data.size, Number(info.mode)) } };
}

async function save(root: string, path: string, body: Record<string, unknown>, verify: () => void) {
  if (typeof body.version !== "string" || !/^[a-f0-9]{64}$/.test(body.version) || typeof body.content !== "string")
    throw new AdeError(400, "请先读取文件，再提交版本号和新内容。");
  if (Buffer.byteLength(body.content) > maxEdit) throw oversized();
  checkText(body.content);
  const { info, bom, view } = await read(root, path).catch((error) => {
    if (error instanceof AdeError && error.status === 404) throw conflict();
    throw error;
  });
  if (view.version !== body.version) throw conflict();
  if (view.encoding !== "utf8") throw binary();
  if (view.size > maxEdit) throw oversized();
  if (!view.editable) throw refused();
  // A textarea normalizes CRLF to LF. Retain the existing line endings and
  // use the file's first ending for newly inserted lines.
  const endings = view.content.match(/\r\n?|\n/g) ?? [];
  let index = 0;
  const text = body.content.replace(/^\ufeff/, "").replace(/\r\n?|\n/g, () => endings[index++] ?? endings[0] ?? "\n");
  const bytes = Buffer.from((bom ? "\ufeff" : "") + text);
  if (bytes.length > maxEdit) throw oversized();
  const file = resolve(root, path);
  const folder = dirname(file);
  const temp = join(folder, ".ade-" + randomUUID() + ".tmp");
  const check = () => {
    verify();
    checkDirectory(root, folder);
    const current = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!current?.isFile() || current.nlink !== 1n || identity(current) !== identity(info)) throw conflict();
    accessSync(file, constants.W_OK);
  };
  // No await between the final identity check and atomic replacement. Two
  // overlapping saves of the same version cannot both succeed in this host.
  check();
  if (text === view.content) return view;
  const fd = openSync(temp, "wx", 0o600);
  try {
    let expected: BigIntStats;
    try {
      writeFileSync(fd, bytes);
      fchmodSync(fd, Number(info.mode & 0o777n));
      fsyncSync(fd);
      expected = fstatSync(fd, { bigint: true });
    } finally {
      closeSync(fd);
    }
    check();
    const candidate = lstatSync(temp, { bigint: true });
    if (!candidate.isFile() || candidate.nlink !== 1n || expected.ino !== candidate.ino ||
        expected.birthtimeNs !== candidate.birthtimeNs || expected.size !== candidate.size) throw conflict();
    renameSync(temp, file);
  } catch (error) {
    try { checkDirectory(root, folder); unlinkSync(temp); } catch { /* keep the original failure */ }
    throw error;
  }
  const saved = await read(root, path);
  if (saved.view.content !== text || saved.bom !== bom) throw conflict();
  return saved.view;
}

const gitError = () => new AdeError(409, "无法安全读取 Git 记录，请确认这是普通 Git 仓库的根目录。");
const win = process.platform === "win32";

function gitExecutable(root: string) {
  const preferred = win
    ? [process.env.ProgramFiles, process.env.ProgramW6432, process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs")]
        .map((dir) => dir && join(dir, "Git", "cmd"))
    : ["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];
  for (const dir of [...preferred, ...(process.env.PATH || "").split(delimiter)]) {
    if (!dir || !isAbsolute(dir)) continue;
    try {
      const file = realpathSync.native(join(dir, win ? "git.exe" : "git"));
      const rel = relative(root, file);
      if (!isAbsolute(rel) && !rel.startsWith(".." + sep)) continue;
      accessSync(file, constants.X_OK);
      if (lstatSync(file).isFile()) return file;
    } catch { /* try the next installed location */ }
  }
  throw new AdeError(409, "未找到 Git，请先在电脑上安装。");
}

// Git must not inherit repository or user configuration. In particular, even
// 'status' can invoke an arbitrary clean filter or fsmonitor from .git/config.
// Use a disposable index and HEAD, with no hooks, config, remotes or alternates.
export async function gitContext(root: string, temp: string, registry=gitWorkspaces()) {
  const dot = join(root, ".git");
  let repo = dot, admin = dot;
  if (lstatSync(dot, {throwIfNoEntry:false})?.isFile()) {
    const self = registry?.list().find(item=>!relative(item.path,root));
    if (!registry || !self || registry.resolve(self.id)!==root) throw gitError();
    const result=repository(root,registry);
    repo=result.common;
    admin=result.dir;
  }
  const objects = join(repo, "objects");
  function local(path: string, max: number) {
    let file = path === "HEAD" || path === "index" ? admin : repo;
    for (const part of path.split("/")) {
      if (!safePart(part)) throw gitError();
      file = join(file, part);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return;
      if (stat.isSymbolicLink()) throw gitError();
    }
    const info = lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > max || relative(file, realpathSync.native(file))) throw gitError();
    return file;
  }
  for (const folder of [repo, objects, join(objects, "info"), join(objects, "pack")]) {
    const stat = lstatSync(folder, { throwIfNoEntry: false });
    if (!stat && folder !== repo && folder !== objects) continue;
    if (!stat?.isDirectory() || relative(folder, realpathSync.native(folder))) throw gitError();
  }
  for (const name of ["alternates", "http-alternates"])
    if (lstatSync(join(objects, "info", name), { throwIfNoEntry: false })) throw gitError();
  const headFile = local("HEAD", 4096);
  if (!headFile) throw gitError();
  const head = (await readFile(headFile, "utf8")).trim();
  let hash: string | undefined = head;
  let branch = "HEAD · " + head.slice(0, 8);
  if (head.startsWith("ref: refs/heads/")) {
    const ref = head.slice(5);
    branch = ref.slice("refs/heads/".length);
    const loose = local(ref, 4096);
    hash = loose ? (await readFile(loose, "utf8")).trim() : undefined;
    if (!hash) {
      const packed = local("packed-refs", 2 * 1024 * 1024);
      if (packed) hash = (await readFile(packed, "utf8")).split(/\r?\n/).find((line) => line.endsWith(" " + ref))?.split(" ")[0];
    }
  }
  if (hash !== undefined && !/^[a-f0-9]{40}$/i.test(hash)) throw gitError();
  const index = local("index", 48 * 1024 * 1024);
  if (index) await copyFile(index, join(temp, "index"));
  await mkdir(join(temp, "refs"));
  await writeFile(join(temp, "HEAD"), (hash ?? "ref: refs/heads/initial") + "\n");
  const git = gitExecutable(root);
  const env = {
    ...(win ? { SystemRoot: process.env.SystemRoot } : {}),
    PATH: dirname(git),
    GIT_DIR: temp,
    GIT_WORK_TREE: root,
    GIT_OBJECT_DIRECTORY: objects,
    GIT_CONFIG_GLOBAL: join(temp, "config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
  function run(args: string[], maxBuffer = 2 * 1024 * 1024) {
    return new Promise<string>((resolve, reject) => {
      execFile(git, [
        "--literal-pathspecs", "--no-optional-locks", "--no-pager",
        "-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + temp,
        "-c", "core.quotePath=false", "-c", "maintenance.auto=false",
        ...(win ? ["-c", "core.filemode=false", "-c", "core.ignorecase=true"] : []),
        ...args,
      ], { env, cwd: temp, windowsHide: true, timeout: 8000, maxBuffer, encoding: "buffer" },
      (error, output) => {
        if (error) return reject(error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
          ? new AdeError(413, "Git 输出过大，请在电脑上查看。") : gitError());
        if (!isUtf8(output)) return reject(binary());
        resolve(output.toString());
      });
    });
  }
  return { run, branch, hash, objects, indexFile: join(admin,"index") };
}

export async function projectBranch(root: string, registry?: Workspaces) {
  const temp = await mkdtemp(join(tmpdir(), "ade-branch-"));
  try {
    return (await gitContext(root, temp, registry)).branch;
  } finally {
    await rm(temp, { recursive:true, force:true });
  }
}

async function gitQuery(root: string, path?: string, scope?: Scope, registry?: Workspaces, cursor?: ReturnType<typeof pageCursor>) {
  let current: Awaited<ReturnType<typeof readGrantedFile>> | undefined;
  if (path) {
    if (fileType(path)?.binary !== false) throw binary();
    current = await readGrantedFile(root, resolve(root, path), scope ? "review" : true, cursor ? 4 : 1).catch((error) => {
      if (error instanceof AdeError && error.status === 404) return undefined;
      throw error;
    });
  }
  const temp = await mkdtemp(join(tmpdir(), "ade-git-"));
  try {
    const { run, hash, branch } = await gitContext(root, temp, registry);
    const status = await run([
      "status", "--porcelain=v1", "-z", "--no-renames", "--ignore-submodules=all",
      scope === "staged" || scope === "unstaged" ? "--untracked-files=no" : "--untracked-files=all",
      ...(path ? ["--", path] : []),
    ]);
    const changes = new Map<string, Change>();
    const sizes = new Map<string, number>();
    let truncated = false;
    for (const line of status.split("\0")) {
      const name = line.slice(3);
      if ((path && name !== path) || !(allowed(name) || (scope && skillDocument(name))) || !fileType(name)) continue;
      const entry = changeFor(name, line.slice(0, 2), scope);
      if (!entry) continue;
      const file = resolve(root, name);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1 || relative(realpathSync.native(file), file))) continue;
      if (!stat && fullAddition(entry, scope, !!hash)) continue;
      if (changes.has(name)) {
        // A staged deletion followed by an untracked file at the same path
        // has two independent patches. Do not present one as their net diff.
        changes.set(name, { path: name, staged: true, unstaged: true, status: "M", reason: "recreated" });
        continue;
      }
      if (changes.size >= maxItems) { truncated = true; break; }
      changes.set(name, entry);
      if (stat) sizes.set(name, stat.size);
    }
    if (!path) {
      const entries = [...changes.values()];
      if (scope) await countChanges(root, entries, scope, !!hash, run, sizes);
      return { branch, entries, truncated };
    }
    const change = changes.get(path);
    if (!change) return cursor ? diffPage(root,path,scope,"",cursor) : { path, diff: "", truncated: false };
    if (change.reason === "recreated") throw new AdeError(409, "文件已从暂存区删除后重建，请分别查看已暂存与未跟踪的变更。");
    if (change.status === "U") throw new AdeError(409, "此文件有合并冲突，请在电脑上核对。");
    if (!current && change.status !== "D" && scope !== "staged") throw conflict();
    let diff = "";
    if (!fullAddition(change, scope, !!hash)) {
      diff = await run([...diffOptions(scope), "--", path], cursor ? 8 * 1024 * 1024 : undefined);
      if (/^(?:(?:new file |deleted file |old |new )mode (?:120000|160000)|Binary files )/m.test(diff)) throw binary();
    } else if (current) {
      const text = current.content.replace(/^\ufeff/, "");
      const content = text.replace(/\n$/, "");
      let lines = text ? 1 : 0;
      for (let i=0; i<content.length; i++) if (content[i]==="\n") lines++;
      diff = "--- /dev/null\n+++ b/" + path + "\n@@ -0,0 +1," + lines + " @@\n" +
        (text ? "+" + content.replaceAll("\n","\n+") + "\n" : "");
    }
    checkText(diff);
    if (cursor) return diffPage(root,path,scope,diff,cursor);
    const limit = 128 * 1024;
    const bytes = Buffer.from(diff);
    truncated = bytes.length > limit;
    return { path, diff: truncated ? bytes.toString("utf8", 0, limit).replace(/\ufffd$/, "") : diff, truncated };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

// A file can be byte-for-byte identical on two branches. Bind new clients'
// file reads and saves to a checkout as well as the existing per-file CAS.
export function projectCheckout(root:string, registry?:Workspaces) {
  try {
    const ref=checkoutRef(root,registry);
    if (ref) return createHash("sha256").update(ref).digest("hex");
  } catch { /* unsupported Git metadata must never expand the file grant */ }
  return undefined;
}

export async function projectRequest(method: string, body: Record<string, unknown>, resolveRoot: () => string, registry?:Workspaces) {
  const root = resolveRoot();
  const verify = () => {
    if (root !== resolveRoot() || !isAbsolute(root) || !lstatSync(root).isDirectory()) throw refused();
    if (body.checkout !== undefined && (typeof body.checkout!=="string" || body.checkout!==projectCheckout(root,registry)))
      throw new AdeError(409,"分支已切换。原分支草稿仍在本页，请重新打开工作台或切回原分支。");
  };
  try {
    verify();
    let result;
    if (method === "project.changes") {
      result = await gitQuery(root, undefined, reviewScope(body.scope), registry);
    } else if (method === "project.search") {
      result = await search(root, body.query);
    } else {
      const path = body.path === undefined && method === "project.list" ? "" : body.path;
      if (typeof path !== "string" || !(allowed(path) || (method === "project.list" && !path) ||
          (method === "project.diff" && reviewScope(body.scope) && skillDocument(path)))) throw refused();
      switch (method) {
        case "project.list": result = await list(root, path); break;
        case "project.read": result = (await read(root, path)).view; break;
        case "project.page": result = await readTextPage(root,path,pageCursor(body)); break;
        case "project.download": {
          const offset = body.offset === undefined ? 0 : body.offset;
          const length = body.length === undefined ? DOWNLOAD_CHUNK_BYTES : body.length;
          const fingerprint = typeof body.fingerprint === "string" && body.fingerprint ? body.fingerprint : undefined;
          if (typeof offset !== "number" || typeof length !== "number")
            throw new AdeError(400, "下载分片参数无效。");
          result = await readGrantedFileChunk(root, resolve(root, path), offset, length, fingerprint);
          break;
        }
        case "project.save": result = await save(root, path, body, verify); break;
        case "project.diff": result = await gitQuery(root, path, reviewScope(body.scope), registry,
          body.paged === true ? pageCursor(body) : undefined); break;
        default: throw new AdeError(404, "未知项目操作。");
      }
    }
    verify();
    return result;
  } catch (error) {
    if (error instanceof AdeError) throw error;
    throw new AdeError(409, "项目内容不可用或正在更新，请刷新后重试。");
  }
}
