/**
 * Watches a room for the wake notices of rules armed in this process, and
 * hands each one to the chat that made the rule (docs/plans/local-mcp-wake.md).
 *
 * - It runs per room, only while an armed rule waits, and stops after: when
 *   the notice ends the rule, when the rule is cancelled here, or when the
 *   rule's expiry has passed (a rule cancelled elsewhere posts no notice).
 * - Every watch starts from a known message (or a room known to be empty), so
 *   it never reads a room's history from the oldest message.
 * - It polls without the agent's delivery headers: a wake notice is a visible
 *   room message that names its rule id, so the agent's presence is untouched.
 * - The text sent into the chat is fixed and carries ids only.
 * - A notice the same chat already read through its own tools is not sent
 *   again; a notice waits a short grace period first, so a chat that is
 *   reading the room right now gets it there instead.
 * - At most one wake per chat per 30 s (later notices fold into it) and 20 an
 *   hour (more wait for the hour to free up). A failed delivery is tried twice
 *   more, 30 s apart.
 */
import { WAKE_NOTICE_SOURCE } from "../../../../../shared/wake-rules.mjs";
import { deliverLocalWake, type LocalWakeDelivery } from "./deliver.js";
import { localWakeTargetKey, type LocalWakeTarget } from "./host.js";

export const LOCAL_WAKE_GRACE_MS = 15_000;
export const LOCAL_WAKE_MIN_INTERVAL_MS = 30_000;
export const LOCAL_WAKE_MAX_PER_HOUR = 20;
export const LOCAL_WAKE_POLL_TIMEOUT_MS = 60_000;
export const LOCAL_WAKE_DELIVERY_ATTEMPTS = 3;
/** How long past its expiry a rule is still watched: the server posts the expiry notice at expiry. */
export const LOCAL_WAKE_EXPIRY_MARGIN_MS = 5 * 60_000;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;
const HOUR_MS = 60 * 60 * 1000;
const SEEN_LIMIT = 500;
const HANDLED_LIMIT = 500;
const RECENT_NOTICE_TTL_MS = 5 * 60 * 1000;
const RECENT_NOTICE_LIMIT = 100;

/** The first line of every wake notice names its rule (shared/wake-rules.mjs formatWakeNotice). */
const RULE_IN_FIRST_LINE = /^Your (?:repeating )?wake rule (wake_[a-z0-9]{1,40}) (?:fired|ended|expired|reached)\b/;
const RULE_ENDED_FIRST_LINE = /^Your (?:repeating )?wake rule wake_[a-z0-9]{1,40} (?:ended because|expired without firing|reached its expiry)\b/;
const RULE_FINISHED_LAST_LINE = /^This rule is finished\b/;
/** A room id that may be written into a chat; anything else is named through the rule. */
const SAFE_ROOM_ID = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,199}$/;

export interface LocalWakePollPage {
  messages: unknown[];
  last_observed_message_id?: string | null;
}

export interface LocalWakeWatcherDeps {
  /** One long-poll of the room after `after`; null only for a room that was empty when the rule was made. */
  pollRoom(roomId: string, after: string | null, timeoutMs: number, signal: AbortSignal): Promise<LocalWakePollPage>;
  deliver(target: LocalWakeTarget, text: string): Promise<LocalWakeDelivery>;
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  setTimer(callback: () => void, ms: number): { cancel(): void };
  log(line: string): void;
}

export interface ArmLocalWakeInput {
  ruleId: string;
  roomId: string;
  repeat: boolean;
  target: LocalWakeTarget;
  /** The newest room message before the rule was made, or null when the room had none. */
  cursor: string | null;
  /** When the rule expires (ms since epoch), if it does. */
  expiresAt?: number | null;
}

interface ArmedRule extends ArmLocalWakeInput { armedAt: number }

interface RoomWatch {
  roomId: string;
  cursor: string | null;
  rules: Map<string, ArmedRule>;
  abort: AbortController;
  running: boolean;
}

interface PendingItem { ruleId: string; roomId: string; messageId: string; after: string | null }

interface PendingWake {
  target: LocalWakeTarget;
  items: PendingItem[];
  attempts: number;
  timer: { cancel(): void } | null;
  /** A delivery is running: new items wait in `items`, and no second timer starts. */
  inFlight: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value : null;
}

function noticeLines(message: Record<string, unknown>): string[] {
  return (stringField(message, "text") ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
}

/** The rule a room message is a wake notice for, or null for any other message. */
export function wakeNoticeRuleId(message: unknown): string | null {
  if (!isRecord(message)) return null;
  if (message.source !== WAKE_NOTICE_SOURCE) return null;
  const sender = stringField(message, "sender");
  if (sender && sender !== "letagents") return null;
  return RULE_IN_FIRST_LINE.exec(noticeLines(message)[0] ?? "")?.[1] ?? null;
}

/**
 * Whether a notice ends its rule. Only the first line (ended, expired) and the
 * last line ("This rule is finished") count: the lines between hold the
 * agent's note and GitHub names, which anyone who names a CI job can write.
 */
export function wakeNoticeFinishesRule(message: unknown): boolean {
  if (!isRecord(message)) return false;
  const lines = noticeLines(message);
  return RULE_ENDED_FIRST_LINE.test(lines[0] ?? "") || RULE_FINISHED_LAST_LINE.test(lines.at(-1) ?? "");
}

/** The fixed text a chat receives: ids only, never room text. */
export function localWakeText(items: readonly PendingItem[]): string {
  const roomId = items[0]!.roomId;
  const ruleIds = [...new Set(items.map((item) => item.ruleId))];
  const after = items[0]!.after;
  const safeRoom = SAFE_ROOM_ID.test(roomId) ? roomId : null;
  const where = safeRoom ? `room ${safeRoom}` : "the room where you added it";
  const read = safeRoom
    ? `Read it with wait_for_messages (room_id ${safeRoom}${after ? `, after_message_id ${after}` : ""})`
    : `Read it with wait_for_messages in that room${after ? ` (after_message_id ${after})` : ""}`;
  const head = ruleIds.length === 1
    ? `LetAgents wake: a wake notice for your rule ${ruleIds[0]} is in ${where} (message ${items[items.length - 1]!.messageId}).`
    : `LetAgents wake: wake notices for your rules ${ruleIds.slice(0, 5).join(", ")} are in ${where}.`;
  return `${head} ${read}, act on it, reply in the room, then end your turn.`;
}

function trimSet(set: Set<string>, limit: number): void {
  while (set.size > limit) set.delete(set.values().next().value!);
}

export class LocalWakeWatcher {
  private readonly rooms = new Map<string, RoomWatch>();
  /** Message ids each chat (target key + room) read through its own tools. */
  private readonly seenByChat = new Map<string, Set<string>>();
  /** Notice message ids already scheduled, per room, so a replayed notice wakes no one twice. */
  private readonly handled = new Map<string, Set<string>>();
  private readonly pending = new Map<string, PendingWake>();
  private readonly sent = new Map<string, number[]>();
  /** Notices of rules not (yet) armed here, kept briefly for a rule that fires while it is being armed. */
  private readonly recentNotices = new Map<string, { item: PendingItem; finishes: boolean; at: number }>();

  constructor(private readonly deps: LocalWakeWatcherDeps) {}

  /** Start (or keep) watching for this rule's wake notice. Idempotent per rule id. */
  arm(input: ArmLocalWakeInput): void {
    const early = this.recentNotices.get(input.ruleId);
    if (early) {
      // The rule fired before it was armed (a watch for another rule saw it).
      this.recentNotices.delete(input.ruleId);
      this.markHandled(early.item.roomId, early.item.messageId);
      this.schedule(input.target, early.item);
      if (!input.repeat || early.finishes) {
        this.deps.log(`armed ${input.ruleId}: its notice was already in ${input.roomId}`);
        return;
      }
    }
    let room = this.rooms.get(input.roomId);
    if (!room || room.abort.signal.aborted) {
      room = { roomId: input.roomId, cursor: input.cursor, rules: new Map(), abort: new AbortController(), running: false };
      this.rooms.set(input.roomId, room);
    } else if (!room.running && input.cursor) {
      room.cursor = input.cursor;
    }
    if (!room.rules.has(input.ruleId)) room.rules.set(input.ruleId, { ...input, armedAt: this.deps.now() });
    this.deps.log(`armed ${input.ruleId} in ${input.roomId} for ${input.target.host}`);
    if (!room.running) this.start(room);
  }

  /** Stop watching for a rule, for example after cancel_wake_rule. */
  disarm(ruleId: string): void {
    for (const room of this.rooms.values()) {
      if (room.rules.delete(ruleId)) this.deps.log(`disarmed ${ruleId}`);
      if (room.rules.size === 0) room.abort.abort();
    }
  }

  armedRuleIds(): string[] {
    return [...this.rooms.values()].flatMap((room) => [...room.rules.keys()]);
  }

  /** Messages one chat got through its own tools; their notices are not sent to that chat again. */
  noteReturnedToAgent(targetKey: string | null, roomId: string | null | undefined, messageIds: Iterable<string>): void {
    if (!roomId || !targetKey) return;
    const key = `${targetKey}\n${roomId}`;
    let seen = this.seenByChat.get(key);
    if (!seen) { seen = new Set(); this.seenByChat.set(key, seen); }
    for (const id of messageIds) seen.add(id);
    trimSet(seen, SEEN_LIMIT);
  }

  stopAll(): void {
    for (const room of this.rooms.values()) room.abort.abort();
    for (const wake of this.pending.values()) wake.timer?.cancel();
    this.rooms.clear();
    this.pending.clear();
  }

  private start(room: RoomWatch): void {
    void this.run(room).catch((error: unknown) => {
      this.deps.log(`watch of ${room.roomId} stopped on an error: ${error instanceof Error ? error.message.slice(0, 120) : "error"}`);
    });
  }

  private seenBy(target: LocalWakeTarget, roomId: string, messageId: string): boolean {
    return this.seenByChat.get(`${localWakeTargetKey(target)}\n${roomId}`)?.has(messageId) ?? false;
  }

  private pruneExpired(room: RoomWatch): void {
    const now = this.deps.now();
    for (const [ruleId, rule] of room.rules) {
      if (rule.expiresAt && now > rule.expiresAt + LOCAL_WAKE_EXPIRY_MARGIN_MS) {
        room.rules.delete(ruleId);
        this.deps.log(`stopped watching ${ruleId}: it expired`);
      }
    }
  }

  private async run(room: RoomWatch): Promise<void> {
    room.running = true;
    let retryMs = RETRY_MIN_MS;
    try {
      while (!room.abort.signal.aborted) {
        this.pruneExpired(room);
        if (room.rules.size === 0) break;
        try {
          const page = await this.deps.pollRoom(room.roomId, room.cursor, LOCAL_WAKE_POLL_TIMEOUT_MS, room.abort.signal);
          this.handlePage(room, page);
          retryMs = RETRY_MIN_MS;
        } catch (error) {
          if (room.abort.signal.aborted) break;
          this.deps.log(`poll of ${room.roomId} failed (${error instanceof Error ? error.message.slice(0, 120) : "error"}); retry in ${retryMs / 1000} s`);
          await this.deps.sleep(retryMs, room.abort.signal).catch(() => undefined);
          retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
        }
      }
    } finally {
      room.running = false;
      if (this.rooms.get(room.roomId) === room) {
        if (room.rules.size === 0) this.rooms.delete(room.roomId);
        // A rule armed while the loop was leaving: watch again, after a pause,
        // so an error thrown before any await cannot restart in a tight loop.
        else if (!room.abort.signal.aborted) {
          this.deps.setTimer(() => {
            if (this.rooms.get(room.roomId) === room && !room.running && !room.abort.signal.aborted) this.start(room);
          }, RETRY_MIN_MS);
        }
      }
    }
  }

  private handlePage(room: RoomWatch, page: unknown): void {
    if (!isRecord(page)) throw new Error("the poll answered no page");
    const messages = Array.isArray(page.messages) ? page.messages : [];
    let previous = room.cursor;
    const handled = this.handledIn(room.roomId);
    for (const message of messages) {
      const id = isRecord(message) ? stringField(message, "id") : null;
      if (!id) continue;
      const ruleId = wakeNoticeRuleId(message);
      if (ruleId && !handled.has(id)) {
        const rule = room.rules.get(ruleId);
        const item = { ruleId, roomId: room.roomId, messageId: id, after: previous };
        if (rule) {
          handled.add(id);
          this.schedule(rule.target, item);
          if (!rule.repeat || wakeNoticeFinishesRule(message)) room.rules.delete(rule.ruleId);
        } else {
          this.rememberNotice(ruleId, item, wakeNoticeFinishesRule(message));
        }
      }
      previous = id;
    }
    trimSet(handled, HANDLED_LIMIT);
    const observed = typeof page.last_observed_message_id === "string" ? page.last_observed_message_id : null;
    room.cursor = observed ?? previous ?? room.cursor;
  }

  private handledIn(roomId: string): Set<string> {
    let handled = this.handled.get(roomId);
    if (!handled) { handled = new Set(); this.handled.set(roomId, handled); }
    return handled;
  }

  private markHandled(roomId: string, messageId: string): void {
    const handled = this.handledIn(roomId);
    handled.add(messageId);
    trimSet(handled, HANDLED_LIMIT);
  }

  private rememberNotice(ruleId: string, item: PendingItem, finishes: boolean): void {
    const now = this.deps.now();
    for (const [id, notice] of this.recentNotices) if (now - notice.at > RECENT_NOTICE_TTL_MS) this.recentNotices.delete(id);
    this.recentNotices.set(ruleId, { item, finishes, at: now });
    while (this.recentNotices.size > RECENT_NOTICE_LIMIT) this.recentNotices.delete(this.recentNotices.keys().next().value!);
  }

  private schedule(target: LocalWakeTarget, item: PendingItem): void {
    const key = localWakeTargetKey(target);
    const wake = this.pending.get(key) ?? { target, items: [], attempts: 0, timer: null, inFlight: false };
    if (!wake.items.some((existing) => sameItem(existing, item))) wake.items.push(item);
    this.pending.set(key, wake);
    // A running delivery arms the next timer itself when it ends.
    if (wake.timer || wake.inFlight) return;
    const now = this.deps.now();
    const last = this.sent.get(key)?.at(-1) ?? 0;
    this.armTimer(key, wake, Math.max(now + LOCAL_WAKE_GRACE_MS, last + LOCAL_WAKE_MIN_INTERVAL_MS) - now);
  }

  /** The one timer of a chat's pending wake; arming again replaces it. */
  private armTimer(key: string, wake: PendingWake, ms: number): void {
    wake.timer?.cancel();
    wake.timer = this.deps.setTimer(() => {
      wake.timer = null;
      void this.flush(key).catch((error: unknown) => {
        this.deps.log(`wake failed: ${error instanceof Error ? error.message.slice(0, 120) : "error"}`);
      });
    }, ms);
  }

  private async flush(key: string): Promise<void> {
    const wake = this.pending.get(key);
    if (!wake || wake.inFlight) return;
    wake.items = wake.items.filter((item) => !this.seenBy(wake.target, item.roomId, item.messageId));
    if (wake.items.length === 0) {
      this.pending.delete(key);
      this.deps.log("skipped a wake: the chat already read the notice");
      return;
    }
    const now = this.deps.now();
    const history = (this.sent.get(key) ?? []).filter((at) => now - at < HOUR_MS);
    this.sent.set(key, history);
    if (history.length >= LOCAL_WAKE_MAX_PER_HOUR) {
      const freeAt = history[0]! + HOUR_MS;
      this.deps.log(`deferred a wake for ${wake.items.map((item) => item.ruleId).join(", ")}: ${LOCAL_WAKE_MAX_PER_HOUR} wakes in the last hour`);
      this.armTimer(key, wake, freeAt - now);
      return;
    }
    // One room per wake text: items from another room get their own wake.
    // The batch is a snapshot: items that arrive during the delivery stay pending.
    const batch = wake.items.filter((item) => item.roomId === wake.items[0]!.roomId);
    wake.attempts += 1;
    wake.inFlight = true;
    let result: LocalWakeDelivery;
    try {
      result = await this.deps.deliver(wake.target, localWakeText(batch)).catch((error: unknown) => ({
        ok: false, detail: error instanceof Error ? error.message.slice(0, 120) : "error",
      }));
    } finally {
      wake.inFlight = false;
    }
    const rules = batch.map((item) => item.ruleId).join(", ");
    this.deps.log(`wake for ${rules} via ${wake.target.host}: ${result.ok ? "sent" : "failed"} (${result.detail}), attempt ${wake.attempts}`);
    if (result.ok || wake.attempts >= LOCAL_WAKE_DELIVERY_ATTEMPTS) {
      if (result.ok) history.push(this.deps.now());
      wake.items = wake.items.filter((item) => !batch.some((sent) => sameItem(sent, item)));
      wake.attempts = 0;
    }
    if (this.pending.get(key) !== wake) return; // stopAll() ran meanwhile
    if (wake.items.length === 0) {
      wake.timer?.cancel();
      this.pending.delete(key);
      return;
    }
    this.armTimer(key, wake, LOCAL_WAKE_MIN_INTERVAL_MS);
  }
}

function sameItem(left: PendingItem, right: PendingItem): boolean {
  return left.roomId === right.roomId && left.messageId === right.messageId;
}

export function defaultLocalWakeWatcherDeps(pollRoom: LocalWakeWatcherDeps["pollRoom"]): LocalWakeWatcherDeps {
  return {
    pollRoom,
    deliver: (target, text) => deliverLocalWake(target, text),
    now: () => Date.now(),
    sleep: (ms, signal) => new Promise<void>((resolve, reject) => {
      const onAbort = () => { clearTimeout(timer); reject(new Error("aborted")); };
      const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
      timer.unref?.();
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }),
    setTimer(callback, ms) {
      const timer = setTimeout(callback, Math.max(0, ms));
      timer.unref?.();
      return { cancel: () => clearTimeout(timer) };
    },
    log: (line) => console.error(`[local wake] ${line}`),
  };
}
