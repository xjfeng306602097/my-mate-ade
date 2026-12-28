import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { MobileHost } from "../dist/phone/mobile.js";
import { ProjectAccess } from "../dist/project-access.js";
import { ProtectedDevices } from "../dist/phone/devices.js";
import { MobileClient, nativeClient, targetOf } from "../web/remote.js";

const timeout = { timeout: 14000 };
async function until(predicate) {
  for (let i = 0; i < 350; i++) {
    if (predicate()) return;
    await wait(20);
  }
  assert.fail("expected connection state not reached");
}

async function setup(t, options = {}) {
  let saved = { devices: [] };
  const store = { load: () => structuredClone(saved), save: (r) => (saved = structuredClone(r)) };
  const calls = [];
  const host = new MobileHost({
    port: 0,
    addresses: () => [],
    store,
    dispatch: async (method, body) => {
      calls.push([method, body]);
      return { ok: true, method };
    },
    ...options,
  });
  t.after(() => host.close());
  return { store, host, calls };
}

function clientFor(t, opening, create) {
  let saved = opening.host;
  const states = [],
    events = [];
  const client = new MobileClient(
    {
      opening: () => JSON.stringify(opening),
      save: (data) => {
        saved = JSON.parse(data);
        return true;
      },
      forget: (id) => {
        assert.equal(saved.id, id);
        saved = undefined;
      },
    },
    (state, _, route) => states.push({ state, route }),
    create ?? ((url) => new WebSocket(url, { origin: "http://127.0.0.1" }))
  );
  t.after(() => client.stop());
  client.subscribe(
    (event) => events.push(event),
    () => {}
  );
  return { client, states, events, saved: () => saved };
}

// The WebView only needs these DOM operations for the connection UI. Make
// node identity and placement observable without loading a browser or APK.
function phonePage(t, bridge) {
  const attached = new Set(), locks = [], status = [];
  const element = () => {
    const children = new Map();
    return {
      classList: new Set(), dataset: {}, textContent: "",
      append(node) { attached.add(node); },
      before(node) { attached.add(node); node.beforeElement = this; },
      remove() { attached.delete(this); },
      replaceChildren() { this.textContent = ""; },
      close() { this.open = false; },
      querySelector(key) {
        if (!children.has(key)) children.set(key, {});
        return children.get(key);
      },
    };
  };
  const ids = Object.fromEntries(["shell", "top", "page", "rail", "modal", "toast"].map(id => [id, element()]));
  const old = { window: globalThis.window, document: globalThis.document };
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), {
    body: element(), createElement: element, getElementById: id => ids[id],
  });
  window.addEventListener("ade-locked", e => locks.push(!!e.detail?.terminal));
  const client = nativeClient(bridge);
  client.subscribe(() => {}, ready => status.push(ready));
  t.after(() => {
    client.stop();
    for (const [key, value] of Object.entries(old))
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
  });
  const find = name => [...attached].find(node => node.className === name);
  return { client, ids, status, locks, strip: () => find("mobile-reconnect"), panel: () => find("mobile-link") };
}

test("the Android read-only monitor syncs a review on a real encrypted desktop event and clears it on resolution", timeout, async t => {
  const id = "ade_" + "b".repeat(64);
  const methods = [], alerts = [], states = [];
  let revision = 1, revoked = false;
  const { host } = await setup(t, { dispatch: async method => {
    methods.push(method);
    return { sessions: [{ session_id: id, revision, status: "idle",
      team_phase: revision === 2 ? "awaiting_review" : "implementing" }] };
  } });
  await host.start("lan");
  const paired = clientFor(t, { invite: host.issue().link });
  await paired.client.start();
  const grant = paired.saved();
  paired.client.stop();
  const priorWindow = globalThis.window, priorSocket = globalThis.WebSocket;
  const start = MobileClient.prototype.start;
  let monitor;
  t.mock.method(MobileClient.prototype, "start", function () {
    monitor = this;
    return start.call(this);
  });
  t.after(() => {
    monitor?.stop();
    globalThis.WebSocket = priorSocket;
    if (priorWindow === undefined) delete globalThis.window;
    else globalThis.window = priorWindow;
  });
  globalThis.WebSocket = class extends WebSocket {
    constructor(url) { super(url, {origin: "http://127.0.0.1"}); }
  };
  globalThis.window = Object.assign(new EventTarget(), { AdeMonitor: {
    opening: () => JSON.stringify({host:grant, attention:true, reviewAlerts:true}),
    save: value => JSON.parse(value).id === grant.id,
    linkState: active => states.push(active),
    pendingReviewAt: (count, target) => alerts.push([count, target]),
    forget: device => { revoked = device === grant.id; },
  } });
  await import("../web/mobile-monitor.js");
  await until(() => alerts.length === 1);
  assert.equal(states.at(-1), true);
  host.publish({id, revision: ++revision, done: true, reviewPending: true});
  await until(() => alerts.length === 2);
  host.publish({id, revision: ++revision, done: true, reviewPending: false});
  await until(() => alerts.length === 3);
  assert.deepEqual(alerts, [[0,""], [1,id], [0,""]]);
  assert.deepEqual(methods, ["overview", "overview", "overview"]);
  host.revoke(grant.id);
  await until(() => revoked);
  assert.equal(states.at(-1), false);
});

test("the production Android monitor recovers an offline review on an encrypted reconnect and forwards new revisions exactly once", timeout, async t => {
  const id = "ade_" + "d".repeat(64);
  let revision = 1, phase = "implementing", monitor;
  const calls = [], snapshots = [], alerts = [];
  const {host} = await setup(t,{dispatch:async method=>{
    calls.push(method);
    return {sessions:[{session_id:id,revision,status:"idle",team_phase:phase,title:"hidden"}]};
  }});
  await host.start("lan");
  const paired = clientFor(t,{invite:host.issue().link});
  await paired.client.start();
  const grant = paired.saved();
  paired.client.stop();
  const priorWindow = globalThis.window, priorSocket = globalThis.WebSocket;
  const start = MobileClient.prototype.start;
  t.mock.method(MobileClient.prototype,"start",function (){ monitor = this; return start.call(this); });
  t.after(()=>{
    monitor?.stop();
    globalThis.WebSocket = priorSocket;
    if (priorWindow === undefined) delete globalThis.window;
    else globalThis.window = priorWindow;
  });
  globalThis.WebSocket = class extends WebSocket {
    constructor(url) { super(url,{origin:"http://127.0.0.1"}); }
  };
  globalThis.window = Object.assign(new EventTarget(),{AdeMonitor:{
    opening:()=>JSON.stringify({host:grant,attention:true,reviewAlerts:true}),
    save:value=>JSON.parse(value).id===grant.id,
    linkState(){},
    pendingReviewEvents:json=>snapshots.push(JSON.parse(json)),
    taskAlert:(...args)=>alerts.push(args),
  }});
  await import("../web/mobile-monitor.js?encrypted-reconnect");
  await until(()=>snapshots.length===1);
  monitor.connection.socket.terminate();
  await until(()=>!monitor.connection);
  phase = "awaiting_review";
  revision = 2;
  window.dispatchEvent(new Event("ade-network-change"));
  await until(()=>snapshots.length===2);
  monitor.retryNow();
  await until(()=>calls.length===3 && monitor.connection && monitor.pending.size===0);
  assert.deepEqual(snapshots,[[],[[id,2]]]);
  host.publish({id,revision:++revision,done:true,reviewPending:true});
  await until(()=>snapshots.length===3);
  assert.deepEqual(snapshots[2],[[id,3]]);
  assert.deepEqual(alerts,[],"no duplicate individual notification for a pending review");
  phase = "needs_fix";
  host.publish({id,revision:++revision,done:true,reviewPending:false});
  await until(()=>snapshots.length===4);
  assert.deepEqual(snapshots[3],[]);
  assert.deepEqual(alerts,[[id,"failed",id+":4:failed"]]);
  assert.ok(calls.every(method=>method==="overview"));
});

test("phone hands a stalled workspace to the monitor, then reconnects without losing the draft", timeout, async t => {
  const { host, calls } = await setup(t);
  await host.start("lan");
  const signals = [];
  const { client, ids } = phonePage(t, {
    opening: () => JSON.stringify({ invite: host.issue().link }), save: () => true,
    linkState: state => signals.push(state),
  });
  client.create = url => new WebSocket(url, { origin: "http://127.0.0.1" });
  await client.start();
  client.workspaceReady();
  ids.page.textContent = "draft";
  await client.rpc("overview");
  assert.deepEqual(signals, [true]);
  const link = client.connection;
  window.dispatchEvent(new Event("ade-monitor-suspend"));
  window.dispatchEvent(new Event("online"));
  assert.equal(client.connection, undefined);
  assert.equal(client.sockets.size, 0);
  await assert.rejects(client.rpc("session.create"), /正在重新连接/);
  window.dispatchEvent(new Event("ade-monitor-resume"));
  await until(() => client.connection);
  assert.notEqual(client.connection, link);
  assert.equal(ids.page.textContent, "draft");
  assert.deepEqual(calls.map(([method]) => method), ["overview"]);
});

test("WebView preserves a loaded workspace through automatic recovery without resending an operation", timeout, async t => {
  const requests = [], reply = Promise.withResolvers();
  const { host } = await setup(t, { dispatch: async method => {
    requests.push(method);
    if (method === "session.create") return reply.promise;
    return { ok: true };
  } });
  await host.start("lan");
  const { client, ids, status, locks, strip, panel } = phonePage(t, {
    opening: () => JSON.stringify({ invite: host.issue().link }), save: () => true, forget() {},
  });
  let offline = false, failures = 0;
  client.create = url => {
    if (offline) { failures++; throw Error("offline"); }
    return new WebSocket(url, { origin: "http://127.0.0.1" });
  };
  const start = client.start();
  assert.ok(panel() && ids.shell.hidden);
  await start;
  assert.equal(panel(), undefined);
  await client.rpc("overview");
  client.workspaceReady();
  ids.page.textContent = "conversation and draft";
  ids.modal.open = true;
  const interrupted = assert.rejects(client.rpc("session.create"), /连接已中断/);
  await until(() => requests.includes("session.create"));
  const link = client.connection;
  window.dispatchEvent(new Event("online"));
  await until(() => client.probe === undefined);
  assert.equal(client.connection, link);
  offline = true;
  link.socket.terminate();
  await interrupted;
  reply.resolve({ ok: true });
  assert.equal(strip().beforeElement, ids.top);
  assert.equal(panel(), undefined);
  assert.equal(ids.shell.hidden, false);
  assert.equal(ids.modal.open, true);
  assert.equal(client.pending.size, 0);
  await assert.rejects(client.rpc("session.create"), /重新连接/);
  const bar = strip();
  bar.querySelector(".retry").onclick();
  await until(() => failures > 0);
  assert.equal(strip(), bar);
  assert.deepEqual(locks, []);
  offline = false;
  await until(() => client.connection);
  assert.equal(strip(), undefined);
  assert.equal(ids.page.textContent, "conversation and draft");
  assert.deepEqual(status, [false, true, false, true]);
  assert.deepEqual(requests, ["overview", "session.create"]);
  host.revoke(client.host.id);
  await until(() => client.stopped);
  assert.deepEqual(locks, [true]);
  assert.equal(ids.modal.open, false);
  assert.equal(ids.shell.hidden, true);
  assert.equal(ids.page.textContent, "");
  assert.match(panel().querySelector("p").textContent, /撤销/);
});

test("WebView keeps an unverified workspace hidden until authentication and clears it on switch", timeout, async t => {
  const { host } = await setup(t), { host: other } = await setup(t);
  await Promise.all([host.start("lan"), other.start("lan")]);
  let wrong = false, switched = false;
  const { client, ids, locks, strip, panel } = phonePage(t, {
    opening: () => JSON.stringify({ invite: host.issue().link }), save: () => true, home: () => { switched = true; },
  });
  client.create = url => new WebSocket(wrong ? other.status().endpoints[0] : url, { origin: "http://127.0.0.1" });
  await client.start();
  client.workspaceReady();
  ids.page.textContent = "private session";
  wrong = true;
  client.retryNow();
  await until(() => locks.length);
  assert.deepEqual(locks, [false]);
  assert.ok(ids.shell.hidden && panel());
  wrong = false;
  document.dispatchEvent(new Event("visibilitychange"));
  assert.ok(ids.shell.hidden && !strip());
  await until(() => client.connection);
  assert.ok(!ids.shell.hidden && !panel());
  assert.equal(ids.page.textContent, "private session");
  client.retryNow();
  strip().querySelector(".switch").onclick();
  assert.ok(switched && client.stopped && ids.shell.hidden);
  assert.equal(ids.page.textContent, "");
  assert.deepEqual(locks, [false, true]);
  assert.equal(strip(), undefined);
  assert.equal(document.body.dataset.computer, undefined);
});

test("a silent WebView socket times out, explains a long interruption and retries until stopped", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, strip, panel } = phonePage(t, {});
  client.host = { id: "test", name: "fixture", endpoints: ["ws://127.0.0.1:1/ade/connect"] };
  let attempts = 0;
  client.create = () => { attempts++; throw Error("offline"); };
  client.first = false;
  client.show("offline", "fixture");
  assert.ok(panel() && !strip());
  client.connection = {};
  client.send = () => {};
  client.show("online", "fixture", "USB");
  client.workspaceReady();
  window.dispatchEvent(new Event("offline"));
  t.mock.timers.tick(8000);
  const bar = strip();
  assert.ok(bar && !panel());
  for (let i = 0; i < 60; i++) t.mock.timers.tick(1000);
  assert.equal(strip(), bar);
  assert.match(bar.querySelector("p").textContent, /仍在重连/);
  assert.ok(attempts >= 6);
  const before = attempts;
  client.stop();
  window.dispatchEvent(new Event("online"));
  t.mock.timers.tick(60000);
  assert.equal(attempts, before);
  assert.equal(strip(), undefined);
});

test("a cold start that cannot reach the desktop shows a retry countdown and retries at least every 5 seconds", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const { client, panel } = phonePage(t, {});
  client.host = { id: "test", name: "fixture", endpoints: ["ws://127.0.0.1:1/ade/connect"] };
  const dials = [];
  client.create = () => { dials.push(Date.now()); throw Error("offline"); };
  client.dial();
  t.mock.timers.tick(0);
  const page = panel();
  assert.ok(page);
  assert.match(page.innerHTML, /立即重试/);
  const note = page.querySelector(".retry-note");
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, "1 秒后自动重试");
  assert.equal(page.querySelector(".primary").hidden, false);
  for (let i = 0; i < 40; i++) t.mock.timers.tick(1000);
  const gaps = dials.slice(1).map((at, i) => at - dials[i]);
  assert.deepEqual(gaps.slice(0, 4), [1000, 2000, 4000, 5000]);
  assert.ok(gaps.every(gap => gap <= 5000), String(gaps));
  assert.ok(dials.length >= 9, String(dials.length));
  // Between attempts the countdown keeps moving instead of freezing on a dead end.
  const seen = new Set();
  for (let i = 0; i < 5; i++) { seen.add(note.textContent); t.mock.timers.tick(1000); }
  assert.ok([...seen].some(text => /^[2-5] 秒后自动重试$/.test(text)), [...seen].join("|"));
  // The first good connection removes the panel and stops the countdown.
  clearTimeout(client.retry);
  client.connection = { line: 0, count: 1 };
  client.show("online", "fixture", "USB");
  assert.equal(panel(), undefined);
  const text = note.textContent;
  t.mock.timers.tick(3000);
  assert.equal(note.textContent, text);
});

test("device grants use the authenticated peer, with independent project, edit and terminal access", timeout, async (t) => {
  const access = new ProjectAccess();
  const { host } = await setup(t, { dispatch: async (method, body, device) => {
    access.check(device, body.workspace_id, method);
    return { granted: method };
  } });
  await host.start("lan");
  const a = clientFor(t, { invite: host.issue().link });
  await a.client.start();
  const b = clientFor(t, { invite: host.issue().link });
  await b.client.start();
  const identity = a.saved().id;
  const body = { workspace_id: "w", device_id: identity, level: "shell" };
  await assert.rejects(a.client.rpc("project.grant", body), /不支持/);
  await assert.rejects(a.client.rpc("speech.dictate"), /不支持/);
  await assert.rejects(a.client.rpc("terminal.open", body), /权限/);
  access.set(identity, "w", "read");
  assert.equal((await a.client.rpc("project.read", body)).granted, "project.read");
  await assert.rejects(b.client.rpc("project.read", body), /权限/);
  await assert.rejects(a.client.rpc("project.read", { ...body, workspace_id: "w2" }), /权限/);
  await assert.rejects(a.client.rpc("project.save", body), /权限/);
  access.set(identity, "w", "edit");
  assert.equal((await a.client.rpc("project.save", body)).granted, "project.save");
  await assert.rejects(a.client.rpc("terminal.open", body), /权限/);
  access.set(identity, "w", "shell");
  assert.equal((await a.client.rpc("terminal.open", body)).granted, "terminal.open");
  await assert.rejects(b.client.rpc("terminal.open", body), /权限/);
  access.removeWorkspace("w");
  await assert.rejects(a.client.rpc("terminal.read", body), /权限/);
  access.set(identity, "w", "edit");
  access.removeDevice(identity);
  assert.equal(access.level(identity, "w"), "none");
});

test("losing project access stops the next encrypted file slice and keeps the session usable", timeout, async (t) => {
  let checks = 0;
  const { host } = await setup(t, {
    dispatch: async (method) => method === "project.read"
      ? { encoding: "base64", content: "a".repeat(1024 * 1024) } : { ok: true },
    guardTransfer: () => () => { if (++checks > 1) throw new Error("revoked"); },
  });
  await host.start("lan");
  const a = clientFor(t, { invite: host.issue().link });
  await a.client.start();
  await assert.rejects(a.client.rpc("project.read", { workspace_id: "w" }), /传输已停止/);
  assert.equal(checks, 2);
  assert.ok((await a.client.rpc("overview")).ok);
});

test("the relay client receives only new text after a full base, and a replacement after redaction", timeout, async (t) => {
  const { host } = await setup(t);
  await host.start("lan");
  const a = clientFor(t, { invite: host.issue().link });
  await a.client.start();
  const publish = (text) => host.publish({ id: "chat", revision: 7, entry: { kind: "assistant", sequence: 3, text } });
  const text = "中文".repeat(200);
  publish(text);
  publish(text + "增量");
  const b = clientFor(t, { invite: host.issue().link });
  await b.client.start();
  publish(text + "增量🌎");
  publish("[已隐藏]");
  await until(() => b.events.length === 2 && a.events.length === 4);
  assert.equal(a.events[0].entry.text, text);
  assert.equal(a.events[1].offset, text.length);
  assert.equal(a.events[1].entry.text, "增量");
  assert.equal(a.events[2].entry.text, "🌎");
  assert.equal(b.events[0].entry.text, text + "增量🌎");
  assert.equal(b.events[0].offset, undefined);
  assert.equal(a.events[3].entry.text, "[已隐藏]");
  assert.equal(a.events[3].offset, undefined);
});

test(
  "the bundled phone client pairs over an authenticated socket, keeps one device, resumes, receives events and handles revocation",
  timeout,
  async (t) => {
    const { host, calls, store } = await setup(t);
    await host.start("lan");
    const invite = host.issue().link;
    const first = clientFor(t, { invite });
    await first.client.start();
    assert.equal(first.states.at(-1).route, "USB");
    const saved = first.saved();
    assert.notEqual(saved.id, targetOf({ invite }).id);
    assert.equal(host.status().devices[0].online, true);
    assert.equal(JSON.stringify(host.status()).includes(saved.secret), false);
    await assert.rejects(first.client.rpc("phone.mobileIssue"), /不支持/);
    assert.deepEqual(await first.client.rpc("session.get", { id: "test" }), {
      ok: true,
      method: "session.get",
    });
    assert.deepEqual(calls, [["session.get", { id: "test" }]]);
    host.publish({ id: "test", revision: 2, done: true });
    await until(() => first.events.length === 1);
    assert.equal(first.events[0].done, true);
    first.client.stop();
    const second = clientFor(t, { host: saved });
    await second.client.start();
    assert.equal(host.status().devices.length, 1);
    host.revoke(saved.id);
    await until(() => second.states.at(-1).state === "expired");
    assert.equal(second.saved(), undefined);
    assert.deepEqual(store.load().devices, []);
  }
);

test("Wi-Fi gets priority over USB, and the label follows the authenticated route", timeout, async (t) => {
  const { host } = await setup(t, { addresses: () => ["192.168.1.8"] });
  await host.start("lan");
  const [wifi, usb] = host.status().endpoints;
  const attempts = [];
  let wifiOnline = true;
  const phone = clientFor(t, { invite: host.issue().link }, (uri) => {
    attempts.push(uri);
    if (uri === wifi && !wifiOnline) throw Error("Wi-Fi offline");
    // The isolated test server only listens on loopback.
    return new WebSocket(usb, { origin: "http://127.0.0.1" });
  });
  await phone.client.start();
  assert.equal(phone.states.at(-1).route, "局域网");
  assert.equal(attempts[0], wifi);
  wifiOnline = false;
  phone.client.retryNow();
  await until(() => phone.states.at(-1).route === "USB");
  assert.deepEqual(attempts.slice(-2), [wifi, usb]);
  assert.equal(host.status().devices.length, 1);
  wifiOnline = true;
  phone.client.retryNow();
  await until(() => phone.states.at(-1).route === "局域网");
  assert.equal(host.status().devices.length, 1);
});

test("switching to hosted pairing keeps live LAN clients and the same authenticated listener", timeout, async (t) => {
  let ready;
  const { host, store } = await setup(t, {
    relay: {
      hosted: true,
      origin: "https://relay.invalid",
      token: "a".repeat(43),
      start: (_url, _key, _port, _signal, callback) => { ready = callback; },
    },
  });
  await host.start("lan");
  const local = host.status().endpoints.at(-1);
  const phone = clientFor(t, { invite: host.issue().link });
  await phone.client.start();
  const saved = phone.saved();
  host.issue();
  await host.start("relay");
  assert.equal(host.status().expires_at, undefined);
  assert.throws(() => host.issue(), /中继/);
  assert.equal(host.status().endpoints.at(-1), local);
  assert.equal((await phone.client.rpc("overview")).ok, true);
  ready(true);
  assert.equal((await phone.client.rpc("overview")).ok, true);
  assert.equal(phone.states.filter((item) => item.state === "online").length, 1);
  assert.deepEqual(store.load().devices.map((d) => d.id), [saved.id]);
  assert.equal(host.status().devices[0].online, true);
});

test("hosted pairing uses only WSS, then saves relay-first routes with authenticated local fallback", timeout, async (t) => {
  const { host } = await setup(t, {
    addresses: () => ["192.168.1.8", "172.18.1.3"],
    relay: {
      hosted: true,
      origin: "https://relay.invalid",
      token: "b".repeat(43),
      start: (_url, _key, _port, _signal, ready) => ready(true),
    },
  });
  await host.start();
  const { link } = host.issue();
  const [relay, wifi, , local] = host.status().endpoints;
  assert.match(relay, /^wss:\/\/relay\.invalid\/ade\/[a-f0-9]{64}\/connect$/);
  assert.deepEqual(targetOf({ invite: link }).endpoints, [relay]);
  let online = true;
  const attempts = [];
  const create = (url) => {
    attempts.push(url);
    if (url === relay && !online) throw Error("simulated loss of the relay");
    if (url !== relay && url !== wifi) throw Error("no secondary network");
    return new WebSocket(local, { origin: "http://127.0.0.1" });
  };
  const first = clientFor(t, { invite: link }, create);
  await first.client.start();
  const saved = first.saved();
  assert.deepEqual(attempts, [relay]);
  assert.deepEqual(saved.endpoints, host.status().endpoints);
  assert.deepEqual(first.states.map((s) => s.state), ["connecting", "verifying", "online"]);
  assert.equal(first.states.at(-1).route, "跨网");
  first.client.stop();
  // A 0.1.4 profile can list local addresses ahead of the hosted URL.
  const existing = clientFor(t, { host: { ...saved, endpoints: [wifi, relay, local] } }, create);
  await existing.client.start();
  assert.deepEqual(attempts, [relay, relay]);
  online = false;
  existing.client.retryNow();
  await until(() => existing.states.at(-1).route === "局域网");
  assert.deepEqual(attempts.slice(2, 4), [relay, wifi]);
  assert.equal(existing.saved().id, saved.id);
  assert.equal((await existing.client.rpc("overview")).ok, true);
});

test("dual hosted routes race once, remember the authenticated winner and switch without replaying a command", timeout, async (t) => {
  const config = (name, token) => ({
    origin: "https://" + name + ".invalid", token: token.repeat(43), hosted: true,
    start: (_url, _key, _port, _signal, ready) => ready(true),
  });
  const { host, calls } = await setup(t, {
    relay: { ...config("primary", "a"), backups: [config("backup", "b")] },
  });
  await host.start();
  const link = host.issue().link;
  const [main, alt, local] = host.status().endpoints;
  assert.deepEqual(targetOf({ invite: link }).endpoints, [main, alt]);
  const dials = [];
  let primaryOnline = false;
  let current;
  const create = (url) => {
    dials.push(url);
    if (url === main && !primaryOnline) throw Error("primary unavailable");
    if (url !== main && url !== alt) throw Error("no direct route");
    current = new WebSocket(local, { origin: "http://127.0.0.1" });
    return current;
  };
  const a = clientFor(t, { invite: link }, create);
  await a.client.start();
  const saved = a.saved();
  assert.equal(saved.endpoints[0], alt);
  assert.equal(a.client.connection.line, 2);
  assert.equal(a.client.connection.count, 2);
  assert.equal(host.status().devices.length, 1);
  a.client.stop();
  dials.length = 0;
  const b = clientFor(t, { host: saved }, create);
  await b.client.start();
  assert.deepEqual(dials, [alt]);
  await b.client.rpc("session.command", { action: "review" });
  primaryOnline = true;
  current.terminate();
  await until(() => b.client.connection?.line === 1);
  assert.equal(b.saved().id, saved.id);
  assert.equal(b.saved().endpoints[0], main);
  assert.equal((await b.client.rpc("overview")).ok, true);
  assert.equal(calls.filter(([method]) => method === "session.command").length, 1);
  assert.equal(host.status().devices.length, 1);
  host.revoke(saved.id);
  await until(() => !b.saved());
});

test("a local fallback invite is opt-in, works when both relays are unavailable and keeps the remote routes", timeout, async (t) => {
  const base = { hosted: true, origin: "https://abc.invalid", token: "a".repeat(43), start: () => {} };
  const { host } = await setup(t, {
    relay: { ...base, backups: [{ ...base, origin: "https://xyz.invalid", token: "b".repeat(43) }] },
  });
  await host.start();
  assert.throws(() => host.issue(), /中继/);
  const invite = host.issue(true);
  assert.equal(invite.allowLocal, true);
  const urls = targetOf({ invite: invite.link }).endpoints;
  assert.equal(urls.length, 3);
  const a = clientFor(t, { invite: invite.link }, (url) => {
    if (url !== urls.at(-1)) throw Error("remote unavailable");
    return new WebSocket(url, { origin: "http://127.0.0.1" });
  });
  await a.client.start();
  assert.equal(a.states.at(-1).route, "USB");
  assert.deepEqual(a.saved().endpoints, urls);
});

test("a network change while redeeming a code keeps the final encrypted grant and retries with it", timeout, async (t) => {
  const { host } = await setup(t);
  await host.start("lan");
  const invite = host.issue().link;
  let attempts = 0;
  const phone = clientFor(t, { invite }, (url) => {
    const socket = new WebSocket(url, { origin: "http://127.0.0.1" });
    if (++attempts === 1) {
      const send = socket.send.bind(socket);
      socket.send = (data) => {
        send(data);
        if (typeof data !== "string") phone.client.wake();
      };
      let received = 0;
      socket.on("message", () => {
        // Simulate a hangup after receiving ready, before WebCrypto finishes.
        if (++received === 3) socket.terminate();
      });
    }
    return socket;
  });
  await phone.client.start();
  assert.equal(attempts, 2);
  assert.equal(host.status().devices.length, 1);
  assert.equal(phone.saved().id, host.status().devices[0].id);
  assert.equal((await phone.client.rpc("overview")).ok, true);
});

test(
  "network loss reconnects over the other route without replaying an in-flight command",
  timeout,
  async (t) => {
    const { host, calls } = await setup(t);
    await host.start("custom", "https://relay.invalid");
    const route = host.status().endpoints.find((u) => u.startsWith("ws:"));
    let hasLAN = true;
    let live;
    const phone = clientFor(t, { invite: host.issue().link }, (url) => {
      const direct = url.startsWith("ws:");
      if (direct && !hasLAN) throw Error("LAN offline");
      live = new WebSocket(route, { origin: "http://127.0.0.1" });
      return live;
    });
    await phone.client.start();
    assert.equal(phone.states.at(-1).route, "USB");
    await phone.client.rpc("session.create", { request_id: "once" });
    hasLAN = false;
    live.terminate();
    await until(() => phone.states.at(-1).route === "跨网");
    assert.equal(host.status().devices.length, 1);
    assert.equal(calls.length, 1);
    assert.equal((await phone.client.rpc("overview")).ok, true);
  }
);

test(
  "a stale LAN rejection permits remote recovery without replaying an in-flight task",
  timeout,
  async (t) => {
    const accepted = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const submissions = [];
    const { host } = await setup(t, {
      addresses: () => ["192.168.1.8"],
      dispatch: async (method, body) => {
        if (method === "session.create") {
          submissions.push(body.request_id);
          accepted.resolve();
          return reply.promise;
        }
        return { ok: true };
      },
    });
    t.after(() => reply.resolve({ ok: true }));
    const { host: other } = await setup(t);
    await other.start("lan");
    await host.start("custom", "https://relay.invalid");
    const [wifi, relay, loopback] = host.status().endpoints;
    const wrongComputer = other.status().endpoints[0];
    let live,
      moved = false,
      remoteAttempts = 0;
    const phone = clientFor(t, { invite: host.issue().link }, (url) => {
      // Only real loopback sockets are opened. The old LAN address now points
      // to another ADE instance which cannot recognize this device.
      if (url === loopback) throw Error("USB disconnected");
      if (moved && url === wifi) return new WebSocket(wrongComputer, { origin: "http://127.0.0.1" });
      if (url === relay && (!moved || ++remoteAttempts === 1)) throw Error("Relay temporarily offline");
      live = new WebSocket(loopback, { origin: "http://127.0.0.1" });
      return live;
    });
    await phone.client.start();
    const saved = phone.saved();
    const disconnected = assert.rejects(
      phone.client.rpc("session.create", { request_id: "once" }),
      /连接已中断/
    );
    await accepted.promise;
    moved = true;
    live.terminate();
    await disconnected;
    reply.resolve({ ok: true });
    await until(() => phone.states.at(-1).state === "unverified" || phone.states.at(-1).state === "expired");
    assert.equal(phone.states.at(-1).state, "unverified");
    assert.deepEqual(phone.saved(), saved);
    await until(() => phone.states.at(-1).route === "跨网");
    assert.equal(remoteAttempts, 2);
    assert.equal(phone.saved().id, saved.id);
    assert.equal((await phone.client.rpc("overview")).ok, true);
    assert.deepEqual(submissions, ["once"]);
  }
);

test("an unreachable hosted endpoint stays in retry mode until the WebSocket connects", timeout, async (t) => {
  const { host } = await setup(t, {
    relay: {
      hosted: true, origin: "https://relay.invalid", token: "c".repeat(43),
      start: (_url, _key, _port, _signal, ready) => ready(true),
    },
  });
  await host.start();
  const phone = clientFor(t, { invite: host.issue().link }, () => { throw Error("offline"); });
  void phone.client.start();
  await until(() => phone.states.length >= 4);
  assert.deepEqual(phone.states.slice(0, 4).map((s) => s.state), ["connecting", "offline", "retrying", "offline"]);
});

test("an offline device receiving only 4003 keeps its saved grant and retries", timeout, async (t) => {
  const { host } = await setup(t);
  await host.start("lan");
  const first = clientFor(t, { invite: host.issue().link });
  await first.client.start();
  const saved = first.saved();
  first.client.stop();
  await until(() => !host.status().devices[0].online);
  host.revoke(saved.id);
  const phone = clientFor(t, { host: saved });
  void phone.client.start();
  await until(() => phone.states.filter((item) => item.state === "unverified").length >= 2);
  assert.deepEqual(phone.saved(), saved);
  assert.equal(host.status().devices.length, 0);
});

test("an invalidated initial invitation still prompts for a new code", timeout, async (t) => {
  const { host } = await setup(t);
  await host.start("lan");
  const invite = host.issue().link;
  host.issue();
  const phone = clientFor(t, { invite });
  void phone.client.start();
  await until(() => phone.states.at(-1).state === "expired");
  assert.equal(phone.client.stopped, true);
  assert.equal(phone.saved(), undefined);
  assert.equal(host.status().devices.length, 0);
});

test("temporary tunnel lifecycle is opt-in and does not expose a browser endpoint", timeout, async (t) => {
  let aborted = false,
    ended;
  const { host, store } = await setup(t, {
    tunnel: async (port, signal, onExit) => {
      assert.ok(port > 0 && port !== 6385);
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      ended = onExit;
      return "https://sample.trycloudflare.com";
    },
  });
  await host.start("quick");
  const { endpoints } = targetOf({ invite: host.issue().link });
  assert.equal(endpoints[0], "wss://sample.trycloudflare.com/ade/connect");
  assert.equal(store.load().resume, undefined);
  const blocked = await fetch(endpoints.at(-1).replace("ws:", "http:").replace("/ade/connect", "/rpc"));
  assert.equal(blocked.status, 404);
  ended();
  assert.ok(host.status().error);
  assert.equal(host.status().expires_at, undefined);
  assert.equal(
    host.status().endpoints.some((e) => e.startsWith("wss:")),
    false
  );
  await host.stop();
  assert.ok(aborted);
  await host.resume();
  assert.equal(host.status().enabled, false);
});

test(
  "persistent device store fails closed, preserves LAN opt-in across restarts, and accepts an explicit disable",
  timeout,
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "ade-registry-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const codec = {
      isEncryptionAvailable: () => true,
      encryptString: (text) => Buffer.from(text).reverse(),
      decryptString: (data) => data.reverse().toString(),
    };
    const store = new ProtectedDevices(root, codec);
    const { host } = await setup(t, { store });
    await host.start("lan");
    const invite = host.issue().link;
    const phone = clientFor(t, { invite });
    await phone.client.start();
    const id = phone.saved().id;
    phone.client.stop();
    await host.close();
    assert.ok(!readFileSync(join(root, "mobile.bin")).includes(phone.saved().secret));
    const restored = (await setup(t, { store })).host;
    await restored.resume();
    assert.equal(restored.status().enabled, true);
    assert.equal(restored.status().devices[0].id, id);
    await restored.stop();
    assert.equal(store.load().resume, undefined);
    codec.isEncryptionAvailable = () => false;
    const locked = (await setup(t, { store })).host;
    await assert.rejects(locked.start("lan"), /凭据/);
  }
);

test("phone rejects arbitrary paths, public plaintext, invalid keys and embedded credentials", () => {
  const host = { id: crypto.randomUUID(), name: "test", secret: "a".repeat(43), endpoints: [] };
  const shared = `/ade/${"a".repeat(64)}/connect`;
  assert.doesNotThrow(() => targetOf({ host: { ...host, endpoints: [`wss://example.org${shared}`] } }));
  for (const route of [
    `ws://10.0.0.1:6386${shared}`,
    `wss://user@example.org${shared}`,
    `wss://example.org${shared}?x=1`,
    `wss://example.org${shared}#x`,
    `wss://example.org/ade/${"A".repeat(64)}/connect`,
    `wss://example.org/ade/${"a".repeat(63)}/connect`,
    "ws://example.org:6386/ade/connect",
    "ws://192.168.1.1.example.org:123/ade/connect",
    "wss://user:secret@example.org/ade/connect",
    "https://localhost",
    "wss://example.com/rpc",
    "ws://10.0.0.1:6386/ade/connect?data=1",
  ]) {
    assert.throws(() => targetOf({ host: { ...host, endpoints: [route] } }));
  }
  assert.throws(() => targetOf({ invite: "mymate://pair#bad" }));
});

test("an open workspace shows only trusted connection diagnoses without replacing the draft or retry controls", t => {
  const { client, ids, strip, panel } = phonePage(t, {});
  client.host = { id: "test", name: "fixture", endpoints: [], emqx: { url: "wss://relay.invalid/private-id" } };
  client.connection = {};
  client.show("online", "fixture", "国内中继");
  client.workspaceReady();
  ids.page.textContent = "尚未发送";
  client.show("offline", "fixture");
  const bar = strip();
  const report = detail => window.dispatchEvent(new CustomEvent("ade-relay-error", { detail }));
  for (const [detail, reason] of [["dns", "域名解析失败"], ["host", "找不到电脑"], ["tls","证书未通过验证"], ["busy","繁忙"]]) {
    report(detail);
    assert.match(bar.querySelector("p").textContent, new RegExp(reason));
    assert.equal(strip(), bar);
  }
  const text = bar.querySelector("p").textContent;
  report("private-id"); // untrusted, never echo details
  assert.equal(bar.querySelector("p").textContent, text);
  client.show("verifying", "fixture");
  report("tls");
  assert.match(bar.querySelector("p").textContent, /等待电脑验证/);
  assert.ok(!panel() && !ids.shell.hidden);
  client.show("online", "fixture", "国内中继");
  assert.equal(strip(), undefined);
  assert.equal(ids.page.textContent, "尚未发送");
});

test("20 encrypted WebSocket handoffs and expired probes never replay an acknowledged request", {timeout:30000},async t=>{
  const {host,calls}=await setup(t);
  await host.start("lan");
  const {client,ids}=phonePage(t,{opening:()=>JSON.stringify({invite:host.issue().link}),save:()=>true});
  client.create=url=>new WebSocket(url,{origin:"http://127.0.0.1"});
  await client.start();
  client.workspaceReady();
  for(let i=0;i<20;i++) {
    const old=client.connection;
    const text="同一台电脑 "+i;
    ids.page.textContent=text;
    await client.rpc("session.create",{provider:"codex",request_id:crypto.randomUUID(),prompt:text});
    if(i%2) {
      window.dispatchEvent(new Event("ade-monitor-suspend"));
      window.dispatchEvent(new Event("ade-network-change"));
      assert.equal(client.connection,undefined);
      window.dispatchEvent(new Event("ade-monitor-resume"));
    } else {
      client.wake();
      client.probeAt=Date.now()-9000;
      window.dispatchEvent(new Event("ade-foreground"));
    }
    await until(()=>client.connection && client.connection!==old);
    window.dispatchEvent(new Event("ade-network-change"));
    window.dispatchEvent(new Event("ade-foreground"));
    await client.rpc("overview");
    assert.equal(client.pending.size,0);
    assert.equal(ids.page.textContent,text);
  }
  assert.equal(calls.filter(([method])=>method==="session.create").length,20);
  assert.equal(calls.filter(([method])=>method==="overview").length,20);
});
