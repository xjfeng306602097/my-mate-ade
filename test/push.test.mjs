import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { PhoneHost } from "../dist/phone/index.js";
import { Permissions } from "../dist/permissions.js";

test("permission answers are scoped to one pending request, expire, and never approve hidden commands", async () => {
  const changes = [];
  const permissions = new Permissions((id) => changes.push(id));
  const controller = new AbortController();
  const info = { owner_id: "owner", kind: "execute", title: "Get-ChildItem -Force" };
  const request = () => permissions.ask(info, controller.signal, () => {});
  const first = request();
  const id = permissions.list()[0].id;
  assert.throws(() => permissions.respond(id, 1), { status: 400 });
  permissions.respond(id, true);
  assert.equal(await first, true);
  assert.throws(() => permissions.respond(id, true), { status: 409 });
  // Isolate the intentional expiry from the valid response above. The test
  // process may be descheduled between synchronous assertions on a busy host.
  const short = new Permissions((id) => changes.push(id), 100);
  assert.equal(await short.ask(info, controller.signal, () => {}), false);
  assert.equal(short.list().length, 0);
  const next = request();
  controller.abort();
  assert.equal(await next, false);
  assert.equal(permissions.list().length, 0);
  assert.deepEqual(changes, Array(6).fill("owner"));
  const denied = { ...info, title: "echo token=private" };
  assert.equal(await permissions.ask(denied, new AbortController().signal, () => {}), false);
});

test("paired live stream delivers incremental sanitized text, handles approval and ends on revocation", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ade-push-"));
  const signal = AbortSignal.timeout(8000);
  const inspect = async () => [{ id: "antigravity", available: true, status: "signed_in" }];
  let reply;
  const core = createCore(
    join(root, "data"),
    async (turn) => {
      const ok = await turn.askPermission({ kind: "execute", title: "Get-ChildItem -Force" }, turn.signal);
      assert.ok(ok);
      turn.onEvent({ kind: "text", text: "第一段".repeat(100) });
      await wait(42);
      turn.onEvent({ kind: "text", text: "\n第二段 token=private" });
      await new Promise((resolve) => (reply = resolve));
      return {
        text: "第一段".repeat(100) + "\n第二段 token=private",
        threadId: "native",
        inputTokens: 4,
        outputTokens: 8,
      };
    },
    inspect
  );
  const host = new PhoneHost({ assets: join(process.cwd(), "web"), port: 0, dispatch: core.dispatch });
  t.after(async () => {
    reply?.();
    core.stop();
    await host.stop();
    rmSync(root, { recursive: true, force: true });
  });
  await core.scan();
  const ws = core.workspaces.add(root, "folder");
  const { origin } = await host.start("");
  const headers = { origin, "content-type": "application/json" };
  const post = (path, body) =>
    fetch(origin + path, { method: "POST", headers, body: JSON.stringify(body), signal });
  assert.equal((await fetch(origin + "/remote/events", { signal })).status, 401);
  const paired = await post("/remote/pair", { code: host.issue().code });
  const { device, csrf } = await paired.json();
  headers.cookie = paired.headers.get("set-cookie").split(";")[0];
  headers["x-csrf-token"] = csrf;
  assert.equal(
    (
      await fetch(origin + "/remote/events", {
        headers: { ...headers, origin: "https://other.invalid" },
        signal,
      })
    ).status,
    403
  );
  const events = await fetch(origin + "/remote/events", { headers, signal });
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  async function readUntil(str) {
    while (!buffer.includes(str)) {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      buffer += value;
    }
  }
  core.subscribe((event) => host.publish(event));
  const { session } = await core.dispatch("session.create", {
    provider: "antigravity",
    prompt: "test",
    workspace_id: ws.id,
    request_id: randomUUID(),
  });
  await readUntil("permissionsChanged");
  const action = (await core.dispatch("overview")).permissions[0];
  assert.equal(action.owner_id, session.session_id);
  const res = await post("/rpc", { method: "permission.respond", body: { id: action.id, allow: true } });
  assert.equal(res.status, 200);
  await readUntil("第一段");
  await readUntil("第二段");
  assert.match(buffer, /"offset":300/);
  assert.equal(buffer.split("第一段").length - 1, 100);
  assert.ok(!buffer.includes("private"));
  assert.ok(!buffer.includes('"done":true'));
  reply();
  await readUntil('"done":true');
  assert.ok(!buffer.includes("private"));
  host.revoke(device.id);
  assert.equal((await reader.read()).done, true);
});

test("workflow node approvals are cancelled with the workflow", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ade-push-dag-"));
  const inspect = async () => [{ id: "antigravity", available: true, status: "signed_in" }];
  const run = async (turn) => {
    if (turn.workspacePath) {
      const granted = await turn.askPermission({ kind: "read", title: "README.md" }, turn.signal);
      assert.equal(granted, false);
    }
    return {
      text: JSON.stringify({
        nodes: [
          { id: "one", name: "sample", instruction: "read file", agent: "antigravity", depends_on: [] },
        ],
      }),
      threadId: "native",
      inputTokens: 0,
      outputTokens: 1,
    };
  };
  const core = createCore(join(root, "data"), run, inspect);
  t.after(() => {
    core.stop();
    rmSync(root, { recursive: true, force: true });
  });
  await core.scan();
  const ws = core.workspaces.add(root, "workspace");
  const {
    workflow: { id },
  } = await core.dispatch("workflow.create", {
    goal: "test",
    provider: "antigravity",
    request_id: randomUUID(),
    workspace_id: ws.id,
  });
  await wait(5);
  const act = async (action) =>
    core.dispatch("workflow.command", {
      id,
      action,
      revision: (await core.dispatch("workflow.get", { id })).workflow.revision,
      request_id: randomUUID(),
    });
  await act("confirm");
  const request = (await core.dispatch("overview")).permissions[0];
  assert.equal(request.owner_id, id);
  assert.equal(request.node_id, "one");
  await act("cancel");
  await assert.rejects(core.dispatch("permission.respond", { id: request.id, allow: true }), { status: 409 });
});
