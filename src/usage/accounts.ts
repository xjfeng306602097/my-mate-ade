// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import type { Provider } from "../agents/discovery.js";
import { codexQuota } from "./codex.js";
import { antigravityQuota } from "./antigravity.js";
import type { QuotaWindow } from "./types.js";

export type Readers = Partial<Record<Provider, (signal: AbortSignal, account?:string) => Promise<QuotaWindow[]>>>;
type Snapshot = {
  status: "ok" | "unsupported" | "unavailable" | "empty" | "awaiting";
  passive?: boolean;
  at?: string;
  windows: QuotaWindow[];
};

// A paired phone and the desktop share one CLI query. Never run this from
// overview polling, and never retain raw provider responses or identities.
export class Quotas {
  private readonly pending = new Map<Provider, { controller: AbortController; value: Promise<Snapshot> }>();
  private readonly claude = new Map<string, { window: QuotaWindow; at: number }>();

  constructor(private readonly readers: Readers = { codex: codexQuota, antigravity: antigravityQuota }, private readonly account?:string) {}

  reset() {
    this.claude.clear();
    for (const { controller } of this.pending.values()) controller.abort();
    this.pending.clear();
  }

  observeClaude(windows: QuotaWindow[]) {
    for (const window of windows) this.claude.set(window.label, { window, at: Date.now() });
  }

  async read(provider: Provider): Promise<Snapshot> {
    const reader = this.readers[provider];
    if (!reader && provider === "claude") {
      const now = Date.now();
      const latest = [...this.claude.values()].filter(
        ({ at, window }) => now - at < 900000 && (!window.resetsAt || Date.parse(window.resetsAt) > now)
      );
      if (!latest.length) return { status: "awaiting", windows: [] };
      return {
        status: "ok",
        passive: true,
        at: new Date(Math.min(...latest.map((v) => v.at))).toISOString(),
        windows: latest.map((v) => v.window),
      };
    }
    if (!reader) return { status: "unsupported", windows: [] };
    const pending = this.pending.get(provider);
    if (pending) return pending.value;
    // Only in-flight work is shared. Never reuse a completed quota lookup.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const signal = controller.signal;
    const value = Promise.resolve()
      .then(async (): Promise<Snapshot> => {
        signal.throwIfAborted();
        const windows = await reader(signal,this.account);
        signal.throwIfAborted();
        // Keep only the display contract, including when a CLI adds new fields.
        const projected: QuotaWindow[] = [];
        for (const window of windows.slice(0, 32)) {
          const { label, usedPercent, windowMinutes, resetsAt } = window;
          if (
            typeof label !== "string" ||
            !label.trim() ||
            label.length > 120 ||
            !Number.isFinite(usedPercent) ||
            usedPercent < 0 ||
            usedPercent > 100
          )
            continue;
          const w: QuotaWindow = { label, usedPercent };
          if (windowMinutes && Number.isSafeInteger(windowMinutes) && windowMinutes > 0)
            w.windowMinutes = windowMinutes;
          if (resetsAt && Number.isFinite(Date.parse(resetsAt)))
            w.resetsAt = new Date(resetsAt).toISOString();
          projected.push(w);
        }
        return { status: projected.length ? "ok" : "empty", windows: projected };
      })
      .catch((): Snapshot => ({ status: "unavailable", windows: [] }))
      .then((result) => {
        result.at = new Date().toISOString();
        return result;
      })
      .finally(() => {
        clearTimeout(timer);
        if (this.pending.get(provider)?.controller === controller) this.pending.delete(provider);
      });
    this.pending.set(provider, { controller, value });
    return value;
  }
}
