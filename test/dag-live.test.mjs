import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as settle, setTimeout as delay } from "node:timers/promises";
import { Workflows } from "../dist/dag/index.js";

async function start(t) {
  const dir = mkdtempSync(join(tmpdir(), "ade-dag-live-"));
  const events = [], updates = [],
    calls = {};
  const nodes = ["one", "two", "finish"].map((id) => ({
    id,
    name: id,
    instruction: "test",
    agent: "codex",
    depends_on: id === "finish" ? ["one", "two"] : [],
  }));
  const run = async (input) => {
    if (!input.nodeId) {
      input.onEvent({ kind: "text", text: "private plan" });
      return { text: JSON.stringify({ nodes }) };
    }
    const { promise, resolve, reject } = Promise.withResolvers();
    calls[input.nodeId] = {
      send: (text) => input.onEvent({ kind: "text", text }),
      finish: (text) => resolve({ text }),
      reject,
      prompt: input.prompt,
    };
    return promise;
  };
  const service = new Workflows(dir, run, (event) => {
    if (event.done) {
      const persisted = JSON.parse(readFileSync(join(dir, "workflows", event.id + ".json"), "utf8"));
      updates.push({ ...event, persisted: persisted.status, storedRevision: persisted.revision });
    } else events.push(event);
  });
  t.after(() => {
    service.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const { id } = service.create({ goal: "test", provider: "codex", request_id: "new" }).workflow;
  await settle();
  const get = () => service.get(id).workflow;
  const act = (action) => service.command(id, { action, request_id: action, revision: get().revision });
  const saved = () => readFileSync(join(dir, "workflows", id + ".json"), "utf8");
  assert.deepEqual(updates, [{
    id, revision: get().revision, done: true, reviewPending: true,
    persisted: "review_ready", storedRevision: get().revision,
  }]);
  act("confirm");
  assert.deepEqual(events, []);
  return { id, calls, get, act, events, saved, updates };
}

test("DAG previews stream separately, snapshot current revisions, and never feed descendants or disk", async (t) => {
  const { id, calls, get, act, events, saved, updates } = await start(t);
  const rev = get().revision;
  calls.one.send("draft ");
  calls.one.send("token=");
  calls.one.send("private");
  calls.two.send("independent");
  assert.deepEqual(events, [
    { id, revision: rev, node_id: "one", preview: "draft " },
    { id, revision: rev, node_id: "two", preview: "independent" },
  ]);
  act("pause");
  await delay(95);
  assert.deepEqual(events.at(-1), { id, revision: rev + 1, node_id: "one", preview: "draft token=[已隐藏]" });
  assert.deepEqual(
    get().nodes.map((n) => n.preview),
    ["draft token=[已隐藏]", "independent", undefined]
  );
  assert.doesNotMatch(saved(), /preview|draft|private|independent/);
  calls.one.finish("final one");
  await settle();
  assert.equal(get().nodes[0].preview, undefined);
  calls.two.send(" chunk");
  calls.two.send(" end");
  calls.two.finish("final two");
  await settle();
  assert.equal(events.at(-1).preview, "independent chunk end");
  assert.equal(events.at(-1).revision, rev + 2);
  act("resume");
  assert.match(calls.finish.prompt, /final one[\s\S]*final two/);
  assert.doesNotMatch(calls.finish.prompt, /draft|private|independent/);
  calls.finish.finish("done");
  await settle();
  assert.equal(get().status, "completed");
  assert.doesNotMatch(saved(), /preview|draft|private|independent/);
  assert.deepEqual(updates.at(-1), {
    id, revision: get().revision, done: true, persisted: "completed", storedRevision: get().revision,
  });
  act("archive");
  act("restore");
  assert.equal(updates.length, 2);
});

test("DAG previews truncate cleanly and never reappear after failure, retry or cancellation", async (t) => {
  const { id, calls, get, act, events, updates } = await start(t);
  calls.one.send("begin🌏" + "a".repeat(1999));
  assert.equal(events[0].preview, "…" + "a".repeat(1999));
  const old = calls.one;
  old.reject(new Error("failure"));
  calls.two.finish("done");
  await settle();
  assert.equal(get().status, "failed");
  assert.deepEqual(updates.at(-1), {
    id, revision: get().revision, done: true, persisted: "failed", storedRevision: get().revision,
  });
  assert.equal(get().nodes[0].preview, undefined);
  act("retry");
  old.send("stale");
  assert.equal(get().nodes[0].preview, undefined);
  calls.one.send("new");
  calls.one.send(" late");
  act("cancel");
  calls.one.send("after");
  calls.one.finish("unused");
  await delay(90);
  assert.deepEqual(
    events.map((e) => e.preview),
    ["…" + "a".repeat(1999), "new"]
  );
  assert.equal(get().status, "cancelled");
  assert.equal(updates.length, 2);
  assert.equal(get().nodes[0].preview, undefined);
});
