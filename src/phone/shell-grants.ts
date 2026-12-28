// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProtectedDevices } from "./devices.js";
import type { Level } from "../project-access.js";
import type { SettingsDatabase } from "../settings-database.js";

type Codec = ConstructorParameters<typeof ProtectedDevices>[1];
type Grant = { device: string; workspace: string; level: Exclude<Level,"none"> };
const validLevel = (level:unknown):level is Grant["level"] => level === "read" || level === "edit" || level === "shell";
const validId = (value: unknown) => typeof value === "string" &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
const legacy = "ade-phone-shell-v1";
// A v1 reader assumes every entry is a shell grant. Never use that format
// for lower levels, even if the local installation later rolls back.
const format = "ade-phone-project-v2";
const limit = 256 * 1024;

// Only an explicit desktop grant belongs here. Pairing and the choice to
// remember an agent's Full access are separate, independent permissions.
export class ShellGrants {
  private readonly file: string;

  constructor(private readonly dir: string, private readonly codec: Codec, private readonly database?: SettingsDatabase) {
    this.file = join(dir, "shell-grants.bin");
  }

  private available() {
    return this.codec.isEncryptionAvailable() &&
      !(process.platform === "linux" && this.codec.getSelectedStorageBackend?.() === "basic_text");
  }

  // An absent file means no grants. An unreadable file must not prevent boot
  // or allow a partially valid set of entries to confer terminal access.
  private decode(bytes:Buffer): Grant[] | undefined {
      if (!bytes.length || bytes.length > limit || !this.available()) return;
      const text = this.codec.decryptString(Buffer.from(bytes));
      if (bytes.equals(Buffer.from(text))) return;
      const data = JSON.parse(text);
      if ((data?.format !== format && data?.format !== legacy) || !Array.isArray(data.grants)) return;
      const seen = new Set<string>();
      const grants: Grant[] = [];
      for (const entry of data.grants) {
        if (!validId(entry?.device) || !validId(entry.workspace)) return;
        if (data.format === legacy && entry.level !== undefined) return;
        const level = data.format === legacy ? "shell" : entry.level;
        if (!validLevel(level)) return;
        const id = entry.device + ":" + entry.workspace;
        if (seen.has(id)) return;
        seen.add(id);
        grants.push({ device:entry.device,workspace:entry.workspace,level });
      }
      return grants;
  }

  private load(): Grant[] | undefined {
    try {
      if (this.database) {
        const bytes = this.database.permission("phone-grants",data=>{
          if (!this.decode(data)) throw Error("无法读取旧手机授权。");
        });
        return bytes ? this.decode(bytes) : [];
      }
      const info = lstatSync(this.file, { throwIfNoEntry: false });
      if (!info) return [];
      if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > limit) return;
      return this.decode(readFileSync(this.file));
    } catch {
      return;
    }
  }

  private save(grants: Grant[]) {
    if (!grants.length) return this.clear();
    const temp = this.file + "." + randomUUID() + ".tmp";
    try {
      if (!this.available()) throw new Error();
      const text = JSON.stringify({ format, grants });
      const encrypted = this.codec.encryptString(text);
      if (!Buffer.isBuffer(encrypted) || !encrypted.length || encrypted.length > limit ||
          encrypted.equals(Buffer.from(text))) throw new Error();
      if (this.database) return this.database.putPermission("phone-grants",encrypted);
      mkdirSync(this.dir, { recursive:true, mode:0o700 });
      writeFileSync(temp, encrypted, { flag:"wx", mode:0o600, flush:true });
      renameSync(temp, this.file);
    } catch {
      throw new Error("无法安全保存手机项目授权，请检查系统密钥服务和磁盘权限。");
    } finally {
      rmSync(temp, { force:true });
    }
  }

  has(device: string, workspace: string, level:Level = "shell"): boolean {
    return this.load()?.some(g => g.device === device && g.workspace === workspace && g.level === level) ?? false;
  }

  set(device: string, workspace: string, remember: boolean, level:Level = "shell") {
    if (!validId(device) || !validId(workspace) || typeof remember !== "boolean")
      throw new Error("手机或项目标识无效。");
    const matches = (g: Grant) => g.device === device && g.workspace === workspace;
    if (!remember) return this.revoke(matches);
    if (!validLevel(level)) throw new Error("手机权限级别无效。");
    const grants = this.load();
    if (!grants) throw new Error("无法读取已保存的手机项目授权，请检查系统密钥服务。");
    if (grants.find(matches)?.level !== level)
      this.save([...grants.filter(g => !matches(g)), { device, workspace, level }]);
  }

  private revoke(matches: (grant: Grant) => boolean) {
    const grants = this.load();
    // A locked store cannot be selectively edited. Never let a revoked
    // permission silently return after the key service becomes available.
    if (!grants) return this.clear();
    const keep = grants.filter(g => !matches(g));
    if (keep.length !== grants.length) this.save(keep);
  }

  revokeDevice(device: string) {
    this.revoke(g => g.device === device);
  }

  revokeWorkspace(workspace: string) {
    this.revoke(g => g.workspace === workspace);
  }

  clear() {
    if (this.database) return this.database.putPermission("phone-grants");
    rmSync(this.file, { force:true });
  }

  restore(devices: string[], workspaceIds: string[], callback: (device: string, workspace: string, level: Grant["level"]) => void) {
    const paired = new Set(devices);
    const projects = new Set(workspaceIds);
    for (const { device, workspace, level } of this.load() ?? []) {
      if (paired.has(device) && projects.has(workspace)) callback(device, workspace, level);
    }
  }
}
