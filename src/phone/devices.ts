// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Grant = { id: string; secret: string; name: string; pairedAt: string };
export type Registry = {
  devices: Grant[];
  resume?: string;
  // Older releases saved resume: "" even when LAN was just the default.
  lanSelected?: boolean;
  relay?: boolean;
  relayHosted?: boolean;
  relayIdentity?: string;
  // A revoked phone's broker account must never be reassigned to another device.
  emqx?: { room: string; identities: string[] };
};
export interface DeviceStore {
  load(): Registry;
  save(value: Registry): void;
}
export type Codec = {
  isEncryptionAvailable(): boolean;
  encryptString(s: string): Buffer;
  decryptString(b: Buffer): string;
  getSelectedStorageBackend?: () => string;
};

const PASSPHRASE_MAGIC = Buffer.from("ADEV1\0", "ascii");
export const MIN_VAULT_PASSPHRASE = 12;

export function isOsCodecUsable(codec: Codec, platform: NodeJS.Platform = process.platform): boolean {
  return Boolean(
    codec.isEncryptionAvailable() &&
      !(platform === "linux" && codec.getSelectedStorageBackend?.() === "basic_text")
  );
}

/**
 * Derive an authenticated AES-256-GCM credential codec from an operator passphrase
 * + per-store 32-byte random salt (never plaintext). Intended for headless Linux
 * servers or Linux desktops without gnome-keyring/kwallet.
 */
export function createPassphraseCodec(root: string, passphrase: string): Codec {
  const secret = typeof passphrase === "string" ? passphrase.trim() : "";
  if (secret.length < MIN_VAULT_PASSPHRASE) {
    throw Error(`本地口令加密存储需要至少 ${MIN_VAULT_PASSPHRASE} 位口令（MY_MATE_ADE_VAULT_PASSPHRASE）。`);
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const saltFile = join(root, "vault.salt");
  const info = lstatSync(saltFile, { throwIfNoEntry: false });
  let salt: Buffer;
  if (info) {
    if (!info.isFile() || info.size !== 32) throw Error("Invalid vault salt");
    salt = readFileSync(saltFile);
  } else {
    salt = randomBytes(32);
    writeFileSync(saltFile, salt, { flag: "wx", mode: 0o600, flush: true });
  }
  const key = scryptSync(secret, salt, 32, { N: 16384, r: 8, p: 1 });
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "ade_passphrase_v1",
    encryptString(text: string): Buffer {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([PASSPHRASE_MAGIC, iv, tag, body]);
    },
    decryptString(data: Buffer): string {
      if (!Buffer.isBuffer(data) || data.length < PASSPHRASE_MAGIC.length + 12 + 16)
        throw Error("Invalid passphrase ciphertext");
      if (!data.subarray(0, PASSPHRASE_MAGIC.length).equals(PASSPHRASE_MAGIC))
        throw Error("Unexpected vault format");
      const offset = PASSPHRASE_MAGIC.length;
      const iv = data.subarray(offset, offset + 12);
      const tag = data.subarray(offset + 12, offset + 28);
      const body = data.subarray(offset + 28);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    },
  };
}

export function resolveCredentialCodec(
  root: string,
  osCodec: Codec,
  options: { passphrase?: string; platform?: NodeJS.Platform } = {}
): { codec: Codec; source: "os" | "passphrase" | "unavailable"; diagnostic?: string } {
  const platform = options.platform ?? process.platform;
  if (isOsCodecUsable(osCodec, platform)) {
    return { codec: osCodec, source: "os" };
  }
  const rawPass = (options.passphrase ?? "").trim();
  if (rawPass.length >= MIN_VAULT_PASSPHRASE) {
    return { codec: createPassphraseCodec(root, rawPass), source: "passphrase" };
  }
  const diagnostic = platform === "linux"
    ? "Linux 系统密钥环未就绪（gnome-keyring / kwallet 不可用，已阻止明文 basic_text 降级）。请解锁系统密钥环，或设置环境变量 MY_MATE_ADE_VAULT_PASSPHRASE（至少 12 位）启用本地加密存储。"
    : "系统密钥服务不可用，无法安全保存设备凭据。";
  return { codec: osCodec, source: "unavailable", diagnostic };
}

// Only the main process can access this store. Never persist an invitation,
// or fall back to writing a plaintext device credential.
export class ProtectedDevices implements DeviceStore {
  private readonly file: string;
  constructor(
    private root: string,
    private codec: Codec
  ) {
    this.file = join(root, "mobile.bin");
  }
  // The installation seed never leaves the OS-protected store. Only a
  // service-specific derivation is used for desktop registration over TLS.
  hostedCredential(origin: string): string {
    this.check();
    const url = new URL(origin);
    if (url.protocol !== "https:" || origin !== url.origin) throw Error("Invalid hosted relay origin");
    const file = join(this.root, "relay-identity.bin");
    const info = lstatSync(file, { throwIfNoEntry: false });
    let seed: string;
    if (info) {
      if (!info.isFile() || info.size > 65536) throw Error("Invalid desktop identity");
      seed = this.codec.decryptString(readFileSync(file));
      if (!/^[A-Za-z0-9_-]{43}$/.test(seed)) throw Error("Invalid desktop identity");
    } else {
      seed = randomBytes(32).toString("base64url");
      writeFileSync(file, this.codec.encryptString(seed), { flag: "wx", mode: 0o600, flush: true });
    }
    return createHmac("sha256", Buffer.from(seed, "base64url"))
      .update("MyMate-ADE/host/1\0" + origin)
      .digest("base64url");
  }
  private check() {
    if (!isOsCodecUsable(this.codec)) {
      throw Error(
        process.platform === "linux"
          ? "No credential store (Linux 未检测到可用密钥环 gnome-keyring/kwallet；请解锁密钥环或设置 MY_MATE_ADE_VAULT_PASSPHRASE >= 12 位)"
          : "No credential store"
      );
    }
  }
  load(): Registry {
    const info = lstatSync(this.file, { throwIfNoEntry: false });
    if (!info) return { devices: [] };
    this.check();
    if (!info.isFile() || info.size > 262144) throw Error("Invalid phone registry");
    const value = JSON.parse(this.codec.decryptString(readFileSync(this.file)));
    if (
      !Array.isArray(value?.devices) ||
      value.devices.length > 24 ||
      (value.emqx !== undefined && (
        typeof value.emqx?.room !== "string" || !/^[a-f0-9]{16}$/.test(value.emqx.room) ||
        !Array.isArray(value.emqx.identities) || value.emqx.identities.length > 24 ||
        value.emqx.identities.some((id: unknown) => typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) ||
        new Set(value.emqx.identities).size !== value.emqx.identities.length
      )) ||
      value.devices.some(
        (g: Grant) =>
          !g ||
          typeof g.name !== "string" ||
          !/^[a-f0-9-]{36}$/.test(g.id) ||
          !/^[a-zA-Z0-9_-]{43}$/.test(g.secret)
      )
    )
      throw Error("Invalid phone registry");
    return value;
  }
  save(value: Registry) {
    this.check();
    const tmp = this.file + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(tmp, this.codec.encryptString(JSON.stringify(value)), {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      renameSync(tmp, this.file);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
}
