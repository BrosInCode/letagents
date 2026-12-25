import "./isolated-home.js";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  OpenModelProviderAdapter,
  type OpenModelProviderAdapterDependencies,
} from "#provider-runtime/agents/open-model-provider-adapter.js";
import {
  PROCESS_ENDED_DURING_TURN,
  type ProviderStreamEvent,
} from "#provider-runtime/agents/provider-adapter.js";
import type { ProviderProcessExit } from "#provider-runtime/agents/provider-evidence.js";
import type { NativeExecutionObservation } from "../../shared/execution-protocol.js";
import type { OpenCodePermissionRequest } from "#provider-runtime/agents/opencode-server-client.js";
import { NO_REPLY_FAILURE } from "../../../../shared/room-turn-no-reply.mjs";
import {
  testMcpRuntime,
  type LaunchRecord,
  type TranscriptMessage,
  json,
  LAUNCH_BUDGET_MS,
  createHarness,
  spawnRequest,
  spawnAdapter,
  userMessage,
  toolStep,
  assistantMessage,
  assistantWithTool,
  nativeClient,
} from "./open-model-provider-adapter.fixture.js";

test("OpenCode control probe validates authenticated health and keeps failures degraded, never runtime-lost", async () => {
  const healthy = nativeClient(async (input, init) => {
    assert.equal(new URL(input).pathname, "/global/health");
    assert.equal(new Headers(init?.headers).get("authorization"), `Basic ${Buffer.from("opencode:client-test").toString("base64")}`);
    assert.ok(init?.signal);
    return json({ healthy: true, version: "1.18.20" });
  });
  assert.deepEqual(await healthy.probeControl(), { state: "responsive", version: "1.18.20" });
  const cases = [
    { fetch: async () => json({ healthy: true }), reason: "invalid_response" },
    { fetch: async () => json({ healthy: false, version: "1.18.20" }), reason: "invalid_response" },
    { fetch: async () => new Response("not JSON"), reason: "invalid_response" },
    { fetch: async () => json({}, 401), reason: "authentication_failed" },
    { fetch: async () => json({}, 503), reason: "http_error" },
    { fetch: async () => { throw new Error("private", { cause: Object.assign(new Error("private"), { code: "ECONNREFUSED" }) }); }, reason: "transport_refused" },
    { fetch: async () => { throw new Error("ECONNREFUSED is not structured evidence"); }, reason: "transport_error" },
  ];
  for (const fixture of cases) assert.deepEqual(await nativeClient(fixture.fetch).probeControl(), { state: "degraded", reason: fixture.reason });
  assert.equal(await nativeClient(async () => json({})).health(), true, "legacy startup health keeps its established behavior");
});

test("OpenCode control probe bounds stalled headers or bodies without stopping work", async () => {
  const never = () => new Promise<Response>(() => {});
  const controller = new AbortController();
  const aborted = nativeClient(never).probeControl(controller.signal);
  controller.abort();
  assert.deepEqual(await aborted, { state: "degraded", reason: "aborted" });
  const keepAlive = setInterval(() => undefined, 50);
  try {
    const started = Date.now();
    const results = await Promise.all([
      nativeClient(never).probeControl(),
      nativeClient(async () => new Response(new ReadableStream({ start() {} }))).probeControl(),
    ]);
    assert.deepEqual(results, [{ state: "degraded", reason: "timeout" }, { state: "degraded", reason: "timeout" }]);
    assert.ok(Date.now() - started < 5_000);
  } finally {
    clearInterval(keepAlive);
  }
});

test("Open Model emits exact structural tool outcomes before display without promoting tool failures to runtime failures", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const observations: NativeExecutionObservation[] = [];
  const order: string[] = [];
  adapter.onExecution(handle, (event) => { observations.push(event); order.push(`fact:${event.fact.domain}:${event.fact.kind}`); });
  adapter.onStream(handle, (event) => { if (event.kind === "tool_lifecycle") order.push("display:tool"); });
  harness.holdTurnOpenWithTranscript();
  harness.setTranscriptFactories([
    (turnId) => [assistantWithTool(turnId, "assistant-tool", 10, { status: "running", input: { command: "secret command" } })],
    (turnId) => [
      assistantWithTool(turnId, "assistant-tool", 10, { status: "error", input: { command: "secret command" }, error: "private error or permission denied" }),
      assistantMessage(turnId, "assistant-final", 20, "Recovered normally."),
    ],
  ]);
  harness.setStreamEvents([{ type: "session.idle", properties: { sessionID: handle.providerContinuationId } }]);
  const result = await adapter.runRoomTurn(handle, { inboxItemId: "typed-tool", sourceMessage: {}, activation: {}, actionId: "typed-tool" });
  const facts = observations.map((event) => event.fact);
  assert.equal(result.outcome, "reply");
  assert.equal(facts.some((fact) => fact.domain === "execution" && fact.kind === "started"), false, "running can still be waiting for permission");
  assert.deepEqual(facts.filter((fact) => fact.domain === "execution"), [{
    domain: "execution", kind: "completed", executionId: "call-1", operation: "command", sideEffects: "possible", outcome: "failed",
    providerContinuationId: handle.providerContinuationId, providerTurnId: result.turnId,
  }]);
  assert.ok(order.indexOf("fact:execution:completed") < order.lastIndexOf("display:tool"));
  assert.equal(facts.some((fact) => fact.domain === "runtime" && fact.state === "exited"), false);
  assert.equal(facts.some((fact) => fact.domain === "turn" && fact.turnOutcome === "failed"), false);
  assert.ok(facts.some((fact) => fact.domain === "turn" && fact.state === "terminal" && fact.turnOutcome === "completed"));
  assert.doesNotMatch(JSON.stringify(observations), /secret command|private error|permission denied|Recovered normally/);
  assert.ok(observations.every((event, index) => event.sequence === index + 1 && event.nativeProcessIdentity === "opencode-birth-6101"));
  const protocolModule = new URL("../../daemon/execution-protocol.ts", import.meta.url).href;
  const { parseExecutionFact } = await import(protocolModule);
  observations.forEach((event, index) => parseExecutionFact({ ...event.fact, factId: `fact_${index}`, agentId: "agent", executionGenerationId: "generation", runtimeGenerationId: "runtime", observerEpoch: 1, sourceSequence: event.sequence, observedAtMs: event.observedAtMs,
    ...("providerTurnId" in event.fact ? { turnId: "turn_internal" } : {}),
  }));
  assert.equal(harness.launches.length, 1);
  assert.deepEqual(harness.aborts, []);
});

test("Open Model typed turns preserve native model errors, next-turn reuse, and empty/no-reply outcomes", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const observations: NativeExecutionObservation[] = [];
  adapter.onExecution(handle, (event) => observations.push(event));
  harness.setTranscriptFactories([(turnId) => [{ info: { id: "assistant_error", role: "assistant", parentID: turnId, time: { completed: 11 }, error: { name: "APIError", data: { statusCode: 429 } } }, parts: [] }]]);
  await assert.rejects(adapter.runRoomTurn(handle, { inboxItemId: "model-error", sourceMessage: {}, activation: {}, actionId: "model-error" }));
  assert.ok(observations.some(({ fact }) => fact.domain === "turn" && fact.turnOutcome === "failed"));
  harness.setTranscriptFactories([(turnId) => [assistantMessage(turnId, "assistant_no_reply", 20, "LETAGENTS_NO_ROOM_REPLY")]]);
  const noReply = await adapter.runRoomTurn(handle, { inboxItemId: "no-reply", sourceMessage: {}, activation: {}, actionId: "no-reply" });
  assert.equal(noReply.outcome, "no_reply");
  assert.ok(observations.some(({ fact }) => fact.domain === "turn" && fact.providerTurnId === noReply.turnId && fact.turnOutcome === "completed"));
  harness.setTranscriptFactories([(turnId) => [assistantMessage(turnId, "assistant_empty", 30, null)]]);
  const empty = await adapter.runRoomTurn(handle, { inboxItemId: "empty", sourceMessage: {}, activation: {}, actionId: "empty" });
  assert.equal(empty.outcome, "failed", "a finished step without text cannot become readable on a re-read");
  assert.ok(observations.some(({ fact }) => fact.domain === "turn" && fact.providerTurnId === empty.turnId && fact.turnOutcome === "failed"));
  assert.equal(observations.some(({ fact }) => fact.domain === "runtime" && fact.state === "exited"), false);
  assert.equal(harness.launches.length, 1);
});

test("Open Model session errors do not invent an exact typed or legacy terminal", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const observations: NativeExecutionObservation[] = [];
  const stream: ProviderStreamEvent[] = [];
  adapter.onExecution(handle, (event) => observations.push(event));
  adapter.onStream(handle, (event) => stream.push(event));
  harness.setTranscriptFactories([() => []]);
  harness.setStreamEvents([{ type: "session.error", properties: { sessionID: handle.providerContinuationId } }]);

  const result = await adapter.runRoomTurn(handle,
    { inboxItemId: "session-error", sourceMessage: {}, activation: {}, actionId: "session-error" });
  assert.equal(result.outcome, "unreadable");
  assert.equal(observations.some(({ fact }) => fact.domain === "turn" && fact.state === "terminal"), false);
});

test("an idle session error cannot publish an earlier tool step before its failure is persisted", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const observations: NativeExecutionObservation[] = [];
  adapter.onExecution(handle, (event) => observations.push(event));
  harness.holdTurnOpenWithTranscript();
  harness.setTranscriptFactories([(turnId) => {
    const earlier = assistantWithTool(turnId, "earlier", 10, { status: "completed", input: {}, output: "done" });
    earlier.parts.push({ id: "progress", type: "text", text: "Checking the files." });
    return [earlier, { info: { id: "failed-not-yet-persisted", role: "assistant", parentID: turnId, time: { created: 20 } }, parts: [] }];
  }]);
  const initial = harness.nextMessageRead();
  const turn = adapter.runRoomTurn(handle, { inboxItemId: "error-race", sourceMessage: {}, activation: {}, actionId: "error-race" });
  await initial;
  await new Promise<void>((resolve) => setImmediate(resolve));
  // Native error delivery can make status idle before the failed assistant is saved.
  harness.becomeIdleWithoutEvent();
  harness.sendEvent({ type: "session.error", properties: { sessionID: handle.providerContinuationId,
    error: { name: "APIError", data: { statusCode: 403, message: "Forbidden" } } } });
  const result = await turn;
  assert.equal(result.outcome, "unreadable");
  assert.equal(result.text, null);
  assert.equal(observations.some(({ fact }) => fact.domain === "turn" && fact.state === "terminal"), false);
});

test("an Open Model turn whose last step ended on tool calls is recorded as ended once its session reports idle", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const observations: NativeExecutionObservation[] = [];
  adapter.onExecution(handle, (event) => observations.push(event));
  const turnFacts = (turnId: string) => observations.flatMap(({ fact }) => fact.domain === "turn" && fact.providerTurnId === turnId
    ? [[fact.state, "turnOutcome" in fact ? fact.turnOutcome : undefined]] : []);

  // The model answers and calls a tool in its last step; the session then goes idle.
  harness.holdTurnOpenWithTranscript();
  harness.setTranscriptFactories([(turnId) => [assistantMessage(turnId, "assistant-final", 10, "Answered, and posted it with a tool.", "tool-calls")]]);
  harness.setStreamEvents([{ type: "session.idle", properties: { sessionID: handle.providerContinuationId } }]);
  const first = await adapter.runRoomTurn(handle, { inboxItemId: "tool-ending", sourceMessage: {}, activation: {}, actionId: "tool-ending" });
  assert.equal(first.outcome, "reply", "the turn settles with its answer, as before");
  assert.deepEqual(turnFacts(first.turnId).at(-1), ["terminal", "completed"],
    "and its ending is recorded: left open, it would refuse the agent's next turn in the record");

  // The same last step with nothing readable: the turn is over all the same.
  harness.setTranscriptFactories([(turnId) => [assistantMessage(turnId, "assistant-tool-only", 20, null, "tool-calls")]]);
  harness.setStreamEvents([{ type: "session.idle", properties: { sessionID: handle.providerContinuationId } }]);
  const second = await adapter.runRoomTurn(handle, { inboxItemId: "tool-only-ending", sourceMessage: {}, activation: {}, actionId: "tool-only-ending" });
  assert.equal(second.outcome, "unreadable");
  assert.deepEqual(turnFacts(second.turnId).at(-1), ["terminal", "unreadable"]);

  // A last step whose tool call never returned: what the model said before the call is not its answer.
  harness.setTranscriptFactories([(turnId) => [toolStep(turnId, "assistant-tool-running", 30, "I will inspect the files.", "running")]]);
  harness.setStreamEvents([{ type: "session.idle", properties: { sessionID: handle.providerContinuationId } }]);
  const third = await adapter.runRoomTurn(handle, { inboxItemId: "tool-running", sourceMessage: {}, activation: {}, actionId: "tool-running" });
  assert.equal(third.outcome, "interrupted", "the turn has no answer");
  assert.equal(third.text, null, "and the text before the call is not published as one");
  assert.deepEqual(turnFacts(third.turnId).at(-1), ["terminal", "interrupted"], "its ending says it was cut off, not completed");
  assert.equal(observations.filter(({ fact }) => fact.domain === "turn" && fact.state === "terminal").length, 3, "one ending per turn");
});

test("a re-read Open Model turn the record still holds open is recorded as ended when its last step ended on tool calls", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const observations: NativeExecutionObservation[] = [];
  adapter.onExecution(handle, (event) => observations.push(event));
  const endings = () => observations.flatMap(({ fact }) => fact.domain === "turn" && fact.state === "terminal"
    ? [[fact.providerTurnId, "turnOutcome" in fact ? fact.turnOutcome : undefined]] : []);

  // The owner's shape: the turn's only step called a tool and nothing followed; the session is not busy.
  harness.setTranscriptFactories([(turnId) => [assistantMessage(turnId, "assistant-tool-only", 10, null, "tool-calls")]]);
  const first = await adapter.runRoomTurn(handle, { inboxItemId: "left-open", sourceMessage: {}, activation: {}, actionId: "left-open" });
  assert.equal(first.outcome, "unreadable");
  assert.deepEqual(endings(), [], "a missing status entry alone still invents no ending");

  const plain = await adapter.recoverRoomTurn(handle, { inboxItemId: "left-open", providerTurnId: first.turnId });
  assert.equal(plain.outcome, "unreadable");
  assert.deepEqual(endings(), [], "and neither does a re-read the daemon did not ask to close");

  const closing = await adapter.recoverRoomTurn(handle, { inboxItemId: "left-open", providerTurnId: first.turnId, recordEnding: true });
  assert.equal(closing.outcome, "unreadable", "the answer read back is the same");
  assert.deepEqual(endings(), [[first.turnId, "unreadable"]], "but the record's open turn is closed, so the next turn is accepted");

  await adapter.recoverRoomTurn(handle, { inboxItemId: "left-open", providerTurnId: first.turnId, recordEnding: true });
  assert.equal(endings().length, 1, "once");
});

for (const ending of ["idle", "reread", "open"] as const) {
  const title = ending === "idle" ? "is closed in the record when OpenCode reports the session idle, and the next turn is recorded"
    : ending === "reread" ? "is closed in the record when the daemon re-reads it as a turn its record holds open, and the next turn is recorded"
      : "stays open in the record on a re-read the daemon did not ask to close, and refuses the next turn";
  test(`an Open Model turn whose last step ended on tool calls ${title}`, async () => {
    // The real adapter over the fake OpenCode server, feeding the real execution capture and shadow store.
    const { DatabaseSync } = await import("node:sqlite");
    const { DaemonStateSchema } = await import(new URL("../../daemon/daemon-state-database.ts", import.meta.url).href);
    const { ExecutionCaptureCoordinator } = await import(new URL("../../daemon/execution-capture-coordinator.ts", import.meta.url).href);
    const { ExecutionShadowStore, executionRuntimeStorageIdentity } = await import(new URL("../../daemon/execution-shadow-store.ts", import.meta.url).href);
    const { adapter, handle, harness } = await spawnAdapter({ lifecycleAuthorityMode: "typed" });
    const at = "2026-08-31T00:00:00.000Z";
    const attempt = handle.workAttemptId;
    const generation = "generation-open-model-1";
    const connection = handle.providerConnection!;
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys=ON");
    new DaemonStateSchema().createSchema(db);
    db.exec(`INSERT INTO agents(agent_id,sort_order,version,created_by,created_at,display_name,room_id,provider,charter,config_revision,runtime_configuration_revision,desired_state,observed_state,condition)
        VALUES('agent',0,1,'owner','${at}','Agent','room','open-model','charter',1,1,'running','idle','none');
      INSERT INTO work_attempts(work_attempt_id,task_id,lease_id,current_lease_epoch,workspace_path,workspace_repo,workspace_remote_url,workspace_resolved_revision,workspace_bare_path,state,created_at)
        VALUES('${attempt}','task','lease',1,'/private/workspace','repo','remote','revision','/private/bare','active','${at}');
      INSERT INTO work_attempt_executions VALUES('${generation}','${attempt}','${at}','test',1,NULL);`);
    db.prepare(`UPDATE agents SET observed_state='idle',work_attempt_id=?,
      provider_work_attempt_id=?,provider_continuation_id=?,provider_execution_generation_id=?,
      provider_connection_json=? WHERE agent_id='agent'`)
      .run(attempt, attempt, handle.providerContinuationId, generation, JSON.stringify(connection));
    new ExecutionShadowStore(db).registerRuntime({ agentId: "agent", executionGenerationId: generation,
      runtimeGenerationId: executionRuntimeStorageIdentity("agent", generation, "opencode_server", connection.pid!, connection.processIdentity!),
      provider: "open-model", authorityMode: "typed", configRevision: 1, createdAtMs: Date.parse(at) });
    const current = { workAttemptId: attempt, pid: handle.pid, providerContinuationId: handle.providerContinuationId,
      providerConnection: connection, observedState: "idle" as const, appliedConfigurationRevision: 1 };
    const diagnostics: string[] = [];
    const capture = new ExecutionCaptureCoordinator(db, {
      provider: { onExecution: (_handle: object, listener: (event: NativeExecutionObservation) => void) => adapter.onExecution(handle, listener) },
      currentHandle: () => current, daemonGeneration: () => 1, diagnostic: (_id: string, code: string) => diagnostics.push(code),
    });
    capture.install(Object.freeze({ nonce: Symbol("installation"), listenerLeaseNonce: Symbol("lease"), entryId: "agent", handle: current,
      executionGenerationId: generation, workAttemptId: attempt, providerContinuationId: handle.providerContinuationId!,
      providerConnection: { ...connection }, configurationRevision: 1, authorityMode: "typed" }));
    /** The daemon saves which message a native turn belongs to when the adapter reports the turn started. */
    const bindTurn = async (turnId: string) => {
      const order = Number(db.prepare("SELECT COUNT(*) n FROM inbox_items").get()!.n) + 1;
      db.prepare(`INSERT INTO inbox_items(inbox_item_id,agent_id,room_id,source_message_id,source_message_json,activation_json,fifo_sequence,state,attempt_count,action_id,reply_client_message_id,provider_turn_id,created_at,updated_at)
        VALUES(?,'agent','room',?,'{}','{}',?,'awaiting_result',1,?,?,?,?,?)`).run(turnId, `message-${order}`, order, `action-${order}`, `reply-${order}`, turnId, at, at);
      db.prepare("INSERT INTO supervised_agent_provider_turn_bindings VALUES(?,'agent','room',?,?,?,?)").run(turnId, attempt, generation, handle.providerContinuationId, turnId);
      capture.refresh("agent");
    };
    const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve)); };
    const turns = () => db.prepare("SELECT provider_turn_id,state FROM runs ORDER BY rowid").all().map((turn) => ({ ...turn }));
    const run = (inboxItemId: string) => adapter.runRoomTurn(handle, { inboxItemId, sourceMessage: {}, activation: {}, actionId: inboxItemId },
      { beforeNativeDispatch: async () => {}, checkpointTurnStarted: bindTurn });
    try {
      // The owner's shape: the turn's only step called a tool, and nothing followed it.
      harness.setTranscriptFactories([(turnId) => [assistantMessage(turnId, "assistant-tool-only", 10, null, "tool-calls")]]);
      if (ending === "idle") {
        harness.holdTurnOpenWithTranscript();
        harness.setStreamEvents([{ type: "session.idle", properties: { sessionID: handle.providerContinuationId } }]);
      }
      const one = await run("inbox-1");
      assert.equal(one.outcome, "unreadable");
      await settle();
      assert.deepEqual(turns(), [{ provider_turn_id: one.turnId, state: ending === "idle" ? "terminal" : "active" }]);
      if (ending !== "idle") {
        // The daemon re-reads an unreadable turn once before it blocks the message.
        const reread = await adapter.recoverRoomTurn(handle, { inboxItemId: "inbox-1", providerTurnId: one.turnId,
          ...(ending === "reread" ? { recordEnding: true } : {}) });
        assert.equal(reread.outcome, "unreadable");
        await settle();
      }
      db.prepare("UPDATE inbox_items SET state='blocked' WHERE inbox_item_id=?").run(one.turnId);
      const closed = ending !== "open";
      assert.deepEqual(turns(), [{ provider_turn_id: one.turnId, state: closed ? "terminal" : "active" }]);

      // The next turn.
      harness.setTranscriptFactories([(turnId) => [assistantMessage(turnId, "assistant-next", 20, "Answered.")]]);
      harness.setStreamEvents([{ type: "session.idle", properties: { sessionID: handle.providerContinuationId } }]);
      const two = await run("inbox-2");
      assert.equal(two.outcome, "reply");
      await settle();
      const position = { ...db.prepare("SELECT last_source_sequence AS last, max_observed_sequence AS max FROM execution_observers").get()! };
      const stops = diagnostics.filter((code) => ["source_gap", "invalid_observation", "retention_limit"].includes(code));
      if (closed) {
        assert.deepEqual(turns(), [{ provider_turn_id: one.turnId, state: "terminal" }, { provider_turn_id: two.turnId, state: "terminal" }],
          "the next turn is recorded");
        assert.equal(position.max, position.last, "with no gap");
        assert.deepEqual(stops, [], "and the record never stops");
      } else {
        assert.deepEqual(turns(), [{ provider_turn_id: one.turnId, state: "active" }], "the open turn refuses the next one");
        assert.ok(Number(position.max) > Number(position.last), "and the record has a gap from here on");
        assert.ok(stops.includes("invalid_observation"));
      }
    } finally {
      capture.close();
    }
  });
}

test("Open Model does not invent a typed terminal from the legacy tool-child session fallback", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const observations: NativeExecutionObservation[] = [];
  adapter.onExecution(handle, (event) => observations.push(event));
  harness.setTranscriptFactories([(turnId) => [assistantMessage(turnId, "assistant_tool_only", 10, null, "tool-calls")]]);
  const result = await adapter.runRoomTurn(handle, { inboxItemId: "tool-only", sourceMessage: {}, activation: {}, actionId: "tool-only" });
  assert.equal(result.outcome, "unreadable", "legacy delivery behavior is unchanged");
  assert.equal(observations.some(({ fact }) => fact.domain === "turn" && fact.state === "terminal"), false);
});

test("Open Model control probes distinguish degraded transport from exact native process replacement", async () => {
  const harness = createHarness();
  let identity: string | null | undefined = "opencode-birth-6101";
  let refused = false;
  let replaceWhileResponding = false;
  const adapter = new OpenModelProviderAdapter({ runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-control-probe-")), dependencies: {
    ...harness.dependencies,
    getProcessIdentity: () => identity,
    fetch: async (input, init) => {
      if (new URL(input).pathname === "/global/health" && refused) throw Object.assign(new Error("private network detail"), { code: "ECONNREFUSED" });
      if (replaceWhileResponding) identity = "different-birth";
      return harness.dependencies.fetch(input, init);
    },
  } });
  const handle = await adapter.spawn(spawnRequest());
  assert.deepEqual(await adapter.probeControl(handle), { state: "responsive" });
  refused = true;
  assert.deepEqual(await adapter.probeControl(handle), { state: "degraded" });
  identity = undefined;
  assert.deepEqual(await adapter.probeControl(handle), { state: "degraded" });
  identity = "opencode-birth-6101";
  refused = false;
  replaceWhileResponding = true;
  assert.deepEqual(await adapter.probeControl(handle), { state: "lost", controlEvidence: "process_birth_changed" });
  assert.deepEqual(harness.signals, []);
  assert.deepEqual(harness.aborts, []);
  assert.equal(harness.launches.length, 1);
});

test("Open Model completed shell tools use native metadata exit codes and never infer a missing command outcome", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const observations: NativeExecutionObservation[] = [];
  adapter.onExecution(handle, (event) => observations.push(event));
  harness.setTranscriptFactories([(turnId) => [
    assistantWithTool(turnId, "assistant_1", 10, { status: "completed", metadata: { exit: 1 } }, "call_failed"),
    assistantWithTool(turnId, "assistant_2", 20, { status: "completed", metadata: { exit: 0 } }, "call_success"),
    assistantWithTool(turnId, "assistant_3", 30, { status: "completed", metadata: { exit: null } }, "call_interrupted"),
    assistantWithTool(turnId, "assistant_4", 40, { status: "completed", metadata: {} }, "call_unknown"),
    assistantWithTool(turnId, "assistant_5", 50, { status: "completed", metadata: { exit: "1" } }, "call_malformed"),
    assistantMessage(turnId, "assistant_final", 60, "Done."),
  ]]);
  await adapter.runRoomTurn(handle, { inboxItemId: "exits", sourceMessage: {}, activation: {}, actionId: "exits" });
  assert.deepEqual(observations.flatMap(({ fact }) => fact.domain === "execution" && fact.kind === "completed"
    ? [{ id: fact.executionId, outcome: fact.outcome, exitCode: fact.exitCode }] : []), [
    { id: "call_failed", outcome: "failed", exitCode: 1 },
    { id: "call_success", outcome: "succeeded", exitCode: 0 },
    { id: "call_interrupted", outcome: "interrupted_after_start", exitCode: undefined },
  ]);
  assert.equal(observations.some(({ fact }) => fact.domain === "runtime" && fact.state === "exited"), false);
});

test("Open Model generic process errors are degraded; actual exit or independently proven disappearance is hard evidence", async () => {
  for (const kind of ["error", "error_with_death", "exit", "unkillable"] as const) {
    const harness = createHarness();
    let settleExit!: (exit: ProviderProcessExit) => void;
    const exited = new Promise<ProviderProcessExit>((resolve) => { settleExit = resolve; });
    let gone = false;
    const adapter = new OpenModelProviderAdapter({ runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-exit-evidence-")), dependencies: {
      ...harness.dependencies,
      launch: (input) => ({ ...harness.dependencies.launch(input), exited }),
      getProcessIdentity: () => gone ? null : "opencode-birth-6101",
    } });
    const handle = await adapter.spawn(spawnRequest());
    const observations: NativeExecutionObservation[] = [];
    adapter.onExecution(handle, (event) => observations.push(event));
    if (kind === "error_with_death" || kind === "unkillable") gone = true;
    settleExit(kind === "exit" ? { type: "exit", code: 1, signal: null }
      : { type: "error", error: new Error("private transport failure"), ...(kind === "unkillable" ? { treeMayRun: true } : {}) });
    await new Promise((resolve) => setImmediate(resolve));
    const proven = kind === "error_with_death" || kind === "exit";
    assert.equal(observations.some(({ fact }) => fact.domain === "runtime" && fact.state === "exited"), proven);
    assert.equal(observations.some(({ fact }) => fact.domain === "control" && fact.state === "lost"), proven);
    assert.equal(observations.some(({ fact }) => fact.domain === "control" && fact.state === "degraded"), !proven);
    assert.doesNotMatch(JSON.stringify(observations), /private transport failure/);
    if (kind === "unkillable") await assert.rejects(adapter.spawn(spawnRequest()), /did not end, so LetAgents will not start another/);
  }
});

test("Open Model typed facts reject contradictory session evidence even when a legacy transcript row shares the turn ID", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const observations: NativeExecutionObservation[] = [];
  adapter.onExecution(handle, (event) => observations.push(event));
  harness.setTranscriptFactories([(turnId) => {
    const tool = assistantWithTool(turnId, "foreign_tool", 10, { status: "completed", metadata: { exit: 0 } });
    const final = assistantMessage(turnId, "foreign_final", 20, "Foreign reply.");
    tool.info.sessionID = "other_session";
    final.info.sessionID = "other_session";
    return [tool, final];
  }]);
  await adapter.runRoomTurn(handle, { inboxItemId: "foreign-rows", sourceMessage: {}, activation: {}, actionId: "foreign-rows" });
  assert.equal(observations.some(({ fact }) => fact.domain === "execution" || (fact.domain === "turn" && fact.state === "terminal")), false);
});

/**
 * A real daemon supervising one Open Model agent: the real adapter, action
 * router, delivery, execution capture and stores, over a fake OpenCode. Only
 * the room, the server and the OpenCode processes are doubles. Every fake
 * process serves the sessions the agent's runtime directory keeps, as a real
 * one does, and starts a session of its own.
 */
async function openModelDaemonFixture(options: { permissionProfileId?: string } = {}) {
  const { SupervisorDaemon } = await import(new URL("../../daemon/main.ts", import.meta.url).href);
  const { WorkDurabilityStore } = await import(new URL("../../daemon/durability-store.ts", import.meta.url).href);
  const { DAEMON_PROTOCOL_VERSION } = await import(new URL("../../daemon/types.ts", import.meta.url).href);
  const { ProviderActionPortRouter } = await import(new URL("../../daemon/provider-action-port-router.ts", import.meta.url).href);
  // The daemon's own endpoint: a socket file on POSIX, a named pipe with its proof on Windows.
  const { connectDaemon, daemonEndpoint } = await import(new URL("../../../../shared/daemon-endpoint.mjs", import.meta.url).href);
  const { DatabaseSync } = await import("node:sqlite");
  const root = await mkdtemp(join(tmpdir(), "open-model-daemon-"));
  const id = "open_model_agent";
  const paths = {
    lockPath: join(root, "daemon.lock"), socketPath: daemonEndpoint(root).listenPath, peerProofPath: daemonEndpoint(root).proofPath,
    manifestPath: join(root, "daemon-state.sqlite"), auditPath: join(root, "audit.jsonl"),
    attemptsPath: join(root, "attempts.json"), attemptsRoot: join(root, "attempt-data"), workspaceRoot: root,
  };
  const { daemonSocketRequest } = await import("./daemon-socket-request.js");
  const request = (method: string, params?: unknown) => daemonSocketRequest(paths.socketPath, method, params);
  const eventually = async (check: () => Promise<boolean> | boolean, label: string, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!await check()) {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const workAttemptId = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const workspace = join(root, "worktrees", "repo", workAttemptId);
  await mkdir(join(root, "repos", "repo.git"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, ".letagents-work-attempt.json"), JSON.stringify({ version: 1, repo: "repo",
    work_attempt_id: workAttemptId, task_id: id, remote_url: "https://example.invalid/repo", resolved_revision: "a".repeat(40),
    bare_path: join(root, "repos", "repo.git") }));
  const durability = new WorkDurabilityStore(paths.attemptsPath, paths.attemptsRoot, undefined, join(root, "worktrees"));
  const attempt = await durability.createAttempt({ taskId: id, leaseId: id, leaseEpoch: 0, workspacePath: workspace, workAttemptId });
  await durability.close();

  type FakeProcess = { pid: number; port: number; alive: boolean; exited: Promise<ProviderProcessExit>; end(exit: ProviderProcessExit): void };
  /** One turn of a session: the prompt's own message id, what the session keeps of the answer, and the process that is running it. */
  type FakeTurn = { id: string; sessionId: string; assistants: TranscriptMessage[]; runningOn: number | null };
  const processes: FakeProcess[] = [];
  /** How each process was launched, in the order they were: the access level it runs with is in its config. */
  const launches: LaunchRecord[] = [];
  /** Kept in the agent's runtime directory: every process reads all of them. */
  const sessions = new Map<string, FakeTurn[]>();
  const turns: FakeTurn[] = [];
  const streams = new Set<{ port: number; send(event: Record<string, unknown>): void; close(): void }>();
  /** Permission requests a process is waiting on, and the answers it was given. */
  const pendingPermissions: Array<{ port: number; request: OpenCodePermissionRequest }> = [];
  const permissionReplies: Array<{ id: string; reply: string }> = [];
  let nextPort = 43_821;
  const refused = () => Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  const dependencies: OpenModelProviderAdapterDependencies = {
    resolveMcpRuntime: testMcpRuntime,
    launch(input) {
      launches.push(input);
      let resolveExit!: (exit: ProviderProcessExit) => void;
      const process: FakeProcess = { pid: 6_101 + processes.length, port: nextPort - 1, alive: true,
        exited: new Promise((resolve) => { resolveExit = resolve; }),
        end: (exit) => {
          if (!process.alive) return;
          process.alive = false;
          for (const stream of [...streams]) if (stream.port === process.port) stream.close();
          resolveExit(exit);
        } };
      processes.push(process);
      const child = new EventEmitter() as ReturnType<OpenModelProviderAdapterDependencies["launch"]>["child"];
      Object.assign(child, { pid: process.pid, unref() {} });
      return { child, exited: process.exited };
    },
    getProcessIdentity: (pid) => processes.find((process) => process.pid === pid)?.alive ? `opencode-birth-${pid}` : null,
    observeProcessExit: (pid) => processes.find((process) => process.pid === pid)?.exited ?? Promise.resolve({ type: "exit", code: 1, signal: null }),
    signalProcess: (pid, signal) => processes.find((process) => process.pid === pid)?.end({ type: "exit", code: null, signal }),
    allocatePort: async () => nextPort++,
    discoverRuntimeConnection: async () => null,
    async fetch(input, init) {
      const url = new URL(input);
      if (url.pathname.endsWith("/models")) return json({ data: [{ id: "qwen/qwen3-coder", context_length: 262144 }] });
      const process = processes.find((candidate) => candidate.port === Number(url.port));
      if (!process?.alive) throw refused();
      if (url.pathname === "/global/health") return json({ healthy: true, version: "1.18.20" });
      if (url.pathname === "/permission") return json(pendingPermissions.filter((pending) => pending.port === process.port).map((pending) => pending.request));
      const [, permissionId] = url.pathname.match(/^\/permission\/([^/]+)\/reply$/) ?? [];
      if (permissionId && init?.method === "POST") {
        const index = pendingPermissions.findIndex((pending) => pending.port === process.port && pending.request.id === decodeURIComponent(permissionId));
        if (index < 0) return json({ error: "not pending" }, 404);
        const [answered] = pendingPermissions.splice(index, 1);
        permissionReplies.push({ id: answered!.request.id, reply: String((JSON.parse(String(init.body)) as { reply: string }).reply) });
        return json(true);
      }
      if (url.pathname === "/config") return json({ model: "letagents-open-model/qwen/qwen3-coder" });
      if (url.pathname === "/event") {
        const encoder = new TextEncoder();
        let connection: { port: number; send(event: Record<string, unknown>): void; close(): void };
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            connection = { port: process.port,
              send(event) { controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)); },
              close() { if (streams.delete(connection)) controller.close(); } };
            streams.add(connection);
            connection.send({ type: "server.connected", properties: {} });
            init?.signal?.addEventListener("abort", () => connection.close(), { once: true });
          },
          cancel() { streams.delete(connection); },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname === "/session" && init?.method === "POST") {
        const sessionId = `session-open-model-${sessions.size + 1}`;
        sessions.set(sessionId, []);
        return json({ id: sessionId });
      }
      if (url.pathname === "/session") return json([...sessions.keys()].map((sessionId) => ({ id: sessionId })));
      if (url.pathname === "/session/status") {
        // A process knows only the turns it runs itself.
        return json(Object.fromEntries(turns.filter((turn) => turn.runningOn === process.port).map((turn) => [turn.sessionId, { type: "busy" }])));
      }
      const [, messageSessionId, messageId] = url.pathname.match(/^\/session\/([^/]+)\/message\/([^/]+)$/) ?? [];
      if (messageSessionId) {
        // One message by its id, as the permission lookup reads it.
        const sessionId = decodeURIComponent(messageSessionId);
        const wanted = decodeURIComponent(messageId!);
        const found = (sessions.get(sessionId) ?? []).flatMap((turn) => [userMessage(turn.id), ...turn.assistants])
          .find((message) => message.info.id === wanted);
        return found
          ? json({ info: { ...found.info, sessionID: sessionId }, parts: found.parts.map((part) => ({ ...part, sessionID: sessionId, messageID: wanted })) })
          : json({ error: "no such message" }, 404);
      }
      const [, sessionId, action] = url.pathname.match(/^\/session\/([^/]+)\/([^/]+)$/) ?? [];
      const session = sessionId ? sessions.get(decodeURIComponent(sessionId)) : undefined;
      if (session && action === "prompt_async" && init?.method === "POST") {
        const turn: FakeTurn = { id: String((JSON.parse(String(init.body)) as { messageID: string }).messageID),
          sessionId: decodeURIComponent(sessionId!), assistants: [], runningOn: process.port };
        session.push(turn);
        turns.push(turn);
        return new Response(null, { status: 204 });
      }
      if (session && action === "message") return json(session.flatMap((turn) => [userMessage(turn.id), ...turn.assistants]));
      if (session && action === "abort" && init?.method === "POST") {
        for (const turn of session) turn.runningOn = null;
        return json(true);
      }
      assert.fail(`Unexpected OpenCode request: ${init?.method ?? "GET"} ${url.pathname}`);
    },
    now: () => new Date().toISOString(),
    probeGit: async () => null,
  };
  const makeAdapter = () => new OpenModelProviderAdapter({ binary: "/opt/letagents/opencode", runtimeRoot: join(root, "runtime"),
    dependencies, startTimeoutMs: LAUNCH_BUDGET_MS, turnTimeoutMs: 30_000 });
  const roomMessages: Array<Record<string, unknown>> = [];
  const published: string[] = [];
  let mints = 0;
  // A daemon that starts again on the same files gets a new adapter: only the fake processes outlive it.
  const makeDaemon = () => new SupervisorDaemon(paths, "darwin", new ProviderActionPortRouter({ "open-model": async () => makeAdapter() }), true,
    50, undefined, {}, {
      poll: async ({ afterMessageId, signal }: { afterMessageId: string | null; signal: AbortSignal }) => {
        const from = afterMessageId ? roomMessages.findIndex((message) => message.id === afterMessageId) + 1 : 0;
        if (roomMessages.length > from) return { messages: roomMessages.slice(from) };
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 20);
          signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
        });
        return { messages: [] };
      },
      publish: async (input: { text: string; roomId: string }) => {
        published.push(input.text);
        return { messageId: `msg_${900 + published.length}`, roomId: input.roomId };
      },
    }, {
      listWorkLeases: async () => [], readWorkLease: async () => null,
      attestWorkLease: async () => { throw new Error("unused"); },
      rebindWorkLease: async () => { throw new Error("unused"); },
      createWorkerSession: async () => {
        mints += 1;
        return { sessionId: `${id}-session`, bearer: `${id}-bearer-${mints}`, bearerId: `${id}-bearer-id-${mints}`,
          expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString() };
      },
    });
  let daemon = makeDaemon();
  const read = <T>(sql: string): T[] => {
    const database = new DatabaseSync(paths.manifestPath, { readOnly: true });
    try { return database.prepare(sql).all(id).map((row) => ({ ...row })) as T[]; } finally { database.close(); }
  };
  const cleanup = async () => {
    for (const process of processes) process.end({ type: "exit", code: null, signal: "SIGTERM" });
    await daemon.stop();
    await rm(root, { recursive: true, force: true });
  };
  try {
    await daemon.start();
    (daemon as unknown as { publishNativeActivity: () => Promise<boolean> }).publishNativeActivity = async () => true;
    type Receipt = { source_message_id: string; state: string; last_error: string | null; provider_turn_id: string | null };
    const inboxOf = () => (daemon as unknown as { supervisedInbox: {
      bootstrapCursor(input: { agent_id: string; room_id: string; last_observed_message_id: string | null }): Promise<unknown>;
      receipts(agentId: string): Promise<Receipt[]>;
    } }).supervisedInbox;
    const inbox = { bootstrapCursor: (input: Parameters<ReturnType<typeof inboxOf>["bootstrapCursor"]>[0]) => inboxOf().bootstrapCursor(input),
      receipts: (agentId: string) => inboxOf().receipts(agentId) };
    assert.equal((await request("manifest.put", { entry: {
      id, room_id: "room_1", display_name: "Agent", provider: "open-model", model: "qwen/qwen3-coder", charter: "test",
      desired_state: "running", observed_state: "absent", condition: "none", permission_profile_id: options.permissionProfileId ?? "full_access",
      created_by: "test", created_at: "2026-01-01T00:00:00.000Z", delivery_mode: "daemon_inbox",
      workspace_path: attempt.workspace_path, work_attempt_id: attempt.work_attempt_id,
    } })).ok, true);
    await inbox.bootstrapCursor({ agent_id: id, room_id: "room_1", last_observed_message_id: null });
    /** What the desktop app hands every daemon it starts: the agent's credential and the grant it works under. */
    const handOverSecrets = async () => {
      const daemonGeneration = (await request("daemon.status")).result.generation;
      // A key of the test's own making, for a provider that is never called.
      assert.equal((await request("supervisor.install_open_model_credential", { entry_id: id, api_key: "test-key-for-the-fake-provider",
        base_url: "https://openrouter.ai/api/v1", model: "qwen/qwen3-coder", daemon_generation: daemonGeneration })).ok, true);
      assert.equal((await request("supervisor.install_host_grant", {
        entry_id: id, room_id: "room_1", agent_key: "owner/agent", grant_id: `grant-${id}`,
        supervisor_grant: `${id}-parent`, grant_generation: 1, api_url: "https://letagents.example", daemon_generation: daemonGeneration,
        host_id: "host-1", installation_id: "installation-1", grant_expires_at: new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
      })).ok, true);
    };
    await handOverSecrets();
    const view = async () => (await request("manifest.list")).result[0] as {
      observed_state: string; condition: string; last_error: string | null; activity?: Array<{ summary: string }>; permission_pending?: true;
      room_agent_state: { ingress: { state: string }; inbox: { state: string; detail: string | null } };
    };
    await eventually(() => processes.length === 1, "OpenCode is launched");
    await eventually(async () => (await view())?.room_agent_state?.ingress.state === "observing", "the agent listens to its room");
    const receipt = async (messageId: string) => (await inbox.receipts(id)).find((item) => item.source_message_id === messageId);
    type HostApprovals = {
      list(roomId: string): Promise<Array<{ status: string; detail: string | null; reference: Record<string, unknown> | null; presentation: unknown }>>;
      decide(input: unknown): Promise<string>;
    };
    let asks = 0;
    return { id, request, eventually, view, read, published, roomMessages, turns, sessions, processes, receipt, cleanup,
      daemon: () => daemon,
      get hostApprovals() { return (daemon as unknown as { hostApprovals: HostApprovals }).hostApprovals; },
      permissionReplies,
      /** The background service stops and starts again on the same files. Agent processes keep running, as they do when it is updated. */
      restartDaemon: async () => {
        await daemon.stop();
        daemon = makeDaemon();
        await daemon.start();
        (daemon as unknown as { publishNativeActivity: () => Promise<boolean> }).publishNativeActivity = async () => true;
        await handOverSecrets();
      },
      /** The access level the nth process was launched with, as OpenCode reads it. */
      launchedPermission: (index: number) => (JSON.parse(launches[index]?.env.OPENCODE_CONFIG_CONTENT ?? "{}") as { permission?: unknown }).permission,
      /** The newest process asks its owner to allow a shell command the turn's model wants to run. */
      ask: (turn: FakeTurn, command = "git status") => {
        asks += 1;
        const assistant = assistantWithTool(turn.id, `assistant-ask-${asks}`, 10 + asks, { status: "running", input: { command } }, `call-ask-${asks}`);
        turn.assistants.push(assistant);
        const port = turn.runningOn!;
        const native: OpenCodePermissionRequest = { id: `per_ask_${asks}`, sessionID: turn.sessionId, permission: "bash", patterns: [command],
          metadata: { command }, always: [], tool: { messageID: `assistant-ask-${asks}`, callID: `call-ask-${asks}` } };
        pendingPermissions.push({ port, request: native });
        for (const stream of streams) if (stream.port === port) stream.send({ type: "permission.asked", properties: native });
        return native;
      },
      receipts: () => inbox.receipts(id),
      /** Send the agent its nth room message and wait until its process has been given the prompt. */
      begin: async (ordinal: number) => {
        // Unless it was sent earlier and has been waiting behind the message before it.
        if (!roomMessages.some((message) => message.id === `msg_${ordinal}`)) {
          roomMessages.push({ id: `msg_${ordinal}`, sender: "someone", text: `request ${ordinal}`, activation: { for_current_agent: { decision: "activate" } } });
        }
        await eventually(async () => turns.length === ordinal && Boolean((await receipt(`msg_${ordinal}`))?.provider_turn_id), `msg_${ordinal} starts its turn`).catch(async (error) => {
          const current = await view();
          const row = await receipt(`msg_${ordinal}`);
          throw new Error(`${(error as Error).message}: row is ${row?.state} (${row?.last_error}); agent is ${current.observed_state}/${current.condition} (${current.last_error}); inbox ${current.room_agent_state.inbox.state} (${current.room_agent_state.inbox.detail})`);
        });
        return turns[ordinal - 1]!;
      },
      /** The turn ends in its session with these assistant messages, and the process that ran it reports the session idle. */
      end: (turn: FakeTurn, assistants: TranscriptMessage[]) => {
        turn.assistants = assistants;
        const port = turn.runningOn;
        turn.runningOn = null;
        for (const stream of streams) if (stream.port === port) stream.send({ type: "session.idle", properties: { sessionID: turn.sessionId } });
      },
      /**
       * From here on a convergence pass that has not begun waits until the
       * returned function lets it go, as passes wait for each other and for
       * the network. What delivery does by itself between two messages is
       * then all that happens between them.
       */
      holdConvergence: () => {
        const execution = (daemon as unknown as { providerExecution: { converge(...args: unknown[]): Promise<void> } }).providerExecution;
        const converge = execution.converge.bind(execution);
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        execution.converge = async (...args: unknown[]) => { await held; return converge(...args); };
        return () => { execution.converge = converge; release(); };
      },
      /** The agent's newest process ends now, as it does when it crashes: what its session holds of a running turn stays as it is. */
      exitProcess: () => {
        const process = processes.at(-1)!;
        for (const turn of turns) if (turn.runningOn === process.port) turn.runningOn = null;
        process.end({ type: "exit", code: 1, signal: null });
      },
      /** The turns in the agent's execution record, its recovery boundaries, and whether the record has a gap. */
      recorded: () => ({
        turns: read<{ provider_turn_id: string; state: string }>("SELECT provider_turn_id,state FROM runs WHERE agent_id=? ORDER BY created_at_ms,rowid"),
        boundaries: read<{ n: number }>("SELECT COUNT(*) AS n FROM agent_runtime_recoveries WHERE agent_id=? AND phase='complete'")[0]!.n,
        gaps: read<{ last: number; max: number }>("SELECT last_source_sequence AS last, max_observed_sequence AS max FROM execution_observers WHERE agent_id=?")
          .filter((observer) => observer.max !== observer.last).length,
      }) };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** What an OpenCode session holds of a turn whose process ended under it, and how the message then settles. */
const OPEN_MODEL_SESSION_AFTER_EXIT = {
  "its answer": { settles: "acknowledged", reason: null,
    assistants: (turnId: string, ordinal: number): TranscriptMessage[] => [assistantMessage(turnId, `assistant-${ordinal}`, 10, `Recovered ${ordinal}.`)] },
  "the provider's error": { settles: "acknowledged_failed", reason: /provider failure/i,
    assistants: (turnId: string, ordinal: number): TranscriptMessage[] => [{ info: { id: `assistant-${ordinal}`, role: "assistant", parentID: turnId,
      time: { created: 10, completed: 11 }, error: { name: "APIError", data: { message: "Exact provider failure." } } }, parts: [] }] },
  "a step that never finished": { settles: "acknowledged_failed", reason: PROCESS_ENDED_DURING_TURN,
    assistants: (turnId: string, ordinal: number): TranscriptMessage[] => [{ info: { id: `assistant-${ordinal}`, role: "assistant", parentID: turnId,
      time: { created: 10 } }, parts: [{ id: `text-${ordinal}`, type: "text", text: "Half of" }] }] },
  "nothing but the prompt": { settles: "acknowledged_failed", reason: PROCESS_ENDED_DURING_TURN, assistants: (): TranscriptMessage[] => [] },
  "a step whose tool call never returned": { settles: "acknowledged_failed", reason: PROCESS_ENDED_DURING_TURN,
    assistants: (turnId: string, ordinal: number): TranscriptMessage[] => [toolStep(turnId, `assistant-${ordinal}`, 10, "I will inspect the files.", "running")] },
  "a tool call that returned, with no step after it": { settles: "acknowledged_failed", reason: PROCESS_ENDED_DURING_TURN,
    assistants: (turnId: string, ordinal: number): TranscriptMessage[] => [toolStep(turnId, `assistant-${ordinal}`, 10, "I will inspect the files.", "completed")] },
  // The last step ended at the output limit before it wrote anything.
  "a last step cut off at the output limit with no text": { settles: "acknowledged_failed", reason: NO_REPLY_FAILURE.outputLimit,
    assistants: (turnId: string, ordinal: number): TranscriptMessage[] => [{ info: { id: `assistant-${ordinal}`, role: "assistant", parentID: turnId,
      time: { created: 10, completed: 11 } }, parts: [{ id: `finish-${ordinal}`, type: "step-finish", reason: "length" }] }] },
  // A tool call the owner's policy refused ends the turn there, whatever the model said before it.
  "a refused tool call after some narration": { settles: "acknowledged_failed", reason: NO_REPLY_FAILURE.deniedTool,
    assistants: (turnId: string, ordinal: number): TranscriptMessage[] => [{ info: { id: `assistant-${ordinal}`, role: "assistant", parentID: turnId,
      time: { created: 10, completed: 11 } }, parts: [{ id: `text-${ordinal}`, type: "text", text: "I will list the files." },
      { id: `tool-${ordinal}`, type: "tool", tool: "bash", callID: `call-${ordinal}`,
        state: { status: "error", input: { command: "ls" }, error: "The user rejected permission to use this specific tool call", time: { start: 10, end: 11 } } },
      { id: `finish-${ordinal}`, type: "step-finish", reason: "tool-calls" }] }] },
  // OpenCode goes on after a step it could not read a finish reason for.
  "a finished step with text, and a later step begun": { settles: "acknowledged_failed", reason: PROCESS_ENDED_DURING_TURN,
    assistants: (turnId: string, ordinal: number): TranscriptMessage[] => [
      { info: { id: `assistant-${ordinal}`, role: "assistant", parentID: turnId, time: { created: 10, completed: 11 } },
        parts: [{ id: `text-${ordinal}`, type: "text", text: "Half an answer." }, { id: `finish-${ordinal}`, type: "step-finish", reason: "unknown" }] },
      { info: { id: `assistant-${ordinal}-next`, role: "assistant", parentID: turnId, time: { created: 12 } }, parts: [] }] },
} as const;

test("an earlier process's session is read to the same answer or reason for every kind of turn it kept", async () => {
  const { adapter, handle, harness, runtimeRoot } = await spawnAdapter();
  try {
    for (const [left, session] of Object.entries(OPEN_MODEL_SESSION_AFTER_EXIT)) {
      harness.setTranscriptFactories([(turnId) => [userMessage(turnId), ...session.assistants(turnId, 1)]]);
      const result = await adapter.recoverRoomTurn(handle, { inboxItemId: `inbox-${left}`, providerTurnId: "turn-recovery",
        originProcessEnded: true, providerContinuationId: "session-open-model-earlier" });
      if (session.settles === "acknowledged") {
        assert.deepEqual([result.outcome, result.text], ["reply", "Recovered 1."], `${left}: the kept answer is the answer`);
        continue;
      }
      assert.equal((result as { providerContinuationId?: string }).providerContinuationId, "session-open-model-earlier", `${left}: the failure names the session that ran the turn`);
      assert.equal(result.text, null, left);
      assert.equal(result.outcome, session.reason === PROCESS_ENDED_DURING_TURN ? "interrupted" : "failed", left);
      if (typeof session.reason === "string") assert.equal(result.error, session.reason, left);
      else assert.match(result.error ?? "", session.reason, left);
    }
    assert.equal(harness.promptBodies.length, 0, "reading an earlier session never prompts the model");
  } finally {
    await rm(runtimeRoot, { recursive: true, force: true });
  }
});

// The full daemon run is slow (about 18 s a case on Windows), so it covers one
// case for each way a message settles: answered, failed with the provider's
// reason, and cut off by the exit. The test above checks every kind of turn.
const OPEN_MODEL_SESSION_AFTER_EXIT_DAEMON_CASES = ["its answer", "the provider's error", "nothing but the prompt"] as const;
for (const left of OPEN_MODEL_SESSION_AFTER_EXIT_DAEMON_CASES) {
  const session = OPEN_MODEL_SESSION_AFTER_EXIT[left];
  test(`an Open Model agent whose process ends during two turns in a row, leaving ${left} in the session, settles both without a person and answers its next message`, async () => {
    const { ACTIVITY_RECORD_CONTINUED_NOTICE } = await import(new URL("../../daemon/runtime-recovery-journal.ts", import.meta.url).href);
    const agent = await openModelDaemonFixture();
    let letConverge = () => {};
    try {
      for (const ordinal of [1, 2]) {
        const turn = await agent.begin(ordinal);
        await agent.eventually(() => agent.recorded().turns.at(-1)?.state === "active" && agent.recorded().turns.length === ordinal,
          `turn ${ordinal} is recorded as started`);
        letConverge();
        turn.assistants = session.assistants(turn.id, ordinal);
        // The next message is already waiting behind this one: it is dispatched the moment this one settles.
        agent.roomMessages.push({ id: `msg_${ordinal + 1}`, sender: "someone", text: `request ${ordinal + 1}`, activation: { for_current_agent: { decision: "activate" } } });
        await agent.eventually(async () => Boolean(await agent.receipt(`msg_${ordinal + 1}`)), `msg_${ordinal + 1} waits in the agent's inbox`);
        agent.exitProcess();
        await agent.eventually(() => agent.processes.length === ordinal + 1, `process ${ordinal + 1} replaces it`);
        // No later pass of the daemon comes between this message settling and the next one starting.
        letConverge = agent.holdConvergence();
        await agent.eventually(async () => (await agent.receipt(`msg_${ordinal}`))?.state === session.settles, `msg_${ordinal} settles ${session.settles}`).catch(async (error) => {
          const row = await agent.receipt(`msg_${ordinal}`);
          const current = await agent.view();
          throw new Error(`${(error as Error).message}: row is ${row?.state} (${row?.last_error}); agent is ${current.observed_state}/${current.condition} (${current.last_error})`);
        });
        const reason = (await agent.receipt(`msg_${ordinal}`))!.last_error;
        if (typeof session.reason === "string") assert.equal(reason, session.reason, "the room and the owner read why the message has no answer");
        else if (session.reason) assert.match(reason ?? "", session.reason, "the provider's own reason stays on the message");
      }
      // The third process takes the next message, in a session of its own.
      const third = await agent.begin(3);
      await agent.eventually(() => agent.recorded().turns.length === 3, "turn 3 is recorded as started");
      letConverge();
      agent.end(third, [assistantMessage(third.id, "assistant-3", 10, "Answer 3.")]);
      await agent.eventually(async () => (await agent.receipt("msg_3"))?.state === "acknowledged", "msg_3 is answered");

      assert.deepEqual(agent.published, left === "its answer" ? ["Recovered 1.", "Recovered 2.", "Answer 3."] : ["Answer 3."],
        "an answer the session kept is delivered; a turn that was cut off is never run again");
      assert.deepEqual(agent.turns.map((turn) => turn.sessionId), ["session-open-model-1", "session-open-model-2", "session-open-model-3"],
        "every process ran its turn in its own session, and each earlier turn was read where it ran");
      assert.equal(agent.turns.length, 3, "no prompt was sent twice");
      await agent.eventually(() => agent.recorded().turns.at(-1)?.state === "terminal", "the third turn is recorded to its end");
      const record = agent.recorded();
      // An ended process's turn cannot be given an ending by a process that
      // did not run it: it stays lost, behind the boundary that lets the
      // record go on, and its message carries what was read.
      assert.deepEqual(record.turns.map((turn) => turn.state), ["lost", "lost", "terminal"]);
      assert.equal(record.boundaries, 2, "one boundary for each ended process");
      assert.equal(record.gaps, 0, "the record has no gap");
      const current = await agent.view();
      assert.equal(current.condition, "none", current.last_error ?? "");
      assert.equal(current.room_agent_state.inbox.state, "empty", "nothing waits behind a message that needs a person");
      assert.ok(current.activity?.some((event) => event.summary === ACTIVITY_RECORD_CONTINUED_NOTICE), "the owner reads that part of the record is missing");
    } finally {
      letConverge();
      await agent.cleanup();
    }
  });
}

type OpenModelDaemonAgent = Awaited<ReturnType<typeof openModelDaemonFixture>>;

/** The owner saves a new permission mode. A running process keeps the one it started with. */
async function ownerSavesPermissionMode(agent: OpenModelDaemonAgent, permissionProfileId: string): Promise<void> {
  const daemonGeneration = (await agent.request("daemon.status")).result.generation;
  const saved = (await agent.request("supervisor.get_agent_configuration", { entry_id: agent.id, daemon_generation: daemonGeneration })).result;
  const updated = await agent.request("supervisor.update_agent_configuration", { entry_id: agent.id, daemon_generation: daemonGeneration,
    expected_revision: saved.config_revision,
    configuration: { model: saved.model, reasoning_effort: saved.reasoning_effort, charter: saved.charter, permission_profile_id: permissionProfileId } });
  assert.equal(updated.result.outcome, "updated", updated.error);
  assert.equal(updated.result.configuration.config_revision, saved.config_revision + 1);
}

/** The model of `turn` asks to run a command. The owner sees one card for it, allows it once, and the process is told so. */
async function ownerAllowsTheCommand(agent: OpenModelDaemonAgent, turn: Awaited<ReturnType<OpenModelDaemonAgent["begin"]>>): Promise<void> {
  const { createHash } = await import("node:crypto");
  const asked = agent.ask(turn, "git status");
  await agent.eventually(async () => (await agent.hostApprovals.list("room_1")).some((card) => card.status === "pending"), "the request is a card the owner can answer")
    .catch(async (error) => {
      const cards = await agent.hostApprovals.list("room_1");
      throw new Error(`${(error as Error).message}: cards are ${JSON.stringify(cards.map((card) => [card.status, card.detail]))}`);
    });
  const cards = (await agent.hostApprovals.list("room_1")).filter((card) => card.status === "pending");
  assert.equal(cards.length, 1);
  const card = cards[0]!;
  assert.ok(card.reference, "the request is journaled, so a decision can name it");
  assert.equal(agent.read<{ state: string }>("SELECT state FROM execution_approval_requests WHERE agent_id=?").at(-1)?.state, "requested");
  assert.equal(await agent.hostApprovals.decide({ expected: card.reference, decisionId: "decision-allow-once", actorId: "host-owner",
    decision: "allow_once", projectionSha256: createHash("sha256").update(JSON.stringify(card.presentation)).digest("hex") }), "resolved");
  assert.deepEqual(agent.permissionReplies, [{ id: asked.id, reply: "once" }], "the process was told to go ahead, once");
  assert.equal(agent.read<{ state: string }>("SELECT state FROM execution_approval_requests WHERE agent_id=?").at(-1)?.state, "resolved");
}

test("an Open Model agent whose process crashed after its owner changed its permission mode still gets answerable approval cards", async () => {
  const agent = await openModelDaemonFixture({ permissionProfileId: "full_access" });
  try {
    // The owner saves the new mode while a turn runs, so the process has not been replaced when it crashes.
    await agent.begin(1);
    await ownerSavesPermissionMode(agent, "ask_before_write");
    // The next message waits behind the one the process is running when it crashes.
    agent.roomMessages.push({ id: "msg_2", sender: "someone", text: "request 2", activation: { for_current_agent: { decision: "activate" } } });
    agent.exitProcess();
    await agent.eventually(() => agent.processes.length === 2, "a replacement process starts");
    await agent.eventually(async () => (await agent.receipt("msg_1"))?.state === "acknowledged_failed", "the cut-off message settles");
    await ownerAllowsTheCommand(agent, await agent.begin(2));
  } finally { await agent.cleanup(); }
});

test("an Open Model agent that was paused and resumed after its owner changed its permission mode still gets answerable approval cards", async () => {
  const agent = await openModelDaemonFixture({ permissionProfileId: "full_access" });
  try {
    const first = await agent.begin(1);
    // The new mode waits for the turn to end; the owner pauses the agent before it does.
    await ownerSavesPermissionMode(agent, "auto_review");
    assert.equal((await agent.request("manifest.set_desired_state", { id: agent.id, desired_state: "paused" })).ok, true);
    await agent.eventually(async () => (await agent.view()).observed_state === "paused", "the agent is paused");
    assert.equal((await agent.request("manifest.set_desired_state", { id: agent.id, desired_state: "running" })).ok, true);
    await agent.eventually(() => agent.processes.length === 2, "a new process starts on resume");
    assert.equal(first.runningOn === agent.processes[1]!.port, false, "the first turn did not move to it");
    await agent.eventually(async () => (await agent.receipt("msg_1"))?.state === "acknowledged_failed", "the turn the pause cut off settles, and is not run again");
    await ownerAllowsTheCommand(agent, await agent.begin(2));
  } finally { await agent.cleanup(); }
});

test("an Open Model agent asks its owner about a command while the mode the owner saved waits for the turn to end, and the owner's answer is accepted", async () => {
  const agent = await openModelDaemonFixture({ permissionProfileId: "full_access" });
  try {
    const first = await agent.begin(1);
    await ownerSavesPermissionMode(agent, "ask_before_write");
    assert.equal((await agent.view()).permission_pending, true, "the saved mode is not the one the process runs");
    // A saved mode that has not been applied does not make the owner's own answer wrong.
    await ownerAllowsTheCommand(agent, first);
    agent.end(first, [assistantMessage(first.id, "assistant-1", 10, "Done 1.")]);
    await agent.eventually(() => agent.processes.length === 2, "the process is replaced when the turn ends");
  } finally { await agent.cleanup(); }
});

const FULL_ACCESS = { "*": "allow" };
const ASK_BEFORE_WRITE = { "*": "allow", edit: "ask", bash: "ask" };

test("an idle Open Model agent is restarted at once with the permission mode its owner saved, and takes its next message under it", async () => {
  const agent = await openModelDaemonFixture({ permissionProfileId: "full_access" });
  const releaseConvergence = agent.holdConvergence();
  try {
    const first = await agent.begin(1);
    agent.end(first, [assistantMessage(first.id, "assistant-1", 10, "Done 1.")]);
    await agent.eventually(async () => (await agent.receipt("msg_1"))?.state === "acknowledged", "msg_1 is answered");
    assert.equal((await agent.view()).permission_pending, undefined, "nothing is pending before the owner saves");

    await ownerSavesPermissionMode(agent, "ask_before_write");
    // Between the save and the restart the owner is shown that the new level is not applied yet.
    assert.equal((await agent.view()).permission_pending, true, "the saved mode is pending until the process is replaced");
    assert.equal(agent.processes.length, 1);

    releaseConvergence();
    await agent.eventually(() => agent.processes.length === 2, "the idle process is replaced without a pause and resume");
    await agent.eventually(async () => (await agent.view()).permission_pending === undefined, "nothing is pending once the new process has the mode");
    assert.equal(agent.processes[0]!.alive, false, "the old process is gone");
    assert.deepEqual(agent.launchedPermission(0), FULL_ACCESS);
    assert.deepEqual(agent.launchedPermission(1), ASK_BEFORE_WRITE, "the replacement is launched with the saved mode");

    // The next message runs on the new process.
    const second = await agent.begin(2);
    assert.equal(second.runningOn, agent.processes[1]!.port, "the next turn runs under the saved mode");
    assert.equal(agent.processes.length, 2, "and nothing is restarted again");
  } finally { releaseConvergence(); await agent.cleanup(); }
});

test("an Open Model agent in the middle of a turn finishes it under the old mode, and the queued message waits for the replacement", async () => {
  const agent = await openModelDaemonFixture({ permissionProfileId: "full_access" });
  try {
    const first = await agent.begin(1);
    // The next message is already waiting behind the turn that is running.
    agent.roomMessages.push({ id: "msg_2", sender: "someone", text: "request 2", activation: { for_current_agent: { decision: "activate" } } });
    await agent.eventually(async () => Boolean(await agent.receipt("msg_2")), "msg_2 waits in the agent's inbox");

    await ownerSavesPermissionMode(agent, "ask_before_write");
    assert.equal((await agent.view()).permission_pending, true);
    // A turn is never interrupted for it, however long the daemon tries.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(agent.processes.length, 1, "the process is not replaced while its turn runs");
    assert.equal(agent.processes[0]!.alive, true);
    assert.equal(first.runningOn, agent.processes[0]!.port, "the turn is still running on it");
    assert.equal((await agent.view()).permission_pending, true, "and the owner is still told the new level waits");

    agent.end(first, [assistantMessage(first.id, "assistant-1", 10, "Done 1.")]);
    await agent.eventually(async () => (await agent.receipt("msg_1"))?.state === "acknowledged", "the turn finishes under the old mode");
    await agent.eventually(() => agent.processes.length === 2, "the process is replaced when its turn ends");
    const second = await agent.begin(2);
    assert.equal(second.runningOn, agent.processes[1]!.port, "the queued message is delivered to the replacement, never to the old process");
    assert.equal(agent.processes[0]!.alive, false);
    assert.deepEqual(agent.launchedPermission(1), ASK_BEFORE_WRITE);
    await agent.eventually(async () => (await agent.view()).permission_pending === undefined, "nothing is pending once the replacement runs");
  } finally { await agent.cleanup(); }
});

test("an Open Model agent whose background service restarted between its owner's save and the restart is still replaced with the saved mode", async () => {
  const agent = await openModelDaemonFixture({ permissionProfileId: "full_access" });
  try {
    const first = await agent.begin(1);
    agent.end(first, [assistantMessage(first.id, "assistant-1", 10, "Done 1.")]);
    await agent.eventually(async () => (await agent.receipt("msg_1"))?.state === "acknowledged", "msg_1 is answered");
    // The service goes down before it gets to replace the process.
    (agent.daemon() as unknown as { runtimeConfigurationApply: { refreshManaged(): Promise<void> } }).runtimeConfigurationApply.refreshManaged = async () => undefined;
    await ownerSavesPermissionMode(agent, "ask_before_write");
    assert.equal((await agent.view()).permission_pending, true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(agent.processes.length, 1, "nothing replaced the process yet");

    await agent.restartDaemon();
    await agent.eventually(() => agent.processes.length === 2, "the service that starts next replaces the process");
    await agent.eventually(async () => (await agent.view()).permission_pending === undefined, "and nothing is pending after that");
    assert.deepEqual(agent.launchedPermission(1), ASK_BEFORE_WRITE);
    const second = await agent.begin(2);
    assert.equal(second.runningOn, agent.processes[1]!.port, "the next turn runs under the saved mode");
  } finally { await agent.cleanup(); }
});

test("an Open Model agent whose background service restarted in the middle of its turn is replaced with the saved mode when that turn ends", async () => {
  const agent = await openModelDaemonFixture({ permissionProfileId: "full_access" });
  try {
    const first = await agent.begin(1);
    agent.roomMessages.push({ id: "msg_2", sender: "someone", text: "request 2", activation: { for_current_agent: { decision: "activate" } } });
    await agent.eventually(async () => Boolean(await agent.receipt("msg_2")), "msg_2 waits in the agent's inbox");
    await ownerSavesPermissionMode(agent, "ask_before_write");

    await agent.restartDaemon();
    // The process and its turn outlive the service. The saved mode is still waiting for them.
    await agent.eventually(async () => (await agent.view()).permission_pending === true, "the service that starts next still knows the saved mode is waiting");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(agent.processes.length, 1, "the turn that is running is not interrupted");
    assert.equal(agent.processes[0]!.alive, true);

    agent.end(first, [assistantMessage(first.id, "assistant-1", 10, "Done 1.")]);
    await agent.eventually(async () => (await agent.receipt("msg_1"))?.state === "acknowledged", "the turn finishes under the old mode");
    await agent.eventually(() => agent.processes.length === 2, "the process is replaced when the turn ends");
    const second = await agent.begin(2);
    assert.equal(second.runningOn, agent.processes[1]!.port, "the queued message runs under the saved mode");
    assert.deepEqual(agent.launchedPermission(1), ASK_BEFORE_WRITE);
    await agent.eventually(async () => (await agent.view()).permission_pending === undefined, "nothing is pending after that");
  } finally { await agent.cleanup(); }
});
