/**
 * The mention rule this MCP server sets for a chat by itself
 * (docs/plans/local-mcp-wake.md, decision 12). An agent that ends its turn
 * rarely remembers to add room.message {mentions_me: true} first, so a
 * message for it went unseen. Now:
 *
 * 1. A chat in Claude Code, Codex or Antigravity uses a room tool as its own
 *    worker (worker_id, or its legacy agent_session_id).
 * 2. Once per chat and worker, this server adds the local mention rule for
 *    that worker, as add_wake_rule does, and arms the watcher for the chat.
 * 3. While this process runs, it adds the rule again every few hours, which
 *    renews it on the server. When the process ends, the rule expires on its
 *    own within a day.
 * 4. A rule that is cancelled (by the agent or a person) is not set again by
 *    this process. One that expired or went away is set again at the next
 *    room tool call. A worker that disconnects has its rule cancelled first.
 *
 * Pure: the network, the clock and the watcher are injected.
 */
import type { WakeRule } from "../../../../../shared/wake-rules.mjs";
import { localWakeTargetKey, type LocalWakeTarget } from "./host.js";
import type { LatestMessage, LocalWakeAnswer } from "./index.js";

/** `0` turns off the rule this server sets by itself; add_wake_rule still works. */
export const AUTO_LOCAL_WAKE_ENV = "LETAGENTS_LOCAL_WAKE_AUTO";
/** Shown to people beside the rule. */
export const AUTO_LOCAL_WAKE_NOTE = "Set by this agent's LetAgents MCP server: wakes its chat when a room message is for it. Cancel it to stop.";
/** Adding the rule again this often renews it (the server keeps a local rule 24 hours). */
export const AUTO_LOCAL_WAKE_RENEW_MS = 6 * 60 * 60 * 1000;
/** After a failure that may pass (network, server): try again at a later call. */
export const AUTO_LOCAL_WAKE_RETRY_MS = 2 * 60_000;
/** After a refusal that will not pass soon (no worker, no way into the chat). */
export const AUTO_LOCAL_WAKE_REFUSED_RETRY_MS = 10 * 60_000;
/** How long a disconnect waits for its rule to be cancelled first. */
export const AUTO_LOCAL_WAKE_LEAVE_WAIT_MS = 5_000;

export interface AutoLocalWakeDeps {
  /** The worker session's room, or null when it is unknown, ended or not a worker. */
  sessionRoom(sessionId: string): string | null;
  /** A room stored on this device: wake rules need a room shared online. */
  isLocalRoom(roomId: string): Promise<boolean>;
  /** Why this chat cannot be woken without the agent's help, or null. */
  needsAgent(target: LocalWakeTarget): Promise<string | null>;
  latest(roomId: string): Promise<LatestMessage>;
  /** Add (or renew) room.message {mentions_me: true} for the worker, as a local rule. */
  save(input: { roomId: string; sessionId: string }): Promise<WakeRule>;
  arm(input: { rule: WakeRule; target: LocalWakeTarget; latest: LatestMessage }): Promise<LocalWakeAnswer>;
  cancel(input: { roomId: string; sessionId: string; ruleId: string }): Promise<void>;
  disarm(ruleId: string): void;
  now(): number;
  setTimer(callback: () => void, ms: number): { cancel(): void };
  log(line: string): void;
}

type EntryState = "arming" | "armed" | "retry" | "off";

interface Entry {
  key: string;
  state: EntryState;
  target: LocalWakeTarget;
  sessionId: string;
  workerId?: string;
  roomId?: string;
  ruleId?: string;
  retryAt?: number;
  renew?: { cancel(): void };
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 160) : "error";
}

export class AutoLocalWake {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly deps: AutoLocalWakeDeps) {}

  /**
   * A room tool call ran as this worker in this chat. Sets the chat's mention
   * rule once; resolves when that attempt is over (tests wait on it).
   */
  async noteCall(target: LocalWakeTarget, sessionId: string, workerId?: string): Promise<void> {
    const key = `${localWakeTargetKey(target)}\n${sessionId}`;
    const now = this.deps.now();
    const known = this.entries.get(key);
    if (known && (known.state !== "retry" || now < (known.retryAt ?? Infinity))) {
      if (workerId && !known.workerId) known.workerId = workerId;
      return;
    }
    const entry: Entry = { key, state: "arming", target, sessionId, ...(workerId ? { workerId } : {}) };
    this.entries.set(key, entry);
    const current = () => this.entries.get(key) === entry;
    const retry = (ms: number, why: string) => {
      if (!current()) return;
      entry.state = "retry";
      entry.retryAt = this.deps.now() + ms;
      this.deps.log(`auto: no mention rule for ${target.host} yet (${why}); trying again at a call after ${Math.round(ms / 1000)} s`);
    };
    try {
      const roomId = this.deps.sessionRoom(sessionId);
      if (!roomId) return retry(AUTO_LOCAL_WAKE_REFUSED_RETRY_MS, "the call's worker session is not a current worker");
      entry.roomId = roomId;
      if (await this.deps.isLocalRoom(roomId)) {
        entry.state = "off";
        return;
      }
      const blocked = await this.deps.needsAgent(target);
      if (blocked) return retry(AUTO_LOCAL_WAKE_REFUSED_RETRY_MS, blocked);
      const latest = await this.deps.latest(roomId);
      // Left (disconnected) meanwhile: no rule for a worker that is going.
      if (!current()) return;
      if (!latest.ok) return retry(AUTO_LOCAL_WAKE_RETRY_MS, "the room could not be read");
      const rule = await this.deps.save({ roomId, sessionId });
      if (!current()) return;
      const answer = await this.deps.arm({ rule, target, latest });
      if (!current()) {
        // Left (disconnected) while this was arming: the rule goes too.
        this.deps.disarm(rule.id);
        return;
      }
      if (answer.status !== "armed") return retry(AUTO_LOCAL_WAKE_REFUSED_RETRY_MS, answer.status === "unavailable" ? answer.reason : answer.status);
      entry.state = "armed";
      entry.ruleId = rule.id;
      this.deps.log(`auto: mention rule ${rule.id} armed for ${target.host} in ${rule.room_id}`);
      this.scheduleRenew(entry);
    } catch (error) {
      retry(AUTO_LOCAL_WAKE_RETRY_MS, reasonOf(error));
    }
  }

  /**
   * A rule left the watch here. Cancelled (by the agent or a person): this
   * process does not set it again. Any other end: the next call sets it again.
   */
  ruleDone(ruleId: string, reason: string): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.ruleId !== ruleId || entry.state !== "armed") continue;
      entry.renew?.cancel();
      delete entry.renew;
      if (reason === "cancelled") {
        entry.state = "off";
        this.deps.log(`auto: mention rule ${ruleId} was cancelled; this server does not set it again for that worker`);
      } else {
        this.entries.delete(entry.key);
      }
    }
  }

  /**
   * The worker named by a disconnect call is leaving: cancel its mention rule
   * first, while the worker can still do so. Waits at most a few seconds.
   */
  async leave(input: { sessionId?: string; workerId?: string }): Promise<void> {
    // A worker named by worker_id leaves with its session, in every chat that used it.
    const sessions = new Set<string>(input.sessionId ? [input.sessionId] : []);
    for (const entry of this.entries.values()) if (input.workerId && entry.workerId === input.workerId) sessions.add(entry.sessionId);
    const leaving = [...this.entries.values()].filter((entry) => sessions.has(entry.sessionId));
    const cancels: Promise<void>[] = [];
    const cancelled = new Set<string>();
    for (const entry of leaving) {
      this.entries.delete(entry.key);
      entry.renew?.cancel();
      const { ruleId, roomId } = entry;
      // The same rule armed for two chats is cancelled once.
      if (entry.state !== "armed" || !ruleId || !roomId || cancelled.has(ruleId)) continue;
      cancelled.add(ruleId);
      cancels.push(this.deps.cancel({ roomId, sessionId: entry.sessionId, ruleId })
        .catch((error: unknown) => this.deps.log(`auto: could not cancel ${ruleId} (${reasonOf(error)}); it expires within a day`))
        .finally(() => this.deps.disarm(ruleId)));
    }
    if (!cancels.length) return;
    let timer: { cancel(): void } | undefined;
    await Promise.race([
      Promise.allSettled(cancels),
      new Promise<void>((resolve) => { timer = this.deps.setTimer(resolve, AUTO_LOCAL_WAKE_LEAVE_WAIT_MS); }),
    ]);
    timer?.cancel();
  }

  stop(): void {
    for (const entry of this.entries.values()) entry.renew?.cancel();
    this.entries.clear();
  }

  private scheduleRenew(entry: Entry, ms = AUTO_LOCAL_WAKE_RENEW_MS): void {
    entry.renew?.cancel();
    entry.renew = this.deps.setTimer(() => {
      delete entry.renew;
      void this.renew(entry);
    }, ms);
  }

  /** Add the rule again: the server renews its expiry. A rule it no longer holds is made and armed anew. */
  private async renew(entry: Entry): Promise<void> {
    if (this.entries.get(entry.key) !== entry || entry.state !== "armed" || !entry.roomId) return;
    if (!this.deps.sessionRoom(entry.sessionId)) {
      this.deps.log(`auto: not renewing ${entry.ruleId}: its worker session ended; it expires within a day`);
      return;
    }
    try {
      const rule = await this.deps.save({ roomId: entry.roomId, sessionId: entry.sessionId });
      if (this.entries.get(entry.key) !== entry || entry.state !== "armed") return;
      if (rule.id !== entry.ruleId) {
        const latest = await this.deps.latest(entry.roomId);
        const answer = await this.deps.arm({ rule, target: entry.target, latest });
        if (this.entries.get(entry.key) !== entry || entry.state !== "armed") return;
        if (answer.status !== "armed") throw new Error(answer.status === "unavailable" ? answer.reason : answer.status);
        entry.ruleId = rule.id;
      }
      this.scheduleRenew(entry);
    } catch (error) {
      this.deps.log(`auto: renewing ${entry.ruleId} failed (${reasonOf(error)}); trying again later`);
      this.scheduleRenew(entry, AUTO_LOCAL_WAKE_REFUSED_RETRY_MS);
    }
  }
}
