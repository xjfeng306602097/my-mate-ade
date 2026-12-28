// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// Explicit node -> host routes. Each side checks out the same commit locally.
// Prerequisites gate execution. Only the coordinating desktop receives file
// changes. Other workers never receive peer prompts, source or credentials.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AdeError, isValidProvider, modelSelection, type Sessions } from "./agents/index.js";
import { GraphQueue, assignmentPrompt, branchName, MAX_NODES, newNode, nodeInfo, preparation, promptHash,
  validateRoutes, type Node, type Preparation } from "./host-graph.js";
import { committedSuite, failureLocations, type IntegrationCheck, type SelectedFile } from "./integration-checks.js";
import { refreshWinner, type WinnerTest } from "./tournament-suite.js";
import { publishSelection } from "./atomic-publish.js";
import { allowed, client, fileAt, refuse, text, type Input } from "./git-host.js";
import { gitRequest } from "./git-operations.js";
import { checkText, fileType, readGrantedFile } from "./preview.js";
import type { Workspaces } from "./workspaces.js";
import type { MultiHostRegistry } from "./multi-host.js";

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const digest = (object: unknown) => sha(JSON.stringify(object));
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const hashPattern = /^[0-9a-f]{64}$/;
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// A rejected host must not release the group lock while another host is still
// reading a checkout, especially during shutdown or an immediate refresh.
async function collect<T>(jobs:Promise<T>[]) {
  const results=await Promise.allSettled(jobs);
  return results.map(entry=>{
    if (entry.status==="rejected") throw entry.reason;
    return entry.value;
  });
}
const cap = 512 * 1024;
const limit = 32;
const changed = (): never => refuse("主机、提交或工作树内容已变化，请重新核对。");
const invalid = (): never => refuse("请检查跨主机分工、项目和任务参数。",400);
function object(value:unknown):Input {
  if (!value || typeof value!=="object" || Array.isArray(value)) return invalid();
  return value as Input;
}
function identifier(value:unknown) {
  return typeof value==="string" && uuid.test(value) ? value : invalid();
}

export function branchTaskKey(request:string, workspace:string, name:string, environment?:unknown) {
  return sha(request) + "." + digest([workspace,name,...(environment?[environment]:[])]);
}

type Base = {head:string; revision:string; dirty:boolean; environments?:Preparation[]};
type Job = {host_id:string; workspace_id:string; request_id:string; binding:string;
  branch:string; provider:string; model?:string; node?:Node};
type Transfer = {path:string; content:string|null; base:string|null};
type Assignment = Job & {prompt:string; source:Base};
type Group = {id:string; started:string; head:string; workspace_id:string; jobs:Job[];
  integrated?:{id:string; name:string; digest:string; selected?:SelectedFile[]; check?:WinnerTest}};
type Plan = {expires:number; group:Group; assignments:Assignment[]};
type LocalDispatch = (method:string, data:Input) => Promise<unknown>;

function transferable(path:unknown): path is string {
  return typeof path==="string" && path.length<=512 && path===path.normalize("NFC") && path===path.trim() &&
    allowed(path) && fileType(path)?.binary===false && !/[\x00-\x1f\x7f]/.test(path);
}
async function gitState(workspaces:Workspaces, dir:string, workspace_id:string, verify:()=>string) {
  const board=await gitRequest({operation:"status",workspace_id},verify,workspaces,dir);
  if (!("head" in board) || !board.head || !oid.test(board.head))
    return refuse("跨主机分工需要已提交的 Git 项目。");
  return board;
}

async function baseline(root:string, verify:()=>void, head:string, path:string) {
  const host=client(root,verify);
  const listing=await host.git("ls-tree","-z",head,"--",path);
  if (!listing) return undefined;
  if (!/^100(?:644|755) blob [0-9a-f]{40,64}\t/.test(listing) || listing.slice(listing.indexOf("\t")+1)!==path+"\0")
    return refuse("仅支持常规、非链接文本文件。");
  const content=await host.git("cat-file","blob",head+":"+path);
  if (Buffer.byteLength(content)>cap) return refuse("基线文件超过 512 KiB，请单独使用 Git 审阅。");
  checkText(content);
  return {content,executable:listing.startsWith("100755 ")};
}

// Served only to an authenticated shell administrator. A session receipt, a
// registered task checkout, and an unmodified first-turn snapshot must agree.
export async function cooperationSource(body:Input, dir:string, workspaces:Workspaces, sessions:Sessions,
  authorize:(workspace:string)=>void, provider:(value:unknown)=>string, environments:Preparation[]=[]) {
  const workspace=identifier(body.workspace_id);
  const resolve=(key:string)=>{
    authorize(key);
    const root=workspaces.resolve(key);
    return () => {
      authorize(key);
      if (workspaces.resolve(key)!==root) return changed();
      return root;
    };
  };
  const source=resolve(workspace);
  if (body.operation==="base") {
    if (body.provider!==undefined) provider(body.provider);
    const {head,revision,entries,omitted}=await gitState(workspaces,dir,workspace,source);
    source();
    return {head,revision,dirty:!!(entries.length || omitted),environments};
  }
  if (body.operation!=="result") return invalid();
  const request=identifier(body.request_id);
  const name=String(body.branch);
  if (!branchName.test(name) || typeof body.head!=="string" || !oid.test(body.head))
    return invalid();
  const target=workspaces.branchTask(branchTaskKey(request,workspace,name,preparation(body.environment)));
  const receipt=sessions.receipt("",request);
  const id=receipt.session_id;
  if (!target || !receipt.accepted || !id || id!==body.id) return changed();
  const read=resolve(target.id);
  const root=read();
  const verify=()=>{
    source();
    const session=sessions.metadata(id);
    if (session.workspace_id!==target.id || session.status!=="idle" || session.revision!==body.revision ||
        session.queued || session.queue_paused) return changed();
    return read();
  };
  verify();
  await sessions.snapshots.drain(target.id);
  const output=sessions.completedFileState(id,target.id,Number(body.revision));
  const proof=await sessions.previewRewind(id,{revision:body.revision,to_sequence:0});
  if (!output || !proof.checkpoint_complete || proof.pending_recovery || proof.manual_edits.length)
    return refuse("快照不完整或存在外部编辑，无法自动收集。请在执行主机核对。");
  const state=await gitState(workspaces,dir,target.id,verify);
  const inventory=new Map(proof.file_diffs.map(file=>[file.path,file.current_sha256]));
  if (!state.linked_worktree || state.head!==body.head || state.branch!==name || state.omitted ||
      state.entries.length>limit || inventory.size!==state.entries.length)
    return refuse("工作树有遗漏、提交变化或超过 32 个文件，请使用 Git 单独核对。");
  let total=0;
  const files:Transfer[]=[];
  for (const entry of state.entries) {
    const path=entry.path;
    if (!transferable(path) || entry.conflict || !inventory.has(path)) return changed();
    const base=await baseline(root,verify,state.head,path);
    const file=fileAt(root,path);
    const current=existsSync(file) ? await readGrantedFile(root,file) : undefined;
    if (!current && base===undefined) return changed();
    const expected=Object.hasOwn(output,path) ? output[path]?.sha256 : null;
    if (expected!==inventory.get(path) || expected!==(current ? sha(current.content) : null)) return changed();
    // This transport carries text only. Never discard a second staged version,
    // convert a link to a regular file, or silently change executable bits.
    if (entry.staged && entry.unstaged) return refuse("同一文件有暂存和未暂存的修改，请先在执行主机核对。");
    if (current) {
      const executable=base?.executable ?? false;
      if (process.platform!=="win32" && Boolean(current.info.mode & 0o111n)!==executable)
        return refuse("包含可执行权限变化，请使用 Git 单独核对。");
      if (entry.staged) {
        const stage=await client(root,verify).git("ls-files","--stage","-z","--",path);
        if (!stage.startsWith(executable ? "100755 " : "100644 "))
          return refuse("暂存区文件类型或执行权限变化，请使用 Git 单独核对。");
      }
    }
    total+=current?.size || 0;
    if (total>cap) return refuse("每台主机的回传内容上限为 512 KiB。");
    files.push({path,base:base===undefined ? null : sha(base.content),content:current?.content ?? null});
  }
  if ((await gitState(workspaces,dir,target.id,verify)).revision!==state.revision) return changed();
  verify();
  return {id,head:state.head,branch:name,workspace_id:target.id,revision:body.revision,files};
}

function validateChanges(job:Job,data:Input,revision:number,workspace:string,head:string) {
  if (data.id!=="ade_"+digest(job.request_id) || data.branch!==job.branch || data.head!==head ||
      data.workspace_id!==workspace || data.revision!==revision || !Array.isArray(data.files) || data.files.length>limit)
    return changed();
  let total=0;
  const paths=new Set<string>();
  return data.files.map((raw:unknown):Transfer=>{
    const {path,base,content}=object(raw);
    if (!transferable(path) || paths.has(path.toLowerCase()) ||
        !(base===null || typeof base==="string" && hashPattern.test(base)) ||
        !(content===null || typeof content==="string") || (content===null && base===null)) return changed();
    if (typeof content==="string") {
      total+=Buffer.byteLength(content);
      if (total>cap) return changed();
      checkText(content);
    }
    paths.add(path.toLowerCase());
    return {path,base,content};
  });
}
const publicJob = ({host_id,workspace_id,branch,provider,model,node}:Job) =>
  ({host_id,workspace_id,branch,provider,...nodeInfo(node),...(model ? {model} : {})});
const overview = (group:Group) => ({id:group.id,started:group.started,head:group.head,
  workspace_id:group.workspace_id,jobs:group.jobs.map(publicJob),integrated:group.integrated &&
    {id:group.integrated.id,name:group.integrated.name,digest:group.integrated.digest}});

export class HostCooperation {
  private plans=new Map<string,Plan>();
  private busy=new Set<string>();
  private readonly queue=new GraphQueue();
  private stopped=false;
  constructor(private dir:string, private workspaces:Workspaces, private hosts:MultiHostRegistry) {}
  running() {return this.busy.size>0 || this.queue.active();}
  close() { this.stopped=true; this.plans.clear(); this.queue.close(); }
  private check(job?:Job) {
    if (this.stopped) refuse("本机正在关闭。");
    if (job && this.hosts.pairingIdentity(job.host_id)!==job.binding) refuse("主机配对已变化，请在原主机核对任务。",403);
  }
  private file(id:string) { return join(this.dir,"host-cooperation",identifier(id)+".json"); }
  private save(group:Group) {
    this.check();
    mkdirSync(join(this.dir,"host-cooperation"),{recursive:true,mode:0o700});
    const dst=this.file(group.id), tmp=dst+"."+randomUUID();
    writeFileSync(tmp, JSON.stringify(group),{flag:"wx",mode:0o600});
    renameSync(tmp,dst);
  }
  private load(id:string):Group {
    const group=JSON.parse(readFileSync(this.file(id),"utf8")) as Group;
    if (group.id!==id || !oid.test(group.head) || !uuid.test(group.workspace_id) ||
        !Array.isArray(group.jobs) || group.jobs.length<2 || group.jobs.length>MAX_NODES ||
        group.jobs.some(job=>!uuid.test(job.request_id) || !uuid.test(job.workspace_id) ||
          !isValidProvider(job.provider) || !branchName.test(job.branch))) return changed();
    validateRoutes(group.jobs);
    for (const job of group.jobs) if (job.node) {
      newNode(job.node,"");
      if (!hashPattern.test(job.node.prompt_hash) || !["waiting","blocked","sent","sending"].includes(job.node.state))
        return changed();
    }
    return group;
  }
  private async call(job:Job, method:string, body:Input, local:LocalDispatch) {
    this.check(job);
    const response = job.host_id==="local" ? await local(method,body) :
      await this.hosts.dispatchRemote(job.host_id,method,body);
    this.check(job);
    return object(response);
  }
  private async base(job:Job, local:LocalDispatch):Promise<Base> {
    const result=await this.call(job,"session.cooperation",{
      operation:"base",workspace_id:job.workspace_id,provider:job.provider,
    },local);
    const {head,revision,dirty}=result;
    if (typeof head!=="string" || !oid.test(head) || typeof revision!=="string" ||
        !hashPattern.test(revision) || typeof dirty!=="boolean") return changed();
    const environment=job.node?.environment;
    if (environment && (!Array.isArray(result.environments) || !result.environments.includes(environment)))
      return refuse("节点 "+job.node!.node_id+" 的执行主机未明确允许该环境操作。请检查本机确认能力或 --cooperation-env 授权。",403);
    return {head,revision,dirty};
  }
  private async plan(body:Input,local:LocalDispatch) {
    const goal=text(body.goal,3200);
    if (!Array.isArray(body.jobs) || body.jobs.length<2 || body.jobs.length>MAX_NODES) return invalid();
    const id=randomUUID(), suffix=id.replaceAll("-","").slice(0,12);
    const graph=body.jobs.some(j=>object(j).node_id!==undefined);
    const jobs:Job[]=[], prompts:string[]=[];
    for (const raw of body.jobs) {
      const row=object(raw);
      const host_id=text(row.host_id,64), workspace_id=identifier(row.workspace_id);
      if (!isValidProvider(row.provider) || (!graph && (row.needs!==undefined || row.environment!==undefined))) return invalid();
      const prompt=assignmentPrompt(goal,row.instruction);
      const model=modelSelection(row.model);
      jobs.push({host_id,workspace_id,request_id:randomUUID(),binding:this.hosts.pairingIdentity(host_id),
        ...(graph && {node:newNode(row,prompt)}),
        branch:"ade-team-"+suffix+"-"+(jobs.length+1),provider:row.provider,...(model?{model}:{})});
      prompts.push(prompt);
    }
    validateRoutes(jobs);
    const primary=jobs.find(job=>job.host_id==="local");
    if (!primary) return refuse("请选择本机的集成项目及至少一台配对主机。",400);
    const bases=await collect(jobs.map(job=>this.base(job,local)));
    if (bases.some(item=>item.head!==bases[0].head))
      return refuse("执行主机的 Git 提交不一致。请先在各自项目同步到相同提交。");
    const group={id,started:new Date().toISOString(),workspace_id:primary.workspace_id,head:bases[0].head,jobs};
    const assignments=jobs.map((job,i)=>({...job,source:bases[i],prompt:prompts[i]}));
    this.check();
    if (this.plans.size>=8) this.plans.delete(this.plans.keys().next().value!);
    this.plans.set(id,{expires:Date.now()+600000,group,assignments});
    return {...overview(group),jobs:assignments.map(job=>({...publicJob(job),dirty:job.source.dirty,prompt:job.prompt}))};
  }
  private async start(id:string,local:LocalDispatch) {
    if (existsSync(this.file(id))) return this.progress(this.load(id),local);
    const plan=this.plans.get(id);
    if (!plan || plan.expires<Date.now()) return refuse("分工预览已失效，请重新预览。");
    const {assignments,group}=plan;
    const bases=await collect(assignments.map(job=>this.base(job,local)));
    assignments.forEach((job,i)=>{
      this.check(job);
      if (bases[i].head!==group.head || bases[i].revision!==job.source.revision) changed();
    });
    // Durable assignment IDs precede any write. Reopening or refreshing this
    // group can only look up receipts, even if an entire response disappeared.
    group.started=new Date().toISOString();
    this.save(group);
    this.plans.delete(id);
    if (group.jobs[0].node) {
      this.queue.begin(id,new Map(assignments.map(item=>[item.node!.node_id,item.prompt])));
      return this.dispatchGraph(group,local);
    }
    const sent=await Promise.allSettled(assignments.map(job=>this.call(job,"session.create",{
      workspace_id:job.workspace_id,provider:job.provider,model:job.model,prompt:job.prompt,request_id:job.request_id,
      branch_task:{name:job.branch,confirmed:true,revision:job.source.revision},
    },local)));
    const result=await this.progress(group,local);
    result.jobs.forEach((job,i)=>{
      const response=sent[i];
      if (response.status==="rejected" && !job.session_id && response.reason instanceof AdeError)
        job.notice=response.reason.message.slice(0,240);
    });
    return result;
  }
  private async status(job:Job,local:LocalDispatch) {
    const receipt=await this.call(job,"session.receipt",{request_id:job.request_id},local);
    const id="ade_"+digest(job.request_id);
    if (receipt.accepted!==true || receipt.session_id!==id)
      return refuse(receipt.deleted ? "执行会话已删除。" : "未取得接单回执，请在执行主机核对。");
    const state=await this.call(job,"session.status",{id},local);
    const session=object(state.session);
    if (session.session_id!==id || session.provider!==job.provider || typeof session.status!=="string" ||
        typeof session.revision!=="number" || !Number.isSafeInteger(session.revision)) return changed();
    return {session_id:id,target:identifier(session.workspace_id),
      status:session.status==="idle" && state.snapshot_pending ? "capturing" : session.status,revision:session.revision,
      approval:Array.isArray(state.permissions) && state.permissions.length>0};
  }
  private async collectNode(group:Group,job:Job,local:LocalDispatch,known?:Awaited<ReturnType<HostCooperation["status"]>>) {
    const state=known || await this.status(job,local);
    if (state.status!=="idle" || state.approval)
      return refuse("执行节点 "+(job.node?.node_id || job.host_id)+" 未完成、待审批或已中断。");
    const data=await this.call(job,"session.cooperation",{
      operation:"result",id:state.session_id,request_id:job.request_id,workspace_id:job.workspace_id,
      branch:job.branch,head:group.head,revision:state.revision,environment:job.node?.environment,
    },local);
    const files=validateChanges(job,data,state.revision,state.target,group.head);
    return {host_id:job.host_id,...(job.node && {node_id:job.node.node_id}),state,files};
  }

  private async advance(group:Group,local:LocalDispatch) {
    const prompts=this.queue.get(group.id);
    if (!prompts) return false;
    const waiting=group.jobs.filter(j=>j.node?.state==="waiting");
    const byId=new Map(group.jobs.map(job=>[job.node!.node_id,job]));
    // A grandparent may have been edited after its direct child ran. Verify
    // every recorded prerequisite before starting a new dependent worker.
    const results=new Map<string,Promise<string|undefined>>();
    const proof=(id:string):Promise<string|undefined>=>{
      const task=results.get(id);
      if (task) return task;
      const job=byId.get(id)!;
      const next=(async()=>{
        for (const name of job.node!.needs) {
          const prior=await proof(name);
          if (!prior) return;
          if (job.node!.upstream?.[name]!==prior) return changed();
        }
        const state=await this.status(job,local);
        if (state.approval || ["running","reviewing","capturing"].includes(state.status)) return;
        return digest(await this.collectNode(group,job,local,state));
      })();
      results.set(id,next);
      return next;
    };

    // Start at most one checkout per host in this pass, since creation changes
    // the repository revision. A waiting dependency cannot monopolize its host.
    const candidates=new Map<string,Job[]>();
    for (const job of waiting) {
      if (job.node!.needs.some(id=>byId.get(id)?.node?.state!=="sent")) continue;
      const list=candidates.get(job.host_id) || [];
      list.push(job);
      candidates.set(job.host_id,list);
    }
    await collect([...candidates.values()].map(async rows=>{
      for (const job of rows) {
        const node=job.node!;
        let reason:Node["blocked"]="dependency";
        try {
          const prompt=prompts.get(node.node_id);
          if (!prompt || promptHash(prompt)!==node.prompt_hash) return changed();
          const upstream:Record<string,string>=Object.create(null);
          for (const name of node.needs) {
            const signature=await proof(name);
            if (!signature) break;
            upstream[name]=signature;
          }
          if (Object.keys(upstream).length!==node.needs.length) continue;
          reason="checkout";
          const base=await this.base(job,local);
          if (base.head!==group.head) return changed();
          this.check(job);
          for (const name of node.needs) this.check(byId.get(name));
          if (this.queue.get(group.id)!==prompts) return;
          // Persist a stable id and the exact upstream receipts BEFORE transport.
          node.state="sending";
          node.upstream=upstream;
          delete node.blocked;
          this.save(group);
          reason=node.environment ? "environment" : "receipt";
          try {
            await this.call(job,"session.create",{
              workspace_id:job.workspace_id,provider:job.provider,model:job.model,prompt,request_id:job.request_id,
              branch_task:{name:job.branch,confirmed:true,revision:base.revision,environment:node.environment},
            },local);
          } catch {
            // Resolve a lost response through the receipt, never by replaying.
          }
          await this.status(job,local);
          node.state="sent";
          prompts.delete(node.node_id);
        } catch {
          node.state="blocked";
          node.blocked=reason;
        }
        this.save(group);
        break;
      }
    }));
    const remaining=group.jobs.filter(j=>j.node?.state==="waiting");
    // If a prerequisite failed, stop the dependent path, not unrelated roots.
    for (let i=0;i<group.jobs.length;i++) {
      for (const job of remaining) if (job.node!.needs.some(name=>byId.get(name)?.node?.state==="blocked")) {
        job.node!.state="blocked";
        job.node!.blocked="dependency";
      }
    }
    this.save(group);
    return remaining.some(j=>j.node!.state==="waiting");
  }

  private async dispatchGraph(group:Group,local:LocalDispatch) {
    const id=group.id;
    if (await this.advance(group,local)) {
      this.queue.schedule(id,async()=>{
        if (this.busy.has(id)) return true;
        this.busy.add(id);
        try {return await this.advance(this.load(id),local);}
        finally {this.busy.delete(id);}
      });
    } else this.queue.pause(id);
    return this.progress(group,local);
  }
  private async resume(group:Group,body:Input,local:LocalDispatch) {
    if (group.integrated || this.queue.get(group.id) || !group.jobs.every(j=>!!j.node) || !Array.isArray(body.jobs))
      return invalid();
    const prompts=new Map<string,string>();
    const fields=body.jobs.map(object);
    if (new Set(fields.map(item=>item.node_id)).size!==fields.length) return invalid();
    for (const job of group.jobs) {
      this.check(job);
      const node=job.node!;
      if (node.state==="sent") continue;
      const receipt=await this.call(job,"session.receipt",{request_id:job.request_id},local);
      if (receipt.accepted===true) {
        await this.status(job,local);
        node.state="sent";
        continue;
      }
      if (receipt.deleted || receipt.accepted!==false) return changed();
      const row=fields.find(r=>r.node_id===node.node_id);
      if (!row) return refuse("请补入待启动节点的原始分工。",400);
      const prompt=assignmentPrompt(body.goal,row.instruction);
      if (promptHash(prompt)!==node.prompt_hash) return refuse("共同目标或节点 "+node.node_id+" 的分工与原计划不一致。",409);
      prompts.set(node.node_id,prompt);
      node.state="waiting";
      delete node.blocked;
    }
    this.save(group);
    this.queue.begin(group.id,prompts);
    return this.dispatchGraph(group,local);
  }

  private async progress(group:Group,local:LocalDispatch) {
    const jobs=await Promise.all(group.jobs.map(async job=>{
      const pending={...publicJob(job),session_id:"",approval:false,target:""};
      if (job.node?.state==="waiting") return {...pending,status:"waiting",
        notice:this.queue.get(group.id) ? "等待前置节点或工作树。" : "调度已暂停，请核对后恢复。"};
      try {
        return {...publicJob(job),...await this.status(job,local),notice:""};
      } catch (error) {
        const notice=error instanceof AdeError ? error.message.slice(0,240) : "执行状态待确认。";
        if (job.node?.state!=="blocked") return {...pending,status:"unknown",notice};
        const reason={
          dependency:"前置结果或依赖链已变化，请先核对 "+job.node.needs.join("、")+"。",
          checkout:"请核对执行主机、项目授权和 Git 提交。",
          environment:"请核对工作树环境授权、服务启动和接单回执。",
          receipt:"请核对执行主机和接单回执。",
        }[job.node.blocked || "receipt"];
        return {...pending,status:"blocked",notice:reason+notice};
      }
    }));
    const integrated=group.integrated;
    let check:WinnerTest|undefined;
    if (integrated?.check) {
      let root:string|undefined;
      try {
        root=this.workspaces.resolve(integrated.id);
        const state=await gitState(this.workspaces,this.dir,integrated.id,()=>this.workspaces.resolve(integrated.id));
        if (state.head!==group.head || state.branch!==this.integrationBranch(group) || !state.linked_worktree) root=undefined;
      } catch {root=undefined;}
      check=await refreshWinner(integrated.check,root,true);
    }
    return {...overview(group),jobs,scheduling:!!this.queue.get(group.id),check,
      failures:check ? failureLocations(check,integrated?.selected || []) : [],
      pending:group.jobs.flatMap(job=>job.node && job.node.state!=="sent"?[job.node.node_id]:[])};
  }

  private integrationBranch(group:Group) {return "ade-merge-"+group.id.replaceAll("-","").slice(0,12);}
  private async verifyIntegrated(group:Group,local:LocalDispatch,check?:IntegrationCheck) {
    const target=group.integrated;
    if (!target || !check) return refuse("请先集成，并在桌面端确认项目测试。",403);
    const root=this.workspaces.resolve(target.id);
    const resolve=()=>{
      this.check();
      if (this.workspaces.resolve(target.id)!==root) return changed();
      return root;
    };
    const guard=async()=>{
      const state=await gitState(this.workspaces,this.dir,target.id,resolve);
      if (!state.linked_worktree || state.head!==group.head || state.branch!==this.integrationBranch(group)) return changed();
      resolve();
    };
    await guard();
    const suite=await committedSuite(root,group.head,resolve);
    const receipt=await check(target.id,suite,guard);
    await guard();
    target.check=receipt;
    this.save(group);
    return this.progress(group,local);
  }

  private async review(group:Group,local:LocalDispatch) {
    if (group.integrated) return refuse("已生成集成工作树，请在对应项目继续验收。");
    const root=this.workspaces.resolve(group.workspace_id);
    const verify=()=>{
      for (const job of group.jobs) this.check(job);
      if (this.workspaces.resolve(group.workspace_id)!==root) return changed();
      return root;
    };
    const board = await gitState(this.workspaces,this.dir,group.workspace_id,verify);
    if (board.head!==group.head) return changed();
    const results=await collect(group.jobs.map(job=>this.collectNode(group,job,local)));
    for (const job of group.jobs) if (job.node) {
      for (const need of job.node.needs) {
        const proof=results.find(r=>r.node_id===need);
        if (!proof || digest(proof)!==job.node.upstream?.[need])
          return refuse("节点 "+job.node.node_id+" 依赖的 "+need+" 结果已变化，无法按旧结果集成。请重新分工。");
      }
    }
    const collected=new Map<string,{path:string; before:string|null; choices:{host_id:string; node_id?:string; content:string|null}[]}>();
    for (const {host_id,node_id,files} of results) {
      for (const file of files) {
        const key=file.path.toLowerCase();
        if (!collected.has(key)) {
          const before=await baseline(root,verify,group.head,file.path);
          collected.set(key,{path:file.path,before:before?.content??null,choices:[]});
        }
        const entry=collected.get(key)!;
        if (file.path!==entry.path || file.base!==(entry.before===null ? null : sha(entry.before))) return changed();
        entry.choices.push({host_id,...(node_id && {node_id}),content:file.content});
      }
    }
    verify();
    const changes=[...collected.values()].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0)
      .map(item=>({...item,conflict:item.choices.some(c=>c.content!==item.choices[0].content)}));
    if (changes.reduce((n,c)=>n+Buffer.byteLength(c.before||""),0)>3*cap)
      return refuse("基线内容超过 1.5 MiB，请在各工作树单独审阅。");
    return {id:group.id,branch:this.integrationBranch(group),
      changes,source_revision:board.revision,digest:digest([group.id,board.revision,results.map(r=>r.state),changes])};
  }
  private async integrate(group:Group,body:Input,local:LocalDispatch) {
    if (!Array.isArray(body.selection) || !body.selection.length || body.selection.length>limit*MAX_NODES) return invalid();
    const selection=body.selection.map(value=>{
      const {path,host_id,node_id}=object(value);
      if (!transferable(path) || typeof host_id!=="string") return invalid();
      if (node_id!==undefined && typeof node_id!=="string") return invalid();
      return {path,host_id,...(typeof node_id==="string" && {node_id})};
    });
    const acceptance=digest([body.digest,selection]);
    if (group.integrated) {
      if (group.integrated.digest!==acceptance) return changed();
      this.workspaces.resolve(group.integrated.id);
      return overview(group);
    }
    const review=await this.review(group,local);
    if (body.digest!==review.digest) return changed();
    const selected=new Map<string,{before:string|null;content:string|null}>();
    for (const {path,host_id,node_id} of selection) {
      const row=review.changes.find(item=>item.path===path);
      const chosen=row?.choices.find(c=>c.host_id===host_id && c.node_id===node_id);
      if (!chosen || !row || selected.has(path)) return invalid();
      selected.set(path,{before:row.before,content:chosen.content});
    }
    const source=this.workspaces.resolve(group.workspace_id);
    const verify=()=>{
      group.jobs.forEach(job=>this.check(job));
      if (this.workspaces.resolve(group.workspace_id)!==source) return changed();
      return source;
    };
    verify();
    const marker=sha("integration/"+group.id)+"."+acceptance;
    if (this.workspaces.branchTask(marker)) return refuse("此集成工作树已存在，请在本机核对，未重复写入。");
    const created=await gitRequest({operation:"worktree",workspace_id:group.workspace_id,branch:review.branch,
      revision:review.source_revision,confirmed:true},verify,this.workspaces,this.dir,marker);
    if (!("workspace" in created) || !created.workspace) return changed();
    const target=created.workspace, root=this.workspaces.resolve(target.id);
    const check=()=>{
      verify();
      if (this.workspaces.resolve(target.id)!==root || root===source) return changed();
      return root;
    };
    try {
      const board=await gitState(this.workspaces,this.dir,target.id,check);
      if (board.head!==group.head || board.branch!==review.branch || !board.linked_worktree ||
          board.entries.length || board.omitted) return changed();
      const patch=new Map<string,{before?:Buffer;after?:Buffer}>();
      for (const [path,{before,content}] of selected) {
        const file=fileAt(check(),path);
        const original=existsSync(file) ? (await readGrantedFile(root,file)).content : null;
        if ((original===null)!==(before===null) ||
            original?.replaceAll("\r\n","\n")!==before?.replaceAll("\r\n","\n")) return changed();
        patch.set(path,{...(original!==null?{before:Buffer.from(original)}:{}),
          ...(content!==null?{after:Buffer.from(content)}:{})});
      }
      if ((await gitState(this.workspaces,this.dir,target.id,check)).revision!==board.revision) return changed();
      check();
      publishSelection(root,patch,()=>{
        check();
        group.integrated={id:target.id,name:target.name,digest:acceptance,selected:selection};
        this.save(group);
      });
      return overview(group);
    } catch {
      throw new AdeError(409,"集成未确认完成，已保留工作树「"+target.name+"」。请在本机核对，未修改原项目。");
    }
  }
  async request(body:Input,local:LocalDispatch,check?:IntegrationCheck) {
    this.check();
    for (const [key,plan] of this.plans) if (plan.expires<Date.now()) this.plans.delete(key);
    const op=body.operation;
    if (op==="list") {
      const folder=join(this.dir,"host-cooperation");
      const rows=existsSync(folder) ? readdirSync(folder).filter(name=>name.endsWith(".json") && uuid.test(name.slice(0,-5))) : [];
      return {items:rows.map(name=>overview(this.load(name.slice(0,-5)))).sort((a,b)=>b.started.localeCompare(a.started))};
    }
    if (op==="plan") return this.plan(body,local);
    const id=identifier(body.id);
    if (op==="pause" && body.confirmed===true && this.queue.get(id) && existsSync(this.file(id))) {
      // A slow environment start must not make the remaining assignments
      // impossible to pause. Already submitted requests keep their receipt.
      this.queue.pause(id);
      return this.progress(this.load(id),local);
    }
    if (this.busy.has(id) && op==="status" && existsSync(this.file(id))) return this.progress(this.load(id),local);
    if (this.busy.has(id)) return refuse("正在处理该组分工，请稍后刷新。");
    if (["start","integrate","resume","verify","pause"].includes(String(op)) && body.confirmed!==true) return refuse("请先核对并明确确认。",400);
    this.busy.add(id);
    try {
      if (op==="start") return await this.start(id,local);
      if (!existsSync(this.file(id))) return refuse("找不到该组分工记录。",404);
      const group=this.load(id);
      if (op==="status") return await this.progress(group,local);
      if (op==="resume") return await this.resume(group,body,local);
      if (op==="pause") {
        this.queue.pause(id);
        return await this.progress(group,local);
      }
      if (op==="verify") return await this.verifyIntegrated(group,local,check);
      if (op==="review") return await this.review(group,local);
      if (op==="integrate") return await this.integrate(group,body,local);
      return invalid();
    } finally { this.busy.delete(id); }
  }
}
