import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { chatDrafts } from "../web/chat-drafts.js";
import { withPromptProof, taskLimit } from "../web/limits.js";
import { createCore } from "../dist/core.js";
import { PhoneHost } from "../dist/phone/index.js";
import { taskClient } from "../dist/task-client.js";

function memory() {
  let key;
  const data=new Map();
  const database=async()=>({
    key:k=>key??=k,
    list:async()=>[...data.values()],
    async commit(id,rev,row) {
      if (rev!==data.get(id)?.revision) throw Error("conflict");
      if (row) data.set(id,row); else data.delete(id);
    },
    close(){}
  });
  return {database,data};
}
const session = "ade_" + "a".repeat(64);

test("encrypted unsent drafts survive reload, are scoped by host/project/session and expire",async()=>{
  const {database,data} = memory();
  const message="私密的中文正文".repeat(2000)+"🔐结尾";
  let now=Date.now();
  const open=host=>chatDrafts(host,{database,now:()=>now});
  const a=await open("one");
  for (const value of ["早", "早期", message]) a.save("project",session,value,true);
  a.save("elsewhere",session,"a different project");
  a.save("project","new:single","new chat");
  await a.close();
  assert.equal(data.size,3);
  assert.ok(!JSON.stringify([...data.values()]).includes("私密"));
  for(const row of data.values()) assert.ok(row.cipher.byteLength && !row.value && !row.host);
  const b=await open("two");
  assert.equal(b.read("project",session),undefined);
  b.save("project",session,"second host");
  await b.close();
  const a2=await open("one");
  assert.equal(a2.read("project",session).value,message);
  assert.equal(a2.read("project",session).team,true);
  assert.equal(a2.read("elsewhere",session).value,"a different project");
  assert.equal(a2.read("project","new:single").value,"new chat");
  a2.save("project",session,"");
  await a2.close();
  const a3=await open("one");
  assert.equal(a3.read("project",session),undefined);
  await a3.close(true);
  assert.equal(data.size,1);
  now+=8*86400000;
  assert.equal((await open("two")).read("project",session),undefined);
  assert.equal(data.size,0);
});

test("another tab cannot clear a newer draft, tampering never rebinds it",async()=>{
  const {database,data} = memory();
  const messages=[];
  const open=()=>chatDrafts("local",{database,warning:m=>messages.push(m)});
  const a=await open();
  a.save("project",session,"first");
  await a.flush();
  const b=await open();
  a.save("project",session,"latest");
  await a.flush();
  b.save("project",session,"");
  await b.flush();
  assert.equal(messages.length,1);
  assert.equal((await open()).read("project",session).value,"latest");
  const entry=[...data.values()][0];
  new Uint8Array(entry.cipher)[0]^=1;
  assert.equal((await open()).read("project",session),undefined);
});

test("real pairing and RPC preserve a long task including its final instruction, replays and invalid proofs",async t=>{
  const root=mkdtempSync(join(tmpdir(),"ade-long-rpc-"));
  const calls=[];
  const core=createCore(join(root,"store"),async turn=>{
    calls.push(turn.prompt);
    return {text:"done",threadId:"test-thread",inputTokens:null,outputTokens:null};
  },async()=>[{id:"codex",status:"signed_in",available:true}],async()=>({source:"none",models:[]}),
    undefined,undefined,{triggerScheduler:false});
  const phone=new PhoneHost({port:0,host:"127.0.0.1",assets:"web",
    dispatch:(method,body,id)=>core.dispatch(method,body,{clientId:"browser:"+id})});
  t.after(async()=>{await phone.stop();core.stop();rmSync(root,{recursive:true,force:true,maxRetries:4});});
  await core.scan();
  const {origin}=await phone.start("");
  const client=taskClient(root,origin);
  await client.pair(phone.issue().code);
  const untilIdle=async id=>{
    for (let i=0;i<50;i++) {
      const {session}=await client.rpc("session.get",{id});
      if(session.status==="idle") return session;
      await pause(50);
    }
    assert.fail("did not finish");
  };
  for (const length of [8000,8001,12000,taskLimit]) {
    const end="🔐不要改动隧道";
    const prompt="长".repeat(length-end.length)+end;
    const request=await withPromptProof({provider:"codex",prompt,request_id:randomUUID()});
    if (length>8000) {
      assert.match(request.prompt_sha256,/^[0-9a-f]{64}$/);
      await assert.rejects(client.rpc("session.create",{...request,prompt:prompt.slice(0,-1)}),{status:400});
    }
    const count=calls.length;
    const {session:{session_id:id}}=await client.rpc("session.create",request);
    const state=await untilIdle(id);
    await client.rpc("session.create",request);
    assert.equal(calls.length,count+1);
    assert.equal(calls.at(-1),prompt);
    const next=await withPromptProof({id,action:"send",revision:state.revision,prompt,request_id:randomUUID()});
    await client.rpc("session.command",next);
    await untilIdle(id);
    await client.rpc("session.command",next);
    assert.equal(calls.at(-1),prompt);
    assert.equal(calls.length,count+2);
  }
  await assert.rejects(client.rpc("session.create",{request_id:randomUUID(),provider:"codex",prompt:"x".repeat(taskLimit+1)}),{status:400});
  assert.equal(calls.length,8);
});
