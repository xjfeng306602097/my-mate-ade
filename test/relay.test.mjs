import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { WebSocket } from "ws";
import { MobileHost } from "../dist/phone/mobile.js";
import { serveRelay, startRelay, validRelayToken } from "../dist/phone/relay.js";
import { MobileClient } from "../web/remote.js";

const token = () => randomBytes(32).toString("base64url");
const timeout = { timeout: 15000 };
const origin = "http://127.0.0.1";
async function until(predicate) {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await wait(20);
  }
  assert.fail("expected relay state not reached");
}

async function relay(t, key, port = 0) {
  const stop = new AbortController();
  const server = serveRelay(key, port, stop.signal);
  t.after(() => stop.abort());
  await once(server, "listening");
  const address = server.address();
  assert.equal(address.address, "127.0.0.1");
  return {
    server,
    stop,
    port: address.port,
    http: origin + ":" + address.port,
    ws: "ws://127.0.0.1:" + address.port,
  };
}

async function connect(t, url, auth, from = origin) {
  const ws = new WebSocket(url, {
    origin: from,
    handshakeTimeout: 1000,
    headers: auth ? { Authorization: "Bearer " + auth } : {},
  });
  t.after(() => ws.terminate());
  await once(ws, "open");
  return ws;
}

test("the relay never dials a plaintext public endpoint or accepts a weak host configuration", () => {
  const signal = new AbortController().signal;
  const key = token();
  assert.equal(validRelayToken(key), true);
  for (const unsafe of ["", "short", "a".repeat(33) + "\r\n", "b".repeat(257), null]) {
    assert.equal(validRelayToken(unsafe), false);
    assert.throws(() => serveRelay(unsafe, 0, signal), /token/);
    assert.throws(() => startRelay("https://example.invalid", unsafe, 6386, signal, assert.fail), /令牌/);
  }
  for (const url of [
    "http://remote.invalid",
    "https://user@relay.invalid",
    "https://relay.invalid/other",
    "https://relay.invalid?q",
    "https://relay.invalid#frag",
    "http://localhost:80",
  ]) {
    assert.throws(() => startRelay(url, key, 6386, signal, assert.fail), /HTTPS/);
  }
  assert.throws(() => startRelay("https://example.invalid", key, 6385, signal, assert.fail), /端口/);
});

test("outbound registration cannot follow redirects with a desktop token", timeout, async (t) => {
  const stop = new AbortController();
  const routes = [];
  const server = createServer((req, res) => {
    routes.push(req.url);
    res.writeHead(302, { Location: "/other" }).end();
  });
  t.after(() => stop.abort());
  server.listen({ host: "127.0.0.1", port: 0, signal: stop.signal });
  await once(server, "listening");
  const states = [];
  startRelay(origin + ":" + server.address().port, token(), 6386, stop.signal, (state) => states.push(state));
  await until(() => states.at(-1) === false);
  assert.deepEqual(routes, ["/ade/host"]);
});

test(
  "only a single authenticated control connection can attach one matching data channel to each phone",
  timeout,
  async (t) => {
    const key = token();
    const edge = await relay(t, key);
    const host = edge.ws + "/ade/host";
    const app = edge.ws + "/ade/connect";
    assert.equal((await fetch(edge.http + "/ade/connect")).status, 404);
    await assert.rejects(connect(t, app));
    await assert.rejects(connect(t, host));
    await assert.rejects(connect(t, host, token()));
    const control = await connect(t, host, key);
    await assert.rejects(connect(t, host, key));
    await assert.rejects(connect(t, app, undefined, "https://other.invalid"));
    await assert.rejects(connect(t, app + "?unexpected"));
    const pending = once(control, "message");
    const phone = await connect(t, app);
    const [id] = await pending;
    assert.match(id.toString(), /^[A-Za-z0-9_-]{32}$/);
    const channel = edge.ws + "/ade/channel/" + id;
    await assert.rejects(connect(t, channel));
    await assert.rejects(connect(t, channel, token()));
    await assert.rejects(connect(t, channel + "x", key));
    const data = await connect(t, channel, key);
    await assert.rejects(connect(t, channel, key));
    const binary = once(data, "message");
    phone.send(Buffer.from([255, 1, 128]));
    assert.deepEqual(await binary, [Buffer.from([255, 1, 128]), true]);
    const text = once(phone, "message");
    data.send("reply");
    assert.deepEqual(await text, [Buffer.from("reply"), false]);
    // A full set of pending requests must not preempt the existing owner or phone.
    await Promise.all(Array.from({ length: 23 }, () => connect(t, app)));
    await assert.rejects(connect(t, app));
    const confirmed = once(data, "message");
    phone.send("still here");
    assert.deepEqual(await confirmed, [Buffer.from("still here"), false]);
    const closing = once(control, "close");
    control.close();
    await closing;
    const active = once(phone, "message");
    data.send("no control link");
    assert.equal((await active)[0].toString(), "no control link");
    const replacement = new WebSocket(host, { headers: { Authorization: "Bearer " + key } });
    t.after(() => replacement.terminate());
    const messages = [];
    replacement.on("message", (message) => messages.push(message.toString()));
    await once(replacement, "open");
    await until(() => messages.length === 24);
    assert.equal(messages[0], "ready");
    assert.equal(new Set(messages.slice(1)).size, 23);
    assert.ok(!messages.includes(id.toString()));
    await connect(t, edge.ws + "/ade/channel/" + messages[1], key);
  }
);

test(
  "authenticated app sessions pair through the relay, survive relay restart and honor per-device revocation",
  timeout,
  async (t) => {
    const key = token();
    const edge = await relay(t, key);
    const states = [];
    let controlSocket;
    edge.server.on("upgrade", (req, socket) => {
      if (req.url === "/ade/host") controlSocket = socket;
    });
    const host = new MobileHost({
      port: 0,
      addresses: () => [],
      relay: {
        origin: "https://relay.invalid",
        token: key,
        start: (url, auth, port, signal, onState) => {
          assert.equal(url, "https://relay.invalid");
          startRelay(edge.http, auth, port, signal, (online) => {
            states.push(online);
            onState(online);
          });
        },
      },
      store: { load: () => ({ devices: [] }), save() {} },
      dispatch: async (method, body) => {
        if (method === "artifact.preview" && body.unsupported) {
          throw Object.assign(new Error("暂不支持此文件格式，请在电脑上查看。"), { status: 415 });
        }
        if (method === "artifact.preview") {
          return { mime: "application/pdf", encoding: "base64", content: Buffer.alloc(8 * 1024 * 1024, 0xab).toString("base64") };
        }
        return { method, value: body.value };
      },
    });
    t.after(() => host.close());
    await host.start("relay");
    await until(() => states.at(-1) === true);
    assert.equal(host.status().relayOnline, true);
    async function pair() {
      let saved;
      const invite = host.issue().link;
      const modes = [];
      const phone = new MobileClient(
        {
          opening: () => JSON.stringify({ invite }),
          save: (data) => {
            saved = JSON.parse(data);
            return true;
          },
          forget: () => {
            saved = null;
          },
        },
        (mode) => modes.push(mode),
        (url) => {
          if (url !== "wss://relay.invalid/ade/connect") throw Error("No direct route in this test");
          // Loopback stands in for the TLS terminator. No traffic leaves the test process's host.
          return new WebSocket(edge.ws + "/ade/connect", { origin });
        }
      );
      t.after(() => phone.stop());
      await phone.start();
      assert.ok(saved);
      assert.ok(!JSON.stringify(saved).includes(key));
      return { phone, id: saved.id, modes };
    }
    const a = await pair(),
      b = await pair();
    assert.notEqual(a.id, b.id);
    const stream = a.phone.rpc("artifact.preview");
    assert.equal((await b.phone.rpc("overview", { value: "live" })).value, "live");
    const file = await stream;
    assert.equal(file.mime, "application/pdf");
    assert.ok(Buffer.from(file.content, "base64").equals(Buffer.alloc(8 * 1024 * 1024, 0xab)));
    await assert.rejects(a.phone.rpc("artifact.preview", { unsupported: true }), (err) => err.status === 415);
    assert.deepEqual(await a.phone.rpc("artifact.download", { value: "chunk-ok" }), { method: "artifact.download", value: "chunk-ok" });
    assert.equal((await a.phone.rpc("overview", { value: "still connected" })).value, "still connected");
    controlSocket.destroy();
    await until(() => states.at(-1) === false);
    assert.equal((await a.phone.rpc("overview", { value: "uninterrupted" })).value, "uninterrupted");
    await until(() => states.at(-1) === true);
    for (const entry of [a, b]) {
      assert.equal(entry.modes.filter((mode) => mode === "online").length, 1);
      const result = await entry.phone.rpc("overview", { value: entry.id });
      assert.deepEqual(result, { method: "overview", value: entry.id });
    }
    await assert.rejects(a.phone.rpc("workspace.add"), /不支持/);
    host.revoke(a.id);
    await until(() => a.modes.at(-1) === "expired");
    assert.equal(host.status().devices.length, 1);
    const stopped = once(edge.server, "close");
    edge.stop.abort();
    await stopped;
    await until(() => states.at(-1) === false);
    const recovered = await relay(t, key, edge.port);
    await until(() => states.at(-1) === true && b.modes.filter((mode) => mode === "online").length >= 2);
    assert.equal((await b.phone.rpc("overview", { value: "resumed" })).value, "resumed");
    assert.equal(host.status().devices[0].id, b.id);
    const disconnected = once(recovered.server, "close");
    recovered.server.close();
    await host.stop();
    await disconnected;
    assert.equal(host.status().devices[0].online, false);
  }
);

test("hosted client uses scoped control and channel routes with local bridge", async (t) => {
  const { createHash } = await import("node:crypto");
  const { WebSocketServer } = await import("ws");
  const key = token(), hash = createHash("sha256").update(key, "utf8").digest("hex");
  const id = randomBytes(24).toString("base64url"), paths = [];
  const localServer = createServer();
  const localWs = new WebSocketServer({ server: localServer });
  localWs.on("connection", ws => ws.on("message", data => ws.send(data)));
  localServer.listen(0, "127.0.0.1"); await once(localServer, "listening");
  const remoteServer = createServer();
  const remoteWs = new WebSocketServer({ noServer: true });
  remoteServer.on("upgrade", (req, socket, head) => {
    paths.push(req.url);
    assert.equal(req.headers.authorization, "Bearer " + key);
    remoteWs.handleUpgrade(req, socket, head, ws => {
      if (req.url.endsWith("/host")) { ws.send("ready"); ws.send(id); }
      else { ws.on("message", data => { assert.equal(data.toString(), "hello"); ws.close(); }); ws.send("hello"); }
    });
  });
  remoteServer.listen(0, "127.0.0.1"); await once(remoteServer, "listening");
  const stop = new AbortController();
  t.after(() => { stop.abort(); localWs.close(); localServer.close(); remoteWs.close(); remoteServer.close(); });
  startRelay(`http://127.0.0.1:${remoteServer.address().port}`, key, localServer.address().port, stop.signal, () => {}, true);
  await until(() => paths.length === 2);
  assert.deepEqual(paths, [`/ade/${hash}/host`, `/ade/${hash}/channel/${id}`]);
});

test("relay socket options use proxy only for secure remote transport", async () => {
  const { relaySocketOptions } = await import("../dist/phone/relay.js");
  assert.deepEqual(relaySocketOptions("http://127.0.0.1:1234", "http://127.0.0.1:8888"), {});
  assert.ok(relaySocketOptions("https://relay.example", "http://127.0.0.1:8888").agent);
  assert.throws(() => relaySocketOptions("https://relay.example", "http://user:pass@proxy.example"));
});
