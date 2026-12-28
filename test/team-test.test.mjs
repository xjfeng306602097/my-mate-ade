import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { hasTeamTest, runTeamTest } from "../dist/dag/team-test.js";

function project(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ade team & 测试 ")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const manifest = (scripts) => writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", scripts }));
  const run = (source, signal = new AbortController().signal) => {
    manifest({ test: "node check.cjs", pretest: "exit 4", posttest: "exit 5" });
    writeFileSync(join(root, "check.cjs"), source);
    return runTeamTest(root, signal);
  };
  return { root, manifest, run };
}

test("only a runnable local scripts.test qualifies, with no parent directory fallback", async (t) => {
  const { root, manifest } = project(t);
  assert.equal(hasTeamTest(root), false);
  writeFileSync(join(root, "package.json"), "{");
  assert.equal(hasTeamTest(root), false);
  for (const script of [undefined, 17, "", "   ", "true", "echo tests skipped", "exit 0"]) {
    manifest({ test: script });
    assert.equal(hasTeamTest(root), false);
  }
  manifest({ test: "node check.cjs" });
  assert.equal(hasTeamTest(root), true);
  mkdirSync(join(root, "child"));
  const result = await runTeamTest(join(root, "child"), new AbortController().signal);
  assert.equal(result.passed, false);
  assert.match(result.output, /未运行/);
});

test("npm runs just test once, in the selected project without inherited credentials or app settings", async (t) => {
  const { root, run } = project(t);
  const keys = ["OPENAI_API_KEY", "MY_MATE_JOB_REQUEST", "NODE_OPTIONS", "NPM_TOKEN", "GITHUB_TOKEN", "HTTPS_PROXY"];
  for (const key of keys) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = "must-not-be-inherited";
  }
  const result = await run(`
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    assert.equal(process.env.CI, "true");
    assert.equal(process.env.npm_lifecycle_event, "test");
    assert.ok(!process.stdin.isTTY);
    assert.deepEqual(process.argv.slice(2), []);
    for (const key of ${JSON.stringify(keys)}) assert.equal(process.env[key], undefined, key);
    fs.writeFileSync("ran", process.env.HOME, {flag:"wx"});
    console.log("fixture passed");
    console.log("# tests 1");
    console.log("# pass 1");
    console.log("# skipped 0");
  `);
  assert.equal(result.passed, true, result.output);
  assert.match(result.output, /fixture passed/);
  const home = readFileSync(join(root, "ran"), "utf8");
  assert.ok(home && !existsSync(home));
});

test("test reports keep useful line numbers without project, temporary home or file URL prefixes",async t=>{
  const {root,run}=project(t);
  const result=await run(`
    const url=require("node:url").pathToFileURL(__filename).href;
    console.log(__filename+":34",url+":35",JSON.stringify(__filename),process.env.HOME);
    console.error("failure in "+process.cwd()+"/src/my-test.js:36");
    process.exitCode=1;
  `);
  assert.equal(result.passed,false);
  assert.ok(!result.output.includes(root));
  assert.doesNotMatch(result.output,/ade team|ade%20team|file:\/\/|ade-team-test-/i);
  assert.match(result.output,/check\.cjs:34/);
  assert.match(result.output,/check\.cjs:35/);
  assert.match(result.output,/src\/my-test\.js:36/);
});

test("an exit code of zero does not promote empty suites or explicit skips to passes", async (t) => {
  const { run } = project(t);
  for (const message of ["", "# tests 0", "No tests found, exiting with code 0", "Tests skipped", "1..0 # SKIP"]) {
    const result = await run(`console.log(${JSON.stringify(message)})`);
    assert.equal(result.passed, false);
    assert.match(result.output, /未执行有效测试/);
  }
});

test("the fixed deadline terminates npm and reports a failure", async (t) => {
  const { run } = project(t);
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) =>
    timer(fn, ms === 120_000 ? 100 : ms, ...args));
  const result = await run("setTimeout(() => console.log('late'), 5000)");
  assert.equal(result.passed, false);
  assert.match(result.output, /超过 120 秒/);
});

test("failure keeps bounded stdout and stderr with common credentials removed", async (t) => {
  const { run } = project(t);
  const result = await run(`
    console.log("x".repeat(70000));
    console.log("Bearer not-for-display");
    console.log("https://user:pass@example.com");
    console.error("SECRET='fake value'");
    console.error("fixture failed sk-testcredential123456");
    process.exitCode = 9;
  `);
  assert.equal(result.passed, false);
  assert.ok(result.output.length <= 8000);
  assert.match(result.output, /退出码 9/);
  assert.match(result.output, /fixture failed/);
  assert.match(result.output, /已隐藏/);
  assert.doesNotMatch(result.output, /not-for-display|user:pass|fake value|testcredential/);
});

test("cancellation before spawn and during a running script terminates its descendants", async (t) => {
  const { root, run } = project(t);
  const marker = join(root, "pid");
  const cancelled = await run('require("node:fs").writeFileSync("pid", "bad")', AbortSignal.abort());
  assert.equal(cancelled.passed, false);
  assert.equal(existsSync(marker), false);
  const controller = new AbortController();
  const pending = run(`
    const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
    require("node:fs").writeFileSync("pid", String(child.pid));
  `, controller.signal);
  for (let n = 0; n < 300 && !existsSync(marker); n++) await delay(50);
  controller.abort();
  const result = await pending;
  assert.equal(result.passed, false, result.output);
  assert.match(result.output, /取消/);
  const pid = Number(readFileSync(marker, "utf8"));
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let n = 0; n < 40 && alive(); n++) await delay(50);
  assert.equal(alive(), false, "descendant still running");
});
