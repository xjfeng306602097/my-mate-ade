import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { id, node, session, task } from "./fixtures/controlled-team.mjs";

const ask = {
  action: "agent_message", message_id: "m1", kind: "request", to_node: id("a"), body: "Need Alpha",
  wait_for_reply: true, consult_completed: true, timeout_ms: 1000,
};
const series = [task("a"), task("b", ["a"])];

test("two agents can use the same local message number without crossing replies", async t => {
  const { calls, get } = await session(t, [...series, task("c", ["a"])]);
  await calls[0].finish("original");
  const questions = [
    calls[1].onCollabRequest(ask),
    calls[2].onCollabRequest({ ...ask, body: "Need Beta" }),
  ];
  await settle();
  assert.equal(calls.length, 5);
  await calls[4].finish(calls[4].prompt.includes("Need Beta") ? "Beta" : "Alpha");
  await calls[3].finish(calls[3].prompt.includes("Need Alpha") ? "Alpha" : "Beta");
  const replies = await Promise.all(questions);
  assert.deepEqual(replies.map(r => r.reply.body), ["Alpha", "Beta"]);
  assert.notEqual(replies[0].message_id, replies[1].message_id);
  const mailbox = get().team.mailbox;
  for (const reply of mailbox.filter(m => m.kind === "reply")) {
    const request = mailbox.find(m => m.id === reply.in_reply_to);
    assert.equal(reply.to_node, request.from_node);
    assert.equal(request.reply_body, reply.body);
  }
});

test("retries share a single in-flight consultation and replay its answer without extra calls", async t => {
  const { calls, get } = await session(t, series, { budget: { calls: 3 } });
  await calls[0].finish("design");
  const request = calls[1].onCollabRequest;
  const first = request(ask);
  const retry = request(ask);
  await settle();
  assert.equal(calls.length, 3);
  await calls[2].finish("answer");
  const replies = await Promise.all([first, retry, request(ask)]);
  for (const reply of replies) {
    assert.equal(reply.status, "replied");
    assert.deepEqual(reply.reply, replies[0].reply);
  }
  await assert.rejects(request({ ...ask, body: "Changed" }), { status: 409 });
  assert.equal(get().team.mailbox.length, 2);
  assert.equal(get().team.spent.calls, 3);
  await calls[1].finish();
  assert.equal(get().team.phase, "accepted");
});

test("a foreign, stale or second reply cannot resolve another agent's pending request", async t => {
  const { calls, get, cmd } = await session(t, [task("a"), task("b"), task("c")]);
  const pending = calls[1].onCollabRequest(ask);
  const reply = { action: "agent_message", to_node: id("b"), kind: "reply", in_reply_to: "m1", body: "answer" };
  await assert.rejects(calls[2].onCollabRequest(reply), { status: 409 });
  await assert.rejects(calls[0].onCollabRequest({ ...reply, target_attempt: 0 }), { status: 409 });
  cmd("agent_message", { ...reply, from_node: id("a") });
  assert.equal((await pending).reply.body, "answer");
  await assert.rejects(calls[0].onCollabRequest({ ...reply, body: "different" }), { status: 409 });
  assert.equal(get().team.mailbox.length, 2);
  assert.equal(get().team.mailbox[0].reply_body, "answer");
});

test("a consultation reserves budget durably before dispatch even if paused before any reply", async t => {
  const { calls, get, cmd } = await session(t, series, { budget: { calls: 3 } });
  await calls[0].finish();
  const pending = calls[1].onCollabRequest(ask);
  await settle();
  assert.equal(calls.length, 3);
  assert.equal(get().team.spent.calls, 3);
  cmd("pause");
  await calls[2].finish("too late");
  await calls[1].finish();
  assert.equal((await pending).status, "cancelled");
  cmd("resume");
  await settle();
  assert.equal(get().team.budgetStop, "calls");
  assert.equal(calls.length, 3);
  assert.equal(get().team.spent.calls, 3);
  assert.equal(get().team.mailbox[0].status, "cancelled");
  cmd("budget", { budget: { calls: 4 } });
  cmd("resume");
  await settle();
  assert.equal(calls[3].nodeId, id("b"));
  assert.doesNotMatch(calls[3].prompt, /too late/);
  await calls[3].finish();
  assert.equal(get().team.phase, "accepted");
});

test("an explicit reply wins over a slower consultation and a duplicate sees the same receipt", async t => {
  const { calls, cmd, get } = await session(t, series);
  await calls[0].finish();
  const request = calls[1].onCollabRequest;
  const response = request(ask);
  await settle();
  assert.equal(calls.length, 3);
  cmd("agent_message", { from_node: id("a"), to_node: id("b"), kind: "reply", in_reply_to: "m1", body: "direct" });
  await settle();
  assert.equal(calls[2].signal.aborted, true);
  await calls[2].finish("obsolete");
  assert.equal((await response).reply.body, "direct");
  assert.equal((await request(ask)).reply.body, "direct");
  assert.equal(get().team.mailbox.length, 2);
  assert.equal(get().team.mailbox[0].status, "replied");
  await calls[1].finish();
  assert.equal(get().team.phase, "accepted");
});

test("a requester that exits early cancels its consultation before releasing the session", async t => {
  const { calls, get } = await session(t, series);
  await calls[0].finish();
  const response = calls[1].onCollabRequest(ask);
  await settle();
  await calls[1].finish();
  assert.equal(calls[2].signal.aborted, true);
  assert.equal((await response).status, "cancelled");
  const done = get();
  assert.equal(done.team.mailbox[0].status, "cancelled");
  assert.equal(done.team.spent.calls, 3);
  await calls[2].finish("too late");
  assert.equal(get().revision, done.revision);
  assert.equal(get().team.mailbox.length, 1);
});

for (const late of [false, true]) {
  test((late ? "late" : "on-time") + " consultation cannot replace a reviewed attempt or grant write access", async t => {
    const { calls, cmd, get, store } = await session(t, [
      task("a", [], { review_after: true, kind: "write" }), task("b", ["a"]),
    ], { reviewPolicy: "key" }, { assert() {}, commit() {} });
    assert.equal(calls[0].mode, "full");
    await calls[0].finish("reviewed");
    assert.equal(get().team.phase, "awaiting_review");
    cmd("approve_step", { node_id: id("a") });
    await settle();
    const approved = node(get().team, "a").attempts;
    const pending = calls[1].onCollabRequest({ ...ask, timeout_ms: late ? 60 : 1500 });
    await settle();
    assert.equal(calls[2].mode, "read-only");
    assert.equal(calls[2].allowElevated, undefined);
    assert.equal(calls[2].threadId, null);
    if (late) assert.equal((await pending).status, "timed_out");
    await calls[2].finish("answer");
    if (!late) assert.equal((await pending).status, "replied");
    await calls[1].finish("done");
    const team = get().team;
    assert.equal(team.phase, "accepted");
    assert.deepEqual(node(team, "a").attempts, approved);
    assert.equal(team.spent.calls, 3);
    assert.equal(team.spent.tokens, late ? 10 : 15);
    assert.equal([...store.usage()].length, late ? 2 : 3);
    assert.equal(team.mailbox[0].status, late ? "timed_out" : "replied");
  });
}

const delegate = { action: "delegate_subtask", subtask_id: "child", name: "child", provider: "codex", kind: "inspect", instruction: "补充核对" };

for (const kind of ["inspect", "write"]) {
  test("live " + kind + " delegation waits for all children without rerunning the parent", async t => {
    const { calls, get } = await session(t, [task("a", [], { kind }), task("after", ["a"])]);
    assert.equal((await calls[0].onCollabRequest(delegate)).ok, true);
    await calls[0].finish("parent result");
    assert.equal(calls[1].nodeId, id("child"));
    assert.equal(calls.length, 2);
    assert.notEqual(node(get().team, "a").status, "completed");
    await calls[1].finish("child result");
    assert.equal(node(get().team, "a").status, "completed");
    assert.equal(calls[2].nodeId, id("after"));
    assert.match(calls[2].prompt, /parent result/);
    assert.match(calls[2].prompt, /child result/);
    await calls[2].finish();
    assert.equal(get().team.phase, "accepted");
    assert.equal(calls.length, 3);
  });
}

test("failed delegated work blocks downstream writes and retry never repeats a completed parent write", async t => {
  const { calls, cmd, get } = await session(t, [task("a", [], { kind: "write" }), task("after", ["a"], { kind: "write" })]);
  await calls[0].onCollabRequest(delegate);
  await calls[0].finish();
  await calls[1].fail();
  assert.equal(get().team.phase, "blocked");
  assert.equal(calls.length, 2);
  assert.ok(node(get().team, "a").awaitingSubtasks);
  for (const op of ["redirect", "skip_node", "delete_node"])
    assert.throws(() => cmd(op, { node_id: id("a"), provider: "codex" }), { status: 409 });
  cmd("retry");
  await settle();
  assert.equal(calls[2].nodeId, id("child"));
  await calls[2].finish();
  assert.equal(calls[3].nodeId, id("after"));
  await calls[3].finish();
  assert.equal(get().team.phase, "accepted");
  assert.equal(calls.filter(c => c.nodeId === id("a")).length, 1);
});

test("a quorum parent retains its receipt across nested child delegation and pause", async t => {
  const { calls, cmd, get } = await session(t, [
    task("a"), task("b"), task("q", ["a", "b"], { join_policy: "quorum", join_quorum: 2 }),
    task("down", ["q"], { kind: "write" }),
  ]);
  await calls[0].finish("A");
  await calls[1].finish("B");
  assert.equal(calls[2].nodeId, id("q"));
  await calls[2].onCollabRequest(delegate);
  await calls[2].finish("quorum result");
  assert.equal(calls[3].nodeId, id("child"));
  await calls[3].onCollabRequest({ ...delegate, subtask_id: "grandchild" });
  await calls[3].finish("child result");
  assert.equal(calls[4].nodeId, id("grandchild"));
  cmd("pause");
  await calls[4].finish("late response");
  assert.ok(node(get().team, "q").awaitingSubtasks);
  assert.ok(node(get().team, "child").awaitingSubtasks);
  cmd("resume");
  await settle();
  assert.equal(calls[5].nodeId, id("grandchild"));
  await calls[5].finish("new evidence");
  assert.equal(calls[6].nodeId, id("down"));
  assert.doesNotMatch(calls[6].prompt, /late response/);
  for (const receipt of ["quorum result", "child result", "new evidence"])
    assert.ok(calls[6].prompt.includes(receipt));
  await calls[6].finish();
  assert.equal(get().team.phase, "accepted");
  assert.equal(get().team.spent.calls, 7);
});

test("a delegated child and its parent each require their own approval before downstream dispatch", async t => {
  const { calls, get, cmd } = await session(t, [task("a", [], { review_after: true }), task("after", ["a"])],
    { reviewPolicy: "key" });
  await calls[0].onCollabRequest(delegate);
  await calls[0].finish();
  assert.equal(calls[1].nodeId, id("child"));
  await calls[1].finish();
  for (const key of ["child", "a"]) {
    assert.equal(get().team.phase, "awaiting_review");
    assert.equal(get().team.reviewId, id(key));
    assert.equal(calls.length, 2);
    cmd("approve_step", { node_id: id(key) });
    await settle();
  }
  assert.equal(calls[2].nodeId, id("after"));
  await calls[2].finish();
  assert.equal(get().team.phase, "accepted");
});
