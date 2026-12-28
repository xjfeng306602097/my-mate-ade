import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { findTunnel, runTunnel } from "../dist/phone/tunnel.js";

// Node is the entire fake connector. It never opens a socket.
const fake = (script) => ({ file: process.execPath, args: ["-e", script, "--"] });
const fixture = "https://orange-moon-32.trycloudflare.com";
const registration = "2026-12-12T00:00:00Z INF Registered tunnel connection connIndex=0 protocol=quic";
const check = `
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const args=process.argv.slice(1);
  const config=args[2];
  assert.deepEqual(args, ["tunnel","--config",config,"--no-autoupdate","--metrics","127.0.0.1:0","--url","http://127.0.0.1:6386"]);
  assert.equal(fs.readFileSync(config,"utf8").trim(),"{}");
  assert.equal(process.env.HOME,process.env.USERPROFILE);
  assert.equal(process.env.TUNNEL_TOKEN,undefined);
  assert.equal(process.env.NODE_OPTIONS,undefined);
`;

test("only an absolute installed override is used and discovery never executes it", () => {
  assert.equal(
    findTunnel({ MY_MATE_CLOUDFLARED_BIN: process.execPath }),
    realpathSync.native(process.execPath)
  );
  assert.equal(findTunnel({ MY_MATE_CLOUDFLARED_BIN: "cloudflared --bad" }), undefined);
  assert.equal(
    findTunnel({ MY_MATE_CLOUDFLARED_BIN: join(tmpdir(), "missing", "cloudflared.exe") }),
    undefined
  );
});

test("quick tunnel forwards only the isolated listener, drains logs and stops on abort", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-test-tunnel-"));
  const path = join(dir, "worker");
  const controller = new AbortController();
  const before = process.listenerCount("exit");
  t.after(() => {
    controller.abort();
    rmSync(dir, { recursive: true, force: true });
  });
  let exits = 0;
  const output = await runTunnel(
    fake(
      check +
        `
    fs.writeFileSync(${JSON.stringify(path)}, process.cwd());
    console.error("PRIVATE");
    process.stderr.write("2026-12-12T00:00:00Z INF |  https://oran");
    setTimeout(()=>process.stderr.write("ge-moon-32.trycloudflare.com   |\\r\\n"),20);
    setTimeout(()=>console.log(${JSON.stringify(registration)}),50);
    setInterval(()=>console.log("PRIVATE".repeat(500)),20);
  `
    ),
    6386,
    controller.signal,
    () => exits++,
    5000
  );
  assert.equal(output, fixture);
  const childDir = readFileSync(path, "utf8");
  assert.ok(existsSync(childDir));
  controller.abort();
  for (let i = 0; i < 120 && existsSync(childDir); i++) await wait(20);
  assert.equal(existsSync(childDir), false);
  assert.equal(process.listenerCount("exit"), before);
  assert.equal(exits, 0);
});

test("unrelated logs, foreign URLs and malformed tunnel names cannot provide a route", async () => {
  const bad = [
    "https://api.trycloudflare.com",
    "https://.trycloudflare.com",
    "https://-fake.trycloudflare.com",
    "https://a.b.trycloudflare.com",
    "http://insecure.trycloudflare.com",
    fixture + ".invalid",
    fixture + ":443",
    fixture + "@example.org",
    fixture + "/more",
    fixture + "?token=PRIVATE",
    fixture + "#fragment",
    "PRIVATE error details " + fixture,
  ];
  const child = fake(
    "console.error(" + JSON.stringify([registration, ...bad].join("\n")) + ");process.exitCode=1"
  );
  await assert.rejects(runTunnel(child, 6386, AbortSignal.timeout(5000), assert.fail), {
    message: "临时隧道连接失败，请检查网络或改用局域网。",
    status: 409,
  });
});

test("an address or registration alone cannot make a terminating tunnel ready", async () => {
  for (const lines of [
    [fixture],
    [registration],
    [fixture, 'ERR retrying after "Registered tunnel connection" failed', "PRIVATE status 429"],
  ]) {
    const child = fake("console.error(" + JSON.stringify(lines.join("\n")) + ");process.exitCode=1");
    await assert.rejects(runTunnel(child, 6386, AbortSignal.timeout(5000), assert.fail), {
      status: 409,
      message: "临时隧道连接失败，请检查网络或改用局域网。",
    });
  }
});

test("quick tunnel 429 is recognized across chunks and on exit without exposing logs", async () => {
  for (const ending of ["", "\r\n"]) {
    const child = fake(`
      process.stderr.write('PRIVATE quick tunnel provisioning fai');
      setTimeout(() => {
        process.stderr.write('led with status 429: PRIVATE response' + ${JSON.stringify(ending)});
        process.exitCode = 1;
      }, 20);
    `);
    await assert.rejects(runTunnel(child, 6386, AbortSignal.timeout(5000), assert.fail), {
      status: 429,
      message: "Cloudflare 临时隧道请求过于频繁（HTTP 429）。请稍后重试，或使用已配置的固定域名。",
    });
  }
});

test("unexpected exit after connection is reported exactly once", async (t) => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  let exits = 0;
  const child = fake(`
    process.stdout.write('Registered tunnel con');
    setTimeout(() => console.log('nection'), 20);
    setTimeout(() => console.error(${JSON.stringify(fixture)}), 50);
    setTimeout(() => process.exit(7), 150);
  `);
  assert.equal(await runTunnel(child, 6386, controller.signal, () => exits++, 5000), fixture);
  for (let i = 0; i < 120 && !exits; i++) await wait(20);
  controller.abort();
  assert.equal(exits, 1);
});

test("invalid ports, abort, timeout and process failures never leave the startup pending", async () => {
  const idle = fake("setInterval(()=>{},1000)");
  const pending = fake("console.log(" + JSON.stringify(fixture) + ");setInterval(()=>{},1000)");
  for (const port of [-1, 0, 1.5, 6385, 65536, "1234"]) {
    await assert.rejects(runTunnel(idle, port, AbortSignal.timeout(500), assert.fail), /端口无效/);
  }
  await assert.rejects(runTunnel(idle, 6386, AbortSignal.abort(), assert.fail), /取消/);
  await assert.rejects(runTunnel(idle, 6386, AbortSignal.timeout(80), assert.fail), /取消/);
  await assert.rejects(runTunnel(idle, 6386, new AbortController().signal, assert.fail, 75), /超时/);
  await assert.rejects(runTunnel(pending, 6386, AbortSignal.timeout(500), assert.fail), /取消/);
  await assert.rejects(runTunnel(pending, 6386, new AbortController().signal, assert.fail, 500), /超时/);
  const missing = { file: join(tmpdir(), "unavailable-PRIVATE", "no-such-file.exe"), args: [] };
  await assert.rejects(runTunnel(missing, 6386, AbortSignal.timeout(5000), assert.fail), /临时隧道连接失败/);
});
