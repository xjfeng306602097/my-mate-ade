import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("test fixtures and subprocesses use the physical temp directory even through a parent alias", t => {
  const dir = mkdtempSync(join(tmpdir(), "ade-temp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const physical = join(dir, "physical");
  const alias = join(dir, "alias");
  mkdirSync(join(physical, "temp"), { recursive: true });
  symlinkSync(physical, alias, process.platform === "win32" ? "junction" : "dir");
  const input = join(alias, "temp");
  const expected = realpathSync.native(input);
  assert.notEqual(input, expected);

  const result = execFileSync(process.execPath, [
    "--import", new URL("./canonical-temp.mjs", import.meta.url).href,
    "-e", `console.log(JSON.stringify([require("node:os").tmpdir(), process.env.TMPDIR, process.env.TMP, process.env.TEMP]))`,
  ], { encoding: "utf8", windowsHide: true, env: { ...process.env, TMPDIR: input, TMP: input, TEMP: input } });
  assert.deepEqual(JSON.parse(result), [expected, expected, expected, expected]);
});
