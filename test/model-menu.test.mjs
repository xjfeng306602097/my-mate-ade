import assert from "node:assert/strict";
import { test } from "node:test";
globalThis.window = { mate: {} };
const { modelMenus } = await import("../web/client.js");
const roster = ["codex", "claude"].map((id) => ({ id, available: true, status: "signed_in" }));
const catalog = (id, version) => ({ version, source: "cli", models: [{ id, name: id }] });

test("model menus are lazy, share pending calls, and skip RPC across chat and DAG pickers", async () => {
  const log = [];
  const menus = modelMenus(async (method, body) => {
    log.push([method, body]);
    return catalog(body.provider + "-1", "a");
  });
  menus.observe(roster, { codex: "a", claude: "a" });
  assert.equal(menus.peek("codex"), undefined);
  assert.equal(log.length, 0);
  const [first, second] = await Promise.all([menus.get("codex"), menus.get("codex")]);
  assert.deepEqual(first, second);
  assert.equal(menus.peek("codex").models[0].id, "codex-1");
  await menus.get("codex");
  assert.deepEqual(log, [["models.list", { provider: "codex", refresh: false, versioned: true }]]);
  await menus.get("claude");
  menus.observe(roster, { codex: "b", claude: "a" });
  assert.equal(menus.peek("codex"), undefined);
  assert.ok(menus.peek("claude"));
  menus.observe([roster[0]]);
  assert.equal(menus.peek("claude"), undefined);
  assert.deepEqual((await menus.get("claude")).models, []);
  assert.equal(log.length, 2);
});

test("manual refresh preserves usable results during loading and failures, resets on unpair", async () => {
  let calls = 0;
  const menus = modelMenus(async (_, { refresh }) => {
    calls++;
    if (calls === 3) throw Error("unavailable");
    return refresh ? catalog("latest", "b") : catalog("original", "a");
  });
  menus.observe(roster, { codex: "a" });
  await menus.get("codex");
  const refresh = menus.get("codex", true);
  assert.equal(menus.peek("codex").models[0].id, "original");
  assert.equal((await refresh).models[0].id, "latest");
  menus.observe(roster, { codex: "b" });
  await menus.get("codex");
  assert.equal(calls, 2);
  assert.equal((await menus.get("codex", true)).stale, true);
  assert.equal(menus.peek("codex").models[0].id, "latest");
  menus.clear();
  assert.equal(menus.peek("codex"), undefined);
});

test("empty and unavailable listings never poison the next open", async () => {
  let calls = 0;
  const menus = modelMenus(async () => ++calls === 1 ? { source: "none", models: [] } : catalog("fixed", "a"));
  menus.observe(roster);
  assert.equal((await menus.get("codex")).models.length, 0);
  assert.equal(menus.peek("codex"), undefined);
  assert.equal((await menus.get("codex")).models[0].id, "fixed");
  assert.equal(calls, 2);
});

test("a refresh can finish after its overview, and a newer peer wins over a delayed response", async () => {
  let calls = 0;
  const menus = modelMenus(async () => {
    calls++;
    return catalog("model-" + calls, ["a", "b", "c", "d"][calls - 1]);
  });
  menus.observe(roster, { codex: "a" });
  await menus.get("codex");
  const refresh = menus.get("codex", true);
  menus.observe(roster, { codex: "b" });
  assert.equal((await refresh).models[0].id, "model-2");
  assert.equal(menus.peek("codex").models[0].id, "model-2");
  const late = menus.get("codex", true);
  menus.observe(roster, { codex: "d" });
  assert.equal((await late).models[0].id, "model-4");
  assert.equal(menus.peek("codex").models[0].id, "model-4");
  assert.equal(calls, 4);
});

test("failed refresh reports server fallback and cannot restore an unpaired client's data", async () => {
  let calls = 0;
  const menus = modelMenus(async () => {
    if (++calls === 3) throw Error("offline");
    return { ...catalog("saved", "a"), source: "cache" };
  });
  menus.observe(roster, { codex: "a" });
  assert.ok(!(await menus.get("codex")).stale);
  assert.equal((await menus.get("codex", true)).stale, true);
  const pending = menus.get("codex", true);
  menus.clear();
  assert.deepEqual((await pending).models, []);
  assert.equal(menus.peek("codex"), undefined);
});
