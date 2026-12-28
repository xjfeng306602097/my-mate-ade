import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildServiceTemplate,
  DEFAULT_ACCESS_LEVEL,
  parseAccessLevel,
  parseArgs,
  VALID_ACCESS_LEVELS,
} from "../scripts/ade-cli.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const cliPath = join(root, "scripts", "ade-cli.mjs");

test("OPT-01: parseAccessLevel and parseArgs validate explicit values and preserve edit default", () => {
  assert.equal(DEFAULT_ACCESS_LEVEL, "edit");
  assert.deepEqual([...VALID_ACCESS_LEVELS].sort(), ["edit", "none", "read", "shell"]);
  assert.equal(parseAccessLevel(undefined), "edit");
  for (const level of ["none", "read", "edit", "shell"]) {
    assert.equal(parseAccessLevel(level), level);
  }
  for (const bad of ["", "   ", "readonly", "read-only", "write", "admin", "full", "READ", "--port"]) {
    assert.throws(() => parseAccessLevel(bad), /--access/);
  }

  assert.equal(parseArgs(["serve"]).flags.access, "edit");
  assert.equal(parseArgs(["serve", "--access", "read"]).flags.access, "read");
  assert.equal(parseArgs(["serve", "--access=shell"]).flags.access, "shell");
  assert.equal(parseArgs(["serve", "--port=7000", "--vault-passphrase=-secret-123", "--access=read"]).flags.vaultPassphrase, "-secret-123");
  assert.equal(parseArgs(["serve", "--workspace", "a", "-w", "b", "--access", "read"]).flags.workspaces.length, 2);

  for (const badArgs of [
    ["serve", "--access"],
    ["serve", "--access="],
    ["serve", "--access", ""],
    ["serve", "--access", "readonly"],
    ["serve", "--access", "--port", "7000"],
    ["serve", "--access", "read", "--access", "shell"],
    ["serve", "--access=read", "--access=read"],
  ]) {
    assert.throws(() => parseArgs(badArgs), /--access/, `expected failure for ${JSON.stringify(badArgs)}`);
  }

  // Every other value-taking option missing its value must fail instead of swallowing `--access read`
  const otherValueFlags = [
    "--store", "--host", "--port", "--origin",
    "--mobile-port", "--mobile-mode", "--mobile-origin",
    "--relay-origin", "--relay-token", "--vault-passphrase",
    "--webhook-secret", "--wecom-aes-key", "--wecom-corp-id",
    "--workspace", "-w",
  ];
  for (const flag of otherValueFlags) {
    assert.throws(() => parseArgs(["serve", flag, "--access", "read"]), new RegExp(flag), `missing ${flag} before --access read`);
    assert.throws(() => parseArgs(["serve", flag, "--access=none"]), new RegExp(flag), `missing ${flag} before --access=none`);
    assert.throws(() => parseArgs(["serve", "--access", "read", flag]), new RegExp(flag), `trailing ${flag}`);
    assert.throws(() => parseArgs(["serve", flag, "", "--access", "read"]), new RegExp(flag), `empty ${flag}`);
    if (flag.startsWith("--")) {
      assert.throws(() => parseArgs(["serve", `${flag}=`, "--access", "read"]), new RegExp(flag), `empty inline ${flag}=`);
    }
  }
  assert.throws(() => parseArgs(["serve", "--store", "a", "--store", "b"]), /--store/);
  assert.throws(() => parseArgs(["serve", "--json=false"]), /--json/);
});

test("OPT-01: ade service templates reject invalid --access and preserve valid/default values", () => {
  const defaultSystemd = JSON.parse(
    execFileSync(process.execPath, [cliPath, "service", "systemd", "--json"], { cwd: root, encoding: "utf8" })
  );
  assert.match(defaultSystemd.content, /--access edit\b/);

  const readLaunchd = JSON.parse(
    execFileSync(process.execPath, [cliPath, "service", "launchd", "--access=none", "--json"], { cwd: root, encoding: "utf8" })
  );
  assert.match(readLaunchd.content, /<string>--access<\/string>\s*<string>none<\/string>/);

  for (const args of [
    ["service", "systemd", "--access", "readonly"],
    ["service", "launchd", "--access=admin"],
    ["service", "systemd", "--access"],
    ["service", "systemd", "--access", "--port", "7001"],
  ]) {
    const res = spawnSync(process.execPath, [cliPath, ...args], { cwd: root, encoding: "utf8" });
    assert.notEqual(res.status, 0, `expected failure for: ade ${args.join(" ")}`);
    assert.match(res.stderr, /--access/);
  }

  for (const args of [
    ["service", "systemd", "--workspace", "--access", "read"],
    ["service", "launchd", "-w", "--access=none"],
    ["service", "systemd", "--store", "--access", "read", "--json"],
    ["service", "systemd", "--access", "read", "--access", "shell"],
  ]) {
    const res = spawnSync(process.execPath, [cliPath, ...args], { cwd: root, encoding: "utf8" });
    assert.notEqual(res.status, 0, `expected failure for: ade ${args.join(" ")}`);
    assert.doesNotMatch(res.stdout, /--access edit\b/, `must never emit default edit for: ade ${args.join(" ")}`);
  }

  const tpl = buildServiceTemplate("systemd", parseArgs(["service", "systemd", "--access", "read"]).flags);
  assert.match(tpl.content, /--access read\b/);
  assert.throws(() => buildServiceTemplate("launchd", { ...parseArgs(["service"]).flags, access: "invalid" }), /--access/);
});

test("OPT-01: ade serve fails closed on invalid/missing --access without creating store, and accepts default/none", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "ade-opt01-serve-"));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  for (const [idx, [extra, errPattern]] of [
    [["--access", "invalid"], /--access/],
    [["--access=readonly"], /--access/],
    [["--access"], /--access/],
    [["--access", "--host", "127.0.0.1"], /--access/],
    [["--access", ""], /--access/],
    [["--workspace", "--access", "read"], /--workspace/],
    [["-w", "--access=none"], /-w/],
    [["--origin", "--access", "read"], /--origin/],
    [["--access", "read", "--access", "edit"], /--access/],
  ].entries()) {
    const storeDir = join(base, `bad-store-${idx}`);
    const res = spawnSync(
      process.execPath,
      ["--experimental-sqlite", cliPath, "serve", "--port", "0", "--store", storeDir, ...extra],
      { cwd: root, encoding: "utf8", timeout: 10_000 }
    );
    assert.notEqual(res.status, 0, `expected ade serve failure for ${JSON.stringify(extra)}`);
    assert.match(res.stderr, errPattern);
    assert.equal(existsSync(storeDir), false, "invalid args must fail before creating store directory");
  }

  const startAndRead = (extraArgs, storeDir) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--experimental-sqlite", cliPath, "serve", "--port", "0", "--store", storeDir, "--json", ...extraArgs],
        { cwd: root, stdio: ["ignore", "pipe", "pipe"] }
      );
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        reject(new Error(`ade serve timeout: ${err}`));
      }, 12_000);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        out += chunk;
        const nl = out.indexOf("\n");
        if (nl >= 0) {
          clearTimeout(timer);
          resolve({ child, info: JSON.parse(out.slice(0, nl)) });
        }
      });
      child.stderr.on("data", (chunk) => { err += chunk; });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`ade serve exited early (${code}): ${err}`));
      });
    });

  const stopChild = async (child) => {
    const done = new Promise((r) => child.once("exit", r));
    try { child.kill(); } catch { /* ignore */ }
    await Promise.race([done, new Promise((r) => setTimeout(r, 3000))]);
  };

  const def = await startAndRead([], join(base, "default-store"));
  try {
    assert.equal(def.info.access, "edit");
    assert.equal(def.info.capabilities.files_write, true);
    assert.equal(def.info.capabilities.terminal, false);
  } finally {
    await stopChild(def.child);
  }

  const none = await startAndRead(["--access=none"], join(base, "none-store"));
  try {
    assert.equal(none.info.access, "none");
    assert.equal(none.info.capabilities.files_read, false);
    assert.equal(none.info.capabilities.files_write, false);
  } finally {
    await stopChild(none.child);
  }
});
