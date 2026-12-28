// node --experimental-sqlite --test test/regression-0812-delivery-ws.test.mjs
// Paired production MobileClient/MobileHost on ephemeral loopback. No device UI.
// Inject a deterministic pause before dispatch of the first message only.
import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdirSync,mkdtempSync,realpathSync,writeFileSync} from "node:fs";
import {rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {WebSocket} from "ws";
import {createCore} from "../dist/core.js";
import {MobileHost} from "../dist/phone/mobile.js";
import {ProjectAccess} from "../dist/project-access.js";
import {MobileClient} from "../web/remote.js";
import {createSendReceipts} from "../web/send-receipts.js";
for(const delayed of [false,true]) test("encrypted loopback reconnect, delayed acceptance="+delayed,{timeout:20000},async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),"ade-delivery-ws-")));
  const project=join(root,"project");
  mkdirSync(project);
  writeFileSync(join(project,"file.md"),"sample");
  const db=new Map(),msgs=[];
  const storage={get length(){return db.size},key:i=>[...db.keys()][i],getItem:k=>db.get(k),setItem:(k,v)=>db.set(k,v),removeItem:k=>db.delete(k)};
  const core=createCore(join(root,"data"),async turn=>{
    msgs.push(turn.prompt);
    return {text:"done",threadId:turn.threadId||randomUUID(),inputTokens:1,outputTokens:1};
  },async()=>[{id:"codex",available:true,status:"signed_in"}],
    async()=>({models:[],source:"none"}),undefined,undefined,{triggerScheduler:false});
  const workspace_id=core.workspaces.add(project).id;
  const access=new ProjectAccess(),allow=Promise.withResolvers(),done=Promise.withResolvers();
  let registry={devices:[]},grant,phone,queries=0;
  const host=new MobileHost({
    port:0,addresses:()=>[],
    store:{load:()=>structuredClone(registry),save:next=>{registry=structuredClone(next)}},
    checkRead:(device,key)=>access.check(device,key,"project.list"),
    dispatch:async(method,body,device)=>{
      if(method==="session.receipt")queries++;
      if(method==="session.create" && delayed) {phone.stop();await allow.promise;}
      const result=await core.dispatch(method,body,{
        clientId:"mobile:"+device,checkRead:key=>access.check(device,key,"project.list"),
        projectLevel:key=>({level:access.level(device,key),remembered:false})
      });
      if(method==="session.create" && !delayed) phone.stop();
      return result;
    }
  });
  t.after(async()=>{
    allow.resolve();
    phone?.stop();
    await host.close();
    await core.waitForSnapshots(workspace_id);
    core.stop();
    await rm(root,{recursive:true,force:true,maxRetries:5});
  });
  core.subscribe(event=>{if(event.replyCompleted)done.resolve(event);host.publish(event)});
  await core.scan();
  await host.start("lan");
  async function connect(){
    phone?.stop();
    phone=new MobileClient({
      opening:()=>JSON.stringify(grant?{host:grant}:{invite:host.issue().link}),
      save:encoded=>{grant=JSON.parse(encoded);return true;}
    },()=>{},url=>new WebSocket(url,{origin:"http://127.0.0.1"}));
    await phone.start();
    assert.equal(new URL(phone.connection.socket.url).hostname,"127.0.0.1");
  }
  await connect();
  access.set(grant.id,workspace_id,"edit");
  const fresh=()=>createSendReceipts({scope:()=>phone.host.id,rpc:(m,b)=>phone.rpc(m,b),desktop:false,storage:()=>storage});
  const prompt="review @file.md\n\n[notes.txt]\nexample",key="new:single",valid=()=>true;
  const client=fresh(),request_id=randomUUID();
  await assert.rejects(client.send("session.create",{request_id,prompt,workspace_id,provider:"codex"},key,workspace_id,prompt,valid));
  await connect();
  const early=await client.reconcile(key,workspace_id,()=>prompt,valid);
  assert.equal(early.accepted,!delayed);
  allow.resolve();
  await done.promise;
  await connect();
  const count=queries;
  const late=await client.reconcile(key,workspace_id,()=>prompt,valid);
  const lateQueries=queries-count;
  const accepted=(await phone.rpc("session.receipt",{request_id})).accepted;
  const reload=await fresh().reconcile(key,workspace_id,()=>prompt,valid);
  console.log(JSON.stringify({delayed,firstReceipt:early.accepted,reconnectQueries:lateQueries,reconnectAck:late?.accepted??null,acceptedByHost:accepted,newRendererAck:reload?.accepted??null,runs:msgs.length}));
  assert.equal(accepted,true);
  assert.equal(msgs.length,1);
  assert.equal(reload,undefined,"the first positive lookup consumes the receipt");
  assert.ok(early.accepted||late?.accepted,"receipt should be seen after another reconnect without requiring a new renderer");
});
