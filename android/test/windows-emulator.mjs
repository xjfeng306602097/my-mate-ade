// Dedicated Windows emulator for Android tests launched inside a memory-limited job.
// Nothing is installed on a phone. A normal exit discards this run's virtual device.
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, realpathSync,
  rmSync, statfsSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const loopback = "127.0.0.1";
const image = "system-images/android-35/google_apis/x86_64";
const memoryMiB = 2048;

export function launchPlan(folder, sdk, consolePort, adbPort, env = process.env) {
  const name = "ade_test_" + basename(folder).slice(-6).replace(/[^a-z0-9]/gi, "_");
  const avdHome = join(folder, "avd");
  const avd = join(avdHome, name + ".avd");
  const ram = join(folder, "ram.bin");
  const android = join(folder, ".android");
  // Windows environment names are case insensitive, including inherited ADB
  // sockets, serials and vendor key locations.
  const inherited = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(?:ADB_|ANDROID_|HOME$|TEMP$|TMP$|USERPROFILE$)/i.test(key)));
  const childEnv = { ...inherited, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk,
    ANDROID_USER_HOME: android, ANDROID_EMULATOR_HOME: android, ANDROID_AVD_HOME: avdHome,
    ANDROID_ADB_SERVER_PORT: String(adbPort), ANDROID_SDK_HOME: folder,
    TEMP: folder, TMP: folder, USERPROFILE: folder, HOME: folder,
    ADB_MDNS_AUTO_CONNECT: "0", ADB_LOCAL_TRANSPORT_MAX_PORT: "5553" };
  return {
    name, avd, ram, android, childEnv,
    definition: join(avdHome, name + ".ini"),
    config: [
      "avd.ini.encoding=UTF-8", "abi.type=x86_64", "target=android-35", "tag.id=google_apis",
      "image.sysdir.1=" + image + "/", "hw.cpu.arch=x86_64", "hw.cpu.ncore=2",
      "hw.ramSize=" + memoryMiB, "hw.lcd.width=320", "hw.lcd.height=640", "hw.lcd.density=160",
      "hw.mainKeys=no", "hw.keyboard=yes", "hw.sdCard=no", "disk.dataPartition.size=6G",
    ].join("\n") + "\n",
    // ADB 37 on Windows rejects a hostname in the listening socket. Without
    // -a, tcp:PORT listens on loopback. --one-device filters USB devices only.
    serverArgs: ["-L", "tcp:" + adbPort, "--one-device", name, "nodaemon", "server"],
    deviceArgs: ["-H", loopback, "-P", String(adbPort), "-s", "emulator-" + consolePort],
    // The Android front end clamps -memory to at least 2048 MiB on this image.
    // Use a fresh shared file mapping instead of charging all guest RAM to the
    // launcher's private commit. Disable automatic snapshot RAM separately.
    emulatorArgs: ["-avd", name, "-port", String(consolePort), "-no-window", "-no-audio",
      "-no-boot-anim", "-accel", "on", "-no-snapshot", "-feature", "-QuickbootFileBacked,-Vulkan",
      "-gpu", "host", "-memory", String(memoryMiB), "-cores", "2", "-camera-back", "none",
      "-camera-front", "none", "-qemu", "-mem-path", ram, "-mem-file-shared"],
  };
}

export function createDevice(plan) {
  mkdirSync(plan.android);
  mkdirSync(plan.avd, { recursive: true });
  writeFileSync(plan.definition, "avd.ini.encoding=UTF-8\npath=" + plan.avd + "\ntarget=android-35\n", { flag: "wx" });
  writeFileSync(join(plan.avd, "config.ini"), plan.config, { flag: "wx" });
  const fd = openSync(plan.ram, "wx", 0o600);
  try { ftruncateSync(fd, memoryMiB * 1024 * 1024); }
  finally { closeSync(fd); }
}

export function removeDevice(parent, folder) {
  if (dirname(folder) !== parent || realpathSync.native(folder) !== folder ||
      !/^ade-avd-[a-zA-Z0-9]{6}$/.test(basename(folder))) throw Error("Unexpected temporary device path.");
  rmSync(folder, { recursive: true, maxRetries: 8, retryDelay: 300 });
}

export async function shutdownConsole(device, expected) {
  // Console replies can have an extra CR on Windows. A prefix match or a
  // name buried in a diagnostic must never authorize stopping a device.
  const reply = await device("emu", "avd", "name");
  const lines = reply.split(/[\r\n]+/).map(s => s.trim()).filter(Boolean);
  if (lines[0] !== expected || lines.length > 2 || (lines.length === 2 && lines[1] !== "OK"))
    return "name-mismatch";
  await device("emu", "kill");
  return "requested";
}

async function freePort(port = 0) {
  const probe = createServer();
  probe.listen(port, loopback);
  await once(probe, "listening");
  const number = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return number;
}

async function consolePair() {
  for (let port = 5586; port <= 5682; port += 2) {
    try { await freePort(port); await freePort(port + 1); return port; }
    catch (error) { if (!["EADDRINUSE", "EACCES"].includes(error.code)) throw error; }
  }
  throw Error("No free emulator console and transport port pair.");
}

async function serverListening(port) {
  // Do not ask an ADB client to start its own daemon during the startup race.
  const socket = createConnection({ host: loopback, port });
  try { await once(socket, "connect"); return true; }
  catch { return false; }
  finally { socket.destroy(); }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log("node android/test/windows-emulator.mjs [--smoke]\n" +
      "Runs a disposable Windows API 35 AVD. --smoke stops after boot checks. Otherwise use Ctrl+C to stop.");
    return;
  }
  if (args.some(arg => arg !== "--smoke")) throw Error("Unexpected option. See --help.");
  if (process.platform !== "win32" || process.arch !== "x64") throw Error("Requires Windows x64 and WHPX.");
  const sdk = resolve(process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
    join(homedir(), "AppData/Local/Android/Sdk"));
  const adb = join(sdk, "platform-tools/adb.exe");
  const emulator = join(sdk, "emulator/emulator.exe");
  for (const file of [adb, emulator, join(sdk, image, "system.img")])
    if (!existsSync(file)) throw Error("Missing Android SDK file " + file);

  const parent = realpathSync.native(tmpdir());
  const { bavail, bsize } = statfsSync(parent);
  if (bavail * bsize < memoryMiB * 1024 * 1024 + 65536)
    throw Error("The temporary volume cannot hold the 2 GiB guest memory file.");
  const consolePort = await consolePair();
  const adbPort = await freePort();
  const folder = mkdtempSync(join(parent, "ade-avd-"));
  const plan = launchPlan(folder, sdk, consolePort, adbPort);
  // On Windows even a helper's current directory holds a deletion lock.
  // Keep the SDK processes' cwd outside the private state we will dispose.
  const options = { cwd: sdk, env: plan.childEnv, windowsHide: true };
  const device = async (...args) => (await run(adb, [...plan.deviceArgs, ...args],
    { ...options, timeout: 5000, maxBuffer: 1024 * 1024 })).stdout.trim();
  const start = (file, args) => {
    const child = spawn(file, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    child.on("error", error => { problem = error.message; });
    for (const input of [child.stdout, child.stderr])
      createInterface({ input, crlfDelay: Infinity }).on("line", capture);
    return child;
  };
  // Verbose SDK output can contain the ADB public key and local configuration.
  let problem, whpx = false;
  function capture(text) {
    if (text.includes("Windows Hypervisor Platform accelerator is operational")) whpx = true;
    if (/unable to map backing store|falling back to regular RAM|cannot set up guest memory/i.test(text))
      problem = "Guest RAM mapping failed. Check free space and support for -mem-file-shared in this SDK.";
    if (/PANIC:|^ERROR\s+\|.*fatal|unknown option|^adb(?:\.exe)?:|could not install .*listener/i.test(text))
      problem ??= text.slice(0, 250);
  }
  let server, vm, info, stopped = false, forced = false, shutdown = "already-exited";
  const stop = () => { stopped = true; };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const live = child => child?.pid && child.exitCode === null && child.signalCode === null;
  try {
    createDevice(plan);
    server = start(adb, plan.serverArgs);
    await once(server, "spawn");
    // Do not use the system adb server, even for the startup check.
    let ready = false;
    for (let i = 0; i < 60 && live(server) && !stopped; i++) {
      await delay(150);
      if (await serverListening(adbPort)) { ready = true; break; }
    }
    if (stopped) return;
    if (!ready || !live(server)) throw Error(problem || "Could not start the isolated ADB server.");
    vm = start(emulator, plan.emulatorArgs);
    await once(vm, "spawn");
    const began = Date.now();
    while (!stopped && live(vm) && live(server) && !problem && Date.now() - began < 240000) {
      await delay(1000);
      try {
        if (await device("shell", "getprop", "sys.boot_completed") !== "1") continue;
        const name = await device("shell", "getprop", "ro.boot.qemu.avd_name");
        if (name !== plan.name) { problem = "The new emulator did not report the expected AVD name."; break; }
        const memory = await device("shell", "cat", "/proc/meminfo");
        const view = await device("shell", "dumpsys", "webviewupdate");
        const webview = view.match(/Current WebView package \(name, version\):\s*\(([^)]+)\)/i)?.[1];
        const memKiB = Number(memory.match(/^MemTotal:\s+(\d+)/m)?.[1]);
        if (!webview || !memKiB || !whpx) continue;
        info = { avd: name, whpx, memKiB, webview, bootSeconds: Math.round((Date.now() - began) / 1000) };
        break;
      } catch { /* wait for Android system services */ }
    }
    if (stopped) return;
    if (!live(vm) || !live(server)) throw Error(problem || "The emulator or private ADB server exited before Android was ready.");
    if (!info || problem) throw Error(problem || "Failed to verify WHPX, Android boot and WebView within 4 minutes.");
    if (!args.includes("--smoke")) {
      console.log(JSON.stringify(info));
      console.log("Private ADB target: adb " + plan.deviceArgs.join(" "));
      console.log("Use Ctrl+C here to shut down and remove this test device.");
      while (!stopped && live(server) && live(vm)) await delay(500);
      if (!stopped && !live(server)) throw Error("The isolated ADB server exited.");
      if (!stopped && vm.exitCode !== 0) throw Error(problem || "The emulator exited unexpectedly.");
    }
  } finally {
    try {
      if (live(vm)) {
        try { shutdown = await shutdownConsole(device, plan.name); }
        catch { shutdown = "console-unavailable"; }
        for (let i = 0; i < 120 && live(vm); i++) await delay(250);
        if (live(vm)) {
          // Only our own still-live launcher and its children, never a process name.
          forced = true;
          await run(join(process.env.SystemRoot, "System32/taskkill.exe"),
            ["/PID", String(vm.pid), "/T", "/F"], { windowsHide: true, timeout: 10000 });
        }
      }
    } finally {
      if (live(server)) {
        try {
          await run(adb, ["-H", loopback, "-P", String(adbPort), "kill-server"], { ...options, timeout: 3000 });
        } catch { /* the private daemon may already be stopping */ }
        if (live(server)) server.kill();
      }
      for (let i = 0; i < 60 && (live(vm) || live(server)); i++) await delay(100);
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      if (live(vm) || live(server)) throw Error("SDK process still running, preserving " + folder);
      removeDevice(parent, folder);
      if (forced) {
        console.error("The private emulator did not exit normally. Its process tree was stopped.");
        process.exitCode = 1;
      }
    }
  }
  if (args.includes("--smoke")) console.log(JSON.stringify({ ...info, shutdown, forced, cleaned: !existsSync(folder) }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
