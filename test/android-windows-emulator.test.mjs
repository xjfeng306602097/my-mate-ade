import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDevice, launchPlan, removeDevice, shutdownConsole } from "../android/test/windows-emulator.mjs";

function fixture(t) {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "ade emulator test ")));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const folder = mkdtempSync(join(parent, "ade-avd-"));
  return { parent, folder };
}

test("WHPX uses an explicit, private RAM file even when the Android image enforces 2 GiB", t => {
  const { folder } = fixture(t);
  const plan = launchPlan(folder, "sdk", 5586, 15069);
  const args = plan.emulatorArgs;
  assert.deepEqual(args.slice(args.indexOf("-qemu")), ["-qemu", "-mem-path", join(folder, "ram.bin"), "-mem-file-shared"]);
  assert.equal(args[args.indexOf("-memory") + 1], "2048");
  assert.equal(args[args.indexOf("-accel") + 1], "on");
  assert.equal(args[args.indexOf("-gpu") + 1], "host");
  assert.match(args[args.indexOf("-feature") + 1], /-QuickbootFileBacked/);
  assert(args.includes("-no-snapshot") && args.includes("-no-window") && !args.includes("-wipe-data"));
  assert.match(plan.config, /system-images\/android-35\/google_apis\/x86_64/);
});

test("the Android test launcher cannot select an inherited AVD, ADB socket or phone", t => {
  const { folder } = fixture(t);
  const env = Object.freeze({ ANDROID_SERIAL: "phone", ANDROID_AVD_HOME: "personal",
    ADB_VENDOR_KEYS: "private", Adb_Server_Socket: "tcp:localhost:5037", ANDROID_ADB_SERVER_PORT: "5037",
    HOME: "personal", USERPROFILE: "personal", TEMP: "personal", Path: "sdk-tools" });
  const { childEnv, serverArgs, deviceArgs, name } = launchPlan(folder, "sdk", 5586, 15069, env);
  assert.equal(childEnv.ANDROID_AVD_HOME, join(folder, "avd"));
  assert.equal(childEnv.ANDROID_ADB_SERVER_PORT, "15069");
  assert.equal(childEnv.Path, env.Path);
  for (const value of ["phone", "personal", "private", "tcp:localhost:5037", "5037"])
    assert(!Object.values(childEnv).includes(value));
  assert.deepEqual(serverArgs.slice(0, 2), ["-L", "tcp:15069"]);
  assert(!serverArgs.includes("-a"));
  assert.equal(serverArgs[serverArgs.indexOf("--one-device") + 1], name);
  assert.equal(childEnv.ADB_MDNS_AUTO_CONNECT, "0");
  assert.equal(childEnv.ADB_LOCAL_TRANSPORT_MAX_PORT, "5553");
  assert.equal(childEnv.ANDROID_USER_HOME, join(folder, ".android"));
  assert.equal(childEnv.ANDROID_EMULATOR_HOME, childEnv.ANDROID_USER_HOME);
  assert.deepEqual(deviceArgs, ["-H", "127.0.0.1", "-P", "15069", "-s", "emulator-5586"]);
});

test("refuses to truncate an existing memory file or clean up an unrelated directory", t => {
  const { folder, parent } = fixture(t);
  const plan = launchPlan(folder, "sdk", 5586, 15069);
  writeFileSync(plan.ram, "unrelated");
  assert.throws(() => createDevice(plan), { code: "EEXIST" });
  assert.equal(readFileSync(plan.ram, "utf8"), "unrelated");
  assert.throws(() => removeDevice(folder, folder), /Unexpected temporary/);
  const sibling = mkdtempSync(join(parent, "family-"));
  assert.throws(() => removeDevice(parent, sibling), /Unexpected temporary/);
  removeDevice(parent, folder);
  assert(!existsSync(folder));
  assert(existsSync(sibling));
});

test("help and invalid arguments never reach SDK startup or create a device", t => {
  const { folder } = fixture(t);
  const file = fileURLToPath(new URL("../android/test/windows-emulator.mjs", import.meta.url));
  const cli = args => spawnSync(process.execPath, [file, ...args], {
    env: { ...process.env, ANDROID_HOME: folder, TEMP: folder, TMP: folder, TMPDIR: folder },
    windowsHide: true, encoding: "utf8", timeout: 5000,
  });
  const help = cli(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--smoke/);
  const bad = cli(["--smoke", "-avd", "personal"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Unexpected option/);
  assert.deepEqual(readdirSync(folder), []);
});

test("emulator shutdown handles Windows console line endings and checks the entire AVD name", async () => {
  const name = "ade_test_abc123";
  const valid = [name, name + "\nOK", name + "\r\nOK\r\n", name + "\r\r\nOK\r\r\n"];
  const invalid = ["personal", name + "-extra\nOK", "KO: " + name, "other\n" + name, name + "\nother\nOK", ""];
  for (const reply of [...valid, ...invalid]) {
    const calls = [];
    const result = await shutdownConsole(async (...args) => {
      calls.push(args);
      return reply;
    }, name);
    const expected = valid.includes(reply);
    assert.equal(result, expected ? "requested" : "name-mismatch");
    assert.deepEqual(calls, [["emu", "avd", "name"], ...(expected ? [["emu", "kill"]] : [])]);
  }
});
