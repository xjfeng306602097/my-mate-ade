// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { get } from "node:http";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AdeError } from "./agents/index.js";
import { launch, type CLI } from "./agents/process.js";
import { isolateEnvironment, withTemporaryDirectory } from "./agents/temporary-profile.js";
import { describePlan, linkedWorkspace, localRuntime, serviceArgs, worktreePlan, type WorktreePlan } from "./worktree-plan.js";
import type { Workspaces } from "./workspaces.js";

const host = "127.0.0.1";
const lifetime = 2 * 60 * 60_000;
type State = "confirming" | "preparing" | "starting" | "ready" | "stopping" | "stopped" | "failed";
type Lease = {
  id:string; workspace:string; root:string; state:State; autoStop:boolean; owner?:string;
  ports:Map<string,number>; controller:AbortController; closed?:Promise<void>; expires?:number; failure?:string;
};
export type ConfirmEnvironment = (workspace:string, details:string) => Promise<boolean>;

function release(server:Server) {
  return new Promise<void>(resolve=>{ if (server.listening) server.close(()=>resolve()); else resolve(); });
}
async function reserve(allocated:Set<number>) {
  for (let i=0;i<8;i++) {
    const server=createServer(socket=>socket.destroy());
    await new Promise<void>((resolve,reject)=>{
      server.once("error",reject);
      server.listen({host,port:0,exclusive:true},resolve);
    });
    const address=server.address();
    if (address && typeof address!=="string" && !allocated.has(address.port)) {
      allocated.add(address.port);
      return {server,port:address.port};
    }
    await release(server);
  }
  throw new AdeError(409,"无法分配独立的本地端口。");
}

// Probe only the reserved loopback endpoints. Do not follow redirects or pass
// credentials through to a project process. The response body is discarded.
function probe(port:number,path:string,signal:AbortSignal) {
  return new Promise<boolean>(resolve=>{
    const request=get({hostname:host,port,path,agent:false,signal,timeout:750},response=>{
      const code=response.statusCode || 0;
      resolve(code>=200 && code<400);
      response.destroy();
    });
    request.on("timeout",()=>request.destroy()).on("error",()=>resolve(false));
  });
}
// A service that ignores HOST and listens on all interfaces is reachable on
// another loopback address too (127.0.0.2 on Linux/Windows, ::1 on dual-stack/macOS).
// Reject it before reporting readiness.
function probeLoopback(address:string,port:number,signal:AbortSignal) {
  return new Promise<boolean>(resolve=>{
    const socket=createConnection({host:address,port,signal});
    const finish=(found:boolean)=>{socket.destroy();resolve(found);};
    socket.once("connect",()=>finish(true)).once("error",()=>finish(false));
    socket.setTimeout(250,()=>finish(false));
  });
}
function wildcard(port:number,signal:AbortSignal) {
  if (signal.aborted) return Promise.resolve(false);
  const probes=process.platform==="darwin" ? ["::1","127.0.0.2"] : ["127.0.0.2","::1"];
  const local=new AbortController();
  const onAbort=()=>local.abort();
  signal.addEventListener("abort",onAbort,{once:true});
  return new Promise<boolean>(resolve=>{
    let pending=probes.length, settled=false;
    const done=(found:boolean)=>{
      if (settled) return;
      settled=true;
      signal.removeEventListener("abort",onAbort);
      local.abort();
      resolve(found);
    };
    for (const address of probes) {
      void probeLoopback(address,port,local.signal).then(found=>{
        if (found) done(true);
        else if (--pending===0) done(false);
      });
    }
  });
}
function verifyModules(root:string) {
  const path=join(root,"node_modules");
  const info=lstatSync(path,{throwIfNoEntry:false});
  if (info && (!info.isDirectory() || info.isSymbolicLink() || realpathSync.native(path)!==path))
    throw new AdeError(403,"请先移除指向其他目录的 node_modules 链接。");
}

export class WorktreeEnvironments {
  private readonly jobs=new Map<string,Lease>();
  private readonly allocated=new Set<number>();
  private disposed=false;
  constructor(private readonly workspaces:Workspaces) {}

  plan(workspace:string) {
    return worktreePlan(this.workspaces,workspace);
  }
  status(workspace:string) {
    const item=this.jobs.get(workspace);
    if (!item) return {state:"stopped" as const,id:undefined,session_id:undefined,services:[]};
    return {state:item.state,id:item.id,auto_stop:item.autoStop,session_id:item.owner,
      expires_at:item.expires ? new Date(item.expires).toISOString() : undefined,
      services:item.state==="ready" ? [...item.ports].map(([name,port])=>({name,port,url:"http://"+host+":"+port+"/"})) : [],
      ...(item.failure && {message:item.failure})};
  }
  private verify(item:Lease,revision?:string) {
    item.controller.signal.throwIfAborted();
    if (this.disposed || linkedWorkspace(this.workspaces,item.workspace).root!==item.root ||
        (revision && this.plan(item.workspace).revision!==revision))
      throw new AdeError(409,"工作树或启动方案已变化，请重新确认。");
    verifyModules(item.root);
  }
  private end(item:Lease,failure?:string) {
    if (item.controller.signal.aborted) return;
    item.failure=failure;
    item.state="stopping";
    item.controller.abort();
  }
  running() {
    return [...this.jobs.values()].some(item=>item.state!=="stopped" && item.state!=="failed");
  }
  async stop(workspace:string, id?:string) {
    const item=this.jobs.get(workspace);
    if (id!==undefined && (!id || id!==item?.id)) throw new AdeError(409,"环境已更换，请先刷新。");
    if (item) {
      this.end(item);
      await item.closed;
    }
    return this.status(workspace);
  }
  async revoke(workspace:string) {
    for (const item of this.jobs.values()) {
      try {
        if (workspace===item.workspace) this.end(item);
        else this.verify(item);
      } catch { this.end(item,"项目授权已变化，环境已停止。"); }
    }
    await Promise.all([...this.jobs.values()].filter(j=>j.controller.signal.aborted).map(j=>j.closed));
    this.jobs.delete(workspace);
  }
  close() {
    this.disposed=true;
    for (const item of this.jobs.values()) this.end(item);
    return Promise.all([...this.jobs.values()].map(item=>item.closed));
  }
  // Only the first associated task owns automatic cleanup. No later task can
  // take over a lease or terminate another session's services.
  bind(workspace?:string,owner?:string) {
    const item=workspace && this.jobs.get(workspace);
    if (item && owner && item.autoStop && item.state==="ready" && !item.owner) item.owner=owner;
  }
  ports(workspace?:string,owner?:string) {
    const item=workspace && this.jobs.get(workspace);
    if (!item || item.state!=="ready" || (item.owner && item.owner!==owner)) return;
    return Object.fromEntries(item.ports);
  }
  owns(owner:string) {
    return [...this.jobs.values()].some(job=>job.autoStop && job.owner===owner);
  }
  finished(owner:string) {
    for (const item of this.jobs.values()) if (item.autoStop && item.owner===owner) this.end(item);
  }

  async start(workspace:string,revision:unknown,prepare:boolean,autoStop:boolean,confirm?:ConfirmEnvironment) {
    if (!confirm || this.disposed) throw new AdeError(403,"请在桌面端确认工作树环境。");
    const previous=this.jobs.get(workspace);
    const active=(item:Lease)=>item.state!=="stopped" && item.state!=="failed";
    if (previous && active(previous)) throw new AdeError(409,"工作树环境正在运行或准备中，请先查看状态。");
    if ([...this.jobs.values()].filter(active).length>=6) throw new AdeError(429,"同时最多可运行六个工作树环境。");
    const {root}=linkedWorkspace(this.workspaces,workspace);
    const plan=this.plan(workspace);
    if (revision!==plan.revision) throw new AdeError(409,"启动方案已变化，请重新检查。");
    if (prepare && !plan.install_available) throw new AdeError(409,"需要 package.json 和匹配的依赖锁文件才能准备依赖。");
    const item:Lease={id:randomUUID(),workspace,root,autoStop,state:"confirming",controller:new AbortController(),ports:new Map()};
    this.jobs.set(workspace,item);
    let ready!:()=>void;
    const started=new Promise<void>(resolve=>{ready=resolve;});
    item.closed=(async()=>{
      try {
        const consent=confirm(workspace,basename(root)+"\n\n"+describePlan(plan,prepare,autoStop));
        const aborted=new Promise<false>(resolve=>item.controller.signal.addEventListener("abort",()=>resolve(false),{once:true}));
        if (!await Promise.race([consent,aborted])) throw new AdeError(403,"未确认执行工作树环境。");
        this.verify(item,plan.revision);
        await withTemporaryDirectory(dir=>this.supervise(item,plan,prepare,dir,ready));
      } catch (error) {
        if (!item.controller.signal.aborted)
          this.end(item,error instanceof AdeError ? error.message : "工作树环境启动失败，请核对本机工具、依赖和端口配置。");
      } finally {
        for (const port of item.ports.values()) this.allocated.delete(port);
        item.ports.clear();
        item.state=item.failure?"failed":"stopped";
        item.expires=undefined;
      }
    })();
    await Promise.race([started,item.closed]);
    if (item.state!=="ready") throw new AdeError(item.failure==="未确认执行工作树环境。"?403:409,item.failure || "环境启动已取消。");
    return this.status(workspace);
  }

  private async supervise(item:Lease,plan:WorktreePlan,prepare:boolean,directory:string,ready:()=>void) {
    const signal=item.controller.signal;
    const runtime=localRuntime(this.workspaces);
    const children:CLI[]=[];
    const reservations=new Map<string,Server>();
    const timeout=setTimeout(()=>this.end(item,"开发环境已到达两小时运行上限。"),lifetime);
    item.expires=Date.now()+lifetime;
    const monitor=setInterval(()=>{
      try { this.verify(item); } catch { this.end(item,"项目授权、目录或依赖路径已变化，服务已停止。"); }
    },3000);
    timeout.unref(); monitor.unref();
    try {
      const env:NodeJS.ProcessEnv={...process.env};
      isolateEnvironment(env,directory);
      for (const key of Object.keys(env)) if (key.toUpperCase()==="PATH") delete env[key];
      const data=join(directory,"project-data");
      mkdirSync(data,{mode:0o700});
      Object.assign(env,{PATH:runtime.path,HOST:host,ADE_DATA_DIR:data,BROWSER:"none",CI:"1",
        GIT_TERMINAL_PROMPT:"0",NPM_CONFIG_USERCONFIG:join(directory,"empty.npmrc"),
        YARN_ENABLE_SCRIPTS:"false",COREPACK_ENABLE_DOWNLOAD_PROMPT:"0",
        ...(process.versions.electron && {ELECTRON_RUN_AS_NODE:"1"})});
      if (prepare) {
        item.state="preparing";
        const command=runtime.resolveManager(plan.manager,plan.install_command);
        this.verify(item,plan.revision);
        const proc=launch(command,item.root,{...env},signal,false,{service:true});
        children.push(proc);
        proc.input.end();
        const limit=setTimeout(()=>this.end(item,"准备依赖超过五分钟，已停止。"),300_000);
        try {
          if (await proc.closed!==0) throw new AdeError(409,"准备依赖失败，请核对包管理器、网络和锁文件。");
        } finally { clearTimeout(limit); }
      }
      item.state="starting";
      for (const service of plan.services) {
        signal.throwIfAborted();
        const {server,port}=await reserve(this.allocated);
        reservations.set(service.name,server);
        item.ports.set(service.name,port);
        env["ADE_PORT_"+service.name.toUpperCase()]=String(port);
      }
      for (const service of plan.services) {
        const port=String(item.ports.get(service.name));
        const args=serviceArgs(plan,service,port);
        const command=service.entry?runtime.node(args):runtime.resolveManager(plan.manager,args);
        await release(reservations.get(service.name)!);
        this.verify(item,plan.revision);
        const proc=launch(command,item.root,{...env,PORT:port,ADE_SERVICE:service.name},signal,false,{service:true});
        children.push(proc);
        void proc.closed.then(()=>this.end(item,"服务 "+service.name+" 已退出，已回收本组其他服务。"));
      }
      const deadline=Date.now()+plan.timeout_ms;
      let successes=0;
      while (successes<2) {
        signal.throwIfAborted();
        const checks=await Promise.all(plan.services.map(s=>probe(item.ports.get(s.name)!,s.health_path,signal)));
        if (Date.now()>deadline) throw new AdeError(409,"服务就绪检查超时，请检查 HOST、PORT 和健康检查路径。");
        successes=checks.every(Boolean)?successes+1:0;
        if (successes<2) await delay(120,undefined,{signal});
      }
      if ((await Promise.all([...item.ports.values()].map(port=>wildcard(port,signal)))).some(Boolean))
        throw new AdeError(403,"服务可能监听了所有网络接口。已停止，请将 HOST 绑定到 127.0.0.1。");
      this.verify(item);
      item.state="ready";
      ready();
      await new Promise<void>(resolve=>signal.addEventListener("abort",()=>resolve(),{once:true}));
    } catch (error) {
      this.end(item,error instanceof AdeError ? error.message : "无法启动服务，请检查工具、端口和项目配置。");
    } finally {
      clearInterval(monitor);
      clearTimeout(timeout);
      await Promise.all([...Array.from(reservations.values(),release),...children.map(c=>c.dispose())]);
    }
  }
}
