// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateModel, type catalog } from "./catalog.js";
import { isBuiltinProvider, providers, type BuiltinProvider, type Provider } from "./discovery.js";
import { modelEfforts } from "./harness.js";
import { AdeError, clean } from "./index.js";

type Catalog = Awaited<ReturnType<typeof catalog>>;
type Result = Catalog & { version: string };
type Login = "signed_in" | "configured" | "unverified";
type Snapshot = { value: Catalog; savedAt: number; legacy?: boolean };
type Slot = {
  version: string;
  login?: Login;
  loaded?: boolean;
  snapshot?: Snapshot;
  expires?: number;
  pending?: Promise<Result>;
  refresh?: boolean;
};
const day = 24 * 60 * 60 * 1000;
const retry = 30_000;
const maxAge = 7 * day;
const schemas: Record<BuiltinProvider, number> = { codex: 3, claude: 2, gemini: 1, antigravity: 1 };

// Apply the same projection to disk and CLI data. In particular, neither
// credentials nor additional account, usage or permission fields are cached.
function models(provider: Provider, rows: unknown): Catalog["models"] {
  const result = new Map<string, Catalog["models"][number]>();
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (result.size >= 128) break;
      try {
        const id = validateModel(row?.id);
        if (!id || result.has(id) || clean(id) !== id || /^[a-z]:\//i.test(id)) continue;
        const label = row.name;
        const name = typeof label === "string" && /^[\p{L}\p{N}][\p{L}\p{N} ._:/+(),\[\]-]{0,95}$/u.test(label)
          && clean(label) === label && !/^[a-z]:\//i.test(label) ? label : id;
        const efforts = modelEfforts(provider, row.efforts);
        result.set(id, { id, name, ...(efforts && { efforts }) });
      } catch {
        // One unsupported model must not hide other valid choices.
      }
    }
  }
  return [...result.values()];
}

// Keep the existing menu RPC shape and never expose internal catalog objects.
function menu({ source, version, models }: Result): Result {
  return { source, version, models: models.map(({ id, name }) => ({ id, name })) };
}

export class ModelCache {
  private slots = new Map<Provider, Slot>();
  constructor(private readonly dir: string, private readonly query: typeof catalog) {
    for (const provider of providers) this.slots.set(provider, { version: randomUUID() });
  }

  private file(id: Provider) {
    return join(this.dir, "model-catalog-" + id + ".json");
  }

  private remove(id: Provider) {
    try { unlinkSync(this.file(id)); } catch { /* absent or read-only cache */ }
  }

  private restore(id: Provider, login: Login, now: number): Snapshot | undefined {
    if (!isBuiltinProvider(id)) return;
    try {
      const file = this.file(id);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024) return;
      const data = JSON.parse(readFileSync(file, "utf8"));
      const at = data.savedAt;
      const legacy = Number.isSafeInteger(data.schema) && data.schema >= 1 && data.schema < schemas[id];
      if ((!legacy && data.schema !== schemas[id]) || data.login !== login ||
          !Number.isSafeInteger(at) || at > now || now - at >= maxAge) {
        this.remove(id);
        return;
      }
      const list = models(id, data.models);
      const defaultEfforts = modelEfforts(id, data.defaultEfforts);
      if (list.length) return { value: { source: "cache", models: list, defaultEfforts }, savedAt: at, legacy };
    } catch { /* a malformed file is a cache miss */ }
  }

  private store(id: Provider, login: Login, snapshot: Snapshot) {
    if (!isBuiltinProvider(id)) return;
    const file = this.file(id);
    const temp = file + "." + randomUUID() + ".tmp";
    try {
      const data = { schema: schemas[id], login, savedAt: snapshot.savedAt, models: snapshot.value.models,
        defaultEfforts: snapshot.value.defaultEfforts };
      writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: "wx", flush: true });
      renameSync(temp, file);
    } catch {
      // The live result remains usable on read-only or full disks.
      try { unlinkSync(temp); } catch { /* no temporary file */ }
    }
  }

  // A manual rescan may select an entirely different installation or account.
  // Replacing slots also retires any query still running under the old grant.
  reset() {
    for (const id of providers) {
      this.slots.set(id, { version: randomUUID() });
      this.remove(id);
    }
  }

  configure(roster: { id: Provider; available: boolean; status: string }[]) {
    for (const [id, slot] of this.slots) {
      const agent = roster.find((item) => item.id === id);
      if (!agent?.available || agent.status === "needs_sign_in" || agent.status === "not_installed") {
        this.remove(id);
        continue;
      }
      slot.login = agent.status === "signed_in" || agent.status === "configured" ? agent.status : "unverified";
    }
  }

  private expire(slot: Slot, now: number) {
    if (slot.expires !== undefined && now >= slot.expires && !slot.pending) {
      slot.expires = undefined;
      slot.version = randomUUID();
    }
  }

  versions() {
    const now = Date.now();
    return Object.fromEntries(Array.from(this.slots, ([id, slot]) => {
      this.expire(slot, now);
      return [id, slot.version];
    }));
  }

  // Reading a local snapshot must not invoke an agent. Older snapshots remain
  // available as fallback, but refresh on the next explicit menu request.
  private load(id: Provider, slot: Slot, login: Login, now: number) {
    if (!slot.loaded) {
      slot.loaded = true;
      slot.snapshot = this.restore(id, login, now);
      if (slot.snapshot && !slot.snapshot.legacy) slot.expires = slot.snapshot.savedAt + day;
    }
    this.expire(slot, now);
  }

  // Options and non-default sends may precede the first model menu, e.g. on
  // a different device. Reuse the same snapshot, pending reads and expiry.
  async ensureEfforts(provider: Provider, model: unknown, effort?: unknown, discover = true) {
    if (provider !== "codex" && provider !== "claude") return;
    let id: string | undefined;
    try { id = validateModel(model); } catch { return; }
    if (id && clean(id) !== id) return;
    const slot = this.slots.get(provider);
    if (!slot?.login) return;
    this.load(provider, slot, slot.login, Date.now());
    if (discover && effort !== "default" && (slot.pending || !slot.expires)) {
      try { await this.list(provider, false); }
      catch (error) {
        if (this.slots.get(provider) !== slot) throw error;
        // A failed discovery must not make the CLI's family fallback unusable.
        return;
      }
    }
    return this.efforts(provider, id);
  }

  efforts(provider: Provider, model?: string) {
    const slot = this.slots.get(provider);
    const snapshot = slot?.snapshot;
    if (!snapshot || !slot.expires || slot.expires <= Date.now() ||
        Date.now() - snapshot.savedAt >= maxAge) return;
    if (!model) return snapshot.value.defaultEfforts?.slice();
    return snapshot.value.models.find(row => row.id === model)?.efforts?.slice();
  }

  async list(id: Provider, refresh: boolean): Promise<Result> {
    const slot = this.slots.get(id);
    const login = slot?.login;
    if (!slot || !login) throw new AdeError(400, "请先确认本机 Agent 已安装并登录。");
    const now = Date.now();
    this.load(id, slot, login, now);
    if (slot.pending) {
      slot.refresh ||= refresh;
      return menu(await slot.pending);
    }
    if (!refresh && slot.snapshot && slot.expires !== undefined)
      return menu({ ...slot.snapshot.value, version: slot.version });

    slot.refresh = refresh;
    slot.pending = Promise.resolve()
      .then(() => this.slots.get(id) === slot ? this.query(id) : undefined)
      .catch(() => undefined)
      .then((raw) => {
        if (this.slots.get(id) !== slot) throw new AdeError(409, "模型来源已变化，请重新打开列表。");
        const at = Date.now();
        const rows = models(id, raw?.models);
        const defaultEfforts = modelEfforts(id, raw?.defaultEfforts);
        const last = slot.snapshot;
        let value: Catalog;
        if (rows.length && (raw?.source === "cli" || raw?.source === "cache")) {
          value = { source: raw.source, models: rows, defaultEfforts };
          slot.snapshot = { value, savedAt: at };
          slot.expires = at + day;
          if (slot.refresh) slot.version = randomUUID();
          this.store(id, login, slot.snapshot);
        } else if (last?.value.models.length && last.value.source !== "aliases" && at - last.savedAt < maxAge) {
          // Failed retries never extend the lifetime of the last real snapshot.
          value = { ...last.value, source: "cache" };
          slot.snapshot = { value, savedAt: last.savedAt };
          slot.expires = Math.max(slot.expires ?? 0, Math.min(at + retry, last.savedAt + maxAge));
        } else if (raw?.source === "aliases" && rows.length) {
          // Bundled aliases are a temporary fallback, not account discovery.
          value = { source: "aliases", models: rows };
          slot.snapshot = { value, savedAt: at };
          slot.expires = at + 300_000;
          if (slot.refresh) slot.version = randomUUID();
        } else if (last?.value.source === "aliases" && at - last.savedAt < 300_000) {
          value = last.value;
        } else {
          if (!raw) throw new AdeError(400, "未能读取本机模型列表。");
          value = { source: "none", models: [] };
          slot.snapshot = { value, savedAt: at };
          slot.expires = at + retry;
        }
        return { ...value, version: slot.version };
      })
      .finally(() => { slot.pending = undefined; });
    return menu(await slot.pending);
  }

  stop() {
    this.slots.clear();
  }
}
