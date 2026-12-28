import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {createCore} from "../dist/core.js";
import {withTemporaryDirectory} from "../dist/agents/temporary-profile.js";
import {AgentFailure} from "../dist/agents/failure.js";
import {AdapterStore} from "../dist/adapters.js";
import {TurnPool} from "../dist/agents/turn-pool.js";
import {watchChatIdle} from "../dist/agents/chat-idle.js";
import {options,task,id as nodeId} from "./fixtures/controlled-team.mjs";

function host(dir,run,options) {
  return createCore(dir,run,async()=>[{id:"codex",available:true,status:"signed_in"}],
    async()=>({source:"none",models:[]}),undefined,undefined,{triggerScheduler:false,...options});
}
const result = (text,threadId=randomUUID()) => ({text,threadId,inputTokens:1,outputTokens:2});
async function finished(core,id) {
  for(let i=0;i<400;i++) {
    const {session} = await core.dispatch("session.get",{id});
    if(!["running","reviewing"].includes(session.status)) return session;
    await delay(25);
  }
  assert.fail("Session did not settle");
}
const create = async (core,provider="codex") => (await core.dispatch("session.create",{
  provider,request_id:randomUUID(),prompt:"FIRST_TASK_CHECK",
})).session.session_id;
const send = (core,s,fields) => core.dispatch("session.command",{
  id:s.session_id,revision:s.revision,action:"send",request_id:randomUUID(),...fields,
});

test("memory pressure reduces concurrency and cooldown expiration releases queued work during long calls",async()=>{
  let free = 400;
  const pool = new TurnPool(4,1,()=>free*1024*1024,50);
  for (const [memory,limit] of [[400,1],[900,2],[2000,4],[4100,4]]) {
    free=memory;
    assert.equal(pool.status().limit,limit);
  }
  const run=fn=>pool.run({provider:"codex",signal:new AbortController().signal,onEvent(){}},fn);
  await assert.rejects(run(async()=>{throw new AgentFailure("memory","resource");}),/memory/);
  const gate=Promise.withResolvers();
  const a=run(()=>gate.promise), b=run(()=>gate.promise);
  const c=run(async()=>result("third"));
  let timer;
  try {
    assert.equal(pool.status().waiting,1);
    const done=await Promise.race([c,new Promise(resolve=>{timer=setTimeout(resolve,1500);})]);
    assert.equal(done?.text,"third");
    assert.equal(pool.status().running,2);
  } finally {clearTimeout(timer);gate.resolve(result("done"));await Promise.all([a,b,c]);}
});

test("the chat idle deadline starts when a queued task actually gets a slot",t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const host=new AbortController();
  const idle=watchChatIdle(host.signal);
  idle.queued(true);
  t.mock.timers.tick(60*60*1000);
  assert.equal(idle.signal.aborted,false);
  idle.queued(false);
  t.mock.timers.tick(14*60*1000);
  assert.equal(idle.signal.aborted,false);
  t.mock.timers.tick(60*1000);
  assert.equal(idle.signal.aborted,true);
  idle.close();
});

test("single-slot DAG does not wait on itself or charge a second call for a peer question",async()=>{
  await withTemporaryDirectory(async dir=>{
    const project=join(dir,"project");
    mkdirSync(project);
    const calls=[];
    let answer;
    const core=host(join(dir,"host"),async turn=>{
      calls.push(turn.nodeId);
      if (turn.nodeId===nodeId("b")) answer=await turn.onCollabRequest({
        action:"agent_message",message_id:"ask-a",kind:"request",to_node:nodeId("a"),body:"Need details",
        wait_for_reply:true,consult_completed:true,timeout_ms:1000,
      });
      return result("ok");
    },{maxParallelTurns:1});
    try {
      await core.scan();
      const ws=core.workspaces.add(project);
      const {session}=await core.dispatch("session.create",{
        workspace_id:ws.id,request_id:randomUUID(),provider:"codex",prompt:"consult",
        team:options([task("a"),task("b",["a"])],{budget:{calls:3}}),
      });
      const done=await finished(core,session.session_id);
      assert.equal(answer?.status,"capacity_exhausted");
      assert.deepEqual(calls,[nodeId("a"),nodeId("b")]);
      assert.equal(done.team.spent.calls,2);
      assert.equal(done.team.phase,"accepted");
    } finally {core.stop();}
  });
});

test("a broken provider thread can be replaced explicitly without losing the task or repeating a request",async()=>{
  await withTemporaryDirectory(async dir=>{
    const seen=[];
    const core=host(dir, async t=>{
      seen.push(t);
      if(seen.length===1) {
        t.onEvent({kind:"thread",text:randomUUID()});
        throw new AgentFailure("lost connection","connection");
      }
      return result("ok");
    });
    try {
      await core.scan();
      const failed=await finished(core,await create(core));
      assert.equal(failed.status,"failed");
      assert.equal(failed.recovery.can_start_fresh,true);
      await assert.rejects(send(core,failed,{prompt:"not recovery",fresh_context:true}),{status:400});
      const op={request_id:randomUUID(),recover:true,fresh_context:true};
      await send(core,failed,op);
      await send(core,failed,op);
      await assert.rejects(send(core,failed,{...op,fresh_context:false}),{status:409});
      const complete=await finished(core,failed.session_id);
      assert.equal(complete.status,"idle");
      assert.equal(complete.events.findLast(e=>e.lifecycle).lifecycle.native,"handoff");
      assert.equal(seen.length,2);
      assert.equal(seen[1].threadId,null);
      assert.match(seen[1].prompt,/FIRST_TASK_CHECK/);
    } finally {core.stop();}
  });
});

test("offline inventory cannot interrupt generating workflows or running conversations on a live store",async()=>{
  await withTemporaryDirectory(async dir=>{
    const gate=Promise.withResolvers();
    const live=host(dir,()=>gate.promise);
    try {
      await live.scan();
      const session=await create(live);
      const {workflow} = await live.dispatch("workflow.create",{request_id:randomUUID(),goal:"plan tasks",provider:"codex"});
      const files=[join(dir,"sessions",session+".json"),join(dir,"workflows",workflow.id+".json")];
      const read=()=>files.map(f=>readFileSync(f,"utf8"));
      const before=read();
      const observer=host(dir,()=>assert.fail("observer launched an agent"),{inspectionOnly:true});
      try {
        await observer.scan();
        const board=await observer.dispatch("overview");
        assert.equal(board.sessions[0].status,"running");
        assert.equal(board.workflows[0].status,"generating");
        await assert.rejects(create(observer),{status:403});
      } finally {observer.stop();}
      assert.deepEqual(read(),before);
    } finally {
      live.stop();
      gate.resolve(result("done"));
      for(let i=0;i<100 && live.hasRunning();i++) await delay(10);
    }
  });
});

for(const [runtime,message] of [
  ["V8","FATAL ERROR: Zone Allocation failed - process out of memory"],
  ["JVM","Native memory allocation (malloc) failed to allocate 188160 bytes for Chunk::new"],
]) {
  test(runtime+" allocation failure in a launched ACP agent reduces concurrency without leaking stderr or replaying",async()=>{
    await withTemporaryDirectory(async dir=>{
      const executable=join(dir,"agent.mjs"), marker=join(dir,"attempts");
      writeFileSync(executable,[
        "import {appendFileSync,writeSync} from 'node:fs';",
        "process.stdin.once('data',()=>{",
        "  appendFileSync("+JSON.stringify(marker)+",'x');",
        "  writeSync(2,'PRIVATE_STDERR '+"+JSON.stringify(message.slice(0,34))+");",
        "  setTimeout(()=>{writeSync(2,"+JSON.stringify(message.slice(34))+");process.exit(1)},25);",
        "});",
      ].join("\n"));
      new AdapterStore(dir).saveAdapter({id:"low-memory",name:"ACP",kind:"acp",enabled:true,command:process.execPath,args:[executable]});
      const core=host(dir,()=>assert.fail("unexpected native model call"),{maxParallelTurns:8});
      try {
        await core.scan();
        const failed=await finished(core,await create(core,"ext:low-memory"));
        assert.equal(failed.recovery.diagnostic.category,"resource");
        assert.equal(failed.recovery.auto_retries,0);
        assert.doesNotMatch(JSON.stringify(failed),/PRIVATE_STDERR/);
        assert.equal(readFileSync(marker,"utf8"),"x");
        const slots=(await core.dispatch("overview")).agent_slots;
        assert.ok(slots.limit<=slots.configured/2);
      } finally {core.stop();}
    });
  });
}

for(const initiallyResumable of [false,true]) {
  test("ACP without session/load retains bounded context after restart, previous loadSession="+initiallyResumable,async()=>{
    await withTemporaryDirectory(async dir=>{
      const executable=join(dir,"agent.mjs");
      function adapter(loadSession) {
        writeFileSync(executable,[
          "import {createInterface} from 'node:readline';",
          "import {randomUUID} from 'node:crypto';",
          "createInterface({input:process.stdin}).on('line',line=>{",
          "  const {id,method,params}=JSON.parse(line);",
          "  const reply=result=>console.log(JSON.stringify({id,jsonrpc:'2.0',result}));",
          "  if(method==='initialize')return reply({agentCapabilities:{loadSession:"+loadSession+"}});",
          "  if(method==='session/new')return reply({sessionId:randomUUID()});",
          "  if(method!=='session/prompt')process.exit(30);",
          "  const p=params.prompt[0].text;",
          "  reply({text:p.includes('NEXT_TASK_CHECK')?(p.includes('FIRST_TASK_CHECK')&&p.includes('FIRST_RESPONSE')?'CONTEXT_OK':'MISSING'):'FIRST_RESPONSE',stopReason:'end_turn'});",
          "});",
        ].join("\n"));
      }
      adapter(initiallyResumable);
      new AdapterStore(dir).saveAdapter({id:"without-load",name:"ACP",kind:"acp",enabled:true,command:process.execPath,args:[executable]});
      const offline=()=>assert.fail("unexpected native model call");
      const first=host(dir,offline);
      let previous;
      try {
        await first.scan();
        previous=await finished(first,await create(first,"ext:without-load"));
        assert.equal(previous.status,"idle");
        assert.equal(previous.native_bound,initiallyResumable);
      } finally {first.stop();}
      adapter(false);
      const second=host(dir,offline);
      try {
        await second.scan();
        await send(second,previous,{prompt:"NEXT_TASK_CHECK"});
        const done=await finished(second,previous.session_id);
        assert.equal(done.status,"idle");
        assert.equal(done.native_bound,false);
        assert.equal(done.events.findLast(e=>e.kind==="assistant").text,"CONTEXT_OK");
        assert.equal(done.events.findLast(e=>e.lifecycle).lifecycle.native,"handoff");
      } finally {second.stop();}
    });
  });
}
