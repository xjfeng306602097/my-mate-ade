import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { Sessions } from "../dist/agents/index.js";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "ade-sessions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const request = {
  request_id: "first",
  prompt: "compare LRU and FIFO",
  provider: "codex",
  project: "Indexing",
};
const receipt = (threadId, text = "hello") => ({ threadId, text, inputTokens: 4, outputTokens: 3 });

test("persist only public fields, resume the exact thread, and review separately", async (t) => {
  const dir = setup(t),
    calls = [],
    native = randomUUID();
  const run = async (input) => {
    calls.push(input);
    const threadId = calls.length === 3 ? randomUUID() : native;
    input.onEvent({ kind: "thread", text: threadId });
    input.onEvent({ kind: "text", text: "part" });
    return receipt(threadId, "answer " + calls.length);
  };
  const sessions = new Sessions(dir, run);
  const first = sessions.create({ ...request, threadId: "ignored", directory: "ignored" }).session;
  const id = first.session_id;
  assert.deepEqual(first.actions, ["interrupt"]);
  assert.equal(first.events.at(-1).text, "part");
  assert.equal(first.project, request.project);
  assert.equal(first.archived, false);
  assert.equal(calls[0].threadId, null);
  assert.equal(calls[0].directory, join(realpathSync(dir), "workspaces", id));
  assert.deepEqual(sessions.create(request).session, first);
  assert.throws(() => sessions.create({ ...request, project: "different" }), { status: 409 });
  assert.throws(
    () => sessions.command(id, { action: "archive", request_id: "busy", revision: first.revision }),
    { status: 409 }
  );
  await tick();
  const one = sessions.get(id).session;
  assert.equal(one.status, "idle");
  assert.equal(one.native_bound, true);
  assert.ok(!JSON.stringify(one).includes(native));
  assert.deepEqual(
    one.events.filter((e) => e.kind === "assistant").map((e) => e.text),
    ["answer 1"]
  );
  assert.match(one.observation, /4 .*3 tokens/);
  const next = { action: "send", request_id: "ask", prompt: "recommend one", revision: one.revision };
  sessions.command(id, next);
  assert.equal(calls[1].threadId, native);
  assert.equal(calls[1].directory, calls[0].directory);
  assert.equal(calls[1].prompt, next.prompt);
  await tick();
  assert.equal(sessions.command(id, next).session.turns, 2);
  assert.throws(() => sessions.command(id, { ...next, prompt: "changed" }), { status: 409 });
  assert.throws(() => sessions.command(id, { ...next, request_id: "stale" }), { status: 409 });
  sessions.command(id, {
    action: "review",
    request_id: "review",
    revision: sessions.get(id).session.revision,
  });
  const preview = sessions.get(id).session.events.at(-1);
  assert.equal(preview.text, "part");
  assert.ok(preview.review && preview.incomplete);
  assert.equal(calls[2].threadId, null);
  assert.notEqual(calls[2].directory, calls[0].directory);
  assert.match(calls[2].prompt, /compare LRU and FIFO.*answer 1.*recommend one.*answer 2/);
  await tick();
  const restarted = new Sessions(dir, run);
  assert.deepEqual(restarted.get(id), sessions.get(id));
  const reviewed = restarted.get(id).session;
  assert.equal(reviewed.turns, 2);
  assert.equal(reviewed.observation, "answer 3");
  assert.equal(reviewed.events.at(-1).incomplete, undefined);
  assert.equal(reviewed.events.at(-1).sequence, preview.sequence);
  assert.equal(reviewed.events.at(-1).kind, "supervisor");
  const archive = { action: "archive", request_id: "hide", revision: reviewed.revision };
  const hidden = restarted.command(id, archive).session;
  assert.deepEqual(hidden.actions, ["restore", "delete"]);
  assert.deepEqual(restarted.command(id, archive).session, hidden);
  assert.equal(restarted.list().items[0].archived, true);
  assert.throws(() => restarted.command(id, { ...next, request_id: "archived", revision: hidden.revision }), {
    status: 409,
  });
  const restored = restarted.command(id, {
    action: "restore",
    request_id: "show",
    revision: hidden.revision,
  }).session;
  assert.equal(restored.archived, false);
  restarted.command(id, { ...next, request_id: "again", revision: restored.revision });
  assert.equal(calls[3].threadId, native);
  await tick();
});

test("neither a turn nor its independent review can be deleted while running", async (t) => {
  const dir = setup(t);
  let gate = Promise.withResolvers();
  const sessions = new Sessions(dir, async () => {
    await gate.promise;
    return receipt(randomUUID());
  });
  const first = sessions.create(request).session;
  const id = first.session_id;
  const blocked = (session) => {
    assert.deepEqual(session.actions, ["interrupt"]);
    assert.throws(
      () => sessions.command(id, { action: "delete", request_id: "remove", revision: session.revision }),
      { status: 409 }
    );
  };
  blocked(first);
  gate.resolve();
  await tick();
  const { revision, actions } = sessions.get(id).session;
  assert.ok(actions.includes("delete"));
  gate = Promise.withResolvers();
  const review = sessions.command(id, { action: "review", request_id: "review", revision }).session;
  assert.equal(review.status, "reviewing");
  blocked(review);
  gate.resolve();
  await tick();
  assert.equal(sessions.get(id).session.status, "idle");
});

test("interrupt and stop reject late output, retries cannot resubmit after a restart", async (t) => {
  const dir = setup(t),
    threadId = randomUUID();
  let runs = 0;
  const run = async ({ signal, onEvent }) => {
    runs++;
    onEvent({ kind: "thread", text: threadId });
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    onEvent({ kind: "text", text: "late" });
    return receipt(threadId, "late");
  };
  const sessions = new Sessions(dir, run);
  const { session_id: id, revision } = sessions.create(request).session;
  const file = join(dir, "sessions", id + ".json");
  const crashed = readFileSync(file, "utf8");
  const command = { action: "interrupt", request_id: "stop", revision };
  sessions.command(id, command);
  await tick();
  const interrupted = sessions.command(id, command).session;
  assert.equal(interrupted.status, "interrupted");
  assert.doesNotMatch(JSON.stringify(interrupted), /late/);
  sessions.command(id, {
    action: "send",
    request_id: "follow",
    prompt: "more",
    revision: interrupted.revision,
  });
  sessions.stop();
  await tick();
  assert.equal(sessions.get(id).session.status, "interrupted");
  writeFileSync(file, crashed);
  const recovered = new Sessions(dir, run).create(request).session;
  assert.equal(recovered.status, "interrupted");
  assert.equal(recovered.native_bound, true);
  assert.match(recovered.observation, /未自动重发/);
  assert.equal(runs, 2);
});

test("reject path traversal, invalid providers, changed workspaces, and untrusted diagnostics", async (t) => {
  const dir = setup(t);
  const sessions = new Sessions(dir, async ({ onEvent }) => {
    onEvent({ kind: "text", text: "Authorization: Bearer hidden-value" });
    throw new Error("private-diagnostic");
  });
  assert.throws(() => sessions.get("../x"), { status: 404 });
  assert.throws(() => sessions.create({ ...request, provider: "toString" }), { status: 400 });
  assert.throws(() => sessions.create({ ...request, request_id: "x/y" }), { status: 400 });
  assert.throws(() => sessions.create({ ...request, prompt: "x".repeat(24001) }), { status: 400 });
  const { session_id: id } = sessions.create({
    ...request,
    project: undefined,
    prompt: "key sk-123456789",
  }).session;
  await tick();
  const failed = sessions.get(id).session;
  assert.equal(failed.project, "");
  assert.equal(failed.status, "failed");
  assert.doesNotMatch(
    readFileSync(join(dir, "sessions", id + ".json"), "utf8"),
    /hidden-value|private-diagnostic|123456789/
  );
  const cwd = join(realpathSync(dir), "workspaces", id);
  rmSync(cwd, { recursive: true });
  symlinkSync(join(dir, "sessions"), cwd, "junction");
  assert.throws(
    () =>
      sessions.command(id, {
        action: "send",
        request_id: "another",
        prompt: "go",
        revision: failed.revision,
      }),
    { status: 409 }
  );
});
