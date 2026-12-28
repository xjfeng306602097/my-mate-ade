// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { QuotaWindow } from "./types.js";
import type { Turn } from "../agents/native.js";

type Scope = Pick<Turn, "provider" | "accountId" | "temporaryProfile">;
type Reading = { at: number; used: number; resetsAt?: string; perHour?: number; baseAt: number; baseUsed: number };
const time = (v?: string) => v && Number.isFinite(Date.parse(v)) ? Date.parse(v) : 0;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

// Estimates are informational. Only a provider rejection or an exhausted
// window with a known reset can pause this account's future work.
export class QuotaBudget {
  private readonly samples = new Map<string, Map<string, Reading>>();
  private readonly pauses = new Map<string, number>();
  private readonly file?: string;
  changed = () => {};

  constructor(private readonly clock = Date.now, private readonly backoffMs = 60_000, store?: string) {
    if (!store) return;
    this.file = join(store, "agent-cooldowns.json");
    try {
      const info = lstatSync(this.file, {throwIfNoEntry:false});
      if (!info?.isFile() || info.size > 1024 * 1024) return;
      const data = JSON.parse(readFileSync(this.file, "utf8"));
      if (data?.version !== 1 || !Array.isArray(data.pauses)) return;
      for (const item of data.pauses.slice(0,4096)) {
        if (!Array.isArray(item)) continue;
        const [id, until] = item;
        if (typeof id === "string" && /^[a-f0-9]{64}:(?:reject|[a-f0-9]{64})$/.test(id) &&
            Number.isSafeInteger(until) && until > clock() && until < 8.64e15) this.pauses.set(id, until);
      }
    } catch { console.warn("未能恢复本机的额度等待记录。"); }
  }

  // No account names, CLI output, quota labels or usage history go to disk.
  private persist() {
    if (this.file) {
      const tmp = this.file + "." + randomUUID() + ".tmp";
      try {
        for (const [id, until] of this.pauses) if (until <= this.clock()) this.pauses.delete(id);
        writeFileSync(tmp, JSON.stringify({version:1, pauses:[...this.pauses]}), {mode:0o600, flag:"wx"});
        renameSync(tmp, this.file);
      } catch {
        try { rmSync(tmp, {force:true}); } catch { /* only the generated temporary file */ }
        console.warn("额度等待记录暂时只在当前主机进程内有效。");
      }
    }
    this.changed();
  }

  key(scope: Scope) {
    return hash(JSON.stringify([scope.provider,scope.accountId || (scope.temporaryProfile ? "temporary" : "default")])) + ":";
  }

  deadline(key: string) {
    let latest = 0;
    for (const [name, until] of this.pauses) if (name.startsWith(key)) latest = Math.max(latest,until);
    return latest > this.clock() ? latest : 0;
  }

  reject(scope: Scope, delayMs = this.backoffMs) {
    const name = this.key(scope) + "reject";
    const delay = Number.isFinite(delayMs) && delayMs > 0 ? Math.min(86_400_000,Math.ceil(delayMs)) : this.backoffMs;
    this.pauses.set(name, Math.max(this.pauses.get(name) ?? 0,this.clock()+delay));
    this.persist();
  }

  forget(scope: Scope) {
    const key = this.key(scope);
    this.samples.delete(key);
    let changed = false;
    for (const name of this.pauses.keys()) if (name.startsWith(key)) changed = this.pauses.delete(name) || changed;
    if (changed) this.persist();
  }

  observe(scope: Scope, windows: QuotaWindow[], at = this.clock()) {
    if (!Number.isFinite(at)) return;
    const key = this.key(scope);
    const samples = this.samples.get(key) ?? new Map<string,Reading>();
    let changed = false;
    for (const {label,usedPercent:used,resetsAt} of windows.slice(0,32)) {
      if (typeof label !== "string" || !label || label.length>120 || !Number.isFinite(used) || used < 0 || used > 100) continue;
      const reset = time(resetsAt);
      if (reset && reset <= this.clock()) continue;
      const last = samples.get(label);
      if (last && last.at > at) continue;
      const same = last && last.resetsAt === resetsAt && used >= last.used && at - last.at < 86_400_000;
      let baseAt = same ? last.baseAt : at, baseUsed = same ? last.baseUsed : used;
      let perHour = same ? last.perHour : undefined;
      // Record a fresh reading immediately, but don't extrapolate a burst
      // lasting just a few seconds into an hourly forecast.
      if (at - baseAt >= 60_000) {
        perHour = used > baseUsed ? (used-baseUsed)*3_600_000/(at-baseAt) : undefined;
        baseAt = at;
        baseUsed = used;
      }
      samples.set(label,{at,used,resetsAt,perHour,baseAt,baseUsed});
      if (samples.size > 64) samples.delete(samples.keys().next().value!);
      const name = key + hash(label);
      if (used >= 100 && reset) {
        if (this.pauses.get(name) !== reset) { this.pauses.set(name,reset); changed=true; }
      } else if (used < 100 && this.pauses.delete(name)) changed=true;
    }
    this.samples.set(key,samples);
    if (changed) this.persist();
  }

  report(scope: Scope, windows: QuotaWindow[]) {
    const key = this.key(scope);
    const until = this.deadline(key);
    const forecasts = windows.map(({label,usedPercent,resetsAt})=>{
      const sample=this.samples.get(key)?.get(label);
      const remaining = 100-usedPercent;
      const rate=sample?.resetsAt === resetsAt && sample?.used === usedPercent ? sample?.perHour : undefined;
      const when=rate && remaining > 0 ? sample!.at + remaining*3_600_000/rate : 0;
      const exhausts=when > this.clock() && when < 8.64e15 && (!time(resetsAt) || when < time(resetsAt));
      return {label,remaining_percent:Math.round(remaining*100)/100,
        ...(remaining <= 20 && {warning:true}), ...(rate && {percent_per_hour:Math.round(rate*100)/100}),
        ...(exhausts && {exhausts_at:new Date(when).toISOString()})};
    });
    return {forecasts,...(until && {paused_until:new Date(until).toISOString()})};
  }
}
