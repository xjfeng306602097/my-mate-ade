// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { join } from "node:path";
import { closeSync, openSync, lstatSync } from "node:fs";
import { AdeError } from "./agents/index.js";
import { previewArtifact, htmlCompanions, readStoredArtifactSource } from "./preview.js";
import { markdownPaths } from "../web/rich.js";

export type Source = { ref:string; node?:string; round?:number; title:string; text:string; companions?:string[] };
export type Scope = { workspace:string; boundary:number; root:string; sources:Source[] };
export type ArtifactCategory = "html" | "image" | "pdf" | "code" | "text";
export type ArtifactStatus = "current" | "changed" | "moved_or_missing" | "unsaved" | "unauthorized";
type File = Awaited<ReturnType<typeof previewArtifact>>["file"] & {assets?: {name:string; content:string}[]};
const denied = () => new AdeError(403,"产物所属会话或项目已变化，请返回原会话核对授权。");
const hash = (s:string) => createHash("sha256").update(s).digest("hex");
const keyOf = (s:Source) => hash(JSON.stringify([s.ref,s.text]));
function canonicalPath(raw: string): string {
  let p = raw.trim().replace(/\\/g, "/");
  if (/^(?:[a-z]:\/|\/|~\/|sandbox:|attachment:)/i.test(p)) return p;
  while (p.startsWith("./")) p = p.slice(2);
  while (p.includes("/./")) p = p.replace(/\/\.\//g, "/");
  p = p.replace(/\/{2,}/g, "/");
  return p || raw;
}
function isNoiseCitation(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (/^(?:git|get-content|get-childitem|set-content|select-string|test-path|cat|ls|dir|type|head|tail|grep|rg|find|node|npm|npx|pnpm|yarn|python|python3|pwsh|powershell|cmd|curl|wget|cd|echo|mkdir|rm|mv|cp|chmod|chown|sed|awk)\s+/i.test(trimmed))
    return true;
  if (/(?:^|[\\/])ade-(?:isolated|worktree)-[a-z0-9_-]+(?:[\\/]|$)/i.test(trimmed))
    return true;
  return false;
}
function categoryOf(mime: string, name: string): ArtifactCategory {
  if (mime === "text/html") return "html";
  if (mime.startsWith("image/")) return "image";
  if (mime === "application/pdf") return "pdf";
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|c|cpp|h|css|scss|json|yaml|yml|toml|sql|sh|ps1)$/i.test(name)) return "code";
  return "text";
}
function statusHint(status: ArtifactStatus): string {
  switch (status) {
    case "current": return "与当前项目文件一致";
    case "changed": return "磁盘文件已更新，与该快照版本不同";
    case "moved_or_missing": return "原路径文件已移动或删除，仍可查看历史快照";
    case "unsaved": return "回复已引用该文件，但项目目录中尚未保存";
    case "unauthorized": return "路径越界、含受限内容或缺少项目授权，不可读取";
  }
}

// Immutable content, separate from project files and from preferences. A snapshot
// is reachable only via a live owner and the same grant and workspace epoch.
export class Deliverables {
  private db?: DatabaseSync;
  private closed = false;
  private readonly pending = new Map<string,Promise<void>>();
  private readonly tickets = new Map<string,number>();
  constructor(private readonly dir:string, private readonly scope:(id:string)=>Scope) {}

  private storage() {
    if (this.closed) throw denied();
    if (this.db) return this.db;
    const name=join(this.dir,"artifacts.sqlite");
    for(const suffix of ["","-journal","-wal","-shm"]) {
      const st=lstatSync(name+suffix,{throwIfNoEntry:false});
      if(st && (!st.isFile() || st.nlink!==1)) throw denied();
      if(!st && !suffix) closeSync(openSync(name,"wx",0o600));
    }
    const {DatabaseSync}=createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const db=new DatabaseSync(name);
    try {
      db.exec("PRAGMA secure_delete=ON; PRAGMA busy_timeout=2000;" +
        "CREATE TABLE IF NOT EXISTS artifacts (id TEXT PRIMARY KEY, owner TEXT, workspace TEXT, boundary INTEGER," +
        " source TEXT, title TEXT, path TEXT, name TEXT, mime TEXT, size INTEGER, saved TEXT, digest TEXT, data BLOB) STRICT;" +
        "CREATE INDEX IF NOT EXISTS artifact_owners ON artifacts(owner,workspace,boundary)");
      const cols = new Set((db.prepare("PRAGMA table_info(artifacts)").all() as { name: string }[]).map(c => c.name));
      if (!cols.has("node_id")) db.exec("ALTER TABLE artifacts ADD COLUMN node_id TEXT NOT NULL DEFAULT ''");
      if (!cols.has("round")) db.exec("ALTER TABLE artifacts ADD COLUMN round INTEGER NOT NULL DEFAULT 0");
      this.db=db;
      return db;
    } catch(e) { db.close(); throw e; }
  }
  private save(id:string,scope:Scope,s:Source,rawPath:string,file:File) {
    const path = canonicalPath(rawPath);
    const payload=Buffer.from(JSON.stringify(file));
    const db=this.storage();
    const digest=hash(payload.toString());
    const previous=db.prepare("SELECT id,digest FROM artifacts WHERE owner=? AND workspace=? AND boundary=? AND path=? ORDER BY rowid DESC LIMIT 1")
      .get(id,scope.workspace,scope.boundary,path);
    if(previous?.digest===digest) return;
    // Only adjacent identical versions are duplicates. A revert is a new version.
    db.prepare("INSERT INTO artifacts (id,owner,workspace,boundary,source,title,path,name,mime,size,saved,digest,data,node_id,round) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(randomUUID(),id,scope.workspace,scope.boundary,keyOf(s)+"/"+(previous?.id??""),s.title.slice(0,120),path,file.name,file.mime,file.size,
        new Date().toISOString(),digest,payload,s.node??"",s.round??0);
    // Bound both the number of tiny files and total retained byte count.
    db.exec("DELETE FROM artifacts WHERE rowid IN (SELECT n FROM (SELECT rowid AS n," +
      " SUM(length(data)) OVER (ORDER BY rowid DESC) AS bytes, row_number() OVER (ORDER BY rowid DESC) AS pos" +
      " FROM artifacts) WHERE bytes>268435456 OR pos>1500)");
  }
  guard(id:string,version:unknown) {
    if(typeof version!=="string") throw denied();
    const {workspace,boundary,root}=this.scope(id);
    const args=[id,workspace,boundary,version] as const;
    const check=()=>{
      const next=this.scope(id);
      if(next.workspace!==workspace||next.root!==root||next.boundary!==boundary||
        !this.storage().prepare("SELECT 1 FROM artifacts WHERE owner=? AND workspace=? AND boundary=? AND id=?").get(...args))
        throw denied();
    };
    check();
    return {check,args,root};
  }
  open(id:string,version:unknown) {
    const {args}=this.guard(id,version);
    const row=this.storage().prepare("SELECT data FROM artifacts WHERE owner=? AND workspace=? AND boundary=? AND id=?").get(...args);
    if(!(row?.data instanceof Uint8Array)) throw denied();
    return JSON.parse(Buffer.from(row.data).toString()) as File;
  }
  async list(id:string,refresh=false) {
    const scope = this.scope(id);
    const {workspace,boundary,root}=scope;
    await this.pending.get(id);
    if(refresh||!this.storage().prepare("SELECT 1 FROM artifacts WHERE owner=? AND workspace=? AND boundary=? LIMIT 1")
      .get(id,workspace,boundary)) await this.collect(id,refresh,true);
    const next=this.scope(id);
    if(next.workspace!==workspace||next.boundary!==boundary||next.root!==root) throw denied();
    const rawItems=this.storage().prepare("SELECT id AS version,title,name,path,mime,size,saved,substr(digest,1,10) AS digest,data,node_id,round" +
      " FROM artifacts WHERE owner=? AND workspace=? AND boundary=? ORDER BY rowid DESC LIMIT 200").all(id,workspace,boundary) as Array<{
        version: string; title: string; name: string; path: string; mime: string; size: number;
        saved: string; digest: string; data: Uint8Array; node_id: string; round: number;
      }>;
    // Count duplicate basenames across distinct paths and assign per-path version numbers
    const pathsByName = new Map<string, Set<string>>();
    const countByPath = new Map<string, number>();
    for (const item of rawItems) {
      const set = pathsByName.get(item.name) ?? new Set<string>();
      set.add(item.path);
      pathsByName.set(item.name, set);
      countByPath.set(item.path, (countByPath.get(item.path) ?? 0) + 1);
    }
    const seenPerPath = new Map<string, number>();
    const liveStatusCache = new Map<string, { status: ArtifactStatus; contentHash?: string }>();
    const checkLive = async (path: string, savedData: Uint8Array): Promise<ArtifactStatus> => {
      let cached = liveStatusCache.get(path);
      if (!cached) {
        try {
          const current = await readStoredArtifactSource(root, path);
          const contentHash = hash(JSON.stringify([current.mime, current.size, current.content]));
          cached = { status: "current", contentHash };
        } catch (err) {
          if (err instanceof AdeError && err.status === 404) cached = { status: "moved_or_missing" };
          else cached = { status: "unauthorized" };
        }
        liveStatusCache.set(path, cached);
      }
      if (cached.status !== "current") return cached.status;
      try {
        const parsed = JSON.parse(Buffer.from(savedData).toString()) as File;
        const savedHash = hash(JSON.stringify([parsed.mime, parsed.size, parsed.content]));
        return cached.contentHash === savedHash ? "current" : "changed";
      } catch {
        return "changed";
      }
    };
    const items = [];
    for (const item of rawItems) {
      const totalForPath = countByPath.get(item.path) ?? 1;
      const idx = seenPerPath.get(item.path) ?? 0;
      seenPerPath.set(item.path, idx + 1);
      const version_num = totalForPath - idx;
      const status = await checkLive(item.path, item.data);
      const { data: _omit, ...base } = item;
      items.push({
        ...base,
        category: categoryOf(item.mime, item.name),
        version_num,
        duplicate_name: (pathsByName.get(item.name)?.size ?? 0) > 1,
        status,
        status_hint: statusHint(status),
      });
    }
    // Also detect cited paths that are not yet saved on disk or are unauthorized
    const savedPaths = new Set(rawItems.map(i => canonicalPath(i.path)));
    const unresolved: Array<{ path: string; title: string; node_id: string; round: number; status: ArtifactStatus; status_hint: string }> = [];
    const seenUnresolved = new Set<string>();
    for (const src of scope.sources) {
      for (const p of markdownPaths(src.text)) {
        const canon = canonicalPath(p);
        if (savedPaths.has(canon) || seenUnresolved.has(canon) || p.length >= 1024 || isNoiseCitation(p)) continue;
        seenUnresolved.add(canon);
        let status: ArtifactStatus = "unsaved";
        try {
          await previewArtifact(root, src.text, p);
        } catch (err) {
          status = err instanceof AdeError && err.status === 404 ? "unsaved" : "unauthorized";
        }
        unresolved.push({ path: canon, title: src.title, node_id: src.node ?? "", round: src.round ?? 0, status, status_hint: statusHint(status) });
        if (unresolved.length >= 24) break;
      }
      if (unresolved.length >= 24) break;
    }
    return { items, ...(unresolved.length ? { unresolved } : {}) };
  }
  collect(id:string,refresh=false,backfill=false,nodes?:string[]) {
    const ticket=this.tickets.get(id)??0;
    const last=this.pending.get(id);
    const work=async()=>{
      if(this.closed||ticket!==(this.tickets.get(id)??0)) return;
      const scope=this.scope(id);
      const sources=backfill?scope.sources:nodes?scope.sources.filter(s=>s.node&&nodes.includes(s.node)):
        scope.sources.filter(s=>!s.node).slice(0,1);
      const visited=new Set<string>();
      let budget=backfill?60:24;
      for(const source of sources) {
        if(!budget) break;
        const paths=[...markdownPaths(source.text)].filter(p=>p.length<1024).slice(0,24);
        for(const path of paths) {
          const canon = canonicalPath(path);
          if(visited.has(canon)) continue;
          if(!budget) break;
          budget--;
          try {
            const artifact=await previewArtifact(scope.root,source.text,path);
            const savePath = canonicalPath(artifact.path);
            const file:File=artifact.file;
            if(file.mime==="text/html") file.assets=await htmlCompanions(scope.root,artifact.path,file.content,
              source.companions??[source.text]);
            if(this.closed||ticket!==(this.tickets.get(id)??0)) return;
            const current=this.scope(id);
            if(current.workspace!==scope.workspace||current.boundary!==scope.boundary||current.root!==scope.root) return;
            const title=refresh?"手动保存":backfill?"首次补录 · "+source.title:source.title;
            this.save(id,scope,{...source,title},savePath,file);
            visited.add(canon);
            visited.add(savePath);
          } catch(e) {
            if(e instanceof AdeError) continue; // Unavailable or ineligible citations do not grant directory access.
            throw e;
          }
        }
      }
    };
    const task=(last??Promise.resolve()).catch(()=>{}).then(work);
    this.pending.set(id,task);
    const done=()=>{if(this.pending.get(id)===task)this.pending.delete(id);};
    task.then(done,done);
    return task;
  }
  forget(id:string) {
    this.tickets.set(id,(this.tickets.get(id)??0)+1);
    if(!this.closed && (this.db||lstatSync(join(this.dir,"artifacts.sqlite"),{throwIfNoEntry:false})))
      this.storage().prepare("DELETE FROM artifacts WHERE owner=?").run(id);
  }
  removeWorkspace(id:string) {
    if(!this.closed && (this.db||lstatSync(join(this.dir,"artifacts.sqlite"),{throwIfNoEntry:false})))
      this.storage().prepare("DELETE FROM artifacts WHERE workspace=?").run(id);
  }
  close(){ this.closed=true; this.db?.close(); this.db=undefined; }
}
