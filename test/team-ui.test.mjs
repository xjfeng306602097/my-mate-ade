import test from "node:test";
import assert from "node:assert/strict";

globalThis.window = { mate: {} };
const { teamCard, teamChecks, teamHandoffs, teamImpact, teamGraph, teamNodes, removalError,
  teamPreviews, teamOptions, teamSetup, teamFlow, nodeThread, teamNeedsFullAccess } = await import("../web/team.js");
const { chatControls, waiting, approvals } = await import("../web/views.js");

function team(phase = "implementing") {
  return {
    phase, round: 1, goal: "需求", lead: { provider: "codex" },
    writer: { provider: "antigravity" }, reviewer: { provider: "claude", model: 'm<review>' },
    steps: [{ id: "p", kind: "plan", provider: "codex", title: "分析", status: "completed", round: 1 },
      { id: "w", kind: "write", provider: "antigravity", title: "实现", status: "running", round: 1,
        attempts: [], depends_on: ["p"] }],
    criteria: [{ id: "one", title: "条件 A", status: "pending", evidence: "" }],
  };
}
test("the compact card shows the active handoff and exposes only valid actions", () => {
  assert.equal(teamCard(null), "");
  const t = team();
  const card = teamCard(t, "进度 <img> & 内容");
  assert.match(card, /Antigravity 正在实现/);
  assert.match(card, /1 \/ 2 步/);
  assert.match(card, /进度 &lt;img&gt; &amp; 内容/);
  assert.match(card, /data-team-op="fold" aria-expanded="true"/);
  assert.equal(card.match(/data-team-op="team"/g)?.length, 1);
  assert.doesNotMatch(card, /data-team-op="pause"/);
  assert.doesNotMatch(card, /data-team-op="(accept|repair|resume)"/);
  for (const [phase, action] of [["blocked", "retry"], ["ready", "accept"], ["paused", "resume"]])
    assert.ok(teamCard(team(phase)).includes('data-team-op="' + action + '"'));
  for (const phase of ["accepted", "cancelled"]) {
    assert.doesNotMatch(teamCard(team(phase)), /data-team-op="(accept|repair|resume|pause|retry)"/);
    assert.doesNotMatch(teamHandoffs(team(phase)), /data-team-op="cancel"/);
  }
  for (const phase of ["analyzing", "reviewing"])
    assert.doesNotMatch(teamCard(team(phase), '{"internal":"partial"}'), /internal/);
});

test("the composer owns the single icon-only pause control and the ready card links to delivered images", () => {
  const t = team();
  const controls = chatControls({ detail:{team:t,actions:[],status:"running",provider:"codex"}, models:{}, draft:"" });
  assert.equal(controls.match(/data-team-op="pause"/g)?.length,1);
  assert.match(controls,/aria-label="暂停协作"/);
  assert.doesNotMatch(controls,/>暂停协作</);
  Object.assign(t.steps[1], {status:"completed",summary:"![成果](result.png)"});
  const card = teamCard({...t,phase:"ready"});
  assert.match(card,/data-team-step="w"/);
  assert.match(card,/data-do="preview-file"/);
});

test("unverified criteria can be checked individually, failed and host checks cannot", () => {
  const t = team("needs_fix");
  t.criteria = [
    { id: "bad", title: "<失败>", status: "failed", evidence: "<img onerror=x>" },
    { id: "user", title: "用户核对", status: "unverified", evidence: "尚缺证据" },
    { id: "host-test", title: "项目测试", status: "failed", evidence: "exit 1" },
    { id: "done", title: "人工核对", status: "manual", evidence: "已确认" },
  ];
  t.test = true;
  t.steps.push({ id: "t", kind: "test", title: "执行测试", status: "completed", passed: false, provider: "host", round: 1 });
  const checks = teamChecks(t);
  assert.match(checks, /1 \/ 4 通过/);
  assert.match(checks, /npm test · 测试失败/);
  assert.match(checks, /data-check="bad"[^>]* open>/);
  assert.match(checks, /&lt;img onerror=x&gt;/);
  assert.doesNotMatch(checks, /<img|<review>/);
  assert.equal(checks.match(/data-team-op="verify"/g).length, 1);
  assert.match(checks, /data-criterion="user"/);
  assert.match(teamCard(t), /data-team-op="repair"/);
  assert.match(teamCard(t), /data-team-op="assign"/);
  assert.doesNotMatch(checks, /data-team-op="accept"/);
  assert.match(teamHandoffs(t), /测试失败/);
  t.criteria = t.criteria.slice(1, 2);
  assert.match(teamCard(t), /等待人工核对/);
  assert.doesNotMatch(teamCard(t) + teamChecks(t) + teamHandoffs(t), /data-team-op="(assign|repair|fix-task|retry)"/);
  t.criteria = [{ id: "tool", title: "浏览器", status: "blocked", evidence: "不可用" }];
  assert.match(teamCard(t), /验收受阻/);
  assert.match(teamChecks(t), /data-team-op="retry"/);
  assert.doesNotMatch(teamCard(t) + teamChecks(t) + teamHandoffs(t), /data-team-op="(assign|repair|fix-task|verify)"/);
  assert.doesNotMatch(teamChecks({ ...t, phase: "paused" }), /data-team-op="verify"/);
});

test("the handoff view retains earlier participants and the actual execution history", () => {
  const t = team();
  t.writer = { provider: "gemini", model: "<new>" };
  t.steps[1].attempts.push({ attempt: 1, tools: [], tools_truncated: true, started_at: "2026-12-13T00:00:00Z",
    usage: { input: 7, output: 4 }, status: "interrupted" });
  t.steps.push({ id: "s", kind: "plan", provider: "codex", title: "补充", round: 2, status: "pending" });
  t.amendments = [{ round: 2, scope: "check", prompt: "<script>" }];
  const html = teamHandoffs(t);
  assert.match(html, /Antigravity/);
  assert.match(html, /Gemini CLI · &lt;new&gt;/);
  assert.match(html, /接收自 分析/);
  assert.match(html, /输入 7 tokens/);
  assert.match(html, /第 2 轮 · 只补验/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /100 次工具调用|<script>|<new>/);
});

test("supplement preview distinguishes an interrupted step, early planning, and check-only scope", () => {
  const t = team();
  assert.match(teamImpact(t, "patch"), /中断当前步骤/);
  assert.match(teamImpact(t, "patch"), /Antigravity/);
  assert.match(teamImpact(t, "check"), /本轮不安排修改/);
  assert.doesNotMatch(teamImpact(t, "check"), /Antigravity/);
  assert.match(teamImpact({ ...t, criteria: [] }, "check"), /原任务仍会执行/);
  assert.doesNotMatch(teamImpact(team("ready"), "patch"), /中断当前步骤/);
});

function dag(phase = "planned") {
  const t = { ...team(phase), orchestration:"dag", isolate:true };
  const task = { round:1, status:"pending", attempts:[], depends_on:["p"], instruction:"Check <file>" };
  t.steps = [
    t.steps[0],
    { ...task, id:"a", title:"后端检查", kind:"inspect", provider:"codex", model:"A", effort:"high" },
    { ...task, id:"b", title:"前端检查", kind:"inspect", provider:"gemini" },
    { ...task, id:"c", title:"修复问题", kind:"write", provider:"antigravity",
      depends_on:["a","b"], join_policy:"quorum", join_quorum:2 },
    { ...task, id:"d", title:"检查失败原因", kind:"inspect", provider:"claude",
      depends_on:["c"], when:{ node_id:"c", outcome:"failed" } },
    { ...task, kind:"review", provider:"claude", title:"独立验收", id:"r", depends_on:["d"] },
  ];
  return t;
}

const context = () => ({
  teamAuto:true, canTest:false, workspace:"wd", workspaceName:"<repo>",
  lead:{provider:"codex", model:"gpt-host"},
  agents:["codex","antigravity","claude"].map(id => ({id,available:true})),
});

test("the flow links each node, shows fan-in and escapes thread inputs and corrections", () => {
  const t=dag("implementing"), writer=t.steps[3];
  t.fullAccess=true;
  writer.status="running";
  writer.messages=[{role:"user",steering:"sent",text:"<img> fix it"}];
  const graph=teamFlow(t);
  assert.equal(graph.match(/data-team-op="node-chat"/g).length,6);
  assert.equal(graph.match(/class="moving"/g).length,2);
  assert.match(graph,/data-current="true"/);
  assert.match(graph,/Full access/);
  const thread=nodeThread(t,writer);
  assert.match(thread,/上游交接 · 2 项/);
  assert.match(thread,/本轮已接收/);
  assert.match(thread,/&lt;img&gt; fix it/);
  assert.doesNotMatch(thread,/<img>|<file>/);
  assert.match(teamSetup({...context(),full:true}),/name="inherit" checked/);
  assert.doesNotMatch(teamSetup(context()),/name="inherit"/);
});

test("only a matching host-declared read-only continuation skips mobile Full access prompts",()=>{
  const detail={team:{fullAccess:true}};
  assert.equal(teamNeedsFullAccess(detail,"retry"),true);
  assert.equal(teamNeedsFullAccess(detail,"start","full"),true);
  for (const action of ["retry","resume","steer"]) {
    const current={...detail,review_only_action:action};
    assert.equal(teamNeedsFullAccess(current,action),false);
    for (const operation of ["followup","repair","reassign_step","return_step","dispatch","approve_step"])
      assert.equal(teamNeedsFullAccess(current,operation),true);
  }
  assert.equal(teamNeedsFullAccess({...detail,review_only_action:"resume"},"retry"),true);
  assert.equal(teamNeedsFullAccess({...detail,review_only_action:"repair"},"repair"),true);
});

test("retry reviewer is capability gated, and distinguishes dispatch from response in a parallel-capable session",()=>{
  const ctx={...context(),parallel:true,teamReview:true};
  assert.match(teamSetup(ctx),/name="isolate" checked/);
  assert.equal(teamOptions(ctx).parallelWrites,true);
  assert.equal(teamOptions(ctx,{reviewPolicy:"all"}).parallelWrites,false);
  const t={...dag("blocked"),routing:"auto",reviewer:{provider:"claude",model:"opus"}};
  const review=t.steps.at(-1);
  Object.assign(review,{status:"failed",model:"opus",attempts:[
    {provider:"claude",model:"opus",reportedModel:"deepseek-flash",attempt:1,status:"failed",tools:[],started_at:0,failure:"回复不完整"},
  ]});
  assert.doesNotMatch(teamCard(t,"",true),/retry-review/);
  assert.match(teamCard(t,"",true,true),/retry-review/);
  assert.match(teamCard(t,"",true,true),/Claude Code · deepseek-flash/);
  assert.match(nodeThread(t,review,true),/改派验收/);
  assert.match(teamChecks(t,true),/改派验收/);
  assert.match(teamHandoffs(t,true,true),/改派验收/);
  assert.doesNotMatch(nodeThread(t,review,false),/改派验收/);
  assert.match(nodeThread(t,review),/派发模型 · opus.*CLI 回报 · deepseek-flash/);
});

test("completed reports expose routes only on compatible hosts and unresolved criteria",()=>{
  const t=dag("needs_fix");
  for (const s of t.steps) s.status="completed";
  t.criteria=["blocked","failed","unverified","passed","manual"].map(status=>({
    id:status,title:"<title>",status,evidence:"<evidence>",
  }));
  const html=teamChecks(t,true,true);
  assert.equal(html.match(/data-team-op="resolve-check"/g).length,3);
  assert.equal(html.match(/换人复验/g).length,1);
  assert.doesNotMatch(html,/<title>|<evidence>/);
  assert.match(teamCard(t,"",true,true,true),/处理验收项/);
  assert.match(nodeThread(t,t.steps.at(-1),true,true),/换人复验/);
  assert.match(teamHandoffs(t,true,true,true),/换人复验/);
  assert.doesNotMatch(teamChecks(t,true),/换人复验|交给节点处理/);
  t.phase="ready";
  assert.match(teamChecks(t,true,true),/换人复验/);
  assert.doesNotMatch(teamChecks(t,true,true),/交给节点处理/);
  for (t.phase of ["accepted","cancelled"])
    assert.doesNotMatch(teamChecks(t,true,true),/换人复验|交给节点处理/);
});

test("one-click collaboration submits no local roles and keeps execution scope visible on a phone", () => {
  const ctx = context();
  const html = teamSetup(ctx, "Fix </textarea><img>");
  assert.match(html, /Fix &lt;\/textarea&gt;&lt;img&gt;/);
  assert.match(html, /Codex · gpt-host/);
  assert.match(html, /主模型自动拆解目标/);
  assert.match(html, /可修改「&lt;repo&gt;」中的文件，不继承 Full access/);
  assert.match(html, /生成计划后按项目授权直接执行/);
  assert.match(html, /name="confirmPlan">执行前确认计划/);
  assert.match(html, /<details class="tm-advanced">[\s\S]*name="manual"[\s\S]*data-roles hidden/);
  assert.match(html, /name="test" disabled/);
  assert.doesNotMatch(html, /<img|<repo>|<select| checked/);
  assert.deepEqual(teamOptions(ctx), {orchestration:"dag", routing:"auto",
    auto:false, confirmPlan:false, isolate:false, test:false});
  const selected = {confirmPlan:true, auto:true, isolate:true, test:true};
  assert.deepEqual(teamOptions(ctx, selected), {orchestration:"dag", routing:"auto",
    auto:true, confirmPlan:true, isolate:true, test:false});
  assert.equal(teamOptions({...ctx, canTest:true}, selected).test, true);
  assert.equal(teamOptions(ctx, {auto:true}).confirmPlan, false);
});

test("manual overrides and hosts without auto routing always use the explicit plan-first protocol", () => {
  const ctx = context();
  const targets = {writer:{provider:"antigravity",model:"gemini"}, reviewer:{provider:"claude",model:"opus"}};
  const legacy = {...ctx, teamAuto:false};
  const html = teamSetup(legacy, "Goal");
  assert.match(html, /确认后才会执行/);
  assert.doesNotMatch(html, /按项目授权直接执行|name="confirmPlan"|name="manual"/);
  const options = teamOptions(legacy, {}, targets);
  assert.deepEqual(options, {orchestration:"dag", auto:false, test:false, isolate:false, ...targets,
    agents:[ctx.lead,targets.writer,targets.reviewer]});
  assert.deepEqual(teamOptions(ctx, {manual:true, confirmPlan:true}, targets), options);
  assert.equal(teamOptions(ctx, {manual:false}, targets).reviewer, undefined);
});

test("automatic assignment hides placeholder roles, explains actual selections and gates reviewer edits", () => {
  const t = {...dag("analyzing"), routing:"auto", confirmPlan:true};
  t.steps = [{...t.steps[0], status:"running"}];
  assert.match(teamCard(t), /计划生成后等你确认/);
  assert.match(teamCard({...t,confirmPlan:false}), /规划完成后自动执行/);
  assert.doesNotMatch(teamHandoffs(t) + teamChecks(t), /Antigravity|Claude|默认实施/);
  const plan = {...dag(), routing:"auto", routingNote:"fallback <agent>", reviewReason:"verify <rules>"};
  plan.steps[1].reason = "read <file>";
  const card = teamCard(plan);
  assert.match(card, /Codex · A · high · 只读/);
  assert.match(card, /独立验收 · Claude Code · m&lt;review&gt;/);
  assert.match(card, /verify &lt;rules&gt;/);
  assert.match(card, /read &lt;file&gt;/);
  assert.match(card, /fallback &lt;agent&gt;/);
  assert.match(card, /data-team-op="edit-reviewer"/);
  assert.doesNotMatch(card, /<file>|<rules>|<review>|<agent>/);
  assert.doesNotMatch(teamGraph(plan,false), /data-team-op="edit-reviewer"/);
  assert.match(teamGraph(dag(),true), /data-team-op="edit-reviewer"/);
  assert.doesNotMatch(teamGraph({...plan,phase:"ready"}), /data-team-op="edit-reviewer"/);
  assert.doesNotMatch(teamHandoffs(plan), /默认实施/);
  assert.match(teamHandoffs({...plan,phase:"ready"}), /read &lt;file&gt;/);
  assert.equal("reason" in teamNodes(plan)[0], false);
  assert.match(teamImpact(plan,"patch"), /等你确认后再执行/);
  assert.match(teamImpact({...plan,phase:"ready"},"patch"), /按原项目授权直接执行/);
  assert.doesNotMatch(teamImpact({...plan,phase:"ready"},"check"), /按原项目授权直接执行/);
  assert.match(teamImpact({...plan,phase:"ready",confirmPlan:true},"patch"), /等你确认后再执行/);
});

test("DAG plan is explicitly confirmed and exposes editable tasks, condition, join and scope on narrow screens", () => {
  const t = dag();
  assert.equal(waiting({ status:"idle", team_phase:t.phase }), true);
  assert.match(teamCard(t), /data-team-op="confirm-plan"/);
  assert.doesNotMatch(teamCard(t), /data-team-op="(pause|accept|retry|repair)"/);
  const html = teamGraph(t);
  assert.equal(html.match(/class="tm-layer"/g).length, 3);
  assert.equal(html.match(/data-team-op="edit-task"/g).length, 4);
  assert.match(html, /同层 2 项/);
  assert.match(html, /接收 01、02 · 至少 2 项通过/);
  assert.match(html, /03 失败时/);
  assert.match(html, /Codex · A · high · 只读/);
  assert.match(html, /Gemini CLI · 仅文本/);
  assert.match(teamHandoffs(t), /data-team-op="add-task"/);
  assert.match(teamHandoffs(t), /冲突时整组不写回/);
  assert.match(teamImpact(t, "patch"), /原始目标和历次补充要求生成新计划/);
  assert.doesNotMatch(teamHandoffs(t), /<file>/);
});

test("editing a DAG sends only assignment and scheduling fields and cannot silently drop conditions", () => {
  const t = dag();
  const nodes = teamNodes(t);
  assert.deepEqual(nodes.map(n => n.id), ["a","b","c","d"]);
  assert.deepEqual(nodes[0], { id:"a", name:"后端检查", instruction:"Check <file>", kind:"inspect",
    provider:"codex", model:"A", effort:"high", depends_on:[], join_policy:"all" });
  assert.equal(nodes[2].join_quorum, 2);
  assert.deepEqual(nodes[3].when, { node_id:"c", outcome:"failed" });
  assert.match(removalError(nodes, "a"), /修复问题/);
  assert.match(removalError(nodes, "c"), /检查失败原因/);
  assert.equal(removalError(nodes, "d"), "");
  assert.ok(removalError([nodes[0]], "a"));
  nodes[3].depends_on.length = 0;
  nodes[3].when.outcome = "completed";
  assert.deepEqual(t.steps[4].depends_on, ["c"]);
  assert.equal(t.steps[4].when.outcome, "failed");
});

test("approval badges resolve the exact delegated task title and safely escape content", () => {
  const team = dag("implementing");
  team.steps[1].title = "检查 <script>";
  const html = approvals({ detail:{ team }, id:"s", permissions:[
    { owner_id:"s", id:"request", node_id:"a", provider:"codex", title:"private/path", kind:"edit", expires_at:Date.now() },
    { owner_id:"another", id:"foreign", node_id:"a", provider:"codex", title:"hidden", kind:"edit" },
  ], responding:new Set() });
  assert.match(html, /节点 · 检查 &lt;script&gt;/);
  assert.doesNotMatch(html, /<script>|foreign|>hidden</);
});

test("an isolated failure explains the serial retry and keeps project review reachable", () => {
  const t = dag("blocked");
  t.isolate = false;
  Object.assign(t.steps[3], { status:"failed", isolated:true });
  assert.match(teamCard(t), /逐个重试/);
  assert.match(teamCard(t), /data-team-op="diff"/);
  assert.match(teamChecks(t), /请先核对项目变更/);
  assert.match(teamHandoffs(t), /隔离实施/);
});

test("parallel work receives separate preview slots, with handoffs per task and phase-gated intervention", () => {
  const t = dag("implementing");
  for (const s of t.steps.slice(1,3)) s.status = "running";
  const card = teamCard(t, "never show shared preview");
  assert.match(card, /2 个任务并行中/);
  assert.match(card, /data-live-step="a"/);
  assert.match(card, /data-live-step="b"/);
  assert.doesNotMatch(card, /never show shared preview|data-live-step="c"/);
  assert.match(teamHandoffs(t), /data-team-op="pause-adjust"/);
  assert.doesNotMatch(teamHandoffs(t), /data-team-op="(followup|edit-task|redirect)"/);
  t.phase = "blocked";
  t.steps[1].status = "completed";
  t.steps[2].status = "failed";
  assert.match(teamHandoffs(t), /data-team-op="redirect"[^>]*data-task="b"/);
  t.phase = "needs_fix";
  t.criteria[0].status = "failed";
  t.steps[3].status = "completed";
  t.steps[3].messages = [{role:"user", text:"<img onerror=alert()>"}, {role:"assistant", text:"done"}];
  t.steps[3].summary = "done";
  const results = teamHandoffs(t);
  assert.match(results, /data-team-op="followup"[^>]*data-task="c"/);
  assert.match(results, /data-team-op="fix-task"[^>]*data-task="c"/);
  assert.match(results, /&lt;img onerror/);
  assert.doesNotMatch(results, /<img onerror/);
  assert.equal(results.match(/done/g).length, 1);
  t.phase = "accepted";
  assert.doesNotMatch(teamHandoffs(t), /data-team-op="(fix-task|followup|edit-task|redirect)"/);
});

test("both clients default to auto reviews without independent review and preserve checkpoints in the plan editor and timeline", () => {
  const ctx = {teamAuto:true,teamReview:true,agents:[],lead:{provider:"codex"}};
  assert.equal(teamOptions(ctx).reviewPolicy,"auto");
  assert.equal(teamOptions(ctx).independentReview,undefined);
  assert.equal(teamOptions(ctx,{independentReview:true}).independentReview,true);
  assert.equal(teamOptions(ctx,{reviewPolicy:"all",isolate:true}).isolate,false);
  const dialog = teamSetup(ctx);
  assert.match(dialog,/value="auto" selected>全自动/);
  assert.match(dialog,/name="independentReview"/);
  assert.match(dialog,/逐步审核/);
  assert.match(dialog,/关键节点审核/);
  const autoDone = { ...dag("accepted"), routing:"auto", reviewPolicy:"auto", independentReview:false, steps:dag("accepted").steps.filter(s=>s.kind!=="review") };
  assert.doesNotMatch(teamCard(autoDone), /独立验收/);
  assert.doesNotMatch(teamGraph(autoDone), /独立验收/);
  assert.match(teamChecks(autoDone), /未开启独立验收/);
  assert.doesNotMatch(teamHandoffs(autoDone), /独立验收/);
  const t = {...team("planned"),orchestration:"dag",reviewPolicy:"key",reviewId:"gate"};
  t.steps=[{id:"gate",title:"方案",provider:"codex",round:t.round,kind:"inspect",review_after:true,status:"completed",
    summary:"<img src=x onerror=bad()>",depends_on:[],attempts:[{provider:"codex",attempt:1,tools:[],
    decision:{action:"return_step",feedback:"<script>code</script>",at:new Date().toISOString()}}]}];
  assert.equal(teamNodes(t)[0].review_after,true);
  assert.match(teamGraph(t),/完成后等你审核/);
  t.phase="awaiting_review";
  const card = teamCard(t);
  for (const op of ["approve_step","return_step","reassign_step"]) assert.ok(card.includes('data-team-op="'+op+'"'));
  assert.doesNotMatch(card,/<img src=x|data-team-op="accept"/);
  assert.doesNotMatch(teamHandoffs(t),/<script>/);
});

test("a paired phone edits, dispatches and follows up through the session supervisor", {timeout:24000}, async t => {
  const { mkdirSync, mkdtempSync, realpathSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { setTimeout:wait } = await import("node:timers/promises");
  const { MobileHost } = await import("../dist/phone/mobile.js");
  const { MobileClient } = await import("../web/remote.js");
  const { WebSocket } = await import("ws");
  const { createCore } = await import("../dist/core.js");
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-phone-team-")));
  const project = join(root,"project");
  mkdirSync(project);
  const agents = ["codex","claude","antigravity"].map(provider => ({ provider }));
  const team = { auto:false, isolate:false, agents, writer:agents[2], reviewer:agents[1], orchestration:"dag", reviewPolicy:"auto", independentReview:true };
  const packets = [], calls = [];
  const plan = { criteria:[{ id:"works", title:"Check both previews" }], reviewer:{provider:"claude",model:"opus",reason:"Independent check"}, nodes:[
    {id:"android", name:"Android", kind:"inspect", agent:"codex", instruction:"inspect Android", depends_on:[]},
    {id:"desktop", name:"Desktop", kind:"inspect", agent:"codex", instruction:"inspect desktop", depends_on:[]},
    {id:"patch", name:"Patch", kind:"write", agent:"antigravity", instruction:"fix", depends_on:["android","desktop"]},
  ] };
  const verdict = { checks:[{ id:"works", status:"passed", evidence:"Checked both previews" }] };
  let hold, failNextReview=false;
  const run = async turn => {
    calls.push(turn);
    if (failNextReview && turn.nodeId.endsWith("-review")) {
      failNextReview=false;
      throw new Error("fixture: dropped reply");
    }
    if (hold && turn.nodeId.endsWith("-android")) {
      const gate=hold;
      hold=undefined;
      gate.started.resolve(turn);
      await gate.done.promise;
    }
    const text = turn.nodeId.endsWith("-plan") ? JSON.stringify(plan) :
      turn.nodeId.endsWith("-review") ? JSON.stringify(verdict) : "Result for " + turn.nodeId;
    turn.onEvent({ kind:"text", text });
    await wait(20);
    return { text, threadId:turn.threadId ?? crypto.randomUUID(), inputTokens:10, outputTokens:2 };
  };
  const catalog = {codex:["gpt-main","gpt-read"],claude:["opus","sonnet"],antigravity:["gemini"]};
  const core = createCore(join(root,"store"),run,async () => agents.map(a => ({ id:a.provider, available:true, status:"signed_in" })),
    async provider => ({source:"cli",models:catalog[provider].map(id => ({id,name:id}))}));
  const host = new MobileHost({
    addresses:() => [], port:0,
    store:{ load:() => ({ devices:[] }), save() {} },
    dispatch:(method,body,device) => core.dispatch(method,body,{
      clientId:"mobile:"+device,canElevate:()=>false,confirmFull:async()=>false,
    }),
  });
  let client;
  t.after(async () => {
    client?.stop();
    await host.close();
    core.stop();
    rmSync(root, { recursive:true, force:true, maxRetries:3 });
  });
  core.subscribe(event => host.publish(event));
  await core.scan();
  const workspace_id = core.workspaces.add(project).id;
  await host.start("lan");
  const invite = host.issue().link;
  client = new MobileClient(
    { opening:() => JSON.stringify({ invite }), save:() => true, forget() {} },
    () => {}, url => new WebSocket(url, { origin:"http://127.0.0.1" }),
  );
  client.subscribe(p => packets.push(p), () => {});
  await client.start();
  const board = await client.rpc("overview");
  assert.equal(board.team_dag, true);
  assert.equal(board.team_auto, true);
  assert.equal(board.team_steer,true);
  assert.equal(board.team_access,true);
  let { session:{session_id:id} } = await client.rpc("session.create", {
    request_id:crypto.randomUUID(), workspace_id, provider:"codex", prompt:"fix preview", team,
  });
  const get = async () => (await client.rpc("session.get", { id })).session;
  const until = async phase => {
    for (let i = 0; i < 60; i++) {
      const session = await get();
      if (session.team.phase === phase) return session;
      if (session.team.phase === "blocked") assert.fail(session.team.error);
      await wait(45);
    }
    assert.fail("Did not reach " + phase);
  };
  const send = async (operation, params = {}) => (await client.rpc("session.command", {
    id, request_id:crypto.randomUUID(), revision:(await get()).revision, action:"team", operation, ...params,
  })).session;
  const draft = await until("planned");
  assert.match(teamCard(draft.team), /confirm-plan/);
  const nodes = teamNodes(draft.team);
  nodes[0].provider = "claude";
  nodes[0].model = "opus";
  const saved = await send("save_plan", { nodes });
  assert.match(teamGraph(saved.team), /opus/);
  assert.equal(calls.length, 1);
  await send("dispatch", { nodes:teamNodes(saved.team) });
  const ready = await until("ready");
  assert.match(teamCard(ready.team), /data-team-op="accept"/);
  for (const node of nodes.slice(0,2))
    assert.ok(packets.some(p => p.step_id === node.id && p.preview === "Result for " + node.id));
  await send("followup", { node_id:nodes[0].id, prompt:"double check Android" });
  const verified = await until("ready");
  assert.match(teamHandoffs(verified.team), /double check Android/);
  const child = node => calls.filter(c => c.nodeId === node.id);
  assert.ok(child(nodes[0])[1].threadId);
  assert.equal(child(nodes[1]).length, 1);
  assert.equal(child(nodes[2]).length, 2);
  assert.equal((await send("accept")).team.phase, "accepted");

  // Exercise the same paired transport with the role-free request generated by
  // the phone. The desktop resolves real model IDs from the host-side catalog.
  const auto = async (confirmPlan, reviewPolicy = "auto") => {
    const ctx = {teamAuto:board.team_auto, teamReview:board.team_review, agents:board.agents};
    const result = await client.rpc("session.create", {
      request_id:crypto.randomUUID(), workspace_id, provider:"codex", model:"gpt-main",
      prompt:"assign preview tasks", team:teamOptions(ctx, {confirmPlan,reviewPolicy,independentReview:true}),
    });
    id = result.session.session_id;
  };
  Object.assign(plan.nodes[0], {model:"gpt-read", reason:"Read Android"});
  Object.assign(plan.nodes[1], {model:"gpt-main", reason:"Check desktop"});
  Object.assign(plan.nodes[2], {model:"gemini", reason:"Implement patch"});
  const gate=hold={started:Promise.withResolvers(),done:Promise.withResolvers()};
  await auto(false);
  const target=await gate.started.promise;
  const steering=await send("steer",{node_id:target.nodeId,attempt:1,delivery:"queue",prompt:"Retest Android in portrait"});
  assert.equal(steering.team.steps.find(s=>s.id===target.nodeId).messages.at(-1).steering,"queued");
  gate.done.resolve();
  const continued=(await until("ready")).team.steps.find(s=>s.id===target.nodeId);
  assert.equal(continued.attempts.length,2);
  assert.ok(calls.some(c=>c.nodeId===target.nodeId && c.prompt.includes("Retest Android in portrait")));
  await send("accept");
  await auto(false);
  const automatic = (await until("ready")).team;
  assert.deepEqual(teamNodes(automatic).map(n => n.model), ["gpt-read","gpt-main","gemini"]);
  assert.match(teamHandoffs(automatic), /Read Android/);
  assert.match(teamCard(automatic), /Claude Code · opus/);
  assert.equal(calls.at(-1).model, "opus");
  assert.equal((await send("accept")).team.phase, "accepted");
  await auto(true);
  const pending = (await until("planned")).team;
  assert.match(teamGraph(pending), /edit-reviewer/);
  const updated = await send("save_plan", {nodes:teamNodes(pending), reviewer:{provider:"claude",model:"sonnet"}});
  assert.equal(updated.team.phase, "planned");
  assert.match(teamGraph(updated.team), /Claude Code · sonnet/);
  assert.doesNotMatch(teamGraph(updated.team), /Independent check/);
  assert.match(teamGraph(updated.team), /Read Android/);
  await send("dispatch", {nodes:teamNodes(updated.team)});
  await until("ready");
  assert.equal(calls.at(-1).model, "sonnet");
  assert.equal((await send("accept")).team.phase, "accepted");

  assert.equal(board.team_review,true);
  plan.nodes[0].review_after=true;
  await auto(false,"key");
  let held = await until("awaiting_review");
  const node_id = held.team.reviewId;
  assert.match(teamCard(held.team),/通过并继续/);
  assert.equal(calls.at(-1).nodeId,node_id);
  await send("return_step",{node_id,prompt:"补充手机端截图说明"});
  held = await until("awaiting_review");
  assert.match(calls.at(-1).prompt,/补充手机端截图说明/);
  await send("reassign_step",{node_id,provider:"claude",model:"sonnet"});
  held=await until("awaiting_review");
  assert.equal(calls.at(-1).provider,"claude");
  assert.equal(calls.at(-1).threadId,null);
  assert.ok(packets.some(p=>p.id===id && p.reviewPending));
  await send("approve_step",{node_id});
  await assert.rejects(core.dispatch("session.command", {id,action:"team",operation:"approve_step",node_id,
    request_id:crypto.randomUUID(),revision:held.revision}),{status:409});
  await until("ready");
  await send("accept");
  await auto(false,"all");
  for(let i=0;i<3;i++) {
    const current=await until("awaiting_review");
    assert.equal(calls.at(-1).nodeId,current.team.reviewId);
    await send("approve_step",{node_id:current.team.reviewId});
  }
  await until("ready");
  await send("accept");

  // The desktop ran the writer with Full access. A paired phone without
  // shell access can retry only the last verdict over the encrypted socket.
  delete plan.nodes[0].review_after;
  assert.equal(board.team_review_routes,true);
  verdict.checks[0].status="blocked";
  verdict.checks[0].evidence="Check portrait layout";
  await auto(false);
  const issue=await until("needs_fix");
  const readNode=issue.team.steps.find(s=>s.kind==="inspect");
  const reviewer={provider:readNode.provider,from_node_id:readNode.id};
  const start=calls.length;
  verdict.checks[0].status="unverified";
  await send("retry",{reviewer,prompt:"Check all breakpoints"});
  await until("needs_fix");
  assert.equal(calls.length,start+1);
  assert.equal(calls.at(-1).model,readNode.model);
  assert.match(calls.at(-1).prompt,/Check all breakpoints/);
  verdict.checks[0].status="passed";
  await send("resolve_check",{node_id:readNode.id,criterion_id:"works",prompt:"Capture 360px",reviewer});
  const fixed=await until("ready");
  assert.equal(calls.length,start+4);
  assert.match(calls[start+1].prompt,/Capture 360px/);
  assert.match(calls[start+1].prompt,/Check portrait layout/);
  assert.equal(fixed.team.steps.at(-1).attempts.length,3);
  await send("accept");

  failNextReview=true;
  const fromDesktop=await core.dispatch("session.create",{
    request_id:crypto.randomUUID(),workspace_id,provider:"codex",model:"gpt-main",mode:"full",
    prompt:"review the demo",team:{orchestration:"dag",routing:"auto",reviewPolicy:"auto",independentReview:true},
  },{clientId:"desktop",canElevate:()=>true,confirmFull:async()=>true});
  id=fromDesktop.session.session_id;
  const failed=await until("blocked");
  assert.equal(failed.team.fullAccess,true);
  assert.equal(failed.review_only_action,"retry");
  assert.equal(teamNeedsFullAccess(failed,"retry"),false);
  const before=calls.length;
  await send("retry",{reviewer:{provider:"codex",model:"gpt-read"}});
  const after=await until("ready");
  assert.equal(calls.length,before+1);
  assert.equal(calls.at(-1).mode,"read-only");
  assert.equal(calls.at(-1).allowElevated,undefined);
  const writer=after.team.steps.find(s=>s.kind==="write");
  assert.equal(writer.attempts.length,1);
  await assert.rejects(send("followup",{node_id:writer.id,prompt:"run another edit",review_only_action:"followup"}),/「project」的终端权限/);
  await send("accept");
});

test("child streams survive a delayed checkpoint and never cross retries or sessions", () => {
  const streams = teamPreviews();
  const ctx = { team:dag("implementing"), revision:7, id:"s" };
  const event = { id:"s", revision:8, step_id:"a", preview:"desktop" };
  streams.receive(ctx, event);
  streams.receive(ctx, { ...event, step_id:"b", preview:"mobile" });
  ctx.revision = 8;
  for (const step of ctx.team.steps.slice(1,3)) {
    step.attempts = [{attempt:1}];
    step.status = "running";
  }
  streams.sync(ctx);
  streams.receive(ctx, { ...event, revision:7, preview:"stale" });
  streams.receive(ctx, { ...event, id:"another", preview:"other" });
  assert.equal(streams.get("a"), "desktop");
  assert.equal(streams.get("b"), "mobile");
  ctx.team.steps[1].attempts.push({ attempt:2 });
  ctx.revision++;
  streams.sync(ctx);
  assert.equal(streams.get("a"), "");
  assert.equal(streams.get("b"), "mobile");
  streams.sync({ ...ctx, id:"next" });
  assert.equal(streams.get("b"), "");
});

