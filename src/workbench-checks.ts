// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { sep } from "node:path";
import { AdeError } from "./agents/index.js";
import { detectTests, testRunners, validRunner, type TestRunner } from "./project-tests.js";
import { projectFingerprint } from "./tournament-suite.js";

type Context = {
  workspace:string; owner:string; root:string;
  guard:()=>void;
  git:()=>Promise<{branch:string;head:string;revision:string}|undefined>;
  test:(runner:TestRunner,signal:AbortSignal,before:()=>Promise<void>)=>Promise<{passed:boolean;executed?:boolean;output:string}>;
};
type Run = {
  id:string; workspace_id:string; runner:TestRunner; branch:string; head:string;
  status:"running"|"cancelled"|"passed"|"failed"|"stale"|"unverified";
  started_at:string; finished_at?:string; output?:string;
};
type Job = {owner:string;revision:string;run:Run;control:AbortController};
const changed = () => new AdeError(409,"工作树、分支或文件已变化，请重新检查。");

// Confirmed, fixed test runners only. No terminal text or model output is
// interpreted as a command. Results are local to this device and checkout.
export class WorkbenchChecks {
  private readonly jobs = new Map<string, Job>();
  private readonly plans = new Map<string,{owner:string;workspace:string;revision:string;expires:number}>();
  private readonly active = new Map<string, Job>();
  running() {return this.active.size>0;}
  close() {
    for(const job of this.active.values()) job.control.abort();
    this.plans.clear();
  }
  private async version(ctx:Context,signal?:AbortSignal) {
    ctx.guard();
    const git=await ctx.git();
    const tree=await projectFingerprint(ctx.root,signal);
    ctx.guard();
    const revision=createHash("sha256").update(JSON.stringify([ctx.workspace,git?.revision,tree])).digest("hex");
    return {branch:git?.branch || "",head:git?.head || "",revision};
  }
  async request(body:Record<string,unknown>,ctx:Context):Promise<
    {result:Run|null} | {workspace_id:string;id:string;branch:string;head:string;runners:{runner:TestRunner;command:string}[]}
  > {
    const {operation,id}=body, key=JSON.stringify([ctx.owner,ctx.workspace]);
    ctx.guard();
    if (Object.keys(body).some(k=>!["operation","id","workspace_id","runner","confirmed"].includes(k)))
      throw new AdeError(400,"工作台仅支持已检测到的项目测试。");
    const last=this.jobs.get(key);
    if (operation==="status") {
      if (id!==undefined && id!==last?.run.id) throw changed();
      if (!last) return {result:null};
      const result={...last.run};
      if (["passed","failed"].includes(result.status)) {
        try { if ((await this.version(ctx)).revision!==last.revision) result.status="stale"; }
        catch {result.status="stale";}
      }
      ctx.guard();
      if (last!==this.jobs.get(key)) throw changed();
      return {result};
    }
    if (operation==="cancel") {
      if (!last || id!==last.run.id) throw changed();
      last.control.abort();
      return {result:{...last.run}};
    }
    if (operation==="plan") {
      const runners=detectTests(ctx.root).map(runner=>({runner,command:testRunners[runner]}));
      if (!runners.length) throw new AdeError(400,"当前目录未检测到支持的测试配置。");
      const {branch,head,revision}=await this.version(ctx);
      const token=randomUUID();
      for(const [k,v] of this.plans) if (v.expires<Date.now() || (v.owner===ctx.owner && v.workspace===ctx.workspace)) this.plans.delete(k);
      if (this.plans.size>=128) throw new AdeError(429,"待确认测试过多，请稍后再试。");
      this.plans.set(token,{owner:ctx.owner,workspace:ctx.workspace,expires:Date.now()+120000,revision});
      return {workspace_id:ctx.workspace,id:token,branch,head,runners};
    }
    const runner=body.runner;
    if (operation!=="run" || !validRunner(runner) || typeof id!=="string" || body.confirmed!==true)
      throw new AdeError(400,"请确认要运行的项目测试。");
    if (last?.run.id===id) {
      if (last.run.runner!==runner) throw changed();
      return this.request({operation:"status",id},ctx);
    }
    const plan=this.plans.get(id);
    if (!plan || plan.expires<Date.now() || plan.workspace!==ctx.workspace || plan.owner!==ctx.owner ||
        !detectTests(ctx.root).includes(runner)) throw changed();
    const {branch,head,revision}=await this.version(ctx);
    if (this.plans.get(id)!==plan || revision!==plan.revision) throw changed();
    if (this.active.has(ctx.workspace) || this.active.size>=4) throw new AdeError(409,"已有测试正在运行，请先查看进度。");
    const job:Job={owner:ctx.owner,revision,control:new AbortController(),
      run:{id,workspace_id:ctx.workspace,runner,branch,head,status:"running",started_at:new Date().toISOString()}};
    this.plans.delete(id);
    this.active.set(ctx.workspace,job);
    this.jobs.delete(key);
    this.jobs.set(key,job);
    if (this.jobs.size>64) for (const [k,v] of this.jobs) {
      if (v.run.status!=="running") {this.jobs.delete(k); break;}
    }
    void this.execute(job,ctx);
    return {result:{...job.run}};
  }
  private async execute(job:Job,ctx:Context) {
    const {signal}=job.control;
    const run=job.run;
    const verify=async()=>{
      signal.throwIfAborted();
      if ((await this.version(ctx,signal)).revision!==job.revision) throw changed();
      signal.throwIfAborted();
    };
    try {
      const result=await ctx.test(run.runner,signal,verify);
      ctx.guard();
      run.output=result.output.replaceAll(pathToFileURL(ctx.root).href+"/","")
        .replaceAll(ctx.root+sep,"").replaceAll(ctx.root.replaceAll("\\","/")+"/","").slice(-8000);
      try {
        await verify();
        run.status=result.executed===false?"unverified":result.passed?"passed":"failed";
      } catch {run.status="stale";}
    } catch(error) {
      run.status="unverified";
      run.output=error instanceof AdeError ? error.message : "未获得有效测试结果，请检查项目和测试权限。";
    } finally {
      if (signal.aborted) {run.status="cancelled"; run.output="测试已取消。";}
      run.finished_at=new Date().toISOString();
      this.active.delete(ctx.workspace);
    }
  }
}
