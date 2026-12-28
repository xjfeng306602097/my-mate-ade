// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AdeError } from "../agents/index.js";
import { environment, findCommand, inspectCommand, type Provider } from "../agents/discovery.js";
import { isolateEnvironment } from "../agents/temporary-profile.js";

const supported = ["codex","claude","gemini","antigravity"] as const;
type AccountProvider = typeof supported[number];
type Account = {
  id:string; provider:AccountProvider; name:string; enabled:boolean;
  workspace_ids:string[]; allow_chat:boolean;
};
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const nameOk = (v:unknown):v is string => typeof v === "string" &&
  /^[\p{L}\p{N}_ .()-]{1,40}$/u.test(v) && !!v.trim() && v === v.trim();
const valid = (a:Account) => a && uuid.test(a.id) && supported.includes(a.provider) && nameOk(a.name) &&
  typeof a.enabled === "boolean" && typeof a.allow_chat === "boolean" &&
  Array.isArray(a.workspace_ids) && a.workspace_ids.length <= 128 &&
  a.workspace_ids.every(k => typeof k === "string" && uuid.test(k));

function folder(path:string, create:boolean) {
  if (create && !lstatSync(path,{throwIfNoEntry:false})) mkdirSync(path,{mode:0o700});
  const stat = lstatSync(path,{throwIfNoEntry:false});
  if (!stat?.isDirectory() || stat.isSymbolicLink() || realpathSync.native(path) !== path)
    throw new AdeError(409,"账号配置目录已变化，请在本机核对。");
  return path;
}

// Only ADE-generated opaque IDs select a directory. Credentials, account email,
// CLI output and provider tokens never enter this registry or its public list.
export class AccountProfiles {
  private readonly root:string;
  private readonly file:string;
  private readonly status = new Map<string,string>();
  constructor(store:string) {
    this.root = realpathSync.native(store);
    this.file = join(this.root,"agent-accounts.json");
  }
  private read():Account[] {
    const file=lstatSync(this.file,{throwIfNoEntry:false});
    if (!file) return [];
    try {
      if (!file.isFile() || file.size>256*1024) throw Error();
      const {version,accounts} = JSON.parse(readFileSync(this.file,"utf8"));
      if (version!==1 || !Array.isArray(accounts) || accounts.length>32 || !accounts.every(valid) ||
          new Set(accounts.map(a=>a.id)).size!==accounts.length) throw Error();
      return accounts.map(({id,provider,name,workspace_ids,allow_chat,enabled}:Account)=>
        ({id,provider,name,workspace_ids,allow_chat,enabled}));
    } catch { throw new AdeError(409,"账号配置无法读取，请在本机核对。"); }
  }
  list() {
    return this.read().map(a=>({...a,status:this.state(a.id)}));
  }
  private state(id:string) {
    try {
      if (lstatSync(join(this.directory(id),".needs-sign-in"),{throwIfNoEntry:false})) return "needs_sign_in";
    } catch { return "unverified"; }
    return this.status.get(id) || "unverified";
  }
  get(id:unknown) {
    const account=this.read().find(a=>a.id===id);
    if (!account) throw new AdeError(404,"账号不存在。");
    return account;
  }
  directory(id:string, create=false) {
    if (!uuid.test(id)) throw new AdeError(400,"账号编号无效。");
    const root = folder(join(this.root,"agent-profiles"),create);
    return folder(join(root,id),create);
  }
  save(input:Record<string,unknown>, resolve:(id:string)=>string) {
    if (Object.keys(input).some(k=>!["id","name","provider","workspace_ids","allow_chat","enabled"].includes(k)))
      throw new AdeError(400,"不支持指定账号目录、凭据或自定义命令。");
    const entries=this.read();
    const previous=entries.find(a=>a.id===input.id);
    if (input.id !== undefined && !previous) throw new AdeError(404,"账号不存在。");
    const account={enabled:true,allow_chat:false,workspace_ids:[],...previous,...input,
      id:previous?.id || randomUUID()} as Account;
    if (!valid(account) || (previous && account.provider!==previous.provider) ||
        entries.some(a=>a.id!==account.id && a.provider===account.provider && a.name===account.name) ||
        (!previous && entries.length>=32)) throw new AdeError(400,"请核对账号名称、Agent 和允许的项目。");
    account.workspace_ids=[...new Set(account.workspace_ids)];
    if (account.enabled) account.workspace_ids.forEach(id=>resolve(id));
    if (account.enabled || !previous) this.directory(account.id,!previous);
    const next=entries.filter(a=>a.id!==account.id).concat(account);
    const tmp=this.file+"."+randomUUID()+".tmp";
    try {
      writeFileSync(tmp,JSON.stringify({version:1,accounts:next}),{mode:0o600,flag:"wx",flush:true});
      renameSync(tmp,this.file);
    } catch {
      rmSync(tmp,{force:true});
      throw new AdeError(500,"账号配置无法保存。");
    }
    return account;
  }
  resolve(id:unknown,provider:Provider,workspace?:string) {
    const account=this.get(id);
    if (!account.enabled || account.provider!==provider ||
        !(workspace ? account.workspace_ids.includes(workspace) : account.allow_chat))
      throw new AdeError(403,"该账号未获准用于此项目或 Agent，未切换到其他账号。");
    if (this.state(account.id)==="needs_sign_in")
      throw new AdeError(403,"该账号需要重新登录并检测。");
    return this.directory(account.id);
  }
  rejected(id:string) {
    this.status.set(id,"needs_sign_in");
    try { writeFileSync(join(this.directory(id),".needs-sign-in"),"",{flag:"wx",mode:0o600}); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") console.warn("未能持久保存账号登录状态。");
    }
  }
  async probe(id:string) {
    const {provider}=this.get(id);
    const dir=this.directory(id);
    const check=await inspectCommand(provider,findCommand(provider),dir);
    if (check.status === "needs_sign_in") this.rejected(id);
    else if (check.status === "signed_in" || check.status === "configured") {
      rmSync(join(this.directory(id),".needs-sign-in"),{force:true});
      this.status.set(id,check.status);
    } else if (this.state(id) !== "needs_sign_in") this.status.set(id,check.status);
    return {id,status:this.state(id)};
  }
  login(id:string) {
    const {provider,enabled}=this.get(id);
    if (!enabled) throw new AdeError(403,"请先启用账号。");
    const command=findCommand(provider);
    if (!command) throw new AdeError(409,"请先安装 Agent CLI。");
    const cwd=this.directory(id);
    const env=environment(provider,command);
    isolateEnvironment(env,cwd);
    const args=provider==="codex"?["login"]:provider==="claude"||provider==="antigravity"?["auth","login"]:[];
    return {file:command.file,args:[...command.args,...args],env,cwd};
  }
}
