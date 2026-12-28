import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { on, once } from "node:events";
import { test } from "node:test";
import { WebSocket } from "ws";
import { MobileHost } from "../dist/phone/mobile.js";
import { ProjectAccess } from "../dist/project-access.js";
import { createCore } from "../dist/core.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channel, ephemeral } from "../web/protocol.js";

const origin = "http://127.0.0.1";
const auth = { type: "auth", name: "Android" };
const rpc = (id, method = "overview", body = {}) => ({ type: "rpc", id, method, body });
const timeout = { timeout: 12000 };

async function setup(t, dispatch = async () => ({ sessions: [] }), onRevoke, push) {
  let registry = { devices: [] };
  const calls = [];
  const store = {
    load: () => structuredClone(registry),
    save: (next) => (registry = structuredClone(next)),
  };
  function create() {
    const host = new MobileHost({
      store,
      onRevoke, push,
      dispatch: (method, body) => {
        calls.push({ method, body });
        return dispatch(method, body);
      },
      port: 0,
      addresses: () => [],
      tunnel: () => assert.fail("No tunnels in mobile channel tests"),
    });
    t.after(() => host.close());
    return host;
  }
  const host = create();
  await host.start("lan");
  return { host, create, store, calls };
}

function issue(host) {
  const { link, qr, qrModules, expires_at } = host.issue();
  assert.match(link, /^mymate:\/\/pair#[a-zA-Z0-9_-]+$/);
  assert.match(qr, /^data:image\/.+;base64,/);
  const gif = Buffer.from(qr.split(",")[1], "base64");
  assert.equal(gif.readUInt16LE(6), qrModules * 5);
  assert.equal(gif.readUInt16LE(8), qrModules * 5);
  const invite = JSON.parse(Buffer.from(link.split("#")[1], "base64url").toString());
  assert.equal(invite.v, 1);
  assert.equal(Buffer.from(invite.secret, "base64url").length, 32);
  assert.deepEqual(invite.endpoints, host.status().endpoints);
  assert.equal(host.status().expires_at, expires_at);
  return invite;
}

function url(host) {
  const endpoint = host.status().endpoints[0];
  assert.match(endpoint, /^ws:\/\/127\.0\.0\.1:\d+\/ade\/connect$/);
  return endpoint;
}

async function connect(t, endpoint, options = { origin }) {
  const socket = new WebSocket(endpoint, { handshakeTimeout: 3000, ...options });
  t.after(() => socket.terminate());
  const closed = new Promise((resolve) => socket.once("close", resolve));
  // The public key and encrypted challenge can arrive in one network read.
  const inbox = on(socket, "message", { close: ["close"], signal: t.signal });
  await once(socket, "open", { signal: t.signal });
  async function frame(binary) {
    const { done, value } = await inbox.next();
    assert.equal(done, false, "unexpected channel closure");
    const [data, isBinary] = value;
    assert.equal(isBinary, binary);
    return data;
  }
  return { socket, closed, frame };
}

async function handshake(t, host, { id, secret }) {
  const { socket, closed, frame } = await connect(t, url(host));
  const local = await ephemeral();
  socket.send(JSON.stringify({ v: 1, id, key: local.key }));
  const hello = JSON.parse((await frame(false)).toString());
  assert.deepEqual(Object.keys(hello).sort(), ["key", "v"]);
  assert.equal(hello.v, 1);
  const cipher = await channel("app", local, hello.key, id, secret);
  const read = async () => cipher.open(await frame(true));
  async function send(value) {
    const packet = await cipher.seal(value);
    socket.send(packet);
    return packet;
  }
  async function login() {
    await send(auth);
    const ready = await read();
    assert.equal(ready.type, "ready");
    assert.deepEqual(ready.host.endpoints, host.status().endpoints);
    return ready.host;
  }
  return { socket, closed, send, read, login };
}

async function challenge(t, host, data = issue(host)) {
  const phone = await handshake(t, host, data);
  assert.deepEqual(await phone.read(), { type: "challenge" });
  return phone;
}

async function refused(t, host, id) {
  const { socket, closed } = await connect(t, url(host));
  socket.send(JSON.stringify({ v: 1, id, key: (await ephemeral()).key }));
  assert.equal(await closed, 4003);
}

test("Android loads both catalogs and their native effort levels over the same paired channel", timeout, async t => {
  const dir = mkdtempSync(join(tmpdir(),"ade-phone-options-"));
  const queries = [];
  const levels = {codex:["low","high","xhigh","persistent"], claude:["low","medium","high","xhigh","max"]};
  const roster = Object.keys(levels).map(id => ({id,available:true,status:"signed_in"}));
  const core = createCore(dir, () => assert.fail("no inference"), async () => roster, async provider => {
    queries.push(provider);
    return {source:"cli", models:[{id:provider+"-test",name:"Example",efforts:levels[provider]}],
      defaultEfforts:levels[provider]};
  });
  t.after(() => {core.stop(); rmSync(dir,{recursive:true,force:true});});
  await core.scan();
  const {host} = await setup(t, (method,body) => core.dispatch(method,body,{canElevate:()=>false}));
  const client = await challenge(t,host);
  await client.login();
  let id = 0;
  const ask = async (method,body) => {
    await client.send(rpc(++id,method,body));
    const reply = await client.read();
    assert.equal(reply.error,undefined);
    assert.equal(reply.id,id);
    return reply.data;
  };
  for (const provider of Object.keys(levels)) {
    const count = queries.length;
    await ask("harness.options",{provider,model:"",discover:false});
    assert.equal(queries.length,count);
    const defaults = await ask("harness.options",{provider,model:"",discover:true});
    assert.deepEqual(defaults.efforts.map(e=>e.id),["default",...levels[provider]]);
    const menu = await ask("models.list",{provider,versioned:true});
    assert.deepEqual(menu.models,[{id:provider+"-test",name:"Example"}]);
    const options = await ask("harness.options",{provider,model:menu.models[0].id,discover:true});
    assert.deepEqual(options.efforts.map(e=>e.id),["default",...levels[provider]]);
    assert.deepEqual(options.modes.map(e=>e.id),["default"]);
  }
  assert.deepEqual(queries,["codex","claude"]);
});

test("Android pairs once, sees encrypted RPC replies and receives ordered updates", timeout, async (t) => {
  const { host, calls, store } = await setup(t);
  const invite = issue(host);
  const phone = await challenge(t, host, invite);
  const second = await challenge(t, host, invite);
  assert.deepEqual(store.load().devices, []);
  const grant = await phone.login();
  assert.notEqual(grant.id, invite.id);
  assert.notEqual(grant.secret, invite.secret);
  assert.equal(store.load().devices[0].secret, grant.secret);
  assert.equal(host.status().devices[0].online, true);
  assert.equal(host.status().expires_at, undefined);
  assert.ok(!JSON.stringify(host.status()).includes(grant.secret));
  assert.ok(!JSON.stringify(store.load()).includes(invite.secret));

  // Even a second connection that got as far as the challenge cannot reuse it.
  await second.send(auth);
  assert.equal(await second.closed, 4003);
  await refused(t, host, invite.id);
  assert.equal(store.load().devices.length, 1);
  await phone.send(rpc(1));
  assert.deepEqual(await phone.read(), { type: "result", id: 1, data: { sessions: [] } });
  assert.deepEqual(calls, [{ method: "overview", body: {} }]);
  const events = [
    { id: "s", revision: 2, entry: { sequence: 1, kind: "assistant", text: "增量" } },
    { id: "s", revision: 3, done: true },
  ];
  for (const event of events) host.publish(event);
  for (const event of events) assert.deepEqual(await phone.read(), { type: "event", event });
});

test("only phone RPCs reach dispatch and internal failures stay on the host", timeout, async (t) => {
  const { host, calls } = await setup(t, async (method) => {
    if (method === "overview") throw Error("PRIVATE_ERROR");
    if (method === "session.command") throw Object.assign(Error("stale"), { status: 409 });
    return null;
  });
  const phone = await challenge(t, host);
  await phone.login();
  let id = 0;
  for (const method of [
    "workspace.add",
    "workspace.remove",
    "scan",
    "phone.mobileIssue",
    "phone.mobileStart",
    "phone.revoke",
    "unknown",
  ]) {
    await phone.send(rpc(++id, method));
    const response = await phone.read();
    assert.deepEqual(response, { type: "result", id, error: "手机端不支持此操作。" });
  }
  assert.equal(calls.length, 0);
  const body = { id: "s", action: "interrupt", revision: 1 };
  await phone.send(rpc(++id, "session.command", body));
  assert.deepEqual(await phone.read(), { type: "result", id, error: "stale", status: 409 });
  assert.deepEqual(calls[0], { method: "session.command", body });
  await phone.send(rpc(++id));
  assert.deepEqual(await phone.read(), { type: "result", id, error: "电脑端无法完成操作。" });
});

test(
  "device credentials survive restart, displace the old socket and stop working after revocation",
  timeout,
  async (t) => {
    const { host, create, store } = await setup(t);
    const first = await challenge(t, host);
    const grant = await first.login();
    await host.close();
    await first.closed;

    const next = create();
    await next.resume();
    const old = await challenge(t, next, grant);
    assert.deepEqual(await old.login(), { ...grant, endpoints: next.status().endpoints });
    const phone = await challenge(t, next, grant);
    assert.equal((await phone.login()).id, grant.id);
    await old.closed;
    assert.equal(next.status().devices.length, 1);
    await phone.send({ type: "ping" });
    assert.deepEqual(await phone.read(), { type: "pong" });

    next.revoke(grant.id);
    assert.deepEqual(await phone.read(), { type: "revoked" });
    assert.equal(await phone.closed, 4003);
    await refused(t, next, grant.id);
    assert.deepEqual(store.load().devices, []);
    await next.stop();
    const stopped = create();
    await stopped.resume();
    assert.equal(stopped.status().enabled, false);
  }
);

for (const action of ["mobile logout", "desktop revocation"]) {
  test(action + " clears only that device's pairing and project grants", timeout, async (t) => {
    const access = new ProjectAccess();
    const { host, store } = await setup(t, undefined, id => access.removeDevice(id));
    const leaving = await challenge(t, host);
    const old = await leaving.login();
    const other = await challenge(t, host);
    const kept = await other.login();
    access.set(old.id, "project", "shell");
    access.set(old.id, "second", "edit");
    access.set(kept.id, "project", "shell");
    if (action === "mobile logout") {
      // Device identity comes from the encrypted peer, never the payload.
      await leaving.send({ type: "logout", device_id: kept.id });
    } else host.revoke(old.id);
    assert.deepEqual(await leaving.read(), { type: "revoked" });
    assert.equal(access.level(old.id, "project"), "none");
    assert.equal(access.level(old.id, "second"), "none");
    assert.equal(access.level(kept.id, "project"), "shell");
    assert.equal(await leaving.closed, 4003);
    await refused(t, host, old.id);
    assert.deepEqual(store.load().devices.map((d) => d.id), [kept.id]);
    const event = { id: "flow", revision: 2, node_id: "n", preview: "正在处理" };
    host.publish(event);
    assert.deepEqual(await other.read(), { type: "event", event });
  });
}

test("rotated and expired invitations cannot enroll a device", timeout, async (t) => {
  const { host, store } = await setup(t);
  const old = issue(host);
  const invite = issue(host);
  await refused(t, host, old.id);
  const pending = await challenge(t, host, invite);
  const expiry = Date.parse(host.status().expires_at);
  t.mock.method(Date, "now", () => expiry + 1);
  await pending.send(auth);
  assert.equal(await pending.closed, 4003);
  await refused(t, host, invite.id);
  assert.deepEqual(store.load().devices, []);
});

test("only the packaged app origin and exact WebSocket path are accepted", timeout, async (t) => {
  const { host } = await setup(t);
  const endpoint = url(host);
  for (const options of [
    {},
    { origin: "null" },
    { origin: "https://other.invalid" },
    { origin: "http://127.0.0.1:8080" },
  ]) {
    await assert.rejects(connect(t, endpoint, options));
  }
  await assert.rejects(connect(t, endpoint + "?query"));
  const phone = await challenge(t, host);
  await phone.login();
});

test(
  "unauthenticated and wrong-secret clients cannot use RPCs or consume the invitation",
  timeout,
  async (t) => {
    const { host, store, calls } = await setup(t);
    const invite = issue(host);
    const early = await challenge(t, host, invite);
    await early.send(rpc(1));
    await early.closed;
    const wrong = await handshake(t, host, { ...invite, secret: randomBytes(32).toString("base64url") });
    await assert.rejects(wrong.read(), { name: "OperationError" });
    await wrong.send(auth);
    await wrong.closed;
    assert.deepEqual(calls, []);
    assert.deepEqual(store.load().devices, []);
    await (await challenge(t, host, invite)).login();
  }
);

test("each encrypted request is bound to its sequence and connection", timeout, async (t) => {
  const { host, calls } = await setup(t);
  const first = await challenge(t, host);
  const grant = await first.login();
  const packet = await first.send(rpc(1));
  assert.equal((await first.read()).type, "result");
  first.socket.send(packet);
  await first.closed;
  const second = await challenge(t, host, grant);
  await second.login();
  second.socket.send(packet);
  await second.closed;
  assert.deepEqual(calls, [{ method: "overview", body: {} }]);
});

test("only a paired encrypted channel can subscribe its own browser; revocation removes the endpoint",timeout,async t=>{
  const {WebPush}=await import("../dist/phone/web-push.js");
  const {createPassphraseCodec}=await import("../dist/phone/devices.js");
  const store=mkdtempSync(join(tmpdir(),"ade-encrypted-push-"));
  t.after(()=>rmSync(store,{recursive:true,force:true,maxRetries:3}));
  const pushes=[];
  const service=new WebPush(store,createPassphraseCodec(store,randomBytes(18).toString("hex")),
    "mailto:test@example.invalid",async(url,headers)=>{pushes.push({url,headers});return {status:201};});
  const {host,calls}=await setup(t,undefined,undefined,{service,taskStatus:()=>({status:"failed",phase:"blocked"})});
  const phone=await challenge(t,host);
  const grant=await phone.login();
  const call=async (n,method,body={})=>{
    await phone.send(rpc(n,method,body));
    const reply=await phone.read();
    assert.equal(reply.type,"result");
    assert.equal(reply.id,n);
    return reply.data;
  };
  const {key}=await call(1,"push.key");
  const endpoint="https://web.push.apple.com/"+randomBytes(36).toString("base64url");
  const payload={key,confirmed:true,endpoint,device:"unrelated"};
  assert.equal((await call(2,"push.enable",payload)).enabled,true);
  assert.equal((await call(3,"push.status",{endpoint})).matched,true);
  assert.equal(service.rpc("push.status",{},"unrelated").enabled,false);
  assert.deepEqual(calls,[]);
  host.publish({done:true,revision:52,id:"test-task"});
  assert.equal((await phone.read()).type,"event");
  await new Promise(resolve=>setTimeout(resolve,450));
  assert.equal(pushes.length,1);
  assert.equal(pushes[0].url.href,endpoint);
  assert.doesNotMatch(JSON.stringify(pushes[0].headers),/test-task|blocked|failed/);
  host.revoke(grant.id);
  assert.equal(service.rpc("push.status",{},grant.id).enabled,false);
  host.publish({done:true,revision:53,id:"test-task"});
  await new Promise(resolve=>setTimeout(resolve,280));
  assert.equal(pushes.length,1);
});
