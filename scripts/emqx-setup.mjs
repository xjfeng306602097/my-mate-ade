// Run with Electron so we use exactly the desktop's OS credential store.
// No broker passwords appear in argv, environment variables or stdout.
import { app, safeStorage } from "electron";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { generateConfig, importTables, readConfig } from "../dist/phone/emqx-config.js";

app.setName("My Mate ADE");
const home = process.env.MATE_ADE_HOME ? resolve(process.env.MATE_ADE_HOME) : join(app.getPath("appData"), app.getName());
const root = join(home, "store");
mkdirSync(root, { mode: 0o700, recursive: true });
app.setPath("userData", home);
const active = join(root, "emqx.bin");
const pending = join(root, "emqx.pending.bin");
const [command, host] = process.argv.slice(2);
const abort = (message) => { throw Object.assign(Error(message), { safe: true }); };
const load = () => readConfig(pending, safeStorage) || abort("请先准备私有中继配置。");
const folder = (config) => join(app.getPath("temp"), "ade-import-" + config.room);
function clean(config) {
  for (const name of ["permissions.csv", "accounts.csv"])
    rmSync(join(folder(config), name), { force: true });
}

async function run() {
  await app.whenReady();
  if (!safeStorage.isEncryptionAvailable() || (process.platform === "linux" &&
      safeStorage.getSelectedStorageBackend() === "basic_text")) abort("请先解锁系统凭据服务。");
  if (command === "prepare") {
    if (existsSync(active) || existsSync(pending)) abort("本机已有私有中继配置，未覆盖。");
    const config = generateConfig(host);
    writeFileSync(pending, safeStorage.encryptString(JSON.stringify(config)), { flag: "wx", mode: 0o600 });
    if (load().room !== config.room) abort("本机凭据读写检查失败。");
    console.log("私有配置已加密暂存。");
    return;
  }
  if (command === "disable") {
    if (existsSync(pending) || !readConfig(active, safeStorage)) abort("无法停用，已保留原有配置。");
    renameSync(active, pending);
    console.log("已停用。请重启 ADE。");
    return;
  }
  // A second host on a live room could reject a real phone's challenge.
  if (command === "verify" && existsSync(active) && !app.requestSingleInstanceLock())
    abort("私有中继已启用，请先退出正在运行的 ADE，再做隔离验证。");
  const config = command === "verify" ? readConfig(active, safeStorage) ?? load() : load();
  if (command === "export") {
    const dir = folder(config);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tables = importTables(config);
    for (const name of ["permissions", "accounts"]) {
      const file = join(dir, name + ".csv");
      writeFileSync(file, tables[name], { flag: "wx", mode: 0o600 });
      console.log(file);
    }
    console.log("仅用于专属部署，先拒绝全部，再导入用户名授权，最后导入认证。导入后立即运行 clean。");
    return;
  }
  if (command === "clean") {
    clean(config);
    console.log("已移除临时导入文件。");
    return;
  }
  if (command === "verify" || command === "enable") {
    const { verify } = await import("./verify-emqx.mjs");
    await verify(config);
    if (command === "enable") {
      if (existsSync(active)) abort("已有中继配置，未覆盖。");
      clean(config);
      renameSync(pending, active);
      console.log("已启用。重启桌面端后，扫码远程将同时连接私有中继。");
    }
    return;
  }
  abort("可用命令 prepare <部署域名>、export、clean、verify、enable、disable");
}
run().then(() => app.exit(0), (err) => {
  console.error(err?.safe ? err.message : "操作未完成。请核对部署域名、认证、主题权限和本机密钥服务。");
  app.exit(1);
});
