import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createCore } from "../dist/core.js";

const reply = text => ({ threadId: "native-rail-fixture", text, inputTokens: 4, outputTokens: 2 });
async function fixture(t, run = async () => reply("正文结果")) {
  const root = mkdtempSync(join(tmpdir(), "ade-rail-"));
  const start = () => createCore(root, run, async () => [{ id: "codex", available: true }]);
  let core = start();
  t.after(() => {
    core.stop();
    rmSync(root, { recursive: true, force: true });
  });
  await core.scan();
  const rpc = (...args) => core.dispatch(...args);
  const get = async id => (await rpc("session.get", { id })).session;
  const search = (query, access) => rpc("session.search", { query }, access);
  async function create(prompt = "原始标题") {
    const { session } = await rpc("session.create", { prompt, request_id: randomUUID(), provider: "codex", project: "Demo 项目" });
    await tick();
    return get(session.session_id);
  }
  const command = (row, fields, request_id = randomUUID()) => rpc("session.command", {
    id: row.session_id, revision: row.revision, action: "organize", request_id, ...fields,
  });
  async function restart() {
    core.stop();
    core = start();
    await core.scan();
  }
  return { get, rpc, create, command, search, restart, subscribe: fn => core.subscribe(fn) };
}

test("organizing trims labels, preserves the transcript and rejects conflicting retries", async t => {
  const { create, command, get, search, subscribe, restart } = await fixture(t);
  const before = await create();
  const updates = [];
  subscribe(event => updates.push(event));
  const fields = { title: "  新的标题   ", pinned: true, unread: true, tags: [" 迭代 ", "Beta", "迭代"] };
  const request = randomUUID();
  const { session } = await command(before, fields, request);
  assert.equal(session.title, "新的标题");
  assert.equal(session.pinned, true);
  assert.equal(session.unread, true);
  assert.deepEqual(session.tags, ["迭代", "Beta"]);
  assert.equal(session.revision, before.revision + 1);
  assert.equal(session.updated_at, before.updated_at);
  assert.equal(session.turns, before.turns);
  assert.deepEqual(session.events, before.events);
  assert.deepEqual((await command(before, fields, request)).session, session);
  await assert.rejects(command(before, { ...fields, title: "其他标题" }, request), { status: 409 });
  await assert.rejects(command(before, { unread: false }), { status: 409 });
  assert.deepEqual(updates, [{ id: before.session_id, revision: session.revision, done: true }]);
  await restart();
  assert.deepEqual(await get(before.session_id), session);
  for (const query of ["新的", "  bEtA  ", "demo 项目", "CODEX"]) {
    const result = await search(query);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].session_id, session.session_id);
    assert.equal(result.items[0].snippet, undefined);
  }
  const cleared = (await command(session, { unread: false, pinned: false, tags: [] })).session;
  assert.ok(!cleared.pinned && !cleared.unread && !cleared.tags?.length);
  assert.deepEqual((await command(before, fields, request)).session, cleared);
  assert.deepEqual((await search("beta")).items, []);
});

test("invalid organization and search inputs leave stored data untouched", async t => {
  const { create, command, get, search } = await fixture(t);
  const row = await create();
  for (const fields of [
    {}, { title: "   " }, { title: null }, { title: "a\nb" }, { title: "x".repeat(101) },
    { tags: "x" }, { tags: [""] }, { tags: [" "] }, { tags: [3] }, { tags: ["hidden\u0000"] },
    { tags: Array(9).fill("重复") }, { tags: ["长".repeat(25)] }, { title: "正常标题", unread: 1 },
    { pinned: "true" }, { pinned: true, tail_turns: 0 },
  ]) await assert.rejects(command(row, fields), { status: 400 });
  for (const term of [null, [], 7, "a".repeat(201)]) await assert.rejects(search(term), { status: 400 });
  assert.deepEqual(await get(row.session_id), row);
  const title = "字".repeat(100), tags = Array.from({ length: 8 }, (_, i) => i + "a".repeat(23));
  const saved = (await command(row, { title, tags })).session;
  assert.equal(saved.title, title);
  assert.deepEqual(saved.tags, tags);
  assert.equal((await search("   ")).items.length, 1);
});

test("archives stay searchable and editable, but tombstones do not leak titles, excerpts or tags", async t => {
  const { create, command, search, restart } = await fixture(t);
  const row = await create("项目简报");
  const archived = (await command(row, { action: "archive" })).session;
  const renamed = (await command(archived, { title: "已完成的简报", tags: ["留存"] })).session;
  assert.equal(renamed.archived, true);
  for (const term of ["简报", "正文结果", "留存"]) assert.equal((await search(term)).items[0].archived, true);
  const restored = (await command(renamed, { action: "restore" })).session;
  assert.equal(restored.archived, false);
  assert.deepEqual(restored.tags, ["留存"]);
  const removed = await command(restored, { action: "delete" });
  assert.equal(removed.deleted, true);
  assert.deepEqual((await search("")).items, []);
  await restart();
  for (const term of ["", "简报", "正文结果", "留存"]) assert.deepEqual((await search(term)).items, []);
  await assert.rejects(command(restored, { pinned: true }), { status: 404 });
});

test("search includes completed public text and review evidence without indexing credentials or private events", async t => {
  let calls = 0;
  const { create, command, search } = await fixture(t, async ({ onEvent }) => {
    onEvent({ kind: "thread", text: "native-rail-fixture" });
    onEvent({ kind: "activity", text: "internal-rail-marker", publicSummary: true });
    onEvent({ kind: "activity", text: "", toolCall: 1,
      tool: { kind: "read", status: "completed", targets: ["private-tool-path.txt"] } });
    return reply(++calls === 1 ? "回复证据 [A+B] token=private-output-value" : "独立复核证据");
  });
  const row = await create("公开标题\n用户正文 password=private-input-value");
  const saved = (await command(row, { title: "公开标题 sk-123456789abcdef", tags: ["token=private-tag-value"] })).session;
  await command(saved, { action: "review" });
  await tick();
  const denied = { checkRead() { throw Error("未授权"); } };
  for (const term of ["用户正文", "  [a+b]  ", "独立复核证据"]) {
    const { items } = await search(term, denied);
    assert.equal(items.length, 1);
    assert.equal(items[0].session_id, row.session_id);
    assert.ok(items[0].snippet.toLowerCase().includes(term.trim().toLowerCase()));
    assert.doesNotMatch(JSON.stringify(items), /private-|native-rail-fixture|123456789abcdef|internal-rail-marker/);
    for (const key of ["events", "thread", "receipts", "team"]) assert.ok(!(key in items[0]));
  }
  for (const term of ["private-input-value", "private-output-value", "private-tag-value", "123456789abcdef",
    "native-rail-fixture", "internal-rail-marker", "private-tool-path", row.session_id]) {
    assert.deepEqual((await search(term, denied)).items, []);
  }
});

test("organizing a live session keeps the same run and excludes partial output from search", async t => {
  const pending = Promise.withResolvers();
  let calls = 0;
  const { create, command, get, search } = await fixture(t, async ({ onEvent }) => {
    calls++;
    onEvent({ kind: "text", text: "未完成片段" });
    await pending.promise;
    return reply("最终交付物");
  });
  const active = await create("进行中的会话");
  try {
    assert.equal(active.status, "running");
    assert.ok(active.events.some(event => event.incomplete));
    const edited = (await command(active, { pinned: true, tags: ["进行中"], title: "已改名" })).session;
    assert.equal(edited.status, "running");
    assert.deepEqual((await search("未完成片段")).items, []);
    assert.equal((await search("已改名")).items[0].pinned, true);
    await assert.rejects(command(edited, { action: "archive" }), { status: 409 });
  } finally {
    pending.resolve();
    await tick();
  }
  const finished = await get(active.session_id);
  assert.equal(finished.status, "idle");
  assert.equal(finished.turns, 1);
  assert.equal(calls, 1);
  assert.equal(finished.title, "已改名");
  assert.deepEqual(finished.tags, ["进行中"]);
  assert.equal((await search("最终交付物")).items[0].pinned, true);
  assert.deepEqual((await search("未完成片段")).items, []);
});

test("callers cannot mutate cached summary tags through search results", async t => {
  const { create, command, search, rpc } = await fixture(t);
  await command(await create(), { tags: ["原始标签"] });
  await search("原始标签");
  const hit = (await search("原始标签")).items[0];
  hit.tags.push("客户端修改");
  assert.deepEqual((await rpc("overview")).sessions[0].tags, ["原始标签"]);
  assert.deepEqual((await search("客户端修改")).items, []);
});
