#!/usr/bin/env node
// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
/**
 * Lightweight My Mate ADE CLI (`ade serve | status | playbooks | mcp | hooks | adapters | plugins | triggers`).
 * Operates safely against the local ADE store directory (never bypasses host security boundaries).
 */
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer as createNetServer } from "node:net";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SELF_PATH = fileURLToPath(import.meta.url);
function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(SELF_PATH);
  } catch {
    return resolve(process.argv[1]) === resolve(SELF_PATH);
  }
}
const IS_MAIN = isMainModule();

// Ensure node:sqlite is available on Node 22 when running `ade triggers`, `ade serve`, or `ade doctor` without --experimental-sqlite
if (IS_MAIN && (process.argv.includes("triggers") || process.argv.includes("serve") || process.argv.includes("up") || process.argv.includes("open") || process.argv.includes("doctor") || process.argv.includes("verify-install")) && !process.execArgv.includes("--experimental-sqlite")) {
  try {
    createRequire(import.meta.url)("node:sqlite");
  } catch {
    execFileSync(process.execPath, ["--experimental-sqlite", ...process.argv.slice(1)], { stdio: "inherit" });
    process.exit(0);
  }
}

export const VALID_ACCESS_LEVELS = new Set(["none", "read", "edit", "shell"]);
export const DEFAULT_ACCESS_LEVEL = "edit";

export function parseAccessLevel(raw) {
  if (raw === undefined) return DEFAULT_ACCESS_LEVEL;
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) {
    throw new Error("--access 缺少有效权限值（仅支持 none / read / edit / shell）。");
  }
  if (!VALID_ACCESS_LEVELS.has(value)) {
    throw new Error(`无效的 --access 权限值：${JSON.stringify(raw)}（仅支持 none / read / edit / shell）。`);
  }
  return value;
}

const root = fileURLToPath(new URL("../", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

function defaultStoreDir() {
  if (process.env.MATE_ADE_HOME) return join(resolve(process.env.MATE_ADE_HOME), "store");
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    return join(appData, "My Mate ADE", "store");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "My Mate ADE", "store");
  }
  const configBase = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(configBase, "My Mate ADE", "store");
}

const SINGLE_VALUE_FLAGS = new Set([
  "--store", "--host", "--port", "--origin", "--access", "--cooperation-env", "--out",
  "--mobile-port", "--mobile-mode", "--mobile-origin",
  "--relay-origin", "--relay-token", "--vault-passphrase",
  "--webhook-secret", "--wecom-aes-key", "--wecom-corp-id",
]);
const BOOL_FLAGS = new Set([
  "--json", "--e2ee", "--relay", "--install", "--no-open",
  "--allow-insecure-local-webhook", "--cwd",
  "--help", "-h", "--version", "-v",
]);

export function parseArgs(argv) {
  const flags = {
    json: false,
    store: defaultStoreDir(),
    host: "127.0.0.1",
    port: 6385,
    portExplicit: false,
    origin: "",
    out: "",
    noOpen: false,
    access: DEFAULT_ACCESS_LEVEL,
    workspaces: [],
    e2ee: false,
    mobilePort: 6386,
    mobileMode: "",
    mobileOrigin: "",
    relayOrigin: process.env.MY_MATE_ADE_RELAY_ORIGIN || "",
    relayToken: process.env.MY_MATE_ADE_RELAY_TOKEN || "",
    vaultPassphrase: process.env.MY_MATE_ADE_VAULT_PASSPHRASE || "",
    install: false,
    webhookSecret: process.env.MY_MATE_ADE_WEBHOOK_SECRET || "",
    wecomAesKey: process.env.MY_MATE_ADE_WECOM_AES_KEY || "",
    wecomCorpId: process.env.MY_MATE_ADE_WECOM_CORP_ID || "",
    allowInsecureLocalWebhook: false,
  };
  const positional = [];
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const name = eq >= 0 ? a.slice(0, eq) : a;
    const hasInline = eq >= 0;
    const isWorkspace = name === "--workspace" || name === "-w";
    if (SINGLE_VALUE_FLAGS.has(name) || isWorkspace) {
      if (!isWorkspace) {
        if (seen.has(name)) throw new Error(`重复的参数：${name}。`);
        seen.add(name);
      }
      let value;
      if (hasInline) {
        value = a.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("-")) {
          if (name === "--access") parseAccessLevel("");
          const inlineOpt = name === "-w" ? "--workspace" : name;
          throw new Error(`${name} 缺少参数值（若值以 - 开头，请使用 ${inlineOpt}=<值>）。`);
        }
        value = argv[++i];
      }
      if (name === "--access") {
        flags.access = parseAccessLevel(value);
        continue;
      }
      if (!value) throw new Error(`${name} 缺少参数值。`);
      switch (name) {
        case "--cooperation-env":
          if (!["start","install"].includes(value)) throw Error("--cooperation-env 仅支持 start 或 install。");
          flags.cooperationEnv=value;
          break;
        case "--store": flags.store = resolve(value); break;
        case "--out": flags.out = resolve(value); break;
        case "--host": flags.host = value; break;
        case "--port": flags.port = Number.parseInt(value, 10); flags.portExplicit = true; break;
        case "--origin": flags.origin = value; break;
        case "--mobile-port": flags.mobilePort = Number.parseInt(value, 10); break;
        case "--mobile-mode": flags.mobileMode = value; break;
        case "--mobile-origin": flags.mobileOrigin = value; break;
        case "--relay-origin": flags.relayOrigin = value; flags.e2ee = true; break;
        case "--relay-token": flags.relayToken = value; break;
        case "--vault-passphrase": flags.vaultPassphrase = value; break;
        case "--webhook-secret": flags.webhookSecret = value; break;
        case "--wecom-aes-key": flags.wecomAesKey = value; break;
        case "--wecom-corp-id": flags.wecomCorpId = value; break;
        case "--workspace":
        case "-w":
          flags.workspaces.push(resolve(value));
          break;
      }
    } else if (BOOL_FLAGS.has(name)) {
      if (hasInline) throw new Error(`${name} 不接受参数值。`);
      if (name === "--json") flags.json = true;
      else if (name === "--e2ee" || name === "--relay") flags.e2ee = true;
      else if (name === "--install") flags.install = true;
      else if (name === "--no-open") flags.noOpen = true;
      else if (name === "--allow-insecure-local-webhook") flags.allowInsecureLocalWebhook = true;
      else if (name === "--cwd") flags.workspaces.push(process.cwd());
      else if (name === "--help" || name === "-h") flags.help = true;
      else if (name === "--version" || name === "-v") flags.version = true;
    } else {
      positional.push(a);
    }
  }
  if (flags.cooperationEnv && (positional[0]!=="serve" || flags.access!=="shell" || !flags.workspaces.length))
    throw Error("--cooperation-env 仅适用于 serve --access shell，需明确指定 --workspace 或 --cwd。");
  return { cmd: positional[0] || "status", rest: positional.slice(1), flags };
}

function renderTerminalQr(link) {
  try {
    const req = createRequire(import.meta.url);
    const qrcode = req("qrcode-generator");
    const qr = qrcode(0, "L");
    qr.addData(link, "Byte");
    qr.make();
    const n = qr.getModuleCount();
    const lines = [];
    for (let r = -1; r <= n; r += 2) {
      let row = "  ";
      for (let c = -1; c <= n; c++) {
        const top = r >= 0 && r < n && c >= 0 && c < n ? qr.isDark(r, c) : false;
        const bot = r + 1 >= 0 && r + 1 < n && c >= 0 && c < n ? qr.isDark(r + 1, c) : false;
        row += top && bot ? "█" : top ? "▀" : bot ? "▄" : " ";
      }
      lines.push(row);
    }
    return lines.join("\n");
  } catch {
    return "";
  }
}

function listLanOrigins(port, bindHost) {
  if (bindHost !== "0.0.0.0" && bindHost !== "::") return [];
  const urls = [];
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    if (/virtual|docker|vmware|vethernet|wsl/i.test(name)) continue;
    for (const item of entries || []) {
      if (!item.internal && item.family === "IPv4") urls.push(`http://${item.address}:${port}`);
    }
  }
  return [...new Set(urls)];
}

export function buildServiceTemplate(kind, flags) {
  const accessLevel = parseAccessLevel(flags.access);
  const cliScript = fileURLToPath(import.meta.url);
  const serveArgs = ["serve", "--host", flags.host, "--port", String(flags.port), "--access", accessLevel, "--store", flags.store];
  if (flags.origin) serveArgs.push("--origin", flags.origin);
  if (flags.e2ee) serveArgs.push("--e2ee", "--mobile-port", String(flags.mobilePort));
  if (flags.mobileMode) serveArgs.push("--mobile-mode", flags.mobileMode);
  if (flags.mobileOrigin) serveArgs.push("--mobile-origin", flags.mobileOrigin);
  if (flags.relayOrigin) serveArgs.push("--relay-origin", flags.relayOrigin);
  for (const ws of flags.workspaces) serveArgs.push("--workspace", ws);

  // Never inline secret values (passphrase / relay token / webhook keys) into service unit files.
  const omittedSecrets = [
    flags.vaultPassphrase ? "MY_MATE_ADE_VAULT_PASSPHRASE" : "",
    flags.relayToken ? "MY_MATE_ADE_RELAY_TOKEN" : "",
    flags.webhookSecret ? "MY_MATE_ADE_WEBHOOK_SECRET" : "",
    flags.wecomAesKey ? "MY_MATE_ADE_WECOM_AES_KEY" : "",
  ].filter(Boolean);
  const isElectron = Boolean(process.versions.electron);
  const xdgConfig = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");

  if (kind === "launchd") {
    const xmlEsc = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const argsXml = [process.execPath, "--experimental-sqlite", cliScript, ...serveArgs]
      .map((a) => `    <string>${xmlEsc(a)}</string>`)
      .join("\n");
    const envEntries = [
      ["PATH", "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"],
      ...(isElectron ? [["ELECTRON_RUN_AS_NODE", "1"]] : []),
    ]
      .map(([k, v]) => `    <key>${xmlEsc(k)}</key>\n    <string>${xmlEsc(v)}</string>`)
      .join("\n");
    const content = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "<dict>",
      "  <key>Label</key>",
      "  <string>com.mymate.ade.serve</string>",
      "  <key>ProgramArguments</key>",
      "  <array>",
      argsXml,
      "  </array>",
      "  <key>EnvironmentVariables</key>",
      "  <dict>",
      envEntries,
      "  </dict>",
      "  <key>RunAtLoad</key>",
      "  <true/>",
      "  <key>KeepAlive</key>",
      "  <true/>",
      "  <key>StandardOutPath</key>",
      `  <string>${xmlEsc(join(flags.store, "ade-serve.out.log"))}</string>`,
      "  <key>StandardErrorPath</key>",
      `  <string>${xmlEsc(join(flags.store, "ade-serve.err.log"))}</string>`,
      "</dict>",
      "</plist>",
      "",
    ].join("\n");
    const targetPath = join(homedir(), "Library", "LaunchAgents", "com.mymate.ade.serve.plist");
    return {
      kind: "launchd",
      targetPath,
      activateHint: "launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.mymate.ade.serve.plist",
      stopHint: "launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.mymate.ade.serve.plist",
      statusHint: "launchctl print gui/$(id -u)/com.mymate.ade.serve",
      logsHint: `tail -f "${join(flags.store, "ade-serve.out.log")}"`,
      ...(omittedSecrets.length ? { warnings: [`未将敏感凭据写入 plist（${omittedSecrets.join(", ")}），请通过安全环境变量或 macOS Keychain / 包装脚本注入。`] } : {}),
      content,
    };
  }

  const quoteSystemd = (s) => (/[\s"'\\]/.test(s) ? `"${String(s).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : String(s));
  const execStart = [process.execPath, "--experimental-sqlite", cliScript, ...serveArgs].map(quoteSystemd).join(" ");
  const envFile = join(xdgConfig, "my-mate-ade", "serve.env");
  const content = [
    "[Unit]",
    "Description=My Mate ADE Headless Web & E2EE Remote Host",
    "Wants=network-online.target",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    ...(isElectron ? ["Environment=ELECTRON_RUN_AS_NODE=1"] : []),
    `EnvironmentFile=-${quoteSystemd(envFile)}`,
    `ExecStart=${execStart}`,
    "Restart=on-failure",
    "RestartSec=5",
    `# Put secrets (e.g. MY_MATE_ADE_VAULT_PASSPHRASE, MY_MATE_ADE_WEBHOOK_SECRET) in ${envFile} (chmod 600)`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
  return {
    kind: "systemd",
    targetPath: join(xdgConfig, "systemd", "user", "my-mate-ade.service"),
    envFile,
    activateHint: "systemctl --user daemon-reload && systemctl --user enable --now my-mate-ade.service",
    stopHint: "systemctl --user disable --now my-mate-ade.service",
    statusHint: "systemctl --user status my-mate-ade.service",
    logsHint: "journalctl --user -u my-mate-ade.service -f",
    ...(omittedSecrets.length ? { warnings: [`未将敏感凭据写入 service 文件（${omittedSecrets.join(", ")}），请写入 ${envFile}（chmod 600）。`] } : {}),
    content,
  };
}

function print(data, flags) {
  if (flags.json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  console.log(typeof data === "string" ? data : JSON.stringify(data, null, 2));
}

function probePortFree(host, port) {
  return new Promise((resolvePort) => {
    const srv = createNetServer();
    srv.unref();
    srv.once("error", () => resolvePort(false));
    srv.listen({ host, port, exclusive: true }, () => {
      srv.close(() => resolvePort(true));
    });
  });
}

export async function pickAvailablePort(host, preferred = 6385) {
  for (let offset = 0; offset <= 10; offset++) {
    const candidate = preferred + offset;
    if (candidate > 0 && candidate <= 65535 && await probePortFree(host, candidate)) return candidate;
  }
  return 0;
}

function tryOpenBrowser(url) {
  if (typeof url !== "string" || !/^https?:\/\/[^\s"'`]+$/i.test(url)) return false;
  try {
    const child = process.platform === "win32"
      ? spawn(join(process.env.SystemRoot || "C:\\Windows", "System32", "rundll32.exe"), ["url.dll,FileProtocolHandler", url], {
          detached: true, stdio: "ignore", windowsHide: true,
        })
      : process.platform === "darwin"
        ? spawn("/usr/bin/open", [url], { detached: true, stdio: "ignore" })
        : spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function formatPlaybookFile(pb) {
  const cleanId = String(pb.id || "").replace(/^(?:plugin:[^:]+:|project:)/, "");
  return {
    schema_version: 1,
    id: cleanId,
    name: pb.name,
    description: pb.description || "",
    ...(pb.default_mode ? { default_mode: pb.default_mode } : {}),
    reviewPolicy: pb.reviewPolicy || "auto",
    parallelWrites: pb.parallelWrites !== false,
    ...(pb.acceptance_criteria?.length ? { acceptance_criteria: pb.acceptance_criteria } : {}),
    nodes: pb.nodes,
  };
}

async function runHeadlessServe(flags, options = {}) {
  const accessLevel = parseAccessLevel(flags.access);
  if (!Number.isInteger(flags.port) || flags.port < 0 || flags.port > 65535) {
    throw new Error("无效的端口号（0-65535）。");
  }
  const isLoopbackHost = flags.host === "127.0.0.1" || flags.host === "::1" || flags.host === "localhost";
  if (flags.allowInsecureLocalWebhook && !isLoopbackHost) {
    throw new Error("--allow-insecure-local-webhook 仅允许在回环地址（127.0.0.1 / ::1 / localhost）上使用。");
  }
  const {requireCurrentBuild} = await import("../dist/install-check.js");
  const verifiedBuild = await requireCurrentBuild();
  const webhookSecret = (flags.webhookSecret || "").trim();
  const requireWebhookSecret = !flags.allowInsecureLocalWebhook;
  mkdirSync(flags.store, { recursive: true, mode: 0o700 });

  const [
    { createCore },
    { PhoneHost, phoneMethods },
    { MobileHost },
    { ProtectedDevices, createPassphraseCodec, MIN_VAULT_PASSPHRASE },
    { hostedService },
    { readConfig: readEmqxConfig },
    { SettingsDatabase },
    { projectRequest, projectCheckout },
    { projectMethods },
    { gitRequest },
    { Terminals },
  ] = await Promise.all([
    import(new URL("../dist/core.js", import.meta.url)),
    import(new URL("../dist/phone/index.js", import.meta.url)),
    import(new URL("../dist/phone/mobile.js", import.meta.url)),
    import(new URL("../dist/phone/devices.js", import.meta.url)),
    import(new URL("../dist/phone/hosted.js", import.meta.url)),
    import(new URL("../dist/phone/emqx-config.js", import.meta.url)),
    import(new URL("../dist/settings-database.js", import.meta.url)),
    import(new URL("../dist/project.js", import.meta.url)),
    import(new URL("../dist/project-access.js", import.meta.url)),
    import(new URL("../dist/git-operations.js", import.meta.url)),
    import(new URL("../dist/terminal.js", import.meta.url)),
  ]);

  const settingsDb = new SettingsDatabase(flags.store);
  const core = createCore(flags.store, undefined, undefined, undefined, undefined, settingsDb);
  const terminals = new Terminals();
  const authorizedEnvironments=new Map();
  for (const wsPath of flags.workspaces) {
    const project=core.workspaces.add(wsPath);
    if (flags.cooperationEnv) {
      const state=await gitRequest({workspace_id:project.id,operation:"status"},()=>core.workspaces.resolve(project.id),core.workspaces,flags.store);
      if (!state.head) throw Error("环境授权需要有提交历史的 Git 项目。");
      authorizedEnvironments.set(project.id,{head:state.head,mode:flags.cooperationEnv});
    }
  }
  await core.scan().catch(() => {});

  const canRead = accessLevel !== "none";
  const canEdit = accessLevel === "edit" || accessLevel === "shell";
  const canShell = accessLevel === "shell";

  const headlessMethods = new Set([...phoneMethods, "scan"]);
  for (const pm of projectMethods) {
    if (!pm.startsWith("live.")) headlessMethods.add(pm);
  }

  const handleProjectMethod = async (method, body, deviceId) => {
    const workspace = typeof body.workspace_id === "string" ? body.workspace_id : "";
    if (method === "project.access") {
      const root=core.workspaces.resolve(workspace);
      const checkout=canRead && body.with_checkout===true ? projectCheckout(root,core.workspaces) : undefined;
      return {
        ...(checkout && {checkout}),
        level: accessLevel,
        remembered: false,
        agents: core.accessSummary("mobile:" + deviceId, workspace, canShell),
      };
    }
    if (!canRead) throw Object.assign(new Error("当前无头服务未开启项目文件读取（--access read|edit|shell）。"), { status: 403 });
    if (method === "project.save" && !canEdit) {
      throw Object.assign(new Error("当前无头服务未开启文件写入（请使用 --access edit 或 --access shell）。"), { status: 403 });
    }
    if ((method.startsWith("terminal.") || method === "git.request") && !canShell) {
      throw Object.assign(new Error("终端与 Git 交付需以 --access shell 启动 ade serve。"), { status: 403 });
    }
    const resolveRoot = (id = workspace) => {
      if (!id || id !== workspace) throw Object.assign(new Error("请选择已授权的项目。"), { status: 403 });
      if (method === "project.save" && body.conflict !== undefined) core.checkConflict(body.conflict, id, body.path);
      return core.workspaces.resolve(id);
    };
    if (method === "project.save" || method === "git.request") {
      resolveRoot();
      await core.waitForSnapshots(workspace);
    }
    if (method === "git.request") {
      resolveRoot();
      const res = await gitRequest(body, resolveRoot, core.workspaces, flags.store);
      resolveRoot();
      return res;
    }
    resolveRoot();
    const nodeWsResolver = {
      resolve(wsId, nwId) {
        const found = core.nodeWorkspaces.list().find((i) => i.id === nwId && i.workspace_id === wsId);
        if (!found || !existsSync(found.path)) throw Object.assign(new Error("持久调试工作区不存在或已被释放。"), { status: 404 });
        return found.path;
      },
      onActiveCountChanged(nwId, count) {
        try { core.nodeWorkspaces.setActiveProcesses(nwId, count); } catch { /* ignore */ }
      },
    };
    return method.startsWith("terminal.")
      ? terminals.request(method, body, resolveRoot, nodeWsResolver)
      : projectRequest(method, body, resolveRoot, core.workspaces);
  };

  let mobileHost = null;
  let mobileInvite = null;
  let mobilePersisted = false;
  let phoneHost = null;

  const dispatchForDevice = (method, body, deviceId) => {
    if (projectMethods.has(method)) return handleProjectMethod(method, body, deviceId);
    return core.dispatch(method, body, {
      clientId: "mobile:" + deviceId,
      maxAccessLevel: accessLevel,
      cooperationEnvironment: key=>authorizedEnvironments.get(key),
      workbenchSupported: canRead,
      checkRead: (wsKey) => {
        if (!canRead) throw Object.assign(new Error("未开启项目读取权限。"), { status: 403 });
        core.workspaces.resolve(wsKey);
      },
      canElevate: () => canShell,
      projectLevel: () => ({ level: accessLevel, remembered: false }),
      confirmFull: async () => body.confirm_full === true && (body.remember_full === true ? "remember" : true),
    });
  };

  if (flags.e2ee) {
    if (!Number.isInteger(flags.mobilePort) || flags.mobilePort < 0 || flags.mobilePort > 65535) {
      throw new Error("无效的 --mobile-port 端口号（0-65535）。");
    }
    const rawPass = (flags.vaultPassphrase || "").trim();
    let deviceStore;
    let vaultCodec = null;
    if (rawPass.length >= MIN_VAULT_PASSPHRASE) {
      vaultCodec = createPassphraseCodec(flags.store, rawPass);
      deviceStore = new ProtectedDevices(flags.store, vaultCodec);
      mobilePersisted = true;
    } else {
      let memRegistry = { devices: [] };
      deviceStore = {
        load: () => structuredClone(memRegistry),
        save: (value) => { memRegistry = structuredClone(value); },
      };
    }
    const selfHosted = flags.relayOrigin && flags.relayToken
      ? { origin: flags.relayOrigin, token: flags.relayToken }
      : undefined;
    const hosted = !selfHosted && deviceStore instanceof ProtectedDevices
      ? hostedService(deviceStore, async () => "DIRECT", undefined, undefined, flags.store)
      : undefined;
    let emqx;
    if (!selfHosted && vaultCodec) {
      try { emqx = readEmqxConfig(join(flags.store, "emqx.bin"), vaultCodec); } catch { /* optional */ }
    }
    const push = vaultCodec ?
      { service:new (await import("../dist/phone/web-push.js")).WebPush(flags.store,vaultCodec), taskStatus:core.taskStatus } : undefined;
    mobileHost = new MobileHost({
      push,
      port: flags.mobilePort,
      store: deviceStore,
      relay: selfHosted ?? hosted,
      emqx,
      allowedOrigins: () => {
        const st = phoneHost?.status();
        if (!st?.origin) return [];
        const p = Number(new URL(st.origin).port) || flags.port;
        return [st.origin, ...listLanOrigins(p, flags.host)];
      },
      checkRead: (device, wsKey) => {
        if (!canRead) throw Object.assign(new Error("未开启项目读取权限。"), { status: 403 });
        core.workspaces.resolve(wsKey);
      },
      guardTransfer: (method, body) => {
        if (method === "artifact.preview") return core.previewGuard(body).check;
        if (method === "attachment.preview") return core.attachmentGuard(body).check;
        const wsKey = typeof body.workspace_id === "string" ? body.workspace_id : "";
        return () => {
          if (!canRead) throw Object.assign(new Error("未开启项目读取权限。"), { status: 403 });
          core.workspaces.resolve(wsKey);
        };
      },
      dispatch: dispatchForDevice,
    });
    const mode = flags.mobileMode || (flags.mobileOrigin ? "custom" : (selfHosted || hosted || emqx) ? "relay" : "lan");
    await mobileHost.start(mode, flags.mobileOrigin || undefined);
    // Avoid disclosing LAN IPs once hosted relay is already connected; fall back to mixed invite while connecting.
    mobileInvite = mobileHost.issue(mode === "relay" && !mobileHost.status().relayOnline);
  }

  phoneHost = new PhoneHost({
    assets: join(root, "web"),
    host: flags.host,
    port: flags.port,
    allowSameHostOrigin: !flags.origin && !isLoopbackHost,
    methods: headlessMethods,
    healthInfo: () => ({
      build: verifiedBuild.source_fingerprint,
      version: pkg.version,
      mode: "headless",
      platform: process.platform,
      arch: process.arch,
      access: accessLevel,
      workspaces: core.workspaces.list().length,
      capabilities: {
        files_read: canRead,
        files_write: canEdit,
        terminal: canShell,
        git: canShell,
        live_preview: false,
        pwa: true,
        e2ee_mobile: Boolean(mobileHost),
        e2ee_persisted: mobilePersisted,
        inbound_webhooks: ["feishu", "dingtalk", "wecom", "generic"],
        webhook_secret_required: requireWebhookSecret,
        webhook_secret_configured: Boolean(webhookSecret),
      },
    }),
    onWebhook: async (pathname, req, res) => {
      const m = /^\/webhook\/(feishu|dingtalk|wecom|generic)\/([A-Za-z0-9._-]{2,64})$/i.exec(pathname);
      if (!m) return false;
      const channel = m[1].toLowerCase();
      const triggerId = m[2];
      if (requireWebhookSecret && !webhookSecret) {
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          error: "入站 Webhook 未配置校验密钥（请设置 MY_MATE_ADE_WEBHOOK_SECRET 或 --webhook-secret）。",
        }));
        return true;
      }
      const parsedUrl = new URL(req.url || pathname, "http://127.0.0.1");
      const query = Object.fromEntries(parsedUrl.searchParams.entries());
      let payload = {};
      let rawXml = "";
      if (req.method === "GET") {
        if (channel !== "wecom") {
          res.writeHead(405, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "Method Not Allowed" }));
          return true;
        }
      } else {
        const chunks = [];
        let total = 0;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > 128 * 1024) {
            res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "Webhook payload too large" }));
            return true;
          }
          chunks.push(chunk);
        }
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const contentType = String(req.headers["content-type"] || "").toLowerCase();
        if (channel === "wecom" && (contentType.includes("xml") || rawBody.trimStart().startsWith("<"))) {
          rawXml = rawBody;
        } else {
          try {
            payload = JSON.parse(rawBody || "{}");
          } catch {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "Invalid JSON payload" }));
            return true;
          }
        }
      }
      try {
        const result = await core.dispatch(
          "trigger.inbound_receive",
          {
            channel,
            trigger_id: triggerId,
            payload,
            headers: req.headers,
            query,
            ...(rawXml ? { raw_xml: rawXml } : {}),
            secret: webhookSecret,
            require_secret: requireWebhookSecret,
            ...(flags.wecomAesKey ? { wecom_aes_key: flags.wecomAesKey } : {}),
            ...(flags.wecomCorpId ? { wecom_corp_id: flags.wecomCorpId } : {}),
          },
          {
            clientId: `webhook:${channel}:${triggerId}`,
            workbenchSupported: canRead,
            checkRead: (wsKey) => {
              if (!canRead) throw Object.assign(new Error("未开启项目读取权限。"), { status: 403 });
              core.workspaces.resolve(wsKey);
            },
            canElevate: () => false,
            projectLevel: () => ({ level: accessLevel, remembered: false }),
          }
        );
        if (req.method === "GET" && channel === "wecom" && typeof result?.challenge === "string") {
          res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(result.challenge);
          return true;
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(result));
      } catch (err) {
        const status = typeof err?.status === "number" ? err.status : 400;
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: err?.message || "Webhook dispatch failed" }));
      }
      return true;
    },
    dispatch: dispatchForDevice,
  });

  const unsub = core.subscribe((event) => {
    phoneHost.publish(event);
    mobileHost?.publish(event);
  });
  const started = await phoneHost.start(flags.origin || "");
  let invite = phoneHost.issue();
  const actualPort = Number(new URL(started.origin).port) || flags.port;
  const lanUrls = flags.origin ? [] : listLanOrigins(actualPort, flags.host);

  if (flags.json) {
    const mobileStatus = mobileHost?.status();
    console.log(JSON.stringify({
      version: pkg.version,
      url: started.origin,
      ...(lanUrls.length ? { lan_urls: lanUrls } : {}),
      healthz: started.origin + "/healthz",
      code: invite.code,
      expires_at: invite.expires_at,
      access: accessLevel,
      platform: process.platform,
      store: flags.store,
      workspaces: core.workspaces.list().length,
      ...(mobileInvite ? {
        e2ee: {
          mode: mobileStatus?.mode || "lan",
          link: mobileInvite.link,
          endpoints: mobileStatus?.endpoints || [],
          expires_at: mobileInvite.expires_at,
          persisted: mobilePersisted,
        },
      } : {}),
      capabilities: {
        files_read: canRead,
        files_write: canEdit,
        terminal: canShell,
        git: canShell,
        live_preview: false,
        pwa: true,
        e2ee_mobile: Boolean(mobileHost),
        e2ee_persisted: mobilePersisted,
      },
    }));
  } else {
    console.log(`My Mate ADE Headless Web Server v${pkg.version} (${process.platform}/${process.arch})`);
    console.log(`  地址:     ${started.origin}`);
    if (lanUrls.length) {
      console.log(`  局域网:   ${lanUrls.join(" | ")}`);
    }
    console.log(`  健康检查: ${started.origin}/healthz`);
    console.log(`  配对码:   ${invite.code} （5 分钟内一次性有效；按 Enter 可重新生成新配对码）`);
    console.log(`  权限档位: ${accessLevel} | 文件读写: ${canRead ? (canEdit ? "读写" : "只读") : "禁用"} | 终端/Git: ${canShell ? "已开启" : "需 --access shell"} | 实时预览: 桌面端专属`);
    console.log(`  已注册项目: ${core.workspaces.list().length} | 数据目录: ${flags.store}`);
    if (mobileInvite) {
      const mobileStatus = mobileHost.status();
      console.log(`  E2EE 远程: 模式=${mobileStatus.mode} | 凭据持久化=${mobilePersisted ? "口令加密存储" : "本次内存临时（设置 MY_MATE_ADE_VAULT_PASSPHRASE >= 12 位可跨重启保留）"}`);
      console.log(`  E2EE 链接: ${mobileInvite.link}${mobileInvite.allowLocal ? " （含局域网地址兼容码）" : ""}`);
      const asciiQr = renderTerminalQr(mobileInvite.link);
      if (asciiQr) console.log(asciiQr);
    }
    console.log(`  iOS / iPadOS 提示: 在 Safari 打开上述地址并「添加到主屏幕」即可全屏 PWA 使用（非 HTTPS 局域网请用 8 位配对码；跨网 E2EE 持久化需通过 HTTPS 地址打开）。`);
  }
  if (options.autoOpenBrowser) {
    tryOpenBrowser(started.origin);
  }

  if (process.stdin.isTTY && !flags.json) {
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", () => {
      invite = phoneHost.issue();
      console.log(`  新配对码: ${invite.code} （有效期至 ${new Date(invite.expires_at).toLocaleTimeString()}）`);
      if (mobileHost) {
        try {
          const st = mobileHost.status();
          mobileInvite = mobileHost.issue(st.mode === "relay" && !st.relayOnline);
          console.log(`  新 E2EE 链接: ${mobileInvite.link}${mobileInvite.allowLocal ? " （含局域网地址兼容码）" : ""}`);
        } catch { /* relay still connecting */ }
      }
    });
  }

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    unsub();
    terminals.stopAll();
    await mobileHost?.close().catch(() => {});
    await phoneHost.stop().catch(() => {});
    core.stop();
    settingsDb.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  await new Promise(() => {});
}

function readJsonFileSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function permissionDeniedCode(err) {
  let cur = err;
  for (let i = 0; i < 6 && cur && typeof cur === "object"; i++) {
    const code = cur.code;
    if (code === "EPERM" || code === "EACCES" || code === "ERR_ACCESS_DENIED") return code;
    cur = cur.cause;
  }
  return "";
}

export async function probeLocalHttpService(url, timeoutMs = 500, fetchFn = fetch) {
  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) return { reachable: true, status: "reachable", http_status: res.status };
    return { reachable: false, status: "unreachable", http_status: res.status, reason: `HTTP ${res.status}` };
  } catch (err) {
    const denied = permissionDeniedCode(err);
    if (denied) return { reachable: null, status: "probe_restricted", reason: denied };
    const code = err?.cause?.code || err?.code || (err?.name === "TimeoutError" || err?.name === "AbortError" ? "TIMEOUT" : "UNREACHABLE");
    return { reachable: false, status: "unreachable", reason: String(code) };
  }
}

async function localBuild() {
  if (!existsSync(join(root,"dist","build-identity.js"))) return {status:"unknown"};
  const { hostBuild } = await import("../dist/build-identity.js");
  return hostBuild(true);
}

export async function collectDoctorReport(opts = {}) {
  const build = await localBuild();
  const adaptersMod = opts.adaptersMod ?? await import(new URL("../dist/adapters.js", import.meta.url));
  const { commandInPath, probeTarXzSupport, computeAdapterConfigVersion, computeReadinessState, isAuthRejectedVerification, TOP_ADAPTER_IDS, ADAPTER_PRESETS } = adaptersMod;
  const isAuthRejected = isAuthRejectedVerification ?? (() => false);
  const checkBin = opts.checkBin ?? ((name) => commandInPath(name));
  const env = opts.env ?? process.env;
  const storeDir = opts.store ?? defaultStoreDir();
  const fetchFn = opts.fetchFn ?? fetch;
  const probeServices = opts.probeServices !== false;
  const serviceTimeoutMs = opts.serviceTimeoutMs ?? 500;
  let sqliteOk = false;
  try {
    createRequire(import.meta.url)("node:sqlite");
    sqliteOk = true;
  } catch { /* unavailable */ }
  const [maj, min] = process.versions.node.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const nodeOk = maj > 22 || (maj === 22 && min >= 12);
  const hasPassphrase = (env.MY_MATE_ADE_VAULT_PASSPHRASE || "").trim().length >= 12;
  const desktopKeyringReady = process.platform === "linux"
    ? Boolean(env.DBUS_SESSION_BUS_ADDRESS && (checkBin("gnome-keyring-daemon") || checkBin("kwalletd6") || checkBin("kwalletd5") || checkBin("secret-tool")))
    : true;
  const isElectronRuntime = Boolean(process.versions.electron);
  const osKeyringReady = isElectronRuntime && desktopKeyringReady;
  const tarFound = checkBin("tar");
  const tarXzProbe = opts.tarXzProbe ?? probeTarXzSupport();

  const savedRaw = readJsonFileSafe(join(storeDir, "adapters.json"));
  const savedById = new Map(Array.isArray(savedRaw) ? savedRaw.filter((a) => a && typeof a.id === "string").map((a) => [a.id, a]) : []);
  const verRaw = readJsonFileSafe(join(storeDir, "adapter-verifications.json"));
  const verById = new Map(Array.isArray(verRaw) ? verRaw.filter((v) => v && typeof v.adapter_id === "string").map((v) => [v.adapter_id, v]) : []);

  const topAdapters = [];
  for (const id of TOP_ADAPTER_IDS) {
    const tpl = ADAPTER_PRESETS.find((p) => p.id === id);
    if (!tpl) {
      topAdapters.push({ id, kind: "acp", ready: false, status: "missing" });
      continue;
    }
    const saved = savedById.get(id);
    const ver = verById.get(id);
    const managedDir = join(storeDir, "adapters", "bin", id);
    const managedMeta = tpl.kind === "acp" ? readJsonFileSafe(join(managedDir, ".managed.json")) : null;
    const managedRoot = resolve(managedDir);
    const managedInstalled = tpl.kind === "acp" && Boolean(
      (managedMeta && typeof managedMeta.binary === "string" && (() => {
        const full = resolve(managedRoot, managedMeta.binary);
        return full.startsWith(managedRoot + sep) && existsSync(full);
      })()) ||
      (!managedMeta && existsSync(managedRoot) && existsSync(join(managedRoot, tpl.probe_cmd || tpl.command || id)))
    );
    const currentCfgVersion = computeAdapterConfigVersion(saved ?? tpl, managedMeta);
    const verValid = Boolean(ver && ver.config_version && ver.config_version === currentCfgVersion);
    const verStale = Boolean(ver && !verValid);

    if (tpl.kind === "acp") {
      const targetCmd = saved?.command || tpl.probe_cmd || tpl.command || id;
      const commandFound = Boolean(managedInstalled || checkBin(targetCmd));
      const restricted = Boolean(commandFound && verValid && ver.probe_restricted);
      const taskVerified = Boolean(commandFound && verValid && ver.matrix?.task_verified);
      const handshaked = Boolean(commandFound && verValid && ver.matrix?.protocol_verified);
      const status = restricted
        ? "probe_restricted"
        : taskVerified
          ? "task_verified"
          : handshaked
            ? "handshaked"
            : commandFound
              ? "discovered"
              : "missing";
      topAdapters.push({
        id,
        kind: "acp",
        ready: commandFound,
        status,
        command_found: commandFound,
        managed_installed: managedInstalled,
        ...(restricted ? { probe_restricted: true } : {}),
        ...(verStale ? { verification_stale: true } : {}),
      });
    } else if (saved?.api_key_env || tpl.api_key_env) {
      const envName = saved?.api_key_env || tpl.api_key_env;
      const authConfigured = Boolean((env[envName] || "").trim());
      const restricted = Boolean(authConfigured && verValid && ver.probe_restricted);
      const authRejected = Boolean(authConfigured && verValid && isAuthRejected(ver));
      const authEffective = authConfigured && !authRejected;
      const taskVerified = Boolean(authEffective && verValid && ver.matrix?.task_verified);
      const handshaked = Boolean(authEffective && verValid && ver.matrix?.protocol_verified);
      const rawState = computeReadinessState
        ? computeReadinessState({
            auth_configured: authEffective,
            auth_rejected: authRejected,
            protocol_verified: handshaked,
            task_verified: taskVerified,
            probe_restricted: restricted,
          }).state
        : (restricted ? "probe_restricted" : taskVerified ? "task_verified" : handshaked ? "handshaked" : authEffective ? "authorized" : "cataloged");
      const status = rawState === "cataloged" ? "missing" : rawState;
      topAdapters.push({
        id,
        kind: tpl.kind,
        ready: authEffective,
        status,
        auth_configured: authEffective,
        ...(authRejected ? { auth_rejected: true } : {}),
        ...(restricted ? { probe_restricted: true } : {}),
        ...(verStale ? { verification_stale: true } : {}),
      });
    } else {
      const commandFound = Boolean(tpl.probe_cmd && checkBin(tpl.probe_cmd));
      const baseUrl = String(saved?.base_url || tpl.base_url || "").replace(/\/+$/, "");
      const svc = probeServices && baseUrl
        ? await probeLocalHttpService(`${baseUrl}/models`, serviceTimeoutMs, fetchFn)
        : { reachable: null, status: "not_checked" };
      const restricted = svc.status === "probe_restricted" || Boolean(verValid && ver.probe_restricted);
      const serviceReachable = svc.reachable;
      const taskVerified = Boolean(serviceReachable === true && verValid && ver.matrix?.task_verified);
      const status = restricted
        ? "probe_restricted"
        : taskVerified
          ? "task_verified"
          : serviceReachable === true
            ? "handshaked"
            : commandFound
              ? "discovered"
              : "missing";
      const detail = restricted
        ? "本机服务探测受限"
        : serviceReachable === true
          ? "本机服务已连通"
          : commandFound
            ? "已发现命令，但本机服务未启动或不可达"
            : "未检测到命令，且本机服务不可达";
      topAdapters.push({
        id,
        kind: tpl.kind,
        ready: serviceReachable === true,
        status,
        command_found: commandFound,
        service_reachable: serviceReachable,
        service_status: svc.status,
        ...(svc.reason ? { service_reason: svc.reason } : {}),
        ...(restricted ? { probe_restricted: true } : {}),
        ...(verStale ? { verification_stale: true } : {}),
        detail,
      });
    }
  }

  return {
    version: pkg.version,
    build,
    platform: process.platform,
    arch: process.arch,
    node: { version: process.versions.node, ok: nodeOk, required: ">=22.12" },
    sqlite: { ok: sqliteOk },
    credential_store: {
      os_keyring_ready: osKeyringReady,
      desktop_keyring_ready: desktopKeyringReady,
      passphrase_fallback_configured: hasPassphrase,
      ok: osKeyringReady || hasPassphrase,
    },
    store: { dir: storeDir, exists: existsSync(storeDir) },
    personal_relay_present: existsSync(join(root, "hosted-relay.local.json")),
    tools: {
      git: checkBin("git"),
      gh: checkBin("gh"),
      glab: checkBin("glab"),
      tar: tarFound,
      tar_xz: tarXzProbe.supported === true,
      tar_xz_status: tarXzProbe.status,
      ...(tarXzProbe.reason ? { tar_xz_reason: tarXzProbe.reason } : {}),
    },
    builtin_agents: {
      codex: checkBin("codex"),
      claude: checkBin("claude"),
      gemini: checkBin("gemini"),
      antigravity: checkBin("agy"),
    },
    top_adapters: topAdapters,
  };
}

function isValidHttpsRelayOrigin(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(trimmed) || !URL.canParse(trimmed)) return "";
  const u = new URL(trimmed);
  return u.protocol === "https:" && !u.username && !u.password ? u.origin : "";
}

export function configureHostedRelayStore(storeDir, originUrl, backupUrls = "") {
  const origin = isValidHttpsRelayOrigin(originUrl);
  if (!origin) {
    throw new Error("请输入有效的不带路径 HTTPS 中继地址（例如 https://my-mate-ade-relay.example.workers.dev）。");
  }
  const rawBackups = Array.isArray(backupUrls)
    ? backupUrls
    : typeof backupUrls === "string" && backupUrls.trim()
      ? backupUrls.split(",")
      : [];
  const backups = [];
  const seen = new Set([origin]);
  for (const raw of rawBackups) {
    const text = String(raw || "").trim();
    if (!text) continue;
    const valid = isValidHttpsRelayOrigin(text);
    if (!valid) {
      throw new Error("备用中继地址须为有效的 HTTPS 域名（不带路径或凭据）。");
    }
    if (seen.has(valid)) continue;
    seen.add(valid);
    backups.push(valid);
    if (backups.length >= 4) break;
  }
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const file = join(storeDir, "hosted-relay.json");
  const payload = {
    origin,
    ...(backups[0] ? { backup: backups[0] } : {}),
    ...(backups.length > 1 ? { backups } : {}),
  };
  writeFileSync(file, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  return { file, ...payload };
}

export const DEFAULT_PUBLIC_HOSTED_ORIGIN = "https://my-mate-ade-relay.zhanhuichen1993.workers.dev";
export const DEFAULT_PUBLIC_HOSTED_BACKUP = "https://my-mate-ade-relay-backup.zhanhuichen1993.workers.dev";

export function readHostedRelayStatus(storeDir, options = {}) {
  const localFile = options.localFile !== undefined ? options.localFile : join(root, "hosted-relay.local.json");
  const env = options.env ?? process.env;
  const storeFile = join(storeDir, "hosted-relay.json");
  const collectBackups = (origin, ...sources) => {
    const seen = new Set([origin]);
    const list = [];
    for (const src of sources) {
      const items = Array.isArray(src) ? src : typeof src === "string" ? src.split(",") : [];
      for (const raw of items) {
        const valid = isValidHttpsRelayOrigin(raw);
        if (!valid || seen.has(valid)) continue;
        seen.add(valid);
        list.push(valid);
        if (list.length >= 4) return list;
      }
    }
    return list;
  };
  const readSafe = (f) => {
    try {
      if (!f || !existsSync(f)) return null;
      const p = JSON.parse(readFileSync(f, "utf8"));
      const origin = isValidHttpsRelayOrigin(p?.origin);
      if (!origin) return null;
      const backups = collectBackups(origin, p?.backup, p?.backups);
      return { origin, ...(backups[0] ? { backup: backups[0] } : {}), ...(backups.length > 1 ? { backups } : {}) };
    } catch { return null; }
  };
  const envOrigin = isValidHttpsRelayOrigin(env.MY_MATE_ADE_HOSTED_ORIGIN || "");
  const localCfg = readSafe(localFile);
  const storeCfg = readSafe(storeFile);
  const envBackups = envOrigin ? collectBackups(envOrigin, env.MY_MATE_ADE_HOSTED_BACKUP, env.MY_MATE_ADE_HOSTED_BACKUPS) : [];
  const active = envOrigin
    ? { source: "env", origin: envOrigin, backup: envBackups[0] || "", ...(envBackups.length > 1 ? { backups: envBackups } : {}) }
    : localCfg
      ? { source: "local_operator_file", ...localCfg }
      : storeCfg
        ? { source: "store_config", ...storeCfg }
        : { source: "public_default", origin: DEFAULT_PUBLIC_HOSTED_ORIGIN, backup: DEFAULT_PUBLIC_HOSTED_BACKUP };
  return { ...active, store_file: storeFile };
}

// Wrangler writes build caches beside its project. Desktop and global npm installations
// can be read-only, and must never inherit an operator's local .env or .wrangler state.
function deployRelay(dryRun) {
  const relayDir = join(root, "cloudflare-relay");
  const work = mkdtempSync(join(tmpdir(), "ade-relay-"));
  try {
    for (const name of ["worker.mjs", "wrangler.jsonc"]) {
      const file = join(relayDir, name);
      if (!existsSync(file)) throw new Error(`缺少 cloudflare-relay/${name}，请重新安装完整的 ADE 包。`);
      copyFileSync(file, join(work, name));
    }
    const localWrangler = join(relayDir, "node_modules", "wrangler", "bin", "wrangler.js");
    const local = existsSync(localWrangler);
    const npx = process.platform === "win32" ? "npx.cmd" : "npx";
    const args = local ? [localWrangler] : ["--yes", "wrangler@4.173.1"];
    return execFileSync(local ? process.execPath : npx, [
      ...args, "deploy", "--config", "wrangler.jsonc", "--var", "ADE_PUBLIC_REGISTRATION:true",
      ...(dryRun ? ["--dry-run"] : []),
    ], {
      cwd: work, encoding: "utf8", shell: !local && process.platform === "win32",
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: ["inherit", "pipe", "inherit"],
    });
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function main() {
  const command = process.argv[2];
  if (["pair", "unpair", "projects", "agents", "ls", "run", "show", "handoff", "wait", "send", "resume", "diff", "receipt", "approve"].includes(command) ||
      (command === "status" && process.argv.slice(3).some(arg => arg === "--url" || arg.startsWith("--url=")))) {
    if (!existsSync(join(root, "dist", "task-cli.js"))) throw new Error("任务命令需要先执行 npm run build，或安装包含任务客户端的完整版本。");
    const { taskCli } = await import("../dist/task-cli.js");
    return taskCli(process.argv.slice(2), defaultStoreDir());
  }
  const { cmd, rest, flags } = parseArgs(process.argv.slice(2));
  if (flags.version) return console.log(`my-mate-ade ${pkg.version}`);
  if (flags.help) {
    console.log([
      `My Mate ADE CLI v${pkg.version}`,
      "",
      "用法: ade <command> [--store <dir>] [--json]",
      "",
      "命令:",
      "  up / open    零配置一键启动当前目录的本地 Web 工作台（默认注册当前目录并自动打开浏览器，支持 --no-open、--e2ee）",
      "  pair/unpair  使用主机配对码连接或解除 CLI 连接。默认 http://127.0.0.1:6385，可使用 --url 指定地址",
      "  projects / agents / ls / show <id> / handoff <id> [--budget compact|standard|extended]   查询项目、Agent、会话与交接摘要",
      "  run <任务> [--project <id>] [--agent <id>] [--branch <新分支>] [--temporary] [--wait]",
      "  wait <id> / send <id> <消息> [--context-budget ...] / resume <id> / diff <id> / receipt <请求编号> [会话编号]",
      "  approve <id> <节点> --revision <版本>   审核当前 DAG 步骤。运行 ade run --help 查看任务选项",
      "  account list | account login <编号>   在本机查看和登录独立的 CLI 配置（支持 Codex / Claude / Gemini / Antigravity）",
      "  serve        启动无头 Web / PWA 服务（支持 macOS / Linux / Windows / SSH 远端浏览器直连）",
      "               参数: [--port 6385] [--host 127.0.0.1] [--workspace <dir>] [--cwd] [--access none|read|edit|shell]",
      "                     [--cooperation-env start|install] 为指定项目当前提交授权跨主机运行服务，install 还允许安装锁定依赖",
      "                     [--e2ee] [--mobile-port 6386] [--mobile-mode lan|relay|custom] [--relay-origin <https://...>]",
      "  service      生成或安装 systemd / launchd 后台常驻服务配置（ade service [systemd|launchd] [--install]）",
      "  relay        查看、配置或一键部署自建 Cloudflare Worker E2EE 中继（ade relay [status|set <https://...>|deploy]）",
      "               ade relay deploy --dry-run 仅检查构建，不部署、不改绑定（Wrangler 需要 Node.js 22.19+ 和 npx）",
      "  verify-install  在临时目录和本机回环端口验证版本、网页资源、配对与任务恢复",
      "  doctor       检测跨平台运行环境（Node、SQLite、密钥存储、Git/CLI、内置与 ACP 适配器就绪状态）",
      "  status       查看本地存储和构建，指定 --url 查询已配对主机的实际运行版本和并发使用情况",
      "  playbooks    管理与分享 DAG 协作蓝图（list | export <id> [--out <file>] | import <file> | delete <id>）",
      "               pack <id> [版本 作者 标签...] [--out <file>] | preview <file>",
      "               install <file> <已确认的 sha256> [原版本 sha256]",
      "  mcp          列出已发现及项目白名单 MCP Server",
      "  hooks        列出生命周期通知 Hooks（飞书/钉钉/企微/Webhook）",
      "  adapters     列出通用 ACP / 轻量 API 扩展 Agent 适配器",
      "  plugins      管理声明式插件包（ade plugins [list | catalog | install <id|dir> | uninstall <id>]）",
      "  triggers     列出定时 / Heartbeat / Webhook 触发器",
    ].join("\n"));
    return;
  }

  if (cmd === "account") {
    const { AccountProfiles } = await import("../dist/usage/profiles.js");
    const profiles = new AccountProfiles(flags.store);
    if (rest[0] === "list" && rest.length === 1) return print(profiles.list(),flags);
    if (rest[0] !== "login" || rest.length !== 2 || flags.json) throw Error("用法: ade account login <编号> [--store <目录>]");
    const {file,args,env,cwd}=profiles.login(rest[1]);
    execFileSync(file,args,{env,cwd,stdio:"inherit"});
    return;
  }
  if (cmd === "relay") {
    const sub = (rest[0] || "status").toLowerCase();
    if (sub === "status") {
      const st = readHostedRelayStatus(flags.store);
      if (flags.json) return print(st, flags);
      const sourceLabel = st.source === "public_default"
        ? "public_default · 免费公测线路，不保证 SLA，建议自建"
        : st.source;
      console.log(`E2EE 托管中继状态 (${sourceLabel}): ${st.origin || "未配置（使用局域网直连，或运行 ade relay deploy 一键自建）"}`);
      const backupList = Array.isArray(st.backups) && st.backups.length ? st.backups : st.backup ? [st.backup] : [];
      if (backupList.length) console.log(`备用线路 (${backupList.length}): ${backupList.join(" , ")}`);
      console.log(`配置文件路径: ${st.store_file}`);
      if (st.source === "public_default") {
        console.log("提示: 运行 ade relay deploy 可部署 Cloudflare Worker；国内/香港服务器可运行 npm run relay:hosted 搭建多租户 WSS 中继并用 ade relay set 绑定多条线路。");
      }
      return;
    }
    if (sub === "set") {
      if (!rest[1]) throw new Error("用法: ade relay set <https://primary-relay> [https://backup1] [https://backup2 ...]");
      const backupArgs = rest.slice(2);
      const saved = configureHostedRelayStore(flags.store, rest[1], backupArgs.length > 1 ? backupArgs : (backupArgs[0] || ""));
      if (flags.json) return print(saved, flags);
      console.log(`已保存自建 E2EE 中继配置至: ${saved.file}`);
      const backupList = Array.isArray(saved.backups) && saved.backups.length ? saved.backups : saved.backup ? [saved.backup] : [];
      console.log(`主线路: ${saved.origin}${backupList.length ? `\n备用线路 (${backupList.length}): ${backupList.join(" , ")}` : ""}`);
      console.log("重启桌面端或运行 ade serve --e2ee 即可直接扫码跨网连接。");
      return;
    }
    if (sub === "deploy") {
      const dryRun = rest[1] === "--dry-run";
      if (rest.length > (dryRun ? 2 : 1)) throw new Error("用法: ade relay deploy [--dry-run]");
      if (!flags.json) console.log(dryRun ? "正在检查中继构建…" : "正在部署允许公开注册的 Cloudflare Worker 端到端加密中继…");
      const out = deployRelay(dryRun);
      if (!flags.json) process.stdout.write(out);
      if (dryRun) return flags.json ? print({ ok: true, dry_run: true }, flags) : undefined;
      const urlMatch = /https:\/\/[a-z0-9.-]+\.workers\.dev\b/i.exec(out);
      if (!urlMatch) {
        throw new Error("Wrangler 部署完成，但未在输出中识别到 *.workers.dev 域名，请手动运行 ade relay set <https://...>。");
      }
      const saved = configureHostedRelayStore(flags.store, urlMatch[0]);
      if (flags.json) return print(saved, flags);
      console.log(`\n已自动绑定自建中继: ${saved.origin} (${saved.file})`);
      return;
    }
    throw new Error("未知的 relay 子命令（支持: ade relay status | ade relay set <https://...> | ade relay deploy）。");
  }

  if (cmd === "service") {
    const requested = (rest[0] || (process.platform === "darwin" ? "launchd" : "systemd")).toLowerCase();
    if (requested !== "systemd" && requested !== "launchd") {
      throw new Error("服务类型仅支持 systemd 或 launchd。");
    }
    const tpl = buildServiceTemplate(requested, flags);
    if (flags.install) {
      mkdirSync(dirname(tpl.targetPath), { recursive: true, mode: 0o700 });
      writeFileSync(tpl.targetPath, tpl.content, { mode: 0o600 });
    }
    if (flags.json) {
      return print({ ...tpl, installed: Boolean(flags.install) }, flags);
    }
    if (flags.install) {
      console.log(`已写入 ${tpl.kind} 服务文件: ${tpl.targetPath}`);
      console.log(`启动命令: ${tpl.activateHint}`);
      console.log(`查看状态: ${tpl.statusHint}`);
      console.log(`查看日志: ${tpl.logsHint}`);
      console.log(`停止卸载: ${tpl.stopHint}`);
    } else {
      console.log(`# 目标路径: ${tpl.targetPath}`);
      console.log(`# 启动命令: ${tpl.activateHint}`);
      console.log(`# 查看日志: ${tpl.logsHint}`);
      console.log(tpl.content);
    }
    if (tpl.warnings?.length) {
      for (const w of tpl.warnings) console.warn(`提示: ${w}`);
    }
    return;
  }

  const distCore = join(root, "dist", "core.js");
  if (!existsSync(distCore)) {
    console.error("尚未编译 dist/core.js，请先运行 npm run build。");
    process.exit(1);
  }
  if (cmd === "verify-install") {
    const { verifyInstallation } = await import("../dist/install-check.js");
    return print(await verifyInstallation(),flags);
  }
  if (cmd === "doctor") {
    const report = await collectDoctorReport({ store: flags.store });
    if (flags.json) return print(report, flags);
    const tarXzText = report.tools.tar_xz_status === "probe_restricted"
      ? `受限(${report.tools.tar_xz_reason || "EPERM"})`
      : report.tools.tar_xz ? "✓" : "✗";
    const fmtAdapter = (a) => {
      if (a.status === "probe_restricted") return `${a.id}=受限`;
      if (a.status === "task_verified") return `${a.id}=✓(已验证)`;
      if (a.status === "handshaked") return `${a.id}=✓(已握手)`;
      if (a.status === "authorized") return `${a.id}=✓(已授权)`;
      if (a.status === "discovered") return a.service_status === "unreachable" ? `${a.id}=仅命令(服务未启动)` : `${a.id}=✓(已发现)`;
      return `${a.id}=✗`;
    };
    console.log(`My Mate ADE Doctor v${pkg.version} (${report.platform}/${report.arch})`);
    console.log(`  构建: ${report.build.source_fingerprint?.slice(0, 12) || "未标记"} · ${report.build.built_at || "时间未知"} · ${report.build.status}`);
    console.log(`  Node.js:  ${report.node.version} (${report.node.ok ? "OK" : "需 >= 22.12"})`);
    console.log(`  SQLite:   ${report.sqlite.ok ? "OK" : "需 --experimental-sqlite"}`);
    console.log(`  凭据存储: ${report.credential_store.ok ? (report.credential_store.os_keyring_ready ? "系统密钥环 OK" : "口令加密存储 OK") : (report.credential_store.desktop_keyring_ready ? "桌面端密钥环可用（无头 ade serve --e2ee 跨重启持久化请设置 MY_MATE_ADE_VAULT_PASSPHRASE >= 12 位）" : "未就绪（请解锁 gnome-keyring/kwallet 或设置 MY_MATE_ADE_VAULT_PASSPHRASE >= 12 位）")}`);
    console.log(`  基础工具: git=${report.tools.git ? "✓" : "✗"} | gh=${report.tools.gh ? "✓" : "✗"} | glab=${report.tools.glab ? "✓" : "✗"} | tar=${report.tools.tar ? "✓" : "✗"} | tar.xz=${tarXzText}`);
    console.log(`  内置 CLI: ${Object.entries(report.builtin_agents).map(([k, v]) => `${k}=${v ? "✓" : "✗"}`).join(" | ")}`);
    console.log(`  高频扩展: ${report.top_adapters.map(fmtAdapter).join(" | ")}`);
    console.log(`  数据目录: ${report.store.dir} (${report.store.exists ? "已存在" : "首次启动将自动创建"})`);
    return;
  }
  if (cmd === "serve" || cmd === "up" || cmd === "open") {
    if (cmd === "up" || cmd === "open") {
      if (!flags.workspaces.length) flags.workspaces.push(process.cwd());
      if (!flags.portExplicit && flags.port > 0) {
        flags.port = await pickAvailablePort(flags.host, flags.port);
      }
      const autoOpen = !flags.noOpen && !flags.json && Boolean(process.stdout.isTTY) && !process.env.CI && !process.env.SSH_CONNECTION;
      await runHeadlessServe(flags, { autoOpenBrowser: autoOpen });
      return;
    }
    await runHeadlessServe(flags);
    return;
  }

  if (cmd === "playbooks" && ["export", "import", "delete", "pack", "preview", "install"].includes(rest[0])) {
    const [{ PlaybookStore }, { PluginManager }] = await Promise.all([
      import("../dist/playbooks.js"),
      import("../dist/plugins.js"),
    ]);
    const store = new PlaybookStore(flags.store);
    const pm = new PluginManager(flags.store);
    const sub = rest[0];
    if (["pack","preview","install"].includes(sub)) {
      const {bundlePlaybook,previewBundle,installBundle}=await import("../dist/playbook-bundle.js");
      if (sub==="pack") {
        const item=store.list({projectRoot:process.cwd(),pluginPlaybookDirs:pm.enabledPlaybookDirs()}).find(value=>value.id===rest[1]);
        if (!item) throw Error("请指定已有的蓝图 ID。");
        const bundle=bundlePlaybook(item,rest[2] ? {version:rest[2],author:rest[3] || "未署名",tags:rest.slice(4)} : undefined);
        const json=JSON.stringify(bundle,null,2)+"\n";
        if (!flags.out) return process.stdout.write(json);
        mkdirSync(dirname(flags.out),{recursive:true});
        writeFileSync(flags.out,json,{flag:"wx",mode:0o600});
        return print({file:flags.out,sha256:bundle.sha256},flags);
      }
      if (!rest[1]) throw Error("请指定要预览或安装的模板包。");
      const file=JSON.parse(readFileSync(rest[1]==="-" ? 0 : resolve(rest[1]),"utf8"));
      if (sub==="preview") return print(previewBundle(store,file),flags);
      return print(installBundle(store,{file,sha256:rest[2],previous:rest[3]}),flags);
    }
    if (sub === "export") {
      const targetId = (rest[1] || "").trim();
      if (!targetId) throw new Error("用法: ade playbooks export <蓝图ID> [--out <文件.ade-playbook.json>]");
      const all = store.list({ projectRoot: process.cwd(), pluginPlaybookDirs: pm.enabledPlaybookDirs() });
      const found = all.find((p) => p.id === targetId || p.id.endsWith(":" + targetId));
      if (!found) throw new Error(`找不到蓝图: ${targetId}`);
      const payload = formatPlaybookFile(found);
      const serialized = JSON.stringify(payload, null, 2) + "\n";
      if (flags.out) {
        mkdirSync(dirname(flags.out), { recursive: true });
        writeFileSync(flags.out, serialized, "utf8");
        if (flags.json) return print({ exported: true, id: payload.id, file: flags.out }, flags);
        console.log(`已导出蓝图「${payload.name}」至: ${flags.out}`);
        return;
      }
      process.stdout.write(serialized);
      return;
    }
    if (sub === "import") {
      const src = (rest[1] || "").trim();
      if (!src) throw new Error("用法: ade playbooks import <文件.ade-playbook.json | ->");
      const rawText = src === "-" ? readFileSync(0, "utf8") : readFileSync(resolve(src), "utf8");
      const raw = JSON.parse(rawText);
      const {validatePlaybook} = await import("../dist/playbooks.js");
      const {id} = validatePlaybook(raw);
      const old = store.list().find(item => item.id.toLowerCase() === id.toLowerCase());
      if (old?.publication || old && old.id !== id) {
        throw new Error("此 ID 已安装版本化蓝图或与现有 ID 重名。请更换 ID，或使用 playbooks preview 和 install 核对替换。");
      }
      store.assertInstallTarget(id, !!old && old.source === "user");
      const saved = store.save(raw);
      if (flags.json) return print({ playbook: saved }, flags);
      console.log(`已导入蓝图「${saved.name}」（ID: ${saved.id}，${saved.nodes.length} 个节点）`);
      return;
    }
    if (sub === "delete") {
      const targetId = (rest[1] || "").trim();
      if (!targetId) throw new Error("用法: ade playbooks delete <自定义蓝图ID>");
      const res = store.delete(targetId);
      if (flags.json) return print(res, flags);
      console.log(`已删除自定义蓝图: ${res.id}`);
      return;
    }
  }

  if (cmd === "plugins" && ["catalog", "install", "uninstall"].includes(rest[0])) {
    const { PluginManager } = await import("../dist/plugins.js");
    const pm = new PluginManager(flags.store);
    const sub = rest[0];
    if (sub === "catalog") {
      const catalog = pm.listCatalog();
      if (flags.json) return print({ catalog }, flags);
      for (const item of catalog) {
        console.log(`${item.id}  v${item.version}  [${item.installed ? "已安装" : "可安装"}]  ${item.name} — ${item.description}`);
      }
      return;
    }
    if (sub === "install") {
      const target = (rest[1] || "").trim();
      if (!target) throw new Error("用法: ade plugins install <插件目录ID 或 本地插件文件夹路径>");
      const candidatePath = resolve(target);
      const isDir = existsSync(candidatePath) && lstatSync(candidatePath).isDirectory();
      const installed = isDir
        ? pm.install(candidatePath, pm.preview(candidatePath).digest)
        : pm.installFromCatalog(target);
      if (flags.json) return print({ plugin: installed }, flags);
      console.log(`已安装插件包「${installed.name}」（ID: ${installed.id}，v${installed.version}）`);
      return;
    }
    if (sub === "uninstall") {
      const targetId = (rest[1] || "").trim();
      if (!targetId) throw new Error("用法: ade plugins uninstall <插件ID>");
      const res = pm.uninstall(targetId);
      if (flags.json) return print(res, flags);
      console.log(`已卸载插件包: ${res.id}`);
      return;
    }
  }

  const { createCore, supportsOfflineInspection } = await import(new URL("../dist/core.js", import.meta.url));
  if (supportsOfflineInspection !== true) {
    const error = "当前主机构建不支持只读检查，未打开数据目录。请使用配套版本或在独立副本中执行 npm run build。";
    if (!flags.json) throw new Error(error);
    process.exitCode = 1;
    return print({error,build:await localBuild()},flags);
  }
  const core = createCore(
    flags.store,
    async () => { throw new Error("CLI 只读检查模式不执行模型调用。"); },
    async () => [],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: false, inspectionOnly: true }
  );
  try {
    const access = { clientId: "desktop" };
    switch (cmd) {
      case "status": {
        const ov = await core.dispatch("overview", {}, access);
        const plugins = await core.dispatch("plugin.list", {}, access);
        const hooks = await core.dispatch("hook.list", {}, access);
        const adapters = await core.dispatch("adapter.list", {}, access);
        const summary = {
          version: pkg.version,
          edition: ov.edition || (ov.team_dag ? "full" : "community"),
          orchestrator_engine: ov.orchestrator_engine,
          build: ov.build,
          store: flags.store,
          workspaces: ov.workspaces.length,
          sessions: ov.sessions.length,
          workflows: ov.workflows.length,
          agent_defaults: ov.agent_defaults,
          plugins: plugins.items.length,
          hooks: hooks.items.length,
          adapters: adapters.items.length,
        };
        if (flags.json) return print(summary, flags);
        console.log(`My Mate ADE v${pkg.version} [${summary.edition}] (${flags.store})`);
        console.log(`本地构建 ${summary.build.source_fingerprint?.slice(0,12) || "未标记"} · ${summary.build.status}（指定 --url 查询运行主机）`);
        console.log(`DAG 编排引擎: ${ov.orchestrator_engine?.loaded ? `${ov.orchestrator_engine.name} (${ov.orchestrator_engine.protocol}/${ov.orchestrator_engine.transport})` : "未安装（开源 Community 版）"}`);
        console.log(`项目: ${summary.workspaces} | 会话: ${summary.sessions} | 工作流: ${summary.workflows}`);
        console.log(`插件包: ${summary.plugins} | 通知 Hooks: ${summary.hooks} | 扩展适配器: ${summary.adapters}`);
        if (ov.team_dag) {
          console.log(`DAG 默认模型锁定: ${summary.agent_defaults.lock_in_dag ? "开启" : "关闭"} · 已配置 ${Object.keys(summary.agent_defaults.models || {}).length} 个 Agent`);
        }
        console.log(`快速启动: 在项目目录运行 ade up 即可一键打开本地 Web 工作台（加 --e2ee 开启手机扫码连接）`);
        return;
      }
      case "playbooks": {
        const wsArg = rest[0] === "list" ? rest[1] : rest[0];
        return print(await core.dispatch("playbook.list", wsArg ? { workspace_id: wsArg } : {}, access), flags);
      }
      case "mcp":
        return print(await core.dispatch("mcp.list", rest[0] ? { workspace_id: rest[0] } : {}, access), flags);
      case "hooks":
        return print(await core.dispatch("hook.list", {}, access), flags);
      case "adapters":
        return print(await core.dispatch("adapter.list", {}, access), flags);
      case "plugins":
        return print(await core.dispatch("plugin.list", {}, access), flags);
      case "triggers":
        return print(await core.dispatch("trigger.list", {}, access), flags);
      default:
        console.error(`未知命令: ${cmd}（运行 ade --help 查看用法）`);
        process.exit(1);
    }
  } finally {
    core.stop();
  }
}

if (IS_MAIN) {
  main().catch((err) => {
    console.error(err?.message || String(err));
    process.exit(1);
  });
}
