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
  AUTO_LOCAL_WAKE_REFUSED_RETRY_MS,
  AUTO_LOCAL_WAKE_RENEW_MS,
  AUTO_LOCAL_WAKE_RETRY_MS,
  AutoLocalWake,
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

const flush = async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

function harness(overrides: Partial<AutoLocalWakeDeps> = {}) {
  let now = 1_000_000;
  const timers: Array<{ at: number; callback: () => void; cancelled: boolean }> = [];
  const workers = new Map<string, string | null>([["sess_1", ROOM], ["sess_2", ROOM]]);
  const serverRules = new Map<string, string>();
  let nextRule = 0;
  const calls = {
    save: [] as Array<{ roomId: string; sessionId: string }>,
    arm: [] as Array<{ ruleId: string; target: LocalWakeTarget; latest: unknown }>,
    cancel: [] as Array<{ roomId: string; sessionId: string; ruleId: string }>,
    disarm: [] as string[],
    logs: [] as string[],
  };
  const deps: AutoLocalWakeDeps = {
    sessionRoom: (sessionId) => workers.get(sessionId) ?? null,
    isLocalRoom: async () => false,
    needsAgent: async () => null,
    latest: async () => ({ ok: true, id: "msg_7" }),
    async save({ roomId, sessionId }) {
      calls.save.push({ roomId, sessionId });
      // The server keeps one rule per agent: adding it again returns it.
      let id = serverRules.get(sessionId);
      if (!id) { id = `wake_r${++nextRule}`; serverRules.set(sessionId, id); }
      return { id, room_id: roomId, event: "room.message", status: "active", repeat: true, expires_at: null, delivery: { kind: "local" } } as unknown as WakeRule;
    },
    async arm({ rule, target, latest }) {
      calls.arm.push({ ruleId: rule.id, target, latest });
      return { status: "armed", host: target.host };
    },
    async cancel(input) { calls.cancel.push(input); },
    disarm: (ruleId) => { calls.disarm.push(ruleId); },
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
    serverRules,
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
  assert.deepEqual(calls.save, [{ roomId: ROOM, sessionId: "sess_1" }]);
  assert.deepEqual(calls.arm, [{ ruleId: "wake_r1", target: CLAUDE, latest: { ok: true, id: "msg_7" } }]);
  // Another chat with the same worker (one Codex server, two threads) arms the same rule for itself.
  await auto.noteCall(CODEX, "sess_1");
  assert.equal(calls.save.length, 2);
  assert.deepEqual(calls.arm.map((arm) => [arm.ruleId, arm.target.host]), [["wake_r1", "claude_code"], ["wake_r1", "codex"]]);
  assert.match(calls.logs.join("\n"), /auto: mention rule wake_r1 armed for claude_code in github\.com\/acme\/app/);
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

test("a room that could not be read is tried again at a later call, after a short wait", async () => {
  let readable = false;
  const { auto, calls, advance } = harness({ latest: async () => readable ? { ok: true, id: "msg_7" } : { ok: false } });
  await auto.noteCall(CLAUDE, "sess_1");
  readable = true;
  await auto.noteCall(CLAUDE, "sess_1");
  assert.equal(calls.save.length, 0);
  await advance(AUTO_LOCAL_WAKE_RETRY_MS);
  await auto.noteCall(CLAUDE, "sess_1");
  assert.equal(calls.save.length, 1);
});

test("a save the server refuses (for example the agent's rule cap) is tried again after a short wait", async () => {
  let fail = true;
  const { auto, calls, advance } = harness({
    save: async () => {
      if (fail) { fail = false; throw new Error("You already have 10 active wake rules in this room."); }
      return { id: "wake_r9", room_id: ROOM, event: "room.message", status: "active", repeat: true, expires_at: null, delivery: { kind: "local" } } as unknown as WakeRule;
    },
  });
  await auto.noteCall(CLAUDE, "sess_1");
  assert.match(calls.logs.join("\n"), /10 active wake rules/);
  await auto.noteCall(CLAUDE, "sess_1");
  assert.equal(calls.arm.length, 0);
  await advance(AUTO_LOCAL_WAKE_RETRY_MS);
  await auto.noteCall(CLAUDE, "sess_1");
  assert.deepEqual(calls.arm.map((arm) => arm.ruleId), ["wake_r9"]);
});

test("an arm that is refused is tried again later, not at every call", async () => {
  const { auto, calls } = harness({ arm: async () => ({ status: "unavailable", reason: "the Claude Code messaging socket is missing" }) });
  await auto.noteCall(CLAUDE, "sess_1");
  await auto.noteCall(CLAUDE, "sess_1");
  assert.equal(calls.save.length, 1);
  assert.match(calls.logs.join("\n"), /socket is missing/);
});

test("renews the rule while the process runs; stops renewing when the worker session ended", async () => {
  const { auto, calls, workers, advance } = harness();
  await auto.noteCall(CLAUDE, "sess_1");
  assert.equal(calls.save.length, 1);
  await advance(AUTO_LOCAL_WAKE_RENEW_MS);
  assert.equal(calls.save.length, 2);
  // Same rule: nothing is armed again.
  assert.equal(calls.arm.length, 1);
  workers.set("sess_1", null);
  await advance(AUTO_LOCAL_WAKE_RENEW_MS);
  assert.equal(calls.save.length, 2);
  assert.match(calls.logs.join("\n"), /not renewing wake_r1: its worker session ended/);
});

test("a renewal that finds the old rule gone arms the new one", async () => {
  const { auto, calls, serverRules, advance } = harness();
  await auto.noteCall(CLAUDE, "sess_1");
  serverRules.set("sess_1", "wake_new");
  await advance(AUTO_LOCAL_WAKE_RENEW_MS);
  assert.deepEqual(calls.arm.map((arm) => arm.ruleId), ["wake_r1", "wake_new"]);
  // And the end of the old rule does not touch the new one.
  auto.ruleDone("wake_r1", "retired");
  await auto.noteCall(CLAUDE, "sess_1");
  assert.equal(calls.save.length, 2);
});

test("a cancelled rule is not set again; an expired or vanished one is set again at the next call", async () => {
  const { auto, calls, serverRules, advance } = harness();
  await auto.noteCall(CLAUDE, "sess_1");
  auto.ruleDone("wake_r1", "cancelled");
  await auto.noteCall(CLAUDE, "sess_1");
  assert.equal(calls.save.length, 1);
  // A cancelled rule is not renewed either.
  await advance(AUTO_LOCAL_WAKE_RENEW_MS);
  assert.equal(calls.save.length, 1);
  assert.match(calls.logs.join("\n"), /wake_r1 was cancelled; this server does not set it again/);

  await auto.noteCall(CLAUDE, "sess_2");
  assert.equal(calls.save.length, 2);
  serverRules.delete("sess_2");
  auto.ruleDone("wake_r2", "expired");
  await auto.noteCall(CLAUDE, "sess_2");
  assert.deepEqual(calls.arm.map((arm) => arm.ruleId), ["wake_r1", "wake_r2", "wake_r3"]);
});

test("a disconnect cancels the worker's rule first (once, for every chat), and a new worker gets its own", async () => {
  const { auto, calls } = harness();
  await auto.noteCall(CLAUDE, "sess_1", "mcpw_a");
  await auto.noteCall(CODEX, "sess_1");
  await auto.leave({ workerId: "mcpw_a" });
  assert.deepEqual(calls.cancel, [{ roomId: ROOM, sessionId: "sess_1", ruleId: "wake_r1" }]);
  assert.deepEqual(calls.disarm, ["wake_r1"]);
  // A disconnect by legacy session id finds it the same way; nothing is left to cancel now.
  await auto.leave({ sessionId: "sess_1" });
  assert.equal(calls.cancel.length, 1);
  await auto.noteCall(CLAUDE, "sess_2");
  assert.deepEqual(calls.arm.map((arm) => arm.ruleId), ["wake_r1", "wake_r1", "wake_r2"]);
});

test("a disconnect waits only a few seconds for its cancel, and a failed cancel is logged", async () => {
  let release!: () => void;
  const { auto, calls, advance } = harness({
    cancel: () => new Promise<void>((_resolve, reject) => { release = () => reject(new Error("network down")); }),
  });
  await auto.noteCall(CLAUDE, "sess_1");
  let left = false;
  const leaving = auto.leave({ sessionId: "sess_1" }).then(() => { left = true; });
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

test("a worker that leaves while its rule is being set does not keep the watch", async () => {
  let saved!: () => void;
  const { auto, calls } = harness({
    latest: () => new Promise((resolve) => { saved = () => resolve({ ok: true, id: "msg_7" }); }),
  });
  const arming = auto.noteCall(CLAUDE, "sess_1");
  await flush();
  await auto.leave({ sessionId: "sess_1" });
  saved();
  await arming;
  assert.equal(calls.save.length, 0);
  assert.equal(calls.arm.length, 0);
});

test("the rule this server adds is the agent's own mention rule, as a local rule with a note people see", () => {
  assert.deepEqual({ ...AUTO_LOCAL_WAKE_RULE, arguments: { ...AUTO_LOCAL_WAKE_RULE.arguments } }, {
    event: "room.message",
    arguments: { mentions_me: true },
    note: "Set by this agent's LetAgents MCP server: wakes its chat when a room message is for it. Cancel it to stop.",
    local: true,
  });
});

// The hook around every stdio tool call.
const CODEX_META = { "x-codex-turn-metadata": { thread_id: CODEX.threadId } };

function fakeAuto() {
  const seen = { notes: [] as Array<[string, string, string | undefined]>, leaves: [] as unknown[] };
  const auto = {
    async noteCall(target: LocalWakeTarget, sessionId: string, workerId?: string) { seen.notes.push([target.host, sessionId, workerId]); },
    async leave(input: unknown) { seen.leaves.push(input); },
  } as unknown as InstanceType<typeof AutoLocalWake>;
  return { auto, seen };
}

test("a call as the chat's worker sets the rule: the worker_id's session first, else the legacy agent_session_id", async () => {
  runtime.enableLocalWakeForStdioProcess();
  const { auto, seen } = fakeAuto();
  await runtime.runWithLocalWakeCallMeta(CODEX_META, () =>
    withAutoLocalWake("send_message", { agent_session_id: "sess_1", text: "hi" }, async () => "ok", { auto, env: {} }));
  await runtime.runWithLocalWakeCallMeta(CODEX_META, () =>
    withAutoLocalWake("wait_for_messages", { worker_id: "mcpw_a" }, async () => {
      // The worker facade runs the call as the worker's session.
      noteLocalWakeWorkerSession("sess_w");
      return "ok";
    }, { auto, env: {} }));
  await flush();
  assert.deepEqual(seen.notes, [["codex", "sess_1", undefined], ["codex", "sess_w", "mcpw_a"]]);
});

test("no rule for another agent's session, when turned off, outside a chat, or for a failed call", async () => {
  runtime.enableLocalWakeForStdioProcess();
  const { auto, seen } = fakeAuto();
  await runtime.runWithLocalWakeCallMeta(CODEX_META, () =>
    withAutoLocalWake("assign_board_manager", { agent_session_id: "sess_other" }, async () => "ok", { auto, env: {} }));
  await runtime.runWithLocalWakeCallMeta(CODEX_META, () =>
    withAutoLocalWake("send_message", { agent_session_id: "sess_1" }, async () => "ok", { auto, env: { LETAGENTS_LOCAL_WAKE_AUTO: "0" } }));
  await runtime.runWithLocalWakeCallMeta({ progressToken: 1 }, () =>
    withAutoLocalWake("send_message", { agent_session_id: "sess_1" }, async () => "ok", { auto, env: {} }));
  await withAutoLocalWake("send_message", { agent_session_id: "sess_1" }, async () => "ok", { auto, env: {} });
  await runtime.runWithLocalWakeCallMeta(CODEX_META, () =>
    withAutoLocalWake("send_message", { agent_session_id: "sess_1" }, async () => { throw new Error("refused"); }, { auto, env: {} }))
    .catch(() => undefined);
  await flush();
  assert.deepEqual(seen.notes, []);
});

test("a disconnect cancels the rule before the worker leaves, and sets none", async () => {
  runtime.enableLocalWakeForStdioProcess();
  const { auto, seen } = fakeAuto();
  const order: string[] = [];
  (auto as unknown as { leave(input: unknown): Promise<void> }).leave = async (input) => { order.push("leave"); seen.leaves.push(input); };
  await runtime.runWithLocalWakeCallMeta(CODEX_META, () =>
    withAutoLocalWake("disconnect_agent_session", { worker_id: "mcpw_a" }, async () => { order.push("disconnect"); return "ok"; }, { auto, env: {} }));
  await flush();
  assert.deepEqual(order, ["leave", "disconnect"]);
  assert.deepEqual(seen.leaves, [{ sessionId: undefined, workerId: "mcpw_a" }]);
  assert.deepEqual(seen.notes, []);
});
