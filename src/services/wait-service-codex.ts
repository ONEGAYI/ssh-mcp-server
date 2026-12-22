import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { identityStateDirectory, loadWorkspaceConfig } from "../config/workspace.js";
import { probeCodexWakeTarget, resolveCodexWakeTarget } from "./codex-wake.js";
import { runCodexWake, type CodexWakeTarget } from "./codex-wake-transport.js";
import { acquireWaitServiceStartLock, isMissingError, waitServicePaths } from "./wait-service-common.js";
import {
  assertCompletionOwner, completionEventPath, readWakeLedger, withCompletionEventStoreLock,
  writeCompletionEventDocument, type CodexWakeRecord, type CompletionEvent,
} from "./wait-service-events.js";

export interface CodexWakeOptions {
  resolve?: typeof resolveCodexWakeTarget;
  exchange?: typeof runCodexWake;
  mergeMs?: number;
  pollMs?: number;
}

type Batch = Extract<CodexWakeRecord, { clientId: string }>;
const key = (e: CompletionEvent) => JSON.stringify([e.origin?.host, e.origin?.environmentId, e.sessionId]);
const fresh = (e: CompletionEvent) => e.codexWake?.state === "waiting"
  && !e.delivery.coveredAt && e.delivery.status !== "confirmed";
const held = (e: CompletionEvent) => e.codexWake && "clientId" in e.codexWake && e.codexWake.state !== "completed";
const iso = () => new Date().toISOString();

/** Only the process that durably reserved a fresh batch may enqueue it.
 * Recovered reservations (including an unknown write outcome) are read-only. */
export class CodexWakeDriver {
  readonly resolve;
  readonly probe;
  private readonly paths;
  private readonly stopSignal = new AbortController();
  private readonly active = new Map<string, Promise<void>>();
  private readonly nextRead = new Map<string, number>();

  constructor(stateDir: string, private readonly options: CodexWakeOptions = {}) {
    this.paths = waitServicePaths(stateDir);
    this.resolve = options.resolve ?? resolveCodexWakeTarget;
    this.probe = options.resolve ?? probeCodexWakeTarget;
  }

  async stop() {
    this.stopSignal.abort();
    await Promise.allSettled(this.active.values());
  }

  async tick(events: CompletionEvent[]) {
    if (this.stopSignal.signal.aborted) return;
    const due = new Set<string>(), blocked = new Set<string>();
    for (const event of events) {
      if (!event.codexWake) continue;
      const group = key(event);
      if (held(event)) {
        if (event.codexWake.state === "paused" || (this.nextRead.get(group) ?? 0) > Date.now()) blocked.add(group);
        else due.add(group);
      } else if (fresh(event) && Date.parse(event.codexWake.observedAt) + (this.options.mergeMs ?? 2000) <= Date.now()) {
        due.add(group);
      }
    }
    const started = [];
    for (const group of due) {
      if (blocked.has(group) || this.active.has(group)) continue;
      // Bound transient local clients; one stalled thread never serializes all others.
      if (this.active.size >= 4) break;
      const work = this.advance(group).finally(() => this.active.delete(group));
      this.active.set(group, work);
      started.push(work);
    }
    await Promise.all(started);
  }

  private async locked<T>(group: string, fn: (events: CompletionEvent[]) => Promise<T>): Promise<T> {
    const release = await acquireWaitServiceStartLock({ ...this.paths, startLockPath: join(this.paths.stateDir, ".codex-wake.lock") });
    try {
      return await withCompletionEventStoreLock(this.paths, async () => {
        const { events } = await readWakeLedger(this.paths);
        return fn(events.filter(e => e.codexWake && key(e) === group));
      });
    } finally {
      await release();
    }
  }

  private save(event: CompletionEvent, codexWake: CodexWakeRecord) {
    return writeCompletionEventDocument(completionEventPath(this.paths, event.eventId), { ...event, codexWake });
  }

  private async validate(event: CompletionEvent, sending: boolean) {
    const config = await loadWorkspaceConfig(event.profilePath, "codex", "plugin");
    if (!config || !event.codexWake) return;
    await assertCompletionOwner(event, config);
    if (sending) {
      if (event.delivery.coveredAt || event.delivery.status === "confirmed") return "covered" as const;
      const path = join(identityStateDirectory(config.localStateDir, config.identity), "tasks", event.jobId, "ack.json");
      // A concurrent direct ack can precede service reconciliation. Even an unreadable ack blocks a send.
      try { await lstat(path); return "covered" as const; } catch (error) { if (!isMissingError(error)) return; }
    }
    const target = await this.resolve(config, event.origin, event.sessionId);
    if (target?.targetId === event.codexWake.targetId) return target;
  }

  private async reserve(events: CompletionEvent[]) {
    const previous = events.filter(held);
    if (previous.length) {
      const anchor = previous[0], batch = anchor.codexWake!;
      if (previous.length !== 1 || !("clientId" in batch) || batch.state === "paused") return;
      return { anchor, batch, kind: "receipt" as const };
    }
    const candidates: CompletionEvent[] = [];
    for (const event of events.filter(fresh)) {
      const target = await this.validate(event, true).catch(() => undefined);
      if (target && target !== "covered") candidates.push(event);
      else await this.save(event, { ...event.codexWake!, state: "disabled" });
    }
    const anchor = candidates[0];
    if (!anchor || this.stopSignal.signal.aborted || !candidates.some(e =>
      Date.parse(e.codexWake!.observedAt) + (this.options.mergeMs ?? 2000) <= Date.now())) return;
    const batch: Batch = { ...anchor.codexWake!, state: "reserved", attemptedAt: iso(),
      clientId: randomUUID(), eventIds: candidates.map(e => e.eventId) };
    await this.save(anchor, batch);
    return { anchor, batch, kind: "enqueue" as const };
  }

  private async advance(group: string) {
    const job = await this.locked(group, events => this.reserve(events));
    if (!job || this.stopSignal.signal.aborted) return;
    const { batch, anchor, kind } = job;
    const current = (events: CompletionEvent[]) => events.find(e => held(e) && e.codexWake
      && "clientId" in e.codexWake && e.codexWake.clientId === batch.clientId && e.codexWake.state === batch.state);
    let target: CodexWakeTarget | undefined;
    let suppressed = false;
    const authorize = () => this.locked(group, async events => {
      if (!current(events) || events.filter(held).length !== 1) return false;
      const byId = new Map(events.map(e => [e.eventId, e]));
      for (const id of batch.eventIds) {
        const event = byId.get(id);
        if (!event || (id !== anchor.eventId && event.codexWake?.state !== "waiting"
          && !(kind === "receipt" && event.codexWake?.state === "notified"))) return false;
        const grant = await this.validate(event, kind === "enqueue");
        if (grant === "covered") {
          suppressed = true;
          return false;
        }
        if (!grant || (target && (target.codexHome !== grant.codexHome || target.executable !== grant.executable))) return false;
        target ??= grant;
      }
      return !this.stopSignal.signal.aborted;
    });
    let result: Awaited<ReturnType<typeof runCodexWake>> | typeof kind;
    try {
      result = await authorize() && target
        ? await (this.options.exchange ?? runCodexWake)(target,
          { kind, clientId: batch.clientId, threadId: anchor.sessionId }, authorize, this.stopSignal.signal)
        : "revoked";
      if (result === "completed" && !await authorize()) result = "revoked";
    } catch {
      result = kind;
    }
    if (this.stopSignal.signal.aborted) return;
    if (result === "pending" || result === "queued") {
      const age = Date.now() - Date.parse(batch.attemptedAt);
      const delay = this.options.pollMs ?? (age < 30000 ? 5000 : age < 300000 ? 30000 : 300000);
      this.nextRead.set(group, Date.now() + delay);
      if (result === "pending") return;
    } else this.nextRead.delete(group);
    await this.locked(group, async events => {
      const active = current(events);
      if (!active) return; // late reply to an earlier attempt
      if (result === "revoked" && suppressed && kind === "enqueue") {
        // The authorizer stopped the write *before* the RPC. Only this known-unsent
        // reservation may be dropped; recompute the uncovered subset on the next scan.
        await this.save(active, { state: "waiting", targetId: batch.targetId, observedAt: batch.observedAt });
      } else if (result === "completed") {
        // Update the rest of the snapshot first. A crash must not unlock an incomplete batch.
        const members = new Set(batch.eventIds.slice(1));
        for (const event of events) {
          if (members.has(event.eventId)) await this.save(event, { ...event.codexWake!, state: "notified" });
        }
        await this.save(active, { ...batch, state: "completed" });
      } else if (result === "queued") {
        await this.save(active, { ...batch, state: "queued" });
      } else {
        await this.save(active, { ...batch, state: "paused", reason: result });
      }
    });
  }
}
