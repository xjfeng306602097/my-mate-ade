// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { DatabaseSync } from "node:sqlite";
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { defaults, validPreferences } from "../web/preferences.js";

type Permission = "agent-trust" | "phone-grants";
const files = {
  "agent-trust": ["access-trust.json", 1024 * 1024],
  "phone-grants": ["shell-grants.bin", 256 * 1024],
} as const;

function regular(path: string) {
  const info = lstatSync(path, { throwIfNoEntry:false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw Error("配置路径不是独立的普通文件。");
  return info;
}

// One connection, owned by the Electron main process. The renderer can only
// patch allowlisted device preferences. Permissions never go through that IPC.
export class SettingsDatabase {
  private readonly db: DatabaseSync;
  constructor(private readonly dir: string) {
    mkdirSync(dir, {recursive:true, mode:0o700});
    const file = join(dir,"settings.sqlite");
    for (const suffix of ["-journal","-wal","-shm"]) regular(file+suffix);
    if (!regular(file)) closeSync(openSync(file,"wx",0o600));
    this.db = new DatabaseSync(file);
    try {
      this.db.exec("PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;");
      const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
      if (version === 0) this.transaction(() => {
        this.db.exec(`
          CREATE TABLE device_preferences (
            name TEXT PRIMARY KEY, value TEXT NOT NULL CHECK(json_valid(value))
          ) STRICT;
          CREATE TABLE permissions (
            scope TEXT PRIMARY KEY CHECK(scope IN ('agent-trust','phone-grants')),
            payload BLOB
          ) STRICT;
          PRAGMA user_version=1;
        `);
      });
      else if (version !== 1) throw Error("配置数据库版本过高，请使用新版 ADE。");
      this.db.prepare("SELECT name, value FROM device_preferences LIMIT 0").all();
      this.db.prepare("SELECT scope, payload FROM permissions LIMIT 0").all();
      this.db.exec("CREATE TABLE IF NOT EXISTS desktop_update (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL CHECK(enabled IN(0,1))) STRICT");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private transaction<T>(action:()=>T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // First writer imports the old localStorage record. Later windows only
  // update the keys the user actually touched, even after a factory reset.
  preferences(initial:unknown, patch?:unknown) {
    return this.transaction(() => {
      const rows = this.db.prepare("SELECT name,value FROM device_preferences").all();
      const current = validPreferences(rows.length ?
        Object.fromEntries(rows.map(r => [String(r.name),JSON.parse(String(r.value))])) : initial);
      const changes = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
      const next = validPreferences({...current,...changes});
      const write = this.db.prepare("INSERT INTO device_preferences(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value");
      for (const key of Object.keys(defaults)) {
        if (!rows.length || Object.hasOwn(changes,key)) write.run(key,JSON.stringify(next[key]));
      }
      return next;
    });
  }

  // The background host can start without a renderer. Do not initialize
  // defaults here: legacy UI preferences are migrated on first renderer use.
  enabled(name:"desktopAlerts"|"attention"|"finished"){
    const row=this.db.prepare("SELECT value FROM device_preferences WHERE name=?").get(name);
    return row ? row.value==="true" : defaults[name]===true;
  }

  // Preserve the existing validators and OS encryption. A NULL payload is a
  // persistent tombstone, so an old file can never resurrect revoked consent.
  permission(scope:Permission, validate:(data:Buffer)=>void):Buffer | undefined {
    const row = this.db.prepare("SELECT payload FROM permissions WHERE scope=?").get(scope);
    if (row) return row.payload instanceof Uint8Array ? Buffer.from(row.payload) : undefined;
    const [name,max] = files[scope];
    const path = join(this.dir,name);
    const info = regular(path);
    if (!info) {
      this.putPermission(scope);
      return;
    }
    if (!info.size || info.size > max) throw Error("旧授权文件大小无效。");
    const bytes = readFileSync(path);
    validate(bytes);
    this.putPermission(scope,bytes);
    // Finish the DB commit before retiring the old active file. A locked
    // legacy file must never displace newer changes in the SQLite database.
    try {
      const now = regular(path);
      if (now && now.ino === info.ino && now.size === bytes.length && readFileSync(path).equals(bytes)) unlinkSync(path);
    } catch { console.warn("旧授权文件无法清理，后续仅使用 SQLite 中的记录。"); }
    return bytes;
  }

  putPermission(scope:Permission, bytes?:Buffer) {
    if (bytes && (!bytes.length || bytes.length > files[scope][1])) throw Error("授权记录大小无效。");
    this.db.prepare("INSERT INTO permissions(scope,payload) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET payload=excluded.payload")
      .run(scope,bytes ?? null);
  }
  // Kept out of browser/mobile preference imports and ordinary renderer patches.
  automaticUpdates(enabled?: boolean) {
    if (typeof enabled === "boolean") {
      this.db.prepare("INSERT INTO desktop_update(id,enabled) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled").run(enabled ? 1 : 0);
    }
    return this.db.prepare("SELECT enabled FROM desktop_update WHERE id=1").get()?.enabled === 1;
  }

  close() { this.db.close(); }
}
