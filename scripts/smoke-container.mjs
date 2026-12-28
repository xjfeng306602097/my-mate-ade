// Pipe to "docker exec -i <id> node --input-type=module" in the running headless
// container. No host port, external connection, pairing or user data is needed.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

const require = createRequire(process.cwd() + "/package.json");
const { runtimeDigest } = require("./dist/build-files.cjs");
const build = JSON.parse(readFileSync("dist/build-info.json", "utf8"));
assert.notEqual(process.getuid(), 0, "container must be unprivileged");
assert.equal(build.version, require("./package.json").version);
assert.equal(runtimeDigest(process.cwd()).sha256, build.runtime_fingerprint);
if (process.env.EXPECTED_SOURCE) assert.equal(build.source_fingerprint, process.env.EXPECTED_SOURCE);
for (const path of ["node_modules/electron", "node_modules/esbuild", "hosted-relay.local.json", ".git", "src", "internal", "tmp", "userData"]) {
  assert.ok(!existsSync(path), "unexpected image content: " + path);
}
assert.equal(typeof require("node-pty").spawn, "function");
const origin = "http://127.0.0.1:6385";
let status;
for (let retry=0; retry<60; retry++) {
  const response = await fetch(origin + "/healthz", {signal:AbortSignal.timeout(2000)}).catch(() => null);
  if (response?.ok) { status = await response.json(); break; }
  await delay(250);
}
assert.ok(status?.ok, "server unavailable");
assert.equal(status.version, build.version);
assert.equal(status.mode, "headless");
assert.equal(status.workspaces, 1);
assert.equal(status.access, "read");
assert.ok(status.capabilities.files_read);
for (const key of ["terminal","git","files_write","live_preview","e2ee_mobile"]) assert.equal(status.capabilities[key],false,key);
let assets = 0;
for (const path of readdirSync("web", {recursive:true})) {
  if (!/\.(?:css|js|png|svg|webmanifest)$/.test(path)) continue;
  const response = await fetch(origin+"/"+path);
  assert.equal(response.status, 200, path);
  assert.ok(readFileSync("web/"+path).equals(Buffer.from(await response.arrayBuffer())),path);
  assets++;
}
assert.ok(assets>50);
assert.equal((await fetch(origin+"/remote/session")).status,401);
assert.equal((await fetch(origin+"/hosted-relay.local.json")).status,404);
console.log(JSON.stringify({version:status.version, source:build.source_fingerprint, runtime:build.runtime_fingerprint,
  uid:process.getuid(), access:status.access, workspaces:status.workspaces, assets, unauthenticated:401}));
