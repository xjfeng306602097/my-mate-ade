// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProtectedDevices } from "./devices.js";

const defaultLocalFile = fileURLToPath(new URL("../../hosted-relay.local.json", import.meta.url));

// Built-in free public beta Cloudflare Workers relays (no SLA; operators and
// heavy users can override via MY_MATE_ADE_HOSTED_ORIGIN, hosted-relay.local.json,
// or `ade relay set` / `ade relay deploy` in userData store/hosted-relay.json).
// These are public HTTPS origins, never Cloudflare account credentials.
export const defaultPublicOrigin: string = "https://my-mate-ade-relay.zhanhuichen1993.workers.dev";
export const defaultPublicBackup: string = "https://my-mate-ade-relay-backup.zhanhuichen1993.workers.dev";
export const MAX_HOSTED_BACKUPS = 4;

export function validHostedOrigin(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(trimmed) || !URL.canParse(trimmed)) return "";
  const url = new URL(trimmed);
  return url.protocol === "https:" && !url.username && !url.password ? url.origin : "";
}

function normalizeBackups(origin: string, ...sources: unknown[]): string[] {
  if (!origin) return [];
  const seen = new Set<string>([origin]);
  const list: string[] = [];
  for (const source of sources) {
    const items = Array.isArray(source)
      ? source
      : typeof source === "string"
        ? source.split(",")
        : [];
    for (const raw of items) {
      const valid = validHostedOrigin(raw);
      if (!valid || seen.has(valid)) continue;
      seen.add(valid);
      list.push(valid);
      if (list.length >= MAX_HOSTED_BACKUPS) return list;
    }
  }
  return list;
}

function readRelayJson(file?: string): { origin: string; backups: string[] } {
  if (!file) return { origin: "", backups: [] };
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 16384) return { origin: "", backups: [] };
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      origin?: unknown;
      backup?: unknown;
      backups?: unknown;
    };
    const origin = validHostedOrigin(parsed?.origin);
    const backups = normalizeBackups(origin, parsed?.backup, parsed?.backups);
    return { origin, backups };
  } catch {
    return { origin: "", backups: [] };
  }
}

export function resolveHostedRelays(options: {
  env?: NodeJS.ProcessEnv;
  localFile?: string;
  storeDir?: string;
  useDefault?: boolean;
} = {}): { origin: string; backups: string[] } {
  const env = options.env ?? process.env;
  const envOrigin = validHostedOrigin(env.MY_MATE_ADE_HOSTED_ORIGIN);
  if (envOrigin) {
    return {
      origin: envOrigin,
      backups: normalizeBackups(envOrigin, env.MY_MATE_ADE_HOSTED_BACKUP, env.MY_MATE_ADE_HOSTED_BACKUPS),
    };
  }
  const local = readRelayJson(options.localFile ?? defaultLocalFile);
  const storeFile = options.storeDir ? join(options.storeDir, "hosted-relay.json") : "";
  if (local.origin) {
    if (storeFile && !lstatSync(storeFile, { throwIfNoEntry: false })) {
      try {
        const persisted = {
          origin: local.origin,
          backup: local.backups[0] ?? "",
          ...(local.backups.length > 1 ? { backups: local.backups } : {}),
        };
        writeFileSync(storeFile, JSON.stringify(persisted, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      } catch { /* Never block startup if userData persistence is read-only. */ }
    }
    return local;
  }
  const stored = storeFile ? readRelayJson(storeFile) : { origin: "", backups: [] };
  if (stored.origin) return stored;
  if (options.useDefault !== false) {
    return { origin: defaultPublicOrigin, backups: normalizeBackups(defaultPublicOrigin, defaultPublicBackup) };
  }
  return { origin: "", backups: [] };
}

export function resolveHostedOrigins(options: {
  env?: NodeJS.ProcessEnv;
  localFile?: string;
  storeDir?: string;
  useDefault?: boolean;
} = {}): { origin: string; backup: string; backups?: string[] } {
  const { origin, backups } = resolveHostedRelays(options);
  return {
    origin,
    backup: backups[0] ?? "",
    ...(backups.length > 1 ? { backups } : {}),
  };
}

// Resolution order: env override > local operator hosted-relay.local.json >
// userData store/hosted-relay.json (`ade relay set` / `deploy`) > built-in public beta default.
const configured = resolveHostedRelays();
export const publishedOrigin: string = configured.origin;
export const backupOrigin: string = configured.backups[0] ?? "";
export const backupOrigins: readonly string[] = Object.freeze([...configured.backups]);

export function hostedService(
  devices: Pick<ProtectedDevices, "hostedCredential">,
  resolve: (url: string) => Promise<string>,
  origin?: string,
  backup?: string | readonly string[],
  storeDir?: string
) {
  const fallback = origin === undefined
    ? resolveHostedRelays({ storeDir })
    : { origin: publishedOrigin, backups: [...backupOrigins] };
  const resolvedOrigin = origin ?? fallback.origin;
  const resolvedBackups = backup !== undefined
    ? normalizeBackups(resolvedOrigin, backup)
    : resolvedOrigin === fallback.origin
      ? fallback.backups
      : [];
  const primary = registration(devices, resolve, resolvedOrigin);
  if (!primary) return undefined;
  // Each service has its own derived credential. An operator-supplied
  // deployment never enrolls in the public backup by accident.
  const backups = resolvedBackups
    .map((altOrigin) => registration(devices, resolve, altOrigin))
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
  return { ...primary, backups };
}

function registration(
  devices: Pick<ProtectedDevices, "hostedCredential">,
  resolve: (url: string) => Promise<string>,
  origin: string
) {
  if (!origin) return undefined;
  try {
    const token = devices.hostedCredential(origin);
    return {
      hosted: true,
      origin,
      token,
      async resolveProxy() {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const rule = await Promise.race([
            resolve(origin),
            new Promise<string>((done) => { timer = setTimeout(() => done("DIRECT"), 2500); }),
          ]);
          const match = /^(PROXY|HTTPS) ([A-Za-z0-9.\-\[\]:]+:\d{1,5})$/i.exec(rule.split(";")[0].trim());
          if (!match) return undefined;
          const scheme = match[1].toUpperCase() === "HTTPS" ? "https" : "http";
          return new URL(scheme + "://" + match[2]).origin;
        } catch {
          return undefined;
        } finally {
          clearTimeout(timer);
        }
      },
    };
  } catch {
    // Missing secure storage must not prevent the desktop or LAN from starting.
    return undefined;
  }
}
