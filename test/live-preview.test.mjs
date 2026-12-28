import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { LivePreview, allowedPreviewRequest, previewOperation } from "../dist/live-preview.js";
import { ProjectAccess } from "../dist/project-access.js";

const workspace_id="project", id=randomUUID();
const opening={workspace_id,port:5173,viewport:"phone"};
const click={workspace_id,id,frame:1,x:10,y:25};
const invalid={status:400};

test("live preview only admits explicit localhost HTTP ports and bounded view actions",()=>{
  assert.deepEqual(previewOperation("live.open",opening),{kind:"open",port:5173,viewport:"phone"});
  for (const port of [80,-1,0,65536,3.5,NaN,Infinity,"5173","http://localhost:5173"]) {
    assert.throws(()=>previewOperation("live.open",{...opening,port}),invalid);
  }
  for (const add of [{url:"http://elsewhere/"},{code:"*"},{device:"x"},{viewport:"huge"},{id}])
    assert.throws(()=>previewOperation("live.open",{...opening,...add}),invalid);
  assert.equal(previewOperation("live.click",click).x,10);
  for (const change of [{x:-1},{y:1001},{x:2.2},{x:"123"},{frame:0},{frame:Infinity},{keys:[]},{id:"other"}])
    assert.throws(()=>previewOperation("live.click",{...click,...change}),invalid);
  assert.equal(previewOperation("live.scroll",{workspace_id,id,frame:1,dy:-400}).dy,-400);
  for (const dy of ["200",Infinity,2.1,0,-900,900])
    assert.throws(()=>previewOperation("live.scroll",{workspace_id,id,frame:1,dy}),invalid);
  assert.throws(()=>previewOperation("live.navigate",{workspace_id,id}),invalid);
  assert.throws(()=>previewOperation("live.frame",{workspace_id,id,url:"https://other.example"}),invalid);
});

test("live preview origin never expands its address, credentials, port, or protocol",()=>{
  assert.equal(allowedPreviewRequest("http://127.0.0.1:5173/assets/site.js?rev=1",5173),true);
  for(const url of ["http://127.0.0.1:51730/","https://127.0.0.1:5173/","http://localhost:5173/",
    "http://127.0.0.1:5173@host/","http://127.0.0.1:5173\\@host/","http://user@127.0.0.1:5173/",
    "ws://127.0.0.1:5173/socket","file:///tmp/file","about:blank","http://[::1]:5173/","data:text/html,page"])
    assert.equal(allowedPreviewRequest(url,5173),false);
});

test("live preview requires a project shell grant plus a new local approval and cancels pending requests",async()=>{
  const host=new LivePreview();
  const access=new ProjectAccess();
  const check=()=>access.check("phone",workspace_id,"live.open");
  let asked=0;
  const deny=async port=>{assert.equal(port,5173);++asked;return false;};
  for(const level of ["none","read","edit"]) {
    access.set("phone",workspace_id,level);
    await assert.rejects(host.request("live.open",opening,"phone",check,deny),{status:403});
  }
  assert.equal(asked,0);
  access.set("phone",workspace_id,"shell");
  await assert.rejects(host.request("live.open",opening,"phone",check,deny),{status:403});
  await assert.rejects(host.request("live.open",opening,"phone",check,deny),{status:403});
  assert.equal(asked,2);
  const decision=Promise.withResolvers();
  const pending=host.request("live.open",opening,"phone",check,async()=>decision.promise);
  await assert.rejects(host.request("live.open",opening,"phone",check,deny),{status:429});
  host.close("phone",workspace_id);
  decision.resolve(true);
  await assert.rejects(pending,{status:409});
  await assert.rejects(host.request("live.open",opening,"phone",check,async()=>{
    access.removeDevice("phone"); return true;
  }),{status:403});
  await assert.rejects(host.request("live.frame",{workspace_id,id},"other",()=>{},deny),{status:409});
  host.close();
});
