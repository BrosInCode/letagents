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
  LOCAL_WAKE_GRACE_MS,
  LocalWakeWatcher,
  type LocalWakeClaim,
  type LocalWakePollPage,
  type LocalWakeWatcherDeps,
} from "../server/runtime/local-wake/watcher.js";
import {
  readWakeWatchRecord,
  wakeFilePath,
  wakeWatchCommand,
  writeWakeFile,
  writeWakeWatchRecord,
} from "../server/runtime/local-wake/terminal.js";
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
    log: () => undefined,
    ruleDone: (ruleId) => { done.push(ruleId); },
  };
  return {
    watcher: new LocalWakeWatcher(deps), clock, claims, claimCalls, delivered, done,
    push(page: LocalWakePollPage) { pages.push(page); const r = release; release = null; r?.(); },
  };
}

const claimOf = (...deliveries: Array<[string, number]>): LocalWakeClaim => ({
  rule_status: "active",
  deliveries: deliveries.map(([message_id, match_count]) => ({ message_id, match_count })),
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
    + "Read it with wait_for_messages (room_id r1, after_message_id msg_7), act on it, reply in the room, then end your turn.");
  assert.deepEqual(room.delivered[0]!.ruleIds, ["wake_m1"]);
  assert.deepEqual(room.watcher.armedRuleIds(), ["wake_m1"], "a messages rule keeps watching");
  room.watcher.stopAll();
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

test("folded matches say messages, name the newest, and the read pointer moves with each claim", async () => {
  const room = fakeRoom();
  room.claims.push(claimOf(["msg_12", 3]));
  room.watcher.arm({ ruleId: "wake_m1", roomId: "r1", repeat: true, kind: "messages", target: CODEX, cursor: "msg_7" });
  room.push({ messages: [{ id: "msg_12", text: "x" }] });
  await settle();
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.match(room.delivered[0]!.text, /messages for you are in room r1 \(newest msg_12\).*after_message_id msg_7/);
  room.claims.push(claimOf(["msg_15", 1]));
  room.push({ messages: [{ id: "msg_15", text: "y" }] });
  await settle();
  await room.clock.advance(30_000);
  assert.equal(room.delivered.length, 2);
  assert.match(room.delivered[1]!.text, /message msg_15\).*after_message_id msg_12/);
  room.watcher.stopAll();
});

test("a rule cancelled elsewhere or gone from the server stops being watched; other claim errors do not", async () => {
  const room = fakeRoom();
  room.claims.push(Object.assign(new Error("API error 500"), { status: 500 }));
  room.watcher.arm({ ruleId: "wake_m1", roomId: "r1", repeat: true, kind: "messages", target: CODEX, cursor: "msg_7" });
  room.push({ messages: [{ id: "msg_8", text: "x" }] });
  await settle();
  assert.deepEqual(room.watcher.armedRuleIds(), ["wake_m1"], "a failed claim keeps the rule");
  room.claims.push({ rule_status: "cancelled", deliveries: [{ message_id: "msg_9", match_count: 1 }] });
  room.push({ messages: [{ id: "msg_9", text: "x" }] });
  await settle();
  assert.deepEqual(room.watcher.armedRuleIds(), []);
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.equal(room.delivered.length, 1, "what it claimed before it ended still goes out");
  assert.deepEqual(room.done, ["wake_m1"]);

  const gone = fakeRoom();
  gone.claims.push(Object.assign(new Error("API error 404"), { status: 404 }));
  gone.watcher.arm({ ruleId: "wake_m2", roomId: "r1", repeat: true, kind: "messages", target: CODEX, cursor: "msg_7" });
  gone.push({ messages: [{ id: "msg_8", text: "x" }] });
  await settle();
  assert.deepEqual(gone.watcher.armedRuleIds(), []);
  assert.deepEqual(gone.done, ["wake_m2"]);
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
  } finally {
    await rm(dirname(dir), { recursive: true, force: true });
  }
});

// ---------- wake-watch ----------

function fakeWatch(input: { wakeAt?: number; record?: { pid: number; expiresAt: number | null; roomId: string } | null; alive?: boolean }) {
  let now = 0;
  const out: string[] = [];
  const removed: string[] = [];
  const deps: WakeWatchDeps = {
    now: () => now,
    async sleep(ms) { now += ms; },
    isAlive: () => input.alive ?? true,
    async readWake(path) { return input.wakeAt !== undefined && now >= input.wakeAt ? "LetAgents wake: a message for you is in room r1 (message msg_9).\u0007" : null; },
    async removeWake(path) { removed.push(path); },
    async readRecord() { return input.record === undefined ? { pid: 42, expiresAt: null, roomId: "r1" } : input.record; },
    write: (text) => { out.push(text); },
    dir: () => "/d",
  };
  return { deps, out, removed };
}

test("wake-watch prints the wake and exits 0, or says why nobody watches any more and exits 3", async () => {
  const woke = fakeWatch({ wakeAt: 5_000 });
  assert.equal(await runWakeWatch(["wake_ab12"], woke.deps), 0);
  assert.deepEqual(woke.out, ["LetAgents wake: a message for you is in room r1 (message msg_9)."], "control characters never reach the chat");
  assert.deepEqual(woke.removed, ["/d/wake_ab12.wake"]);

  const gone = fakeWatch({ alive: false });
  assert.equal(await runWakeWatch(["wake_ab12"], gone.deps), 3);
  assert.match(gone.out[0]!, /no longer watched here \(the LetAgents MCP server that watched it has stopped\)\. Read room r1/);

  const expired = fakeWatch({ record: { pid: 42, expiresAt: 10_000, roomId: "r1" } });
  assert.equal(await runWakeWatch(["wake_ab12"], expired.deps), 3);
  assert.match(expired.out[0]!, /it expired/);

  const cancelled = fakeWatch({ record: null });
  assert.equal(await runWakeWatch(["wake_ab12", "--dir", "/elsewhere"], cancelled.deps), 3);
  assert.match(cancelled.out[0]!, /cancelled or ended/);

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
