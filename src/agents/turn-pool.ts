// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { setTimeout as delay } from "node:timers/promises";
import { freemem } from "node:os";
import { QuotaBudget } from "../usage/quota-budget.js";
import { AgentFailure } from "./failure.js";
import type { Run, Turn } from "./native.js";

type Ticket = { key: string; accountId?:string; workspace?:string; deny: () => void; wait: (until:number) => void; start: () => void; cancel: () => void };

export function availableBytes() {
  // Honor a smaller container/job allowance where Node reports one.
  return Math.min(freemem(), process.availableMemory?.() ?? Infinity);
}

// All chat, DAG and workflow launches on this host share the same process
// budget. A waiter owns no project writer, snapshot lock or child process.
export class TurnPool {
  private active = 0;
  private readonly queue: Ticket[] = [];
  private readonly limit: number;
  private reducedUntil = 0;
  private wake?: ReturnType<typeof setTimeout>;
  constructor(limit = 8, private readonly retryDelay = 750,
      private readonly memory = () => Infinity, private readonly cooldown = 30_000,
      readonly budget = new QuotaBudget()) {
    budget.changed = () => this.drain();
    this.limit = Number.isInteger(limit) && limit >= 1 ? Math.min(limit, 32) : 8;
  }
  private get capacity() {
    const freeMiB = this.memory() / (1024 * 1024);
    const memoryLimit = freeMiB < 768 ? 1 : freeMiB < 1536 ? 2 : freeMiB < 3072 ? 4 : this.limit;
    const afterFailure = Date.now() < this.reducedUntil ? Math.max(1, Math.floor(this.limit / 2)) : this.limit;
    return Math.min(memoryLimit,afterFailure);
  }
  status() {
    return { running: this.active, waiting: this.queue.length, limit: this.capacity, configured: this.limit };
  }
  available() {
    return this.active < this.capacity && !this.queue.some(t => !this.budget.deadline(t.key));
  }
  checkAccount(account: {id:string; enabled:boolean; allow_chat:boolean; workspace_ids:string[]}) {
    for (const ticket of [...this.queue]) {
      if (ticket.accountId !== account.id) continue;
      if (!account.enabled || !(ticket.workspace ? account.workspace_ids.includes(ticket.workspace) : account.allow_chat))
        ticket.deny();
    }
    this.drain();
  }
  private drain() {
    const capacity = this.capacity;
    let wakeAt = this.queue.length && capacity < this.limit ? Date.now()+2000 : Infinity;
    if (this.reducedUntil > Date.now()) wakeAt = Math.min(wakeAt,this.reducedUntil);
    // Preserve FIFO among runnable tickets. A paused account holds neither a
    // slot nor a project lock and never forces another account to wait.
    for (const ticket of [...this.queue]) {
      const until = this.budget.deadline(ticket.key);
      if (until || this.active >= capacity) {
        ticket.wait(until);
        if (until) wakeAt = Math.min(wakeAt,until);
        continue;
      }
      const i = this.queue.indexOf(ticket);
      if (i < 0) continue;
      this.queue.splice(i,1);
      ticket.start();
    }
    clearTimeout(this.wake);
    if (this.queue.length && Number.isFinite(wakeAt)) {
      this.wake = setTimeout(() => this.drain(),Math.max(1,Math.min(2_147_483_647,wakeAt-Date.now())));
      this.wake.unref();
    }
  }
  private acquire(turn: Turn) {
    const {signal} = turn;
    signal.throwIfAborted();
    const key = this.budget.key(turn);
    if (this.available() && !this.budget.deadline(key)) {
      this.active++;
      return;
    }
    return new Promise<void>((resolve, reject) => {
      let previous = 0;
      const leave = () => {
        signal.removeEventListener("abort", ticket.cancel);
        turn.onScheduling?.({ slot_wait: false, ...(previous && {quota_wait_until:undefined}) });
      };
      const ticket:Ticket = {
        key,accountId:turn.accountId,workspace:turn.accountWorkspace || turn.workspaceId,
        deny: () => {
          const i = this.queue.indexOf(ticket);
          if (i < 0) return;
          this.queue.splice(i,1);
          leave();
          reject(new AgentFailure("账号授权已撤销，未启动 Agent。","permission"));
        },
        wait: until => {
          // A quota rejection can arrive while a sibling for the same identity
          // is already queued. A DAG wave must not retain that checkout/slot
          // until the quota window opens, or replay the call automatically.
          if (until && turn.accountId && turn.nodeId) {
            const i=this.queue.indexOf(ticket);
            if (i<0) return;
            this.queue.splice(i,1);
            leave();
            reject(new AgentFailure("节点账号已限流，未启动本次调用。","quota"));
            return;
          }
          if (previous === until) return;
          previous = until;
          turn.onScheduling?.({quota_wait_until:until ? new Date(until).toISOString() : undefined});
        },
        start: () => { this.active++; leave(); resolve(); },
        cancel: () => {
          const i = this.queue.indexOf(ticket);
          if (i < 0) return;
          this.queue.splice(i, 1);
          leave();
          reject(signal.reason);
          this.drain();
        },
      };
      this.queue.push(ticket);
      signal.addEventListener("abort", ticket.cancel, {once: true});
      turn.onScheduling?.({ slot_wait: true });
      this.drain();
    });
  }
  async run(turn: Turn, invoke: Run): ReturnType<Run> {
    let started = false;
    const input: Turn = {
      ...turn,
      onEvent: event => { started = true; turn.onEvent(event); },
      ...(turn.onProgress && {onProgress: event => { started = true; turn.onProgress!(event); }}),
      ...(turn.askPermission && {askPermission: (info, signal) => {
        started = true;
        return turn.askPermission!(info, signal);
      }}),
    };
    for (let attempt = 0; ; attempt++) {
      const slot = this.acquire(turn);
      if (slot) await slot;
      try {
        turn.signal.throwIfAborted();
        return await invoke(input);
      } catch (error) {
        if (!(error instanceof AgentFailure)) throw error;
        if (error.category === "quota") {
          this.budget.reject(turn,error.retryAfterMs);
          throw error;
        }
        if (error.category === "resource") this.reducedUntil = Date.now() + this.cooldown;
        // Never replay a writer after a dropped connection. A new text-only
        // chat may retry once before any thread, tool or response was seen.
        const textOnly = !turn.workspaceId && !turn.workspacePath && !turn.threadId &&
          !turn.nodeId && !turn.images?.length && !turn.allowedMcpServers?.length &&
          !turn.requestedMcpServers?.length && !turn.provider.startsWith("ext:");
        if (attempt || started || turn.signal.aborted || turn.allowElevated || turn.nodeId ||
            !(error.beforeLaunch || (textOnly && error.category === "connection"))) throw error;
      } finally {
        this.active--;
        this.drain();
      }
      turn.onScheduling?.({ auto_retries: 1, retry_wait: true });
      try { await delay(this.retryDelay, undefined, { signal: turn.signal }); }
      finally { turn.onScheduling?.({ retry_wait: false }); }
    }
  }
}
