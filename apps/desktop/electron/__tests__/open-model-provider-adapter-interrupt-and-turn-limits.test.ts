import "./isolated-home.js";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OpenModelProviderAdapter } from "#provider-runtime/agents/open-model-provider-adapter.js";
import {
  ProviderTurnControlError,
  type ProviderStreamEvent,
} from "#provider-runtime/agents/provider-adapter.js";
import { OpenCodeServerClient } from "#provider-runtime/agents/opencode-server-client.js";
import {
  json,
  LAUNCH_BUDGET_MS,
  createHarness,
  spawnRequest,
  spawnAdapter,
  assistantMessage,
} from "./open-model-provider-adapter.fixture.js";

test("Open Model interrupts the exact active session through the native abort endpoint", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  harness.holdTurnOpen();
  (handle as unknown as { activeRoomTurnId: string | null }).activeRoomTurnId = "turn-active";
  let dispatchMarked = false;
  let checkpointedTurnId: string | null = null;

  const result = await adapter.controlTurn(handle, null, {
    targetTurnId: "turn-active",
    checkpointTurnStarted: async (turnId) => { checkpointedTurnId = turnId; },
    markDispatched: async () => { dispatchMarked = true; },
  });

  assert.deepEqual(result, {
    capability: "native_interrupt",
    interrupted: true,
    resumed: false,
    state: "idle",
  });
  assert.equal(checkpointedTurnId, "turn-active");
  assert.equal(dispatchMarked, true);
  assert.deepEqual(harness.aborts, ["session-open-model-1"]);
});

test("Open Model interrupts a session that is waiting to retry a failed model request", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  harness.holdTurnInRetry();
  (handle as unknown as { activeRoomTurnId: string | null }).activeRoomTurnId = "turn-active";

  const result = await adapter.controlTurn(handle, null, { targetTurnId: "turn-active" });

  assert.deepEqual(result, {
    capability: "native_interrupt",
    interrupted: true,
    resumed: false,
    state: "idle",
  });
  assert.deepEqual(harness.aborts, ["session-open-model-1"], "a retrying turn is still running and must be aborted");
});

test("Open Model keeps observing a recovered turn that is waiting to retry", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  harness.holdTurnInRetry();
  // The assistant message exists from the first attempt but has no answer yet.
  harness.setTranscriptFactories([
    (turnId) => [{ info: { id: "assistant-retrying", role: "assistant", parentID: turnId, time: { created: 10 } }, parts: [] }],
    (turnId) => [assistantMessage(turnId, "assistant-retrying", 10, "Answer after the retry.")],
  ]);
  let settled = false;
  const firstSnapshot = harness.nextMessageRead();
  const recovered = adapter.recoverRoomTurn(handle, {
    inboxItemId: "inbox-recovery",
    providerTurnId: "turn-recovery",
  }).finally(() => { settled = true; });

  // The boundary decision follows the first transcript snapshot and one
  // status read; let both finish before looking.
  await firstSnapshot;
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(harness.statusReads >= 1, "the adapter consulted the session status");
  assert.equal(settled, false, "a retrying turn is not a turn boundary");

  harness.completeTurn();
  const result = await recovered;
  assert.equal(result.outcome, "reply");
  assert.equal(result.text, "Answer after the retry.");
});

test("Open Model verifies a Stop only once a retrying session is idle", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  harness.holdTurnInRetry();
  harness.holdStatusAfterAbort(3);
  (handle as unknown as { activeRoomTurnId: string | null }).activeRoomTurnId = "turn-active";
  const readsBeforeStop = harness.statusReads;

  // The adapter's wait between status reads does not hold the event loop open.
  const keepAlive = setInterval(() => undefined, 25);
  const result = await adapter.controlTurn(handle, null, { targetTurnId: "turn-active" })
    .finally(() => clearInterval(keepAlive));

  assert.equal(result.interrupted, true);
  // Two reads precede the abort; the three held reads and the idle read follow it.
  assert.ok(
    harness.statusReads - readsBeforeStop >= 6,
    `the abort is not verified while the session still reports retry (${harness.statusReads - readsBeforeStop} reads)`,
  );
});

test("Open Model settles a turn stopped during a retry as unreadable, not as a provider failure", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  harness.holdTurnInRetry();
  // OpenCode completes the assistant message without an error or any parts
  // when the interrupt lands in a retry backoff, and emits only session.idle.
  harness.setTranscriptFactories([
    (turnId) => [{ info: { id: "assistant-retrying", role: "assistant", parentID: turnId, time: { created: 10 } }, parts: [] }],
    (turnId) => [{ info: { id: "assistant-retrying", role: "assistant", parentID: turnId, time: { created: 10, completed: 11 } }, parts: [] }],
  ]);
  let turnId: string | null = null;
  const firstSnapshot = harness.nextMessageRead();
  const turn = adapter.runRoomTurn(handle, {
    inboxItemId: "inbox-stop-during-retry",
    sourceMessage: { text: "hello" },
    activation: { kind: "mention" },
    actionId: "action-stop-during-retry",
  }, { checkpointTurnStarted: async (id) => { turnId = id; } });
  await firstSnapshot;

  const keepAlive = setInterval(() => undefined, 25);
  try {
    const stopped = await adapter.controlTurn(handle, null, { targetTurnId: turnId! });
    harness.completeTurn();

    assert.equal(stopped.interrupted, true);
    assert.deepEqual(harness.aborts, ["session-open-model-1"]);
    assert.deepEqual(await turn, { turnId, outcome: "unreadable", text: null, evidence: "none" });
  } finally {
    clearInterval(keepAlive);
  }
});

test("OpenCode session status reads every listed session as an active turn", async () => {
  const statusFor = (listed: unknown): Promise<string> => new OpenCodeServerClient(
    "http://127.0.0.1:43821",
    { username: "opencode", password: "secret" },
    async () => json(listed),
  ).status("session-open-model-1");

  assert.equal(await statusFor({ "session-open-model-1": { type: "busy" } }), "busy");
  assert.equal(await statusFor({ "session-open-model-1": { type: "retry", attempt: 1, message: "x", next: 1 } }), "busy");
  assert.equal(await statusFor({ "session-open-model-1": { type: "a-future-active-state" } }), "busy");
  assert.equal(await statusFor({ "session-open-model-1": {} }), "busy");
  assert.equal(await statusFor({ "session-open-model-1": "busy" }), "busy");
  assert.equal(await statusFor({ "session-open-model-1": null }), "idle");
  assert.equal(await statusFor({ "session-open-model-1": { type: "idle" } }), "idle");
  assert.equal(await statusFor({ "another-session": { type: "busy" } }), "idle");
  assert.equal(await statusFor({}), "idle");
});

test("Open Model reports a completed child as active while the native session is still busy", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  harness.holdTurnOpenWithTranscript();
  harness.setTranscriptFactories([
    () => [assistantMessage("turn-active", "assistant-tool", 10, null, "tool-calls")],
  ]);

  assert.equal(await adapter.inspectTurn(handle, "turn-active"), "active");
});

test("typed Open Model reports a step guardrail without aborting the native turn", async () => {
  const harness = createHarness();
  harness.setTranscriptFactories([
    (turnId) => [
      assistantMessage(turnId, "assistant-1", 10, null, "tool-calls"),
      assistantMessage(turnId, "assistant-2", 20, "A possible answer."),
      assistantMessage(turnId, "assistant-3", 30, "LETAGENTS_NO_ROOM_REPLY"),
    ],
  ]);
  const adapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-opencode-soft-steps-")),
    dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
    maxAssistantSteps: 2,
  });
  const handle = await adapter.spawn(spawnRequest({ lifecycleAuthorityMode: "typed" }));
  const stream: ProviderStreamEvent[] = [];
  adapter.onStream(handle, (event) => stream.push(event));

  const result = await adapter.runRoomTurn(handle, {
    inboxItemId: "inbox-soft-steps",
    sourceMessage: { text: "say hi" },
    activation: { decision: "activate" },
    actionId: "soft-steps",
  });

  assert.equal(result.outcome, "no_reply");
  assert.deepEqual(harness.aborts, []);
  assert.deepEqual(
    stream.filter((event) => event.method === "letagents/turnAttention").map((event) => event.payload),
    [{ kind: "step_guardrail", turnId: result.turnId, limit: 2 }],
  );
});

test("Open Model stop escalates the exact process from TERM to KILL", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  harness.completeObservedProcessExit({ type: "exit", code: null, signal: "SIGKILL" });
  const keepAlive = setInterval(() => undefined, 25);

  const terminal = await adapter.stop(handle, { graceMs: 1 }).finally(() => {
    clearInterval(keepAlive);
  });

  assert.deepEqual(harness.signals, [
    { pid: 6101, signal: "SIGTERM" },
    { pid: 6101, signal: "SIGKILL" },
  ]);
  assert.equal(terminal.terminalCause, "killed");
  assert.equal(terminal.signal, "SIGKILL");
});

test("typed Open Model reports a duration guardrail and keeps observing the exact turn", async () => {
  const harness = createHarness();
  harness.holdTurnOpen();
  const adapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-opencode-soft-timeout-")),
    dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 10,
  });
  const handle = await adapter.spawn(spawnRequest({ lifecycleAuthorityMode: "typed" }));
  const attentionEvents: ProviderStreamEvent[] = [];
  adapter.onStream(handle, (event) => {
    if (event.method !== "letagents/turnAttention") return;
    attentionEvents.push(event);
    harness.completeTurn();
  });

  const result = await adapter.runRoomTurn(handle, {
    inboxItemId: "inbox-soft-timeout",
    sourceMessage: { text: "stay busy" },
    activation: { decision: "activate" },
    actionId: "soft-timeout",
  });

  assert.equal(result.outcome, "reply");
  assert.deepEqual(harness.aborts, []);
  assert.deepEqual(attentionEvents.map((event) => event.payload), [
    { kind: "duration_guardrail", turnId: result.turnId, limitMs: 10 },
  ]);
  assert.equal(harness.messageReads, 2, "the guardrail does not restart transcript polling");
});

test("Open Model bounds a hung status probe to the turn-control budget instead of hanging the Stop", async () => {
  const harness = createHarness();
  const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-opencode-stop-budget-"));
  const originalFetch = harness.dependencies.fetch;
  let aborted = false;
  harness.dependencies.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/session/status") {
      // Pre-abort checks see a busy session; the post-abort idle probe hangs to
      // model a server that stopped answering /session/status.
      if (!aborted) return json({ "session-open-model-1": { type: "busy" } });
      return new Promise<Response>(() => {});
    }
    if (url.pathname.endsWith("/abort") && init?.method === "POST") {
      aborted = true;
    }
    return originalFetch(input, init);
  };
  const adapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
    turnControlTimeoutMs: 120,
  });
  const handle = await adapter.spawn(spawnRequest());
  (handle as unknown as { activeRoomTurnId: string | null }).activeRoomTurnId = "turn-hung-status";

  const startedAt = Date.now();
  await assert.rejects(
    adapter.controlTurn(handle, null, { targetTurnId: "turn-hung-status" }),
    (error: unknown) => {
      assert.ok(error instanceof ProviderTurnControlError);
      assert.equal(error.turnControlOutcome, "uncertain");
      assert.match(error.message, /turn boundary could not be verified/);
      return true;
    },
  );
  assert.ok(Date.now() - startedAt < 2_000, "a hung status probe must not stretch the Stop far past its 120ms budget");
  assert.deepEqual(harness.aborts, ["session-open-model-1"]);
});

test("Open Model clears the working projection and active turn id when a non-bounded turn error propagates", async () => {
  const { adapter, handle } = await spawnAdapter();

  await assert.rejects(
    adapter.runRoomTurn(handle, {
      inboxItemId: "inbox-non-bounded-leak",
      sourceMessage: { text: "say hi" },
      activation: { decision: "activate" },
      actionId: "non-bounded-leak",
    }, {
      // A non-bounded failure (here a checkpoint write) after the turn read.
      checkpointTerminalResult: async () => { throw new Error("durable checkpoint write failed"); },
    }),
    /durable checkpoint write failed/,
  );

  assert.equal(handle.observedState(), "idle", "a non-bounded failure must not leak a working projection");
  assert.equal((handle as unknown as { activeRoomTurnId: string | null }).activeRoomTurnId, null, "the stale active turn id is cleared");
});
