// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AdeError, type Provider } from "./agents/index.js";
import type { SettingsDatabase } from "./settings-database.js";

type Grant = { client: string; workspace: string; provider: Provider };
const key = (value: unknown) => typeof value === "string" && value.length <= 256 && !!value.trim();
const valid = (grant: Grant) => key(grant?.client) && key(grant.workspace) &&
  ["codex", "claude", "antigravity"].includes(grant.provider);
const same = (a: Grant, b: Grant) =>
  a.client === b.client && a.workspace === b.workspace && a.provider === b.provider;

// Only the host supplies the client identity. Remembered consent never replaces
// the current project identity check or a paired device's terminal permission.
export class AccessTrust {
  private readonly file: string;

  constructor(dir: string, private readonly database?: SettingsDatabase) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "access-trust.json");
    if (database) {
      // Import at startup even if the first session uses a different provider.
      try { this.read(); }
      catch { console.warn("无法读取旧版完全访问授权，未授予额外权限。"); }
    }
  }

  has(client: string, workspace: string, provider: Provider): boolean {
    const grant = { client, workspace, provider };
    try {
      return valid(grant) && this.read().some((entry) => same(entry, grant));
    } catch {
      return false;
    }
  }

  set(client: string, workspace: string, provider: Provider, enabled: boolean) {
    const grant = { client, workspace, provider };
    if (!valid(grant) || typeof enabled !== "boolean") throw new AdeError(400, "完全访问授权范围无效。");
    const entries = this.read();
    if (entries.some((entry) => same(entry, grant)) === enabled) return;
    this.save(enabled ? [...entries, grant] : entries.filter((entry) => !same(entry, grant)));
  }

  revokeWorkspace(workspace: string) {
    this.remove((entry) => entry.workspace === workspace);
  }

  revokeClient(client: string, workspace?: string) {
    this.remove((entry) => entry.client === client && (!workspace || entry.workspace === workspace));
  }

  private remove(match: (entry: Grant) => boolean) {
    const entries = this.read();
    const keep = entries.filter((entry) => !match(entry));
    if (keep.length !== entries.length) this.save(keep);
  }

  private read(): Grant[] {
    try {
      const decode = (bytes:Buffer): Grant[] => {
        if (bytes.length > 1024 * 1024) throw new Error();
        const {version,entries} = JSON.parse(bytes.toString("utf8"));
        if (version !== 1 || !Array.isArray(entries) || !entries.every(valid)) throw new Error();
        return entries;
      };
      if (this.database) {
        const bytes = this.database.permission("agent-trust",decode);
        return bytes ? decode(bytes) : [];
      }
      const info = lstatSync(this.file, { throwIfNoEntry: false });
      if (!info) return [];
      if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) throw new Error();
      return decode(readFileSync(this.file));
    } catch {
      throw new AdeError(500, "无法读取已记住的完全访问授权，请检查桌面端数据目录。");
    }
  }

  private save(entries: Grant[]) {
    const temp = this.file + "." + randomUUID() + ".tmp";
    try {
      const data = JSON.stringify({ version: 1, entries });
      if (Buffer.byteLength(data) > 1024 * 1024) throw new Error();
      if (this.database) return this.database.putPermission("agent-trust",entries.length ? Buffer.from(data) : undefined);
      writeFileSync(temp, data, { mode: 0o600, flag: "wx", flush: true });
      renameSync(temp, this.file);
    } catch {
      rmSync(temp, { force: true });
      throw new AdeError(500, "无法保存完全访问授权，请检查磁盘和访问权限。");
    }
  }
}
