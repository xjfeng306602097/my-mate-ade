// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { AdeError, clean, type Provider } from "./agents/index.js";

export type PermissionOutcome = "allow" | "deny" | "timeout" | "cancel";

export interface RequestInfo {
  provider?: Provider;
  owner_id: string;
  node_id?: string;
  kind: string;
  title: string;
}
type Request = RequestInfo & { id: string; expires_at: string; provider: NonNullable<RequestInfo["provider"]> };
type Pending = { request: Request; decide: (allow: boolean, outcome?: PermissionOutcome) => void; validate: () => void };
export class Permissions {
  private pending = new Map<string, Pending>();
  constructor(
    private changed: (owner: string) => void,
    private lifetime = 120_000
  ) {}

  list() {
    return Array.from(this.pending.values(), ({ request }) => ({ ...request }));
  }

  ask(
    info: RequestInfo,
    signal: AbortSignal,
    validate: () => void,
    useTeamGrant = false,
    onOutcome?: (outcome: PermissionOutcome) => void
  ) {
    if (signal.aborted) {
      onOutcome?.("cancel");
      return Promise.resolve(false);
    }
    const id = randomUUID();
    const title = info.title.trim();
    // Never let a user approve an invisible, truncated or credential-bearing command.
    if (
      !title ||
      title.length > 8000 ||
      /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(title) ||
      clean(title) !== title
    ) {
      onOutcome?.("cancel");
      return Promise.resolve(false);
    }
    // Keep the same title and cancellation checks even for a pre-authorized operation.
    if (useTeamGrant) {
      try {
        validate();
        onOutcome?.("allow");
        return Promise.resolve(true);
      } catch {
        onOutcome?.("cancel");
        return Promise.resolve(false);
      }
    }
    const request: Request = {
      ...info,
      title,
      id,
      provider: info.provider ?? "antigravity",
      expires_at: new Date(Date.now() + this.lifetime).toISOString(),
    };
    return new Promise<boolean>((resolve) => {
      const decide = (allow: boolean, outcome: PermissionOutcome = allow ? "allow" : "deny") => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        const granted = allow && !signal.aborted;
        onOutcome?.(granted ? "allow" : signal.aborted ? "cancel" : outcome);
        resolve(granted);
        this.changed(info.owner_id);
      };
      const onTimeout = () => decide(false, "timeout");
      const onAbort = () => decide(false, "cancel");
      const timer = setTimeout(onTimeout, this.lifetime);
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { request, decide, validate });
      this.changed(info.owner_id);
    });
  }
  respond(id: string, allow: unknown) {
    if (typeof allow !== "boolean") throw new AdeError(400, "请明确选择允许或拒绝。");
    const pending = this.pending.get(id);
    if (!pending || Date.parse(pending.request.expires_at) <= Date.now()) {
      pending?.decide(false, "timeout");
      throw new AdeError(409, "本次请求已结束或已由其他设备处理。");
    }
    if (allow) {
      try {
        pending.validate();
      } catch (error) {
        pending.decide(false, "cancel");
        throw error;
      }
    }
    pending.decide(allow, allow ? "allow" : "deny");
    return { ok: true };
  }
  stop() {
    for (const entry of this.pending.values()) entry.decide(false, "cancel");
  }
}
