import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import WebSocket from "ws";
import { routeFor, verifyRelay } from "./smoke.mjs";

const key = () => randomBytes(32).toString("base64url");
const origin = "http://127.0.0.1";
const [primary, backup] = ["wrangler.jsonc", "wrangler.backup.jsonc"].map((file) =>
  JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")));
const loopback = { host: "127.0.0.1", port: 0, cf: false };
function worker(config, tokens, registration, limit = 3) {
  const relay = config.durable_objects.bindings[0];
  const limiter = config.ratelimits[0];
  return {
    name: config.name,
    modules: true,
    compatibilityDate: config.compatibility_date,
    scriptPath: fileURLToPath(new URL(config.main, import.meta.url)),
    durableObjects: { [relay.name]: { className: relay.class_name, useSQLite: true } },
    bindings: {
      ...config.vars,
      ADE_ALLOWED_HOSTS: tokens.map((token) => routeFor(token).slice(5)).join(","),
      ...(registration ? { ADE_PUBLIC_REGISTRATION: "true" } : {}),
    },
    ratelimits: {
      [limiter.name]: { namespace_id: limiter.namespace_id, simple: { ...limiter.simple, limit } },
    },
  };
}

async function fixture(t, tokens = [], registration = false, config = primary) {
  const mf = new Miniflare(convertV4MiniflareOptions({ ...loopback, ...worker(config, tokens, registration) }));
  t.after(() => mf.dispose());
  const address = await mf.ready;
  assert.equal(address.hostname, "127.0.0.1");
  return address.origin;
}

async function bothRoutes(t, tokens = []) {
  const configs = [primary, backup];
  const mf = new Miniflare(convertV4MiniflareOptions({
    ...loopback,
    workers: configs.map((config) => ({
      ...worker(config, tokens, !tokens.length, 4),
      unsafeDirectSockets: [{ host: loopback.host, port: 0 }],
    })),
  }));
  t.after(() => mf.dispose());
  return Promise.all(configs.map(async (config) => {
    const address = await mf.unsafeGetDirectURL(config.name);
    assert.equal(address.hostname, loopback.host);
    return address.origin;
  }));
}

function dial(t, address, path, token, from = origin) {
  const ws = new WebSocket(address.replace(/^http/, "ws") + path, {
    origin: from, handshakeTimeout: 3000, followRedirects: false,
    headers: { "CF-Connecting-IP": "192.0.2.10", ...(token ? { Authorization: "Bearer " + token } : {}) },
  });
  t.after(() => ws.terminate());
  return ws;
}

test("both relay deployments start closed and use separate SQLite and rate-limit namespaces", { timeout: 25000 }, async (t) => {
  assert.equal(primary.name, "my-mate-ade-relay");
  assert.equal(backup.name, "my-mate-ade-relay-backup");
  assert.notEqual(primary.ratelimits[0].namespace_id, backup.ratelimits[0].namespace_id);
  for (const config of [primary, backup]) {
    assert.equal(config.main, "worker.mjs");
    assert.deepEqual(config.vars, { ADE_PUBLIC_REGISTRATION: "false" });
    assert.deepEqual(config.durable_objects.bindings, [{ name: "RELAY", class_name: "AdeRelay" }]);
    assert.deepEqual(config.migrations[0].new_sqlite_classes, ["AdeRelay"]);
    assert.equal(config.ratelimits[0].name, "ADE_LIMITER");
    assert.deepEqual(config.ratelimits[0].simple, { limit: 60, period: 60 });
    const address = await fixture(t, [], false, config);
    const token = key();
    for (const path of ["/host", "/connect"]) {
      await assert.rejects(once(dial(t, address, routeFor(token) + path, token), "open"), /403/);
    }
  }
});

test("the same desktop ID on both Workers cannot share connections, channels or limit buckets",
  { timeout: 25000 }, async (t) => {
    const [main, standby] = await bothRoutes(t);
    const token = key(), route = routeFor(token);
    const owner = dial(t, main, route + "/host", token);
    assert.equal((await once(owner, "message"))[0].toString(), "ready");
    await assert.rejects(once(dial(t, standby, route + "/connect"), "open"), /503/);
    const otherOwner = dial(t, standby, route + "/host", token);
    assert.equal((await once(otherOwner, "message"))[0].toString(), "ready");
    const pending = once(owner, "message");
    const phone = dial(t, main, route + "/connect");
    await once(phone, "open");
    const hello = JSON.stringify({ v: 1, key: randomBytes(65).toString("base64url"), id: crypto.randomUUID() });
    phone.send(hello);
    const channel = route + "/channel/" + (await pending)[0].toString();
    await assert.rejects(once(dial(t, standby, channel, token), "open"), /404/);
    assert.equal((await once(dial(t, main, channel, token), "message"))[0].toString(), hello);
    await assert.rejects(once(dial(t, main, route + "/host", token), "open"), /409/);
    await assert.rejects(once(dial(t, main, route + "/host", token), "open"), /429/);
    const fresh = key();
    const alternate = dial(t, standby, routeFor(fresh) + "/host", fresh);
    assert.equal((await once(alternate, "message"))[0].toString(), "ready");
  });

test("two local Workers with the same synthetic desktop identity independently pair, serve and revoke ADE clients",
  { timeout: 60000 }, async (t) => {
    const token = key();
    const [main, standby] = await bothRoutes(t, [token]);
    await Promise.all([
      verifyRelay(main, token, "primary-only"),
      verifyRelay(standby, token, "backup-only"),
    ]);
  });

test("public registration requires no account and limits upgrades across IDs", { timeout: 15000 }, async (t) => {
  const address = await fixture(t, [], true);
  for (let i = 0; i < 3; i++) {
    const token = key();
    const ws = dial(t, address, routeFor(token) + "/host", token);
    assert.equal((await once(ws, "message"))[0].toString(), "ready");
  }
  const token = key();
  await assert.rejects(once(dial(t, address, routeFor(token) + "/host", token), "open"), /429/);
});

test("the Worker validates both endpoints and bounds the unpaired phone handshake", { timeout: 25000 }, async (t) => {
  const secret = key();
  const other = key();
  const address = await fixture(t, [secret, other]);
  const host = routeFor(secret) + "/host", phone = routeFor(secret) + "/connect";
  assert.equal((await fetch(address + phone)).status, 404);
  for (const [path, bearer, from, expected] of [
    [host, undefined, origin, /401/],
    [host, key(), origin, /401/],
    [host, other, origin, /401/],
    [host + "?alias=1", secret, origin, /404/],
    [phone, undefined, "https://other.invalid", /403/],
    [phone, undefined, origin, /503/],
  ]) await assert.rejects(once(dial(t, address, path, bearer, from), "open"), expected);
  const owner = dial(t, address, host, secret);
  assert.equal((await once(owner, "message"))[0].toString(), "ready");
  await assert.rejects(once(dial(t, address, host, secret), "open"), /409/);
  const pending = once(owner, "message");
  const app = dial(t, address, phone);
  await once(app, "open");
  const hello = JSON.stringify({ v: 1, key: randomBytes(65).toString("base64url"), id: crypto.randomUUID() });
  app.send(hello);
  const id = (await pending)[0].toString();
  assert.match(id, /^[a-zA-Z0-9_-]{32}$/);
  const path = routeFor(secret) + "/channel/" + id;
  await assert.rejects(once(dial(t, address, routeFor(other) + "/channel/" + id, other), "open"), /404/);
  await assert.rejects(once(dial(t, address, path, key()), "open"), /401/);
  const channel = dial(t, address, path, secret);
  const [message, binary] = await once(channel, "message");
  assert.equal(binary, false);
  assert.equal(message.toString(), hello);
  await assert.rejects(once(dial(t, address, path, secret), "open"), /404/);
  const closed = once(app, "close");
  channel.close(4003);
  assert.equal((await closed)[0], 4003);
  const oversized = dial(t, address, phone);
  await once(oversized, "open");
  const stopped = once(oversized, "close");
  oversized.send("a".repeat(801));
  await stopped;
  const plain = dial(t, address, phone);
  await once(plain, "open");
  const rejected = once(plain, "close");
  plain.send("invalid plaintext");
  await rejected;
});

test("two independent desktops each pair two ADE phones and revoke independently",
  { timeout: 60000 }, async (t) => {
    const tokens = [key(), key()];
    const address = await fixture(t, tokens);
    await Promise.all(tokens.map((token, i) => verifyRelay(address, token, "desktop-" + i)));
  });
