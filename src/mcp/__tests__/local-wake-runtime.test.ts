import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Local wake as the npm package wires it: who may use it, what an agent is
// told, and how a call's `_meta` reaches the reads it makes. No network: the
// API URL points at a closed port and no rule is armed.
const tempDir = mkdtempSync(join(tmpdir(), "letagents-local-wake-"));
process.env.DB_URL ??= "postgresql://test:test@127.0.0.1:1/test";
process.env.LETAGENTS_API_URL = "http://127.0.0.1:1";
process.env.LETAGENTS_STATE_PATH = join(tempDir, "state.json");
process.env.LETAGENTS_CHAT_STORAGE = "cloud";
delete process.env.LETAGENTS_AGENT_SESSION_BEARER;
delete process.env.LETAGENTS_EXECUTION_PROFILE;
delete process.env.LETAGENTS_LOCAL_WAKE;

const runtime = await import("../server/runtime/local-wake/index.js");
const { describeWakeUp, LOCAL_WAKE_AUTO_HOW, LOCAL_WAKE_HOW } = await import("../server/runtime/wake-up.js");
const { localWakeTargetKey } = await import("../server/runtime/local-wake/host.js");

test.after(() => {
  runtime.stopLocalWake();
  runtime.resetLocalWakeForTests();
  rmSync(tempDir, { recursive: true, force: true });
});

const CODEX_META = { "x-codex-turn-metadata": { thread_id: "01a20329-5c78-7d73-a002-2b1202dfa7e8" } };
const RULE = { id: "wake_ab12", room_id: "r1", event: "timer", status: "active", repeat: false, expires_at: null } as const;

test("outside the stdio process (the remote endpoint) local wake stays quiet", () => {
  runtime.resetLocalWakeForTests();
  const refusal = runtime.localWakeTargetForRuleCall(CODEX_META, {});
  assert.deepEqual(refusal, { reason: "only the local npm MCP server can wake its chat", quiet: true });
  assert.equal(runtime.localWakeHost({}), null);
});

test("in the stdio process: supervised profiles stay quiet, the off switch is said, other clients are told", () => {
  runtime.enableLocalWakeForStdioProcess();
  const supervised = { LETAGENTS_EXECUTION_PROFILE: "supervised_room_turn", LETAGENTS_SUPERVISED_BOUNDED_TURNS: "1" };
  assert.deepEqual(runtime.localWakeTargetForRuleCall(CODEX_META, supervised),
    { reason: "a supervised agent is woken by its supervisor", quiet: true });
  assert.deepEqual(runtime.localWakeTargetForRuleCall(CODEX_META, { LETAGENTS_LOCAL_WAKE: "0" }),
    { reason: "LETAGENTS_LOCAL_WAKE=0 turned local wake off", quiet: false });
  assert.deepEqual(runtime.localWakeTargetForRuleCall({ progressToken: 1 }, {}),
    { reason: "this chat app is not one LetAgents can wake (Claude Code, Codex, Antigravity)", quiet: false });
  assert.deepEqual(runtime.localWakeTargetForRuleCall(CODEX_META, {}),
    { target: { host: "codex", threadId: "01a20329-5c78-7d73-a002-2b1202dfa7e8" } });
});

test("a rule is not armed when the room could not be read or the wake could not be sent", async () => {
  runtime.enableLocalWakeForStdioProcess();
  const target = { host: "codex", threadId: "t1" } as const;
  assert.deepEqual(await runtime.armLocalWakeForRule({ rule: RULE, target, latest: { ok: false }, preflight: async () => null }),
    { status: "unavailable", reason: "the room could not be read, so the wake could not be watched" });
  assert.deepEqual(await runtime.armLocalWakeForRule({ rule: RULE, target, latest: { ok: true, id: "msg_3" }, preflight: async () => "the codex CLI was not found" }),
    { status: "unavailable", reason: "the codex CLI was not found" });
  assert.deepEqual(await runtime.armLocalWakeForRule({ rule: { ...RULE, status: "cancelled" }, target, latest: { ok: true, id: null } }),
    { status: "unavailable", reason: "the rule is cancelled" });
  assert.deepEqual(runtime.localWakeWatcher.armedRuleIds(), []);
});

test("a room.message rule is armed as a messages watch only when the server made it local", async () => {
  runtime.enableLocalWakeForStdioProcess();
  const target = { host: "codex", threadId: "t1" } as const;
  const messages = { ...RULE, id: "wake_msg1", event: "room.message", repeat: true } as const;
  assert.deepEqual(await runtime.armLocalWakeForRule({
    rule: { ...messages, delivery: { kind: "webhook", paused: false } }, target, latest: { ok: true, id: "msg_3" }, preflight: async () => null,
  }), { status: "unavailable", reason: "room.message rules are delivered by webhook or email" });
  assert.deepEqual(await runtime.armLocalWakeForRule({
    rule: { ...messages, delivery: { kind: "local", paused: false } }, target, latest: { ok: true, id: "msg_3" }, preflight: async () => null,
  }), { status: "armed", host: "codex" });
  const rooms = (runtime.localWakeWatcher as unknown as { rooms: Map<string, { cursor: string | null; rules: Map<string, { kind: string; repeat: boolean }> }> }).rooms;
  const armed = rooms.get("r1")!.rules.get("wake_msg1")!;
  assert.deepEqual({ kind: armed.kind, repeat: armed.repeat }, { kind: "messages", repeat: true });
  runtime.disarmLocalWake("wake_msg1");
  assert.deepEqual(runtime.localWakeWatcher.armedRuleIds(), []);
});

test("Antigravity: way 2 when way 1 cannot be armed, or when asked for; the watch file names this process", async () => {
  runtime.enableLocalWakeForStdioProcess();
  const target = { host: "antigravity", conversationId: "58a11a43-6dd5-491f-8eda-f660713bc3e1" } as const;
  const written: Array<{ dir: string; ruleId: string; pid: number }> = [];
  const writeWatchRecord = async (dir: string, ruleId: string, record: { pid: number }) => { written.push({ dir, ruleId, pid: record.pid }); };
  const env = { LETAGENTS_LOCAL_WAKE_DIR: join(tempDir, "wake") };
  const fallback = await runtime.armLocalWakeForRule({
    rule: { ...RULE, id: "wake_agy1" }, target, latest: { ok: true, id: "msg_3" },
    preflight: async () => "the Antigravity hub discovery file was not found", env, writeWatchRecord,
  });
  assert.equal(fallback.status, "needs_watcher");
  assert.equal((fallback as { reason?: string }).reason, "the Antigravity hub discovery file was not found");
  assert.match((fallback as { command: string }).command, /'[^']*wake-watch\.js' wake_agy1 --dir '[^']*wake'$/);
  assert.deepEqual(written, [{ dir: join(tempDir, "wake"), ruleId: "wake_agy1", pid: process.pid }]);
  const rooms = (runtime.localWakeWatcher as unknown as { rooms: Map<string, { rules: Map<string, { target: { via?: string } }> }> }).rooms;
  assert.equal(rooms.get("r1")!.rules.get("wake_agy1")!.target.via, "terminal");
  runtime.disarmLocalWake("wake_agy1");

  const asked = await runtime.armLocalWakeForRule({
    rule: { ...RULE, id: "wake_agy2" }, target, latest: { ok: true, id: "msg_3" },
    preflight: async () => null, env: { ...env, LETAGENTS_LOCAL_WAKE_ANTIGRAVITY: "terminal" }, writeWatchRecord,
  });
  assert.equal(asked.status, "needs_watcher");
  assert.equal((asked as { reason?: string }).reason, undefined);
  runtime.disarmLocalWake("wake_agy2");

  // Way 1 when it works and way 2 was not asked for.
  const way1 = await runtime.armLocalWakeForRule({
    rule: { ...RULE, id: "wake_agy3" }, target, latest: { ok: true, id: "msg_3" }, preflight: async () => null, env, writeWatchRecord,
  });
  assert.deepEqual(way1, { status: "armed", host: "antigravity" });
  runtime.disarmLocalWake("wake_agy3");
  assert.equal(written.length, 2);
});

test("a read is recorded for the chat that made the call, not for every chat", () => {
  runtime.enableLocalWakeForStdioProcess();
  runtime.runWithLocalWakeCallMeta(CODEX_META, () => {
    runtime.noteMessagesReturnedToAgent(["r1"], [{ id: "msg_9" }]);
  }, {});
  const seen = (runtime.localWakeWatcher as unknown as { seenByChat: Map<string, Set<string>> }).seenByChat;
  const mine = `${localWakeTargetKey({ host: "codex", threadId: "01a20329-5c78-7d73-a002-2b1202dfa7e8" })}\nr1`;
  assert.deepEqual([...(seen.get(mine) ?? [])], ["msg_9"]);
  assert.equal([...seen.keys()].length, 1);
  // A call with no chat of its own records nothing.
  runtime.noteMessagesReturnedToAgent(["r1"], [{ id: "msg_10" }]);
  assert.equal([...(seen.get(mine) ?? [])].includes("msg_10"), false);
});

test("wake_up names local wake for waits, and how room messages wake this chat too", () => {
  const wakeUp = describeWakeUp({ clientName: "codex", roomId: "r1", agentName: "Ada", agentKeys: ["k"], rules: [], localWakeHost: "codex" });
  assert.equal(wakeUp.status, "polling_only");
  assert.deepEqual(wakeUp.local_wake, { host: "codex", how: LOCAL_WAKE_HOW });
  assert.match(LOCAL_WAKE_HOW, /room\.message \{mentions_me: true\} with no webhook or email/);
  assert.match(LOCAL_WAKE_HOW, /Without it, room messages need the way above/);
  assert.equal(describeWakeUp({ clientName: "codex", roomId: "r1", agentName: "Ada", agentKeys: ["k"], rules: [] }).local_wake, undefined);
  // When this server sets the mention rule by itself, the agent is told so.
  const auto = describeWakeUp({ clientName: "codex", roomId: "r1", agentName: "Ada", agentKeys: ["k"], rules: [], localWakeHost: "codex", localWakeAuto: true });
  assert.deepEqual(auto.local_wake, { host: "codex", how: LOCAL_WAKE_AUTO_HOW });
  assert.match(LOCAL_WAKE_AUTO_HOW, /this server adds room\.message \{mentions_me: true\} for you once you use a room tool with your worker_id/);
});

test("the mention rule is set by this server unless turned off or local wake does not apply", () => {
  runtime.enableLocalWakeForStdioProcess();
  assert.equal(runtime.autoLocalWakeEnabled({}), true);
  assert.equal(runtime.autoLocalWakeEnabled({ LETAGENTS_LOCAL_WAKE_AUTO: "0" }), false);
  assert.equal(runtime.autoLocalWakeEnabled({ LETAGENTS_LOCAL_WAKE: "0" }), false);
  assert.equal(runtime.autoLocalWakeEnabled({ LETAGENTS_EXECUTION_PROFILE: "supervised_room_turn", LETAGENTS_SUPERVISED_BOUNDED_TURNS: "1" }), false);
  runtime.resetLocalWakeForTests();
  assert.equal(runtime.autoLocalWakeEnabled({}), false);
});
