import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, readdirSync, realpathSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AdapterStore } from "../dist/adapters.js";
import { taskClient } from "../dist/task-client.js";
import { withTemporaryDirectory, isolateEnvironment } from "../dist/agents/temporary-profile.js";

// The real host, CLI, Git and ACP transport run in private directories. This
// deterministic model fixture needs neither network access nor a paid account.
const fixture = String.raw`
import { createInterface } from "node:readline";
import { existsSync, appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const send = obj => process.stdout.write(JSON.stringify({jsonrpc:"2.0",...obj})+"\n");
const dir = process.cwd();
let sessionId="smoke-acp", loaded=false;
createInterface({input:process.stdin}).on("line",async line=>{
  const m=JSON.parse(line);
  const reply = result => send({id:m.id,result});
  if (m.method==="initialize") return reply({agentInfo:{name:"ADE Test",version:"1"},agentCapabilities:{loadSession:true}});
  if (m.method==="session/load") { loaded=true; sessionId=m.params.sessionId; return reply({sessionId}); }
  if (m.method==="session/new") return reply({sessionId});
  if (m.method!=="session/prompt") return reply({});
  const prompt=JSON.stringify(m.params.prompt);
  let text="OK";
  if (prompt.includes("LONG_BODY_")) {
    const expected="LONG_BODY_"+"测".repeat(11980)+"END_123456";
    if (!prompt.includes(expected) || expected.length!==12000) throw Error("long task changed");
    appendFileSync(join(process.env.HOME,"long-receipts"),"sent\n");
    text="FULL_BODY_12000";
  } else if (prompt.includes("BRANCH_WRITE")) {
    if (!existsSync(join(dir,"tracked.txt")) || existsSync(join(dir,"local.txt"))) throw Error("wrong worktree");
    appendFileSync("tracked.txt","isolated\n");
    text="WROTE_BRANCH";
  } else if (prompt.includes("TEMP_CHECK")) {
    if (!process.env.HOME?.includes("ade-turn-") || process.env.OPENAI_API_KEY) throw Error("stale profile");
    writeFileSync(join(process.env.HOME,"marker"),"disposable");
    text="TEMP_OK";
  } else if (prompt.includes("FAIL_ONCE") && !loaded) {
    return send({id:m.id,error:{code:-32001,message:"simulated interrupted turn"}});
  } else if (prompt.includes("EXPIRED_THREAD")) {
    if (loaded || !prompt.includes("避免重复执行")) return send({id:m.id,error:{code:-32001,message:"expired thread"}});
    text="FRESH_CONTEXT_OK";
  } else if (prompt.includes("SLOW_CALL")) {
    for (let i=0;i<600 && !existsSync(join(process.env.HOME,"finish-slow"));i++)
      await new Promise(r=>setTimeout(r,100));
    if (!existsSync(join(process.env.HOME,"finish-slow"))) throw Error("test signal timed out");
    text="FINISHED_SLOW_CALL";
  } else if (loaded) text="RESUMED";
  send({method:"session/update",params:{sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
  reply({usage:{inputTokens:2,outputTokens:1},stopReason:"end_turn"});
});
`;
const {values:{app,runtime}} = parseArgs({options:{app:{type:"string"},runtime:{type:"string"}}});
const cli = app ? resolve(app,"scripts","ade-cli.mjs") : fileURLToPath(new URL("ade-cli.mjs",import.meta.url));
// The desktop runtime runs the host/client in Node mode. The independent
// ACP fixture is a normal Node program, never the desktop app as an agent.
const runner = runtime ? resolve(runtime) : process.execPath;
assert.ok(existsSync(cli),"missing ADE CLI");
assert.ok(existsSync(runner),"missing CLI runtime");
const git = (cwd,...args) => execFileSync("git",args,{cwd,encoding:"utf8",windowsHide:true}).trim();
const nodeArgs = ["--experimental-sqlite",cli];
const call = promisify(execFile);
const step = label => console.log("PASS",label);
const answer = result => result.session.events.findLast(e=>e.kind==="assistant")?.text;

await withTemporaryDirectory(async root=>{
  const project=join(root,"demo"), store=join(root,"host"), profile=join(root,"client"), agent=join(root,"fixture.mjs");
  for (const dir of [project,store,profile]) mkdirSync(dir);
  git(project,"init","-q","-b","main");
  git(project,"config","core.autocrlf","false");
  writeFileSync(join(project,"tracked.txt"),"original\n");
  writeFileSync(join(project,"server.cjs"),"require('http').createServer((req,res)=>res.end('ready')).listen(Number(process.env.PORT),process.env.HOST);");
  writeFileSync(join(project,"ade.json"),JSON.stringify({version:1,environment:{services:[{name:"web",entry:"server.cjs"}]}}));
  git(project,"add","tracked.txt","server.cjs","ade.json");
  git(project,"-c","user.name=ADE","-c","user.email=test@example.invalid","commit","-qm","start");
  writeFileSync(join(project,"local.txt"),"uncommitted");
  writeFileSync(agent,fixture);
  const adapters = new AdapterStore(store);
  adapters.saveAdapter({id:"smoke-acp",name:"ADE Test",enabled:true,kind:"acp",command:process.execPath,args:[agent]});
  const env = {...process.env};
  isolateEnvironment(env,root);
  if (runtime) env.ELECTRON_RUN_AS_NODE="1";
  Object.assign(env,{OPENAI_API_KEY:"fixture-never-copy",
    MY_MATE_CODEX_BIN:join(root,"absent-codex"), MY_MATE_CLAUDE_CODE_EXECUTABLE:join(root,"absent-claude"),
    MY_MATE_GEMINI_BIN:join(root,"absent-gemini"),MY_MATE_ANTIGRAVITY_BIN:join(root,"absent-antigravity")});
  const start = async (access,environment=false)=>{
    const child = spawn(runner,[...nodeArgs,"serve","--json","--store",store,"--port","0","--host","127.0.0.1","--workspace",project,"--access",access,...(environment?["--cooperation-env","start"]:[])],
      {cwd:root,env,windowsHide:true,stdio:["ignore","pipe","pipe"]});
    const exited = once(child,"exit");
    let errors="";
    child.stderr.on("data",chunk=>{errors=(errors+chunk).slice(-1000);});
    const lines=createInterface({input:child.stdout});
    const stop = async()=>{
      lines.close();
      if (child.exitCode===null && !child.signalCode) child.kill("SIGTERM");
      await exited;
    };
    try {
      const hello = await Promise.race([
        once(lines,"line",{signal:AbortSignal.timeout(45000)}).then(([line])=>JSON.parse(line)),
        exited.then(()=>{throw Error("Host exited early. "+errors);}),
      ]);
      assert.equal(new URL(hello.url).hostname,"127.0.0.1");
      const run = async(args,expected=0)=>{
        let output,code=0;
        try {
          output = (await call(runner,[...nodeArgs,...args,"--store",profile,"--url",hello.url,"--json"],
            {cwd:root,windowsHide:true,timeout:60000,env})).stdout;
        } catch (error) {
          code = error.code;
          output = error.stdout?.trim() || error.stderr?.trim().split(/\r?\n/).at(-1);
        }
        assert.equal(code,expected,"Unexpected exit for "+args[0]+". "+String(output).slice(0,800));
        assert.doesNotMatch(output,/ade_phone=|fixture-never-copy|X-CSRF-Token/i);
        return JSON.parse(output);
      };
      const pair = async()=>{
        const proc=spawn(runner,[...nodeArgs,"pair","--store",profile,"--url",hello.url,"--json"],
          {cwd:root,env,windowsHide:true,stdio:"pipe",timeout:20000});
        let response="",err="";
        proc.stdout.on("data",b=>response+=b);
        proc.stderr.on("data",b=>err+=b);
        proc.stdin.end(hello.code+"\n");
        const [code]=await once(proc,"close");
        assert.equal(code,0,err.slice(-400));
        assert.equal(JSON.parse(response).paired,true);
        assert.ok(!response.includes(hello.code));
      };
      const fromPipe=async(args,body,expected)=>{
        const proc=spawn(runner,[...nodeArgs,...args,"--store",profile,"--url",hello.url,"--json"],
          {cwd:root,env,windowsHide:true,stdio:"pipe",timeout:60000});
        let output="",err="";
        proc.stdout.setEncoding("utf8").on("data",s=>output+=s);
        proc.stderr.setEncoding("utf8").on("data",s=>err+=s);
        proc.stdin.end(body);
        const [code]=await once(proc,"close");
        assert.equal(code,expected,(err || output).slice(-500));
        return output ? JSON.parse(output) : null;
      };
      return {run,pair,stop,fromPipe,client:taskClient(profile,hello.url)};
    } catch (e) { await stop(); throw e; }
  };
  const task = ["--project","demo","--agent","ext:smoke-acp"];
  let id, approval;
  const host = await start("shell");
  try {
    const {run,pair}=host;
    await run(["ls"],1);
    await pair();
    const projects=await run(["projects"]);
    assert.equal(projects.items.length,1);
    const agents=await run(["agents"]);
    assert.equal(agents.items.find(a=>a.id==="ext:smoke-acp").available,true);
    step("loopback host, pairing via stdin, projects and agents");
    const request=randomUUID();
    const args=["run","BRANCH_WRITE",...task,"--branch","test/smoke","--request-id",request,"--wait"];
    const initial=await run(args);
    id=initial.session.session_id;
    assert.equal(answer(initial),"WROTE_BRANCH");
    assert.notEqual(initial.session.workspace_id,projects.items[0].id);
    assert.equal(git(project,"branch","--show-current"),"main");
    assert.equal(readFileSync(join(project,"tracked.txt"),"utf8"),"original\n");
    const folder=readdirSync(root).find(x=>x.startsWith("ade-test-smoke-"));
    assert.ok(folder);
    const checkout = realpathSync.native(join(root,folder));
    assert.equal(git(checkout,"branch","--show-current"),"test/smoke");
    assert.equal(existsSync(join(checkout,"local.txt")),false);
    assert.equal((await run(args)).session.session_id,id);
    assert.equal((await run(["receipt",request])).session_id,id);
    assert.equal((await run(["ls"])).items.length,1);
    assert.equal((await run(["show",id])).session.turns,1);
    assert.equal(readFileSync(join(checkout,"tracked.txt"),"utf8").replaceAll("\r",""),"original\nisolated\n");
    const diff = await run(["diff",id,"tracked.txt"]);
    const inventory = await run(["diff",id,"--since-start"]);
    assert.deepEqual(inventory.entries.map(e=>e.path),["tracked.txt"]);
    assert.equal(inventory.preview_token,undefined);
    assert.equal(diff.branch,"test/smoke");
    assert.match(diff.diffs[0].diff,/\+isolated/);
    step("one-step worktree execution, duplicate receipt, ls, show and real Git diff");
    const delivery=randomUUID();
    const sent=await run(["send",id,"FOLLOW_UP","--request-id",delivery,"--wait"]);
    assert.equal(answer(sent),"RESUMED");
    assert.equal((await run(["receipt",delivery,id])).accepted,true);
    assert.equal((await run(["wait",id,"--timeout","5"])).session.turns,2);
    await run(["send",id,"OUTDATED","--revision","0"],1);
    step("second CLI process continued the ACP thread and rejected stale revision");
    const failed=await run(["run","FAIL_ONCE",...task,"--wait"],2);
    assert.equal(failed.session.status,"failed");
    const failedId=failed.session.session_id;
    const resumed=await run(["resume",failedId,"--wait"]);
    assert.equal(resumed.session.status,"idle");
    assert.equal(resumed.session.turns,2);
    await run(["resume",failedId],1);
    step("failed run, explicit recovery and duplicate recovery refusal");
    const expired=await run(["run","EXPIRED_THREAD",...task,"--wait"],2);
    const fresh=await run(["resume",expired.session.session_id,"--fresh","--wait"]);
    assert.equal(answer(fresh),"FRESH_CONTEXT_OK");
    assert.equal(fresh.session.session_id,expired.session.session_id);
    step("fresh recovery of an expired native thread in the original ADE task");
    const temporary=await run(["run","TEMP_CHECK","--agent","ext:smoke-acp","--temporary","--wait"]);
    assert.equal(answer(temporary),"TEMP_OK");
    assert.equal(temporary.session.native_bound,false);
    step("fresh ACP home and credential isolation");
    const slow=await run(["run","SLOW_CALL","--agent","ext:smoke-acp","--wait","--timeout","1"],124);
    assert.equal(slow.timed_out,true);
    const file=join(store,"sessions",slow.session.session_id+".json");
    const active=readFileSync(file,"utf8");
    assert.equal(JSON.parse(active).status,"running");
    const local = await call(runner,[...nodeArgs,"status","--store",store,"--json"],{cwd:root,env,windowsHide:true});
    assert.equal(JSON.parse(local.stdout).sessions,5);
    assert.equal(readFileSync(file,"utf8"),active);
    const live=await run(["status"]);
    assert.equal(live.build.status,"current");
    assert.equal(live.build.source_fingerprint,JSON.parse(local.stdout).build.source_fingerprint);
    assert.equal(live.agent_slots.running,1);
    assert.ok(live.capabilities.includes("branch_task"));
    step("local inspection preserves in-flight work and paired status identifies the running build");
    writeFileSync(join(env.HOME,"finish-slow"),"ok");
    assert.equal(answer(await run(["wait",slow.session.session_id])),"FINISHED_SLOW_CALL");
    step("client wait timeout leaves server work running");
    // Create the strict DAG through the same paired RPC used by the editor.
    // Every subsequent operation uses a different process and the public CLI.
    await host.client.connect();
    const agent={provider:"ext:smoke-acp"};
    const inspect=(id,depends_on=[],review_after=false)=>({
      id,name:id,kind:"inspect",instruction:"Check "+id,depends_on,review_after,...agent,
    });
    const {session}=await host.client.rpc("session.create",{
      request_id:randomUUID(),workspace_id:projects.items[0].id,prompt:"CHECK_APPROVAL_FLOW",...agent,
      team:{orchestration:"dag",agents:[agent],writer:agent,auto:true,independentReview:false,reviewPolicy:"key",
        blueprintMode:"strict",blueprint:{nodes:[inspect("gate",[],true),inspect("next",["gate"])]}},
    });
    approval=(await run(["wait",session.session_id],3)).session;
    assert.equal(approval.team.phase,"awaiting_review");
    assert.equal(approval.team.reviewId,"r1-task-gate");
    assert.equal(approval.team.spent.calls,1);
    step("live DAG reached the expected human approval and wait returned 3");
    assert.equal((await run(["unpair"])).paired,false);
    await run(["ls"],1);
  } finally { await host.stop(); }
  const second = await start("read");
  try {
    await second.pair();
    const original=await second.run(["show",id]);
    assert.equal(original.session.turns,2);
    assert.equal(answer(original),"RESUMED");
    await second.run(["run","BRANCH_WRITE",...task,"--branch","test/denied"],1);
    await second.run(["run","BRANCH_WRITE",...task],1);
    await second.run(["diff",id],1);
    assert.equal((await second.run(["diff",id,"--since-start"])).total,1);
    const after=(await second.run(["wait",approval.session_id],3)).session;
    assert.equal(after.team.reviewId,approval.team.reviewId);
    assert.equal(after.revision,approval.revision);
    const denied=await second.run(["approve",after.session_id,after.team.reviewId,"--revision",String(after.revision)],1);
    assert.equal(denied.status,403);
    assert.doesNotMatch(git(project,"branch","--list"),/denied/);
    await second.run(["unpair"]);
    step("real host restart retained history; read-only host blocked writes, Git and branch creation");
  } finally { await second.stop(); }
  const last=await start("shell",true);
  try {
    await last.pair();
    const sid=approval.session_id, gate=approval.team.reviewId;
    const approved=randomUUID();
    await last.run(["approve",sid,gate,"--revision",String(approval.revision-1)],1);
    const args=["approve",sid,gate,"--revision",String(approval.revision),"--request-id",approved,"--wait"];
    const complete=(await last.run(args)).session;
    assert.ok(["accepted","ready"].includes(complete.team.phase),complete.team.phase);
    assert.equal(complete.team.spent.calls,2);
    assert.equal((await last.run(["receipt",approved,sid])).accepted,true);
    await last.run(args,1);
    assert.equal((await last.run(["show",sid])).session.team.spent.calls,2);
    step("durable approval survived two restarts; read-only, stale and repeated approvals never replayed work");
    const longText="LONG_BODY_"+"测".repeat(11980)+"END_123456";
    const longArgs=["run","-",...task,"--request-id",randomUUID(),"--wait"];
    assert.equal(answer(await last.fromPipe(longArgs,longText,0)),"FULL_BODY_12000");
    assert.equal(answer(await last.fromPipe(longArgs,longText,0)),"FULL_BODY_12000");
    await last.fromPipe(["run","-",...task],"测".repeat(24001),1);
    assert.equal(readFileSync(join(env.HOME,"long-receipts"),"utf8"),"sent\n");
    step("12,000-character UTF-8 stdin delivered once to ACP, duplicate suppressed, 24,001 rejected");
    await last.client.connect();
    const {items}=await last.run(["projects"]);
    const workspace_id=items.find(p=>p.name==="demo").id;
    const base=await last.client.rpc("session.cooperation",{operation:"base",workspace_id,provider:"ext:smoke-acp"});
    assert.deepEqual(base.environments,["start"]);
    const request={workspace_id,provider:"ext:smoke-acp",request_id:randomUUID(),prompt:"BRANCH_WRITE",
      branch_task:{name:"ade-team-123456abcdef-1",environment:"start",confirmed:true,revision:base.revision}};
    await assert.rejects(last.client.rpc("session.create",{...request,branch_task:{...request.branch_task,environment:"install"}}),{status:403});
    const started=await last.client.rpc("session.create",request,90000);
    const worker=await last.run(["wait",started.session.session_id]);
    assert.equal(answer(worker),"WROTE_BRANCH");
    const check=await last.client.rpc("session.cooperation",{operation:"result",id:worker.session.session_id,
      workspace_id,head:base.head,branch:request.branch_task.name,environment:"start",revision:worker.session.revision,request_id:request.request_id});
    assert.equal(check.files.length,1);
    assert.equal(check.files[0].path,"tracked.txt");
    await last.run(["unpair"]);
    step("headless --cooperation-env start ran a real prepared worktree and rejected installation escalation");
  } finally { await last.stop(); }
});
console.log("PASS ADE task CLI smoke (isolated host, real processes, deterministic ACP fixture)");
