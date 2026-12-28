// Run the native Swift contract against a fresh loopback-only ADE host.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { MobileHost } from "../dist/phone/mobile.js";
import { createCore } from "../dist/core.js";

const tmp = mkdtempSync(join(tmpdir(),"ade-ios-"));
const access = {clientId:"desktop"};
let approved = 0, sends = 0, devices = [], revoked = false;
const app = createCore(join(tmp,"store"), async turn => {
  if (!turn.nodeId) sends++;
  return {threadId:turn.threadId || randomUUID(),text:turn.nodeId ? "Awaiting human check" : "Hello iOS · 你好"};
},async()=>[{id:"codex",available:true,status:"signed_in"}],async()=>({models:[],source:"none"}),
undefined,undefined,{triggerScheduler:false});
const host = new MobileHost({
  port:0,addresses:()=>[],store:{load:()=>({devices:[]}),save:next=>{devices=next.devices;}},
  tunnel:()=>assert.fail("unexpected tunnel"),
  dispatch:async(method,body,id)=>{
    assert.ok(["overview","session.create","session.command","session.receipt","session.get"].includes(method));
    if (method === "session.command") { assert.equal(body.operation,"approve_step"); approved++; }
    if (method === "session.create" && body.prompt === "Test device revocation") {
      assert.equal(devices.length,1);
      assert.match(devices[0].name,/^iOS · /);
      host.revoke(id);
      revoked = true;
      await wait(50);
      throw Error("Revoked test device");
    }
    return app.dispatch(method,body,{clientId:"mobile:"+id,projectLevel:()=>({level:"edit",remembered:true})});
  },
});
try {
  await app.scan();
  const project = join(tmp,"sample");
  mkdirSync(project);
  const workspace_id=app.workspaces.add(project,"Sample").id;
  const team={orchestration:"dag",routing:"auto",reviewPolicy:"key",auto:true,independentReview:false,isolate:false,
    blueprintMode:"strict",blueprint:{nodes:[
      {id:"draft",name:"Draft",instruction:"Prepare a draft",kind:"inspect",provider:"codex",depends_on:[],review_after:true},
      {id:"finish",name:"Finish",instruction:"Finish the review",kind:"inspect",provider:"codex",depends_on:["draft"]}
    ]}};
  const {session}=await app.dispatch("session.create",{request_id:randomUUID(),workspace_id,team,provider:"codex",prompt:"Check sample"},access);
  const id=session.session_id;
  const read=async()=>(await app.dispatch("session.get",{id},access)).session;
  for (let n=0;n<80;n++) {
    const row = await read();
    if (row.team.phase==="awaiting_review") break;
    if (row.team.phase==="planned" && row.status==="idle")
      await app.dispatch("session.command",{id,action:"team",operation:"dispatch",request_id:randomUUID(),revision:row.revision},access);
    await wait(100);
  }
  assert.equal((await read()).team.phase,"awaiting_review");
  await host.start("lan");
  const child=spawn("swift",["test","-j","3","--filter","ConnectionTests"],{
    cwd:fileURLToPath(new URL("../ios/",import.meta.url)),stdio:"inherit",
    env:{...process.env,ADE_TEST_LOCAL_INVITE:host.issue().link,ADE_TEST_NODE:process.execPath,
      ADE_TEST_BRIDGE:fileURLToPath(new URL("./ios-linux-frames.mjs",import.meta.url))},windowsHide:true,timeout:240000,
  });
  assert.equal((await once(child,"exit"))[0],0,"Swift tests failed");
  assert.equal(approved,1);
  assert.equal(sends,2,"a recovered task must never be submitted twice");
  assert.ok(revoked);
  assert.equal(devices.length,0);
  assert.notEqual((await read()).team.phase,"awaiting_review");
  console.log("Native contract passed. Reconnected after a lost acknowledgment. Two tasks, one approval, one revocation and no duplicate sends.");
} finally {
  await host.close(); app.stop();
  rmSync(tmp,{force:true,recursive:true,maxRetries:5});
}
