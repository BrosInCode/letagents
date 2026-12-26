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
 * - A local room.message rule (`kind: "messages"`) posts no notice: the server
 *   queues each message for the agent, and the watcher claims them after every
 *   poll answer. A claimed message is a wake item like a notice.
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
  /** `ruleIds`: the rules this wake is for (Antigravity way 2 writes one file per rule). */
  deliver(target: LocalWakeTarget, text: string, ruleIds: readonly string[]): Promise<LocalWakeDelivery>;
  /** A local room.message rule's queued matches, claimed for this account. */
  claimLocal(roomId: string, ruleId: string, signal: AbortSignal): Promise<LocalWakeClaim>;
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  setTimer(callback: () => void, ms: number): { cancel(): void };
  log(line: string): void;
  /**
   * A rule is no longer watched here and nothing of it waits to go out: why
   * (`cancelled`, `expired`, `gone`, `ended`, or the rule's status).
   */
  ruleDone?(ruleId: string, reason: string): void;
}

/** What the server answers a claim with (src/api/wake-rules/local-delivery.ts). */
export interface LocalWakeClaim {
  rule_status: string;
  rule_expires_at?: string | null;
  /** `first_message_id`: the oldest match folded into the delivery (older servers leave it out). */
  deliveries: Array<{ message_id: string; first_message_id?: string; match_count: number }>;
}

/** How long a rule cancelled elsewhere is still claimed: a person can undo a cancel for 10 minutes. */
export const LOCAL_WAKE_CANCEL_UNDO_MS = 10 * 60_000;
/**
 * Jev routes an untagged message a few seconds after it arrives (one model
 * call, 5 s at most), so a match it adds lands after the poll answer: claim
 * once more this long after the last answer that carried messages.
 */
export const LOCAL_WAKE_ROUTING_RECLAIM_MS = 8_000;
/** And once more, for a routing queue that ran late; the poll timeout is the last backstop. */
export const LOCAL_WAKE_ROUTING_RECLAIM_LATE_MS = 25_000;

export interface ArmLocalWakeInput {
  ruleId: string;
  roomId: string;
  repeat: boolean;
  /** `notice` (default): wait for the rule's wake notice. `messages`: claim a local room.message rule's matches. */
  kind?: "notice" | "messages";
  target: LocalWakeTarget;
  /** The newest room message before the rule was made, or null when the room had none. */
  cursor: string | null;
  /** When the rule expires (ms since epoch), if it does. */
  expiresAt?: number | null;
}

interface ArmedRule extends ArmLocalWakeInput {
  armedAt: number;
  /** Messages rules: when a claim first said the rule was cancelled (a person may still undo it). */
  cancelledSeenAt?: number;
}

interface RoomWatch {
  roomId: string;
  cursor: string | null;
  rules: Map<string, ArmedRule>;
  abort: AbortController;
  running: boolean;
  /** The late claims for a message routing may still route (see LOCAL_WAKE_ROUTING_RECLAIM_MS). */
  lateClaims?: Array<{ cancel(): void }>;
}

interface PendingItem {
  ruleId: string;
  roomId: string;
  messageId: string;
  after: string | null;
  /** `message`: a room message for the agent (a local room.message rule), not a wake notice. */
  kind?: "notice" | "message";
  /** Matches folded into a message item. */
  count?: number;
  /** Other rules the same message woke for (a notice that is also a message for the agent): they share this wake. */
  alsoRules?: string[];
}

function itemRules(item: PendingItem): string[] {
  return [item.ruleId, ...(item.alsoRules ?? [])];
}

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

const MESSAGE_ID = /^msg_(\d+)$/;

function messageNumber(id: string | null): number | null {
  const match = id ? MESSAGE_ID.exec(id) : null;
  return match ? Number(match[1]) : null;
}

/** The message just before this one, as a read cursor; null before the room's first message. */
function messageBefore(id: string): string | null {
  const number = messageNumber(id);
  return number !== null && number > 1 ? `msg_${number - 1}` : null;
}

/** The read cursor that reaches every item: the lowest `after` (no `after` reads from the start). */
function lowestAfter(items: readonly PendingItem[]): string | null {
  let lowest: { id: string; number: number } | null = null;
  for (const item of items) {
    const number = messageNumber(item.after);
    if (number === null) return null;
    if (!lowest || number < lowest.number) lowest = { id: item.after!, number };
  }
  return lowest?.id ?? null;
}

/** The fixed text a chat receives: ids only, never room text. */
export function localWakeText(items: readonly PendingItem[], options: { restartWatcher?: boolean } = {}): string {
  const roomId = items[0]!.roomId;
  const notices = items.filter((item) => item.kind !== "message");
  const messages = items.filter((item) => item.kind === "message")
    .sort((left, right) => (messageNumber(left.messageId) ?? 0) - (messageNumber(right.messageId) ?? 0));
  const ruleIds = [...new Set(notices.map((item) => item.ruleId))];
  const after = lowestAfter(items);
  const safeRoom = SAFE_ROOM_ID.test(roomId) ? roomId : null;
  const where = safeRoom ? `room ${safeRoom}` : "the room where you added it";
  const read = safeRoom
    ? `Read it with wait_for_messages (room_id ${safeRoom}${after ? `, after_message_id ${after}` : ""})`
    : `Read it with wait_for_messages in that room${after ? ` (after_message_id ${after})` : ""}`;
  const parts: string[] = [];
  if (ruleIds.length === 1) parts.push(`a wake notice for your rule ${ruleIds[0]} is in ${where} (message ${notices[notices.length - 1]!.messageId})`);
  else if (ruleIds.length > 1) parts.push(`wake notices for your rules ${ruleIds.slice(0, 5).join(", ")} are in ${where}`);
  if (messages.length) {
    const newest = messages[messages.length - 1]!.messageId;
    const count = messages.reduce((sum, item) => sum + (item.count ?? 1), 0);
    parts.push(count === 1 ? `a message for you is in ${where} (message ${newest})` : `messages for you are in ${where} (newest ${newest})`);
  }
  const head = `LetAgents wake: ${parts.join("; ")}.`;
  const tail = options.restartWatcher ? " Start the wake-watch command again before you end your turn." : "";
  // A wake can arrive while the chat is busy (the mention rule is set for it): it goes back to that work after.
  return `${head} ${read}, act on it, reply in the room, then go on with any work you were doing or end your turn.${tail}`;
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
  /** Why a rule stopped being watched, kept until nothing of it waits to go out. */
  private readonly ending = new Map<string, string>();

  constructor(private readonly deps: LocalWakeWatcherDeps) {}

  /** Start (or keep) watching for this rule's wake notice. Idempotent per rule id. */
  arm(input: ArmLocalWakeInput): void {
    const kind = input.kind ?? "notice";
    const early = kind === "notice" ? this.recentNotices.get(input.ruleId) : undefined;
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
    const armed = room.rules.get(input.ruleId);
    if (!armed) room.rules.set(input.ruleId, { ...input, kind, armedAt: this.deps.now() });
    else {
      // Added again: the server renewed it (a later expiry), and the call may come from another way in.
      armed.expiresAt = input.expiresAt ?? null;
      if (localWakeTargetKey(armed.target) !== localWakeTargetKey(input.target)) {
        this.deps.log(`${input.ruleId} now wakes another chat (${input.target.host}): the same worker is used there`);
      }
      armed.target = input.target;
      armed.repeat = input.repeat;
      delete armed.cancelledSeenAt;
    }
    this.ending.delete(input.ruleId);
    this.deps.log(`armed ${input.ruleId} in ${input.roomId} for ${input.target.host}`);
    if (!room.running) this.start(room);
  }

  /** Stop watching for a rule, for example after cancel_wake_rule. */
  disarm(ruleId: string): void {
    for (const room of this.rooms.values()) {
      if (room.rules.delete(ruleId)) this.deps.log(`disarmed ${ruleId}`);
      if (room.rules.size === 0) room.abort.abort();
    }
    this.finishRule(ruleId, "cancelled");
  }

  private isArmed(ruleId: string): boolean {
    for (const room of this.rooms.values()) if (room.rules.has(ruleId)) return true;
    return false;
  }

  private hasPending(ruleId: string): boolean {
    for (const wake of this.pending.values()) if (wake.items.some((item) => itemRules(item).includes(ruleId))) return true;
    return false;
  }

  /**
   * A rule left the watch (`reason`), or a wake of it went out or was dropped
   * (no reason: keep the one given before). Done once it is not watched and
   * nothing of it waits to go out, so a wake-watch file outlives no wake.
   */
  private finishRule(ruleId: string, reason?: string): void {
    if (reason) this.ending.set(ruleId, reason);
    if (this.isArmed(ruleId) || this.hasPending(ruleId)) return;
    const why = this.ending.get(ruleId) ?? "ended";
    this.ending.delete(ruleId);
    this.deps.ruleDone?.(ruleId, why);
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
        this.finishRule(ruleId, "expired");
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
          const carriedMessages = this.handlePage(room, page);
          // Every answer, a timeout too: a match the account cannot see in the room is still claimed.
          await this.claimMessages(room);
          if (carriedMessages) this.scheduleLateClaim(room);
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

  /** Whether the answer carried messages. */
  private handlePage(room: RoomWatch, page: unknown): boolean {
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
    return messages.length > 0;
  }

  /** Two more claims a little after the last messages, for a match routing adds after the send (Jev). */
  private scheduleLateClaim(room: RoomWatch): void {
    if (![...room.rules.values()].some((rule) => rule.kind === "messages")) return;
    for (const timer of room.lateClaims ?? []) timer.cancel();
    room.lateClaims = [LOCAL_WAKE_ROUTING_RECLAIM_MS, LOCAL_WAKE_ROUTING_RECLAIM_LATE_MS].map((ms) => this.deps.setTimer(() => {
      if (room.abort.signal.aborted || this.rooms.get(room.roomId) !== room) return;
      void this.claimMessages(room).catch((error: unknown) => {
        this.deps.log(`late claim in ${room.roomId} failed: ${error instanceof Error ? error.message.slice(0, 120) : "error"}`);
      });
    }, ms));
  }

  /** Claim the queued matches of this room's local room.message rules, and schedule a wake for each. */
  private async claimMessages(room: RoomWatch): Promise<void> {
    for (const rule of [...room.rules.values()]) {
      if (rule.kind !== "messages" || room.abort.signal.aborted) continue;
      let claim: LocalWakeClaim;
      try {
        claim = await this.deps.claimLocal(room.roomId, rule.ruleId, room.abort.signal);
      } catch (error) {
        if (room.abort.signal.aborted) return;
        const status = (error as { status?: unknown }).status;
        if (status === 404) {
          room.rules.delete(rule.ruleId);
          this.deps.log(`stopped watching ${rule.ruleId}: the server no longer has it`);
          this.finishRule(rule.ruleId, "gone");
        } else {
          this.deps.log(`claim for ${rule.ruleId} failed (${error instanceof Error ? error.message.slice(0, 120) : "error"})`);
        }
        continue;
      }
      if (!isRecord(claim) || typeof claim.rule_status !== "string" || !Array.isArray(claim.deliveries)) {
        this.deps.log(`claim for ${rule.ruleId} answered no claim`);
        continue;
      }
      // Adding the rule again (here or elsewhere) renews it: follow the server's expiry.
      if (typeof claim.rule_expires_at === "string") {
        const expiresAt = Date.parse(claim.rule_expires_at);
        if (Number.isFinite(expiresAt)) rule.expiresAt = expiresAt;
      }
      for (const delivery of claim.deliveries) {
        if (!isRecord(delivery) || typeof delivery.message_id !== "string" || !MESSAGE_ID.test(delivery.message_id)) continue;
        const first = typeof delivery.first_message_id === "string" && MESSAGE_ID.test(delivery.first_message_id)
          ? delivery.first_message_id
          : delivery.message_id;
        this.schedule(rule.target, {
          ruleId: rule.ruleId,
          roomId: room.roomId,
          messageId: delivery.message_id,
          // Just before the oldest match folded into it: the read reaches every one.
          after: messageBefore(first),
          kind: "message",
          count: Math.max(1, Number(delivery.match_count) || 1),
        });
      }
      if (claim.rule_status === "active") {
        delete rule.cancelledSeenAt;
      } else if (claim.rule_status === "cancelled" && (rule.cancelledSeenAt ??= this.deps.now()) + LOCAL_WAKE_CANCEL_UNDO_MS > this.deps.now()) {
        // A person can still undo the cancel: keep claiming until the undo window is over.
      } else {
        // Ended elsewhere (the web app): what it claimed still goes out.
        room.rules.delete(rule.ruleId);
        this.deps.log(`stopped watching ${rule.ruleId}: it is ${claim.rule_status}`);
        this.finishRule(rule.ruleId, claim.rule_status);
      }
    }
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
    const existing = wake.items.find((pending) => sameItem(pending, item));
    if (!existing) wake.items.push(item);
    // The same message for two rules: one wake, and both rules share it (each gets its wake file, each finishes).
    else if (!itemRules(existing).includes(item.ruleId)) (existing.alsoRules ??= []).push(item.ruleId);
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
    const unseen = wake.items.filter((item) => !this.seenBy(wake.target, item.roomId, item.messageId));
    const read = wake.items.filter((item) => !unseen.includes(item));
    wake.items = unseen;
    if (wake.items.length === 0) {
      this.pending.delete(key);
      this.deps.log("skipped a wake: the chat already read the notice");
    }
    for (const ruleId of new Set(read.flatMap(itemRules))) this.finishRule(ruleId);
    if (wake.items.length === 0) return;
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
    const ruleIds = [...new Set(batch.flatMap(itemRules))];
    // Way 2: the agent's wake-watch command ends with this wake; one that still waits needs a new one.
    const restartWatcher = wake.target.host === "antigravity" && wake.target.via === "terminal"
      && ruleIds.some((ruleId) => this.isArmed(ruleId));
    wake.attempts += 1;
    wake.inFlight = true;
    let result: LocalWakeDelivery;
    try {
      result = await this.deps.deliver(wake.target, localWakeText(batch, { restartWatcher }), ruleIds).catch((error: unknown) => ({
        ok: false, detail: error instanceof Error ? error.message.slice(0, 120) : "error",
      }));
    } finally {
      wake.inFlight = false;
    }
    this.deps.log(`wake for ${ruleIds.join(", ")} via ${wake.target.host}: ${result.ok ? "sent" : "failed"} (${result.detail}), attempt ${wake.attempts}`);
    const settled = result.ok || wake.attempts >= LOCAL_WAKE_DELIVERY_ATTEMPTS;
    if (settled) {
      if (result.ok) history.push(this.deps.now());
      wake.items = wake.items.filter((item) => !batch.some((sent) => sameItem(sent, item)));
      wake.attempts = 0;
    }
    if (this.pending.get(key) !== wake) return; // stopAll() ran meanwhile
    if (wake.items.length === 0) {
      wake.timer?.cancel();
      this.pending.delete(key);
    } else {
      this.armTimer(key, wake, LOCAL_WAKE_MIN_INTERVAL_MS);
    }
    // A rule that left the watch is done here once nothing of it waits.
    if (settled) for (const ruleId of ruleIds) this.finishRule(ruleId);
  }
}

function sameItem(left: PendingItem, right: PendingItem): boolean {
  return left.roomId === right.roomId && left.messageId === right.messageId;
}

export function defaultLocalWakeWatcherDeps(
  pollRoom: LocalWakeWatcherDeps["pollRoom"],
  claimLocal: LocalWakeWatcherDeps["claimLocal"],
  ruleDone?: LocalWakeWatcherDeps["ruleDone"],
): LocalWakeWatcherDeps {
  return {
    pollRoom,
    claimLocal,
    ruleDone,
    deliver: (target, text, ruleIds) => deliverLocalWake(target, text, undefined, ruleIds),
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
