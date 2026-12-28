import { test } from "node:test";
import assert from "node:assert/strict";

// No browser or Electron process is required for these state and markup checks.
globalThis.window = { mate: {} };
const { applyEntry, applyPreview, sessionUpdates } = await import("../web/client.js");
const { approvals, list, message, workflow } = await import("../web/views.js");

test("the DAG view isolates live text by running node, escaping it before it reaches the page", () => {
  const nodes = ["one", "two", "three"].map((id, i) => ({
    id,
    name: id,
    agent: "codex",
    instruction: "write",
    depends_on: [],
    status: i === 2 ? "completed" : "running",
    preview: i === 2 ? "discarded" : "<script>" + id,
    summary: i === 2 ? "final" : "",
  }));
  const detail = { id: "flow", nodes, status: "running", actions: ["cancel"], objective: "test" };
  const html = workflow({ id: detail.id, detail, plan: { nodes, selected: "one" }, permissions: [] });
  assert.match(html, /data-preview="one">&lt;script&gt;one/);
  assert.match(html, /data-preview="two">&lt;script&gt;two/);
  assert.doesNotMatch(html, /<script>|discarded|data-preview="three"/);
  assert.match(html, /final/);
});

test("parallel previews never replace a completed result or overwrite a new attempt", () => {
  const nodes = ["a", "b"].map((id) => ({ id, status: "running" }));
  const flow = { id: "flow", revision: 4, nodes };
  const update = (node_id, preview, revision = 4, id = "flow") =>
    applyPreview(flow, { id, revision, node_id, preview });
  assert.equal(update("b", "B"), "paint");
  assert.equal(update("a", "A"), "paint");
  assert.equal(update("a", "old", 3), "ignore");
  assert.equal(update("a", "new", 5), "sync");
  assert.equal(update("a", "foreign", 4, "other"), "ignore");
  nodes[1].status = "completed";
  assert.equal(update("b", "late"), "ignore");
  assert.deepEqual(
    nodes.map((n) => n.preview),
    ["A", "B"]
  );
});

test("updates replace the same reply across tool activity, including redaction corrections", () => {
  const session = { session_id: "s", revision: 1, status: "running", events: [{ kind: "user", text: "hi" }] };
  const send = (sequence, kind, text) =>
    applyEntry(session, {
      id: "s",
      revision: 1,
      entry: { sequence, kind, text },
    });
  assert.equal(send(2, "assistant", "first"), "paint");
  assert.equal(send(3, "activity", "running tool"), "paint");
  assert.equal(send(2, "assistant", "first\nsecond"), "paint");
  assert.equal(send(2, "assistant", "first\nsecond"), "ignore");
  assert.equal(send(2, "assistant", "[hidden]"), "paint");
  assert.deepEqual(
    session.events.map((e) => e.text),
    ["hi", "[hidden]", "running tool"]
  );
});

test("paired clients append only a matching redacted suffix and resync after a dropped frame", () => {
  const session = { session_id: "s", revision: 3, status: "running", events: [] };
  const send = (text, offset) =>
    applyEntry(session, { id: "s", revision: 3, offset, entry: { sequence: 1, kind: "assistant", text } });
  assert.equal(send("x", 2), "sync");
  assert.equal(send("🌏"), "paint");
  assert.equal(send("中文", 2), "paint");
  assert.equal(send("重放", 2), "sync");
  assert.equal(send("漏帧", 8), "sync");
  assert.equal(session.events[0].text, "🌏中文");
  assert.equal(send("[已隐藏]"), "paint");
  assert.equal(session.events[0].text, "[已隐藏]");
});

test("updates ignore stale, inactive and unrelated sessions and request snapshots for gaps and completion", () => {
  const session = { session_id: "s", revision: 3, status: "running", events: [] };
  const entry = { sequence: 1, kind: "assistant", text: "response" };
  const packet = { id: "s", revision: 3, entry };
  assert.equal(applyEntry(session, { ...packet, id: "other" }), "ignore");
  assert.equal(applyEntry(session, { ...packet, revision: 2 }), "ignore");
  assert.equal(applyEntry(session, { ...packet, revision: 4 }), "sync");
  assert.equal(applyEntry(session, { ...packet, entry: { ...entry, sequence: 2 } }), "sync");
  assert.equal(applyEntry(session, { id: "s", revision: 3, done: true }), "sync");
  session.status = "idle";
  assert.equal(applyEntry(session, packet), "ignore");
  assert.deepEqual(session.events, []);
});

test("one tool row updates even if only its structured progress or result changes", () => {
  const session = { session_id: "s", revision: 3, status: "running", events: [] };
  const packet = (status, outputBytes) => ({
    id: "s", revision: 3,
    entry: { kind: "activity", sequence: 1, text: "执行命令", tool: { kind: "execute", status, outputBytes } },
  });
  assert.equal(applyEntry(session, packet("running", 0)), "paint");
  assert.equal(applyEntry(session, packet("running", 0)), "ignore");
  assert.equal(applyEntry(session, packet("running", 85)), "paint");
  assert.equal(applyEntry(session, packet("completed", 85)), "paint");
  assert.equal(session.events.length, 1);
  assert.match(message(session, session.events[0]), /class="tool-entry" data-seq="1" data-state="completed"/);
});

test("desktop subscription uses preload and can be disposed", () => {
  let listener, connected;
  window.mate.onSessionUpdate = (receive) => {
    listener = receive;
    return () => {
      listener = undefined;
    };
  };
  const events = [];
  const stop = sessionUpdates(
    (event) => events.push(event),
    (ready) => {
      connected = ready;
    }
  );
  listener({ id: "s", permissionsChanged: true });
  stop();
  assert.equal(connected, true);
  assert.equal(listener, undefined);
  assert.deepEqual(events, [{ id: "s", permissionsChanged: true }]);
});

test("phone subscription starts after pairing and signals polling fallback and recovery", async (t) => {
  const desktop = window;
  t.after(() => {
    globalThis.window = desktop;
  });
  let source;
  globalThis.window = {
    EventSource: class {
      constructor(path) {
        assert.equal(path, "/remote/events");
        source = this;
      }
      close() {
        this.closed = true;
      }
    },
  };
  t.mock.method(globalThis, "fetch", async () => Response.json({ device: { id: "phone" } }));
  const phone = await import("../web/client.js?phone");
  assert.equal(phone.sessionUpdates(), undefined);
  await phone.connect("code");
  const events = [],
    states = [];
  const stop = phone.sessionUpdates(
    (event) => events.push(event),
    (ready) => states.push(ready)
  );
  source.onopen();
  source.onmessage({ data: JSON.stringify({ id: "s", revision: 1, done: true }) });
  source.onerror();
  source.onopen();
  stop();
  assert.deepEqual(events, [{ id: "s", revision: 1, done: true }]);
  assert.deepEqual(states, [true, false, true]);
  assert.ok(source.closed);
  assert.equal(source.onmessage, null);
});

test("live code is escaped and formatted once the message is complete", () => {
  const session = { provider: "codex" };
  const entry = { sequence: 2, kind: "assistant", text: "```html\n<script>\n```" };
  const partial = message(session, entry, true);
  assert.match(partial, /data-seq="2"/);
  assert.match(partial, /&lt;script&gt;/);
  assert.doesNotMatch(partial, /<pre>|<script>/);
  const done = message(session, entry);
  assert.match(done, /<pre[^>]*><code>&lt;script&gt;<\/code><\/pre>/);
  assert.match(done, /data-do="preview-code" data-lang="html"/);
  assert.match(done, /data-do="copy-message"/);
  assert.doesNotMatch(done, /<script>/);
  const user = message(session, { ...entry, kind: "user" });
  assert.match(user, /&lt;script&gt;/);
  assert.doesNotMatch(user, /data-do="preview-code"/);
  assert.equal(message(session, { kind: "activity" }), "");
});

test("pending approvals are discoverable but only the owner shows full commands and decision buttons", () => {
  const prompt = {
    id: "request",
    provider: "antigravity",
    kind: "execute",
    owner_id: "flow",
    node_id: "n",
    title: "first\n<command> " + "x".repeat(3000) + " last",
  };
  const state = {
    page: "inbox",
    id: "flow",
    responding: new Set(),
    detail: { nodes: [{ id: "n", name: "<step>" }] },
    permissions: [prompt, { ...prompt, owner_id: "other", title: "different command" }],
    rows: [{ id: "flow", status: "running", title: "workflow", approval: true }],
  };
  const html = approvals(state);
  assert.match(html, /Antigravity 请求授权 · 执行命令/);
  assert.match(html, /节点 · &lt;step&gt;/);
  assert.match(html, /first\n&lt;command&gt; x{3000} last/);
  assert.doesNotMatch(html, /<command>|different command/);
  assert.match(html, /仅允许一次/);
  assert.match(html, /拒绝/);
  assert.match(list(state), /待授权/);
  state.responding.add("request");
  assert.equal(approvals(state).match(/disabled/g).length, 2);
});
