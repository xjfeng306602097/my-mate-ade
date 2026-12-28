import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdirSync, mkdtempSync, realpathSync, writeFileSync, unlinkSync} from "node:fs";
import {rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {WebSocket} from "ws";
import {createCore} from "../dist/core.js";
import {MobileHost} from "../dist/phone/mobile.js";
import {ProjectAccess} from "../dist/project-access.js";
import {sendDraft} from "../dist/send-draft.js";
import {MobileClient} from "../web/remote.js";
import {createSendReceipts} from "../web/send-receipts.js";

const mockStorage=()=>{
  const values=new Map();
  return {get length(){return values.size}, key:i=>[...values.keys()][i],
    getItem:key=>values.get(key),setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key)};
};
const valid=()=>true;
const prompt='请读取 @"my notes.md"\n\n[inline.txt]\n请保留这段正文';
const draftKey="new:single";

test("lost encrypted mobile create and follow-up replies recover across core restarts without replaying file references", {timeout:30000},async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),"ade-send-receipts-")));
  const project=join(root,"project"), file=join(project,"my notes.md");
  mkdirSync(project);
  writeFileSync(file,"local input");
  const storage=mockStorage();
  const turns=[];
  let core,phone,grant,completed,disconnect;
  const access=new ProjectAccess();
  let registry={devices:[]};
  const host=new MobileHost({
    port:0,addresses:()=>[],
    store:{load:()=>structuredClone(registry),save:next=>{registry=structuredClone(next)}},
    checkRead:(device,key)=>access.check(device,key,"project.list"),
    dispatch:async(method,body,device)=>{
      const result=await core.dispatch(method,body,{
        clientId:"mobile:"+device,checkRead:key=>access.check(device,key,"project.list"),
        projectLevel:key=>({level:access.level(device,key),remembered:false})
      });
      if(disconnect===method) {disconnect=null;phone.stop();}
      return result;
    }
  });
  async function start() {
    core?.stop();
    core=createCore(join(root,"data"),async turn=>{
      turns.push(turn.prompt);
      return {text:"fixture answer",threadId:turn.threadId||randomUUID(),inputTokens:1,outputTokens:1};
    },async()=>[{id:"codex",available:true,status:"signed_in"}],
      async()=>({models:[],source:"none"}),undefined,undefined,{triggerScheduler:false});
    core.subscribe(event=>{if(event.replyCompleted)completed?.resolve(event);host.publish(event)});
    await core.scan();
  }
  async function connect(){
    phone=new MobileClient({
      opening:()=>JSON.stringify(grant?{host:grant}:{invite:host.issue().link}),
      save:encoded=>{grant=JSON.parse(encoded);return true;}
    },()=>{},url=>new WebSocket(url,{origin:"http://127.0.0.1"}));
    await phone.start();
    assert.equal(new URL(phone.connection.socket.url).hostname,"127.0.0.1");
    return createSendReceipts({scope:()=>phone.host.id,rpc:(m,b)=>phone.rpc(m,b),desktop:false,storage:()=>storage});
  }
  await start();
  const workspace_id=core.workspaces.add(project).id;
  t.after(async()=>{
    phone?.stop();
    await host.close();
    await core.waitForSnapshots(workspace_id);
    core.stop();
    await rm(root,{recursive:true,force:true,maxRetries:5});
  });
  await host.start("lan");
  let client=await connect();
  access.set(grant.id,workspace_id,"edit");
  assert.equal((await phone.rpc("overview")).send_receipts,true);
  const body={request_id:randomUUID(),prompt,workspace_id,provider:"codex"};
  const lose=async(method,data,key)=>{
    completed=Promise.withResolvers();
    disconnect=method;
    await assert.rejects(client.send(method,data,key,workspace_id,prompt,valid));
    const done=await completed.promise;
    await core.waitForSnapshots(workspace_id);
    assert.equal(storage.length,1);
    assert.doesNotMatch(storage.getItem(storage.key(0)),/inline|my notes|正文/);
    await start();
    client=await connect();
    return done;
  };
  const first=await lose("session.create",body,draftKey);
  assert.match(turns[0],/项目相对路径/);
  assert.match(turns[0],/请保留这段正文/);
  unlinkSync(file);
  const resumed=await client.send("session.create",{...body,request_id:randomUUID()},draftKey,workspace_id,prompt,valid);
  assert.equal(resumed.session.session_id,first.id);
  assert.equal(turns.length,1);
  assert.equal(storage.length,0);
  writeFileSync(file,"second body");
  await lose("session.command",{id:first.id,revision:resumed.session.revision,action:"send",prompt,request_id:randomUUID()},first.id);
  const ack=await client.reconcile(first.id,workspace_id,()=>prompt,valid);
  assert.equal(ack?.accepted,true);
  assert.equal(ack?.clear,true);
  assert.equal(turns.length,2);
  assert.equal(storage.length,0);
  const detail=await phone.rpc("session.get",{id:first.id});
  assert.equal(detail.session.events.filter(e=>e.kind==="user").length,2);
  assert.equal(detail.session.events.filter(e=>e.kind==="user").at(-1).text,prompt);
});

const codec={isEncryptionAvailable:()=>true,encryptString:text=>Buffer.from(text),decryptString:bytes=>bytes.toString()};
test("desktop encrypted pending draft binds ID, scope and age, refuses plaintext fallback",()=>{
  const request_id=randomUUID(),slot="ade.send.v1/test";
  const sealed=sendDraft(codec,{slot,request_id,draft:prompt});
  assert.equal(sendDraft(codec,{slot,request_id,sealed}),prompt);
  assert.equal(sendDraft(codec,{slot,request_id:randomUUID(),sealed}),null);
  assert.equal(sendDraft(codec,{slot:slot+"other",request_id,sealed}),null);
  assert.equal(sendDraft({...codec,isEncryptionAvailable:()=>false},{slot,request_id,draft:prompt}),null);
  const expired=JSON.parse(codec.decryptString(Buffer.from(sealed,"base64")));
  expired.at=Date.now()-86400001;
  assert.equal(sendDraft(codec,{slot,request_id,sealed:Buffer.from(JSON.stringify(expired)).toString("base64")}),null);
});
test("desktop interrupted send restores text only in its project, manual retry reuses ID, no saved grants",async()=>{
  let scope="desktop";
  const db=mockStorage(),sends=[];
  const create=()=>createSendReceipts({
    scope:()=>scope,desktop:true,storage:()=>db,rpc:async(method,body)=>{
      if(method==="draft.pending")return sendDraft(codec,body);
      if(method==="session.receipt")return {accepted:false};
      sends.push(body);
      if(sends.length===1)throw Error("offline");
      return {session:{session_id:"created"}};
    }});
  const draft="/commands note "+prompt, workspace=randomUUID(), request_id=randomUUID();
  await assert.rejects(create().send("session.create",{request_id,prompt:draft,confirm_full:true},draftKey,workspace,draft,valid),/offline/);
  assert.doesNotMatch(db.getItem(db.key(0)),/confirm_full|inline|正文/);
  const client=create();
  scope="other";
  assert.equal(await client.priorWorkspace(draftKey,""),undefined);
  assert.equal(await client.reconcile(draftKey,workspace,()=>"",valid),undefined);
  scope="desktop";
  assert.equal(await client.priorWorkspace(draftKey,""),workspace);
  assert.equal(await client.reconcile(draftKey,"elsewhere",()=>"",valid),undefined);
  const receipt=await client.reconcile(draftKey,workspace,()=>"",valid);
  assert.equal(receipt.restore,draft);
  assert.equal(sends.length,1);
  await client.send("session.create",{request_id:randomUUID(),prompt:draft},draftKey,workspace,draft,valid);
  assert.equal(sends[1].request_id,request_id);
  assert.equal(sends[1].confirm_full,undefined);
  assert.equal(db.length,0);
});
test("a delayed acknowledgement never clears a newer draft or an unrelated host",async()=>{
  let host="first";
  const db=mockStorage(), delayed=Promise.withResolvers();
  const client=createSendReceipts({storage:()=>db,desktop:false,scope:()=>host,
    rpc:async method=>{if(method==="session.receipt")return delayed.promise;throw Error("offline")}});
  await assert.rejects(client.send("session.create",{request_id:randomUUID()},draftKey,"",prompt,valid));
  const pending=client.reconcile(draftKey,"",()=>prompt,valid);
  host="second";
  delayed.resolve({accepted:true});
  assert.equal(await pending,undefined);
  host="first";
  const ack=await client.reconcile(draftKey,"",()=>"new draft",valid);
  assert.equal(ack.clear,false);
  assert.equal(db.length,0);
});

test("Chrome and ordinary sends cannot silently reuse each other's receipts",async()=>{
  const db=mockStorage(), sends=[];
  const client=createSendReceipts({storage:()=>db,desktop:false,scope:()=>"host",confirmNew:async()=>false,
    rpc:async(method,body)=>{
      if (method==="session.receipt") return {accepted:false};
      sends.push(body);
      throw Error("offline");
    }});
  const send=options=>client.send("session.create",{request_id:randomUUID(),prompt,...options},draftKey,"workspace",prompt,valid);
  await assert.rejects(send({codex_chrome:true}),/offline/);
  assert.doesNotMatch(db.getItem(db.key(0)),/codex_chrome|正文/);
  await assert.rejects(send({}),/保留原消息/);
  assert.equal(sends.length,1);
  await assert.rejects(send({codex_chrome:true}),/offline/);
  assert.equal(sends[0].request_id,sends[1].request_id);
});

test("changing browser grant, tool or recipient requires a new send decision without persisting those details",async()=>{
  const db=mockStorage(), sent=[];
  const client=createSendReceipts({storage:()=>db,desktop:false,scope:()=>"host",confirmNew:async()=>false,
    rpc:async(method,body)=>{
      if (method==="session.receipt") return {accepted:false};
      sent.push(body);
      throw Error("offline");
    }});
  const grant={browser_mode:"mcp",browser_target:"private-provider"};
  const send=patch=>client.send("session.create",{provider:"ext:sample",prompt,request_id:randomUUID(),
    ...grant,...patch},draftKey,"project",prompt,valid);
  await assert.rejects(send({}),/offline/);
  for (const changed of [{browser_mode:"native"},{provider:"gemini"},{browser_mode:undefined,browser_target:undefined},{browser_target:"another-provider"}])
    await assert.rejects(send(changed),/保留原消息/);
  assert.equal(sent.length,1);
  assert.doesNotMatch(db.getItem(db.key(0)),/browser_target|正文|private-provider|mcp/);
  await assert.rejects(send({}),/offline/);
  assert.equal(sent[0].request_id,sent[1].request_id);
});

test("explicit rejection clears pending metadata; transport failure leaves only a receipt when no secure storage",async()=>{
  const db=mockStorage();
  const draft="/skills check "+prompt;
  let reject=true;
  const client=createSendReceipts({storage:()=>db,desktop:true,scope:()=>"desktop",rpc:async method=>{
    if (method==="draft.pending") return null;
    if (reject) throw Object.assign(Error("bad input"),{hostRejected:true});
    throw Error("connection reset");
  }});
  const send=()=>client.send("session.create",{request_id:randomUUID(),prompt:draft},draftKey,"",draft,valid);
  await assert.rejects(send(),/bad input/);
  assert.equal(db.length,0);
  reject=false;
  await assert.rejects(send(),/connection reset/);
  assert.equal(db.length,1);
  assert.doesNotMatch(db.getItem(db.key(0)),/skills|inline|正文/);
});

test("typing after an unconfirmed desktop send suppresses restoration of a stale attachment",async()=>{
  const db=mockStorage(),workspace=randomUUID();
  const make=()=>createSendReceipts({storage:()=>db,desktop:true,scope:()=>"desktop",rpc:async(method,body)=>{
    if (method==="draft.pending") return sendDraft(codec,body);
    if (method==="session.receipt") return {accepted:false};
    throw Error("connection reset");
  }});
  const client=make();
  await assert.rejects(client.send("session.create",{request_id:randomUUID()},draftKey,workspace,prompt,valid));
  client.edited(draftKey,workspace);
  const result=await make().reconcile(draftKey,workspace,()=>"",valid);
  assert.equal(result?.restore,undefined);
});

