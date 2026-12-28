// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { app, BrowserWindow, dialog, ipcMain, session, protocol, Menu, safeStorage, shell, nativeImage, Notification } from "electron";
import { captureCandidate } from "./candidate-browser.js";
import { candidateScheme } from "./tournament-visual.js";
import { HtmlViewer, browserLink } from "./html-viewer.js";
import { LivePreview } from "./live-preview.js";
import { fileURLToPath, pathToFileURL } from "node:url";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { createCore } from "./core.js";
import { requireCurrentBuild } from "./install-check.js";
import { PhoneHost } from "./phone/index.js";
import { WebPush } from "./phone/web-push.js";
import { MobileHost } from "./phone/mobile.js";
import { ProtectedDevices, resolveCredentialCodec } from "./phone/devices.js";
import { sendDraft } from "./send-draft.js";
import { ShellGrants } from "./phone/shell-grants.js";
import { installedUpdates, type DesktopUpdates } from "./desktop-updates.js";
import { SettingsDatabase } from "./settings-database.js";
import { hostedService } from "./phone/hosted.js";
import { readConfig } from "./phone/emqx-config.js";
import { detectSystemProxies } from "./agents/discovery.js";
import { DesktopHost } from "./desktop-host.js";
import { linuxLoginItem } from "./linux-autostart.js";
import { projectCheckout, projectRequest, projectBranch } from "./project.js";
import { locateArtifact, locateWorkspaceFile } from "./preview.js";
import { gitRequest } from "./git-operations.js";
import { ProjectAccess, projectMethods } from "./project-access.js";
import { AdeError } from "./agents/index.js";
import { Terminals } from "./terminal.js";
import { resolveUpdateFileInStore } from "./version.js";
import { companionApk } from "./phone/companion-apk.js";

protocol.registerSchemesAsPrivileged([{scheme:candidateScheme,privileges:{
  standard:true,secure:true,supportFetchAPI:true,
}}]);

const assets = fileURLToPath(new URL("../web/", import.meta.url));
const entry = pathToFileURL(path.join(assets, "index.html")).href;
const selfHosted = {
  origin: process.env.MY_MATE_ADE_RELAY_URL?.trim() || "",
  token: process.env.MY_MATE_ADE_RELAY_TOKEN || "",
};
// Only the main process attaches the server-side credential.
delete process.env.MY_MATE_ADE_RELAY_TOKEN;
if (process.env.MATE_ADE_HOME) {
  const home = path.resolve(process.env.MATE_ADE_HOME);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  app.setPath("userData", home);
}
app.setName("My Mate ADE");
app.setAppUserModelId("com.mymate.ade");
let window: BrowserWindow | undefined;
const windows = new Map<BrowserWindow, string>();

function thumbnail(file: { name:string; content:string; mime:string; size:number; encoding:string }) {
  const image = nativeImage.createFromBuffer(Buffer.from(file.content, "base64"));
  if (image.isEmpty()) throw new AdeError(415, "不支持缩略图，请直接打开原图。");
  const { width, height } = image.getSize();
  const ratio = Math.min(1, 440 / Math.max(width,height));
  const small = image.resize({ width: Math.max(1,Math.round(width * ratio)), height: Math.max(1,Math.round(height * ratio)) });
  const data = small.toJPEG(74);
  if (!data.length || data.length > 150 * 1024) throw new AdeError(415, "请直接打开原图。");
  return { name:file.name, mime:"image/jpeg", encoding:"base64", size:data.length, content:data.toString("base64") };
}
let core: ReturnType<typeof createCore> | undefined;
let phone: PhoneHost | undefined;
let mobile: MobileHost | undefined;
let quitting = false;
const access = new ProjectAccess();
let shellGrants: ShellGrants;
let settings: SettingsDatabase | undefined;
let updates: DesktopUpdates | undefined;
const terminals = new Terminals();
const live = new LivePreview();
const htmlViewer = new HtmlViewer();
type Data = Record<string, unknown>;

async function deskRequest(method: string, body: Data, device?: string) {
  const workspace = typeof body.workspace_id === "string" ? body.workspace_id : "";
  const resolveRoot = (id: string = workspace) => {
    if (!core || !id || id !== workspace) throw new AdeError(403, "请选择已授权的项目。");
    if (device !== undefined) access.check(device, id, method);
    if (method==="project.save" && body.conflict!==undefined) core.checkConflict(body.conflict,id,body.path);
    return core.workspaces.resolve(id);
  };
  if (method === "project.access") {
    const root=core!.workspaces.resolve(workspace);
    const checkout=body.with_checkout===true && (device===undefined || access.level(device,workspace)!=="none")
      ? projectCheckout(root,core!.workspaces) : undefined;
    const grant=(id:string)=>{
      const level=access.level(id,workspace);
      return {level,remembered:level!=="none"&&shellGrants.has(id,workspace,level),
        agents:core!.accessSummary("mobile:"+id,workspace,level==="shell")};
    };
    if (device !== undefined) return { ...grant(device), ...(checkout && {checkout}) };
    return { ...(checkout && {checkout}), level: "shell", agents:core!.accessSummary("desktop",workspace,true),
      devices: mobile!.status().devices.map(({ id, name, online }) => ({ id, name, online, ...grant(id) })) };
  }
  if (!projectMethods.has(method)) throw new AdeError(403, "无法执行此操作。");
  if (method === "project.save" || method === "git.request") {
    resolveRoot();
    await core!.waitForSnapshots(workspace);
  }
  if (method === "git.request") {
    resolveRoot();
    const result = await gitRequest(body, resolveRoot, core!.workspaces, path.join(app.getPath("userData"), "store"));
    resolveRoot();
    return result;
  }
  if(method.startsWith("live.")){
    const root=resolveRoot();
    const verify=()=>{
      if(resolveRoot()!==root) throw new AdeError(409,"项目已发生变化。");
    };
    return live.request(method,body,device??"desktop",verify,async (port,detail)=>{
      const target=window;
      if(!target||target.isDestroyed()||!target.isVisible()) throw new AdeError(403,"请先在电脑上打开 ADE，确认本次预览。");
      const source=device?mobile?.status().devices.find(d=>d.id===device)?.name:"本机";
      if(!source) return false;
      const answer=await dialog.showMessageBox(target,{
        type:"question",title:"项目运行预览",message:"允许"+(device?"手机「"+source+"」":"本机")+"预览 127.0.0.1:"+port+"？",
        detail:"项目目录 "+root+"\n仅在确认该端口属于这个项目后允许。预览可以操作页面，页面可能修改应用数据。"+(detail?"\n"+detail:""),
        buttons:["取消","允许本次预览"],defaultId:0,cancelId:0,
      });
      return answer.response===1;
    });
  }
  resolveRoot();
  const nodeWsResolver = {
    resolve(wsId: string, nwId: string) {
      const found = core!.nodeWorkspaces.list().find((i) => i.id === nwId && i.workspace_id === wsId);
      if (!found || !existsSync(found.path)) throw new AdeError(404, "持久调试工作区不存在或已被释放。");
      return found.path;
    },
    onActiveCountChanged(nwId: string, count: number) {
      try { core!.nodeWorkspaces.setActiveProcesses(nwId, count); } catch { /* released */ }
    },
  };
  const result = method.startsWith("terminal.")
    ? await terminals.request(method, body, resolveRoot, nodeWsResolver)
    : await projectRequest(method, body, resolveRoot, core!.workspaces);
  resolveRoot();
  return result;
}

// Only a trusted, local, top-frame Desktop action reaches this handler.
async function authorizeDevice(body: Data, window: BrowserWindow) {
  const { device_id, workspace_id, level } = body;
  if (level !== "none" && level !== "read" && level !== "edit" && level !== "shell")
    throw new AdeError(400, "请选择有效的授权级别。");
  const device = mobile!.status().devices.find((d) => d.id === device_id);
  const project = core!.workspaces.list().find((w) => w.id === workspace_id);
  if (!project || !device || !window) throw new AdeError(409, "请刷新已授权项目和手机列表。");
  const root = core!.workspaces.resolve(project.id);
  let remember = false;
  if (level !== "none") {
    const detail = level === "shell" ? "允许读写文件、控制终端，并允许这台手机确认或记住该项目的 Full access。终端拥有本机当前用户的完整系统权限，能访问项目外的文件并运行任意命令。"
      : level === "edit" ? "允许读取和修改项目中的文件、查看 Git 差异。" : "允许浏览项目文件和 Git 差异。";
    const answer = await dialog.showMessageBox(window, {
      type: "warning", title: "项目访问权限", message: "授权给 " + device.name + "？",
      detail: root + "\n\n" + detail + "\n勾选后，重启桌面服务仍有效。取消勾选将改为仅本次有效。解除配对、移除项目或主动关闭手机服务会清除相应授权。",
      checkboxLabel:"记住这台手机在此项目的「" + ({read:"浏览与对比",edit:"浏览和编辑",shell:"编辑与终端"})[level] + "」权限",
      checkboxChecked:shellGrants.has(device.id,project.id,level),
      buttons: ["取消", "确认授权"], defaultId: 0, cancelId: 0,
    });
    if (answer.response !== 1) return { cancelled: true };
    remember = answer.checkboxChecked;
    if (!mobile!.status().enabled || !mobile!.status().devices.some((d) => d.id === device.id) ||
        core!.workspaces.resolve(project.id) !== root) throw new AdeError(409, "设备或项目已变化，请重试。");
  }
  shellGrants.set(device.id, project.id, remember, level);
  access.set(device.id, project.id, level);
  if (level !== "shell") {
    live.close(device.id,project.id);
    core!.clearTeamGrants("mobile:"+device.id,project.id);
    core!.trust.revokeClient("mobile:" + device.id, project.id);
  }
  return { ok: true, remembered: remember };
}
const hostBusy = () => !!(core?.hasRunning() || terminals.hasRunning() || phone?.status().enabled || mobile?.status().enabled);
function showWindow() {
  if (quitting || !core || !mobile) return;
  if (!window || window.isDestroyed()) return createWindow();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}
const host = new DesktopHost(showWindow, () => { quitting = true; app.quit(); }, hostBusy, () => {
  const m = mobile?.status();
  const running = core?.hasRunning() ? 1 : 0;
  const waiting = [...previousAlerts.values()].filter(v => v && v !== "任务已完成").length;
  return {
    running,
    waiting,
    mobileEnabled: Boolean(m?.enabled),
    mobileOnline: (m?.devices || []).filter(d => d.online).length,
  };
});
const login={path:process.execPath,args:["--background"]};
const canLogin=()=>(process.platform==="win32"||process.platform==="darwin"||process.platform==="linux")&&app.isPackaged&&!process.env.MATE_ADE_HOME;
const previousAlerts=new Map<string,string>();
let pendingOpen="";
function alertTask(id:string,completedReply=false) {
  if(!core||!settings?.enabled("desktopAlerts")||!Notification.isSupported()) return;
  const {phase,status,archived,approval,queued,queuePaused}=core.taskStatus(id);
  const message=approval?"有工具等待授权":phase==="awaiting_review"?"有节点等待审核":
    phase==="ready"?"协作已交付，等待验收":phase==="planned"||status==="review_ready"?"计划等待确认":
    queuePaused?"消息队列已暂停，请核对后继续":
    status==="failed"||phase==="needs_fix"?"有任务需要处理":
    status==="paused"||status==="interrupted"?"有任务等待恢复":
    status==="completed"||phase==="accepted"||(!phase&&status==="idle"&&!queued)?"任务已完成":"";
  const prior=previousAlerts.get(id);
  previousAlerts.set(id,message);
  if(previousAlerts.size>500) previousAlerts.delete(previousAlerts.keys().next().value!);
  if(!message||(!completedReply&&prior===message)||archived||BrowserWindow.getFocusedWindow()) return;
  if(message==="任务已完成" ? !settings.enabled("finished")||(!completedReply&&status==="idle") : !settings.enabled("attention")) return;
  const notice=new Notification({title:"My Mate ADE",body:message});
  notice.on("click",()=>{
    pendingOpen=id;
    showWindow();
    if(window&&!window.webContents.isLoading()) window.webContents.send("ade:session-update",{openPending:true});
  });
  notice.show();
}
function runInBackground() {
  try {
    host.start();
    return true;
  } catch {
    dialog.showErrorBox("My Mate ADE", "无法创建系统托盘，工作台会保持打开。");
    return false;
  }
}

function createWindow(project = "") {
  const window = new BrowserWindow({
    title: "My Mate ADE",
    width: 1330,
    height: 870,
    minWidth: 810,
    minHeight: 585,
    backgroundColor: "#ffffff",
    show: false,
    autoHideMenuBar: true,
    ...(process.platform === "win32"
      ? {
          titleBarStyle: "hidden",
          titleBarOverlay: {
            color: "#ffffff",
            symbolColor: "#333540",
            height: 45,
          },
        }
      : {}),
    webPreferences: {
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      nodeIntegration: false,
      sandbox: true,
      contextIsolation: true,
      webSecurity: true,
      webviewTag: false,
    },
  });
  windows.set(window, project);
  focusWindow(window);
  window.on("focus", () => focusWindow(window));
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-prevent-unload", (event) => {
    if (!window) return;
    const choice = dialog.showMessageBoxSync(window, {
      type: "warning", title: "My Mate ADE", message: "项目文件还有未保存的修改。",
      detail: "退出或刷新会丢失草稿。正在保存时，请等待保存结果。",
      buttons: ["继续编辑", "放弃草稿并离开"], defaultId: 0, cancelId: 0,
    });
    // Electron's preventDefault overrides the renderer's unload veto.
    if (choice === 1) event.preventDefault();
    else quitting = false;
  });
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.webContents.on("before-input-event", (e, input) => {
    if (input.type !== "keyDown" || app.isPackaged) return;
    const accel = process.platform === "darwin" ? input.meta : input.control;
    if (input.key === "F12" || (accel && input.shift && input.code === "KeyI")) {
      e.preventDefault();
      window?.webContents.toggleDevTools();
    } else if (accel && input.code === "KeyR") {
      e.preventDefault();
      window?.webContents.reloadIgnoringCache();
    }
  });
  window.once("ready-to-show", () => window?.show());
  window.on("close", (event) => {
    if (quitting || !core || windows.size > 1) return;
    if (host.active || !hostBusy()) return;
    const answer = dialog.showMessageBoxSync(window, {
      type: "question",
      title: "退出 My Mate ADE",
      message: "退出会中断正在运行的任务并断开手机连接。",
      buttons: ["关闭窗口，后台运行", "退出", "取消"],
      cancelId: 2,
      defaultId: 0,
    });
    if (answer === 1) quitting = true;
    else if (answer !== 0 || !runInBackground()) event.preventDefault();
  });
  window.on("closed", () => {
    windows.delete(window);
    focusWindow(windows.keys().next().value);
  });
  void window.loadURL(entry);
}
function focusWindow(target?: BrowserWindow) { window = target; }

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", (_e, args) => {
    if (args.includes("--background")) runInBackground();
    else showWindow();
  });
  app.on("activate", showWindow);
  app.on("before-quit", () => { quitting = true; });
  app.on("window-all-closed", () => { if (!host.active && process.platform !== "darwin") app.quit(); });
  app.on("quit", () => updates?.close());
  app.on("will-quit", () => {
    quitting = true;
    host.stop();
    htmlViewer.close();
    live.close();
    terminals.stopAll();
    access.clear();
    core?.stop();
    void phone?.stop();
    void mobile?.close();
    settings?.close();
  });
  void app
    .whenReady()
    .then(async () => {
      try { await requireCurrentBuild(); }
      catch (error) {
        dialog.showErrorBox("版本或资源不一致",error instanceof Error ? error.message : "请使用完整安装包。");
        app.exit(1);
        return;
      }
      if (process.platform === "darwin") {
        Menu.setApplicationMenu(
          Menu.buildFromTemplate([{ role: "appMenu" }, { role: "editMenu" }, { role: "windowMenu" }])
        );
      } else {
        Menu.setApplicationMenu(null);
      }
      session.defaultSession.setPermissionRequestHandler((_c, _p, cb) => cb(false));
      session.defaultSession.setPermissionCheckHandler(() => false);
      const detect = () =>
        Promise.race([
          detectSystemProxies((url) => session.defaultSession.resolveProxy(url)),
          new Promise<void>((done) => setTimeout(done, 2500)),
        ]);
      await detect();
      const store = path.join(app.getPath("userData"), "store");
      try {
        settings = new SettingsDatabase(store);
      } catch {
        dialog.showErrorBox("无法打开配置数据库","请检查桌面数据目录权限、磁盘空间和 ADE 版本。已保留原有配置，请勿删除 settings.sqlite。");
        app.exit(1);
        return;
      }
      const config = settings;
      updates = installedUpdates(store, app.isPackaged, enabled=>config.automaticUpdates(enabled));
      core = createCore(store,undefined,undefined,undefined,undefined,config);
      phone = new PhoneHost({ assets, dispatch: (method, body, deviceId) => core!.dispatch(method, body, {
        clientId: "browser:" + deviceId,
        thumbnail,
        checkRead: () => { throw new AdeError(403, "请使用授权的 Android 客户端浏览项目文件。"); },
      }) });
      const vaultDir = path.join(app.getPath("userData"), "store");
      const resolvedVault = resolveCredentialCodec(vaultDir, safeStorage, {
        passphrase: process.env.MY_MATE_ADE_VAULT_PASSPHRASE,
      });
      if (resolvedVault.source === "unavailable" && resolvedVault.diagnostic) {
        console.warn(resolvedVault.diagnostic);
      }
      const vaultCodec = resolvedVault.codec;
      const devices = new ProtectedDevices(vaultDir, vaultCodec);
      shellGrants = new ShellGrants(store, vaultCodec, config);
      const confirmTeamTest = async (owner:BrowserWindow | null | undefined, key:string, command:string, device?:string) => {
        if (!owner || owner.isDestroyed() || !owner.isVisible() || !core) return false;
        if (device && access.level(device,key)!=="shell") return false;
        const answer = await dialog.showMessageBox(owner, {
          type: "warning", title: "My Mate ADE", message: "允许在此项目运行一次 " + command + "？",
          detail: (device ? "来自已配对手机的协作请求。\n" : "") + core.workspaces.resolve(key) +
            "\n测试及项目配置可能已经被修改。它们将以本机用户身份执行，可读写项目外文件并访问网络。仅在信任当前项目时允许。",
          buttons: ["取消", "运行本次测试"], defaultId: 0, cancelId: 0,
        });
        return answer.response === 1 && (!device || access.level(device,key)==="shell");
      };
      let emqx;
      if (!selfHosted.origin && !selfHosted.token) {
        try {
          emqx = readConfig(path.join(app.getPath("userData"), "store", "emqx.bin"), vaultCodec);
        } catch {
          console.warn("无法读取私有中继配置，保留其他连接方式。");
        }
      }
      const exeDir = path.dirname(process.execPath);
      const findLocalApk = companionApk(fileURLToPath(new URL("../", import.meta.url)), [exeDir, path.join(exeDir, "dist")]);
      mobile = new MobileHost({
        emqx,
        apkFile: findLocalApk,
        relay: selfHosted.origin || selfHosted.token
          ? selfHosted
          : hostedService(devices, (url) => session.defaultSession.resolveProxy(url), undefined, undefined, store),
        store: devices,
        push:{service:new WebPush(store,vaultCodec),taskStatus:core.taskStatus},
        onRevoke: (device) => {
          access.removeDevice(device);
          live.close(device);
          core!.clearTeamGrants("mobile:"+device);
          // The registry has already removed this identity. Always finish disconnecting its live socket.
          try {
            shellGrants.revokeDevice(device);
            core!.trust.revokeClient("mobile:" + device);
          } catch { console.warn("已撤销配对，无法清理该设备的旧权限记录。"); }
        },
        guardTransfer: (method, body, device) => {
          if (method === "artifact.preview") return core!.previewGuard(body).check;
          if (method === "attachment.preview") return core!.attachmentGuard(body).check;
          const id = typeof body.workspace_id === "string" ? body.workspace_id : "";
          return () => {
            access.check(device, id, method);
            core!.workspaces.resolve(id);
          };
        },
        checkRead: (device, key) => access.check(device, key, "project.list"),
        dispatch: (method, body, device) => projectMethods.has(method)
          ? deskRequest(method, body, device) : core!.dispatch(method, body, {
            checkRead: (key) => access.check(device, key, "project.list"),
            canElevate: (key) => access.level(device, key) === "shell",
            projectLevel: (key) => {
              const level = access.level(device, key);
              return { level, remembered: level !== "none" && Boolean(shellGrants?.has(device, key, level)) };
            },
            confirmTeamTest: (key,command) => confirmTeamTest(window,key,command,device),
            clientId: "mobile:" + device,
            thumbnail,
            confirmFull: async () => body.confirm_full === true && (body.remember_full === true ? "remember" : true),
          }),
      });
      shellGrants.restore(mobile.status().devices.map(d => d.id), core.workspaces.list().map(w => w.id),
        (device, workspace, level) => access.set(device, workspace, level));
      await mobile.resume();
      core.subscribe((event) => {
        if("done" in event || "permissionsChanged" in event) {
          if("deleted" in event&&event.deleted) previousAlerts.delete(event.id);
          else {try { alertTask(event.id,"replyCompleted" in event&&!!event.replyCompleted); } catch { /* Notifications never block a live update. */ }}
        }
        for (const window of windows.keys()) if (
          !window.isDestroyed() &&
          !window.webContents.isDestroyed() &&
          window.webContents.getURL() === entry
        )
          window.webContents.send("ade:session-update", event);
        phone?.publish(event);
        mobile?.publish(event);
        host.refresh();
      });
      ipcMain.handle("ade:request", async (event, method: string, body: Record<string, unknown> = {}) => {
        const window = BrowserWindow.fromWebContents(event.sender);
        if (
          !window || !windows.has(window) ||
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame ||
          event.senderFrame.url !== entry ||
          !core ||
          !mobile ||
          !phone
        )
          return { error: "请重新打开工作台。" };
        try {
          if (projectMethods.has(method)) return { data: await deskRequest(method, body) };
          switch (method) {
            case "host.pending": {
              const id=pendingOpen;
              pendingOpen="";
              return {data:id};
            }
            case "host.login": {
              if (!canLogin()) return {data:{supported:false}};
              if (process.platform === "linux") {
                const xdg = linuxLoginItem(login.path, login.args);
                if (typeof body.enabled === "boolean") {
                  if (!window.isFocused()) throw new AdeError(403, "请在当前桌面窗口修改登录设置。");
                  xdg.setEnabled(body.enabled);
                }
                return { data: { supported: true, enabled: xdg.isEnabled() } };
              }
              if(typeof body.enabled==="boolean"){
                if(!window.isFocused()) throw new AdeError(403,"请在当前桌面窗口修改登录设置。");
                app.setLoginItemSettings({...login,openAtLogin:body.enabled,name:"MyMateADEBackground"});
              }
              return {data:{supported:true,enabled:app.getLoginItemSettings(login).openAtLogin}};
            }
            case "preferences.init":
              return { data:config.preferences(body.legacy) };
            case "draft.pending":
              return { data:sendDraft(vaultCodec, body) };
            case "preferences.update":
              return { data:config.preferences(undefined,body.patch) };
            case "appearance.theme": {
              if (process.platform === "win32") window.setTitleBarOverlay(body.theme === "dark"
                ? { color: "#191a1e", symbolColor: "#ededf3" } : { color: "#ffffff", symbolColor: "#333540" });
              return { data: true };
            }
            case "browser.open": {
              const url = browserLink(body.url);
              if (!url || !window.isFocused() || !window.isVisible()) return { error: "请在桌面工作台中核对网址。" };
              const choice = await dialog.showMessageBox(window, {
                type: "question", title: "My Mate ADE", message: "在浏览器访问 " + url.host + "？",
                detail: url.href, buttons: ["取消", "打开网页"], defaultId: 0, cancelId: 0,
              });
              if (choice.response !== 1) return { data: false };
              await shell.openExternal(url.href);
              return { data: true };
            }
            case "html.open": {
              if (!window.isFocused() || !window.isVisible()) return { error: "请在桌面工作台中打开预览。" };
              if (typeof body.content !== "string" || Buffer.byteLength(body.content) > 1024 * 1024)
                return { error: "HTML 内容无效或超过 1 MiB。" };
              const answer = await dialog.showMessageBox(window, {
                type: "question", title: "My Mate ADE", message: "在系统浏览器打开 HTML？",
                detail: "将运行页面中的内联脚本。请只打开可信内容。此单文件预览限制加载外部资源，临时本机地址 10 分钟后失效。",
                buttons: ["取消", "打开浏览器"], defaultId: 0, cancelId: 0,
              });
              if (answer.response !== 1) return { data: false };
              try {
                await htmlViewer.open(body.content, (url) => shell.openExternal(url));
                return { data: true };
              } catch { return { error: "无法打开预览。请检查默认浏览器，或稍后再试。" }; }
            }
            case "project.grant":
              return { data: await authorizeDevice(body, window) };
            case "project.forgetDeviceFull": {
              const id=String(body.device_id || "");
              if(!mobile.status().devices.some(d=>d.id===id)) throw new AdeError(404,"请先核对配对设备。");
              core.workspaces.resolve(body.workspace_id);
              return {data:await core.dispatch("harness.forgetFull",body,{clientId:"mobile:"+id})};
            }
            case "host.background":
              if (runInBackground()) {
                window.close();
                return { data: true };
              }
              return { data: false };
            case "workspace.list":
              return { data: core.workspaces.list() };
            case "workspace.initial":
              return { data: windows.get(window) || "" };
            case "file.reveal": {
              if (!window.isVisible()) return { error: "请在桌面工作台中打开文件位置。" };
              let target: string;
              if (typeof body.workspace_id === "string" && body.workspace_id && body.id === undefined) {
                const key = body.workspace_id;
                const root = core.workspaces.resolve(key);
                target = await locateWorkspaceFile(root, body.path);
                if (core.workspaces.resolve(key) !== root) throw new AdeError(409, "目录已变化。");
              } else {
                const { root, text, check } = core.previewGuard(body);
                target = await locateArtifact(root, text, body.path);
                check();
              }
              shell.showItemInFolder(target);
              return { data: { path: target } };
            }
            case "update.automatic": {
              if (!updates) throw new AdeError(409, "更新服务尚未启动。");
              if (body.enabled === undefined) return {data:updates.status()};
              if (typeof body.enabled !== "boolean" || !window.isFocused() || !window.isVisible())
                throw new AdeError(403, "请在本机窗口确认自动更新。");
              if (body.enabled && updates.status().supported && !updates.status().enabled) {
                const choice = await dialog.showMessageBox(window, {
                  type:"question", title:"My Mate ADE", message:"允许自动下载并在退出后安装签名稳定版？",
                  detail:"将定期访问 GitHub 检查稳定版，只安装同一发布者的签名安装包。应用不会主动退出。可在设置中关闭并取消待安装的更新。",
                  buttons:["取消","开启自动更新"], defaultId:0, cancelId:0,
                });
                if (choice.response !== 1) return {data:updates.status()};
              }
              return {data:updates.configure(body.enabled)};
            }
            case "update.reveal": {
              if (!window.isVisible()) return { error: "请在桌面工作台中打开更新包位置。" };
              const target = resolveUpdateFileInStore(store, String(body.path || ""));
              shell.showItemInFolder(target);
              return { data: { path: target } };
            }
            case "workspace.open": {
              const key = String(body.workspace_id || "");
              const root = core.workspaces.resolve(key);
              if (body.target === "path") return { data: { value:root } };
              if (body.target === "branch") {
                const value = await projectBranch(root, core.workspaces);
                if (core.workspaces.resolve(key) !== root) throw new AdeError(409, "目录已变化。");
                return { data: { value } };
              }
              if (body.target === "window") createWindow(key);
              else if (body.target === "folder") {
                if (await shell.openPath(root)) throw new AdeError(409, "文件管理器无法打开该目录。");
              } else throw new AdeError(400, "无效的项目操作。");
              return { data: {} };
            }
            case "workspace.remove":
              core.workspaces.remove(body.id);
              await core.environments.revoke(String(body.id));
              terminals.stop(String(body.id));
              access.removeWorkspace(String(body.id));
              live.close(undefined,String(body.id));
              shellGrants.revokeWorkspace(String(body.id));
              core.trust.revokeWorkspace(String(body.id));
              core.artifacts.removeWorkspace(String(body.id));
              return { data: core.workspaces.list() };
            case "workspace.add": {
              const folder = body.name;
              if (folder !== undefined && typeof folder !== "string") return { error: "请填写项目目录名。" };
              const chosen = await dialog.showOpenDialog(window, {
                title: folder === undefined ? "选择并授权项目目录" : "选择新目录的上级文件夹",
                buttonLabel: folder === undefined ? "使用此目录" : "在此处新建",
                properties: ["openDirectory", "createDirectory"],
              });
              if (chosen.canceled || chosen.filePaths.length !== 1) return { data: null };
              return { data: core.workspaces.add(chosen.filePaths[0], folder) };
            }
            case "scan":
              await detect();
              await core.scan();
              return { data: await core.dispatch("overview") };
            case "phone.status":
              return { data: { ...phone.status(), mobile: mobile.status() } };
            case "phone.mobileStart":
              return {
                data: await mobile.start(
                  body.mode as "lan" | "quick" | "custom" | "relay",
                  String(body.origin ?? "")
                ),
              };
            case "phone.mobileStop":
              for (const d of mobile.status().devices) live.close(d.id);
              access.clear();
              await mobile.stop();
              shellGrants.clear();
              for (const device of mobile.status().devices) {
                core.clearTeamGrants("mobile:"+device.id);
                core.trust.revokeClient("mobile:" + device.id);
              }
              return { data: { ok: true } };
            case "phone.mobileIssue":
              return { data: mobile.issue(body.allowLocal === true) };
            case "phone.mobileRevoke":
              mobile.revoke(String(body.id));
              return { data: { ok: true } };
            case "phone.start":
              return { data: await phone.start(String(body.origin || "").trim()) };
            case "phone.stop":
              await phone.stop();
              return { data: phone.status() };
            case "phone.issue":
              return { data: phone.issue() };
            case "phone.revoke":
              phone.revoke(String(body.id));
              return { data: phone.status() };
            default:
              return { data: await core.dispatch(method, body, {
                clientId: "desktop",
                thumbnail,
                confirmGenerated: async file => {
                  if (window.isDestroyed() || !window.isFocused() || !window.isVisible()) return false;
                  const answer = await dialog.showMessageBox(window, {
                    type: "question", title: "预览产出物", message: "查看项目目录外的这张图片？",
                    detail: file + "\n只读取这张图片，不授权访问其他文件。",
                    buttons:["取消", "打开图片"], defaultId:0, cancelId:0,
                  });
                  return answer.response === 1;
                },
                canElevate: () => true,
                projectLevel: () => ({ level: "shell", remembered: true }),
                visual: {
                  capture:captureCandidate,
                  confirm:async (key,count,entry)=>{
                    if (window.isDestroyed() || !window.isVisible() || !window.isFocused() || !core) return false;
                    const root=core.workspaces.resolve(key);
                    const answer=await dialog.showMessageBox(window,{
                      type:"question",title:"竞速方案验收",message:"在隔离窗口打开 "+count+" 份候选页面？",
                      detail:root+"\n"+entry+"\n将执行静态快照中的页面脚本，阻止外部资源和弹窗。"+
                        "分别检查三种窗口尺寸，截图仅返回本机对比页，不会发送给 Agent。",buttons:["取消","开始验收"],defaultId:0,cancelId:0,
                    });
                    return answer.response===1 && !window.isDestroyed() && !!core && core.workspaces.resolve(key)===root;
                  },
                },
                confirmEnvironment: async (key,details) => {
                  if (window.isDestroyed() || !window.isVisible() || !window.isFocused() || !core) return false;
                  const root=core.workspaces.resolve(key);
                  const answer=await dialog.showMessageBox(window,{
                    type:"warning",title:"工作树环境",message:"允许在独立工作树运行这些项目脚本？",
                    detail:root+"\n"+details,buttons:["取消","仅本次运行"],defaultId:0,cancelId:0,
                  });
                  return answer.response===1 && !window.isDestroyed() && !!core && root===core.workspaces.resolve(key);
                },
                confirmTeamTest: (key,command) => confirmTeamTest(window,key,command),
                confirmFull: async (key, provider, team) => {
                  if (!window?.isVisible() || !window.isFocused() || !core) return false;
                  const answer = await dialog.showMessageBox(window, {
                    type: "warning", title: "My Mate ADE", message: "允许 Full access？",
                    detail: `${provider} · ${core.workspaces.resolve(key)}\n` +
                      (team ? "本次协作中的 Codex、Claude 和 Antigravity 实施任务（含改派和返工）将继承完全访问。规划、排查与验收保持只读。\n" : "") +
                      "Agent 可能修改项目外文件、执行命令和访问网络。记住后，此设备在该项目使用该主 Agent 时会默认完全访问，重启后仍生效。切换到其他工作模式即可撤销。",
                    buttons: ["取消", "仅本轮允许", "记住此项目"], defaultId: 0, cancelId: 0,
                  });
                  return answer.response === 2 ? "remember" : answer.response === 1;
                },
              }) };
          }
        } catch (err) {
          const failure = err as { message?: string; status?: number; code?: string };
          return {
            ...(failure.status && failure.status < 500 ? { status: failure.status } : {}),
            error:
              failure.code === "EADDRINUSE"
                ? "连接端口已被占用，请先关闭其他 ADE 实例。"
                : failure.status && failure.status < 500
                  ? failure.message
                  : "操作失败，请检查本机环境后重试。",
          };
        }
      });
      if (!process.argv.includes("--background") || !runInBackground()) createWindow();
      updates.start(config.automaticUpdates());
    })
    .catch(() => {
      dialog.showErrorBox("My Mate ADE", "无法启动，请检查本机数据目录权限。");
      app.exit(1);
    });
}
