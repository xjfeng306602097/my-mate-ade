// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { AdeError } from "./agents/index.js";

type Entry = { id: string; path: string; identity: string; pinned?: boolean; branchTask?: string };
export type WorkspaceView = { id: string; name: string; path: string; pinned?: boolean };
export type WorkspaceMoveDirection = "up" | "down" | "top" | "bottom";
const view = ({ id, path, pinned }: Entry): WorkspaceView =>
  pinned ? { id, name: basename(path), path, pinned: true } : { id, name: basename(path), path };
const normalizeEntries = (entries: Entry[]): Entry[] => {
  const pinned: Entry[] = [];
  const rest: Entry[] = [];
  for (const e of entries) {
    const item = { id: e.id, path: e.path, identity: e.identity, ...(e.branchTask && {branchTask:e.branchTask}) };
    if (e.pinned) pinned.push({ ...item, pinned: true });
    else rest.push(item);
  }
  return [...pinned, ...rest];
};
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const reserved = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?: *\.|$)/i;

function inside(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

function inspect(selected: string) {
  if (
    typeof selected !== "string" ||
    !isAbsolute(selected) ||
    selected.includes("\0") ||
    selected.split(/[\\/]/).includes("..") ||
    (process.platform === "win32" && !/^(?:[a-z]:[\\/]|\\\\[^?.\\])/i.test(selected))
  )
    throw new AdeError(400, "请通过文件夹选择器选择本机目录。");
  try {
    // A trailing separator can make lstat follow the last symlink on Unix.
    const normalized = resolve(selected);
    const stat = lstatSync(normalized, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error();
    const path = realpathSync.native(normalized);
    return { path, identity: [stat.dev, stat.ino, stat.birthtimeNs].join(":") };
  } catch {
    throw new AdeError(409, "目录不可用或是链接，请重新选择。");
  }
}

// Only the desktop's native folder picker may register a path. Other clients use opaque IDs.
export class Workspaces {
  private readonly root: string;
  private readonly file: string;
  private readonly home = realpathSync.native(homedir());

  constructor(root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.root = realpathSync.native(root);
    this.file = join(this.root, "workspaces.json");
  }

  private allowed(path: string) {
    if (
      parse(path).root === path ||
      inside(path, this.home) ||
      inside(path, this.root) ||
      inside(this.root, path)
    )
      throw new AdeError(403, "请为项目选择单独的文件夹，避开磁盘根目录、主目录和 ADE 数据目录。");
  }

  private read(): Entry[] {
    try {
      const file = lstatSync(this.file, { throwIfNoEntry: false });
      if (!file) return [];
      if (!file.isFile()) throw new Error();
      const { version, entries } = JSON.parse(readFileSync(this.file, "utf8"));
      if (version !== 1 || !Array.isArray(entries)) throw new Error();
      const ids = new Set<string>();
      for (const e of entries) {
        if (
          typeof e.id !== "string" ||
          !uuid.test(e.id) ||
          ids.has(e.id) ||
          typeof e.path !== "string" ||
          !isAbsolute(e.path) ||
          typeof e.identity !== "string" ||
          (e.branchTask !== undefined && (typeof e.branchTask !== "string" || !/^[a-f0-9]{64}(?:\.[a-f0-9]{64})?$/.test(e.branchTask))) ||
          (e.pinned !== undefined && typeof e.pinned !== "boolean")
        )
          throw new Error();
        ids.add(e.id);
      }
      return normalizeEntries(entries);
    } catch {
      throw new AdeError(500, "无法读取已授权的项目目录。");
    }
  }

  private save(entries: Entry[]) {
    const temp = this.file + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(temp, JSON.stringify({ version: 1, entries }), { mode: 0o600, flag: "wx", flush: true });
      renameSync(temp, this.file);
    } catch {
      rmSync(temp, { force: true });
      throw new AdeError(500, "无法保存项目目录授权，请检查磁盘和访问权限。");
    }
  }

  list() {
    return this.read().map(view);
  }

  branchTask(key: string) {
    const prefix = key.split(".")[0] + ".";
    const found = this.read().find(item => item.branchTask?.startsWith(prefix));
    if (found) {
      if (found.branchTask !== key) throw new AdeError(409, "此请求已分配了其他工作树，请核对原任务。");
      this.resolve(found.id);
      return view(found);
    }
  }

  add(selectedAbsolutePath: string, newFolderName?: string, branchTask?: string) {
    const entries = this.read();
    let target = inspect(selectedAbsolutePath);
    if (newFolderName !== undefined) {
      const name = newFolderName;
      if (
        typeof name !== "string" ||
        !name.trim() ||
        name.length > 255 ||
        /[<>:"/\\|?*\x00-\x1f\x7f]/.test(name) ||
        /[.\s]$/.test(name) ||
        reserved.test(name)
      )
        throw new AdeError(400, "请输入有效的单层文件夹名称，不要包含路径、保留名称或末尾的点和空格。");
      const path = join(target.path, name);
      this.allowed(path);
      try {
        mkdirSync(path, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST")
          throw new AdeError(409, "同名文件或目录已存在，请选择已有文件夹或换一个名称。");
        throw new AdeError(400, "无法新建文件夹，请检查名称和父目录的写入权限。");
      }
      const created = inspect(path);
      if (relative(path, created.path) || inspect(target.path).identity !== target.identity)
        throw new AdeError(409, "目录已变化，请重新选择。");
      target = created;
    }
    this.allowed(target.path);
    const prior = entries.find((e) => !relative(e.path, target.path));
    if (prior?.identity === target.identity) return view(prior);
    const entry: Entry = { id: randomUUID(), ...target, ...(branchTask && {branchTask}) };
    // Append newly added workspaces in join order (oldest first, newest at end)
    // while keeping pinned workspaces fixed at the top.
    const kept = entries.filter((e) => e !== prior);
    this.save(normalizeEntries([...kept, entry]));
    return view(entry);
  }

  setPinned(id: unknown, pinned: unknown): WorkspaceView[] {
    if (typeof id !== "string" || typeof pinned !== "boolean") {
      throw new AdeError(400, "无效的项目置顶参数。");
    }
    const entries = this.read();
    const target = entries.find((e) => e.id === id);
    if (!target) throw new AdeError(404, "项目目录未授权或已移除。");
    if (Boolean(target.pinned) === pinned) return entries.map(view);
    const others = entries.filter((e) => e.id !== id);
    const pinnedList = others.filter((e) => e.pinned);
    const unpinnedList = others.filter((e) => !e.pinned);
    const updated: Entry = { ...target };
    if (pinned) updated.pinned = true;
    else delete updated.pinned;
    const next = pinned
      ? [...pinnedList, updated, ...unpinnedList]
      : [...pinnedList, updated, ...unpinnedList];
    this.save(next);
    return next.map(view);
  }

  reorder(ids: unknown): WorkspaceView[] {
    if (!Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === "string")) {
      throw new AdeError(400, "请提供有效的项目顺序列表。");
    }
    const entries = this.read();
    const seen = new Set<string>();
    const byId = new Map(entries.map((e) => [e.id, e]));
    const ordered: Entry[] = [];
    for (const id of ids) {
      if (seen.has(id)) throw new AdeError(400, "项目顺序列表包含重复项。");
      const entry = byId.get(id);
      if (!entry) throw new AdeError(400, "项目顺序列表包含无效或已移除的项目。");
      seen.add(id);
      ordered.push(entry);
    }
    for (const entry of entries) {
      if (!seen.has(entry.id)) ordered.push(entry);
    }
    const next = normalizeEntries(ordered);
    this.save(next);
    return next.map(view);
  }

  move(id: unknown, direction: unknown): WorkspaceView[] {
    if (
      typeof id !== "string" ||
      (direction !== "up" && direction !== "down" && direction !== "top" && direction !== "bottom")
    ) {
      throw new AdeError(400, "无效的项目移动参数。");
    }
    const entries = this.read();
    const target = entries.find((e) => e.id === id);
    if (!target) throw new AdeError(404, "项目目录未授权或已移除。");
    const pinnedList = entries.filter((e) => e.pinned);
    const unpinnedList = entries.filter((e) => !e.pinned);
    const section = target.pinned ? pinnedList : unpinnedList;
    const pos = section.findIndex((e) => e.id === id);
    const dest =
      direction === "up"
        ? Math.max(0, pos - 1)
        : direction === "down"
          ? Math.min(section.length - 1, pos + 1)
          : direction === "top"
            ? 0
            : section.length - 1;
    if (dest !== pos) {
      section.splice(pos, 1);
      section.splice(dest, 0, target);
      this.save([...pinnedList, ...unpinnedList]);
    }
    return [...pinnedList, ...unpinnedList].map(view);
  }

  resolve(id: unknown) {
    const entry = this.read().find((e) => e.id === id);
    if (!entry) throw new AdeError(404, "项目目录未授权或已移除，请在桌面端重新选择。");
    const target = inspect(entry.path);
    if (entry.identity !== target.identity || relative(entry.path, target.path))
      throw new AdeError(409, "项目目录已被替换，请在桌面端重新选择。");
    this.allowed(target.path);
    return target.path;
  }

  remove(id: unknown) {
    const entries = this.read();
    const keep = entries.filter((e) => e.id !== id);
    if (keep.length === entries.length) throw new AdeError(404, "项目目录未授权或已移除。");
    this.save(keep);
  }
}
