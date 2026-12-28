import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { readCompatReply } from "../dist/compat-stream.js";
import { runCompatAdapter } from "../dist/adapters.js";

const signal = new AbortController().signal;
const data = value => "data: " + (typeof value === "string" ? value : JSON.stringify(value)) + "\r\n\r\n";
const oai = text => data({ choices: [{ delta: { content: text } }], model: "reported" });
const ant = text => data({ type: "content_block_delta", delta: { type: "text_delta", text } });
const cases = [
  ["openai_compat", "/v1/chat/completions", oai, data({choices: [], usage: {prompt_tokens: 7, completion_tokens: 3}}) + data("[DONE]")],
  ["anthropic_compat", "/v1/messages", ant, data({ type: "message_delta", usage: {output_tokens: 3} }) + data({type:"message_stop"})],
];

for (const [kind, path, chunk, end] of cases) {
  const start = kind === "anthropic_compat" ? data({type:"message_start", message: {model:"reported",usage:{input_tokens:7}}}) : "";
  test(kind + " streams split UTF-8, ignores hidden reasoning, accounts once and cancels after the stop", async () => {
    const text = ": hi\r\n\r\n" + start + data({type:"content_block_delta", delta:{type:"thinking_delta", thinking:"hidden"},
      choices:[{delta:{reasoning_content:"hidden"}}]}) + chunk("第一🧩") + chunk(" 段") + end;
    let closed = false;
    const events = [];
    const reply = await readCompatReply(new Response(new ReadableStream({
      start(s) { for (const b of Buffer.from(text)) s.enqueue(Uint8Array.of(b)); },
      cancel() { closed = true; },
    }), { headers: { "content-type": "text/event-stream; charset=utf-8" } }), kind, signal, t => events.push(t));
    assert.deepEqual(events, ["第一🧩"," 段"]);
    assert.deepEqual(reply, {text:"第一🧩 段", reportedModel:"reported", inputTokens:7, outputTokens:3});
    assert.equal(closed, true);
  });

  test(kind + " a second session reader sees a partial reply before completion and no replay afterwards", async t => {
    const dir = mkdtempSync(join(tmpdir(), "ade-compat-stream-"));
    const requests = [];
    let resume;
    const gate = new Promise(resolve => { resume = resolve; });
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      requests.push({path:req.url, body:JSON.parse(body)});
      res.writeHead(200, {"content-type":"text/event-stream"});
      res.write(start + chunk("早到首段"));
      await gate;
      res.end(chunk("·后到") + end);
    });
    await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
    const core = createCore(dir, async () => assert.fail("native runner"), async () => [],
      async () => ({models:[], source:"none"}), undefined, undefined, { triggerScheduler: false });
    t.after(() => { resume(); core.stop(); server.closeAllConnections(); server.close(); rmSync(dir,{recursive:true,force:true,maxRetries:5}); });
    await core.scan();
    const rpc = (method, body) => core.dispatch(method,body,{clientId:"desktop"});
    await rpc("adapter.save",{id:"local-sse", name:"Local SSE", kind, base_url:"http://127.0.0.1:"+server.address().port+"/v1", model:"requested", enabled:true});
    const request = { request_id:randomUUID(), provider:"ext:local-sse",prompt:"hello" };
    const {session:{session_id:id}} = await rpc("session.create", request);
    const read = async () => (await rpc("session.get",{id})).session;
    async function until(predicate) {
      for (let i=0;i<300;i++) {
        const session = await read();
        if (predicate(session)) return session;
        await delay(20);
      }
      assert.fail("session did not reach expected state");
    }
    const partial = await until(s => s.events.some(e => e.incomplete && e.text === "早到首段"));
    assert.notEqual(partial.status, "idle");
    assert.equal((await read()).events.filter(e => e.text === "早到首段").length,1);
    assert.equal((await rpc("session.create",request)).session.session_id, id);
    resume();
    const result = await until(s => s.status === "idle");
    assert.deepEqual(result.events.filter(e=>e.kind === "assistant").map(e=>e.text), ["早到首段·后到"]);
    assert.equal(requests.length,1);
    assert.equal(requests[0].path,path);
    assert.equal(requests[0].body.stream,true);
  });

  test(kind + " streams a real isolated DAG inspection before the server sends its final event",async t=>{
    const dir=mkdtempSync(join(tmpdir(),"ade-http-dag-"));
    const gate=Promise.withResolvers();
    let posts=0;
    const server=createServer(async(req,res)=>{
      let body="";
      for await (const bytes of req) body+=bytes;
      assert.equal(JSON.parse(body).stream,true);
      posts++;
      res.writeHead(200,{"content-type":"text/event-stream"});
      res.write(start+chunk("第一步 · 观察"));
      await gate.promise;
      res.end(chunk("，完成核验。")+end);
    });
    await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
    const core=createCore(join(dir,"store"), async()=>assert.fail("native agent"),
      async()=>[{id:"codex",available:true,status:"signed_in"}],
      async()=>({models:[],source:"none"}),undefined,undefined,{triggerScheduler:false});
    t.after(()=>{gate.resolve();core.stop();server.closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true,maxRetries:6});});
    const project=join(dir,"repo");mkdirSync(project);
    const workspace_id=core.workspaces.add(project,"sample").id;
    await core.scan();
    const rpc=(method,body)=>core.dispatch(method,body,{clientId:"desktop"});
    await rpc("adapter.save",{id:"dag-sse",name:"DAG SSE",kind,base_url:"http://127.0.0.1:"+server.address().port+"/v1",model:"review",enabled:true});
    const node={id:"inspect",title:"Check",kind:"inspect",provider:"ext:dag-sse",instruction:"Review this proposal.",depends_on:[]};
    const team={orchestration:"dag",routing:"auto",reviewPolicy:"auto",auto:true,independentReview:false,
      blueprintMode:"strict",blueprint:{nodes:[node]}};
    const {session}=await rpc("session.create",{request_id:randomUUID(),workspace_id,provider:"codex",prompt:"Evaluate",team});
    const id=session.session_id;
    const get=async()=>(await rpc("session.get",{id,if_stream:""})).session;
    const until=async predicate=>{
      for(let n=0;n<250;n++) {
        const current=await get();
        if(predicate(current)) return current;
        if(current.status==="failed") assert.fail(current.observation);
        if(current.team.phase==="planned" && current.status==="idle")
          await rpc("session.command",{id,action:"team",request_id:randomUUID(),revision:current.revision,operation:"dispatch"});
        await delay(20);
      }
      assert.fail("DAG did not advance: "+(await get()).team.phase);
    };
    const partial=await until(item=>item.team.steps.some(s=>s.preview?.includes("第一步 · 观察")));
    assert.equal(partial.team.steps.find(s=>s.preview)?.provider,"ext:dag-sse");
    assert.equal((await get()).stream_cursor,partial.stream_cursor);
    gate.resolve();
    const done=await until(item=>item.team.steps.some(s=>s.summary?.includes("完成核验")));
    assert.equal(done.team.steps.find(s=>s.summary?.includes("完成核验")).preview,undefined);
    assert.equal(posts,1);
  });

  test(kind + " cancellation, truncated streams and error frames fail without resubmitting a turn", async () => {
    for (const tail of ["", "data: malformed\n\n", data({type:"error",error:{message:"secret"}})]) {
      const events = [];
      let calls = 0;
      await assert.rejects(runCompatAdapter({kind,model:"test",base_url:"http://127.0.0.1"}, "test", signal,
        async () => { calls++; return new Response(chunk("partial") + tail); }, undefined, undefined, undefined, s => events.push(s)),
        err => err.category === "connection" && !err.message.includes("secret"));
      assert.equal(calls,1);
      assert.deepEqual(events,["partial"]);
    }
    const control = new AbortController();
    let closed = false;
    const turn = runCompatAdapter({kind,model:"test",base_url:"http://127.0.0.1"}, "test", control.signal,
      async () => new Response(new ReadableStream({start(s){s.enqueue(Buffer.from(chunk("first")));}, cancel(){closed=true;}})),
      undefined, undefined, undefined, () => control.abort());
    await assert.rejects(turn,/已取消/);
    assert.equal(closed,true);
  });
}
test("provider truncation or a blocked response cannot certify an incomplete session or DAG step",async()=>{
  const read=(body,protocol="openai_compat")=>readCompatReply(new Response(body),protocol,signal);
  for (const reason of ["length","content_filter","function_call","error","insufficient_system_resource","unknown",42]) {
    const choice={message:{content:"partial"},finish_reason:reason};
    await assert.rejects(read(oai("partial")+data({choices:[choice]})+data("[DONE]")));
    await assert.rejects(read(JSON.stringify({choices:[choice]})));
  }
  for (const reason of ["max_tokens","refusal","tool_use","error","unknown"]) {
    const meta={stop_reason:reason};
    await assert.rejects(read(ant("partial")+data({type:"message_delta",delta:meta})+data({type:"message_stop"}),"anthropic_compat"));
    await assert.rejects(read(JSON.stringify({content:[{type:"text",text:"partial"}],...meta}),"anthropic_compat"));
  }
  await assert.rejects(read(ant("partial")+data({type:"message_delta",delta:{stop_reason:"end_turn"}}),"anthropic_compat"));
  assert.equal((await read(oai("ok")+data({choices:[{finish_reason:"stop"}]}))).text,"ok");
  for (const problem of [{refusal:"private reason"},{tool_calls:[{id:"private reason"}]},{function_call:{name:"private reason"}}]) {
    const message={content:"partial",...problem};
    for (const response of [oai("partial")+data({choices:[{delta:message,finish_reason:"stop"}]})+data("[DONE]"),
      JSON.stringify({choices:[{message,finish_reason:"stop"}]})]) {
      await assert.rejects(read(response),err=>!err.message.includes("private reason"));
    }
  }
  await assert.rejects(read(oai("partial")+data({choices:[{finish_reason:"stop"}]})+oai("late")+data("[DONE]")));
  assert.equal((await read(data({choices:[{index:1,delta:{content:"other"}},{index:0,delta:{content:"first",refusal:null}}]})+data("[DONE]"))).text,"first");
  assert.equal((await read(ant("ok")+data({type:"message_delta",delta:{stop_reason:"stop_sequence"}})+
    data({type:"message_stop"}),"anthropic_compat")).text,"ok");
});

test("non-streaming JSON fallback emits once, SSE deltas and JSON are size limited", async () => {
  const events=[];
  const text = "from a compatible proxy";
  await readCompatReply(new Response(JSON.stringify({choices:[{message:{content:text}}]})), "openai_compat", signal, e=>events.push(e));
  assert.deepEqual(events,[text]);
  const large = "x".repeat(100001);
  for (const body of [oai(large), JSON.stringify({choices:[{message:{content:large}}]})])
    await assert.rejects(readCompatReply(new Response(body),"openai_compat",signal),/100,000/);
});
