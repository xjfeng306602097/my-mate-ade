// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { refuse, text, type Input } from "./git-host.js";

export const MAX_NODES=6;
export const branchName=/^ade-team-[a-f0-9]{12}-[1-6]$/;
const nodeName=/^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
export type Preparation = "start"|"install";
export type Node = {
  node_id:string; needs:string[]; environment?:Preparation;
  state:"waiting"|"sending"|"sent"|"blocked"; prompt_hash:string; upstream?:Record<string,string>;
  blocked?: "dependency"|"checkout"|"environment"|"receipt";
};
export type Route = {host_id:string; workspace_id:string; node?:Node};
export function preparation(value:unknown):Preparation|undefined {
  if (value===undefined || value==="start" || value==="install") return value;
  return refuse("不支持该工作树环境。",400);
}

export function newNode(row:Input,prompt:string):Node {
  const name=row.node_id, needs=row.needs===undefined?[]:row.needs;
  if (typeof name!=="string" || !nodeName.test(name) || !Array.isArray(needs) || needs.length>=MAX_NODES ||
      new Set(needs).size!==needs.length || needs.some(n=>typeof n!=="string" || !nodeName.test(n) || n===name))
    return refuse("请使用不重复的节点 ID，并选择有效的前置节点。",400);
  const environment=preparation(row.environment);
  return {node_id:name, needs:[...needs],...(environment && {environment}), state:"waiting",prompt_hash:promptHash(prompt)};
}
export function validateRoutes(jobs:Route[]) {
  const hosts=new Set(jobs.map(j=>j.host_id));
  const graph=jobs.some(j=>j.node);
  if (!hosts.has("local") || hosts.size<2 || hosts.size>3 || jobs.length>MAX_NODES ||
      (!graph && hosts.size!==jobs.length)) refuse("请选择本机和 1 至 2 台不同的执行主机。",400);
  if (!graph) return;
  const nodes=new Set(jobs.map(j=>j.node?.node_id));
  if (nodes.has(undefined) || nodes.size!==jobs.length ||
      new Set(jobs.filter(j=>j.host_id==="local").map(j=>j.workspace_id)).size!==1)
    refuse("需为全部节点提供不同 ID，本机节点应使用同一集成项目。",400);
  const ready=new Set<string>();
  while (ready.size<jobs.length) {
    const next=jobs.find(({node})=>node && !ready.has(node.node_id) && node.needs.every(n=>ready.has(n)));
    if (!next?.node) refuse("前置节点不存在或节点间形成了循环。",400);
    ready.add(next.node.node_id);
  }
}
export const promptHash=(prompt:string)=>createHash("sha256").update(prompt).digest("hex");
export function assignmentPrompt(goal:unknown,instruction:unknown) {
  return "共同目标\n"+text(goal,3200)+"\n\n本机分工\n"+text(instruction,3200)+
    "\n\n请在本次独立工作树内完成分工，保留修改供统一核对。请勿提交、推送或操作其他工作树。";
}
export const nodeInfo=(node?:Node)=>node ? {node_id:node.node_id,needs:node.needs,
  environment:node.environment || "checkout"} : {};

// Pending prompts live only in memory. Read-only status calls never dispatch;
// a new host process needs an explicit resume with the same instructions.
export class GraphQueue {
  private tasks=new Map<string,{prompts:Map<string,string>;until:number;timer?:NodeJS.Timeout}>();
  begin(id:string,prompts:Map<string,string>) {
    if (this.tasks.size>=8 && !this.tasks.has(id)) refuse("正在调度的跨主机分工过多，请先完成或暂停已有任务。",429);
    this.pause(id);
    this.tasks.set(id,{prompts,until:Date.now()+12*3600_000});
  }
  get(id:string){return this.tasks.get(id)?.prompts;}
  active(){return this.tasks.size>0;}
  pause(id:string){
    clearTimeout(this.tasks.get(id)?.timer);
    this.tasks.delete(id);
  }
  close(){for (const id of this.tasks.keys()) this.pause(id);}
  schedule(id:string,run:()=>Promise<boolean>,wait=1500) {
    const task=this.tasks.get(id);
    if (!task) return;
    clearTimeout(task.timer);
    task.timer=setTimeout(async()=>{
      if (this.tasks.get(id)!==task) return;
      let more=false;
      try { if (Date.now()<task.until) more=await run(); } catch { /* pause on any unconfirmed result */ }
      if (this.tasks.get(id)!==task) return;
      if (more) this.schedule(id,run);
      else this.pause(id);
    },wait);
    task.timer.unref();
  }
}
