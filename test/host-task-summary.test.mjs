import test from "node:test";
import assert from "node:assert/strict";
import { hostTaskSnapshot, hostTaskState, remotePermissions, decideRemotePermission } from "../web/ops-panels.js";
import { MobileClient } from "../web/remote.js";

const now = Date.now();
const makeHost = id => ({
  id, name: id, authenticated: true, online: true, last_heartbeat_at: new Date(now - 3000).toISOString(),
  sessions: [{ host_id: id, session_id: "same", status: "running", revision: 4 }], permissions: [],
});

test("Multi-host summary keeps matching session ids distinct and excludes unauthenticated, stale, revoked and offline results", () => {
  const laptop = makeHost("laptop"), server = makeHost("server");
  laptop.permissions.push({ host_id: "laptop", owner_id: "same", id: "pending" });
  laptop.sessions.push({ host_id: "laptop", session_id: "bad", status: "failed" });
  server.sessions.push({ host_id: "server", session_id: "review", team_phase: "awaiting_review" });
  server.sessions.push({ host_id: "laptop", session_id: "wrong", status: "failed" });
  server.permissions.push({ host_id: "laptop", owner_id: "same", id: "pending" });
  const hosts = [laptop, server,
    { ...makeHost("revoked"), revoked: true },
    { ...makeHost("old"), last_heartbeat_at: new Date(now - 120000).toISOString(), last_seen: new Date(now).toISOString() },
    { ...makeHost("disconnected"), online: false }, { ...makeHost("unpaired"), authenticated: false }];
  const snapshot = hostTaskSnapshot(hosts,
    [{ session_id: "same", status: "interrupted" }, { host_id: "fake", session_id: "x", status: "failed" }], now);
  assert.deepEqual(snapshot.counts, { permission: 1, running: 1, review: 1, issue: 1, resume: 1 });
  assert.deepEqual(snapshot.rows.filter(r => r.session_id === "same").map(r => r.host_id), ["local", "laptop", "server"]);
  assert.deepEqual(snapshot.unavailable.map(r => r.state), ["stale", "offline"]);
  assert.equal(hostTaskState({ ...server, last_heartbeat_at: "invalid" }, now), "stale");
  assert.equal(hostTaskState({ ...server, id: "local " }, now), "revoked");
});

const permission = {
  id: "p", provider: "codex", kind: "execute", title: "npm test", owner_id: "same", node_id: "n",
  expires_at: new Date(now + 120000).toISOString(),
};

test("Remote approval shows only current complete requests for the actual host and task", () => {
  const read = permissions => remotePermissions({ permissions }, "laptop", "same", now);
  assert.deepEqual(read([permission]), [{ ...permission, host_id: "laptop" }]);
  assert.deepEqual(read([permission, { ...permission, owner_id: "different" }]), []);
  for (const override of [{ owner_id: "other" }, { host_id: "server" }, { title: "" }, { title: "a\u202eb" },
    { expires_at: "invalid" }, { expires_at: new Date(now).toISOString() }]) {
    assert.deepEqual(read([{ ...permission, ...override }]), []);
  }
});

test("Approval revalidates the host-scoped command and active session before choosing once", async () => {
  const calls = [];
  const target = { ...permission, host_id: "laptop" };
  let command = permission;
  const rpc = async (method, body) => {
    calls.push({ method, body });
    if (method === "host.dispatch") return { permissions: [command] };
    return { ok: true };
  };
  for (const override of [{ title: "npm run build" }, { owner_id: "next" }, { provider: "other" }, { node_id: "next" }]) {
    command = { ...permission, ...override };
    await assert.rejects(decideRemotePermission(rpc, "laptop", "same", target, true, () => true), /请求已变化/);
  }
  command = permission;
  let live = true;
  await assert.rejects(decideRemotePermission(rpc, "laptop", "same", target, true, () => {
    const before = live;
    live = false;
    return before;
  }), /请求已变化/);
  await assert.rejects(decideRemotePermission(rpc, "server", "same", target, true, () => true), /来源已变化/);
  assert.ok(calls.every(c => c.method === "host.dispatch" && c.body.host_id === "laptop"));
  await decideRemotePermission(rpc, "laptop", "same", target, true, () => true);
  assert.deepEqual(calls.at(-1), { method: "host.approve", body: {
    host_id: "laptop", kind: "permission", permission_id: "p", allow: true, remember: false,
  } });
});

test("Resume signals avoid restarting a handshake or disturbing a suspended client", () => {
  const client = new MobileClient({}, () => {});
  let retries = 0;
  client.retryNow = () => { client.lastDialAt = Date.now(); retries++; };
  client.wake();
  assert.equal(retries, 0, "still loading the paired host");
  client.host = { id: "paired" };
  client.wake();
  client.wake();
  client.wake();
  assert.equal(retries, 1);
  client.suspended = true;
  client.lastDialAt -= 2000;
  client.wake();
  assert.equal(retries, 1);
  client.suspended = false;
  client.connection = { socket: { readyState: 3 } };
  client.wake();
  assert.equal(retries, 2, "recover an already closed connection without waiting for ping timeout");
});
