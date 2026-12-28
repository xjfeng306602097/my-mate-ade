// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { dialog, Menu, nativeImage, Tray } from "electron";
import { APP_VERSION } from "./version.js";

export type TrayStatus = {
  running: number;
  waiting: number;
  mobileOnline: number;
  mobileEnabled: boolean;
};

// The host and its connections live in the main process, independently of any
// renderer. A new window attaches to exactly the same session store and ports.
export class DesktopHost {
  private tray?: Tray;
  constructor(
    private show: () => void,
    private quit: () => void,
    private busy: () => boolean,
    private status?: () => TrayStatus
  ) {}
  private buildMenu() {
    const info = this.status?.();
    const statusLine = info
      ? `运行中 ${info.running} · 待处理 ${info.waiting} · ${info.mobileEnabled ? "在线手机 " + info.mobileOnline : "手机服务未开启"}`
      : "后台服务运行中";
    return {
      tooltip: "My Mate ADE " + APP_VERSION + " · " + statusLine,
      menu: Menu.buildFromTemplate([
        { label: statusLine, enabled: false },
        { type: "separator" },
        { label: "打开 My Mate ADE", click: this.show },
        { type: "separator" },
        { label: "退出并停止服务", click: () => {
          if (this.busy() && dialog.showMessageBoxSync({
            type: "question", title: "My Mate ADE", message: "停止后台服务？",
            detail: "所有运行中的任务和终端将停止，手机会断开连接。",
            buttons: ["继续运行", "退出并停止"], defaultId: 0, cancelId: 0,
          }) !== 1) return;
          this.quit();
        } },
      ]),
    };
  }
  refresh() {
    if (!this.tray) return;
    const { tooltip, menu } = this.buildMenu();
    this.tray.setToolTip(tooltip);
    this.tray.setContextMenu(menu);
  }
  start() {
    if (this.tray) {
      this.refresh();
      return;
    }
    const pixels = Buffer.alloc(32 * 32 * 4);
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
      const dx = Math.max(0, Math.abs(x - 15.5) - 8);
      const dy = Math.max(0, Math.abs(y - 15.5) - 8);
      if (dx * dx + dy * dy > 53) continue;
      const center = Math.abs(x - 15.5);
      const mark = (center >= 7 && center <= 9.5 && y >= 10 && y <= 22)
        || (center <= 9.5 && Math.abs(y + center - 18.5) <= 1.7)
        || (center + Math.abs(y - 9) < 2.8);
      pixels.set(mark ? [255, 255, 255, 255] : [215, 83, 98, 255], (y * 32 + x) * 4);
    }
    const tray = new Tray(
      nativeImage.createFromBitmap(pixels, {
        width: 32,
        height: 32,
        scaleFactor: process.platform === "darwin" ? 2 : 1,
      })
    );
    tray.on("click", this.show);
    this.tray = tray;
    this.refresh();
  }
  stop() {
    this.tray?.destroy();
    this.tray = undefined;
  }
  get active() {
    return !!this.tray;
  }
}
