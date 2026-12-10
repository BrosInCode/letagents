/**
 * The mention rule this MCP server sets for a chat by itself
 * (docs/plans/local-mcp-wake.md, decision 12). An agent that ends its turn
 * rarely remembers to add room.message {mentions_me: true} first, so a
 * message for it went unseen. Now:
 *
 * 1. A chat in Claude Code, Codex or Antigravity uses a room tool as its own
 *    worker (worker_id, or its legacy agent_session_id).
 * 2. Once per chat and worker session, this server reads the worker's rules.
 *    It arms the agent's own local mention rule when one is held, and adds
 *    one otherwise, as add_wake_rule does. A mention rule a person cancelled
 *    in the past week is not added again.
 * 3. While this process runs, it renews the rule before it expires. When the
 *    process ends, the rule expires on its own within a day.
 * 4. A rule cancelled while it is watched here (by the agent or a person) is
 *    not set again by this process; one cancelled by a person is renewed
 *    again only if that person undoes the cancel. One that expired or went
 *    away is set again. A worker that disconnects has its rule cancelled first.
 *    A mention rule the agent adds again itself is watched and renewed again.
 *
 * Pure: the network, the clock and the watcher are injected.
 */
import type { WakeRule, WakeRulePage } from "../../../../../shared/wake-rules.mjs";
import { localWakeTargetKey, type LocalWakeTarget } from "./host.js";
import type { LatestMessage, LocalWakeAnswer } from "./index.js";

/** `0` turns off the rule this server sets by itself; add_wake_rule still works. */
export const AUTO_LOCAL_WAKE_ENV = "LETAGENTS_LOCAL_WAKE_AUTO";
/** Shown to people beside the rule. */
export const AUTO_LOCAL_WAKE_NOTE = "Set by this agent's LetAgents MCP server: wakes its chat when a room message is for it. Cancel it to stop.";
/** How often a watched rule is checked, and renewed when it would expire within AUTO_LOCAL_WAKE_RENEW_WITHIN_MS. */
export const AUTO_LOCAL_WAKE_RENEW_MS = 6 * 60 * 60 * 1000;
/** A rule with more time left than this is not renewed yet (the server keeps a local rule 24 hours). */
export const AUTO_LOCAL_WAKE_RENEW_WITHIN_MS = 18 * 60 * 60 * 1000;
/** A rule a person just cancelled may still be restored (10 minutes): look again after this. */
export const AUTO_LOCAL_WAKE_CANCEL_RECHECK_MS = 15 * 60_000;
/** After a failure that may pass (network, server): try again at a later call. */
export const AUTO_LOCAL_WAKE_RETRY_MS = 2 * 60_000;
/** After a refusal that will not pass soon (no worker, no way into the chat, the rule cap). */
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
  /** The worker's agent's rules in the room: held ones, and those that ended in the past week. */
  agentRules(input: { roomId: string; sessionId: string }): Promise<WakeRulePage>;
  /** Add (or renew) room.message {mentions_me: true} for the worker, as a local rule. */
  save(input: { roomId: string; sessionId: string; note: string }): Promise<WakeRule>;
  arm(input: { rule: WakeRule; target: LocalWakeTarget; latest: LatestMessage }): Promise<LocalWakeAnswer>;
  /** Whether the watcher here already watches this rule (the agent may have armed it itself). */
  isArmed(ruleId: string): boolean;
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
  roomId?: string;
  ruleId?: string;
  retryAt?: number;
  renew?: { cancel(): void };
  /** The look or renewal in flight: a disconnect waits for it to clean up. */
  busy?: Promise<void>;
  /** The worker session is disconnecting: a rule set in flight is cancelled. */
  left?: boolean;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 160) : "error";
}

/** A refusal that will not pass soon: the rule cap (409) or another 4xx. */
function refused(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500;
}

/** Whether a held rule has AUTO_LOCAL_WAKE_RENEW_WITHIN_MS or less left (or no known expiry). */
function nearEnd(rule: Pick<WakeRule, "expires_at">, now: number): boolean {
  const expiresAt = rule.expires_at ? Date.parse(rule.expires_at) : NaN;
  return !Number.isFinite(expiresAt) || expiresAt - now <= AUTO_LOCAL_WAKE_RENEW_WITHIN_MS;
}

/** The agent's local mention rule: room.message, delivered to its own chat, for messages that are for it. */
export function isLocalMentionRule(rule: Pick<WakeRule, "event" | "arguments" | "delivery">): boolean {
  const args = (rule.arguments ?? {}) as Record<string, unknown>;
  return rule.event === "room.message" && rule.delivery?.kind === "local" && args.any !== true;
}

export class AutoLocalWake {
  private readonly entries = new Map<string, Entry>();
  /** Rules this server cancelled: each is cancelled once. */
  private readonly cancelled = new Set<string>();

  constructor(private readonly deps: AutoLocalWakeDeps) {}

  /**
   * A room tool call ran as this worker session in this chat. Sets the chat's
   * mention rule once; resolves when that attempt is over (tests wait on it).
   */
  async noteCall(target: LocalWakeTarget, sessionId: string): Promise<void> {
    const key = `${localWakeTargetKey(target)}\n${sessionId}`;
    const known = this.entries.get(key);
    if (known && (known.state !== "retry" || this.deps.now() < (known.retryAt ?? Infinity))) return;
    const entry: Entry = { key, state: "arming", target, sessionId };
    this.entries.set(key, entry);
    const busy = this.look(entry);
    entry.busy = busy;
    await busy;
    if (entry.busy === busy) delete entry.busy;
  }

  private async look(entry: Entry): Promise<void> {
    const { key, target, sessionId } = entry;
    // Still this look's to finish: not replaced, not left, not cancelled by the agent meanwhile.
    const current = () => this.entries.get(key) === entry && entry.state === "arming";
    const retry = (ms: number, why: string) => {
      if (!current()) return;
      entry.state = "retry";
      entry.retryAt = this.deps.now() + ms;
      this.deps.log(`auto: no mention rule for ${target.host} yet (${why}); trying again at a call after ${Math.round(ms / 1000)} s`);
    };
    /** The look ended early: a rule it set or armed does not stay when the worker left or the agent cancelled it. */
    const giveUp = async (roomId: string, rule: WakeRule, savedHere: boolean, armedHere: boolean) => {
      if (armedHere) this.deps.disarm(rule.id);
      if (entry.left || (entry.state === "off" && savedHere)) await this.cancelQuietly(roomId, sessionId, rule.id);
    };
    try {
      const roomId = this.deps.sessionRoom(sessionId);
      if (!roomId) return retry(AUTO_LOCAL_WAKE_REFUSED_RETRY_MS, "the call's worker session is not a current worker");
      entry.roomId = roomId;
      if (await this.deps.isLocalRoom(roomId)) {
        if (current()) entry.state = "off";
        return;
      }
      const blocked = await this.deps.needsAgent(target);
      if (blocked) return retry(AUTO_LOCAL_WAKE_REFUSED_RETRY_MS, blocked);
      const latest = await this.deps.latest(roomId);
      if (!current()) return;
      if (!latest.ok) return retry(AUTO_LOCAL_WAKE_RETRY_MS, "the room could not be read");
      const page = await this.deps.agentRules({ roomId, sessionId });
      if (!current()) return;
      let rule = page.active.find(isLocalMentionRule);
      let savedHere = false;
      if (rule) {
        // The agent's own (or an earlier automatic) rule: kept as it is, renewed now only when it nears its end.
        if (nearEnd(rule, this.deps.now())) {
          const heldId = rule.id;
          rule = await this.deps.save({ roomId, sessionId, note: rule.note ?? AUTO_LOCAL_WAKE_NOTE });
          // Cancelled just before the save: the server added a new rule, which is this look's own.
          savedHere = rule.id !== heldId;
        }
      } else {
        const personCancel = page.recent.find((recent) => isLocalMentionRule(recent)
          && recent.status === "cancelled" && recent.cancelled_by?.kind === "human");
        if (personCancel) {
          const cancelledAt = Date.parse(personCancel.updated_at);
          if (Number.isFinite(cancelledAt) && this.deps.now() - cancelledAt < AUTO_LOCAL_WAKE_CANCEL_RECHECK_MS) {
            return retry(AUTO_LOCAL_WAKE_CANCEL_RECHECK_MS, `${personCancel.cancelled_by!.label} just cancelled ${personCancel.id} and may undo it`);
          }
          entry.state = "off";
          this.deps.log(`auto: ${personCancel.cancelled_by!.label} cancelled this agent's mention rule ${personCancel.id}; this server does not add it again`);
          return;
        }
        rule = await this.deps.save({ roomId, sessionId, note: AUTO_LOCAL_WAKE_NOTE });
        savedHere = true;
      }
      if (!current()) return await giveUp(roomId, rule, savedHere, false);
      // The agent armed its own rule here already: it watches for the agent's chat as it is.
      if (!this.deps.isArmed(rule.id)) {
        const answer = await this.deps.arm({ rule, target, latest });
        if (!current()) return await giveUp(roomId, rule, savedHere, true);
        if (answer.status !== "armed") {
          // A way in that changed since the check (Antigravity way 2 wrote a watch file): nothing stays armed.
          if (answer.status === "needs_watcher") this.deps.disarm(rule.id);
          return retry(AUTO_LOCAL_WAKE_REFUSED_RETRY_MS, answer.status === "unavailable" ? answer.reason : answer.status);
        }
      }
      entry.state = "armed";
      entry.ruleId = rule.id;
      this.deps.log(`auto: mention rule ${rule.id} armed for ${target.host} in ${rule.room_id}`);
      this.scheduleRenew(entry);
    } catch (error) {
      retry(refused(error) ? AUTO_LOCAL_WAKE_REFUSED_RETRY_MS : AUTO_LOCAL_WAKE_RETRY_MS, reasonOf(error));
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
   * The agent cancelled one of its rules with cancel_wake_rule. A mention rule
   * is then not set again for that worker in this process, armed here or not
   * (for example, cancelled at the first call after a restart).
   */
  agentCancelled(target: LocalWakeTarget | null, sessionId: string, rule: Pick<WakeRule, "id" | "event" | "arguments" | "delivery">): void {
    if (!isLocalMentionRule(rule)) return;
    for (const entry of this.entries.values()) {
      if (entry.sessionId !== sessionId) continue;
      entry.renew?.cancel();
      delete entry.renew;
      entry.state = "off";
    }
    if (target) {
      const key = `${localWakeTargetKey(target)}\n${sessionId}`;
      if (!this.entries.has(key)) this.entries.set(key, { key, state: "off", target, sessionId });
    }
  }

  /**
   * The agent added a local mention rule itself with add_wake_rule (armed
   * here by that call). A worker held off by an earlier cancel, or waiting to
   * try again, is looked at again now, so its rule is renewed while this runs.
   */
  agentAdded(target: LocalWakeTarget | null, sessionId: string, rule: Pick<WakeRule, "id" | "event" | "arguments" | "delivery">): void {
    if (!isLocalMentionRule(rule)) return;
    for (const entry of [...this.entries.values()]) {
      if (entry.sessionId === sessionId && (entry.state === "off" || entry.state === "retry")) this.entries.delete(entry.key);
    }
    if (target) void this.noteCall(target, sessionId).catch(() => undefined);
  }

  /**
   * This worker session is disconnecting: cancel its mention rule first,
   * while the session can still do so. Waits at most a few seconds. The
   * worker's sessions in other rooms keep theirs.
   */
  async leave(sessionId: string): Promise<void> {
    const leaving = [...this.entries.values()].filter((entry) => entry.sessionId === sessionId);
    const waits: Promise<void>[] = [];
    const handled = new Set<string>();
    for (const entry of leaving) {
      this.entries.delete(entry.key);
      entry.left = true;
      entry.renew?.cancel();
      // A look or renewal in flight cancels what it set itself, while the session can still do so.
      if (entry.busy) waits.push(entry.busy.catch(() => undefined));
      const { ruleId, roomId } = entry;
      // The same rule armed for two chats is cancelled and taken off the watch once.
      if (entry.state !== "armed" || !ruleId || !roomId || handled.has(ruleId)) continue;
      handled.add(ruleId);
      waits.push(this.cancelQuietly(roomId, sessionId, ruleId).finally(() => this.deps.disarm(ruleId)));
    }
    if (!waits.length) return;
    let timer: { cancel(): void } | undefined;
    await Promise.race([
      Promise.allSettled(waits),
      new Promise<void>((resolve) => { timer = this.deps.setTimer(resolve, AUTO_LOCAL_WAKE_LEAVE_WAIT_MS); }),
    ]);
    timer?.cancel();
  }

  stop(): void {
    for (const entry of this.entries.values()) entry.renew?.cancel();
    this.entries.clear();
  }

  private async cancelQuietly(roomId: string, sessionId: string, ruleId: string): Promise<void> {
    // The same rule armed for two chats, or cancelled by a leave and by its look, is cancelled once.
    if (this.cancelled.has(ruleId)) return;
    this.cancelled.add(ruleId);
    await this.deps.cancel({ roomId, sessionId, ruleId })
      .catch((error: unknown) => this.deps.log(`auto: could not cancel ${ruleId} (${reasonOf(error)}); it expires within a day`));
  }

  private scheduleRenew(entry: Entry, ms = AUTO_LOCAL_WAKE_RENEW_MS): void {
    entry.renew?.cancel();
    entry.renew = this.deps.setTimer(() => {
      delete entry.renew;
      const busy = this.renew(entry);
      entry.busy = busy;
      void busy.finally(() => { if (entry.busy === busy) delete entry.busy; });
    }, ms);
  }

  /**
   * Look at the rule on the server. Held: add it again when it would expire
   * soon (keeping its note). Cancelled: look again after the undo window (the
   * watcher reports the cancel then). Ended any other way: add it anew.
   */
  private async renew(entry: Entry): Promise<void> {
    const live = () => this.entries.get(entry.key) === entry && entry.state === "armed";
    if (!live() || !entry.roomId || !entry.ruleId) return;
    const { roomId, sessionId } = entry;
    if (!this.deps.sessionRoom(sessionId)) {
      this.deps.log(`auto: not renewing ${entry.ruleId}: its worker session ended; it expires within a day`);
      return;
    }
    try {
      const page = await this.deps.agentRules({ roomId, sessionId });
      if (!live()) return;
      const held = page.active.find((rule) => rule.id === entry.ruleId);
      if (held) {
        if (nearEnd(held, this.deps.now())) await this.deps.save({ roomId, sessionId, note: held.note ?? AUTO_LOCAL_WAKE_NOTE });
        if (live()) this.scheduleRenew(entry);
        return;
      }
      const ended = page.recent.find((rule) => rule.id === entry.ruleId);
      if (ended?.status === "cancelled") return this.scheduleRenew(entry, AUTO_LOCAL_WAKE_CANCEL_RECHECK_MS);
      const rule = await this.deps.save({ roomId, sessionId, note: AUTO_LOCAL_WAKE_NOTE });
      // Left (disconnected) while this was adding it: the new rule goes too.
      if (!live()) return entry.left ? await this.cancelQuietly(roomId, sessionId, rule.id) : undefined;
      const latest = await this.deps.latest(roomId);
      const answer = await this.deps.arm({ rule, target: entry.target, latest });
      if (!live()) {
        this.deps.disarm(rule.id);
        return entry.left ? await this.cancelQuietly(roomId, sessionId, rule.id) : undefined;
      }
      if (answer.status !== "armed") {
        if (answer.status === "needs_watcher") this.deps.disarm(rule.id);
        throw new Error(answer.status === "unavailable" ? answer.reason : answer.status);
      }
      entry.ruleId = rule.id;
      this.scheduleRenew(entry);
    } catch (error) {
      this.deps.log(`auto: renewing ${entry.ruleId} failed (${reasonOf(error)}); trying again later`);
      if (live()) this.scheduleRenew(entry, AUTO_LOCAL_WAKE_REFUSED_RETRY_MS);
    }
  }
}
