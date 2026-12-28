import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { publicTeam, Sessions } from "../dist/agents/index.js";
import { createTeam, executeTeam, recoverTeam, updateTeam } from "../dist/dag/team.js";
import { id, node, options, result, session, task } from "./fixtures/controlled-team.mjs";

const plan = (nodes, extra) => createTeam("确认本轮交付", { provider: "codex" }, options(nodes, extra));
const verdict = { checks: [{ id: "c1", status: "passed", evidence: "本轮检查通过" }] };
const proposal = {
  proposed_by: id("a"), proposal_id: "new-work", reason: "增加验证", add_nodes: [task("extra")],
};
const approve = { proposal_id: proposal.proposal_id, approve: true };

test("preview evidence and mailbox updates keep both live jobs, their join and the original reviewer", async t => {
  const { calls, cmd, get } = await session(t, [task("a"), task("b"), task("c", ["a", "b"], { kind: "write" })], {
    independentReview: true, blueprint: {
      nodes: [task("a"), task("b"), task("c", ["a", "b"], { kind: "write" })],
      criteria: [{ id: "c1", title: "已核对" }],
    },
  });
  assert.equal(calls.length, 2);
  const preview = { url:"http://127.0.0.1:3000/demo?ticket=private#fragment", passed: true, summary: "首屏已加载", request_id: randomUUID(), revision: get().revision };
  cmd("record_preview_check", preview);
  cmd("record_preview_check", preview);
  assert.equal(get().team.preview_checks[0].url,"http://127.0.0.1:3000/demo");
  assert.throws(() => cmd("record_preview_check", { passed: true, summary: "" }), { status: 400 });
  const pushed = [];
  calls[1].onCollabPushReady(m => pushed.push(m));
  cmd("agent_message", { message_id: "msg", from_node: id("a"), to_node: id("b"), body: "校对接口" });
  cmd("cancel_subtasks", { node_id: id("a") });
  assert.equal(get().team.phase, "implementing");
  assert.deepEqual(calls.map(c => c.signal.aborted), [false, false]);
  assert.deepEqual(pushed.map(m => m.body), ["校对接口"]);
  await calls[0].finish("资料A");
  assert.equal(calls.length, 2);
  await calls[1].finish("资料B");
  assert.equal(calls[2].nodeId, id("c"));
  assert.match(calls[2].prompt, /资料A.*资料B/);
  cmd("record_preview_check", { passed: true, summary: "正在写入" });
  assert.equal(calls[2].signal.aborted, false);
  await calls[2].finish();
  assert.deepEqual(JSON.parse(calls[3].prompt.split("\n").at(-1)).preview_checks.map(c => c.summary), ["首屏已加载", "正在写入"]);
  await calls[3].finish(verdict);
  assert.equal(cmd("accept").team.phase, "accepted");
  assert.equal(get().team.mailbox.length, 1);
  assert.ok(get().team.steps.every(s => s.status === "completed"));
});

test("a live proposal drains outstanding calls and cannot be approved mid-flight", async t => {
  const { calls, cmd, get } = await session(t, [task("a"), task("b")]);
  cmd("propose_replan", proposal);
  assert.throws(() => cmd("decide_replan", approve), { status: 409 });
  assert.ok(calls.every(c => !c.signal.aborted));
  await Promise.all(calls.map(c => c.finish()));
  assert.equal(get().team.phase, "paused");
  cmd("decide_replan", approve);
  await settle();
  assert.equal(calls[2].nodeId, id("extra"));
  await calls[2].finish();
  assert.equal(get().team.phase, "accepted");
});

for (const change of ["replan", "delegate"]) {
  test(change + " after a passed verdict resets evidence and requires new work and a fresh verdict", async t => {
    const { calls, cmd, get } = await session(t, [task("a")], { independentReview: true });
    await calls[0].finish();
    await calls[1].finish(verdict);
    assert.equal(get().team.phase, "ready");
    if (change === "replan") {
      cmd("propose_replan", proposal);
      assert.throws(() => cmd("accept"), { status: 409 });
      cmd("decide_replan", approve);
    } else {
      cmd("delegate_subtask", { ...task("extra"), parent_node_id: id("a"), subtask_id: "extra" });
    }
    await settle();
    assert.equal(get().team.phase, "implementing");
    assert.equal(get().team.criteria[0].status, "pending");
    assert.equal(get().team.criteria[0].evidence, "");
    assert.throws(() => cmd("accept"), { status: 409 });
    assert.equal(calls[2].nodeId, id("extra"));
    await calls[2].finish("新证据");
    assert.equal(calls[3].nodeId, "r1-review");
    assert.match(calls[3].prompt, /新证据/);
    assert.throws(() => cmd("accept"), { status: 409 });
    await calls[3].finish(verdict);
    const delivered = cmd("accept").team;
    assert.ok(delivered.steps.every(s => s.status === "completed"));
    assert.equal(delivered.steps.at(-1).attempts.length, 2);
  });
}

async function execute(team, run, extra = {}) {
  let saved;
  await executeTeam(team, {
    ownerId: "test", directory: "temp", context: "", preview() {}, signal: new AbortController().signal,
    save: value => { saved = value; }, run: async turn => result(await run(turn)), ...extra,
  });
  return saved;
}

test("accept checks the current graph, required gates, host test and review version independently of the phase label", async () => {
  const ready = await execute(plan([task("a")], { independentReview: true, test: true }),
    turn => turn.nodeId === "r1-review" ? verdict : "ok", { workspaceId: "ws", test: async () => ({ passed: true, output: "ok" }) });
  assert.equal(updateTeam(ready, { action: "accept" }).phase, "accepted");
  for (const mutate of [
    team => { node(team, "a").review_after = true; },
    team => { team.steps.find(s => s.kind === "test").passed = false; },
    team => { team.versions.at(-1).version++; },
    ...["running", "pending", "interrupted", "failed"].flatMap(status =>
      ["inspect", "test", "review"].map(kind => team => { team.steps.find(s => s.kind === kind).status = status; })),
  ]) {
    const broken = structuredClone(ready);
    mutate(broken);
    assert.throws(() => updateTeam(broken, { action: "accept" }), { status: 409 });
  }
});

test("an orphaned running writer is never treated as delivered or automatically reissued", async () => {
  const interrupted = plan([task("write", [], { kind: "write" })]);
  node(interrupted, "write").status = "running";
  const saved = await execute(interrupted, () => assert.fail("orphaned write was issued again"));
  assert.equal(saved.phase, "paused");
  assert.equal(node(saved, "write").recovery.state, "uncertain");
  assert.throws(() => updateTeam(saved, { action: "resume" }), { status: 409 });
});

test("an approved addition reruns the host test and a new failure prevents delivery", async () => {
  const checks = [];
  const run = turn => turn.nodeId === "r1-review" ? verdict : "implemented";
  const host = passed => ({ workspaceId: "ws", test: async () => {
    checks.push(passed);
    return { passed, output: passed ? "green" : "red" };
  } });
  const first = await execute(plan([task("a")], { independentReview: true, test: true }), run, host(true));
  assert.equal(first.phase, "ready");
  const proposed = updateTeam(first, { action: "propose_replan", ...proposal });
  const next = updateTeam(proposed, { action: "decide_replan", ...approve });
  const testStep = next.steps.find(s => s.kind === "test");
  assert.equal(testStep.passed, undefined);
  assert.ok(testStep.depends_on.includes(id("extra")));
  assert.ok(next.criteria.every(c => c.status === "pending" && !c.evidence));
  const failed = await execute(next, run, host(false));
  assert.deepEqual(checks, [true, false]);
  assert.equal(failed.phase, "needs_fix");
  assert.equal(failed.criteria.find(c => c.id === "host-test").status, "failed");
  assert.throws(() => updateTeam(failed, { action: "accept" }), { status: 409 });
});

test("proposal cost includes a new verdict and adjusts after the owner raises the budget", async () => {
  const first = await execute(plan([task("a")], { independentReview: true, budget: { calls: 3 } }),
    turn => turn.nodeId === "r1-review" ? verdict : "ok");
  const proposed = updateTeam(first, { action: "propose_replan", ...proposal });
  assert.equal(proposed.replans[0].impact.estimated_extra_calls, 2);
  assert.equal(publicTeam(proposed).replans[0].impact.budget_ok, false);
  assert.throws(() => updateTeam(proposed, { action: "decide_replan", ...approve }), { status: 409 });
  const raised = updateTeam(proposed, { action: "budget", budget: { calls: 4 } });
  assert.equal(publicTeam(raised).replans[0].impact.budget_ok, true);
  assert.equal(updateTeam(raised, { action: "decide_replan", ...approve }).phase, "implementing");
});

test("keeping an interrupted parent write cannot release downstream nodes before its delegated check", async () => {
  const team = plan([task("writer", [], { kind: "write" }), task("after", ["writer"])]);
  const writer = node(team, "writer");
  writer.status = "running";
  writer.attempts.push({ status: "running", attempt: 1, tools: [], started_at: new Date().toISOString() });
  const child = node(plan([task("child")]), "child");
  child.parent_node_id = writer.id;
  writer.depends_on.push(child.id);
  team.steps.splice(team.steps.indexOf(writer), 0, child);
  const confirmed = updateTeam(recoverTeam(team), {
    action: "confirm_recovery", node_id: writer.id, resolution: "keep_completed",
  });
  assert.ok(node(confirmed, "writer").awaitingSubtasks);
  const order = [];
  const end = await execute(updateTeam(confirmed, { action: "resume" }), turn => {
    order.push(turn.nodeId);
    return "done";
  });
  assert.equal(end.phase, "accepted");
  assert.deepEqual(order, [child.id, id("after")]);
});

test("old accepted or blocked records with an orphaned write reopen once and require confirmation", async t => {
  for (const phase of ["accepted", "blocked"]) {
    const { calls, get, root } = await session(t, [task("write", [], { kind: "write" })]);
    const sid = get().session_id;
    const file = join(root, "sessions", sid + ".json");
    const snapshot = JSON.parse(readFileSync(file, "utf8"));
    await calls[0].finish();
    snapshot.team.phase = phase;
    snapshot.status = phase === "accepted" ? "idle" : "failed";
    writeFileSync(file, JSON.stringify(snapshot));
    const restarted = new Sessions(root, () => assert.fail("must never auto-dispatch"));
    t.after(() => restarted.stop());
    const recovered = restarted.get(sid).session;
    assert.equal(recovered.team.phase, "paused");
    assert.equal(recovered.status, "interrupted");
    assert.equal(node(recovered.team, "write").recovery.state, "uncertain");
    assert.equal(restarted.get(sid).session.revision, snapshot.revision + 1);
    assert.throws(() => restarted.teamCommand(sid, {
      operation: "resume", request_id: randomUUID(), revision: recovered.revision,
    }), { status: 409 });
  }
});

test("a legacy acceptance with pending work no longer skips work or trusts old evidence on restart", async () => {
  const calls = [];
  const run = turn => {
    calls.push(turn.nodeId);
    return turn.nodeId === "r1-review" ? verdict : "ok";
  };
  const stale = await execute(plan([task("a")], { independentReview: true }), run);
  const extra = plan([task("extra")]).steps.find(s => s.id === id("extra"));
  stale.steps.splice(-1, 0, extra);
  for (const phase of ["ready", "accepted"]) {
    calls.length = 0;
    const paused = recoverTeam({ ...stale, phase });
    assert.equal(paused.phase, "paused");
    assert.equal(paused.criteria[0].evidence, "");
    assert.equal(paused.steps.at(-1).status, "pending");
    const done = await execute(updateTeam(paused, { action: "resume" }), run);
    assert.deepEqual(calls, [id("extra"), "r1-review"]);
    assert.equal(done.phase, "ready");
    assert.deepEqual(recoverTeam(done), done);
  }
});

const branch = [
  task("primary"), task("backup", ["primary"], { when: { node_id: "primary", outcome: "failed" } }),
  task("must", ["primary"]), task("other"),
];
test("retry and skip require confirmation after a real conditional write, preserving files and receipts", async t => {
  const root = mkdtempSync(join(tmpdir(), "ade-write-receipt-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const file = join(root, "published.txt");
  // The join waits for the conditional writer, then still requires primary.
  const first = await execute(plan([
    task("primary"),
    task("apply", ["primary"], { kind: "write", when: { node_id: "primary", outcome: "failed" } }),
    task("must", ["primary", "apply"]),
  ]), turn => {
    if (turn.nodeId === id("primary")) throw Error("unavailable");
    assert.equal(turn.nodeId, id("apply"));
    writeFileSync(file, "old write");
    return "old write";
  });
  assert.equal(first.phase, "blocked");
  const apply = node(first, "apply");
  assert.equal(apply.status, "completed");
  const view = publicTeam(first);
  assert.deepEqual(view.retryWriteIds, [apply.id]);
  assert.deepEqual(node(view, "primary").skipWriteIds, [apply.id]);
  for (const action of ["retry", "skip_node"]) {
    const command = { action, node_id: id("primary") };
    assert.throws(() => updateTeam(first, command), { status: 409, message: /apply/ });
    const next = updateTeam(first, { ...command, confirm_invalidated_writes: true });
    const done = await execute(next, turn => {
      assert.notEqual(turn.nodeId, apply.id);
      assert.doesNotMatch(turn.prompt, /old write/);
      return "ok";
    });
    assert.equal(done.phase, "accepted");
    assert.equal(node(done, "apply").status, "skipped");
    assert.deepEqual(node(done, "apply").attempts, apply.attempts);
    assert.ok(node(done, "apply").messages[0].superseded);
    assert.equal(readFileSync(file, "utf8"), "old write");
  }
  const retry = updateTeam(first, { action: "retry", confirm_invalidated_writes: true });
  const repeated = await execute(retry, turn => {
    if (turn.nodeId === id("primary")) throw Error("still unavailable");
    assert.equal(turn.nodeId, id("apply"));
    assert.doesNotMatch(turn.prompt, /old write/);
    writeFileSync(file, "confirmed second write");
    return "new result";
  });
  assert.equal(repeated.phase, "blocked");
  assert.equal(node(repeated, "apply").attempts.length, 2);
  assert.equal(readFileSync(file, "utf8"), "confirmed second write");
});

for (const action of ["retry", "skip_node", "replay_node"]) {
  test(action + " invalidates the old failure branch before any downstream file write", async t => {
    const root = mkdtempSync(join(tmpdir(), "ade-alternate-"));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const file = join(root, "fallback.txt");
    const tasks = [...branch, task("report", ["backup"]), task("apply", ["report"], { kind: "write" })];
    const calls = [];
    const run = turn => {
      calls.push(turn.nodeId);
      if (turn.nodeId === id("primary") && calls.filter(key => key === turn.nodeId).length === 1) throw Error("unavailable");
      if (turn.nodeId === id("apply")) writeFileSync(file, "bad");
      return "receipt " + turn.nodeId;
    };
    const first = await execute(plan(tasks), run);
    assert.equal(first.phase, "blocked");
    assert.equal(node(first, "report").status, "completed");
    const next = updateTeam(first, { action, node_id: id("primary") });
    const done = await execute(next, run);
    assert.equal(existsSync(file), false);
    assert.equal(done.phase, "accepted", done.error);
    for (const key of ["backup", "report", "apply"]) assert.equal(node(done, key).status, "skipped");
    assert.equal(node(done, "backup").attempts.length, 1);
    assert.equal(node(done, "other").attempts.length, 1);
  });
}

test("quorum votes and summaries are recomputed when a conditional parent changes", async () => {
  for (const action of ["retry", "skip_node"]) {
    for (const min of [1, 2]) {
      const first = await execute(plan([...branch,
        task("ship", ["other", "backup"], { kind: "write", join_policy: "quorum", join_quorum: min }),
      ]), turn => {
        if (turn.nodeId === id("primary")) throw Error("unavailable");
        return "receipt " + turn.nodeId;
      });
      const sent = [];
      const done = await execute(updateTeam(first, { action, node_id: id("primary") }), turn => {
        if (turn.nodeId === id("ship")) sent.push(turn.prompt);
        return "ok";
      });
      assert.equal(sent.length, min === 1 ? 1 : 0);
      assert.equal(done.phase, min === 1 ? "accepted" : "blocked");
      assert.doesNotMatch(sent.join(""), /receipt r1-task-backup/);
    }
  }
});

test("recovery confirmation is a single decision per interruption, with and without a human gate", async () => {
  for (const review_after of [false, true]) {
    const team = plan([task("writer", [], { kind: "write", review_after })], { reviewPolicy: "key" });
    const writer = node(team, "writer");
    writer.status = "running";
    writer.attempts.push({ status: "running", tools: [], attempt: 1, started_at: new Date().toISOString() });
    const paused = recoverTeam(team);
    const confirm = resolution => ({ action: "confirm_recovery", node_id: writer.id, resolution });
    for (const resolution of ["retry", "keep_completed"]) {
      const confirmed = updateTeam(paused, confirm(resolution));
      assert.throws(() => updateTeam(confirmed, confirm(resolution === "retry" ? "keep_completed" : "retry")), { status: 409 });
      let count = 0;
      const done = await execute(updateTeam(confirmed, { action: "resume" }), () => { count++; return "ok"; });
      assert.equal(count, resolution === "retry" ? 1 : 0);
      assert.equal(done.phase, review_after ? "awaiting_review" : "accepted");
    }
  }
});
