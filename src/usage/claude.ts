// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import type { QuotaWindow } from "./types.js";

// Claude Code may publish rate_limit_event with a normal turn, including
// after the final result. Status alone never implies a percentage.
const types = {
  five_hour: ["5 小时", 300],
  seven_day: ["7 天", 10080],
  seven_day_opus: ["Opus · 7 天", 10080],
  seven_day_sonnet: ["Sonnet · 7 天", 10080],
  overage: ["额外用量", undefined],
} as const;
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export function claudeLimits(raw: unknown): QuotaWindow[] {
  if (!record(raw)) return [];
  const limits: QuotaWindow[] = [];
  for (const [kind, [label, windowMinutes]] of Object.entries(types)) {
    const value = raw.rateLimitType === kind ? raw : raw[kind];
    if (!record(value)) continue;
    const fraction = value.utilization,
      resets = value.resetsAt ?? value.resets_at;
    if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
    const window: QuotaWindow = { label, usedPercent: Math.round(fraction * 10000) / 100, windowMinutes };
    if (resets != null) {
      if (typeof resets !== "number" || !Number.isSafeInteger(resets) || resets <= 0 || resets > 253402300799)
        continue;
      window.resetsAt = new Date(resets * 1000).toISOString();
    }
    limits.push(window);
  }
  return limits;
}
