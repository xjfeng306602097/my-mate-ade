import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { linkedDocument } from "../web/preview.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { checkTurnOptions } from "../dist/agents/harness.js";

const catalog = {
  codex: ["gpt-5.4", "gpt-5.3-codex"],
  claude: ["sonnet", "opus"],
  antigravity: ["gemini-3-pro", "gemini-3-flash"],
};
const lead = { provider: "codex", model: "gpt-5.4" };
const auto = { orchestration: "dag", routing: "auto", confirmPlan: false, reviewPolicy:"auto", independentReview:true };
const criteria = [{ id: "preview", title: "手机可预览图片" }];
const reviewer = { provider: "claude", model: "opus", reason: "独立核对交付物" };
const passed = { checks: [{ id: "preview", status: "passed", evidence: "已验证项目内的图片引用" }] };
const task = (id, agent, model, kind = "write", depends_on = []) => ({
  id, name: id, instruction: "处理 " + id, agent, model, kind, depends_on, reason: "按任务选择 " + id,
});
const single = () => ({ criteria, nodes: [task("patch", "codex", "gpt-5.3-codex")], reviewer });
const route = ({ provider, model }) => [provider, model];

// Exercise the real catalog cache, session store and DAG scheduler. No native CLI is used.
async function setup(t, unavailableCatalog, access) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-team-auto-")));
  const project = join(root, "project");
  mkdirSync(project);
  const calls = [], queries = [];
  const run = turn => {
    const { promise, resolve } = Promise.withResolvers();
    calls.push({
      ...turn,
      async finish(value) {
        resolve({ text: typeof value === "string" ? value : JSON.stringify(value),
          threadId: turn.threadId ?? randomUUID(), inputTokens: 5, outputTokens: 3 });
        await settle();
      },
    });
    return promise;
  };
  const roster = async () => [
    ...Object.keys(catalog).map(id => ({ id, status: "signed_in", available: true, identity: "PRIVATE_ACCOUNT" })),
    { id: "gemini", status: "not_installed", available: false },
  ];
  const query = async provider => {
    queries.push(provider);
    if (provider === unavailableCatalog) throw new Error("PRIVATE_CATALOG_ERROR");
    return { source: "cli", models: catalog[provider].map(id => ({ id, name: id, usage: "PRIVATE_USAGE" })) };
  };
  const core = createCore(join(root, "data"), run, roster, query);
  t.after(() => {
    core.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await core.scan();
  const workspace_id = core.workspaces.add(project).id;
  const rpc = (...args) => core.dispatch(...args);
  let id;
  async function create(fields = {}) {
    const { session } = await rpc("session.create", {
      ...lead, workspace_id, prompt: "修复手机预览", request_id: randomUUID(), team: auto, ...fields,
    },access);
    id = session.session_id;
    await settle();
    return session;
  }
  const get = async () => (await rpc("session.get", { id })).session;
  async function command(operation, fields = {}, client = access) {
    const { session } = await rpc("session.command", {
      id, action: "team", operation, request_id: randomUUID(), revision: (await get()).revision, ...fields,
    },client);
    await settle();
    return session;
  }
  return { calls, queries, rpc, create, get, command, project };
}

const humanPlan = () => ({criteria,reviewer,nodes:[
  task("design","codex","gpt-5.4","inspect"),
  task("code","antigravity","gemini-3-pro","write",["design"]),
]});
test("Full access starts two independent Antigravity writers after approval, merges them, and previews their joint page",async t=>{
  const access={clientId:"desktop",canElevate:()=>true,confirmFull:async()=>true};
  const app=await setup(t,undefined,access);
  const {session_id:id}=await app.create({mode:"full",team:{...auto,parallelWrites:true,reviewPolicy:"key"}});
  const plan=humanPlan();
  plan.nodes[0].review_after=true;
  plan.nodes.push(task("js","antigravity","gemini-3-pro","write",["design"]),
    {...task("assemble","antigravity","gemini-3-pro","write",["code","js"]),review_after:true});
  await app.calls[0].finish(plan);
  const design=app.calls[1];
  const path="demo/index.html";
  const page="[页面](demo/index.html)";
  await design.finish("将在下一步生成 "+page);
  const preview=(node,fields={})=>app.rpc("artifact.preview",{id,team_step:node.nodeId,...fields});
  assert.deepEqual(await preview(design,{probe:true}),{missing:[path]});
  assert.deepEqual(await preview(design,{path,reviewMode:true}),{missing:true});
  assert.equal(app.calls.length,2);
  await app.command("approve_step",{node_id:design.nodeId});
  const until=async n=>{
    for(let i=0;i<300 && app.calls.length<n;i++) await new Promise(done=>setTimeout(done,15));
    assert.equal(app.calls.length,n,JSON.stringify((await app.get()).team.error));
  };
  await until(4);
  const [a,b]=app.calls.slice(2);
  assert.notEqual(a.workspacePath,b.workspacePath);
  for(const call of [a,b]){
    assert.equal(call.provider,"antigravity");
    assert.equal(call.mode,"full");
    assert.notEqual(call.workspacePath,app.project);
    checkTurnOptions(call);
    mkdirSync(join(call.workspacePath,"demo"));
  }
  writeFileSync(join(a.workspacePath,path),'<link rel="stylesheet" href="./styles.css"><script src="./dashboard.js" defer></script><script src="hidden.js"></script><body>ok</body>');
  writeFileSync(join(a.workspacePath,"demo/styles.css"),"body{color:blue}");
  writeFileSync(join(a.workspacePath,"demo/hidden.js"),"uncited");
  writeFileSync(join(b.workspacePath,"demo/dashboard.js"),"init()");
  await a.finish(page+" [css](demo/styles.css)");
  assert.equal(existsSync(join(app.project,path)),false);
  assert.ok((await app.get()).team.steps.find(s=>s.id===a.nodeId).awaitingMerge);
  await b.finish("[js](demo/dashboard.js)");
  await until(5);
  const assemble=app.calls[4];
  assert.equal(assemble.workspacePath,app.project);
  assert.ok(existsSync(join(app.project,path)));
  await assemble.finish(page);
  // Serial checkout diff capture can outlive the model's final response.
  for(let i=0;i<300 && (await app.get()).team.phase==="implementing";i++)
    await new Promise(done=>setTimeout(done,15));
  const held = (await app.get()).team;
  assert.equal(held.phase,"awaiting_review");
  assert.equal(held.steps.find(s=>s.id===assemble.nodeId).attempts.at(-1).checkpoint.stage,"completed");
  assert.equal(held.steps.find(s=>s.id===a.nodeId).changes.source,"copy");
  assert.doesNotMatch(JSON.stringify(held),/uncited|body\{color:blue\}/);
  const diff=await app.rpc("node.changes",{id,node_id:a.nodeId},{checkRead:()=>{}});
  assert.ok(diff.changes.entries.some(e=>e.path==="demo/styles.css" && e.diff.includes("body{color:blue}")));
  assert.deepEqual(await preview(design,{probe:true}),{missing:[]});
  const file=await preview(assemble,{path,reviewMode:true});
  assert.deepEqual(file.assets.map(a=>a.name).sort(),["dashboard.js","styles.css"]);
  const html=linkedDocument(file.content,file.assets);
  assert.ok(html.includes("<style>body{color:blue}</style>"));
  assert.ok(html.includes("ok<script>init()</script></body>"));
  assert.ok(!html.includes("uncited"));
});

for (const reassign of [false,true]) test("paired phone without shell can " +
  (reassign ? "reassign a failed Claude verdict" : "retry a failed Claude verdict") +
  " without inheriting desktop Full access", async t=>{
  const desktop={clientId:"desktop",canElevate:()=>true,confirmFull:async()=>"remember"};
  const phone={clientId:"mobile:paired",canElevate:()=>false,confirmFull:async()=>assert.fail("Unnecessary elevation")};
  const app=await setup(t,undefined,desktop);
  const session=await app.create({mode:"full",team:{...auto,reviewPolicy:"key"}});
  const plan=single();
  plan.nodes[0].review_after=true;
  await app.calls[0].finish(plan);
  assert.equal(app.calls[1].mode,"full");
  await app.calls[1].finish("done");
  const waiting=await app.get();
  assert.equal(waiting.review_only_action,undefined);
  await app.command("approve_step",{node_id:waiting.team.reviewId});
  await app.calls[2].finish("invalid verdict");
  const blocked=await app.get();
  assert.equal(blocked.team.phase,"blocked");
  assert.equal(blocked.review_only_action,"retry");
  const fields=reassign ? {reviewer:lead} : {};
  await assert.rejects(app.command("retry",fields,{}),{status:403});
  const retry=await app.command("retry",fields,phone);
  assert.equal(retry.team.fullAccess,true);
  assert.equal(retry.review_only_action,"steer");
  const worker=app.calls[3];
  assert.equal(worker.nodeId,app.calls[2].nodeId);
  assert.equal(worker.provider,reassign?"codex":"claude");
  assert.equal(worker.mode,reassign?"read-only":"plan");
  assert.equal(worker.allowElevated,undefined);
  checkTurnOptions(worker);
  await worker.finish(passed);
  const ready=await app.get();
  assert.equal(ready.team.phase,"ready");
  assert.equal(ready.review_only_action,"retry");
  assert.equal(ready.team.steps[1].attempts.length,1);
  assert.equal(app.calls.length,4);
  await assert.rejects(app.command("followup",{node_id:app.calls[1].nodeId,prompt:"write",
    review_only_action:"followup",confirm_full:true},phone),{status:403});
  assert.equal(app.calls.length,4);
  assert.equal((await app.rpc("harness.options",{provider:"codex",workspace_id:session.workspace_id},phone))
    .remembered_full,undefined);
});

test("a phone challenges a completed report using a writer's model, without its thread, grant or automatic repair",async t=>{
  const desktop={clientId:"desktop",canElevate:()=>true,confirmFull:async()=>true};
  const phone={clientId:"mobile:paired",canElevate:()=>false};
  const app=await setup(t,undefined,desktop);
  await app.create({mode:"full",team:{...auto,auto:true}});
  await app.calls[0].finish(single());
  const writer=app.calls[1];
  await writer.finish("已交付");
  const report=app.calls[2];
  await report.finish({checks:[{id:"preview",status:"blocked",evidence:"原始截图缺失"}]});
  const blocked=await app.get();
  assert.equal(blocked.team.phase,"needs_fix");
  assert.equal(blocked.review_only_action,"retry");
  const source={provider:"codex",from_node_id:writer.nodeId};
  for (const reviewer of [{...source,provider:"claude"},{...source,model:"gpt-5.4"},
    {...source,from_node_id:report.nodeId},{...source,from_node_id:"r0-task-patch"}]) {
    await assert.rejects(app.command("retry",{reviewer},phone),{status:400});
  }
  await assert.rejects(app.command("resolve_check",{node_id:writer.nodeId,criterion_id:"preview",
    review_only_action:"resolve_check"},phone),{status:403});
  await app.command("retry",{reviewer:source,prompt:"对照页面尺寸"},phone);
  const retry=app.calls[3];
  assert.equal(retry.nodeId,report.nodeId);
  assert.deepEqual(route(retry),route(writer));
  assert.equal(retry.mode,"read-only");
  assert.equal(retry.allowElevated,undefined);
  assert.equal(retry.threadId,null);
  assert.match(retry.prompt,/原始截图缺失/);
  assert.match(retry.prompt,/对照页面尺寸/);
  await retry.finish({checks:[{id:"preview",status:"failed",evidence:"宽度过大",node_id:writer.nodeId}]});
  const failed=(await app.get()).team;
  assert.equal(failed.phase,"needs_fix");
  assert.equal(failed.steps.at(-1).reviewSourceId,writer.nodeId);
  assert.match(failed.steps.at(-1).attempts[0].verdict,/原始截图缺失/);
  assert.equal(app.calls.length,4);
  await app.command("retry",{reviewer:lead},phone);
  await app.calls[4].finish(passed);
  const ready=await app.get();
  assert.equal(ready.team.phase,"ready");
  assert.equal(ready.team.criteria[0].node_id,undefined);
  assert.equal(ready.team.steps.at(-1).reviewSourceId,undefined);
  await app.command("retry",{reviewer:source},phone);
  await app.calls[5].finish(passed);
  assert.equal(app.calls.filter(c=>c.nodeId===writer.nodeId).length,1);
  await app.command("accept");
  await assert.rejects(app.command("retry",{reviewer:source}),{status:409});
});

test("routing an unverified check reopens its selected branch and approval gate, then uses a separate verifier",async t=>{
  const app=await setup(t);
  await app.create({team:{...auto,reviewPolicy:"key"}});
  await app.calls[0].finish({criteria,reviewer,nodes:[
    {...task("patch","codex","gpt-5.3-codex"),review_after:true},
    task("sibling","antigravity","gemini-3-pro"),
    task("integration","antigravity","gemini-3-pro","write",["patch"]),
  ]});
  const node_id=app.calls[1].nodeId;
  await app.calls[1].finish("手机预览初稿");
  await app.command("approve_step",{node_id});
  await app.calls[2].finish("独立任务");
  await app.calls[3].finish("集成");
  await app.calls[4].finish({checks:[{id:"preview",status:"unverified",evidence:"缺少竖屏对照"}]});
  const routeCheck={node_id,criterion_id:"preview",prompt:"补充窄屏截图",
    reviewer:{provider:"codex",from_node_id:node_id}};
  for (const invalid of [{criterion_id:"unknown"},{node_id:app.calls[4].nodeId},{node_id:"r0-task-patch"}])
    await assert.rejects(app.command("resolve_check",{...routeCheck,...invalid}),{status:409});
  await app.command("resolve_check",routeCheck);
  const correction=app.calls[5];
  assert.equal(correction.nodeId,node_id);
  assert.ok(correction.threadId);
  assert.match(correction.prompt,/缺少竖屏对照/);
  assert.match(correction.prompt,/补充窄屏截图/);
  await correction.finish("竖屏素材已更新");
  const held=(await app.get()).team;
  assert.equal(held.phase,"awaiting_review");
  assert.equal(held.reviewId,node_id);
  assert.equal(held.steps.find(s=>s.id===node_id).assignedCheck.status,"unverified");
  assert.equal(app.calls.length,6);
  await app.command("return_step",{node_id,prompt:"再核对 360px"});
  assert.match(app.calls[6].prompt,/缺少竖屏对照/);
  await app.calls[6].finish("360px 已核对");
  await app.command("approve_step",{node_id});
  assert.equal(app.calls[7].nodeId,app.calls[3].nodeId);
  await app.calls[7].finish("重新集成");
  const verify=app.calls[8];
  assert.equal(verify.nodeId,app.calls[4].nodeId);
  assert.deepEqual(route(verify),route(app.calls[1]));
  assert.equal(verify.mode,"read-only");
  assert.equal(verify.threadId,null);
  assert.match(verify.prompt,/缺少竖屏对照/);
  await verify.finish(passed);
  const done=(await app.get()).team;
  assert.equal(done.phase,"ready");
  assert.equal(done.round,1);
  assert.equal(done.steps.find(s=>s.id===app.calls[2].nodeId).attempts.length,1);
  assert.match(done.steps.at(-1).attempts[0].verdict,/缺少竖屏对照/);
  await assert.rejects(app.command("resolve_check",routeCheck),{status:409});
});

test("resuming a paused verdict is read-only, but retries with pending work or automatic repairs still require a grant",async t=>{
  const desktop={clientId:"desktop",canElevate:()=>true,confirmFull:async()=>true};
  const phone={clientId:"mobile:paired",canElevate:()=>false};
  const app=await setup(t,undefined,desktop);
  await app.create({mode:"full"});
  await app.calls[0].finish(single());
  await app.command("pause");
  assert.equal((await app.get()).review_only_action,undefined);
  await assert.rejects(app.command("resume",{review_only_action:"resume"},phone),{status:403});
  await app.calls[1].finish("interrupted");
  await app.command("resume");
  await app.calls[2].finish("done");
  await app.command("pause");
  await app.calls[3].finish("interrupted");
  assert.equal((await app.get()).review_only_action,"resume");
  await app.command("assign_reviewer",{node_id:app.calls[3].nodeId,reviewer:lead},phone);
  await app.command("resume",{},phone);
  assert.equal(app.calls[4].mode,"read-only");
  await app.calls[4].finish(passed);
  assert.equal((await app.get()).team.phase,"ready");
  await app.create({mode:"full",team:{...auto,auto:true}});
  await app.calls[5].finish(single());
  await app.calls[6].finish("done");
  await app.calls[7].finish("bad");
  assert.equal((await app.get()).review_only_action,undefined);
  await assert.rejects(app.command("retry",{reviewer:lead,review_only_action:"retry",confirm_full:true},phone),{status:403});
  assert.equal(app.calls.length,8);
});

test("retry of a failed verifier can follow local Claude settings without replaying the work",async t=>{
  const app=await setup(t);
  await app.create();
  await app.calls[0].finish(single());
  await app.calls[1].finish("done");
  await assert.rejects(app.command("retry",{reviewer:{provider:"claude"}}));
  app.calls[2].onModel("claude-opus-5-5");
  await app.calls[2].finish("bad");
  assert.equal((await app.get()).team.phase,"blocked");
  await app.command("retry",{reviewer:{provider:"claude"}});
  const retry=app.calls[3];
  assert.equal(retry.nodeId,app.calls[2].nodeId);
  assert.equal(retry.provider,"claude");
  assert.equal(retry.model,undefined);
  assert.ok(!retry.threadId);
  retry.onModel("deepseek-flash");
  await retry.finish(passed);
  const {team}=await app.get();
  assert.equal(team.phase,"ready");
  assert.equal(app.calls.length,4);
  assert.deepEqual(team.steps.find(s=>s.kind==="review").attempts.map(a=>a.reportedModel),
    ["claude-opus-5-5","deepseek-flash"]);
});

test("failed Claude review can be reassigned to Codex without a writer replay or a stale Claude thread",async t=>{
  const app=await setup(t);
  await app.create();
  await app.calls[0].finish(single());
  await app.calls[1].finish("done");
  const old=app.calls[2];
  old.onModel("claude-opus-5-5");
  await old.finish("incomplete");
  await assert.rejects(app.command("retry",{reviewer:{provider:"gemini"}}));
  await assert.rejects(app.command("retry",{reviewer:{...lead,mode:"full"}}));
  await app.command("retry",{reviewer:lead});
  const next=app.calls[3];
  assert.equal(next.nodeId,old.nodeId);
  assert.equal(next.mode,"read-only");
  assert.deepEqual(route(next),route(lead));
  assert.equal(next.threadId,null);
  await next.finish(passed);
  const {team}=await app.get();
  assert.equal(team.phase,"ready");
  assert.equal(app.calls.length,4);
  assert.deepEqual(team.steps.at(-1).attempts.map(a=>a.provider),["claude","codex"]);
});

test("reassigning the pending reviewer cannot approve a human checkpoint or replace the wrong step",async t=>{
  const app=await setup(t);
  await app.create({team:{...auto,reviewPolicy:"key"}});
  const plan=single();
  plan.nodes[0].review_after=true;
  await app.calls[0].finish(plan);
  await app.calls[1].finish("done");
  const {team}=await app.get();
  const node_id=team.steps.at(-1).id;
  await assert.rejects(app.command("assign_reviewer",{node_id:team.reviewId,reviewer:lead}));
  await app.command("assign_reviewer",{node_id,reviewer:lead});
  const after=(await app.get()).team;
  assert.equal(after.phase,"awaiting_review");
  assert.equal(after.reviewId,team.reviewId);
  assert.deepEqual(after.reviewer,lead);
  assert.equal(app.calls.length,2);
  await app.command("approve_step",{node_id:team.reviewId});
  assert.deepEqual(route(app.calls[2]),route(lead));
  await assert.rejects(app.command("assign_reviewer",{node_id,reviewer:lead}));
  await app.calls[2].finish(passed);
  assert.equal((await app.get()).team.phase,"ready");
});

test("Full access is delegated only to capable writers, scoped to the project and client", async t => {
  const confirmed = [];
  const access = {clientId:"desktop", canElevate:()=>true, confirmFull:async (...args)=>{ confirmed.push(args);return true; }};
  const app = await setup(t,undefined,access);
  await assert.rejects(app.create({mode:"full", team:{...auto,isolate:true}}));
  await assert.rejects(app.create({team:{...auto,fullAccess:true}}));
  const first = await app.create({mode:"full",team:{...auto,confirmPlan:true}});
  assert.equal(first.team.fullAccess,true);
  assert.equal(app.calls[0].mode,"read-only");
  const plan = humanPlan();
  plan.nodes.push(task("also","claude","sonnet","write",["code"]));
  await app.calls[0].finish(plan);
  const current = await app.get();
  await assert.rejects(app.rpc("session.command",{id:current.session_id,revision:current.revision,
    request_id:randomUUID(),action:"team",operation:"dispatch"},{clientId:"other"}),/完全访问/);
  await app.command("dispatch");
  assert.equal(app.calls[1].mode,"read-only");
  await app.calls[1].finish("inspect");
  for (let i = 2; i <= 3; i++) {
    const worker = app.calls[i];
    assert.equal(worker.provider,i===2?"antigravity":"claude");
    assert.equal(worker.mode,"full");
    assert.equal(worker.allowElevated,true);
    assert.equal(worker.workspacePath,app.project);
    assert.equal(worker.threadId,null);
    checkTurnOptions(worker);
    assert.throws(()=>checkTurnOptions(Object.fromEntries(Object.entries(worker))),/完全访问/);
    assert.throws(()=>checkTurnOptions({...worker,threadId:randomUUID()}),/完全访问/);
    await worker.finish("worked");
  }
  assert.equal(app.calls[4].mode,"plan");
  assert.equal(app.calls[4].allowElevated,undefined);
  await app.calls[4].finish(passed);
  assert.equal((await app.get()).team.phase,"ready");
  assert.deepEqual(confirmed.map(a=>a.slice(1)),[["codex",true]]);
});

test("Antigravity rechecks the live team grant without queuing routine tool approvals", async t => {
  const access = {clientId:"desktop", canElevate:()=>true, confirmFull:async()=>true};
  const app = await setup(t,undefined,access);
  await app.create({mode:"full"});
  await app.calls[0].finish(humanPlan());
  await app.calls[1].finish("inspected");
  const worker = app.calls[2];
  const ask = (kind, title = "README.md", signal = worker.signal) => worker.askPermission({kind,title},signal);
  const pending = async () => (await app.rpc("overview")).permissions;
  for (const kind of ["read","search","list","write","edit","execute"]) {
    const decision = ask(kind);
    assert.deepEqual(await pending(), []);
    assert.equal(await decision,true);
  }
  assert.equal(await ask("execute","  "),false);
  assert.equal(await ask("edit","README.md",AbortSignal.abort()),false);
  const unknown = ask("other");
  const [approval] = await pending();
  assert.equal(approval.node_id,worker.nodeId);
  await app.rpc("permission.respond",{id:approval.id,allow:false});
  assert.equal(await unknown,false);
  access.canElevate = () => false;
  assert.equal(await ask("execute"),false);
  assert.deepEqual(await pending(),[]);
  access.canElevate = () => true;
  await worker.finish("done");
  assert.equal(await ask("edit"),false);
  await app.calls[3].finish(passed);
  assert.equal((await app.get()).team.phase,"ready");
});

test("a phone steering a privileged desktop session has to authorize once, independently of the desktop", async t => {
  let desktopPrompts=0,phonePrompts=0;
  const desktop = {clientId:"desktop",canElevate:()=>true,confirmFull:async ()=>{desktopPrompts++;return true;}};
  const mobile = {clientId:"mobile:paired",canElevate:()=>true,confirmFull:async ()=>{phonePrompts++;return true;}};
  const app = await setup(t,undefined,desktop);
  const first = await app.create({mode:"full"});
  await app.calls[0].finish(single());
  const worker=app.calls[1], received=[];
  worker.onSteerReady((text,ack)=>{received.push(text);ack(true);});
  const params={node_id:worker.nodeId,delivery:"live",attempt:1};
  const send=async (access,prompt)=>app.rpc("session.command",{...params,id:first.session_id,
    revision:(await app.get()).revision,action:"team",operation:"steer",prompt,request_id:randomUUID()},access);
  await assert.rejects(send({...mobile,confirmFull:async()=>false},"denied"),{status:403});
  await send(mobile,"first");
  await send(mobile,"second");
  await send(desktop,"desktop");
  await assert.rejects(send({...mobile,canElevate:()=>false},"revoked"),{status:403});
  assert.deepEqual(received,["first","second","desktop"]);
  assert.equal(desktopPrompts,1);
  assert.equal(phonePrompts,1);
  await worker.finish("done");
  await app.calls[2].finish(passed);
  await app.command("accept");
});

test("forgetting a temporary Full access approval blocks subsequent privileged nodes even with shell access",async t=>{
  const access={clientId:"mobile:paired",canElevate:()=>true,confirmFull:async()=>true};
  const app=await setup(t,undefined,access);
  const {workspace_id}=await app.create({mode:"full"});
  await app.calls[0].finish(humanPlan());
  await app.rpc("harness.forgetFull",{workspace_id,provider:"codex"},access);
  await app.calls[1].finish("inspection finished");
  assert.equal(app.calls.length,2);
  assert.equal((await app.get()).team.phase,"blocked");
});
test("revoking project access while inspecting blocks the next privileged dispatch", async t => {
  const access = {clientId:"desktop", canElevate:()=>true, confirmFull:async ()=>true};
  const app = await setup(t,undefined,access);
  await app.create({mode:"full"});
  await app.calls[0].finish(humanPlan());
  access.canElevate=()=>false;
  await app.calls[1].finish("inspected");
  assert.equal(app.calls.length,2);
  assert.equal((await app.get()).team.phase,"blocked");
});

test("live steering honors generation and idempotency; a rejected late send continues before handoff", async t => {
  const app = await setup(t);
  await app.create();
  await app.calls[0].finish(humanPlan());
  const worker = app.calls[1], sent = [];
  const revision = (await app.get()).revision;
  worker.onSteerReady((text,ack)=>{sent.push(text);ack(sent.length===1);});
  const input = {node_id:worker.nodeId,attempt:1,delivery:"live",prompt:"只看 Android",request_id:randomUUID(),revision};
  await assert.rejects(app.command("steer",{...input,attempt:2}));
  await assert.rejects(app.command("steer",{...input,revision:0}));
  await app.command("steer",input);
  await app.command("steer",input);
  assert.deepEqual(sent,["只看 Android"]);
  const node = async () => (await app.get()).team.steps.find(s=>s.id===worker.nodeId);
  assert.equal((await node()).messages.at(-1).steering,"sent");
  await app.command("steer",{...input,request_id:randomUUID(),prompt:"需要列出截图"});
  assert.equal((await node()).messages.at(-1).steering,"queued");
  await worker.finish("first response");
  const next = app.calls[2];
  assert.equal(next.nodeId,worker.nodeId);
  assert.ok(next.threadId);
  assert.match(next.prompt,/需要列出截图/);
  await assert.rejects(app.command("steer",{...input,delivery:"queue",request_id:randomUUID()}));
  await next.finish("revised response");
  assert.equal(app.calls[3].provider,"antigravity");
  assert.match(app.calls[3].prompt,/revised response/);
  assert.equal((await node()).messages.find(m=>m.text==="需要列出截图").steering,"continued");
});

test("restart only interrupts the addressed branch and keeps its private native thread", async t => {
  const app = await setup(t);
  await app.create();
  const plan = humanPlan();
  plan.nodes.splice(1,0,task("other","claude","sonnet","inspect"));
  plan.nodes[2].depends_on.push("other");
  await app.calls[0].finish(plan);
  const [,worker,sibling] = app.calls;
  const thread = randomUUID();
  worker.onEvent({kind:"thread",text:thread});
  worker.onEvent({kind:"text",text:"partial reply"});
  const params = {node_id:worker.nodeId,attempt:1,prompt:"改为检查桌面端"};
  await assert.rejects(app.command("steer",{...params,delivery:"live"}));
  await app.command("steer",{...params,delivery:"restart"});
  assert.equal(worker.signal.aborted,true);
  assert.equal(sibling.signal.aborted,false);
  await worker.finish("stale response");
  const next=app.calls[3];
  assert.equal(next.threadId,thread);
  assert.match(next.prompt,/改为检查桌面端/);
  const view = JSON.stringify(await app.get());
  assert.ok(!view.includes(thread));
  assert.match(view,/partial reply/);
  assert.doesNotMatch(view,/stale response/);
  await next.finish("revised");
  assert.equal(app.calls.length,4);
  await sibling.finish("other work");
  assert.equal(app.calls[4].provider,"antigravity");
});

test("steering a planner or reviewer defers the structured decision and keeps human gates intact", async t => {
  const app = await setup(t);
  await app.create({team:{...auto,reviewPolicy:"key"}});
  const planner=app.calls[0];
  await app.command("steer",{node_id:planner.nodeId,attempt:1,delivery:"queue",prompt:"执行前先让我确认计划"});
  await planner.finish(single());
  assert.equal(app.calls[1].nodeId,planner.nodeId);
  assert.equal((await app.get()).team.steps.length,1);
  assert.match(app.calls[1].prompt,/执行前先让我确认计划/);
  assert.equal(app.calls[1].mode,"read-only");
  await app.calls[1].finish(humanPlan());
  assert.equal((await app.get()).team.phase,"planned");
  await app.command("dispatch");
  await app.calls[2].finish("checked");
  await app.calls[3].finish("done");
  const review=app.calls[4];
  await app.command("steer",{node_id:review.nodeId,attempt:1,delivery:"queue",prompt:"复查横屏"});
  await review.finish(passed);
  assert.equal((await app.get()).team.phase,"reviewing");
  assert.equal(app.calls[5].mode,"plan");
  assert.match(app.calls[5].prompt,/复查横屏/);
  await app.calls[5].finish({checks:[{id:"preview",status:"failed",evidence:"横屏显示错误"}]});
  assert.equal((await app.get()).team.phase,"needs_fix");
});

test("a privileged Codex continuation starts fresh, applies only its own correction and redacts credentials", async t => {
  let count=0;
  const access = {clientId:"desktop", canElevate:()=>true, confirmFull:async ()=>{count++;return true;}};
  const app=await setup(t,undefined,access);
  await app.create({mode:"full"});
  await app.calls[0].finish(single());
  const writer=app.calls[1];
  checkTurnOptions(writer);
  assert.equal(writer.mode,"full");
  const thread=randomUUID();
  writer.onEvent({kind:"thread",text:thread});
  await app.command("steer",{node_id:writer.nodeId,attempt:1,delivery:"queue",prompt:"核对横屏 token=PRIVATE_CREDENTIAL"});
  await writer.finish("portrait");
  assert.equal(app.calls[2].threadId,null);
  assert.equal(app.calls[2].mode,"full");
  assert.match(app.calls[2].prompt,/核对横屏/);
  assert.doesNotMatch(app.calls[2].prompt,/PRIVATE_CREDENTIAL/);
  assert.ok(!JSON.stringify(await app.get()).includes(thread));
  assert.equal(count,1);
  await app.calls[2].finish("landscape");
  await app.calls[3].finish(passed);
  assert.equal((await app.get()).team.phase,"ready");
});

test("only plan and review select a structured answer; diagnosis distinguishes syntax and invalid edges", async t => {
  const app=await setup(t);
  await app.create();
  assert.equal(app.calls[0].responseFormat,"json");
  await app.calls[0].finish('PRIVATE_PROGRESS {"criteria":[]}');
  const blocked=await app.get();
  assert.equal(blocked.team.phase,"blocked");
  assert.match(blocked.team.error,/JSON/);
  assert.doesNotMatch(JSON.stringify(blocked),/PRIVATE_PROGRESS/);
  await app.command("retry");
  const loop=single();
  loop.nodes[0].depends_on=["patch"];
  await app.calls[1].finish(loop);
  const invalid=await app.get();
  assert.equal(invalid.team.phase,"blocked");
  assert.match(invalid.team.error,/依赖/);
  await app.command("retry");
  await app.calls[2].finish(single());
  assert.equal(app.calls[3].responseFormat,undefined);
  await app.calls[3].finish("delivered");
  assert.equal(app.calls[4].responseFormat,"json");
  await app.calls[4].finish(passed);
  assert.equal((await app.get()).team.phase,"ready");
});

test("auto mode without independent review is the default and finishes directly to accepted", async t => {
  const app = await setup(t);
  const defaults = {orchestration:"dag",routing:"auto"};
  await app.create({team:defaults,prompt:"直接实现功能，不需要多余审核"});
  assert.doesNotMatch(app.calls[0].prompt,/另在顶层返回 reviewer/);
  const plan = { nodes: [task("patch", "codex", "gpt-5.3-codex")] };
  await app.calls[0].finish(plan);
  await app.calls[1].finish("已完成修改");
  const {team} = await app.get();
  assert.equal(team.reviewPolicy,"auto");
  assert.equal(team.independentReview,false);
  assert.equal(team.phase,"accepted");
  assert.equal(app.calls.length,2);
  assert.ok(!team.steps.some(s => s.kind === "review"));
});

test("key mode respects a model-selected natural language checkpoint without injecting fallback pauses", async t => {
  const app = await setup(t);
  const keyOpts = {orchestration:"dag",routing:"auto",reviewPolicy:"key",independentReview:true};
  await app.create({team:keyOpts,prompt:"让 Codex 出方案，交给我 review 后，再让 Antigravity 实施"});
  assert.match(app.calls[0].prompt,/review_after/);
  assert.match(app.calls[0].prompt,/交给我 review/);
  const plan = humanPlan();
  plan.nodes[0].review_after=true;
  await app.calls[0].finish(plan);
  await app.calls[1].finish("审核前不能实施");
  const {team} = await app.get();
  assert.equal(team.reviewPolicy,"key");
  assert.equal(team.phase,"awaiting_review");
  assert.equal(team.reviewId,app.calls[1].nodeId);
  assert.equal(app.calls.length,2);
  await app.command("approve_step",{node_id:team.reviewId});
  assert.equal(app.calls[2].provider,"antigravity");
  await app.calls[2].finish("完成");
  assert.equal((await app.get()).team.phase,"reviewing");

  // Without explicit review request or planner flag, key mode must NOT force a fallback review_after pause.
  const noPause = await setup(t);
  await noPause.create({team:{orchestration:"dag",routing:"auto",reviewPolicy:"key"},prompt:"直接改完提交结果"});
  await noPause.calls[0].finish(humanPlan());
  await noPause.calls[1].finish("分析完");
  await noPause.calls[2].finish("实现完");
  const done = (await noPause.get()).team;
  assert.equal(done.phase,"accepted");
  assert.ok(done.steps.every(s => !s.review_after));
});

test("numbered human requests survive missing annotations and a missing policy role cannot force approval", async t => {
  const app = await setup(t);
  await app.create({team:{...auto,reviewPolicy:"key"},prompt:"第一步做完先让我审核，第二步交给其他 Agent"});
  const plan = humanPlan();
  Object.assign(plan.nodes[0], {review_after:false,decision:{action:"approve_step"},status:"completed"});
  await app.calls[0].finish(plan);
  await app.calls[1].finish("approved");
  assert.equal((await app.get()).team.phase,"awaiting_review");
  assert.equal(app.calls.length,2);
});

test("ambiguous human requests and malformed markers hold the plan without forcing per-node review_after on every task", async t => {
  const app = await setup(t);
  await assert.rejects(app.create({team:{...auto,reviewPolicy:"bad"}}),{status:400});
  for (const flag of [undefined,"true"]) {
    await app.create({team:{...auto,reviewPolicy:"key"},prompt:"生成使用文档后交给我 review 再继续"});
    const plan = humanPlan();
    plan.nodes[0].review_after=flag;
    await app.calls.at(-1).finish(plan);
    const {team} = await app.get();
    assert.equal(team.phase,"planned");
    assert.match(team.routingNote,/审核位置/);
    assert.ok(team.steps.filter(n=>n.kind==="inspect"||n.kind==="write").every(n=>!n.review_after));
    await app.command("cancel");
  }
});

test("before step two, after the named agent, and a second sibling after a parallel task are enforced locally", async t => {
  for (const [prompt, position] of [["第二步之前让我审核",0],["Codex 做完，先给我 review",0],["第二步做完后，我来审核",1]]) {
    const app = await setup(t);
    await app.create({team:{...auto,reviewPolicy:"key"},prompt});
    const plan = humanPlan();
    plan.nodes[1].depends_on=[];
    await app.calls[0].finish(plan);
    assert.equal(app.calls[1]?.provider,"codex",prompt);
    await app.calls[1].finish("交接材料");
    if (position) {
      assert.equal(app.calls[2].provider,"antigravity");
      await app.calls[2].finish("第二步交付");
    }
    assert.equal((await app.get()).team.reviewId,app.calls[position+1].nodeId);
    assert.equal(app.calls.length,position+2);
  }
});

test("full auto ignores model-suggested holds and still requires final user acceptance",async t=>{
  const app=await setup(t);
  await app.create();
  const plan=single();
  plan.nodes[0].review_after=true;
  await app.calls[0].finish({...plan,review_plan:true});
  await app.calls[1].finish("完成");
  await app.calls[2].finish(passed);
  assert.equal((await app.get()).team.phase,"ready");
});

test("automatic collaboration negotiates cached model IDs, routes per task and returns independent evidence", async t => {
  const app = await setup(t);
  assert.equal((await app.rpc("overview")).team_auto, true);
  await app.rpc("models.list", { provider: "codex" });
  const request_id = randomUUID();
  const initial = await app.create({ request_id });
  assert.equal((await app.create({ request_id })).session_id, initial.session_id);
  assert.equal(app.calls.length, 1);
  assert.deepEqual([...app.queries].sort(), Object.keys(catalog).sort(), "the warm Codex menu must be reused");
  const [planner] = app.calls;
  assert.deepEqual(route(planner), route(lead));
  assert.equal(planner.mode, "read-only");
  for (const id of Object.values(catalog).flat()) assert.ok(planner.prompt.includes(id), id);
  assert.doesNotMatch(planner.prompt, /PRIVATE_/);
  await planner.finish({
    criteria, reviewer,
    nodes: [
      task("trace", "codex", "gpt-5.4", "inspect"),
      task("api", "codex", "gpt-5.3-codex", "write", ["trace"]),
      task("mobile", "antigravity", "gemini-3-flash", "write", ["api"]),
    ],
  });
  assert.equal(app.calls.length, 2, "trusted routes should start without a manual confirmation");
  assert.equal(app.calls[1].mode, "read-only");
  await app.calls[1].finish("已定位路径问题");
  assert.match(app.calls[2].prompt, /已定位路径问题/);
  await app.calls[2].finish("已修复路径转换");
  assert.match(app.calls[3].prompt, /已修复路径转换/);
  await app.calls[3].finish("已完成手机预览");
  assert.deepEqual(app.calls.map(route), [
    route(lead), ["codex", "gpt-5.4"], ["codex", "gpt-5.3-codex"],
    ["antigravity", "gemini-3-flash"], route(reviewer),
  ]);
  assert.equal(app.calls[4].mode, "plan");
  assert.ok(app.calls.every(c => c.ownerId === initial.session_id && c.workspacePath === app.project && !c.allowElevated));
  await app.calls[4].finish(passed);
  const { team } = await app.get();
  assert.equal(team.phase, "ready");
  assert.equal(team.auto, false, "auto-routing must not silently enable automatic repairs");
  assert.deepEqual(route(team.reviewer), route(reviewer));
  assert.deepEqual(route(team.steps.find(s => s.kind === "review")), route(reviewer));
  assert.match(JSON.stringify(team), /按任务选择 mobile/);
  assert.match(JSON.stringify(team), /独立核对交付物/);
  const accepted = await app.command("accept");
  assert.match(accepted.events.at(-1).text, /已完成手机预览/);
  assert.match(accepted.events.at(-1).text, /已验证项目内的图片引用/);
  assert.equal((await app.rpc("usage.summary")).total.calls, 5);
});

test("one failed catalog does not prevent existing chat delegation to the remaining known models", async t => {
  const app = await setup(t, "antigravity");
  const chat = await app.create({ team: undefined, prompt: "先分析当前项目" });
  await app.calls[0].finish("既有会话里的项目背景");
  const request = {
    request_id: randomUUID(), revision: (await app.get()).revision, prompt: "请接着实施",
    team: { ...auto, auto: false },
  };
  await app.command("start", request);
  await app.command("start", request);
  assert.equal(app.calls.length, 2);
  assert.ok(app.queries.includes("antigravity"));
  assert.match(app.calls[1].prompt, /既有会话里的项目背景/);
  assert.doesNotMatch(app.calls[1].prompt, /PRIVATE_|gemini-3-pro/);
  await app.calls[1].finish(single());
  assert.deepEqual(route(app.calls[2]), ["codex", "gpt-5.3-codex"]);
  await app.calls[2].finish("修复完成");
  assert.deepEqual(route(app.calls[3]), route(reviewer));
  await app.calls[3].finish(passed);
  const ready = await app.get();
  assert.equal(ready.session_id, chat.session_id);
  assert.equal(ready.team.phase, "ready");
  assert.doesNotMatch(JSON.stringify(ready), /PRIVATE_/);
});

for (const [label, proposal] of [
  ["unknown model", { ...single(), nodes: [task("patch", "codex", "invented-model")] }],
  ["model belonging to a different provider", { ...single(), nodes: [task("patch", "codex", "opus")] }],
  ["uninstalled provider", { ...single(), nodes: [task("patch", "gemini", "gemini-3-pro")] }],
  ["unknown reviewer", { ...single(), reviewer: { ...reviewer, model: "invented-reviewer" } }],
]) {
  test("auto-routing holds an untrusted plan for confirmation: " + label, async t => {
    const app = await setup(t);
    await app.create();
    await app.calls[0].finish(proposal);
    const { team } = await app.get();
    assert.equal(team.phase, "planned");
    assert.equal(app.calls.length, 1, "an unverified reviewer must block writes too");
    for (const member of [team.reviewer, ...team.steps.filter(s => s.kind === "write" || s.kind === "review")]) {
      assert.ok(Object.hasOwn(catalog, member.provider));
      if (member.model) assert.ok(catalog[member.provider].includes(member.model));
    }
    await app.command("cancel");
    assert.equal(app.calls.length, 1);
  });
}

test("amending an automatically held plan still needs confirmation before any writes", async t => {
  const app = await setup(t);
  await app.create();
  await app.calls[0].finish({ ...single(), reviewer: { ...reviewer, model: "unknown" } });
  assert.equal((await app.get()).team.phase, "planned");
  await app.command("amend", { scope: "patch", prompt: "同时处理宽屏图片" });
  assert.equal(app.calls.length, 2);
  await app.calls[1].finish(single());
  const { team } = await app.get();
  assert.equal(team.phase, "planned");
  assert.equal(team.confirmPlan, true);
  assert.equal(app.calls.length, 2);
});

test("confirmation mode supports an idempotent reviewer edit and dispatches the saved assignment", async t => {
  const app = await setup(t);
  await app.create({ team: { ...auto, confirmPlan: true } });
  await app.calls[0].finish(single());
  const draft = await app.get();
  assert.equal(draft.team.phase, "planned");
  assert.equal(app.calls.length, 1);
  const { id, title: name, kind, instruction, provider, model } = draft.team.steps.find(s => s.kind === "write");
  const edit = {
    request_id: randomUUID(), revision: draft.revision, reviewer: { provider: "claude", model: "sonnet" },
    nodes: [{ id, name, instruction, provider, model, kind, depends_on: [] }],
  };
  const saved = await app.command("save_plan", edit);
  assert.equal(saved.team.phase, "planned");
  assert.deepEqual(route(saved.team.reviewer), route(edit.reviewer));
  assert.deepEqual(route(saved.team.steps.find(s => s.kind === "review")), route(edit.reviewer));
  assert.deepEqual(await app.command("save_plan", edit), saved);
  await assert.rejects(app.command("save_plan", { ...edit, reviewer }), { status: 409 });
  await assert.rejects(app.command("dispatch", { revision: draft.revision }), { status: 409 });
  assert.equal(app.calls.length, 1);
  const confirm = { request_id: randomUUID(), revision: saved.revision };
  await app.command("dispatch", confirm);
  await app.command("dispatch", confirm);
  assert.equal(app.calls.length, 2);
  await app.calls[1].finish("已修复链接");
  assert.deepEqual(route(app.calls[2]), route(edit.reviewer));
  await app.calls[2].finish(passed);
  assert.equal((await app.get()).team.phase, "ready");
});

test("auto-routing cannot request elevated access or choose a host workspace path", async t => {
  const app = await setup(t);
  for (const fields of [{ mode: "full" }, { team: { ...auto, allowElevated: true } }, { workspacePath: app.project }]) {
    await assert.rejects(app.create(fields), { status: 403 });
  }
  assert.equal(app.calls.length, 0);
  assert.deepEqual((await app.rpc("overview")).sessions, []);
});

test("legacy three-role collaboration keeps its selected agents without loading routing catalogs", async t => {
  const app = await setup(t);
  const writer = { provider: "antigravity", model: "gemini-3-pro" };
  await app.create({ team: { writer, reviewer: { provider: "claude", model: "sonnet" }, auto: false } });
  await app.calls[0].finish(single());
  assert.deepEqual(route(app.calls[1]), route(writer));
  await app.calls[1].finish("旧版交付");
  assert.deepEqual(route(app.calls[2]), ["claude", "sonnet"]);
  await app.calls[2].finish(passed);
  assert.equal((await app.get()).team.phase, "ready");
  assert.deepEqual(app.queries, []);
});

test("default full-auto DAG without independent review handles optional host tests, auto-repair and clean single assistant delivery", async t => {
  const { createTeam, executeTeam } = await import("../dist/dag/team.js");
  const leadTarget = { provider: "codex", model: "gpt-5.4" };
  const initial = createTeam("实现并跑测试", leadTarget, {
    orchestration: "dag", routing: "auto", auto: true, test: true,
  });
  assert.equal(initial.reviewPolicy, "auto");
  assert.equal(initial.independentReview, false);
  const calls = [];
  let testRuns = 0;
  let lastTeam;
  await executeTeam(initial, {
    ownerId: "test-auto", workspaceId: "ws", directory: "tmp", context: "",
    signal: new AbortController().signal, preview: () => {},
    catalog: async () => [leadTarget],
    save: s => { lastTeam = s; },
    test: async () => (++testRuns === 1 ? { passed: false, output: "unit test failed" } : { passed: true, output: "ok" }),
    run: async turn => {
      calls.push(turn);
      if (turn.nodeId.endsWith("-plan")) {
        return { text: JSON.stringify({ nodes: [{ id: "impl", name: "实现", kind: "write", agent: "codex", model: "gpt-5.4", instruction: "写代码", depends_on: [] }] }), threadId: randomUUID(), inputTokens: 2, outputTokens: 2 };
      }
      return { text: "完成 " + turn.nodeId, threadId: randomUUID(), inputTokens: 2, outputTokens: 2 };
    },
  });
  assert.equal(testRuns, 2);
  assert.equal(calls.length, 3); // plan + round1 write + round2 repair write (zero review calls!)
  assert.ok(!lastTeam.steps.some(s => s.kind === "review"));
  assert.equal(lastTeam.phase, "accepted");
  assert.equal(lastTeam.round, 2);
});
