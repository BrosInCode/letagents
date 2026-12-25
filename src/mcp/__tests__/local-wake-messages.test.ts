// Local wake v2 (docs/plans/local-mcp-wake.md, decisions 10 and 11): a local
// room.message rule claims its matches after every poll, and Antigravity way 2
// hands a wake to a wake-watch command in the agent's own terminal.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { localWakeTargetKey, type LocalWakeTarget } from "../server/runtime/local-wake/host.js";
import { deliverLocalWake, preflightLocalWake, type LocalWakeDeliverDeps } from "../server/runtime/local-wake/deliver.js";
import {
  LOCAL_WAKE_CANCEL_UNDO_MS,
  LOCAL_WAKE_EXPIRY_MARGIN_MS,
  LOCAL_WAKE_GRACE_MS,
  LOCAL_WAKE_ROUTING_RECLAIM_LATE_MS,
  LOCAL_WAKE_ROUTING_RECLAIM_MS,
  LocalWakeWatcher,
  localWakeText,
  type LocalWakeClaim,
  type LocalWakePollPage,
  type LocalWakeWatcherDeps,
} from "../server/runtime/local-wake/watcher.js";
import {
  clearWakeWatchFiles,
  endedFilePath,
  readWakeEndReason,
  readWakeWatchRecord,
  removeWakeWatchRecord,
  wakeFilePath,
  wakeWatchCommand,
  watchFilePath,
  writeWakeFile,
  writeWakeWatchRecord,
} from "../server/runtime/local-wake/terminal.js";
import { wantsLocalRoomMessageRule } from "../server/tools/wake-rules.js";
import { runWakeWatch, type WakeWatchDeps } from "../wake-watch.js";

const THREAD = "01a20329-5c78-7d73-a002-2b1202dfa7e8";
const CONVERSATION = "58a11a43-6dd5-491f-8eda-f660713bc3e1";
const CODEX: LocalWakeTarget = { host: "codex", threadId: THREAD };
const AGY_TERMINAL: LocalWakeTarget = { host: "antigravity", conversationId: CONVERSATION, via: "terminal" };

class FakeClock {
  now = 1_000_000;
  timers: Array<{ at: number; callback: () => void; cancelled: boolean }> = [];
  setTimer(callback: () => void, ms: number) {
    const timer = { at: this.now + ms, callback, cancelled: false };
    this.timers.push(timer);
    return { cancel: () => { timer.cancelled = true; } };
  }
  async advance(ms: number) {
    this.now += ms;
    for (const timer of [...this.timers]) {
      if (!timer.cancelled && timer.at <= this.now) {
        timer.cancelled = true;
        timer.callback();
      }
    }
    await settle();
  }
}

async function settle() {
  for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** A room whose polls answer from a queue, and whose claims answer from another. */
function fakeRoom() {
  const clock = new FakeClock();
  const pages: LocalWakePollPage[] = [];
  const claims: Array<LocalWakeClaim | Error> = [];
  const claimCalls: string[] = [];
  const delivered: Array<{ target: LocalWakeTarget; text: string; ruleIds: readonly string[] }> = [];
  const done: string[] = [];
  const reasons: string[] = [];
  const logs: string[] = [];
  let release: (() => void) | null = null;
  const deps: LocalWakeWatcherDeps = {
    async pollRoom(_roomId, _after, _timeout, signal) {
      if (pages.length) return pages.shift()!;
      await new Promise<void>((resolve, reject) => {
        release = resolve;
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
      // A waiting long-poll answers with what arrived, as the server does.
      return pages.shift() ?? { messages: [] };
    },
    async claimLocal(_roomId, ruleId) {
      claimCalls.push(ruleId);
      const next = claims.shift() ?? { rule_status: "active", deliveries: [] };
      if (next instanceof Error) throw next;
      return next;
    },
    async deliver(target, text, ruleIds) { delivered.push({ target, text, ruleIds }); return { ok: true, detail: "fake" }; },
    now: () => clock.now,
    sleep: async () => undefined,
    setTimer: (callback, ms) => clock.setTimer(callback, ms),
    log: (line) => { logs.push(line); },
    ruleDone: (ruleId, reason) => { done.push(ruleId); reasons.push(reason); },
  };
  return {
    watcher: new LocalWakeWatcher(deps), clock, claims, claimCalls, delivered, done, reasons, logs,
    push(page: LocalWakePollPage) { pages.push(page); const r = release; release = null; r?.(); },
  };
}

const claimOf = (...deliveries: Array<[string, number, string?]>): LocalWakeClaim => ({
  rule_status: "active",
  deliveries: deliveries.map(([message_id, match_count, first_message_id]) => ({ message_id, match_count, ...(first_message_id ? { first_message_id } : {}) })),
});

// ---------- the watcher: local room.message rules ----------

test("a local room.message rule claims after a poll and wakes its chat after the grace, and keeps watching", async () => {
  const room = fakeRoom();
  room.claims.push(claimOf(["msg_9", 1]));
  room.watcher.arm({ ruleId: "wake_m1", roomId: "r1", repeat: true, kind: "messages", target: CODEX, cursor: "msg_7" });
  room.push({ messages: [{ id: "msg_8", text: "chat" }, { id: "msg_9", text: "@ada look" }], last_observed_message_id: "msg_9" });
  await settle();
  assert.deepEqual(room.claimCalls, ["wake_m1"]);
  assert.equal(room.delivered.length, 0, "the grace period comes first");
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.equal(room.delivered.length, 1);
  assert.equal(room.delivered[0]!.text, "LetAgents wake: a message for you is in room r1 (message msg_9). "
    + "Read it with wait_for_messages (room_id r1, after_message_id msg_8), act on it, reply in the room, then go on with any work you were doing or end your turn.");
  assert.deepEqual(room.delivered[0]!.ruleIds, ["wake_m1"]);
  assert.deepEqual(room.watcher.armedRuleIds(), ["wake_m1"], "a messages rule keeps watching");
  room.watcher.stopAll();
});

test("a message Jev routes to the agent after it arrived is claimed shortly after, and wakes the chat", async () => {
  const room = fakeRoom();
  // Right after the message: Jev has not decided yet. A few seconds later: routed.
  room.claims.push(claimOf(), claimOf(["msg_9", 1]));
  room.watcher.arm({ ruleId: "wake_m1", roomId: "r1", repeat: true, kind: "messages", target: CODEX, cursor: "msg_8" });
  room.push({ messages: [{ id: "msg_9", text: "who can look at the deploy?" }] });
  await settle();
  assert.deepEqual(room.claimCalls, ["wake_m1"]);
  await room.clock.advance(LOCAL_WAKE_ROUTING_RECLAIM_MS);
  assert.deepEqual(room.claimCalls, ["wake_m1", "wake_m1"], "one late claim for the routing");
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.equal(room.delivered.length, 1);
  assert.match(room.delivered[0]!.text, /a message for you is in room r1 \(message msg_9\)/);
  room.watcher.stopAll();
});

test("late claims: a second one for a slow routing queue, one pair per burst of messages, none after a stop", async () => {
  const room = fakeRoom();
  room.watcher.arm({ ruleId: "wake_m1", roomId: "r1", repeat: true, kind: "messages", target: CODEX, cursor: "msg_8" });
  room.push({ messages: [{ id: "msg_9", text: "a" }] });
  await settle();
  await room.clock.advance(3_000);
  room.push({ messages: [{ id: "msg_10", text: "b" }] });
  await settle();
  assert.equal(room.claimCalls.length, 2, "one claim per answer");
  await room.clock.advance(LOCAL_WAKE_ROUTING_RECLAIM_MS);
  assert.equal(room.claimCalls.length, 3, "one late claim, timed from the last answer");
  await room.clock.advance(LOCAL_WAKE_ROUTING_RECLAIM_LATE_MS - LOCAL_WAKE_ROUTING_RECLAIM_MS);
  assert.equal(room.claimCalls.length, 4, "and the second, for a slow routing queue");
  await room.clock.advance(60_000);
  assert.equal(room.claimCalls.length, 4);

  const stopped = fakeRoom();
  stopped.watcher.arm({ ruleId: "wake_m1", roomId: "r1", repeat: true, kind: "messages", target: CODEX, cursor: "msg_8" });
  stopped.push({ messages: [{ id: "msg_9", text: "a" }] });
  await settle();
  stopped.watcher.stopAll();
  await stopped.clock.advance(LOCAL_WAKE_ROUTING_RECLAIM_LATE_MS + 1_000);
  assert.equal(stopped.claimCalls.length, 1, "no late claim after a stop");
});

test("a message the chat already read itself does not wake it", async () => {
  const room = fakeRoom();
  room.claims.push(claimOf(["msg_9", 1]));
  room.watcher.arm({ ruleId: "wake_m1", roomId: "r1", repeat: true, kind: "messages", target: CODEX, cursor: "msg_7" });
  room.push({ messages: [{ id: "msg_9", text: "@ada look" }] });
  await settle();
  // The agent's own wait_for_messages returned it within the grace.
  room.watcher.noteReturnedToAgent(localWakeTargetKey(CODEX), "r1", ["msg_9"]);
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.equal(room.delivered.length, 0);
  room.watcher.stopAll();
});

test("folded matches say messages, name the newest, and point just before the oldest", async () => {
  const room = fakeRoom();
  room.claims.push(claimOf(["msg_12", 3, "msg_9"]));
  room.watcher.arm({ ruleId: "wake_m1", roomId: "r1", repeat: true, kind: "messages", target: CODEX, cursor: "msg_7" });
  room.push({ messages: [{ id: "msg_12", text: "x" }] });
  await settle();
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.match(room.delivered[0]!.text, /messages for you are in room r1 \(newest msg_12\).*after_message_id msg_8\)/);
  room.claims.push(claimOf(["msg_15", 1]));
  room.push({ messages: [{ id: "msg_15", text: "y" }] });
  await settle();
  await room.clock.advance(30_000);
  assert.equal(room.delivered.length, 2);
  assert.match(room.delivered[1]!.text, /message msg_15\).*after_message_id msg_14\)/);
  room.watcher.stopAll();
});

test("a wake that carries a notice and a message reads from the lower pointer (review B2, case a)", async () => {
  const room = fakeRoom();
  room.claims.push(claimOf(["msg_10", 1]));
  room.watcher.arm({ ruleId: "wake_n1", roomId: "r1", repeat: false, target: CODEX, cursor: "msg_5" });
  room.watcher.arm({ ruleId: "wake_m1", roomId: "r1", repeat: true, kind: "messages", target: CODEX, cursor: "msg_5" });
  room.push({ messages: [{ id: "msg_10", text: "@ada look" }, {
    id: "msg_11", source: "wake_rule", sender: "letagents",
    text: "Your wake rule wake_n1 fired: CI finished.\n\nThis rule is finished. Add another wake rule if you need to keep waiting.",
  }] });
  await settle();
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.equal(room.delivered.length, 1);
  assert.match(room.delivered[0]!.text, /wake notice for your rule wake_n1.*a message for you is in room r1 \(message msg_10\).*after_message_id msg_9\)/);
  room.watcher.stopAll();
});

test("matches folded while this server was away are read from before the oldest, not from the new arm (review B2, case b)", async () => {
  const room = fakeRoom();
  room.claims.push(claimOf(["msg_30", 2, "msg_22"]));
  room.watcher.arm({ ruleId: "wake_m1", roomId: "r1", repeat: true, kind: "messages", target: CODEX, cursor: "msg_50" });
  room.push({ messages: [] });
  await settle();
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.match(room.delivered[0]!.text, /newest msg_30\).*after_message_id msg_21\)/);
  room.watcher.stopAll();
});

test("the lowest pointer wins, and a pointer before the first message reads from the start", () => {
  const items = [
    { ruleId: "wake_a1", roomId: "r1", messageId: "msg_20", after: "msg_19" },
    { ruleId: "wake_m1", roomId: "r1", messageId: "msg_12", after: "msg_11", kind: "message" as const },
  ];
  assert.match(localWakeText(items), /after_message_id msg_11\)/);
  assert.doesNotMatch(localWakeText([{ ruleId: "wake_m1", roomId: "r1", messageId: "msg_1", after: null, kind: "message" }]), /after_message_id/);
});

test("adding the rule again follows the server's new expiry, also from a claim (review B1)", async () => {
  const room = fakeRoom();
  room.watcher.arm({ ruleId: "wake_m1", roomId: "r1", repeat: true, kind: "messages", target: CODEX, cursor: "msg_7", expiresAt: room.clock.now + 60_000 });
  room.watcher.arm({ ruleId: "wake_m1", roomId: "r1", repeat: true, kind: "messages", target: CODEX, cursor: "msg_7", expiresAt: room.clock.now + 24 * 3600_000 });
  room.clock.now += 60_000 + LOCAL_WAKE_EXPIRY_MARGIN_MS + 1_000;
  room.push({ messages: [{ id: "msg_8", text: "x" }] });
  await settle();
  assert.deepEqual(room.watcher.armedRuleIds(), ["wake_m1"], "renewed, still watched");
  // Renewed elsewhere: the claim carries the new expiry.
  room.claims.push({ rule_status: "active", rule_expires_at: new Date(room.clock.now + 48 * 3600_000).toISOString(), deliveries: [] });
  room.push({ messages: [{ id: "msg_9", text: "x" }] });
  await settle();
  room.clock.now += 30 * 3600_000;
  room.push({ messages: [{ id: "msg_10", text: "x" }] });
  await settle();
  assert.deepEqual(room.watcher.armedRuleIds(), ["wake_m1"], "the claim's expiry was taken");
  room.watcher.stopAll();
});

test("a rule cancelled elsewhere is claimed through the undo window, then stops; gone or failing claims as before", async () => {
  const room = fakeRoom();
  room.claims.push(Object.assign(new Error("API error 500"), { status: 500 }));
  room.watcher.arm({ ruleId: "wake_m1", roomId: "r1", repeat: true, kind: "messages", target: CODEX, cursor: "msg_7" });
  room.push({ messages: [{ id: "msg_8", text: "x" }] });
  await settle();
  assert.deepEqual(room.watcher.armedRuleIds(), ["wake_m1"], "a failed claim keeps the rule");
  room.claims.push(null as unknown as LocalWakeClaim);
  room.push({ messages: [{ id: "msg_8", text: "x" }] });
  await settle();
  assert.deepEqual(room.watcher.armedRuleIds(), ["wake_m1"], "an answer that is no claim keeps the rule");
  room.claims.push({ rule_status: "cancelled", deliveries: [{ message_id: "msg_9", match_count: 1 }] });
  room.push({ messages: [{ id: "msg_9", text: "x" }] });
  await settle();
  assert.deepEqual(room.watcher.armedRuleIds(), ["wake_m1"], "a person may still undo the cancel");
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.equal(room.delivered.length, 1, "what it claimed still goes out");
  // Undone: active again, nothing changes.
  room.claims.push({ rule_status: "active", deliveries: [] });
  room.push({ messages: [{ id: "msg_10", text: "x" }] });
  await settle();
  // Cancelled again and the window passes: the watch ends.
  room.claims.push({ rule_status: "cancelled", deliveries: [] });
  room.push({ messages: [{ id: "msg_11", text: "x" }] });
  await settle();
  room.clock.now += LOCAL_WAKE_CANCEL_UNDO_MS + 1_000;
  room.claims.push({ rule_status: "cancelled", deliveries: [] });
  room.push({ messages: [{ id: "msg_12", text: "x" }] });
  await settle();
  assert.deepEqual(room.watcher.armedRuleIds(), []);
  assert.deepEqual(room.done, ["wake_m1"]);
  assert.deepEqual(room.reasons, ["cancelled"]);

  const gone = fakeRoom();
  gone.claims.push(Object.assign(new Error("API error 404"), { status: 404 }));
  gone.watcher.arm({ ruleId: "wake_m2", roomId: "r1", repeat: true, kind: "messages", target: CODEX, cursor: "msg_7" });
  gone.push({ messages: [{ id: "msg_8", text: "x" }] });
  await settle();
  assert.deepEqual(gone.watcher.armedRuleIds(), []);
  assert.deepEqual(gone.done, ["wake_m2"]);
  assert.deepEqual(gone.reasons, ["gone"]);
});

test("a rule that leaves the watch is done only after its waiting wake goes out (review N1)", async () => {
  const room = fakeRoom();
  room.claims.push(claimOf(["msg_10", 1]));
  room.watcher.arm({ ruleId: "wake_m1", roomId: "r1", repeat: true, kind: "messages", target: AGY_TERMINAL, cursor: "msg_7" });
  room.push({ messages: [{ id: "msg_10", text: "@ada" }] });
  await settle();
  // Cancelled by the agent 3 s later, while the wake waits out its grace.
  await room.clock.advance(3_000);
  room.watcher.disarm("wake_m1");
  assert.deepEqual(room.done, [], "not done while a wake of it waits");
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.equal(room.delivered.length, 1);
  assert.deepEqual(room.done, ["wake_m1"]);
  assert.deepEqual(room.reasons, ["cancelled"]);
});

test("a notice that is also a message already claimed shares that wake: both rules get it and both finish (review note 2)", async () => {
  const room = fakeRoom();
  room.claims.push(claimOf(["msg_7", 1]));
  room.watcher.arm({ ruleId: "wake_t1", roomId: "r1", repeat: false, target: AGY_TERMINAL, cursor: "msg_5" });
  room.watcher.arm({ ruleId: "wake_m1", roomId: "r1", repeat: true, kind: "messages", target: AGY_TERMINAL, cursor: "msg_5" });
  // The claim sees msg_7 before the poll returns it as wake_t1's notice.
  room.push({ messages: [] });
  await settle();
  room.push({ messages: [{
    id: "msg_7", source: "wake_rule", sender: "letagents",
    text: "Your wake rule wake_t1 fired: the time came.\n\nThis rule is finished. Add another wake rule if you need to keep waiting.",
  }] });
  await settle();
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.equal(room.delivered.length, 1);
  assert.deepEqual([...room.delivered[0]!.ruleIds].sort(), ["wake_m1", "wake_t1"], "each rule's wake-watch gets the wake");
  assert.deepEqual(room.done, ["wake_t1"], "the one-shot rule finishes; the messages rule keeps watching");
  room.watcher.stopAll();
});

test("add_wake_rule asks for a local rule only for room.message without a target, from a chat it can wake", () => {
  const target = { target: { host: "codex", threadId: "t1" } };
  assert.equal(wantsLocalRoomMessageRule({ event: "room.message" }, target), true);
  assert.equal(wantsLocalRoomMessageRule({ event: "room.message", webhook: { url: "https://x" } }, target), false);
  assert.equal(wantsLocalRoomMessageRule({ event: "room.message", email: { to: "a@b.c" } }, target), false);
  assert.equal(wantsLocalRoomMessageRule({ event: "timer" }, target), false);
  assert.equal(wantsLocalRoomMessageRule({ event: "room.message" }, { reason: "only the local npm MCP server can wake its chat", quiet: true }), false);
  assert.equal(wantsLocalRoomMessageRule({ event: "room.message" }, { reason: "a supervised agent is woken by its supervisor", quiet: true }), false);
  assert.equal(wantsLocalRoomMessageRule({ event: "room.message" }, null), false);
});

test("a wake notice that is also a message for the agent wakes the chat once", async () => {
  const room = fakeRoom();
  const notice = {
    id: "msg_9", source: "wake_rule", sender: "letagents",
    text: "Your wake rule wake_n1 fired: CI finished.\n\nThis rule is finished. Add another wake rule if you need to keep waiting.",
  };
  room.claims.push(claimOf(["msg_9", 1]));
  room.watcher.arm({ ruleId: "wake_n1", roomId: "r1", repeat: false, target: CODEX, cursor: "msg_7" });
  room.watcher.arm({ ruleId: "wake_m1", roomId: "r1", repeat: true, kind: "messages", target: CODEX, cursor: "msg_7" });
  room.push({ messages: [notice] });
  await settle();
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.equal(room.delivered.length, 1);
  assert.match(room.delivered[0]!.text, /wake notice for your rule wake_n1/);
  room.watcher.stopAll();
});

test("way 2: a wake tells the agent to start wake-watch again while its rule still waits, and a finished rule is done", async () => {
  const room = fakeRoom();
  room.claims.push(claimOf(["msg_9", 1]));
  room.watcher.arm({ ruleId: "wake_m1", roomId: "r1", repeat: true, kind: "messages", target: AGY_TERMINAL, cursor: "msg_7" });
  room.push({ messages: [{ id: "msg_9", text: "@ada look" }] });
  await settle();
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.match(room.delivered[0]!.text, /Start the wake-watch command again before you end your turn\.$/);
  assert.deepEqual(room.done, []);
  room.watcher.stopAll();

  const once = fakeRoom();
  once.watcher.arm({ ruleId: "wake_n1", roomId: "r1", repeat: false, target: AGY_TERMINAL, cursor: "msg_7" });
  once.push({ messages: [{
    id: "msg_9", source: "wake_rule", sender: "letagents",
    text: "Your wake rule wake_n1 fired: CI finished.\n\nThis rule is finished. Add another wake rule if you need to keep waiting.",
  }] });
  await settle();
  await once.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.doesNotMatch(once.delivered[0]!.text, /wake-watch/);
  assert.deepEqual(once.delivered[0]!.ruleIds, ["wake_n1"]);
  assert.deepEqual(once.done, ["wake_n1"], "the rule's watch file can go once its wake is out");
  assert.deepEqual(once.reasons, ["ended"]);
});

// ---------- delivery: Antigravity way 2 ----------

function fakeDeliverDeps(overrides: Partial<LocalWakeDeliverDeps> = {}) {
  const runs: string[] = [];
  const wakeFiles: Array<{ dir: string; ruleId: string; text: string }> = [];
  const deps: LocalWakeDeliverDeps = {
    env: {}, platform: "darwin", home: "/Users/ada",
    async run(file) { runs.push(file); return { code: 0, output: "" }; },
    async writeSocket() { throw new Error("no socket"); },
    async isExecutable() { return false; },
    async exists() { return false; },
    async readJson() { throw new Error("ENOENT"); },
    async newestFile() { return null; },
    wakeDir: "/Users/ada/.letagents/local-wake",
    async writeWakeFile(dir, ruleId, text) { wakeFiles.push({ dir, ruleId, text }); },
    ...overrides,
  };
  return { deps, runs, wakeFiles };
}

test("way 2 writes one wake file per rule and runs nothing, and needs no hub to be armed", async () => {
  const { deps, runs, wakeFiles } = fakeDeliverDeps();
  const result = await deliverLocalWake(AGY_TERMINAL, "LetAgents wake: x", deps, ["wake_a1", "wake_b2", "wake_a1"]);
  assert.equal(result.ok, true);
  assert.deepEqual(runs, []);
  assert.deepEqual(wakeFiles.map((file) => file.ruleId), ["wake_a1", "wake_b2"]);
  assert.equal(await preflightLocalWake(AGY_TERMINAL, deps), null);
  // Way 1 still needs the discovery file.
  assert.match(String(await preflightLocalWake({ host: "antigravity", conversationId: CONVERSATION }, deps)), /discovery file/);
  // No rule, nothing to write.
  assert.equal((await deliverLocalWake(AGY_TERMINAL, "x", deps, [])).ok, false);
});

// ---------- the files and the command ----------

test("the wake-watch command uses this server's own node and package, quoted for the shell", () => {
  assert.equal(
    wakeWatchCommand({ ruleId: "wake_ab12", execPath: "/usr/local/bin/node", scriptPath: "/Users/a b/it's/wake-watch.js", platform: "darwin", electron: false }),
    `'/usr/local/bin/node' '/Users/a b/it'\\''s/wake-watch.js' wake_ab12`,
  );
  assert.equal(
    wakeWatchCommand({ ruleId: "wake_ab12", execPath: "/Applications/LetAgents.app/Contents/MacOS/LetAgents", scriptPath: "/x/wake-watch.js", platform: "darwin", electron: true, dir: "/tmp/w" }),
    `ELECTRON_RUN_AS_NODE=1 '/Applications/LetAgents.app/Contents/MacOS/LetAgents' '/x/wake-watch.js' wake_ab12 --dir '/tmp/w'`,
  );
  assert.equal(wakeWatchCommand({ ruleId: "wake_ab12", execPath: "C:\\node.exe", scriptPath: "C:\\w.js", platform: "win32", electron: true }), null);
  assert.equal(
    wakeWatchCommand({ ruleId: "wake_ab12", execPath: "C:\\Program Files\\nodejs\\node.exe", scriptPath: "C:\\Users\\o'b $x\\w.js", platform: "win32", electron: false, dir: "C:\\w" }),
    "& 'C:\\Program Files\\nodejs\\node.exe' 'C:\\Users\\o''b $x\\w.js' wake_ab12 --dir 'C:\\w'",
  );
  assert.equal(wakeWatchCommand({ ruleId: "wake_ab12; rm -rf ~", execPath: "/n", scriptPath: "/s", platform: "darwin", electron: false }), null);
});

test("the watch and wake files are private and written whole", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "letagents-wake-")), "local-wake");
  try {
    await writeWakeWatchRecord(dir, "wake_ab12", { pid: 4321, expiresAt: 123, roomId: "r1" });
    assert.deepEqual(await readWakeWatchRecord(dir, "wake_ab12"), { pid: 4321, expiresAt: 123, roomId: "r1" });
    await writeWakeFile(dir, "wake_ab12", "LetAgents wake: hi");
    assert.equal(await readFile(wakeFilePath(dir, "wake_ab12"), "utf8"), "LetAgents wake: hi\n");
    if (process.platform !== "win32") {
      assert.equal((await stat(dir)).mode & 0o777, 0o700);
      assert.equal((await stat(wakeFilePath(dir, "wake_ab12"))).mode & 0o777, 0o600);
    }
    await assert.rejects(writeWakeFile(dir, "../escape", "x"));
    // Ending writes why, then removes the watch file; a new watch clears both old files.
    await removeWakeWatchRecord(dir, "wake_ab12", "cancelled");
    assert.equal(await readWakeEndReason(dir, "wake_ab12"), "cancelled");
    await assert.rejects(stat(watchFilePath(dir, "wake_ab12")));
    await clearWakeWatchFiles(dir, "wake_ab12");
    await assert.rejects(stat(endedFilePath(dir, "wake_ab12")));
    await assert.rejects(stat(wakeFilePath(dir, "wake_ab12")));
  } finally {
    await rm(dirname(dir), { recursive: true, force: true });
  }
});

// ---------- wake-watch ----------

function fakeWatch(input: { wakeAt?: number; wakeOnRead?: number; record?: { pid: number; expiresAt: number | null; roomId: string } | null; alive?: boolean; ended?: "cancelled" | "expired" | "gone" | "stopped" | "ended" }) {
  let now = 0;
  let reads = 0;
  const out: string[] = [];
  const removed: string[] = [];
  const deps: WakeWatchDeps = {
    now: () => now,
    async sleep(ms) { now += ms; },
    isAlive: () => input.alive ?? true,
    async readWake() {
      reads += 1;
      const due = (input.wakeAt !== undefined && now >= input.wakeAt) || (input.wakeOnRead !== undefined && reads >= input.wakeOnRead);
      return due ? "LetAgents wake: a message for you is in room r1 (message msg_9).\u0007" : null;
    },
    async removeWake(path) { removed.push(path); },
    async readRecord() { return input.record === undefined ? { pid: 42, expiresAt: null, roomId: "r1" } : input.record; },
    async readEndReason() { return input.ended ?? null; },
    async removeFile(path) { removed.push(path); },
    write: (text) => { out.push(text); },
    dir: () => "/d",
  };
  return { deps, out, removed };
}

test("wake-watch prints the wake and exits 0, or says why nobody watches any more and exits 3", async () => {
  const woke = fakeWatch({ wakeAt: 5_000 });
  assert.equal(await runWakeWatch(["wake_ab12"], woke.deps), 0);
  assert.deepEqual(woke.out, ["LetAgents wake: a message for you is in room r1 (message msg_9)."], "control characters never reach the chat");
  assert.deepEqual(woke.removed, [join("/d", "wake_ab12.wake")]);

  const gone = fakeWatch({ alive: false });
  assert.equal(await runWakeWatch(["wake_ab12"], gone.deps), 3);
  assert.match(gone.out[0]!, /no longer watched here \(the LetAgents MCP server that watched it has stopped\)\. Read room r1/);

  const expired = fakeWatch({ record: { pid: 42, expiresAt: 10_000, roomId: "r1" } });
  assert.equal(await runWakeWatch(["wake_ab12"], expired.deps), 3);
  assert.match(expired.out[0]!, /it expired/);

  const unknown = fakeWatch({ record: null });
  assert.equal(await runWakeWatch(["wake_ab12", "--dir", "/elsewhere"], unknown.deps), 3);
  assert.match(unknown.out[0]!, /cancelled or ended, or the LetAgents MCP server restarted/);

  // The MCP server said why: a cancel needs nothing more (review N2), a stop says add it again.
  const cancelled = fakeWatch({ record: null, ended: "cancelled" });
  assert.equal(await runWakeWatch(["wake_ab12", "--dir", "/d"], cancelled.deps), 3);
  assert.equal(cancelled.out[0], "LetAgents wake-watch: rule wake_ab12 was cancelled. Nothing more to do for it.");
  assert.deepEqual(cancelled.removed, [join("/d", "wake_ab12.ended")]);
  // The wake landed between the first look and the end of the watch: it still goes out (review note 1).
  const late = fakeWatch({ record: null, ended: "ended", wakeOnRead: 2 });
  assert.equal(await runWakeWatch(["wake_ab12"], late.deps), 0);
  assert.match(late.out[0]!, /^LetAgents wake: a message for you/);
  assert.deepEqual(late.removed, [join("/d", "wake_ab12.wake"), join("/d", "wake_ab12.ended")]);
  const restarted = fakeWatch({ record: null, ended: "stopped" });
  assert.equal(await runWakeWatch(["wake_ab12"], restarted.deps), 3);
  assert.match(restarted.out[0]!, /stopped or restarted\)\. Read its room with wait_for_messages, and add the rule again/);

  const wrong = fakeWatch({});
  assert.equal(await runWakeWatch(["rm -rf"], wrong.deps), 2);
  assert.equal(await runWakeWatch([], wrong.deps), 2);
});

test("wake-watch as a real process: exits with the wake text once the file appears", { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "letagents-wake-watch-"));
  try {
    await writeWakeWatchRecord(dir, "wake_ab12", { pid: process.pid, expiresAt: null, roomId: "r1" });
    const script = fileURLToPath(new URL("../wake-watch.ts", import.meta.url));
    const child = spawn(process.execPath, ["--import", "tsx", script, "wake_ab12", "--dir", dir], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await writeFile(join(dir, "wake_ab12.wake"), "LetAgents wake: hello from the test\n");
    assert.equal(await exited, 0);
    assert.equal(output.trim(), "LetAgents wake: hello from the test");
    await assert.rejects(stat(join(dir, "wake_ab12.wake")), "the wake file is taken");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
