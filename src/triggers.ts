// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import type { DatabaseSync as NodeDatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { AdeError, clean } from "./agents/index.js";

const require = createRequire(import.meta.url);
type DatabaseSyncCtor = new (path: string) => NodeDatabaseSync;
let cachedSqliteCtor: DatabaseSyncCtor | null = null;

function getDatabaseSync(): DatabaseSyncCtor {
  if (!cachedSqliteCtor) {
    const mod = require("node:sqlite") as { DatabaseSync: DatabaseSyncCtor };
    cachedSqliteCtor = mod.DatabaseSync;
  }
  return cachedSqliteCtor;
}

export type TriggerKind = "schedule" | "webhook" | "heartbeat";
export type MisfirePolicy = "skip" | "run_once";

export type TriggerRunStatus =
  | "claimed"
  | "triggered"
  | "duplicate"
  | "disabled"
  | "gated"
  | "misfire_skipped"
  | "error";

export type TriggerRunRecord = {
  id: string;
  delivery_id: string;
  at: string;
  status: TriggerRunStatus;
  reason?: string;
  session_id?: string;
  slot_at?: string;
  source?: "scheduler" | "manual" | "webhook";
};

export type TriggerConfig = {
  id: string;
  kind: TriggerKind;
  direction: "inbound";
  name: string;
  enabled: boolean;
  workspace_id?: string;
  session_id?: string;
  prompt?: string;
  interval_seconds?: number;
  misfire_policy: MisfirePolicy;
  /** Default false: never expose a public internet webhook endpoint by default. */
  public_endpoint: false;
  event_source?: string;
  created_at: string;
  last_run_at?: string;
  last_status?: TriggerRunStatus;
  last_reason?: string;
  last_session_id?: string;
  next_run_at?: string;
  seen_deliveries: string[];
  runs: TriggerRunRecord[];
};

export type SessionGateState = {
  exists: boolean;
  archived?: boolean;
  status?: string;
  team_phase?: string;
  budget_stop?: string;
  queue_paused?: boolean;
  manually_paused?: boolean;
};

type StoredTriggerMeta = Omit<TriggerConfig, "seen_deliveries" | "runs">;

const LEASE_TTL_MS = 45_000;

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function ensureRegularFile(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) {
    throw new AdeError(500, "触发器数据库路径不是独立的普通文件。");
  }
  return info;
}

/**
 * SQLite-backed TriggerManager (P0-2 / R01):
 * - Opens triggers.sqlite per transactional operation and closes cleanly in `finally`
 *   so zero persistent file handles remain locked on Windows.
 * - Row-level BEGIN IMMEDIATE transactions prevent multi-instance overwrites / lost tasks.
 * - PRIMARY KEY (trigger_id, delivery_id) physically guarantees zero duplicate deliveries.
 * - Transactional scheduler_lease coordinates active host ownership cleanly.
 * - Automatically migrates legacy triggers.json on first open.
 */
export class TriggerManager {
  private readonly dbFile: string;
  private readonly legacyJsonFile: string;
  private readonly ownerId = "sched_" + randomUUID();
  private readonly inFlight = new Set<string>();
  private readonly clock: () => number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private scanning = false;
  private holdsLease = false;
  private closed = false;
  private schemaReady = false;

  constructor(dataDir: string, clock: () => number = () => Date.now()) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const real = realpathSync(dataDir);
    this.dbFile = join(real, "triggers.sqlite");
    this.legacyJsonFile = join(real, "triggers.json");
    this.clock = clock;
  }

  private withDb<T>(action: (db: NodeDatabaseSync) => T): T {
    if (this.closed) throw new AdeError(500, "触发器存储已关闭。");
    for (const suffix of ["-journal", "-wal", "-shm"]) ensureRegularFile(this.dbFile + suffix);
    if (!ensureRegularFile(this.dbFile)) closeSync(openSync(this.dbFile, "wx", 0o600));
    const DatabaseSync = getDatabaseSync();
    const db = new DatabaseSync(this.dbFile);
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
      if (!this.schemaReady) {
        this.ensureSchema(db);
        this.schemaReady = true;
      }
      return action(db);
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  }

  private runTx<T>(db: NodeDatabaseSync, action: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    }
  }

  private tx<T>(action: (db: NodeDatabaseSync) => T): T {
    return this.withDb((db) => this.runTx(db, () => action(db)));
  }

  private ensureSchema(db: NodeDatabaseSync) {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (version === 0) {
      this.runTx(db, () => {
        const vCheck = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
        if (vCheck !== 0) return;
        db.exec(`
          CREATE TABLE IF NOT EXISTS triggers (
            id TEXT PRIMARY KEY,
            data TEXT NOT NULL CHECK(json_valid(data)),
            updated_at TEXT NOT NULL
          ) STRICT;
          CREATE TABLE IF NOT EXISTS trigger_deliveries (
            trigger_id TEXT NOT NULL,
            delivery_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (trigger_id, delivery_id)
          ) STRICT;
          CREATE TABLE IF NOT EXISTS trigger_runs (
            id TEXT PRIMARY KEY,
            trigger_id TEXT NOT NULL,
            delivery_id TEXT NOT NULL,
            data TEXT NOT NULL CHECK(json_valid(data)),
            seq INTEGER NOT NULL
          ) STRICT;
          CREATE INDEX IF NOT EXISTS idx_trigger_runs_tid_seq ON trigger_runs(trigger_id, seq);
          CREATE TABLE IF NOT EXISTS scheduler_lease (
            slot INTEGER PRIMARY KEY CHECK(slot = 1),
            owner_id TEXT NOT NULL,
            pid INTEGER NOT NULL,
            acquired_at INTEGER NOT NULL,
            heartbeat_at INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE IF NOT EXISTS trigger_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
          ) STRICT;
          PRAGMA user_version=2;
        `);
      });
    } else if (version === 1) {
      this.runTx(db, () => {
        const vCheck = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
        if (vCheck !== 1) return;
        db.exec(`
          CREATE TABLE IF NOT EXISTS trigger_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
          ) STRICT;
          PRAGMA user_version=2;
        `);
        // Any database already at user_version=1 was initialized & migrated by 0.8.2;
        // unconditionally mark legacy JSON migrated so tasks deleted in 0.8.2 never resurrect.
        db.prepare("INSERT OR IGNORE INTO trigger_meta(key, value) VALUES('legacy_json_migrated', '1')").run();
      });
    } else if (version !== 2) {
      throw new AdeError(500, "触发器数据库版本过高，请使用新版 ADE。");
    }
    this.migrateLegacyJsonIfNeeded(db);
  }

  private migrateLegacyJsonIfNeeded(db: NodeDatabaseSync) {
    // Single atomic transaction checks & sets permanent `legacy_json_migrated` flag:
    // - Once migrated (even if all triggers are later deleted!), legacy triggers.json NEVER resurrects!
    // - Concurrent first-start processes serialize via BEGIN IMMEDIATE.
    // - Interrupted migration rolls back both rows and flag cleanly.
    this.runTx(db, () => {
      const done = db.prepare("SELECT value FROM trigger_meta WHERE key = 'legacy_json_migrated'").get() as { value?: string } | undefined;
      if (done?.value === "1") return;
      const nowIso = new Date(this.clock()).toISOString();
      if (!existsSync(this.legacyJsonFile)) {
        db.prepare("INSERT OR REPLACE INTO trigger_meta(key, value) VALUES('legacy_json_migrated', '1')").run();
        return;
      }
      try {
        const rawText = readFileSync(this.legacyJsonFile, "utf8");
        const parsed = JSON.parse(rawText);
        // Preserve an auditable backup copy of the legacy JSON before marking migrated
        const backupPath = this.legacyJsonFile + ".migrated.bak";
        if (!existsSync(backupPath)) {
          try { copyFileSync(this.legacyJsonFile, backupPath); } catch { /* best-effort audit backup */ }
        }
        if (parsed?.version === 1 && Array.isArray(parsed.items)) {
          const insTrig = db.prepare("INSERT OR IGNORE INTO triggers(id, data, updated_at) VALUES(?, ?, ?)");
          const insDel = db.prepare("INSERT OR IGNORE INTO trigger_deliveries(trigger_id, delivery_id, created_at) VALUES(?, ?, ?)");
          const insRun = db.prepare("INSERT OR IGNORE INTO trigger_runs(id, trigger_id, delivery_id, data, seq) VALUES(?, ?, ?, ?, ?)");
          for (const raw of parsed.items as TriggerConfig[]) {
            if (!raw?.id || !["schedule", "webhook", "heartbeat"].includes(raw.kind)) continue;
            const seen = Array.isArray(raw.seen_deliveries) ? raw.seen_deliveries : [];
            const runs = Array.isArray(raw.runs) ? raw.runs : [];
            const meta: StoredTriggerMeta = {
              ...raw,
              public_endpoint: false,
              direction: "inbound",
            };
            delete (meta as Partial<TriggerConfig>).seen_deliveries;
            delete (meta as Partial<TriggerConfig>).runs;
            const itemIso = raw.created_at || nowIso;
            insTrig.run(raw.id, JSON.stringify(meta), itemIso);
            for (const d of seen) insDel.run(raw.id, String(d), itemIso);
            runs.slice(-50).forEach((r, idx) => {
              if (r?.id && r?.delivery_id) insRun.run(r.id, raw.id, r.delivery_id, JSON.stringify(r), idx + 1);
            });
          }
        }
        db.prepare("INSERT OR REPLACE INTO trigger_meta(key, value) VALUES('legacy_json_migrated', '1')").run();
        db.prepare("INSERT OR REPLACE INTO trigger_meta(key, value) VALUES('legacy_json_migrated_at', ?)").run(nowIso);
      } catch {
        // Corrupt legacy JSON is marked skipped so it never loops or auto-fires anything
        db.prepare("INSERT OR REPLACE INTO trigger_meta(key, value) VALUES('legacy_json_migrated', '1')").run();
        db.prepare("INSERT OR REPLACE INTO trigger_meta(key, value) VALUES('legacy_json_migration_status', 'corrupt_skipped')").run();
      }
    });
  }

  private hydrateRow(db: NodeDatabaseSync, id: string, dataJson: string): TriggerConfig {
    const meta = JSON.parse(dataJson) as StoredTriggerMeta;
    const deliveries = (db
      .prepare("SELECT delivery_id FROM trigger_deliveries WHERE trigger_id = ? ORDER BY rowid DESC LIMIT 200")
      .all(id) as Array<{ delivery_id: string }>)
      .map(r => r.delivery_id)
      .reverse();
    const runs = (db
      .prepare("SELECT data FROM trigger_runs WHERE trigger_id = ? ORDER BY seq ASC")
      .all(id) as Array<{ data: string }>)
      .map(r => JSON.parse(r.data) as TriggerRunRecord);
    return {
      ...meta,
      public_endpoint: false,
      direction: "inbound",
      seen_deliveries: deliveries,
      runs: runs.slice(-50),
    };
  }

  private readMeta(db: NodeDatabaseSync, id: string): StoredTriggerMeta | null {
    const row = db.prepare("SELECT data FROM triggers WHERE id = ?").get(id) as { data?: string } | undefined;
    if (!row?.data) return null;
    const meta = JSON.parse(row.data) as StoredTriggerMeta;
    meta.public_endpoint = false;
    meta.direction = "inbound";
    return meta;
  }

  private writeMeta(db: NodeDatabaseSync, meta: StoredTriggerMeta) {
    db
      .prepare("INSERT INTO triggers(id, data, updated_at) VALUES(?, ?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at")
      .run(meta.id, JSON.stringify(meta), new Date(this.clock()).toISOString());
  }

  private upsertRunInTx(db: NodeDatabaseSync, triggerId: string, run: TriggerRunRecord, metaPatch?: Partial<StoredTriggerMeta>) {
    const existing = db.prepare("SELECT seq FROM trigger_runs WHERE id = ?").get(run.id) as { seq?: number } | undefined;
    if (existing?.seq !== undefined) {
      db.prepare("UPDATE trigger_runs SET data = ? WHERE id = ?").run(JSON.stringify(run), run.id);
    } else {
      const maxRow = db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM trigger_runs WHERE trigger_id = ?").get(triggerId) as { m?: number };
      const nextSeq = Number(maxRow?.m ?? 0) + 1;
      db
        .prepare("INSERT INTO trigger_runs(id, trigger_id, delivery_id, data, seq) VALUES(?, ?, ?, ?, ?)")
        .run(run.id, triggerId, run.delivery_id, JSON.stringify(run), nextSeq);
      db
        .prepare("DELETE FROM trigger_runs WHERE trigger_id = ? AND seq <= ?")
        .run(triggerId, nextSeq - 50);
    }
    const meta = this.readMeta(db, triggerId);
    if (meta) {
      meta.last_status = run.status;
      meta.last_reason = run.reason;
      if (run.session_id) meta.last_session_id = run.session_id;
      if (metaPatch) Object.assign(meta, metaPatch);
      this.writeMeta(db, meta);
    }
  }

  acquireLease(nowMs: number = this.clock()): boolean {
    if (this.closed) return false;
    return this.tx((db) => {
      const current = db
        .prepare("SELECT owner_id, pid, acquired_at, heartbeat_at FROM scheduler_lease WHERE slot = 1")
        .get() as { owner_id: string; pid: number; acquired_at: number; heartbeat_at: number } | undefined;
      if (current) {
        if (current.owner_id === this.ownerId) {
          db.prepare("UPDATE scheduler_lease SET heartbeat_at = ? WHERE slot = 1").run(nowMs);
          this.holdsLease = true;
          return true;
        }
        const fresh = nowMs - current.heartbeat_at < LEASE_TTL_MS && isPidAlive(current.pid);
        if (fresh) {
          this.holdsLease = false;
          return false;
        }
      }
      db
        .prepare(
          "INSERT INTO scheduler_lease(slot, owner_id, pid, acquired_at, heartbeat_at) VALUES(1, ?, ?, ?, ?) " +
          "ON CONFLICT(slot) DO UPDATE SET owner_id=excluded.owner_id, pid=excluded.pid, acquired_at=excluded.acquired_at, heartbeat_at=excluded.heartbeat_at"
        )
        .run(this.ownerId, process.pid, nowMs, nowMs);
      this.holdsLease = true;
      return true;
    });
  }

  releaseLease() {
    if (!this.holdsLease) return;
    this.holdsLease = false;
    if (this.closed || !existsSync(this.dbFile)) return;
    try {
      this.tx((db) => {
        db.prepare("DELETE FROM scheduler_lease WHERE slot = 1 AND owner_id = ?").run(this.ownerId);
      });
    } catch {
      /* ignore */
    }
  }

  hasLease(): boolean {
    return this.holdsLease;
  }

  list(): TriggerConfig[] {
    if (this.closed) return [];
    if (!existsSync(this.dbFile) && !existsSync(this.legacyJsonFile)) return [];
    return this.withDb((db) => {
      const rows = db.prepare("SELECT id, data FROM triggers ORDER BY rowid ASC").all() as Array<{ id: string; data: string }>;
      return rows.map(r => this.hydrateRow(db, r.id, r.data));
    });
  }

  create(body: Record<string, unknown>): TriggerConfig {
    const kind = body.kind;
    if (kind !== "schedule" && kind !== "webhook" && kind !== "heartbeat")
      throw new AdeError(400, "触发器类型须为 schedule、webhook 或 heartbeat。");
    if (body.public_endpoint === true)
      throw new AdeError(403, "默认不开放公网 Webhook 入口，请仅使用本地或已认证中继事件。");
    const name = typeof body.name === "string" && body.name.trim()
      ? clean(body.name.trim()).slice(0, 100)
      : (() => { throw new AdeError(400, "请输入触发器名称。"); })();
    const misfire_policy: MisfirePolicy = body.misfire_policy === "run_once" ? "run_once" : "skip";
    let interval_seconds: number | undefined;
    if (kind === "schedule" || kind === "heartbeat") {
      if (typeof body.interval_seconds !== "number" || !Number.isSafeInteger(body.interval_seconds) || body.interval_seconds < 10)
        throw new AdeError(400, "定时间隔须为不少于 10 秒的整数。");
      interval_seconds = body.interval_seconds;
    }
    if (kind === "heartbeat" && (typeof body.session_id !== "string" || !body.session_id))
      throw new AdeError(400, "Heartbeat 触发器必须绑定已有会话。");

    const nowMs = this.clock();
    const id = "trg_" + randomUUID().replaceAll("-", "");
    const meta: StoredTriggerMeta = {
      id,
      kind,
      direction: "inbound",
      name,
      enabled: body.enabled !== false,
      ...(typeof body.workspace_id === "string" && body.workspace_id ? { workspace_id: body.workspace_id } : {}),
      ...(typeof body.session_id === "string" && body.session_id ? { session_id: body.session_id } : {}),
      ...(typeof body.prompt === "string" && body.prompt.trim() ? { prompt: clean(body.prompt.trim()).slice(0, 4000) } : {}),
      ...(interval_seconds !== undefined ? { interval_seconds, next_run_at: new Date(nowMs + interval_seconds * 1000).toISOString() } : {}),
      ...(typeof body.event_source === "string" && body.event_source.trim() ? { event_source: clean(body.event_source.trim()).slice(0, 120) } : {}),
      misfire_policy,
      public_endpoint: false,
      created_at: new Date(nowMs).toISOString(),
    };
    this.tx((db) => {
      this.writeMeta(db, meta);
    });
    return { ...meta, seen_deliveries: [], runs: [] };
  }

  toggle(id: string, enabled: boolean): TriggerConfig {
    return this.tx((db) => {
      const meta = this.readMeta(db, id);
      if (!meta) throw new AdeError(404, "未找到该触发器。");
      const wasEnabled = meta.enabled;
      meta.enabled = Boolean(enabled);
      if (!wasEnabled && meta.enabled && meta.interval_seconds) {
        meta.next_run_at = new Date(this.clock() + meta.interval_seconds * 1000).toISOString();
      }
      this.writeMeta(db, meta);
      return this.hydrateRow(db, id, JSON.stringify(meta));
    });
  }

  remove(id: string): { deleted: true; id: string } {
    this.tx((db) => {
      const res = db.prepare("DELETE FROM triggers WHERE id = ?").run(id);
      if (Number(res.changes) === 0) throw new AdeError(404, "未找到该触发器。");
      db.prepare("DELETE FROM trigger_deliveries WHERE trigger_id = ?").run(id);
      db.prepare("DELETE FROM trigger_runs WHERE trigger_id = ?").run(id);
    });
    this.inFlight.delete(id);
    return { deleted: true, id };
  }

  async scanDue(
    inspectSession: (sessionId: string) => SessionGateState,
    execute: (trigger: TriggerConfig, payloadSummary?: string) => Promise<{ session_id?: string }>,
    nowMs: number = this.clock()
  ): Promise<Array<{ trigger_id: string; triggered: boolean; run: TriggerRunRecord }>> {
    if (this.scanning || this.closed) return [];
    if (!existsSync(this.dbFile) && !existsSync(this.legacyJsonFile)) return [];
    if (!this.acquireLease(nowMs)) return [];
    this.scanning = true;
    const results: Array<{ trigger_id: string; triggered: boolean; run: TriggerRunRecord }> = [];
    try {
      const currentTriggers = this.list();
      for (const t of currentTriggers) {
        if (!t.enabled) continue;
        if (t.kind !== "schedule" && t.kind !== "heartbeat") continue;
        if (!t.interval_seconds || !t.next_run_at) continue;
        const slotMs = Date.parse(t.next_run_at);
        if (!Number.isFinite(slotMs) || nowMs < slotMs) continue;

        const intervalMs = t.interval_seconds * 1000;
        const missedSlots = Math.max(0, Math.floor((nowMs - slotMs) / intervalMs));

        if (missedSlots > 0 && t.misfire_policy === "skip") {
          const delivery_id = `slot:${t.id}:${slotMs}`;
          const nextSlotMs = slotMs + (missedSlots + 1) * intervalMs;
          const res = await this.fire(
            t.id,
            {
              delivery_id,
              now_ms: nowMs,
              missed_slots: missedSlots,
              slot_at: new Date(slotMs).toISOString(),
              next_run_ms: nextSlotMs,
              source: "scheduler",
            },
            inspectSession,
            execute
          );
          results.push({ trigger_id: t.id, ...res });
          continue;
        }

        const targetSlotMs = missedSlots > 0 ? slotMs + missedSlots * intervalMs : slotMs;
        const nextSlotMs = targetSlotMs + intervalMs;
        const delivery_id = `slot:${t.id}:${targetSlotMs}`;

        const prevRunning = this.inFlight.has(t.id) ||
          (!!t.last_session_id && inspectSession(t.last_session_id).status === "running");
        if (prevRunning) {
          const run: TriggerRunRecord = {
            id: randomUUID(),
            delivery_id,
            at: new Date(nowMs).toISOString(),
            slot_at: new Date(targetSlotMs).toISOString(),
            source: "scheduler",
            status: "gated",
            reason: "上一次触发任务仍在运行，跳过本次执行窗口以避免重叠。",
          };
          this.tx((db) => {
            db
              .prepare("INSERT OR IGNORE INTO trigger_deliveries(trigger_id, delivery_id, created_at) VALUES(?, ?, ?)")
              .run(t.id, delivery_id, run.at);
            this.upsertRunInTx(db, t.id, run, { next_run_at: new Date(nextSlotMs).toISOString() });
          });
          results.push({ trigger_id: t.id, triggered: false, run });
          continue;
        }

        const res = await this.fire(
          t.id,
          {
            delivery_id,
            now_ms: nowMs,
            missed_slots: 0,
            slot_at: new Date(targetSlotMs).toISOString(),
            next_run_ms: nextSlotMs,
            source: "scheduler",
          },
          inspectSession,
          execute
        );
        results.push({ trigger_id: t.id, ...res });
      }
      return results;
    } finally {
      this.scanning = false;
    }
  }

  startScheduler(
    inspectSession: (sessionId: string) => SessionGateState,
    execute: (trigger: TriggerConfig, payloadSummary?: string) => Promise<{ session_id?: string }>,
    pollMs = 1000
  ) {
    this.stopScheduler();
    if (this.closed) return;
    const interval = Math.max(50, Math.min(30_000, Math.floor(pollMs)));
    if (existsSync(this.dbFile) || existsSync(this.legacyJsonFile)) {
      this.acquireLease(this.clock());
    }
    this.timer = setInterval(() => {
      void this.scanDue(inspectSession, execute).catch(() => {
        /* scheduler errors are recorded per-trigger run */
      });
    }, interval);
    this.timer.unref?.();
  }

  stopScheduler() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.releaseLease();
  }

  close() {
    this.stopScheduler();
    this.closed = true;
  }

  /**
   * Transactional idempotent delivery guard for inbound chat control directives
   * (such as approve / reject) sharing the same SQLite delivery deduplication table as fire().
   */
  async runInboundDelivery<T>(
    id: string,
    input: {
      delivery_id: string;
      now_ms?: number;
      session_id?: string;
    },
    execute: () => Promise<{ ok: boolean; reason?: string; session_id?: string; data?: T }>
  ): Promise<{ duplicate: boolean; disabled?: boolean; ok: boolean; run: TriggerRunRecord; data?: T }> {
    const nowMs = input.now_ms ?? this.clock();
    const delivery_id = typeof input.delivery_id === "string" && input.delivery_id.trim()
      ? input.delivery_id.trim().slice(0, 128)
      : randomUUID();
    const at = new Date(nowMs).toISOString();

    const decision = this.tx((db): { kind: "stop"; duplicate: boolean; disabled?: boolean; run: TriggerRunRecord } | { kind: "execute"; runId: string } => {
      const meta = this.readMeta(db, id);
      if (!meta) throw new AdeError(404, "未找到该触发器。");

      const alreadySeen = db
        .prepare("SELECT 1 FROM trigger_deliveries WHERE trigger_id = ? AND delivery_id = ?")
        .get(id, delivery_id);
      if (alreadySeen) {
        const run: TriggerRunRecord = {
          id: randomUUID(), delivery_id, at, source: "webhook", status: "duplicate",
          reason: "重复消息已去重，未重复审批。",
          ...(input.session_id ? { session_id: input.session_id } : {}),
        };
        this.upsertRunInTx(db, id, run);
        return { kind: "stop", duplicate: true, run };
      }

      if (!meta.enabled) {
        const run: TriggerRunRecord = {
          id: randomUUID(), delivery_id, at, source: "webhook", status: "disabled",
          reason: "触发器已停用。",
        };
        this.upsertRunInTx(db, id, run);
        return { kind: "stop", duplicate: false, disabled: true, run };
      }

      const claimed = db
        .prepare("INSERT OR IGNORE INTO trigger_deliveries(trigger_id, delivery_id, created_at) VALUES(?, ?, ?)")
        .run(id, delivery_id, at);
      if (Number(claimed.changes) === 0) {
        const run: TriggerRunRecord = {
          id: randomUUID(), delivery_id, at, source: "webhook", status: "duplicate",
          reason: "重复消息已去重，未重复审批。",
          ...(input.session_id ? { session_id: input.session_id } : {}),
        };
        this.upsertRunInTx(db, id, run);
        return { kind: "stop", duplicate: true, run };
      }

      const runId = randomUUID();
      const claimRun: TriggerRunRecord = {
        id: runId, delivery_id, at, source: "webhook", status: "claimed",
        ...(input.session_id ? { session_id: input.session_id } : {}),
      };
      this.upsertRunInTx(db, id, claimRun, { last_run_at: at });
      return { kind: "execute", runId };
    });

    if (decision.kind === "stop") {
      return { duplicate: decision.duplicate, disabled: decision.disabled, ok: decision.duplicate, run: decision.run };
    }

    try {
      const res = await execute();
      const run: TriggerRunRecord = {
        id: decision.runId,
        delivery_id,
        at,
        source: "webhook",
        status: res.ok ? "triggered" : "gated",
        ...(res.reason ? { reason: clean(res.reason).slice(0, 300) } : {}),
        ...(res.session_id ? { session_id: res.session_id } : input.session_id ? { session_id: input.session_id } : {}),
      };
      if (!this.closed) {
        this.tx((db) => {
          if (this.readMeta(db, id)) this.upsertRunInTx(db, id, run);
        });
      }
      return { duplicate: false, ok: res.ok, run, data: res.data };
    } catch (err) {
      const run: TriggerRunRecord = {
        id: decision.runId,
        delivery_id,
        at,
        source: "webhook",
        status: "error",
        reason: err instanceof Error ? clean(err.message).slice(0, 300) : "入站审批执行失败。",
        ...(input.session_id ? { session_id: input.session_id } : {}),
      };
      if (!this.closed) {
        this.tx((db) => {
          if (this.readMeta(db, id)) this.upsertRunInTx(db, id, run);
        });
      }
      throw err;
    }
  }

  async fire(
    id: string,
    input: {
      delivery_id?: string;
      now_ms?: number;
      missed_slots?: number;
      payload_summary?: string;
      slot_at?: string;
      next_run_ms?: number;
      source?: "scheduler" | "manual" | "webhook";
    },
    inspectSession: (sessionId: string) => SessionGateState,
    execute: (trigger: TriggerConfig, payloadSummary?: string) => Promise<{ session_id?: string }>
  ): Promise<{ triggered: boolean; run: TriggerRunRecord }> {
    const nowMs = input.now_ms ?? this.clock();
    const delivery_id = typeof input.delivery_id === "string" && input.delivery_id.trim()
      ? input.delivery_id.trim().slice(0, 128)
      : randomUUID();
    const at = new Date(nowMs).toISOString();
    const slot_at = input.slot_at;

    const decision = this.tx((db): { kind: "stop"; run: TriggerRunRecord } | { kind: "execute"; trigger: TriggerConfig; runId: string; source: "scheduler" | "manual" | "webhook" } => {
      const meta = this.readMeta(db, id);
      if (!meta) throw new AdeError(404, "未找到该触发器。");
      const source: "scheduler" | "manual" | "webhook" = input.source ?? (meta.kind === "webhook" ? "webhook" : "manual");

      const alreadySeen = db
        .prepare("SELECT 1 FROM trigger_deliveries WHERE trigger_id = ? AND delivery_id = ?")
        .get(id, delivery_id);
      if (alreadySeen) {
        const run: TriggerRunRecord = {
          id: randomUUID(), delivery_id, at, slot_at, source, status: "duplicate",
          reason: "重复事件已去重，未重复触发。",
        };
        this.upsertRunInTx(db, id, run);
        return { kind: "stop", run };
      }

      if (!meta.enabled) {
        const run: TriggerRunRecord = {
          id: randomUUID(), delivery_id, at, slot_at, source, status: "disabled",
          reason: "触发器已停用。",
        };
        this.upsertRunInTx(db, id, run);
        return { kind: "stop", run };
      }

      const nextRunIso = input.next_run_ms !== undefined
        ? new Date(input.next_run_ms).toISOString()
        : (meta.interval_seconds ? new Date(nowMs + meta.interval_seconds * 1000).toISOString() : meta.next_run_at);

      if ((meta.kind === "schedule" || meta.kind === "heartbeat") && (input.missed_slots ?? 0) > 0 && meta.misfire_policy === "skip") {
        db.prepare("INSERT OR IGNORE INTO trigger_deliveries(trigger_id, delivery_id, created_at) VALUES(?, ?, ?)").run(id, delivery_id, at);
        const run: TriggerRunRecord = {
          id: randomUUID(), delivery_id, at, slot_at, source, status: "misfire_skipped",
          reason: `错过 ${input.missed_slots} 个执行窗口，按 skip 策略跳过。`,
        };
        this.upsertRunInTx(db, id, run, nextRunIso ? { next_run_at: nextRunIso } : undefined);
        return { kind: "stop", run };
      }

      if (meta.session_id) {
        const gate = inspectSession(meta.session_id);
        let gateReason: string | undefined;
        if (!gate.exists || gate.archived) gateReason = "目标会话不存在或已归档，未触发。";
        else if (gate.status === "running") gateReason = "目标会话仍在运行中，跳过本次窗口。";
        else if (gate.team_phase === "awaiting_review" || gate.team_phase === "planned") gateReason = "目标任务正在等待人工审核或计划确认，禁止自动放行。";
        else if (gate.team_phase === "paused" || gate.status === "paused" || gate.queue_paused || gate.manually_paused) gateReason = "目标任务已由用户手动暂停，等待人工恢复。";
        else if (gate.team_phase === "cancelled" || gate.team_phase === "accepted") gateReason = "目标任务已取消或已验收，不再触发。";
        else if (gate.budget_stop) gateReason = "目标任务预算已耗尽（" + gate.budget_stop + "），禁止自动继续。";

        if (gateReason) {
          db.prepare("INSERT OR IGNORE INTO trigger_deliveries(trigger_id, delivery_id, created_at) VALUES(?, ?, ?)").run(id, delivery_id, at);
          const run: TriggerRunRecord = {
            id: randomUUID(), delivery_id, at, slot_at, source, status: "gated", reason: gateReason,
          };
          this.upsertRunInTx(db, id, run, nextRunIso ? { next_run_at: nextRunIso } : undefined);
          return { kind: "stop", run };
        }
      }

      const claimed = db
        .prepare("INSERT OR IGNORE INTO trigger_deliveries(trigger_id, delivery_id, created_at) VALUES(?, ?, ?)")
        .run(id, delivery_id, at);
      if (Number(claimed.changes) === 0) {
        const run: TriggerRunRecord = {
          id: randomUUID(), delivery_id, at, slot_at, source, status: "duplicate",
          reason: "重复事件已去重，未重复触发。",
        };
        this.upsertRunInTx(db, id, run);
        return { kind: "stop", run };
      }

      const runId = randomUUID();
      const claimRun: TriggerRunRecord = { id: runId, delivery_id, at, slot_at, source, status: "claimed" };
      this.upsertRunInTx(db, id, claimRun, {
        last_run_at: at,
        ...(nextRunIso ? { next_run_at: nextRunIso } : {}),
      });
      const hydrated = this.hydrateRow(db, id, JSON.stringify(this.readMeta(db, id)!));
      return { kind: "execute", trigger: hydrated, runId, source };
    });

    if (decision.kind === "stop") {
      return { triggered: false, run: decision.run };
    }

    const { trigger, runId, source } = decision;
    this.inFlight.add(id);
    try {
      const res = await execute(trigger, input.payload_summary ? clean(input.payload_summary).slice(0, 2000) : undefined);
      const run: TriggerRunRecord = {
        id: runId, delivery_id, at, slot_at, source, status: "triggered",
        ...(res.session_id ? { session_id: res.session_id } : {}),
      };
      if (!this.closed) {
        this.tx((db) => {
          if (this.readMeta(db, id)) this.upsertRunInTx(db, id, run);
        });
      }
      return { triggered: true, run };
    } catch (err) {
      const run: TriggerRunRecord = {
        id: runId, delivery_id, at, slot_at, source, status: "error",
        reason: err instanceof Error ? clean(err.message).slice(0, 300) : "触发执行失败。",
      };
      if (!this.closed) {
        this.tx((db) => {
          if (this.readMeta(db, id)) this.upsertRunInTx(db, id, run);
        });
      }
      return { triggered: false, run };
    } finally {
      this.inFlight.delete(id);
    }
  }
}
