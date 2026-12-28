import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick, setTimeout as wait } from "node:timers/promises";
import { Sessions } from "../dist/agents/index.js";
import { createCore } from "../dist/core.js";
import { sessionQuery } from "../web/history.js";

const first = { request_id:"first", prompt:"写一段介绍", provider:"codex" };
const answer = { threadId:"fixture", text:"完成", inputTokens:4, outputTokens:3 };
const setup = t => {
  const dir=mkdtempSync(join(tmpdir(),"ade-poll-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  return dir;
};

test("a busy cursor skips cloning stable tails and falls back for older clients, reconnects or page changes",async t=>{
  const dir=setup(t);
  const done=Promise.withResolvers();
  const sessions=new Sessions(dir,turn=>{
    turn.onEvent({kind:"text",text:"mock".repeat(15000)});
    return done.promise;
  });
  const initial=sessions.create(first).session;
  const id=initial.session_id;
  // A busy response from an old host lacks a cursor. It must never allow
  // revision-only reuse, regardless of how long that turn has been running.
  assert.deepEqual(sessionQuery(id,initial),{id,tail_turns:8,if_stream:""});
  const page=sessions.get(id,sessionQuery(id,initial)).session;
  assert.match(page.stream_cursor,/^[a-f0-9]{64}$/);
  const query=sessionQuery(id,page);
  const clone=t.mock.method(globalThis,"structuredClone");
  for(let i=0;i<20;i++)assert.deepEqual(sessions.get(id,query),{unchanged:true});
  assert.equal(clone.mock.callCount(),0);
  assert.equal(sessions.get(id,{...query,tail_turns:1}).session.status,"running");
  assert.equal(sessions.get(id,{...query,before_sequence:1}).session.stream_cursor,undefined);
  assert.equal(sessions.get(id,{if_revision:initial.revision}).session.status,"running");
  assert.deepEqual(sessionQuery(id,page,true),{id,tail_turns:8});
  assert.deepEqual(sessionQuery("ade_other",page),{id:"ade_other",tail_turns:8});
  done.resolve(answer);
  await tick();
  const finished=sessions.get(id,query).session;
  assert.equal(finished.status,"idle");
  assert.equal(finished.stream_cursor,undefined);
  assert.equal(readFileSync(join(dir,"sessions",id+".json"),"utf8").includes(page.stream_cursor),false);
  assert.deepEqual(sessions.get(id,sessionQuery(id,finished)),{unchanged:true});
});

test("same-revision updates invalidate busy cursors even for text flushes, steering, tools and native binding",async t=>{
  const turns=[];
  const sessions=new Sessions(setup(t),turn=>{
    const pending=Promise.withResolvers();
    turns.push({...turn,...pending});
    return pending.promise;
  });
  const initial=sessions.create(first).session;
  const id=initial.session_id;
  let page=sessions.get(id,sessionQuery(id,initial)).session;
  const expectChange=()=>{
    const next=sessions.get(id,sessionQuery(id,page)).session;
    assert.ok(next);
    assert.equal(next.revision,page.revision);
    assert.notEqual(page.stream_cursor,next.stream_cursor);
    page=next;
    assert.deepEqual(sessions.get(id,sessionQuery(id,page)),{unchanged:true});
    return page;
  };
  const turn=turns[0];
  turn.onSteerReady(()=>{});
  assert.equal(expectChange().live_steer,true);
  turn.onEvent({kind:"thread",text:answer.threadId});
  assert.equal(expectChange().native_bound,true);
  turn.onEvent({kind:"text",text:"甲"});
  assert.equal(expectChange().events.at(-1).text,"甲");
  turn.onEvent({kind:"text",text:"乙"});
  await wait(50);
  assert.equal(expectChange().events.at(-1).text,"甲乙");
  const tool=status=>turn.onEvent({kind:"activity",text:"",toolCall:1,tool:{kind:"read",status}});
  tool("running");
  assert.equal(expectChange().events.at(-1).tool.status,"running");
  tool("completed");
  assert.equal(expectChange().events.at(-1).tool.status,"completed");
  const stale=sessionQuery(id,page);
  turn.resolve(answer);
  await tick();
  const done=sessions.get(id,stale).session;
  const review=sessions.command(id,{action:"review",revision:done.revision,request_id:"review"}).session;
  page=sessions.get(id,sessionQuery(id,review)).session;
  assert.equal(page.status,"reviewing");
  assert.equal(sessions.get(id,stale).session.status,"reviewing");
  turns[1].onEvent({kind:"text",text:"正在独立检查"});
  assert.equal(expectChange().events.at(-1).review,true);
  turns[1].resolve(answer);
  await tick();
  assert.equal(sessions.get(id,sessionQuery(id,page)).session.status,"idle");
});

test("changing device read access invalidates a matching stream cursor before tool details are projected",async t=>{
  const dir=setup(t);
  const project=join(dir,"project");
  mkdirSync(project);
  const pending=Promise.withResolvers();
  const core=createCore(join(dir,"store"),turn=>{
    turn.onEvent({kind:"activity",toolCall:1,text:"",tool:{kind:"read",status:"running",targets:["sensitive.md"]}});
    return pending.promise;
  },async()=>[{id:"codex",available:true,status:"signed_in"}]);
  t.after(()=>{pending.resolve(answer);core.stop();});
  await core.scan();
  const workspace_id=core.workspaces.add(project).id;
  const initial=(await core.dispatch("session.create",{...first,workspace_id})).session;
  let allow=false;
  const access={checkRead(id){assert.equal(id,workspace_id);if(!allow)throw Error("denied");}};
  const get=page=>core.dispatch("session.get",sessionQuery(initial.session_id,page),access);
  const hidden=(await get(initial)).session;
  assert.doesNotMatch(JSON.stringify(hidden),/sensitive\.md|tool_workspace/);
  assert.deepEqual(await get(hidden),{unchanged:true});
  allow=true;
  const visible=(await get(hidden)).session;
  assert.deepEqual(visible.events.at(-1).tool.targets,["sensitive.md"]);
  assert.deepEqual(await get(visible),{unchanged:true});
  allow=false;
  const revoked=(await get(visible)).session;
  assert.doesNotMatch(JSON.stringify(revoked),/sensitive\.md|tool_workspace/);
  pending.resolve(answer);
  await tick();
});
