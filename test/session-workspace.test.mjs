import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { WebSocket } from "ws";
import { createCore } from "../dist/core.js";
import { MobileHost } from "../dist/phone/mobile.js";
import { MobileClient } from "../web/remote.js";

const request = (session, action, body = {}) => ({
  id: session.session_id,
  revision: session.revision,
  request_id: randomUUID(),
  action,
  ...body,
});
const bind = (session, workspace) => request(session, "workspace", { workspace_id: workspace?.id ?? null });

async function setup(t, hold, answer) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ade-session-workspace-")));
  const calls = [];
  const run = async (turn) => {
    const threadId = turn.threadId ?? randomUUID();
    calls.push({ ...turn, resultId: threadId });
    turn.onEvent({ kind: "thread", text: threadId });
    if (hold) await hold.promise;
    return { threadId, text: answer || "sample reply " + calls.length, inputTokens: 1, outputTokens: 2 };
  };
  const inspect = async () => [{ id: "antigravity", available: true, status: "signed_in" }];
  const start = () => createCore(join(root, "store"), run, inspect);
  let core = start();
  t.after(() => {
    core.stop();
    rmSync(root, { recursive: true, force: true });
  });
  await core.scan();
  const a = core.workspaces.add(root, "项目 A");
  const b = core.workspaces.add(root, "项目 B");
  const { session } = await core.dispatch("session.create", {
    provider: "antigravity",
    model: "test-model",
    prompt: "Remember violet",
    request_id: randomUUID(),
  });
  const get = async () => (await core.dispatch("session.get", { id: session.session_id })).session;
  const command = async (body) => (await core.dispatch("session.command", body)).session;
  const restart = async () => {
    core.stop();
    core = start();
    await core.scan();
  };
  await tick();
  return { core, calls, a, b, get, command, restart };
}

test("granting a project preserves chat history but starts a fresh native thread on the next send", async (t) => {
  const { calls, get, command, a, restart } = await setup(t);
  const chat = await get();
  assert.ok(chat.actions.includes("workspace"));
  assert.ok(chat.native_bound);
  assert.equal(calls[0].workspacePath, undefined);
  const project = await command(bind(chat, a));
  assert.equal(project.session_id, chat.session_id);
  assert.equal(project.provider, chat.provider);
  assert.equal(project.model, chat.model);
  assert.equal(project.turns, chat.turns);
  assert.equal(project.workspace_id, a.id);
  assert.equal(project.project, a.name);
  assert.equal(project.native_bound, false);
  assert.deepEqual(project.events.slice(0, chat.events.length), chat.events);
  assert.equal(project.events.length, chat.events.length + 1);
  assert.equal(project.events.at(-1).kind, "supervisor");
  assert.equal(calls.length, 1);

  await restart();
  assert.deepEqual(await get(), project);
  await command(request(project, "send", { prompt: "Use that colour" }));
  const second = calls[1];
  assert.equal(second.workspacePath, a.path);
  assert.equal(second.workspaceId, a.id);
  assert.equal(typeof second.askPermission, "function");
  assert.equal(second.threadId, null);
  assert.match(second.prompt, /Remember violet/);
  assert.match(second.prompt, /sample reply 1/);
  assert.equal(second.prompt.match(/Use that colour/g)?.length, 1);
  assert.ok(!second.prompt.includes(calls[0].resultId));
  await command(request(await get(), "review"));
  assert.equal(calls[2].workspacePath, undefined);
  assert.equal(calls[2].askPermission, undefined);
  assert.equal(calls[2].threadId, null);
  await command(request(await get(), "send", { prompt: "Continue" }));
  assert.equal(calls[3].threadId, second.resultId);
  assert.equal(calls[3].prompt, "Continue");
});

test("changing folders and returning to chat work even after the previous grant is revoked", async (t) => {
  const { core, a, b, calls, get, command } = await setup(t);
  const first = await command(bind(await get(), a));
  await command(request(first, "send", { prompt: "A task" }));
  core.workspaces.remove(a.id);
  const stale = await get();
  await assert.rejects(command(request(stale, "send", { prompt: "should fail" })), { status: 404 });
  const moved = await command(bind(stale, b));
  assert.equal(moved.workspace_id, b.id);
  assert.equal(moved.native_bound, false);
  await command(request(moved, "send", { prompt: "B task" }));
  assert.equal(calls[2].threadId, null);
  assert.equal(calls[2].workspacePath, b.path);
  core.workspaces.remove(b.id);
  const chat = await command(bind(await get(), null));
  assert.ok(!chat.workspace_id);
  assert.equal(chat.project, "");
  assert.equal(chat.native_bound, false);
  await command(request(chat, "send", { prompt: "Back to chat" }));
  assert.equal(calls.length, 4);
  assert.equal(calls[3].threadId, null);
  assert.equal(calls[3].workspacePath, undefined);
  assert.equal(calls[3].askPermission, undefined);
});

test("workspace changes are idempotent and reject conflicting requests and stale revisions", async (t) => {
  const { a, b, calls, get, command } = await setup(t);
  const chat = await get();
  const change = bind(chat, a);
  const attached = await command(change);
  assert.equal(attached.revision, chat.revision + 1);
  assert.deepEqual(await command(change), attached);
  assert.deepEqual(await command(bind(attached, a)), attached);
  await assert.rejects(command(request(chat, "send", { prompt: "stale draft" })), { status: 409 });
  await assert.rejects(command({ ...change, workspace_id: b.id }), { status: 409 });
  await assert.rejects(command({ ...change, workspace_id: null }), { status: 409 });
  await assert.rejects(command(bind(chat, b)), { status: 409 });
  const moved = await command(bind(attached, b));
  assert.deepEqual(await command(change), moved);
  assert.deepEqual(await get(), moved);
  assert.equal(calls.length, 1);
});

test("running and archived sessions do not allow a workspace change", async (t) => {
  const hold = Promise.withResolvers();
  const { get, a, command } = await setup(t, hold);
  const running = await get();
  assert.equal(running.status, "running");
  assert.ok(!running.actions.includes("workspace"));
  await assert.rejects(command(bind(running, a)), { status: 409 });
  hold.resolve();
  await tick();
  const archived = await command(request(await get(), "archive"));
  assert.ok(!archived.actions.includes("workspace"));
  await assert.rejects(command(bind(archived, a)), { status: 409 });
  const restored = await command(request(archived, "restore"));
  assert.ok(restored.actions.includes("workspace"));
});

test(
  "paired Android can select a grant and delete the chat but cannot authorize or substitute paths",
  { timeout: 14000 },
  async (t) => {
    const { core, a, b, get, calls } = await setup(t, null, "打开[报告](demo.pdf) [页面](index.html) [样式](styles.css) [脚本](app.js)");
    writeFileSync(join(a.path,"index.html"),'<link href="styles.css"><script src="app.js"></script>');
    writeFileSync(join(a.path,"styles.css"),"body { color: navy }");
    writeFileSync(join(a.path,"app.js"),"document.title='Sample'");
    const pdf = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(256 * 1024, 0xab)]);
    writeFileSync(join(a.path, "demo.pdf"), pdf);
    const host = new MobileHost({
      port: 0,
      addresses: () => [],
      store: { load: () => ({ devices: [] }), save() {} },
      dispatch: core.dispatch,
    });
    t.after(() => host.close());
    await host.start("lan");
    const invite = host.issue().link;
    const client = new MobileClient(
      { opening: () => JSON.stringify({ invite }), save: () => true },
      () => {},
      (url) => new WebSocket(url, { origin: "http://127.0.0.1" })
    );
    t.after(() => client.stop());
    await client.start();
    const chat = await get();
    const send = (body) => client.rpc("session.command", body);
    await assert.rejects(client.rpc("workspace.add", { path: a.path }), /不支持/);
    for (const workspace_id of [undefined, "", a.path, randomUUID(), { path: b.path }]) {
      await assert.rejects(send(request(chat, "workspace", { workspace_id })));
    }
    assert.deepEqual(await get(), chat);
    const { session } = await send({ ...bind(chat, a), project: "untrusted", workspacePath: b.path });
    assert.equal(session.project, a.name);
    assert.equal(session.workspace_id, a.id);
    assert.ok(!JSON.stringify(session).includes("ade-session-workspace-"));
    await send(request(session, "send", { prompt: "Check files", workspacePath: b.path }));
    assert.equal(calls.length, 2);
    assert.equal(calls[1].workspacePath, a.path);
    const current = await get();
    const preview = { id: current.session_id, sequence: current.events.findLast((e) => e.kind === "assistant").sequence,
      path: "demo.pdf" };
    const file = await client.rpc("artifact.preview", preview);
    assert.equal(file.mime, "application/pdf");
    assert.deepEqual(Buffer.from(file.content, "base64"), pdf);
    const html=await client.rpc("artifact.preview",{...preview,path:"index.html"});
    assert.equal(html.mime,"text/html");
    assert.deepEqual(html.assets.map(a=>a.name).sort(),["app.js","styles.css"]);
    const {items}=await client.rpc("artifact.list",{id:preview.id});
    const pdfVersion=items.find(i=>i.name==="demo.pdf");
    assert.ok(pdfVersion);
    const saved={id:preview.id,version:pdfVersion.version};
    writeFileSync(join(a.path,"demo.pdf"),"%PDF-1.7\nchanged");
    const snapshot=await client.rpc("artifact.preview",saved);
    assert.deepEqual(Buffer.from(snapshot.content,"base64"),pdf);
    await assert.rejects(client.rpc("artifact.preview", { ...preview, path: "other.pdf" }));
    const remove = request(current, "delete");
    assert.deepEqual(await send(remove), { deleted: true, id: current.session_id });
    await assert.rejects(client.rpc("artifact.preview", preview));
    await assert.rejects(client.rpc("artifact.preview",saved));
    await assert.rejects(get(), { status: 404 });
    assert.equal(core.workspaces.resolve(a.id), a.path);
  }
);
