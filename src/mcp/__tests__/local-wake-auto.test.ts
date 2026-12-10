import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// The mention rule the stdio MCP server sets for a chat by itself
// (runtime/local-wake/auto.ts, docs/plans/local-mcp-wake.md decision 12).
// No network: the API URL points at a closed port, and the rule's network
// steps are fakes.
const tempDir = mkdtempSync(join(tmpdir(), "letagents-local-wake-auto-"));
process.env.DB_URL ??= "postgresql://test:test@127.0.0.1:1/test";
process.env.LETAGENTS_API_URL = "http://127.0.0.1:1";
process.env.LETAGENTS_STATE_PATH = join(tempDir, "state.json");
process.env.LETAGENTS_CHAT_STORAGE = "cloud";
delete process.env.LETAGENTS_AGENT_SESSION_BEARER;
delete process.env.LETAGENTS_EXECUTION_PROFILE;
delete process.env.LETAGENTS_LOCAL_WAKE;
delete process.env.LETAGENTS_LOCAL_WAKE_AUTO;

const {
  AUTO_LOCAL_WAKE_CANCEL_RECHECK_MS,
  AUTO_LOCAL_WAKE_NOTE,
  AUTO_LOCAL_WAKE_REFUSED_RETRY_MS,
  AUTO_LOCAL_WAKE_RENEW_MS,
  AUTO_LOCAL_WAKE_RETRY_MS,
  AutoLocalWake,
  isLocalMentionRule,
} = await import("../server/runtime/local-wake/auto.js");
const runtime = await import("../server/runtime/local-wake/index.js");
const { noteLocalWakeWorkerSession } = await import("../server/runtime/local-wake/call-context.js");
const { AUTO_LOCAL_WAKE_RULE, withAutoLocalWake } = await import("../server/local-wake-auto.js");

import type { AutoLocalWakeDeps } from "../server/runtime/local-wake/auto.js";
import type { LocalWakeTarget } from "../server/runtime/local-wake/host.js";
import type { WakeRule } from "../../../shared/wake-rules.mjs";

test.after(() => {
  runtime.stopLocalWake();
  runtime.resetLocalWakeForTests();
  rmSync(tempDir, { recursive: true, force: true });
});

const ROOM = "github.com/acme/app";
const CLAUDE: LocalWakeTarget = { host: "claude_code", socketPath: "/tmp/cc-socks/1.sock" };
const CODEX: LocalWakeTarget = { host: "codex", threadId: "01a20329-5c78-7d73-a002-2b1202dfa7e8" };
const HOUR = 60 * 60 * 1000;

const flush = async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

interface ServerRule {
  id: string;
  session: string;
  status: string;
  note: string | null;
  expiresAt: number;
  endedAt?: number;
  cancelledBy?: { kind: "agent" | "human"; id: string; label: string } | null;
  updatedAt?: number;
  event?: string;
  delivery?: string;
}

/** A fake server and watcher: rules per worker session, as the server keeps one mention rule per agent. */
function harness(overrides: Partial<AutoLocalWakeDeps> = {}) {
  let now = 1_000_000_000;
  const timers: Array<{ at: number; callback: () => void; cancelled: boolean }> = [];
  const workers = new Map<string, string | null>([["sess_1", ROOM], ["sess_2", ROOM], ["sess_3", "github.com/acme/other"]]);
  const rules: ServerRule[] = [];
  const armed = new Set<string>();
  let nextRule = 0;
  const calls = {
    save: [] as Array<{ roomId: string; sessionId: string; note: string }>,
    arm: [] as Array<{ ruleId: string; target: LocalWakeTarget; latest: unknown }>,
    cancel: [] as Array<{ roomId: string; sessionId: string; ruleId: string }>,
    disarm: [] as string[],
    logs: [] as string[],
  };
  const toRule = (rule: ServerRule) => ({
    id: rule.id, room_id: ROOM, event: rule.event ?? "room.message", arguments: { mentions_me: true }, status: rule.status,
    repeat: true, note: rule.note, expires_at: new Date(rule.expiresAt).toISOString(), cancelled_by: rule.cancelledBy ?? null,
    updated_at: new Date(rule.updatedAt ?? 0).toISOString(),
    delivery: { kind: rule.delivery ?? "local" },
  }) as unknown as WakeRule;
  const deps: AutoLocalWakeDeps = {
    sessionRoom: (sessionId) => workers.get(sessionId) ?? null,
    isLocalRoom: async () => false,
    needsAgent: async () => null,
    latest: async () => ({ ok: true, id: "msg_7" }),
    async agentRules({ sessionId }) {
      const mine = rules.filter((rule) => rule.session === sessionId);
      return {
        room_id: ROOM,
        active: mine.filter((rule) => rule.status === "active" && rule.expiresAt > now).map(toRule),
        recent: mine.filter((rule) => rule.status !== "active" || rule.expiresAt <= now).map(toRule),
      } as never;
    },
    async save({ roomId, sessionId, note }) {
      calls.save.push({ roomId, sessionId, note });
      let rule = rules.find((candidate) => candidate.session === sessionId && candidate.status === "active" && candidate.expiresAt > now);
      if (rule) {
        rule.expiresAt = now + 24 * HOUR;
        rule.note = note;
      } else {
        rule = { id: `wake_r${++nextRule}`, session: sessionId, status: "active", note, expiresAt: now + 24 * HOUR };
        rules.push(rule);
      }
      return toRule(rule);
    },
    async arm({ rule, target, latest }) {
      calls.arm.push({ ruleId: rule.id, target, latest });
      armed.add(rule.id);
      return { status: "armed", host: target.host };
    },
    isArmed: (ruleId) => armed.has(ruleId),
    async cancel(input) {
      calls.cancel.push(input);
      const rule = rules.find((candidate) => candidate.id === input.ruleId);
      if (rule) { rule.status = "cancelled"; rule.cancelledBy = { kind: "agent", id: "k", label: "agent" }; }
    },
    disarm: (ruleId) => { calls.disarm.push(ruleId); armed.delete(ruleId); },
    now: () => now,
    setTimer(callback, ms) {
      const timer = { at: now + ms, callback, cancelled: false };
      timers.push(timer);
      return { cancel: () => { timer.cancelled = true; } };
    },
    log: (line) => { calls.logs.push(line); },
    ...overrides,
  };
  return {
    auto: new AutoLocalWake(deps),
    calls,
    workers,
    rules,
    armed,
    now: () => now,
    async advance(ms: number) {
      now += ms;
      for (const timer of timers.filter((candidate) => !candidate.cancelled && candidate.at <= now)) {
        timer.cancelled = true;
        timer.callback();
      }
      await flush();
    },
  };
}

test("sets the mention rule once per chat and worker, and arms it for that chat from the newest message", async () => {
  const { auto, calls } = harness();
  await auto.noteCall(CLAUDE, "sess_1");
  await auto.noteCall(CLAUDE, "sess_1");
  assert.deepEqual(calls.save, [{ roomId: ROOM, sessionId: "sess_1", note: AUTO_LOCAL_WAKE_NOTE }]);
  assert.deepEqual(calls.arm, [{ ruleId: "wake_r1", target: CLAUDE, latest: { ok: true, id: "msg_7" } }]);
  assert.match(calls.logs.join("\n"), /auto: mention rule wake_r1 armed for claude_code in github\.com\/acme\/app/);
});

test("the agent's own mention rule is used as it is: not saved again, and not armed again when it is armed here", async () => {
  const h = harness();
  h.rules.push({ id: "wake_own", session: "sess_1", status: "active", note: "answer Ada", expiresAt: h.now() + 7 * 24 * HOUR });
  await h.auto.noteCall(CLAUDE, "sess_1");
  assert.equal(h.calls.save.length, 0);
  assert.deepEqual(h.calls.arm.map((arm) => arm.ruleId), ["wake_own"]);
  // Armed by the agent itself in this process: tracked, not armed over.
  h.rules.push({ id: "wake_own2", session: "sess_2", status: "active", note: null, expiresAt: h.now() + 24 * HOUR });
  h.armed.add("wake_own2");
  await h.auto.noteCall(CODEX, "sess_2");
  assert.deepEqual(h.calls.arm.map((arm) => arm.ruleId), ["wake_own"]);
  // Its long expiry and note survive the renewals until it nears its end.
  await h.advance(AUTO_LOCAL_WAKE_RENEW_MS);
  assert.equal(h.calls.save.filter((save) => save.sessionId === "sess_1").length, 0);
  await h.advance(6 * 24 * HOUR - AUTO_LOCAL_WAKE_RENEW_MS);
  await h.advance(AUTO_LOCAL_WAKE_RENEW_MS);
  assert.ok(h.calls.save.some((save) => save.sessionId === "sess_1" && save.note === "answer Ada"));
});

test("a mention rule a person cancelled in the past week is not added again", async () => {
  const h = harness();
  h.rules.push({ id: "wake_old", session: "sess_1", status: "cancelled", note: null, expiresAt: h.now() + HOUR,
    cancelledBy: { kind: "human", id: "acct_ada", label: "Ada" } });
  await h.auto.noteCall(CLAUDE, "sess_1");
  await h.advance(AUTO_LOCAL_WAKE_REFUSED_RETRY_MS);
  await h.auto.noteCall(CLAUDE, "sess_1");
  assert.equal(h.calls.save.length, 0);
  assert.match(h.calls.logs.join("\n"), /Ada cancelled this agent's mention rule wake_old; this server does not add it again/);
  // One the agent's own disconnect cancelled is added again for the worker's next session.
  h.rules.push({ id: "wake_left", session: "sess_2", status: "cancelled", note: null, expiresAt: h.now() + HOUR,
    cancelledBy: { kind: "agent", id: "k", label: "agent" } });
  await h.auto.noteCall(CLAUDE, "sess_2");
  assert.equal(h.calls.save.length, 1);
});

test("no rule for a session that is not a current worker, and no new try before the wait", async () => {
  const { auto, calls, workers, advance } = harness();
  workers.set("sess_1", null);
  await auto.noteCall(CLAUDE, "sess_1");
  await auto.noteCall(CLAUDE, "sess_1");
  assert.equal(calls.save.length, 0);
  workers.set("sess_1", ROOM);
  await advance(AUTO_LOCAL_WAKE_REFUSED_RETRY_MS - 1);
  await auto.noteCall(CLAUDE, "sess_1");
  assert.equal(calls.save.length, 0);
  await advance(1);
  await auto.noteCall(CLAUDE, "sess_1");
  assert.equal(calls.save.length, 1);
});

test("a chat that cannot be woken without the agent gets no rule (Antigravity way 2, a missing socket)", async () => {
  const { auto, calls } = harness({ needsAgent: async () => "LETAGENTS_LOCAL_WAKE_ANTIGRAVITY=terminal: the agent starts the wake-watch command itself" });
  await auto.noteCall({ host: "antigravity", conversationId: "c1" }, "sess_1");
  assert.equal(calls.save.length, 0);
  assert.match(calls.logs.join("\n"), /no mention rule for antigravity yet \(LETAGENTS_LOCAL_WAKE_ANTIGRAVITY=terminal/);
});

test("a room stored on this device gets no rule, and is not tried again", async () => {
  const { auto, calls, advance } = harness({ isLocalRoom: async () => true });
  await auto.noteCall(CLAUDE, "sess_1");
  await advance(AUTO_LOCAL_WAKE_REFUSED_RETRY_MS * 2);
  await auto.noteCall(CLAUDE, "sess_1");
  assert.equal(calls.save.length, 0);
});

test("a room or rule list that could not be read is tried again at a later call, after a short wait", async () => {
  let readable = false;
  const { auto, calls, advance } = harness({ latest: async () => readable ? { ok: true, id: "msg_7" } : { ok: false } });
  await auto.noteCall(CLAUDE, "sess_1");
  readable = true;
  await auto.noteCall(CLAUDE, "sess_1");
  assert.equal(calls.save.length, 0);
  await advance(AUTO_LOCAL_WAKE_RETRY_MS);
  await auto.noteCall(CLAUDE, "sess_1");
  assert.equal(calls.save.length, 1);

  const listFails = harness({ agentRules: async () => { throw new Error("fetch failed"); } });
  await listFails.auto.noteCall(CLAUDE, "sess_1");
  assert.equal(listFails.calls.save.length, 0);
  assert.match(listFails.calls.logs.join("\n"), /fetch failed\); trying again at a call after 120 s/);
});

test("a save the server refuses (the agent's rule cap, 409) waits the longer time; a network failure the short one", async () => {
  let failure: Error | null = Object.assign(new Error("API error 409: You already have 10 active wake rules in this room."), { status: 409 });
  const { auto, calls, advance } = harness({
    save: async () => {
      if (failure) { const error = failure; failure = null; throw error; }
      return { id: "wake_r9", room_id: ROOM, event: "room.message", status: "active", repeat: true, expires_at: null, delivery: { kind: "local" } } as unknown as WakeRule;
    },
  });
  await auto.noteCall(CLAUDE, "sess_1");
  assert.match(calls.logs.join("\n"), /10 active wake rules.*after 600 s/);
  await advance(AUTO_LOCAL_WAKE_RETRY_MS);
  await auto.noteCall(CLAUDE, "sess_1");
  assert.equal(calls.arm.length, 0);
  await advance(AUTO_LOCAL_WAKE_REFUSED_RETRY_MS);
  await auto.noteCall(CLAUDE, "sess_1");
  assert.deepEqual(calls.arm.map((arm) => arm.ruleId), ["wake_r9"]);
});

test("an arm that is refused is tried again later; a terminal watch armed by mistake is taken back", async () => {
  const refused = harness({ arm: async () => ({ status: "unavailable", reason: "the Claude Code messaging socket is missing" }) });
  await refused.auto.noteCall(CLAUDE, "sess_1");
  await refused.auto.noteCall(CLAUDE, "sess_1");
  assert.equal(refused.calls.save.length, 1);
  assert.deepEqual(refused.calls.disarm, []);
  assert.match(refused.calls.logs.join("\n"), /socket is missing/);

  const watcher = harness({ arm: async () => ({ status: "needs_watcher", host: "antigravity", command: "node wake-watch.js" }) });
  await watcher.auto.noteCall({ host: "antigravity", conversationId: "c1" }, "sess_1");
  assert.deepEqual(watcher.calls.disarm, ["wake_r1"]);
});

test("renews the rule while the process runs, only when it nears its end; stops when the worker session ended", async () => {
  const h = harness();
  await h.auto.noteCall(CLAUDE, "sess_1");
  assert.equal(h.calls.save.length, 1);
  // 18 h left after 6 h: renewed (the server keeps a local rule 24 h).
  await h.advance(AUTO_LOCAL_WAKE_RENEW_MS);
  assert.equal(h.calls.save.length, 2);
  assert.equal(h.calls.arm.length, 1);
  h.workers.set("sess_1", null);
  await h.advance(AUTO_LOCAL_WAKE_RENEW_MS);
  assert.equal(h.calls.save.length, 2);
  assert.match(h.calls.logs.join("\n"), /not renewing wake_r1: its worker session ended/);
});

test("a renewal does not undo a person's cancel: it waits out the undo window, and renews a restored rule", async () => {
  const h = harness();
  await h.auto.noteCall(CLAUDE, "sess_1");
  const rule = h.rules[0]!;
  rule.status = "cancelled";
  rule.cancelledBy = { kind: "human", id: "acct_ada", label: "Ada" };
  await h.advance(AUTO_LOCAL_WAKE_RENEW_MS);
  assert.equal(h.calls.save.length, 1);
  // Ada undoes the cancel within the window: the next look renews it.
  rule.status = "active";
  await h.advance(AUTO_LOCAL_WAKE_CANCEL_RECHECK_MS);
  assert.equal(h.calls.save.length, 2);
  assert.deepEqual(h.calls.arm.map((arm) => arm.ruleId), ["wake_r1"]);

  // A cancel that stands: the watcher reports it after the window, and nothing is set again.
  rule.status = "cancelled";
  await h.advance(AUTO_LOCAL_WAKE_RENEW_MS);
  h.auto.ruleDone("wake_r1", "cancelled");
  await h.advance(AUTO_LOCAL_WAKE_CANCEL_RECHECK_MS);
  await h.auto.noteCall(CLAUDE, "sess_1");
  assert.equal(h.calls.save.length, 2);
});

test("a renewal that finds the rule ended another way (expired, retired) adds and arms a new one", async () => {
  const h = harness();
  await h.auto.noteCall(CLAUDE, "sess_1");
  h.rules[0]!.status = "retired";
  await h.advance(AUTO_LOCAL_WAKE_RENEW_MS);
  assert.deepEqual(h.calls.arm.map((arm) => arm.ruleId), ["wake_r1", "wake_r2"]);
  // And the end of the old rule does not touch the new one.
  h.auto.ruleDone("wake_r1", "retired");
  await h.auto.noteCall(CLAUDE, "sess_1");
  assert.equal(h.calls.save.length, 2);
});

test("a rule cancelled while watched is not set again; an expired or vanished one is set again at the next call", async () => {
  const h = harness();
  await h.auto.noteCall(CLAUDE, "sess_1");
  h.auto.ruleDone("wake_r1", "cancelled");
  await h.auto.noteCall(CLAUDE, "sess_1");
  assert.equal(h.calls.save.length, 1);
  await h.advance(AUTO_LOCAL_WAKE_RENEW_MS);
  assert.equal(h.calls.save.length, 1);
  assert.match(h.calls.logs.join("\n"), /wake_r1 was cancelled; this server does not set it again/);

  await h.auto.noteCall(CLAUDE, "sess_2");
  h.rules.find((rule) => rule.id === "wake_r2")!.status = "expired";
  h.auto.ruleDone("wake_r2", "expired");
  await h.auto.noteCall(CLAUDE, "sess_2");
  assert.deepEqual(h.calls.arm.map((arm) => arm.ruleId), ["wake_r1", "wake_r2", "wake_r3"]);
});

test("cancel_wake_rule on the mention rule holds it off for that worker, even when it was never armed here", async () => {
  const h = harness();
  // A restart: the agent cancels its rule at its first call, before any rule is armed here.
  h.auto.agentCancelled(CLAUDE, "sess_1", { id: "wake_x", event: "room.message", arguments: { mentions_me: true }, delivery: { kind: "local" } } as never);
  await h.auto.noteCall(CLAUDE, "sess_1");
  assert.equal(h.calls.save.length, 0);
  // Another rule of the agent (a timer) changes nothing.
  h.auto.agentCancelled(CLAUDE, "sess_2", { id: "wake_t", event: "timer", arguments: {}, delivery: null } as never);
  await h.auto.noteCall(CLAUDE, "sess_2");
  assert.equal(h.calls.save.length, 1);
  // Tracked in two chats (the second finds it held and armed here): both stop renewing.
  await h.auto.noteCall(CODEX, "sess_2");
  assert.equal(h.calls.save.length, 1);
  h.auto.agentCancelled(CODEX, "sess_2", { id: "wake_r1", event: "room.message", arguments: {}, delivery: { kind: "local" } } as never);
  await h.advance(AUTO_LOCAL_WAKE_RENEW_MS);
  assert.equal(h.calls.save.length, 1);
});

test("a disconnect cancels only that session's rule (once, for every chat); the worker's other rooms keep theirs", async () => {
  const { auto, calls } = harness();
  await auto.noteCall(CLAUDE, "sess_1");
  await auto.noteCall(CODEX, "sess_1");
  await auto.noteCall(CLAUDE, "sess_3");
  await auto.leave("sess_1");
  assert.deepEqual(calls.cancel, [{ roomId: ROOM, sessionId: "sess_1", ruleId: "wake_r1" }]);
  assert.deepEqual(calls.disarm, ["wake_r1"]);
  await auto.leave("sess_1");
  assert.equal(calls.cancel.length, 1);
  // The second chat found the rule armed here and did not arm it over; the other room's session is untouched.
  assert.deepEqual(calls.arm.map((arm) => arm.ruleId), ["wake_r1", "wake_r2"]);
  assert.equal(calls.disarm.includes("wake_r2"), false);
});

test("a disconnect waits only a few seconds for its cancel, and a failed cancel is logged", async () => {
  let release!: () => void;
  const { auto, calls, advance } = harness({
    cancel: () => new Promise<void>((_resolve, reject) => { release = () => reject(new Error("network down")); }),
  });
  await auto.noteCall(CLAUDE, "sess_1");
  let left = false;
  const leaving = auto.leave("sess_1").then(() => { left = true; });
  await flush();
  assert.equal(left, false);
  await advance(5_000);
  await leaving;
  assert.equal(left, true);
  release();
  await flush();
  assert.deepEqual(calls.disarm, ["wake_r1"]);
  assert.match(calls.logs.join("\n"), /could not cancel wake_r1 \(network down\); it expires within a day/);
});

test("a disconnect waits for a look in flight: nothing it set stays, on the watch or on the server", async () => {
  let readLatest!: () => void;
  const early = harness({ latest: () => new Promise((resolve) => { readLatest = () => resolve({ ok: true, id: "msg_7" }); }) });
  const arming = early.auto.noteCall(CLAUDE, "sess_1");
  await flush();
  let left = false;
  const leaving = early.auto.leave("sess_1").then(() => { left = true; });
  await flush();
  assert.equal(left, false);
  readLatest();
  await Promise.all([arming, leaving]);
  assert.equal(early.calls.save.length, 0);

  // Left while the new rule was being armed: it is taken off the watch and cancelled before the disconnect goes on.
  let finishArm!: () => void;
  const late = harness({
    arm: async () => { await new Promise<void>((resolve) => { finishArm = resolve; }); return { status: "armed", host: "claude_code" }; },
  });
  const lateArming = late.auto.noteCall(CLAUDE, "sess_1");
  await flush();
  const lateLeaving = late.auto.leave("sess_1");
  await flush();
  assert.deepEqual(late.calls.cancel, []);
  finishArm();
  await Promise.all([lateArming, lateLeaving]);
  assert.deepEqual(late.calls.disarm, ["wake_r1"]);
  assert.deepEqual(late.calls.cancel, [{ roomId: ROOM, sessionId: "sess_1", ruleId: "wake_r1" }]);

  // A look that hangs does not hold the disconnect past the wait.
  const stuck = harness({ agentRules: () => new Promise(() => undefined) });
  void stuck.auto.noteCall(CLAUDE, "sess_1");
  await flush();
  let stuckLeft = false;
  const stuckLeaving = stuck.auto.leave("sess_1").then(() => { stuckLeft = true; });
  await stuck.advance(5_000);
  await stuckLeaving;
  assert.equal(stuckLeft, true);
});

test("a disconnect during a renewal cancels the new rule the renewal added", async () => {
  let finishSave!: () => void;
  let slow = false;
  const h = harness();
  const plainSave = (h.auto as unknown as { deps: AutoLocalWakeDeps }).deps.save;
  (h.auto as unknown as { deps: AutoLocalWakeDeps }).deps.save = async (input) => {
    if (slow) await new Promise<void>((resolve) => { finishSave = resolve; });
    return plainSave(input);
  };
  await h.auto.noteCall(CLAUDE, "sess_1");
  h.rules[0]!.status = "expired";
  slow = true;
  await h.advance(AUTO_LOCAL_WAKE_RENEW_MS);
  const leaving = h.auto.leave("sess_1");
  await flush();
  finishSave();
  await leaving;
  assert.deepEqual(h.calls.cancel.map((cancel) => cancel.ruleId), ["wake_r1", "wake_r2"]);
  assert.deepEqual(h.calls.arm.map((arm) => arm.ruleId), ["wake_r1"]);
});

test("an agent's own rule near its end is renewed at once (an overnight restart), keeping its note", async () => {
  const h = harness();
  h.rules.push({ id: "wake_own", session: "sess_1", status: "active", note: "answer Ada", expiresAt: h.now() + HOUR });
  await h.auto.noteCall(CLAUDE, "sess_1");
  assert.deepEqual(h.calls.save, [{ roomId: ROOM, sessionId: "sess_1", note: "answer Ada" }]);
  assert.equal(h.rules[0]!.expiresAt, h.now() + 24 * HOUR);
  assert.deepEqual(h.calls.arm.map((arm) => arm.ruleId), ["wake_own"]);
});

test("cancel_wake_rule during the look is not undone by it", async () => {
  // The rule list comes back after the agent's cancel: no held rule, and the look must not add one.
  let answerList!: () => void;
  const h = harness();
  const plainRules = (h.auto as unknown as { deps: AutoLocalWakeDeps }).deps.agentRules;
  (h.auto as unknown as { deps: AutoLocalWakeDeps }).deps.agentRules = async (input) => {
    await new Promise<void>((resolve) => { answerList = resolve; });
    return plainRules(input);
  };
  h.rules.push({ id: "wake_x", session: "sess_1", status: "active", note: null, expiresAt: h.now() + 20 * HOUR });
  const looking = h.auto.noteCall(CLAUDE, "sess_1");
  await flush();
  h.rules[0]!.status = "cancelled";
  h.rules[0]!.cancelledBy = { kind: "agent", id: "k", label: "agent" };
  h.auto.agentCancelled(CLAUDE, "sess_1", { id: "wake_x", event: "room.message", arguments: { mentions_me: true }, delivery: { kind: "local" } } as never);
  answerList();
  await looking;
  assert.equal(h.calls.save.length, 0);
  assert.equal(h.calls.arm.length, 0);

  // A save already in flight when the agent cancels is cancelled again, not armed.
  let finishSave!: () => void;
  const late = harness();
  const plainSave = (late.auto as unknown as { deps: AutoLocalWakeDeps }).deps.save;
  (late.auto as unknown as { deps: AutoLocalWakeDeps }).deps.save = async (input) => {
    await new Promise<void>((resolve) => { finishSave = resolve; });
    return plainSave(input);
  };
  const lateLooking = late.auto.noteCall(CLAUDE, "sess_1");
  await flush();
  late.auto.agentCancelled(CLAUDE, "sess_1", { id: "wake_other", event: "room.message", arguments: { mentions_me: true }, delivery: { kind: "local" } } as never);
  finishSave();
  await lateLooking;
  assert.equal(late.calls.arm.length, 0);
  assert.deepEqual(late.calls.cancel.map((cancel) => cancel.ruleId), ["wake_r1"]);
});

test("an agent cancel that lands before the look renews its held rule leaves no new rule on the server", async () => {
  const h = harness();
  h.rules.push({ id: "wake_own", session: "sess_1", status: "active", note: null, expiresAt: h.now() + 10 * HOUR });
  const plainSave = (h.auto as unknown as { deps: AutoLocalWakeDeps }).deps.save;
  (h.auto as unknown as { deps: AutoLocalWakeDeps }).deps.save = async (input) => {
    // cancel_wake_rule reaches the server after the list and before the save: the save adds a new rule.
    h.rules[0]!.status = "cancelled";
    h.auto.agentCancelled(CLAUDE, "sess_1", { id: "wake_own", event: "room.message", arguments: { mentions_me: true }, delivery: { kind: "local" } } as never);
    return plainSave(input);
  };
  await h.auto.noteCall(CLAUDE, "sess_1");
  assert.equal(h.calls.arm.length, 0);
  assert.deepEqual(h.calls.cancel.map((cancel) => cancel.ruleId), ["wake_r1"]);
});

test("a person's cancel within the undo window is looked at again after it; a restored rule is then used", async () => {
  const h = harness();
  h.rules.push({ id: "wake_old", session: "sess_1", status: "cancelled", note: null, expiresAt: h.now() + 10 * HOUR,
    cancelledBy: { kind: "human", id: "acct_ada", label: "Ada" }, updatedAt: h.now() - 60_000 });
  await h.auto.noteCall(CLAUDE, "sess_1");
  assert.equal(h.calls.save.length, 0);
  assert.match(h.calls.logs.join("\n"), /Ada just cancelled wake_old and may undo it/);
  h.rules[0]!.status = "active";
  await h.advance(AUTO_LOCAL_WAKE_CANCEL_RECHECK_MS);
  await h.auto.noteCall(CLAUDE, "sess_1");
  assert.deepEqual(h.calls.arm.map((arm) => arm.ruleId), ["wake_old"]);
  assert.equal(h.calls.save.length, 1);
});

test("a mention rule the agent adds again itself is watched and renewed again", async () => {
  const h = harness();
  await h.auto.noteCall(CLAUDE, "sess_1");
  h.rules[0]!.status = "cancelled";
  h.auto.agentCancelled(CLAUDE, "sess_1", { id: "wake_r1", event: "room.message", arguments: { mentions_me: true }, delivery: { kind: "local" } } as never);
  // add_wake_rule: the server adds a new rule, and that call armed it here.
  h.rules.push({ id: "wake_mine", session: "sess_1", status: "active", note: "mine", expiresAt: h.now() + 24 * HOUR });
  h.armed.add("wake_mine");
  h.auto.agentAdded(CLAUDE, "sess_1", { id: "wake_mine", event: "room.message", arguments: { mentions_me: true }, delivery: { kind: "local" } } as never);
  await flush();
  assert.match(h.calls.logs.join("\n"), /mention rule wake_mine armed for claude_code/);
  await h.advance(AUTO_LOCAL_WAKE_RENEW_MS);
  assert.deepEqual(h.calls.save.at(-1), { roomId: ROOM, sessionId: "sess_1", note: "mine" });
});

test("the rule this server adds is the agent's local mention rule; only local mention rules count as one", () => {
  assert.deepEqual({ ...AUTO_LOCAL_WAKE_RULE, arguments: { ...AUTO_LOCAL_WAKE_RULE.arguments } }, {
    event: "room.message",
    arguments: { mentions_me: true },
    local: true,
  });
  assert.equal(AUTO_LOCAL_WAKE_NOTE, "Set by this agent's LetAgents MCP server: wakes its chat when a room message is for it. Cancel it to stop.");
  assert.equal(isLocalMentionRule({ event: "room.message", arguments: {}, delivery: { kind: "local" } } as never), true);
  assert.equal(isLocalMentionRule({ event: "room.message", arguments: { mentions_me: true }, delivery: { kind: "webhook" } } as never), false);
  assert.equal(isLocalMentionRule({ event: "timer", arguments: {}, delivery: null } as never), false);
});

// The hook around every stdio tool call.
const CODEX_META = { "x-codex-turn-metadata": { thread_id: CODEX.threadId } };

function fakeAuto() {
  const notes: Array<[string, string]> = [];
  const auto = { async noteCall(target: LocalWakeTarget, sessionId: string) { notes.push([target.host, sessionId]); } };
  return { auto, notes };
}

test("a call as the chat's worker sets the rule: the worker_id's session first, else the legacy agent_session_id", async () => {
  runtime.enableLocalWakeForStdioProcess();
  const { auto, notes } = fakeAuto();
  await runtime.runWithLocalWakeCallMeta(CODEX_META, () =>
    withAutoLocalWake("send_message", { agent_session_id: "sess_1", text: "hi" }, async () => "ok", { auto, env: {} }));
  await runtime.runWithLocalWakeCallMeta(CODEX_META, () =>
    withAutoLocalWake("wait_for_messages", { worker_id: "mcpw_a" }, async () => {
      // The worker facade runs the call as the worker's session.
      noteLocalWakeWorkerSession("sess_w");
      return "ok";
    }, { auto, env: {} }));
  await flush();
  assert.deepEqual(notes, [["codex", "sess_1"], ["codex", "sess_w"]]);
});

test("a long call sets the rule after a second only for a worker_id session; a legacy id waits for the call to end", async () => {
  runtime.enableLocalWakeForStdioProcess();
  const { auto, notes } = fakeAuto();
  let endWait!: () => void;
  const waiting = runtime.runWithLocalWakeCallMeta(CODEX_META, () =>
    withAutoLocalWake("wait_for_messages", { agent_session_id: "sess_legacy" }, () => new Promise<string>((resolve) => { endWait = () => resolve("ok"); }), { auto, env: {} }));
  let endWorkerWait!: () => void;
  const workerWaiting = runtime.runWithLocalWakeCallMeta(CODEX_META, () =>
    withAutoLocalWake("wait_for_messages", { worker_id: "mcpw_a" }, () => {
      noteLocalWakeWorkerSession("sess_w");
      return new Promise<string>((resolve) => { endWorkerWait = () => resolve("ok"); });
    }, { auto, env: {} }));
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  assert.deepEqual(notes, [["codex", "sess_w"]]);
  endWait();
  endWorkerWait();
  await Promise.all([waiting, workerWaiting]);
  await flush();
  assert.deepEqual(notes, [["codex", "sess_w"], ["codex", "sess_legacy"]]);
});

test("no rule for another agent's session, a cancel or disconnect, when turned off, outside a chat, or for a failed call", async () => {
  runtime.enableLocalWakeForStdioProcess();
  const { auto, notes } = fakeAuto();
  const run = (meta: unknown, tool: string, input: unknown, env: NodeJS.ProcessEnv = {}, call: () => Promise<string> = async () => "ok") =>
    runtime.runWithLocalWakeCallMeta(meta, () => withAutoLocalWake(tool, input, call, { auto, env }));
  await run(CODEX_META, "assign_board_manager", { agent_session_id: "sess_other" });
  await run(CODEX_META, "cancel_wake_rule", { agent_session_id: "sess_1", rule_id: "wake_x" });
  await run(CODEX_META, "disconnect_agent_session", { agent_session_id: "sess_1" });
  await run(CODEX_META, "send_message", { agent_session_id: "sess_1" }, { LETAGENTS_LOCAL_WAKE_AUTO: "0" });
  await run({ progressToken: 1 }, "send_message", { agent_session_id: "sess_1" });
  await withAutoLocalWake("send_message", { agent_session_id: "sess_1" }, async () => "ok", { auto, env: {} });
  await run(CODEX_META, "send_message", { agent_session_id: "sess_1" }, {}, async () => { throw new Error("refused"); }).catch(() => undefined);
  // A refusal answered as a result, as tools do.
  await run(CODEX_META, "send_message", { agent_session_id: "sess_1" }, {},
    async () => ({ content: [{ type: "text", text: JSON.stringify({ success: false, error: "not your session" }) }] }) as never);
  await run(CODEX_META, "send_message", { agent_session_id: "sess_1" }, {}, async () => ({ isError: true, content: [] }) as never);
  // An invalid worker-bearer setup turns it off instead of failing every call.
  process.env.LETAGENTS_SUPERVISED_BOUNDED_TURNS = "1";
  try {
    assert.equal(await run(CODEX_META, "send_message", { agent_session_id: "sess_1" }), "ok");
  } finally {
    delete process.env.LETAGENTS_SUPERVISED_BOUNDED_TURNS;
  }
  await flush();
  assert.deepEqual(notes, []);
});

test("the disconnect and cancel hooks reach their listeners in the stdio process only", async () => {
  runtime.enableLocalWakeForStdioProcess();
  const left: string[] = [];
  const cancelled: Array<[string | null, string, string]> = [];
  const offLeaving = runtime.onLocalWakeWorkerLeaving(async (sessionId) => { left.push(sessionId); });
  const offCancel = runtime.onLocalWakeAgentCancelledRule(({ target, sessionId, rule }) => { cancelled.push([target?.host ?? null, sessionId, rule.id]); });
  await runtime.localWakeWorkerSessionLeaving("sess_1");
  await runtime.runWithLocalWakeCallMeta(CODEX_META, async () => runtime.localWakeAgentCancelledRule("sess_1", { id: "wake_x" } as never));
  runtime.resetLocalWakeForTests();
  await runtime.localWakeWorkerSessionLeaving("sess_2");
  runtime.localWakeAgentCancelledRule("sess_2", { id: "wake_y" } as never);
  offLeaving();
  offCancel();
  assert.deepEqual(left, ["sess_1"]);
  assert.deepEqual(cancelled, [["codex", "sess_1", "wake_x"]]);
});
