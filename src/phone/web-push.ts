// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";
import { AdeError } from "../agents/index.js";
import type { SessionUpdate } from "../agents/index.js";
import type { Codec } from "./devices.js";

type Subscription = { device:string; endpoint:string; last?:string; delivered?:number };
type Store = {version:1; key:string; subscriptions:Subscription[]};
type Pending = {token:string; digest:string; attempt:number; until:number; controller:AbortController; timer?:NodeJS.Timeout};
type Delivery = (url:URL, headers:Record<string,string>, signal:AbortSignal)=>Promise<{status:number;retry?:number}>;
export type TaskStatus = {archived?:boolean;status:string;phase?:string;approval:boolean;queued:boolean;queuePaused:boolean};
const hash=(value:string)=>createHash("sha256").update(value).digest("hex");
const opaque=()=>randomBytes(18).toString("base64url");

// A paired client cannot turn the host into an arbitrary HTTP client.
// Only exact, TLS-protected browser push service endpoints are accepted.
export function subscriptionEndpoint(value:unknown):URL | undefined {
  if (typeof value!=="string" || value.length>3072 || !/^https:\/\/[a-z0-9.-]+\/[!-~]+$/i.test(value) ||
      /[#\\]/.test(value)) return;
  try {
    const u=new URL(value);
    if (u.href!==value || u.username || u.password || u.port || u.protocol!=="https:") return;
    if (u.hostname==="web.push.apple.com" && /^\/[A-Za-z0-9_=-]{12,}$/.test(u.pathname) && !u.search) return u;
    if (u.hostname==="fcm.googleapis.com" && /^\/(fcm\/send|wp)\/[a-zA-Z0-9:_=-]{12,}$/.test(u.pathname) && !u.search) return u;
    if (u.hostname==="updates.push.services.mozilla.com" && /^\/wpush\/v[12]\/[a-zA-Z0-9_=-]{12,}$/.test(u.pathname) && !u.search) return u;
    if (/^[a-z0-9-]+\.notify\.windows\.com$/.test(u.hostname) && u.pathname==="/w/" && /^\?token=[^&]{12,}$/.test(u.search)) return u;
  } catch { /* invalid URL */ }
}

function validContact(value:string) {
  if (value.length>254 || /[\s?#]/.test(value)) return false;
  if (/^mailto:[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}$/i.test(value)) return true;
  try { const url=new URL(value);return url.protocol==="https:" && !url.username && !url.password && url.hostname.includes("."); }
  catch { return false; }
}
function publicPart(key:string) {
  const {x,y,crv}=createPublicKey(key).export({format:"jwk"});
  if (!x || !y || crv!=="P-256") throw Error();
  return Buffer.concat([Buffer.from([4]),Buffer.from(x,"base64url"),Buffer.from(y,"base64url")]).toString("base64url");
}
const encode=(value:unknown)=>Buffer.from(JSON.stringify(value)).toString("base64url");

// RFC 8030 payload-free Web Push. The only variable application header is
// an opaque random Topic shared by retries. VAPID authenticates the sender.
function headers(endpoint:URL,key:string,contact:string,topic:string) {
  const body=encode({typ:"JWT",alg:"ES256"})+"."+encode({
    aud:endpoint.origin, sub:contact, exp:Math.floor(Date.now()/1000)+12*3600,
  });
  const signature=sign("sha256",Buffer.from(body),{key:createPrivateKey(key),dsaEncoding:"ieee-p1363"});
  return {Authorization:"vapid t="+body+"."+signature.toString("base64url")+", k="+publicPart(key),
    "Content-Length":"0",TTL:"300",Urgency:"normal",Topic:topic};
}
const deliver:Delivery=(url,headers,signal)=>new Promise((resolve,reject)=>{
  const req=request(url,{method:"POST",headers,agent:false,rejectUnauthorized:true,signal,timeout:8000},response=>{
    const delay=Number(response.headers["retry-after"]);
    resolve({status:response.statusCode || 0,...(Number.isFinite(delay) && delay>0 && {retry:delay*1000})});
    response.destroy();
  });
  req.on("error",reject).on("timeout",()=>req.destroy(new Error("timeout"))).end();
});

export class WebPush {
  private readonly file:string;
  private data?:Store;
  private readonly pending=new Map<string,Pending>();
  private readonly lastEvent=new Map<string,string>();
  private readonly problems=new Map<string,string>();
  private readonly contact:string;
  constructor(store:string, private readonly codec:Codec,
      contact=process.env.MY_MATE_WEB_PUSH_CONTACT || "",private readonly send:Delivery=deliver) {
    this.file=join(store,"web-push.bin");
    this.contact=validContact(contact)?contact:"";
  }
  private read() {
    if (this.data) return this.data;
    try {
      const file=lstatSync(this.file,{throwIfNoEntry:false});
      if (!file) return;
      if (!file.isFile() || file.size>512*1024) throw Error();
      const data=JSON.parse(this.codec.decryptString(readFileSync(this.file))) as Store;
      if (data.version!==1 || !Array.isArray(data.subscriptions) || data.subscriptions.length>24 ||
          !data.subscriptions.every(s=>typeof s?.device==="string" && subscriptionEndpoint(s.endpoint))) throw Error();
      publicPart(data.key);
      return this.data=data;
    } catch { throw new AdeError(409,"无法读取当前主机的加密通知设置。"); }
  }
  private save(data:Store) {
    const tmp=this.file+"."+randomUUID()+".tmp";
    try {
      if (!this.codec.isEncryptionAvailable()) throw Error();
      writeFileSync(tmp,this.codec.encryptString(JSON.stringify(data)),{flag:"wx",mode:0o600,flush:true});
      renameSync(tmp,this.file);
      this.data=data;
    } catch {
      try {rmSync(tmp,{force:true});} catch { /* only this generated file */ }
      throw new AdeError(409,"加密通知设置未能保存。");
    }
  }
  private cancel(device:string) {
    const job=this.pending.get(device);
    if (job) {clearTimeout(job.timer);job.controller.abort();this.pending.delete(device);}
  }
  close() {
    for (const device of this.pending.keys()) this.cancel(device);
    this.lastEvent.clear();
  }
  revoke(device:string) {
    this.cancel(device);
    this.problems.delete(device);
    const data=this.read();
    if (!data?.subscriptions.some(row=>row.device===device)) return;
    this.save({...data,subscriptions:data.subscriptions.filter(row=>row.device!==device)});
  }

  rpc(method:string,body:Record<string,unknown>,device:string) {
    if (method==="push.disable") {
      this.revoke(device);
      return {enabled:false};
    }
    if (!this.contact || !this.codec.isEncryptionAvailable()) {
      if (method==="push.status") return {supported:false,enabled:false,
        reason:!this.contact?"主机尚未配置 MY_MATE_WEB_PUSH_CONTACT。":"主机缺少加密凭据存储。"};
      throw new AdeError(409,"主机未启用网页推送。");
    }
    let data=this.read();
    const current=data?.subscriptions.find(row=>row.device===device);
    if (method==="push.status") return {supported:true,enabled:!!current,
      matched:!!current && body.endpoint===current.endpoint,problem:this.problems.get(device),
      ...(current?.delivered && {last_accepted_at:new Date(current.delivered).toISOString()})};
    if (method==="push.key") {
      if (!data) {
        const pair=generateKeyPairSync("ec",{namedCurve:"prime256v1"});
        data={version:1,key:pair.privateKey.export({format:"pem",type:"pkcs8"}).toString(),subscriptions:[]};
        this.save(data);
      }
      return {key:publicPart(data.key)};
    }
    const endpoint=subscriptionEndpoint(body.endpoint);
    if (method!=="push.enable" || !data || body.key!==publicPart(data.key) || !endpoint || body.confirmed!==true)
      throw new AdeError(400,"请授权浏览器通知并使用受支持的系统推送服务。");
    if (current?.endpoint===endpoint.href) return {enabled:true};
    const rest=data.subscriptions.filter(row=>row.device!==device);
    if (rest.length>=24 || rest.some(row=>row.endpoint===endpoint.href))
      throw new AdeError(409,"请先在已配对的原设备取消订阅。");
    this.save({...data,subscriptions:[...rest,{device,endpoint:endpoint.href}]});
    this.cancel(device);
    this.problems.delete(device);
    return {enabled:true};
  }

  publish(event:SessionUpdate,devices:readonly {id:string}[],lookup:(id:string)=>TaskStatus) {
    if (!this.contact || !("done" in event || "permissionsChanged" in event) || ("deleted" in event && event.deleted)) return;
    try {
      const rows=this.read()?.subscriptions.filter(row=>devices.some(device=>device.id===row.device));
      if (!rows?.length) return;
      const state=lookup(event.id);
      if (state.archived) return;
      const kind=state.approval?"approval":state.phase==="awaiting_review" || state.phase==="ready" ||
        state.phase==="planned" || state.status==="review_ready" ? "review" :
        state.phase==="blocked" || state.phase==="needs_fix" || state.queuePaused ||
        ["failed","interrupted","paused"].includes(state.status) ? "failed" :
        !state.queued && (state.status==="completed" || state.phase==="accepted" ||
          ("replyCompleted" in event && event.replyCompleted && state.status==="idle")) ? "complete" : "";
      const revision="revision" in event?event.revision:0;
      const digest=hash(JSON.stringify([event.id,revision,kind]));
      if (!kind) {this.lastEvent.delete(event.id);return;}
      if (this.lastEvent.get(event.id)===digest) return;
      this.lastEvent.set(event.id,digest);
      if (this.lastEvent.size>512) this.lastEvent.delete(this.lastEvent.keys().next().value!);
      for (const row of rows) if (row.last!==digest) this.enqueue(row,digest);
    } catch { /* notifications must never interrupt a paired device's live update */ }
  }

  private enqueue(row:Subscription,digest:string) {
    const previous=this.pending.get(row.device);
    if (previous && previous.until>Date.now()) { previous.digest=digest;return; }
    this.cancel(row.device);
    const job:Pending={token:opaque(),digest,until:Date.now()+300_000,attempt:0,controller:new AbortController()};
    this.pending.set(row.device,job);
    const schedule=(ms:number)=>{
      job.timer=setTimeout(()=>{void attempt().catch(()=>this.cancel(row.device));},ms);
      job.timer.unref();
    };
    const attempt=async()=>{
      const data=this.read();
      const endpoint=subscriptionEndpoint(row.endpoint);
      if (!data || !endpoint || !data.subscriptions.includes(row) || job.controller.signal.aborted || Date.now()>=job.until)
        return this.cancel(row.device);
      // Coalesce events up to dispatch. A later event can arrive after the
      // notification is already visible but before its HTTP response returns.
      const sent=job.digest;
      const controller=new AbortController();
      const timer=setTimeout(()=>controller.abort(),12_000);
      let result:{status:number;retry?:number};
      try {
        result=await this.send(endpoint,headers(endpoint,data.key,this.contact,job.token),
          AbortSignal.any([job.controller.signal,controller.signal]));
      } catch { result={status:0}; }
      finally { clearTimeout(timer); }
      if (this.pending.get(row.device)!==job) return;
      const latest=this.read();
      if (!latest?.subscriptions.includes(row)) return this.cancel(row.device);
      if (result.status>=200 && result.status<300) {
        this.problems.delete(row.device);
        const delivered={...row,last:sent,delivered:Date.now()};
        this.save({...latest,subscriptions:latest.subscriptions.map(x=>x===row?delivered:x)});
        this.cancel(row.device);
        if (sent!==job.digest) this.enqueue(delivered,job.digest);
        return;
      } else if (result.status===404 || result.status===410) {
        this.revoke(row.device);
        this.problems.set(row.device,"浏览器订阅已失效，请重新启用。");
      } else {
        const retry=result.retry || 15_000 * (2**job.attempt);
        if ((result.status===0 || result.status===429 || result.status>=500) &&
            ++job.attempt<3 && Date.now()+retry<job.until) return schedule(Math.max(1000,retry));
        this.problems.set(row.device,"系统推送服务未确认接收。请检查网络、订阅和主机时间。");
      }
      this.cancel(row.device);
    };
    schedule(Math.max(200,(row.delivered || 0)+15_000-Date.now()));
  }
}
