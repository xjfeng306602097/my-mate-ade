import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launch, windowsJobSource } from "../dist/agents/process.js";
import { environment } from "../dist/agents/discovery.js";
import { sameLauncher } from "../scripts/build-windows-job.mjs";

const windows = { skip: process.platform !== "win32" };

test("Windows rebuild and packaging retain the tested job only for identical compiler output", windows, t => {
  const repo = mkdtempSync(join(tmpdir(), "ade-job-build-"));
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 4 }));
  const stage = join(repo, "stage");
  const script = join(repo, "scripts", "build-windows-job.mjs");
  mkdirSync(join(repo, "scripts"));
  copyFileSync(new URL("../scripts/build-windows-job.mjs", import.meta.url), script);
  writeFileSync(join(repo, "package.json"), '{"type":"module"}');
  const build = (app, source = windowsJobSource) => {
    const dir = join(app, "dist", "agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "process.js"), "export const windowsJobSource=" + JSON.stringify(source));
    execFileSync(process.execPath, [script, app], { cwd: repo, windowsHide: true, timeout: 120_000 });
    return readFileSync(join(dir, "ade-job.exe"));
  };
  const original = build(repo);
  assert.deepEqual(build(repo), original);
  assert.deepEqual(build(stage), original);
  const changed = build(stage, windowsJobSource.replace("SetInformationJobObject ", "SetInformationJobObject!"));
  assert.equal(changed.length, original.length);
  assert.equal(sameLauncher(original, changed), false);
  assert.deepEqual(build(stage), original);
  assert.equal(sameLauncher(original.subarray(1), original), false);
  assert.equal(sameLauncher(original, Buffer.alloc(original.length)), false);
});

test("Windows launcher reports missing programs and preserves the child's exit status", windows, async () => {
  assert.ok(existsSync(new URL("../dist/agents/ade-job.exe", import.meta.url)));
  for (const [file, args, expected] of [
    [join(import.meta.dirname, "missing-ade-cli.exe"), [], "ENOENT"],
    [process.execPath, ["-e", "process.exit(23)"], null],
  ]) {
    const cmd = { file, args };
    const cli = launch(cmd, import.meta.dirname, environment("codex", cmd), AbortSignal.timeout(10_000));
    try {
      assert.equal(await cli.startupFailure(), expected);
      if (!expected) assert.equal(await cli.closed, 23);
    } finally {
      await cli.dispose();
    }
  }
});

test("Windows launcher passes literal arguments and cancels the entire process tree", windows, async () => {
  const stub = `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], {
      stdio: "ignore", windowsHide: true
    });
    console.log(JSON.stringify({ pid: process.pid, descendant: child.pid, args: process.argv.slice(1),
      file: process.env.ADE_EXECUTABLE, raw: process.env.ADE_ARGUMENTS }));
  `;
  const args = ["", 'a "quoted" argument', "space with trailing slash\\", "中文 & | %TEMP%"];
  const cmd = { file: process.execPath, args: ["-e", stub, ...args] };
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
  const cli = launch(cmd, import.meta.dirname, environment("codex", cmd), signal, true);
  try {
    const { value } = await cli.output.next();
    const { pid, descendant } = value;
    assert.deepEqual(value, { pid, descendant, args });
    const running = id => {
      try { return process.kill(id, 0); }
      catch (error) { if (error.code === "ESRCH") return false; throw error; }
    };
    assert.ok(running(pid) && running(descendant));
    controller.abort();
    await cli.closed;
    for (let i = 0; i < 80 && (running(pid) || running(descendant)); i++) await delay(25);
    assert.ok(!running(pid) && !running(descendant));
  } finally {
    await cli.dispose();
  }
});
