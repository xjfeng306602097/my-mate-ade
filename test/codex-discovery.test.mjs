import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { findCommand, isDesktopCodex } from "../dist/agents/discovery.js";

const pkg = "OpenAI.Codex_26.1231.5089.0_x64__2p2nqsd0c76g0";
test("only a desktop package under the Windows application root gets priority", () => {
  const root = "C:\\Program Files";
  const file = win32.join(root, "WindowsApps", pkg, "app", "resources", "codex.exe");
  assert.ok(isDesktopCodex(file, root));
  assert.ok(isDesktopCodex(file.replace("x64", "arm64").toLowerCase(), root));
  for (const other of [
    file.replace("2p2nqsd0c76g0", "otherpublisher"),
    file.replace("OpenAI.Codex", "OpenAI.CodexPrimaryRuntime"),
    file.replace("codex.exe", "codex.cmd"),
    file.replace(root, "C:\\Users\\demo"),
    file.replace("app\\resources", "another\\bin"),
    win32.join(root, "codex.exe"),
  ])
    assert.equal(isDesktopCodex(other, root), false);
});

test(
  "Windows resolution prefers desktop over npm, honors a user override, then recovers if desktop is removed",
  { skip: process.platform !== "win32" || !["x64", "arm64"].includes(process.arch) },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "mate-codex-discovery-"));
    t.after(() => rmSync(root, { force: true, recursive: true }));
    const set = (key, value) => {
      const old = process.env[key];
      t.after(() => {
        if (old === undefined) delete process.env[key];
        else process.env[key] = old;
      });
      process.env[key] = value;
    };
    const write = (dir) => {
      mkdirSync(dir, { recursive: true });
      const path = join(dir, "codex.exe");
      writeFileSync(path, "fixture");
      return realpathSync(path);
    };
    const store = join(root, "WindowsApps", pkg, "app", "resources");
    const npm = join(root, "npm");
    const triplet = (process.arch === "x64" ? "x86_64" : "aarch64") + "-pc-windows-msvc";
    const npmCLI = write(
      join(npm, "node_modules", "@openai", "codex-win32-" + process.arch, "vendor", triplet, "bin")
    );
    const desktop = write(store);
    const custom = write(join(root, "manual"));
    set("ProgramW6432", root);
    set("MY_MATE_CODEX_BIN", "");
    set("CODEX_APP_RUNTIME_CLI_PATH", desktop);
    assert.equal(findCommand("codex", [npm, store]).file, desktop);
    assert.equal(findCommand("codex", [npm]).file, npmCLI);
    assert.equal(findCommand("codex").file, desktop);
    process.env.MY_MATE_CODEX_BIN = custom;
    assert.equal(findCommand("codex", []).file, custom);
    assert.equal(findCommand("codex").file, custom);
    process.env.MY_MATE_CODEX_BIN = join(root, "missing.exe");
    rmSync(desktop);
    assert.equal(findCommand("codex", [npm, store]).file, npmCLI);
  }
);
