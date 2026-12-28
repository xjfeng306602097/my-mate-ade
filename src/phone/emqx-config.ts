// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";

// A private broker has one desktop account, a pairing-only topic and a
// separate pair of directional topics for each provisioned phone.
export const phoneSlots = Array.from({ length: 24 }, (_, i) => "p" + String(i).padStart(2, "0"));
const slots = ["host", "join", ...phoneSlots];
const broker = /^wss:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+emqxsl\.(?:cn|com):8084\/mqtt$/;
export type EmqxConfig = { room: string; url: string; passwords: Record<string, string> };

function checked(value: EmqxConfig) {
  if (typeof value?.url !== "string" || value.url.length > 269 || !broker.test(value.url) ||
      typeof value.room !== "string" || !/^[a-f0-9]{16}$/.test(value.room) ||
      !slots.every(slot => typeof value.passwords?.[slot] === "string" &&
        /^[A-Za-z0-9_-]{32}$/.test(value.passwords[slot])) ||
      new Set(slots.map(slot => value.passwords[slot])).size !== slots.length)
    throw Error("无效的 EMQX 私有中继配置。");
  return value;
}

export function generateConfig(hostname: string) {
  return checked({
    url: "wss://" + hostname + ":8084/mqtt",
    room: randomBytes(8).toString("hex"),
    passwords: Object.fromEntries(slots.map(slot => [slot, randomBytes(24).toString("base64url")])),
  });
}

export function readConfig(file: string, storage: { decryptString(bytes: Buffer): string }) {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.size > 65536) throw Error("无效的中继配置文件。");
  return checked(JSON.parse(storage.decryptString(readFileSync(file))));
}

export function account(config: EmqxConfig, slot: string) {
  if (!slots.includes(slot)) throw Error("未知的中继设备。");
  return { room: config.room, url: config.url, slot, username: "ade_" + config.room + "_" + slot,
    password: config.passwords[slot] };
}

export function importTables(config: EmqxConfig) {
  const accounts = ["username,password"];
  const permissions = ["username,topic,action,access"];
  for (const slot of slots) {
    const { username, password } = account(config, slot);
    accounts.push([username, password].join(","));
    const desktop = slot === "host";
    const prefix = "ade/" + config.room + "/" + (desktop ? "+" : slot);
    permissions.push(
      [username, prefix + "/in/+", desktop ? "sub" : "pub", "allow"].join(","),
      [username, prefix + "/out/+", desktop ? "pub" : "sub", "allow"].join(",")
    );
  }
  return { accounts: accounts.join("\r\n") + "\r\n", permissions: permissions.join("\r\n") + "\r\n" };
}
