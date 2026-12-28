// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileAt, refuse, repository } from "./git-host.js";
import type { Workspaces } from "./workspaces.js";
import type { Command } from "./agents/discovery.js";

const managers = ["npm","pnpm","yarn","bun"] as const;
type Manager = typeof managers[number];
const lockfiles = new Map<string,Manager>([
  ["package-lock.json","npm"], ["npm-shrinkwrap.json","npm"], ["pnpm-lock.yaml","pnpm"],
  ["yarn.lock","yarn"], ["bun.lock","bun"], ["bun.lockb","bun"],
]);
type Service = { name:string; entry?:string; script?:string; health_path:string; args:string[] };
type Plan = {
  revision:string; manager:Manager; install_available:boolean; install_recommended:boolean;
  services:Service[]; timeout_ms:number; configured:boolean; install_command:string[];
};

function object(v:unknown): v is Record<string,unknown> { return !!v && typeof v==="object" && !Array.isArray(v); }
function parse(bytes:Buffer | undefined, label:string): Record<string,unknown> {
  if (!bytes) return {};
  try {
    const data = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/,""));
    if (object(data)) return data;
  } catch { /* never echo parser errors from a repository */ }
  return refuse("请检查 "+label+" 的 JSON 格式。",400);
}
const validKeys = (v:Record<string,unknown>, keys:string[])=>Object.keys(v).every(key=>keys.includes(key));

export function linkedWorkspace(workspaces:Workspaces, id:string) {
  const root = workspaces.resolve(id);
  const {dir,common} = repository(root,workspaces);
  if (dir===common) refuse("环境管理仅支持已授权的独立 Git 工作树。",403);
  return {root,dir,common};
}

// Recomputing this digest after the native dialog binds consent to the worktree,
// service definitions, launch files, package scripts and dependency lockfile.
export function worktreePlan(workspaces:Workspaces, id:string): Plan {
  const {root,dir} = linkedWorkspace(workspaces,id);
  const digest = createHash("sha256").update(JSON.stringify([id,dir]));
  const read = (name:string, limit:number) => {
    const path = fileAt(root,name);
    const info = lstatSync(path,{throwIfNoEntry:false});
    if (!info) return;
    if (!info.isFile() || info.size>limit) refuse("环境配置、入口或锁文件过大。");
    const bytes = readFileSync(path);
    digest.update(JSON.stringify([name,bytes.length])).update(bytes);
    return bytes;
  };
  const config = parse(read("ade.json",64*1024),"ade.json");
  const pkg = parse(read("package.json",1024*1024),"package.json");
  const scripts = object(pkg.scripts) ? pkg.scripts : {};
  const locked = new Set<Manager>();
  for (const [name,manager] of lockfiles) if (read(name,16*1024*1024)) locked.add(manager);
  const declared = typeof pkg.packageManager==="string" ? pkg.packageManager.split("@")[0] as Manager : undefined;
  if ((declared && !managers.includes(declared)) || locked.size>1 || (declared && locked.size && !locked.has(declared)))
    refuse("包管理器与锁文件不一致，请先核对 package.json 和项目锁文件。");
  const manager:Manager = declared || [...locked][0] || "npm";
  const yarnModern = manager==="yarn" && typeof pkg.packageManager==="string" && !/^yarn@1\./.test(pkg.packageManager);
  const install_command = manager==="npm" ? ["ci","--ignore-scripts","--no-audit","--no-fund"] :
    yarnModern ? ["install","--immutable"] : ["install","--frozen-lockfile","--ignore-scripts"];
  const install_available = !!locked.size && (typeof pkg.name==="string" || object(pkg.scripts));
  const configured = config.environment!==undefined;
  const env = configured ? config.environment : {};
  if (!object(env) || !validKeys(env,["install","services","timeout_ms"]) ||
      (config.version!==undefined && config.version!==1) ||
      (env.install!==undefined && typeof env.install!=="boolean"))
    refuse("请检查 ade.json 的 version 和 environment 设置。",400);
  const timeout_ms = env.timeout_ms===undefined ? 30_000 : env.timeout_ms;
  if (typeof timeout_ms!=="number" || !Number.isInteger(timeout_ms) || timeout_ms<1000 || timeout_ms>120_000)
    refuse("请将服务就绪超时设置在 1000 到 120000 毫秒之间。",400);
  const script = ["dev","start"].find(k=>typeof scripts[k]==="string" && scripts[k]);
  const selected = env.services===undefined ? (script ? [{name:"web",script}] : []) : env.services;
  if (!Array.isArray(selected) || !selected.length || selected.length>4)
    refuse("请提供 dev 或 start 脚本，或在 ade.json 中指定 1 至 4 个服务。",400);
  const keys = new Set<string>();
  const services:Service[] = selected.map(row=>{
    if (!object(row) || !validKeys(row,["name","entry","script","health_path","args"]) ||
        typeof row.name!=="string" || !/^[a-z][a-z0-9_]{0,23}$/.test(row.name) || keys.has(row.name) ||
        (row.entry===undefined)===(row.script===undefined)) refuse("服务名须唯一，每项需要一个脚本或入口文件。",400);
    keys.add(row.name);
    const args = row.args===undefined ? [] : row.args;
    if (!Array.isArray(args) || args.length>16 ||
        args.some(v=>typeof v!=="string" || !/^(?:\{port\}|\{host\}|--[a-z][a-z0-9-]{0,39}|[a-z0-9_]{1,32})$/i.test(v)))
      refuse("服务参数只支持简单选项、名称、{port} 和 {host}。",400);
    const health_path = row.health_path===undefined ? "/" : row.health_path;
    if (typeof health_path!=="string" || !/^\/[a-z0-9_./-]{0,127}$/i.test(health_path) ||
        health_path.includes("//") || health_path.includes("..")) refuse("请使用不含参数的本地健康检查路径。",400);
    if (row.entry!==undefined) {
      if (typeof row.entry!=="string" || !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,180}\.(?:mjs|cjs|js)$/.test(row.entry) ||
          !read(row.entry,8*1024*1024)) refuse("Node 服务入口必须为工作树内的普通脚本文件。",400);
      return {name:row.name,entry:row.entry,health_path,args};
    }
    if (typeof row.script!=="string" || !/^[\w][\w:.-]{0,63}$/.test(row.script) ||
        typeof scripts[row.script]!=="string" || !scripts[row.script]) refuse("未找到指定的 package.json 脚本。",400);
    return {name:row.name,script:row.script,health_path,args};
  });
  return {revision:digest.digest("hex"),manager,services,timeout_ms,install_available,install_command,
    install_recommended:env.install===true,configured};
}

export type WorktreePlan = ReturnType<typeof worktreePlan>;

export function serviceArgs(plan:WorktreePlan, service:Service, port:string) {
  const params = service.args.map(a=>a==="{port}"?port:a==="{host}"?"127.0.0.1":a);
  return service.entry ? ["./"+service.entry,...params] :
    ["run",service.script!,...(params.length && plan.manager==="npm"?["--"]:[]),...params];
}

export function describePlan(plan:WorktreePlan, prepare:boolean, autoStop:boolean) {
  const commands = plan.services.map(s=>
    s.name+" · "+(s.entry?"node":plan.manager)+" "+serviceArgs(plan,s,"{port}").join(" ")+" · GET "+s.health_path);
  if (prepare) commands.unshift(plan.manager+" "+plan.install_command.join(" "));
  return commands.join("\n")+"\n\n"+(prepare?"将按锁文件准备依赖，可能联网并替换工作树中的现有依赖。\n":"跳过安装依赖。\n")+
    "将使用独立的临时目录和动态端口。项目脚本以你的本机权限执行，可以访问文件、网络和项目配置。只运行你信任的代码。\n"+
    (autoStop?"绑定的任务结束后自动停止。":"可在 Git 工作树页手动停止。")+" 最长运行两小时。";
}

function inside(root:string, path:string) {
  const rel=relative(root,path);
  return rel!==".." && !rel.startsWith(".."+sep) && !isAbsolute(rel);
}

// Never let cwd, a relative PATH entry or a workspace-supplied shim choose the
// manager itself. The explicitly approved package script can run project tools.
export function localRuntime(workspaces:Workspaces) {
  const roots=workspaces.list().map(w=>w.path);
  const safe=(path:string)=>!roots.some(root=>inside(root,path));
  const dirs = new Set<string>();
  for (const raw of [dirname(process.execPath),...(process.env.PATH||"").split(delimiter)]) {
    if (!isAbsolute(raw)) continue;
    try {
      const path=realpathSync.native(raw);
      if (safe(path) && lstatSync(path).isDirectory()) dirs.add(path);
    } catch { /* unavailable PATH component */ }
  }
  const node = (args:string[]):Command=>({file:process.execPath,args});
  const resolveManager = (manager:Manager,args:string[]):Command => {
    const win=process.platform==="win32";
    const scripts = manager==="npm"?["npm/bin/npm-cli.js"]:manager==="pnpm"?["pnpm/bin/pnpm.cjs","corepack/dist/pnpm.js"]:
      manager==="yarn"?["yarn/bin/yarn.js","corepack/dist/yarn.js"]:[];
    for (const dir of dirs) {
      const choices = [manager+(win?".exe":""),...scripts.map(s=>join("node_modules",s))];
      for (const choice of choices) {
        try {
          const file=realpathSync.native(join(dir,choice));
          if (!safe(file) || !lstatSync(file).isFile()) continue;
          if (choice!==choices[0]) return node([file,...args]);
          accessSync(file,constants.X_OK);
          return {file,args};
        } catch { /* try next machine installation */ }
      }
    }
    return refuse("请在电脑上安装 "+manager+" 后重新准备。");
  };
  return {path:[...dirs].join(delimiter),node,resolveManager};
}
