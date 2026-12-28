// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Standard XDG autostart desktop entry manager for Linux desktops (~/.config/autostart/my-mate-ade.desktop).
 */
export function linuxLoginItem(
  execPath: string,
  args: readonly string[] = ["--background"],
  env: NodeJS.ProcessEnv = process.env
) {
  const configBase = (env.XDG_CONFIG_HOME || "").trim() || join(homedir(), ".config");
  const autostartDir = join(configBase, "autostart");
  const entryFile = join(autostartDir, "my-mate-ade.desktop");
  const quote = (value: string) =>
    /[\s"'\\$`]/.test(value) ? `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : value;
  return {
    file: entryFile,
    isEnabled(): boolean {
      return existsSync(entryFile);
    },
    setEnabled(enabled: boolean): boolean {
      if (!enabled) {
        rmSync(entryFile, { force: true });
        return false;
      }
      mkdirSync(autostartDir, { recursive: true, mode: 0o700 });
      const execLine = [execPath, ...args].map(quote).join(" ");
      const content = [
        "[Desktop Entry]",
        "Type=Application",
        "Version=1.0",
        "Name=My Mate ADE",
        "Comment=My Mate ADE background host",
        `Exec=${execLine}`,
        "Terminal=false",
        "X-GNOME-Autostart-enabled=true",
        "",
      ].join("\n");
      writeFileSync(entryFile, content, { mode: 0o600 });
      return true;
    },
  };
}
