// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { taskClient, taskOrigin } from "./task-client.js";

/** Node.js SDK for a paired local or HTTPS ADE host. All writes are explicit. */
export type ClientOptions = { origin: string; store?: string; timeoutMs?: number };
export type SessionSummary = {
  session_id:string; revision:number; provider:string; model?:string; title:string; observation:string;
  status:"idle"|"running"|"reviewing"|"interrupted"|"failed"; team_phase?:string;
  archived:boolean; workspace_id?:string; mode:string; updated_at:string;
  queued?:number; queue_paused?:boolean;
};
export type Session = SessionSummary & {
  events:Array<{sequence:number; kind:string; text:string; incomplete?:boolean}>;
  stream_cursor?:string; pending_permissions?:number;
  team?:{round:number;phase:string;reviewId?:string;steps:Array<{
    id:string;round:number;title:string;status:string;summary:string;preview?:string;
  }>};
  actions:string[];
};
export type Overview = {
  version:string; agents:Array<{id:string;available:boolean;status?:string}>;
  workspaces:Array<{id:string;name:string}>; sessions:SessionSummary[]; task_limit:number;
};
export type Operation = { requestId?:string; signal?:AbortSignal };
export type WatchOptions = { signal?:AbortSignal; intervalMs?:number; timeoutMs?:number; tailTurns?:number };
export type Response = { requestId:string; session:Session };
export type Receipt = {accepted:boolean;session_id?:string;deleted?:boolean};
export type Message = { prompt:string; model?:string; mode?:"default"|"manual"|"plan"|"read-only" };
export type NewTask = Message & {provider:string; workspaceId?:string};
export type Publication = {version:string;author:string;tags:string[]};
export type Template = {
  id:string; name:string; description:string; source:string; publication?:Publication;
  schema_version?:1; default_mode?:"strict"|"replan";
  reviewPolicy?:"auto"|"key"|"all"; parallelWrites?:boolean;
  nodes:Array<{id:string;name:string;instruction:string;kind:"write"|"inspect";depends_on:string[];agent?:string;
    model?:string;effort?:string;join_policy?:"all"|"any"|"quorum";join_quorum?:number;
    when?:{node_id:string;outcome:"completed"|"failed"};
    review_after?:boolean;write_scope?:string[];skills?:string[];mcp_servers?:string[]}>;
  acceptance_criteria?:Array<{id?:string;node_id?:string;title:string}>;
};
export type Bundle = {format:"ade.playbook/v1";publication:Publication;playbook:Omit<Template,"source"|"publication">;sha256:string};
export type Preview = {bundle:Bundle;packaged:boolean;previous_version?:string; action:"add"|"replace"|"unchanged"|"downgrade"; previous?:string;
  writes:Array<{node:string;paths:string[]}>;skills:string[];mcp_servers:string[];review_steps:string[]};

/** The host might have persisted a write. Reconcile using receipt() before retrying. */
export class UncertainDeliveryError extends Error {
  constructor(readonly requestId:string, readonly sessionId:string, cause:unknown) {
    super("Delivery is unconfirmed. Check the receipt before retrying.", {cause});
    this.name="UncertainDeliveryError";
  }
}

function integer(value:number, min:number, max:number, name:string) {
  if (!Number.isSafeInteger(value) || value<min || value>max) throw RangeError("Invalid "+name);
  return value;
}
function text(value:string, name:string) {
  if (typeof value!=="string" || !value.trim()) throw TypeError("Missing "+name);
  return value;
}
function prompt(message:Message) {
  const value=text(message.prompt,"prompt");
  if(value.length>24000) throw RangeError("Task exceeds 24,000 UTF-16 units");
  if (message.mode !== undefined && !["default","manual","plan","read-only"].includes(message.mode))
    throw TypeError("Unsupported task mode");
  return {prompt:value, ...(value.length>8000 && {prompt_sha256:createHash("sha256").update(value).digest("hex")}),
    ...(message.mode && {mode:message.mode}), ...(message.model && {model:message.model})};
}
function current(session:Pick<SessionSummary,"session_id"|"revision">) {
  return {id:text(session.session_id,"session_id"),revision:integer(session.revision,0,Number.MAX_SAFE_INTEGER,"revision")};
}

export class ADEClient {
  readonly origin:string;
  readonly #timeout:number;
  readonly #host:ReturnType<typeof taskClient>;
  constructor({origin,store,timeoutMs=30000}:ClientOptions) {
    this.origin=taskOrigin(origin);
    this.#timeout=integer(timeoutMs,1,600000,"timeoutMs");
    this.#host=taskClient(store === undefined ? undefined : text(store,"store"),this.origin,"ADE SDK");
  }
  /** Credentials are kept in memory unless a private store directory is provided. */
  async pair(code:string):Promise<{paired:boolean;origin:string;device_id?:string}> {
    return this.#host.pair(code);
  }
  async connect():Promise<void> { await this.#host.connect(); }
  async unpair():Promise<void> { await this.#host.unpair(); }
  async overview(signal?:AbortSignal):Promise<Overview> {
    return await this.#host.rpc("overview",{},this.#timeout,signal) as Overview;
  }
  async get(id:string, options:Pick<WatchOptions,"tailTurns"|"signal">={}):Promise<Session> {
    const body={id:text(id,"id"),...(options.tailTurns!=null && {tail_turns:integer(options.tailTurns,1,50,"tailTurns")})};
    return (await this.#host.rpc("session.get",body,this.#timeout,options.signal)).session;
  }
  async receipt(requestId:string, sessionId="", signal?:AbortSignal):Promise<Receipt> {
    return await this.#host.rpc("session.receipt",{id:sessionId,request_id:text(requestId,"requestId")},this.#timeout,signal) as Receipt;
  }

  async #write(method:string, body:Record<string,unknown>, options:Operation):Promise<Response> {
    const requestId=options.requestId ?? randomUUID();
    if (!/^[\w-]{1,128}$/.test(requestId)) throw TypeError("Invalid requestId");
    options.signal?.throwIfAborted();
    try {
      const {session}=await this.#host.rpc(method,{...body,request_id:requestId},this.#timeout,options.signal);
      if (!session?.session_id) throw Error("Missing host receipt");
      return {requestId,session};
    } catch(error) {
      const status=(error as {status?:number})?.status;
      if (status && status>=400 && status<500 && status!==408) throw error;
      throw new UncertainDeliveryError(requestId,String(body.id || ""),error);
    }
  }
  create(task:NewTask, options:Operation={}):Promise<Response> {
    return this.#write("session.create",{...prompt(task),provider:text(task.provider,"provider"),
      ...(task.workspaceId && {workspace_id:task.workspaceId})},options);
  }
  send(session:SessionSummary, message:Message, options:Operation={}):Promise<Response> {
    return this.#write("session.command",{...current(session),action:"send",...prompt(message)},options);
  }
  interrupt(session:SessionSummary, options:Operation={}):Promise<Response> {
    return this.#write("session.command",{...current(session),action:"interrupt"},options);
  }
  review(session:Session, stepId:string, decision:{approve:true}|{changes:string}, options:Operation={}):Promise<Response> {
    if (session.team?.phase!=="awaiting_review" || !stepId || stepId!==session.team.reviewId)
      throw Error("The session is not awaiting review of this step");
    const approve=Object.hasOwn(decision,"approve") && "approve" in decision && decision.approve===true;
    if (approve === Object.hasOwn(decision,"changes") || (!approve && "approve" in decision))
      throw TypeError("Choose exactly one review decision");
    return this.#write("session.command",{...current(session),action:"team",node_id:stepId,
      operation:approve ? "approve_step" : "return_step",
      ...(!approve && "changes" in decision && {prompt:text(decision.changes,"changes")})},options);
  }
  async templates(workspaceId?:string):Promise<Template[]> {
    return (await this.#host.rpc("playbook.list",{workspace_id:workspaceId},this.#timeout)).items;
  }
  async bundle(id:string,workspaceId?:string,publication?:Publication):Promise<Bundle> {
    return (await this.#host.rpc("playbook.bundle",{id:text(id,"template id"),workspace_id:workspaceId,publication},this.#timeout)).bundle;
  }
  async preview(file:unknown):Promise<Preview> {
    return await this.#host.rpc("playbook.preview",{file},this.#timeout) as Preview;
  }
  async install(file:unknown, approval:Pick<Preview,"previous"> & {sha256:string}):Promise<{installed:boolean;id:string;sha256:string}> {
    return await this.#host.rpc("playbook.install",{file,sha256:text(approval.sha256,"sha256"),previous:approval.previous},this.#timeout) as {installed:boolean;id:string;sha256:string};
  }
  /** Create a strict plan from a previously inspected template, without dispatching it. */
  async plan(task:NewTask & {workspaceId:string;templateId:string;sha256:string}, options:Operation={}):Promise<Response> {
    const project=text(task.workspaceId,"workspaceId");
    const bundle=await this.bundle(task.templateId,project);
    if (!task.sha256 || bundle.sha256!==task.sha256) throw Error("Template changed. Inspect the new bundle first.");
    const pb=bundle.playbook;
    const blueprint={id:pb.id,name:pb.name,criteria:pb.acceptance_criteria,
      nodes:pb.nodes.map(({name,agent,...fields})=>({...fields,title:name,provider:agent || task.provider}))};
    return this.#write("session.create",{...prompt(task),workspace_id:project,provider:text(task.provider,"provider"),
      team:{orchestration:"dag",routing:"auto",blueprintMode:"strict",blueprint,auto:false,confirmPlan:true,isolate:true,
        independentReview:!!pb.acceptance_criteria?.length,
        reviewPolicy:pb.reviewPolicy || "key",parallelWrites:pb.parallelWrites!==false}},options);
  }
  dispatch(session:Session,options:Operation={}):Promise<Response> {
    if (session.team?.phase!=="planned") throw Error("Expected a reviewed plan awaiting dispatch");
    return this.#write("session.command",{...current(session),action:"team",operation:"dispatch"},options);
  }

  /** Poll with the host stream cursor; close the iterator or abort the signal to stop observing. */
  async *watch(id:string,{intervalMs=750,timeoutMs=300000,tailTurns=10,signal}:WatchOptions={}):AsyncGenerator<Session> {
    text(id,"id");
    const interval=integer(intervalMs,250,60000,"intervalMs");
    const turns=integer(tailTurns,1,50,"tailTurns");
    const deadline=AbortSignal.timeout(integer(timeoutMs,1,86400000,"timeoutMs"));
    const cancel=signal ? AbortSignal.any([signal,deadline]) : deadline;
    let cursor="", revision:number|undefined, previous:Session|undefined;
    for (;;) {
      cancel.throwIfAborted();
      const result=await this.#host.rpc("session.get",{id,tail_turns:turns,if_stream:cursor,if_revision:revision,include_pending_permissions:true},
        this.#timeout,cancel);
      if (!result.unchanged || result.pending_permissions) {
        const details:Session|undefined=result.unchanged ? previous : result.session;
        if (!details?.session_id) throw Error("The host did not return a task");
        const session:Session={...details,pending_permissions:result.pending_permissions || 0};
        previous=session;
        cursor=session.stream_cursor || "";
        revision=session.revision;
        const running=!session.pending_permissions && (session.status==="running" || session.status==="reviewing" ||
          (!!session.queued && !session.queue_paused));
        yield session;
        if (!running) return;
      }
      await delay(interval,undefined,{signal:cancel});
    }
  }
  /** Returns at the next stop, including failure, interruption or a human gate. Inspect status and team.phase. */
  async wait(id:string,options:WatchOptions={}):Promise<Session> {
    let result:Session|undefined;
    for await(const row of this.watch(id,options)) result=row;
    if (!result) throw Error("The host did not return a task");
    return result;
  }
}
