import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { MobileHost } from "../dist/phone/mobile.js";
import { targetOf } from "../web/remote.js";

const token = randomBytes(32).toString("base64url");
const origin = "https://ade-gateway.example";
function setup(t) {
  let registry = { devices: [] };
  const attempts = [];
  const store = {
    load: () => structuredClone(registry),
    save: (r) => {
      registry = structuredClone(r);
    },
  };
  const config = { origin, token, start: (...params) => attempts.push(params) };
  const create = (relay = config) => {
    const host = new MobileHost({ store, relay, port: 0, addresses: () => [], dispatch: async () => null });
    t.after(() => host.close());
    return host;
  };
  return { create, config, attempts, store };
}

test("relay is opt-in, keeps its token and destination private from client input, and reports retries", async (t) => {
  const { create, attempts, store, config } = setup(t);
  const host = create();
  await host.resume();
  assert.equal(attempts.length, 0);
  await host.start("relay", "https://untrusted.invalid");
  assert.equal(attempts.length, 1);
  const [chosen, passed, port, signal, ready] = attempts[0];
  assert.equal(chosen, origin);
  assert.equal(passed, token);
  assert.ok(port > 0);
  assert.equal(host.status().relayOnline, false);
  ready(false, "无法验证固定中继的 HTTPS 证书。");
  assert.match(host.status().error, /证书/);
  ready(true);
  assert.equal(host.status().error, undefined);
  assert.equal(host.status().relayOnline, true);
  const invite = targetOf({ invite: host.issue().link });
  assert.ok(invite.endpoints.includes("wss://ade-gateway.example/ade/connect"));
  assert.ok(!JSON.stringify([invite, host.status(), store.load()]).includes(token));
  ready(false);
  assert.equal(host.status().enabled, true);
  assert.equal(host.status().relayOnline, false);
  await host.close();
  assert.equal(signal.aborted, true);
  ready(false, "stale");
  assert.equal(host.status().error, undefined);
  const changed = create({ ...config, origin: "https://other.example" });
  await changed.resume();
  assert.equal(changed.status().enabled, false);
  assert.ok(changed.status().error);
  assert.equal(attempts.length, 1);
  const fresh = create();
  await fresh.resume();
  assert.equal(attempts.length, 2);
  ready(true);
  assert.equal(fresh.status().relayOnline, false);
  await fresh.stop();
  await fresh.resume();
  assert.equal(attempts.length, 2);
});

test("invalid relay settings cannot start an external connection and do not block LAN mode", async (t) => {
  const { create, attempts, config } = setup(t);
  for (const bad of [
    { token: "unsafe" },
    { origin: "http://remote.invalid" },
    { origin: origin + "/path" },
    { origin: "https://user@example.org" },
  ]) {
    const host = create({ ...config, ...bad });
    assert.equal(host.status().relayHost, undefined);
    await assert.rejects(host.start("relay"), /中继/);
    await host.start("lan");
    assert.equal(host.status().enabled, true);
    assert.ok(host.status().endpoints.every((x) => x.startsWith("ws://")));
    await host.stop();
  }
  assert.equal(attempts.length, 0);
});

test("hosted relay derives scoped endpoint and refuses changed identity on resume", async (t) => {
  const { create, config, attempts, store } = setup(t);
  const host = create({ ...config, hosted: true });
  await host.start("relay", "https://untrusted.invalid");
  assert.throws(() => host.issue(), /中继尚未连接/);
  assert.equal(host.status().expires_at, undefined);
  const ready = attempts[0][4];
  ready(true);
  const { createHash } = await import("node:crypto");
  const hash = createHash("sha256").update(token, "utf8").digest("hex");
  assert.deepEqual(targetOf({ invite: host.issue().link }).endpoints, [`wss://ade-gateway.example/ade/${hash}/connect`]);
  ready(false);
  assert.throws(() => host.issue(), /中继尚未连接/);
  assert.equal(host.status().relayHosted, true);
  assert.equal(attempts[0][5], true);
  assert.ok(!JSON.stringify([host.status(), store.load()]).includes(token));
  await host.close();
  const changed = create({ ...config, hosted: true, token: randomBytes(32).toString("base64url") });
  await changed.resume();
  assert.equal(changed.status().enabled, false);
  assert.ok(changed.status().error);
  const legacy = create(config);
  await legacy.resume();
  assert.equal(legacy.status().enabled, false);
});

test("restoring a legacy LAN cannot publish a relay or silently issue another local code", async (t) => {
  const { create, config, attempts, store } = setup(t);
  const hosted = { ...config, hosted: true };
  const offline = create(hosted);
  await offline.resume();
  assert.equal(offline.status().enabled, false);
  store.save({ devices: [], resume: "" });
  const old = create(hosted);
  await old.resume();
  assert.equal(old.status().legacyLan, true);
  assert.throws(() => old.issue(), /扫码远程/);
  await old.close();
  const again = create(hosted);
  await again.resume();
  assert.equal(again.status().legacyLan, true);
  const port = again.status().endpoints.at(-1);
  await again.start("lan");
  assert.equal(again.status().legacyLan, false);
  assert.deepEqual(targetOf({ invite: again.issue().link }).endpoints, [port]);
  await again.close();
  const local = create(hosted);
  await local.resume();
  assert.equal(local.status().legacyLan, false);
  assert.equal(local.status().mode, "lan");
  assert.doesNotThrow(() => local.issue());
  await local.stop();
  await local.resume();
  assert.equal(local.status().enabled, false);
  assert.equal(attempts.length, 0);
});

test("a failed upgrade leaves the LAN port and grants intact and cancels the attempted relay", async (t) => {
  const { create, config, attempts, store } = setup(t);
  store.save({ devices: [], resume: "" });
  const host = create({ ...config, hosted: true });
  await host.resume();
  const before = host.status();
  const save = store.save;
  store.save = () => { throw Error("storage unavailable"); };
  await assert.rejects(host.start("relay"), /安全保存/);
  assert.equal(attempts[0][3].aborted, true);
  attempts[0][4](true);
  assert.deepEqual(host.status(), before);
  store.save = save;
  await host.start();
  assert.equal(host.status().mode, "relay");
  assert.equal(host.status().legacyLan, false);
  assert.equal(host.status().endpoints.at(-1), before.endpoints.at(-1));
  attempts[1][4](true);
  assert.ok(host.issue().link);
  await host.stop();
  await host.resume();
  assert.equal(attempts.length, 2);
  assert.equal(host.status().enabled, false);
});

test("a stop while resolving the desktop proxy cannot attach a relay afterwards", async (t) => {
  const { create, config, attempts, store } = setup(t);
  const proxy = Promise.withResolvers();
  const host = create({ ...config, hosted: true, resolveProxy: () => proxy.promise });
  await host.start("lan");
  const pending = host.start("relay");
  await host.stop();
  proxy.resolve(undefined);
  await assert.rejects(pending, /取消/);
  assert.equal(host.status().enabled, false);
  assert.equal(attempts.length, 0);
  assert.equal(store.load().resume, undefined);
});

test("a saved custom HTTPS endpoint remains selected when hosted pairing becomes available", async (t) => {
  const { create, config, attempts, store } = setup(t);
  store.save({ devices: [], resume: "https://private.example" });
  const host = create({ ...config, hosted: true });
  await host.resume();
  assert.equal(host.status().mode, "custom");
  assert.equal(host.status().legacyLan, false);
  const endpoints = targetOf({ invite: host.issue().link }).endpoints;
  assert.ok(endpoints.includes("wss://private.example/ade/connect"));
  assert.ok(endpoints.some((url) => url.startsWith("ws://127.0.0.1:")));
  assert.equal(attempts.length, 0);
  assert.equal(store.load().resume, "https://private.example");
});
