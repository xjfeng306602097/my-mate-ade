// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { execFile, spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  APP_VERSION, checkLatestRelease, compareSemver, downloadAndVerifyRelease,
  getReleaseArtifactTargets, resolveUpdateFileInStore,
  type UpdateCheckResult, type VerifiedUpdateDownload,
} from "./version.js";

type Hooks = {
  check: () => Promise<UpdateCheckResult>;
  download: typeof downloadAndVerifyRelease;
  verify: (file: VerifiedUpdateDownload) => Promise<void>;
  installOnExit: (file: VerifiedUpdateDownload) => void;
  save: (enabled: boolean) => void;
};
const interval = 12 * 60 * 60 * 1000;

// Only the main process can create a plan. A renderer never supplies a URL,
// publisher, version, file path, process id or installer argument.
export class DesktopUpdates {
  private timer?: NodeJS.Timeout;
  private generation = 0;
  private checking = false;
  private ready?: VerifiedUpdateDownload;
  private message = "默认关闭。开启后每 12 小时检查一次稳定版。";
  private enabled = false;
  private closed = false;
  constructor(private readonly store: string, private readonly disabledReason: string, private readonly hooks: Hooks) {}

  status() {
    return {supported: !this.disabledReason, enabled:this.enabled, checking:this.checking,
      pending:this.ready?.version, message:this.disabledReason || this.message};
  }
  start(enabled: boolean) {
    if (enabled && !this.disabledReason && !this.closed) this.schedule(15_000);
  }
  private schedule(delay: number) {
    this.enabled = true;
    this.message = "将自动检查稳定版。安装前会再次核对签名和文件，后台运行期间不会退出。";
    this.timer = setTimeout(() => void this.checkNow(), delay);
    this.timer.unref();
  }
  configure(enabled: boolean) {
    if (this.disabledReason || this.closed || this.enabled === enabled) return this.status();
    this.hooks.save(enabled);
    this.generation++;
    clearTimeout(this.timer);
    this.ready = undefined;
    this.checking = false;
    this.enabled = false;
    this.message = "已关闭，退出时不会安装更新。";
    if (enabled) this.schedule(0);
    return this.status();
  }
  async checkNow() {
    if (!this.enabled || this.closed || this.checking) return this.status();
    const generation = this.generation;
    const active = () => !this.closed && this.generation === generation && this.enabled;
    this.checking = true;
    this.ready = undefined;
    this.message = "正在检查稳定版…";
    clearTimeout(this.timer);
    try {
      const release = await this.hooks.check();
      if (!active()) return this.status();
      if (release.status !== "update_available") {
        this.message = release.message;
      } else {
        const version = release.latest;
        if (!release.has_update || release.prerelease || release.channel !== "stable" ||
            !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version) || compareSemver(version, APP_VERSION) <= 0) {
          throw Error("Unexpected version");
        }
        const filename = getReleaseArtifactTargets(version).find(item=>item.id === "windows-x64-setup")!.filename;
        const assets = release.downloads?.available_assets;
        if (!assets?.includes(filename) || !assets.includes("SHA256SUMS.txt")) throw Error("Missing release files");
        this.message = "正在下载并核对 v" + version + " 的签名及 SHA-256…";
        const file = await this.hooks.download({storeDir:this.store, repo:release.repo, filename, version});
        if (!active()) return this.status();
        const expected = resolve(this.store,"updates","v"+version,filename);
        if (!file.verified || file.version !== version || file.filename !== filename || !/^[a-f0-9]{64}$/i.test(file.sha256) ||
            resolve(file.path) !== expected || resolveUpdateFileInStore(this.store,file.path) !== realpathSync(expected) ||
            lstatSync(expected).nlink !== 1) throw Error("Unexpected installer");
        for (const path of [expected,dirname(expected),dirname(dirname(expected))]) {
          if (lstatSync(path).isSymbolicLink()) throw Error("Update path is a link");
        }
        await this.hooks.verify(file);
        if (active()) {
          this.ready = file;
          this.message = "v" + version + " 已通过同一发布者签名及 SHA-256 校验。下次正常退出后安装，关闭此开关可取消。";
        }
      }
    } catch {
      if (active()) this.message = "无法获取或验证同一发布者的稳定版。保留当前版本，稍后重试。";
    } finally {
      if (active()) {
        this.checking = false;
        this.timer = setTimeout(() => void this.checkNow(), interval);
        this.timer.unref();
      }
    }
    return this.status();
  }
  // Called only on Electron quit. No timer can request shutdown or restart.
  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    if (this.enabled && this.ready) {
      try { this.hooks.installOnExit(this.ready); } catch { /* Keep the current installation. */ }
    }
  }
}

// The UI process exits before Setup can touch its installation. Verify again
// after waiting and keep the installer open without write/delete sharing until
// Setup exits. The installer's own idle guard and rollback also remain in force.
export const windowsUpdateCommand = String.raw`
$ErrorActionPreference = 'Stop'
$root = $env:ADE_UPDATE_TARGET
$setup = $env:ADE_UPDATE_SETUP
if ($env:ADE_UPDATE_APPLY -eq 'yes') {
  $parentProcess = Get-Process -Id ([int]$env:ADE_UPDATE_PARENT) -ErrorAction SilentlyContinue
  if ($parentProcess -and !$parentProcess.WaitForExit(120000)) { exit 3 }
}
function Get-TrustedPublisher([string]$file) {
  $entry = Get-Item -LiteralPath $file
  if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
  $sig = Get-AuthenticodeSignature -LiteralPath $file
  if ($sig.Status -ne 'Valid' -or !$sig.TimeStamperCertificate -or !$sig.SignerCertificate) { throw 'signature' }
  return [Convert]::ToBase64String($sig.SignerCertificate.RawData)
}
if ((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
if (Test-Path -LiteralPath (Join-Path $root 'resources\app\hosted-relay.local.json')) { throw 'personal' }
$trusted = Get-TrustedPublisher (Join-Path $root 'My Mate ADE.exe')
if ($trusted -cne (Get-TrustedPublisher (Join-Path $root 'ade.exe'))) { throw 'publisher' }
$installed = (Get-Content -LiteralPath (Join-Path $root 'resources\app\package.json') -Raw -Encoding UTF8 | ConvertFrom-Json)
if ($installed.name -cne 'my-mate-ade' -or $installed.private -isnot [bool] -or $installed.private -or
    !(Test-Path -LiteralPath (Join-Path $root 'Uninstall My Mate ADE.exe') -PathType Leaf) -or
    $installed.version -cne $env:ADE_UPDATE_CURRENT -or
    [version]$installed.version -ge [version]$env:ADE_UPDATE_VERSION) { throw 'installation changed' }
$lock = [IO.File]::Open($setup,'Open','Read','Read')
try {
  if ($trusted -cne (Get-TrustedPublisher $setup)) { throw 'publisher' }
  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $setup).Hash -ne $env:ADE_UPDATE_DIGEST) { throw 'digest' }
  $metadata = [Reflection.AssemblyName]::GetAssemblyName($setup)
  if ($metadata.Name -cne 'My-Mate-ADE-Windows-x64-Setup' -or $metadata.Version.ToString() -ne ($env:ADE_UPDATE_VERSION + '.0')) { throw 'identity' }
  if ($env:ADE_UPDATE_APPLY -eq 'yes') {
    $parameters = '/S /NOLAUNCH /NOSHORTCUT /D="' + $root + '"'
    $installer = Start-Process -FilePath $setup -WindowStyle Hidden -ArgumentList $parameters -PassThru -Wait
    if ($installer.ExitCode -ne 0) { throw 'install' }
  }
} finally { $lock.Dispose() }
`;

export function publicInstall(base: string) {
  const resources = join(base,"resources","app");
  try {
    const pkg = JSON.parse(readFileSync(join(resources,"package.json"),"utf8"));
    return pkg.name === "my-mate-ade" && pkg.version === APP_VERSION && pkg.private === false &&
      lstatSync(join(base,"Uninstall My Mate ADE.exe")).isFile() &&
      !existsSync(join(resources,"hosted-relay.local.json"));
  } catch { return false; }
}

export function installedUpdates(store: string, packaged: boolean, save: Hooks["save"]) {
  const base = dirname(process.execPath);
  const installed = packaged && process.platform === "win32" && process.arch === "x64" &&
    publicInstall(base);
  const ps = join(process.env.SystemRoot || "C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
  const args = ["-NoLogo","-NonInteractive","-NoProfile","-Command",windowsUpdateCommand];
  const options = (file: VerifiedUpdateDownload, apply: boolean) => ({
    windowsHide:true, cwd:store, env:{
      SystemRoot:process.env.SystemRoot, TEMP:process.env.TEMP, TMP:process.env.TMP, USERPROFILE:process.env.USERPROFILE,
      LOCALAPPDATA:process.env.LOCALAPPDATA, APPDATA:process.env.APPDATA, ProgramData:process.env.ProgramData,
      ProgramFiles:process.env.ProgramFiles, PATH:join(process.env.SystemRoot || "C:\\Windows","System32"),
      PSModulePath:join(dirname(ps),"Modules"),
      ADE_UPDATE_PARENT:String(process.pid), ADE_UPDATE_SETUP:file.path, ADE_UPDATE_TARGET:base,
      ADE_UPDATE_CURRENT:APP_VERSION, ADE_UPDATE_VERSION:file.version, ADE_UPDATE_DIGEST:file.sha256, ADE_UPDATE_APPLY:apply ? "yes" : "no",
    }
  });
  return new DesktopUpdates(store, installed ? "" : "自动安装适用于签名的 Windows x64 标准安装版。当前版本可手动检查和下载更新。", {
    check:()=>checkLatestRelease(), download:downloadAndVerifyRelease, save,
    verify:async file=>{ await promisify(execFile)(ps,args,{...options(file,false),timeout:90_000}); },
    installOnExit:file=>{
      const helper=spawn(ps,args,{...options(file,true),detached:true,stdio:"ignore"});
      helper.on("error",()=>{}); helper.unref();
    },
  });
}
