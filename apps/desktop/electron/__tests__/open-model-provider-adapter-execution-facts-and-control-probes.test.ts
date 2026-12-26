import "./isolated-home.js";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OpenModelProviderAdapter } from "#provider-runtime/agents/open-model-provider-adapter.js";
import type { ProviderStreamEvent } from "#provider-runtime/agents/provider-adapter.js";
import type { ProviderProcessExit } from "#provider-runtime/agents/provider-evidence.js";
import type { NativeExecutionObservation } from "../../shared/execution-protocol.js";
import {
  json,
  createHarness,
  spawnRequest,
  spawnAdapter,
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
