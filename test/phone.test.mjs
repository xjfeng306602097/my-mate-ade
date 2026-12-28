import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PhoneHost } from "../dist/phone/index.js";

// Connect to loopback even when simulating the Host forwarded by an HTTPS proxy.
function client(origin, port = new URL(origin).port) {
  return (path, input, extra = {}) =>
    new Promise((resolve, reject) => {
      const method = input === undefined ? "GET" : "POST";
      const headers = { host: new URL(origin).host, "content-type": "application/json", ...extra };
      if (method === "POST" && !("origin" in headers)) headers.origin = origin;
      if (headers.origin === null) delete headers.origin;
      const req = request({ host: "127.0.0.1", port, path, method, headers }, async (res) => {
        const parts = [];
        for await (const chunk of res) parts.push(chunk);
        const bytes = Buffer.concat(parts);
        const text = bytes.toString("utf8");
        const data = res.headers["content-type"]?.includes("application/json") ? JSON.parse(text) : text;
        resolve({ status: res.statusCode, headers: res.headers, data, bytes });
      });
      req.on("error", reject);
      if (typeof input === "string") req.write(input);
      else if (input !== undefined) req.write(JSON.stringify(input));
      req.end();
    });
}

async function setup(t, overrides) {
  const host = new PhoneHost({
    port: 0,
    assets: ".",
    dispatch: async (method, body) => ({ method, body }),
    ...overrides,
  });
  t.after(() => host.stop());
  assert.deepEqual(host.status(), { enabled: false, origin: "", url: "", devices: [] });
  assert.throws(() => host.issue());
  const { origin } = await host.start("");
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  return { host, call: client(origin) };
}

async function pair(host, call) {
  const { code } = host.issue();
  assert.match(code, /^\d{8}$/);
  const res = await call("/remote/pair", { code, name: "测试手机" });
  assert.equal(res.status, 200);
  const cookie = res.headers["set-cookie"][0];
  assert.match(cookie, /; Path=\/; HttpOnly; SameSite=Strict/);
  assert.deepEqual(host.status().devices, [res.data.device]);
  return {
    code,
    cookie,
    data: res.data,
    auth: { cookie: cookie.split(";")[0], "x-csrf-token": res.data.csrf },
  };
}

test("headless HTTP serves every bundled client module and stylesheet with the correct MIME and bytes", async t => {
  const assets = fileURLToPath(new URL("../web/", import.meta.url));
  const { call } = await setup(t, {assets});
  const files = (await readdir(assets,{recursive:true})).map(p => p.replaceAll("\\","/"))
    .filter(p => /\.(?:js|css|webmanifest|png|svg)$/.test(p));
  assert.ok(files.includes("vendor/editor.js") && files.includes("build-info.js"));
  for (const name of files) {
    const response=await call("/"+name);
    assert.equal(response.status,200,name);
    if (name.endsWith(".js")) assert.match(response.headers["content-type"],/^text\/javascript/,name);
    if (name.endsWith(".css")) assert.match(response.headers["content-type"],/^text\/css/,name);
    assert.ok(response.bytes.equals(await readFile(join(assets,name))), name);
  }
  for (const path of ["/vendor/editor.d.ts","/package.json","/hosted-relay.local.json","/test-fixture.js"])
    assert.equal((await call(path)).status,404,path);
});

test("only the web assets are public, with a same-origin CSP", async (t) => {
  const assets = await mkdtemp(join(tmpdir(), "ade-phone-"));
  t.after(() => rm(assets, { recursive: true, force: true }));
  const { call } = await setup(t, { assets });
  await mkdir(join(assets, "vendor"));
  for (const file of ["index.html", "app.js", "client.js", "icons.js", "views.js", "style.css", "logo.svg",
    "chat.css", "pairing.css", "preview.js", "preview.css", "tool-view.js", "tool-view.css", "rich.js", "rich.css",
    "timeline.js", "timeline.css", "vendor/marked.js", "vendor/pdf.js", "vendor/pdf.worker.js",
    "desk.js", "desk.css", "workbench.js", "workbench.css", "terminal.js", "terminal.css", "vendor/xterm.css", "vendor/xterm.js", "vendor/addon-fit.js"]) {
    await writeFile(join(assets, file), file);
    const res = await call(file === "index.html" ? "/" : "/" + file);
    assert.equal(res.data, file);
    assert.match(
      res.headers["content-security-policy"],
      /script-src 'self'; style-src 'self' 'unsafe-inline';/
    );
    assert.equal(res.headers["cache-control"], "no-store");
  }
  for (const path of ["/index.html", "/../app.js", "/%2e%2e/client.js", "/rpc", "/.env"])
    assert.equal((await call(path)).status, 404);
  assert.equal((await call("/remote/session")).status, 401);
});

test("one-time codes, strict origins, CSRF, RPC allowlist and logout", async (t) => {
  const { host, call } = await setup(t);
  const invite = host.issue();
  for (const extra of [
    { host: "example.org" },
    { origin: "null" },
    { origin: null },
    { origin: host.status().origin + ".evil" },
    { "sec-fetch-site": "cross-site" },
  ])
    assert.equal((await call("/remote/pair", invite, extra)).status, 403);
  assert.equal((await call("/remote/pair", invite, { "content-type": "text/plain" })).status, 415);
  assert.equal((await call("/remote/pair", "{")).status, 400);
  assert.equal((await call("/remote/pair", "a".repeat(140_000))).status, 413);
  const { code, data, auth } = await pair(host, call);
  assert.equal((await call("/remote/pair", { code })).status, 401);
  assert.deepEqual((await call("/remote/session", undefined, { cookie: auth.cookie })).data, data);
  assert.equal((await call("/rpc", { method: "overview" })).status, 401);
  assert.equal((await call("/rpc", { method: "overview" }, { cookie: auth.cookie })).status, 403);
  assert.equal((await call("/remote/logout", {}, { cookie: auth.cookie })).status, 403);
  for (const method of ["phone.issue", "file.read", "workflow.delete", "toString"])
    assert.equal((await call("/rpc", { method }, auth)).status, 403);
  for (const method of [
    "overview",
    "session.get",
    "session.create",
    "session.command",
    "workflow.get",
    "workflow.create",
    "workflow.command",
  ]) {
    const input = { method, body: { value: 1 } };
    assert.deepEqual((await call("/rpc", input, auth)).data, input);
  }
  const logout = await call("/remote/logout", {}, auth);
  assert.match(logout.headers["set-cookie"][0], /Max-Age=0/);
  assert.equal((await call("/remote/session", undefined, auth)).status, 401);
});

test("pairing attempts, expiration, revocation, restart and sanitized errors", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { host, call } = await setup(t, {
    dispatch: async (method) => {
      if (method === "session.command") throw Object.assign(new Error("请刷新会话。"), { status: 409 });
      throw new Error("private details");
    },
  });
  const invite = host.issue();
  for (let i = 0; i < 5; i++) assert.equal((await call("/remote/pair", { code: "x" })).status, 401);
  assert.equal((await call("/remote/pair", invite)).status, 429);
  const expired = host.issue();
  now = Date.parse(expired.expires_at);
  assert.equal((await call("/remote/pair", expired)).status, 401);
  const a = await pair(host, call);
  const conflict = await call("/rpc", { method: "session.command" }, a.auth);
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.data, { message: "请刷新会话。" });
  const error = await call("/rpc", { method: "overview" }, a.auth);
  assert.equal(error.status, 500);
  assert.deepEqual(Object.keys(error.data), ["message"]);
  assert.doesNotMatch(error.data.message, /private details/);
  host.revoke(a.data.device.id);
  assert.equal((await call("/remote/session", undefined, a.auth)).status, 401);
  const b = await pair(host, call);
  now += 12 * 3_600_000;
  assert.equal((await call("/remote/session", undefined, b.auth)).status, 401);
  const c = await pair(host, call);
  const pending = host.issue();
  await host.stop();
  const next = client((await host.start("")).origin);
  assert.equal((await next("/remote/session", undefined, c.auth)).status, 401);
  assert.equal((await next("/remote/pair", pending)).status, 401);
});

test("revoking a device during a command suppresses the pending response", async (t) => {
  const { host, call } = await setup(t, {
    dispatch: async () => {
      host.revoke(host.status().devices[0].id);
      return { private: true };
    },
  });
  const { auth } = await pair(host, call);
  const result = await call("/rpc", { method: "overview" }, auth);
  assert.equal(result.status, 401);
  assert.deepEqual(Object.keys(result.data), ["message"]);
});

test("only an explicit HTTPS origin with preserved Host can serve the proxy", async (t) => {
  const { host: local } = await setup(t);
  const port = Number(new URL(local.status().origin).port);
  await local.stop();
  const host = new PhoneHost({ port, assets: ".", dispatch: async () => null });
  t.after(() => host.stop());
  for (const invalid of [
    "http://example.org",
    "https://example.org/path",
    "https://user@example.org",
    "https://example.org?q=1",
  ])
    await assert.rejects(host.start(invalid));
  const { origin } = await host.start("https://phone.example.org:8443/");
  const call = client(origin, port);
  assert.equal(
    (await call("/", undefined, { host: "127.0.0.1:" + port, "x-forwarded-host": new URL(origin).host }))
      .status,
    403
  );
  assert.equal((await call("/remote/pair", host.issue(), { origin: "https://phone.example.org" })).status, 403);
  const { cookie } = await pair(host, call);
  assert.match(cookie, /^__Host-.*; Secure$/);
});
