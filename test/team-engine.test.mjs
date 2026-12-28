import assert from "node:assert/strict";
import { test } from "node:test";
import { createTeam, executeTeam, isTeamRunning, recoverTeam, updateTeam } from "../dist/dag/team.js";

const target = provider => ({ provider });
function start(options = {}) {
  return createTeam("实现文本搜索", { provider: "codex", model: "gpt-5.4", effort: "high" }, {
    writer: target("antigravity"), reviewer: target("claude"), auto: false, ...options,
  });
}

const planned = { criteria: [{ id: "c1", title: "能够按原文搜索" }] };
const check = (status, id = "c1", evidence = "核对了结果页上的关键字") => ({ id, status, evidence });
const review = (...checks) => ({ summary: "独立核验结论", checks });
const passed = review(check("passed"));
const fail = review(check("failed", "c1", "result.ts 没有查询逻辑"));
const result = value => ({
  text: typeof value === "string" ? value : JSON.stringify(value),
  inputTokens: 2, outputTokens: 4, threadId: "must-never-be-stored",
});

async function execute(team, answers, options = {}) {
  const calls = [], snapshots = [], previews = [];
  await executeTeam(team, {
    signal: new AbortController().signal, directory: "scratch", ownerId: "chat", workspaceId: "project",
    context: "之前的对话", save: s => snapshots.push(s), preview: p => previews.push(p),
    run: async turn => {
      calls.push(turn);
      const answer = answers[calls.length - 1];
      return result(typeof answer === "function" ? await answer(turn) : answer);
    },
    ...options,
  });
  assert.equal(calls.length, answers.length);
  return { team: snapshots.at(-1), calls, snapshots, previews };
}

test("team planner supplies a real graph but cannot change agents, model, permissions or test settings", async () => {
  const original = start({ writer: { provider: "antigravity", model: "my-model" } });
  const node = (id, depends_on) => ({
    id, name: id, depends_on, instruction: "按要求编写 " + id,
    agent: "codex", model: "--inject", mode: "full", allowElevated: true,
  });
  let tests = 0;
  const plan = { ...planned, nodes: [node("ui", ["search"]), node("search", []), node("doc", [])] };
  const { team, calls, snapshots } = await execute(original, [plan, "查询完成", "文档完成", "界面完成", passed],
    { test: () => { tests++; } });
  assert.equal(tests, 0);
  assert.equal(team.phase, "ready");
  assert.equal(team.steps.at(-1).summary.includes("独立核验结论"), true);
  assert.equal(updateTeam(team, { action: "accept" }).phase, "accepted");
  assert.equal(team.phase, "ready");
  assert.deepEqual(calls.map(c => c.provider), ["codex", "antigravity", "antigravity", "antigravity", "claude"]);
  assert.deepEqual(calls.map(c => c.mode), ["read-only", "default", "default", "default", "plan"]);
  assert.equal(calls[0].effort, "high");
  assert.equal(calls[1].model, "my-model");
  assert.equal(calls.every(c => c.threadId === null && !c.allowElevated && c.workspaceId === "project" && c.ownerId === "chat"), true);
  assert.match(calls[3].prompt, /查询完成/);
  assert.match(calls.at(-1).prompt, /能够按原文搜索/);
  assert.match(calls.at(-1).prompt, /界面完成/);
  assert.deepEqual(team.steps[3].depends_on, [team.steps[1].id]);
  assert.deepEqual(team.steps[4].depends_on, [team.steps[2].id, team.steps[3].id]);
  assert.deepEqual(team.steps.map(s => s.attempts[0].usage.source), ["plan", "node", "node", "node", "review"]);
  assert.deepEqual(original, start({ writer: { provider: "antigravity", model: "my-model" } }));
  assert.equal(snapshots[0].steps[0].status, "running");
  assert.equal(snapshots[0].steps.length, 1);
  assert.equal(snapshots[1].steps[0].status, "completed");
  assert.equal(isTeamRunning(snapshots[1]), true);
  assert.equal(isTeamRunning(team), false);
});

test("project access is withheld from roles without a read-only mode and from all text-only turns", async () => {
  const initial = createTeam("文本", target("antigravity"), {
    writer: target("codex"), reviewer: target("gemini"), auto: false,
  });
  const { calls, team } = await execute(initial, [planned, "正文", passed]);
  assert.deepEqual(calls.map(c => c.workspaceId), [undefined, "project", undefined]);
  assert.equal(team.phase, "needs_fix");
  assert.equal(team.criteria[0].status, "unverified");
  const text = await execute(start(), [planned, "正文", passed], { workspaceId: undefined });
  assert.equal(text.calls.every(c => !c.workspaceId && c.mode === "default"), true);
  assert.equal(text.team.phase, "ready");
});

test("early check-only amendment isolates the original implementation from new verification requirements", async () => {
  const amended = updateTeam(start({ auto: true }), { action: "amend", scope: "check", prompt: "核查拼音" });
  const extra = { criteria: [{ id: "c2", title: "支持拼音" }] };
  const { calls, team } = await execute(amended, [planned, "已交付", extra, review(check("passed"), check("failed", "c2"))]);
  assert.deepEqual(calls.map(c => c.provider), ["codex", "antigravity", "codex", "claude"]);
  assert.doesNotMatch(calls[0].prompt + calls[1].prompt, /拼音/);
  assert.match(calls[2].prompt, /核查拼音/);
  assert.equal(team.phase, "needs_fix");
  assert.equal(team.autoRepairs, 0);
});

test("test runner rejection blocks the step without retrying or exposing process diagnostics", async () => {
  let attempts = 0;
  const { team } = await execute(start({ test: true, auto: true }), [planned, "交付"], {
    test: async () => { attempts++; throw new Error("private-command-output"); },
  });
  assert.equal(attempts, 1);
  assert.equal(team.phase, "blocked");
  assert.equal(team.autoRepairs, 0);
  assert.doesNotMatch(JSON.stringify(team), /private-command-output/);
  const retried = await execute(updateTeam(team, { action: "retry" }), [passed], {
    test: async () => ({ passed: true, output: "all tests passed" }),
  });
  assert.equal(retried.team.phase, "ready");
  assert.equal(retried.calls[0].provider, "claude");
});

test("only defects enter repair, blocked checks can be reviewed again without rewriting", async () => {
  const plan = { criteria: [...planned.criteria, { id:"tool", title:"工具验证" }, { id:"approval", title:"人工核对" }] };
  const pending = [check("blocked","tool","工具不可用"), check("unverified","approval","待用户签收")];
  const { team, calls } = await execute(start({ auto:true }), [plan, "交付",
    review(...fail.checks,...pending), "修复", review(check("passed"),...pending)]);
  assert.match(calls[3].prompt, /result.ts/);
  assert.doesNotMatch(calls[3].prompt, /工具不可用|待用户签收|工具验证|人工核对/);
  assert.throws(() => updateTeam(team, { action:"repair" }), { status:409 });
  const verified = updateTeam(team, { action:"verify", criterion_id:"approval" });
  const retry = updateTeam(verified, { action:"retry" });
  const result = await execute(retry, [review(check("passed"),check("passed","tool"),pending[1])]);
  assert.deepEqual(result.calls.map(c=>c.provider), ["claude"]);
  assert.equal(result.team.criteria[2].status, "manual");
  assert.equal(result.team.phase, "ready");
});

test("repair receives only failed checks as issues and preserves the previous evidence", async () => {
  const { team, calls } = await execute(start({ auto: true }), [planned, "初次交付", fail, "已修复", passed]);
  assert.equal(team.phase, "ready");
  assert.match(calls[3].prompt, /result.ts 没有查询逻辑/);
  assert.match(team.steps[2].summary, /result.ts 没有查询逻辑/);
  assert.equal(team.autoRepairs, 1);
});

test("a failed host test cannot be overridden and automatic repair is scoped and capped at one", async () => {
  let tests = 0;
  const { team, calls } = await execute(start({ test: true, auto: true }),
    [planned, "交付", passed, "修复", passed], {
      test: async () => ({ passed: false, output: "fixture failed #" + ++tests }),
    });
  assert.equal(tests, 2);
  assert.equal(team.phase, "needs_fix");
  assert.equal(team.autoRepairs, 1);
  assert.equal(team.round, 2);
  assert.match(calls[2].prompt, /fixture failed #1/);
  assert.match(calls[3].prompt, /fixture failed #1/);
  assert.match(calls[4].prompt, /fixture failed #2/);
  assert.equal(team.criteria.at(-1).status, "failed");
  assert.throws(() => updateTeam(team, { action: "verify", criterion_id: "host-test" }));
  assert.throws(() => updateTeam(team, { action: "accept" }));
  const assigned = updateTeam(team, { action: "repair", writer: target("claude"), reviewer: target("codex") });
  const fixed = await execute(assigned, ["补丁", passed], { test: async () => ({ passed: true, output: "all green" }) });
  assert.equal(fixed.team.phase, "ready");
  assert.deepEqual(fixed.calls.map(c => c.provider), ["claude", "codex"]);
  assert.match(fixed.calls[1].prompt, /all green/);
  assert.equal(team.writer.provider, "antigravity");
});

test("a new reviewer cannot override a failing host test, but routing to a writer runs the test again",async()=>{
  const initial=start({orchestration:"dag",reviewPolicy:"auto",test:true,independentReview:true,
    agents:[target("codex"),target("claude"),target("antigravity")]});
  const nodes=[
    {id:"read",name:"Read",agent:"codex",kind:"inspect",instruction:"inspect",depends_on:[]},
    {id:"write",name:"Edit",agent:"antigravity",kind:"write",instruction:"implement",depends_on:["read"]},
  ];
  const plan=await execute(initial,[{...planned,nodes}]);
  const original=await execute(updateTeam(plan.team,{action:"dispatch"}),["检查","实现",passed],{
    test:async()=>({passed:false,output:"search.spec failed"}),
  });
  const [ ,read,write ]=original.team.steps;
  const reassigned=updateTeam(original.team,{action:"retry",reviewer:{provider:"codex",from_node_id:read.id}});
  const retry=await execute(reassigned,[passed],{test:()=>assert.fail("Read-only verification ran the project test")});
  assert.equal(retry.team.phase,"needs_fix");
  assert.equal(retry.team.criteria.at(-1).status,"failed");
  const route={action:"resolve_check",criterion_id:"host-test"};
  assert.throws(()=>updateTeam(retry.team,{...route,node_id:read.id}));
  const assigned=updateTeam(retry.team,{...route,node_id:write.id});
  let runs=0;
  const fixed=await execute(assigned,["补丁",passed],{test:async()=>{
    runs++;
    return {passed:true,output:"search.spec passed"};
  }});
  assert.equal(runs,1);
  assert.match(fixed.calls[0].prompt,/search.spec failed/);
  assert.match(fixed.calls[1].prompt,/search.spec passed/);
  assert.equal(fixed.team.phase,"ready");
  assert.equal(fixed.team.steps[1].attempts.length,1);
});

test("manual verification is restricted to unverified checks, no automatic repair for uncertain evidence", async () => {
  const { team } = await execute(start({ auto: true }), [planned, "交付", review(check("unverified"))]);
  assert.equal(team.phase, "needs_fix");
  const verified = updateTeam(team, { action: "verify", criterion_id: "c1" });
  assert.equal(verified.phase, "ready");
  assert.equal(verified.criteria[0].status, "manual");
  assert.throws(() => updateTeam(verified, { action: "verify", criterion_id: "c1" }));
  assert.throws(() => updateTeam(team, { action: "accept" }));
  const blocked = await execute(start({ auto: true }), [planned, "交付", review(check("blocked"))]);
  assert.throws(() => updateTeam(blocked.team, { action: "verify", criterion_id: "c1" }));
});

test("malformed acceptance reports block and only the reviewer is retried", async () => {
  for (const invalid of ["looks good", {}, review(), review(check("manual")), review(check("passed", "another")),
    review(check("passed"), check("failed")), review(check("passed", "c1", ""))]) {
    const { team } = await execute(start({ auto: true }), [planned, "交付", invalid]);
    assert.equal(team.phase, "blocked");
    assert.equal(team.criteria[0].status, "pending");
    assert.throws(() => updateTeam(team, { action: "accept" }));
    const retry = await execute(updateTeam(team, { action: "retry" }), [passed]);
    assert.equal(retry.calls[0].provider, "claude");
    assert.equal(retry.team.steps.at(-1).attempts.length, 2);
    assert.equal(retry.team.phase, "ready");
  }
});

test("invalid or cyclic plans cannot launch any implementation", async () => {
  const node = { id: "a", name: "a", instruction: "a", depends_on: ["a"] };
  for (const plan of ["ok", { ...planned, nodes: [node] }, { criteria: [] }, { criteria: [...planned.criteria, ...planned.criteria] }]) {
    const { team } = await execute(start(), [plan]);
    assert.equal(team.phase, "blocked");
    assert.equal(team.steps.length, 1);
    assert.deepEqual(team.criteria, []);
  }
});

test("restart, pause and cancellation preserve completed writes and discard stale callbacks", async () => {
  const controller = new AbortController();
  const { snapshots, previews } = await execute(start(), [planned, "已经写入", turn => {
    controller.abort();
    turn.onEvent({ kind: "text", text: "过期数据" });
    return passed;
  }], { signal: controller.signal });
  const running = snapshots.at(-1);
  assert.equal(running.phase, "reviewing");
  assert.deepEqual(previews, []);
  for (const paused of [recoverTeam(running), updateTeam(running, { action: "pause" })]) {
    assert.equal(paused.phase, "paused");
    assert.equal(paused.steps.at(-1).attempts[0].status, "interrupted");
    const resumed = await execute(updateTeam(paused, { action: "resume" }), [passed]);
    assert.equal(resumed.calls[0].provider, "claude");
    assert.equal(resumed.team.steps[1].attempts.length, 1);
    assert.equal(resumed.team.phase, "ready");
  }
  const cancelled = updateTeam(running, { action: "cancel" });
  assert.throws(() => updateTeam(cancelled, { action: "resume" }));
  assert.equal(cancelled.phase, "cancelled");
});

test("check amendment interrupts a live writer without further writes, patch amendment scopes a new graph", async () => {
  const { snapshots } = await execute(start({ auto: true }), [planned, "已经写入", passed]);
  const amended = updateTeam(snapshots[1], { action: "amend", scope: "check", prompt: "检查大写匹配" });
  const extra = { criteria: [{ id: "c2", title: "验证大写字符" }] };
  const checked = await execute(amended, [extra, review(check("failed"), check("passed", "c2"))]);
  assert.equal(checked.team.steps[1].status, "interrupted");
  assert.deepEqual(checked.calls.map(c => c.provider), ["codex", "claude"]);
  assert.equal(checked.team.phase, "needs_fix");
  assert.equal(checked.team.autoRepairs, 0);
  const patch = updateTeam(checked.team, { action: "amend", scope: "patch", prompt: "实现大写匹配" });
  const fixed = await execute(patch, [{ criteria: [{ id: "c3", title: "大写匹配生效" }] }, "小范围修复",
    review(check("passed"), check("passed", "c2"), check("passed", "c3"))]);
  assert.equal(fixed.team.phase, "ready");
  assert.match(fixed.calls[1].prompt, /实现大写匹配/);
  assert.equal(fixed.team.criteria.length, 3);
  assert.equal(fixed.team.amendments[0].scope, "check");
});

test("activity history uses stable local slots, drops secrets and limits tools and attempts", async () => {
  const key = "sk-0123456789secret";
  const record = turn => {
    for (let i = 0; i < 23; i++) turn.onEvent({
      kind: "activity", text: key, toolCall: i, tool: { kind: "edit", status: "running", targets: [key], raw: key },
    });
    turn.onEvent({ kind: "activity", text: key, toolCall: 0, tool: { kind: "edit", status: "completed" } });
    turn.onEvent({ kind: "text", text: key });
    return key;
  };
  let { team, previews } = await execute(start(), [planned, record, "bad"]);
  const a = team.steps[1].attempts[0];
  assert.equal(a.tools.length, 16);
  assert.equal(a.tools_truncated, true);
  assert.equal(a.tools[0].tool.status, "completed");
  assert.equal(a.tools[1].tool.status, "unknown");
  for (let i = 0; i < 6; i++) ({ team } = await execute(updateTeam(team, { action: "retry" }), ["bad"]));
  assert.equal(team.steps.at(-1).attempts.length, 5);
  assert.equal(team.steps.at(-1).attempts.at(-1).attempt, 7);
  assert.doesNotMatch(JSON.stringify({ team, previews }), /sk-0123456789secret|must-never-be-stored/);
  assert.throws(() => start({ writer: { provider: "codex", model: "--full" } }));
  assert.throws(() => start({ writer: { provider: "codex", effort: "--full" } }));
  assert.throws(() => start({ reviewer: { provider: "test" } }));
});
