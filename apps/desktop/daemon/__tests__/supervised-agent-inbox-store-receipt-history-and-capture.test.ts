import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SupervisedAgentInboxStore } from "../supervised-agent-inbox-store.js";
import { DAEMON_STATE_USER_VERSION } from "../daemon-state-database.js";
import { ExecutionShadowStore } from "../execution-shadow-store.js";
import { RETAINED_TERMINAL_TIMELINE_EVENTS, RETAINED_TERMINAL_CONTINUATION_REPAIRS, settleCapturedExecutionAttempts } from "../supervised-agent-history-retention.js";
import { seedBoundedMcpEffectRow } from "./helpers/bounded-effect-seed.js";
import {
  TEST_PROVIDER_TURN_AUTHORITY,
  fixture,
} from "./supervised-agent-inbox-store.fixture.js";

function captureReceipt(database: DatabaseSync, item: Awaited<ReturnType<SupervisedAgentInboxStore["checkpointTurnStarted"]>>): string {
  const binding = database.prepare("SELECT * FROM supervised_agent_provider_turn_bindings WHERE inbox_item_id=?").get(item.inbox_item_id)!;
  const generation = String(binding.origin_execution_generation_id);
  const runtime = `captured-runtime:${item.agent_id}:${generation}`;
  const attempt = `captured-attempt:${item.inbox_item_id}`;
  const created = Date.parse(item.created_at);
  database.prepare("INSERT OR IGNORE INTO execution_generations VALUES(?,?,?)").run(generation, item.agent_id, created);
  database.prepare(`INSERT OR IGNORE INTO execution_runtime_generations
    (runtime_generation_id,execution_generation_id,agent_id,provider,authority_mode,runtime_state,control_state,continuation_state,config_revision,created_at_ms)
    VALUES(?,?,?,'codex','typed','ready','connecting','available',1,?)`).run(runtime, generation, item.agent_id, created);
  database.prepare(`INSERT INTO execution_message_attempts(attempt_id,agent_id,room_id,source_message_id,state,created_at_ms)
    VALUES(?,?,?,?,'active',?)`).run(attempt, item.agent_id, item.room_id, item.source_message_id, created);
  database.prepare("INSERT INTO execution_attempt_generations VALUES(?,?,?,?,?,?)")
    .run(attempt, item.agent_id, item.room_id, generation, String(binding.work_attempt_id), created);
  database.prepare(`INSERT INTO runs
    (turn_id,attempt_id,agent_id,room_id,execution_generation_id,runtime_generation_id,provider_continuation_id,provider_turn_id,state,side_effects,created_at_ms)
    VALUES(?,?,?,?,?,?,?,?,'none','none',?)`).run(`captured-turn:${item.inbox_item_id}`, attempt, item.agent_id, item.room_id,
    generation, runtime, String(binding.provider_continuation_id), item.provider_turn_id, created);
  return attempt;
}

async function completeCapturedReceipt(store: SupervisedAgentInboxStore, database: DatabaseSync, item: Awaited<ReturnType<SupervisedAgentInboxStore["ingestPoll"]>>[number],
  outcome: "reply" | "no_reply" | "failed" | "interrupted" | "cancelled_by_user" = "no_reply",
  capture: "before" | "after" = "after"): Promise<string> {
  await store.transition(item.inbox_item_id, "dispatching");
  const nativeTurn = `native:${item.source_message_id}`;
  const started = await store.checkpointTurnStarted(item.inbox_item_id, nativeTurn, TEST_PROVIDER_TURN_AUTHORITY);
  const attempt = capture === "before" ? captureReceipt(database, started) : undefined;
  if (outcome === "cancelled_by_user") {
    await store.cancelInterruptedTurn(item.inbox_item_id);
    return attempt ?? captureReceipt(database, started);
  }
  await store.checkpointNormalizedTerminal({ inbox_item_id: item.inbox_item_id, agent_id: item.agent_id,
    execution_generation_id: "generation", provider_turn_id: nativeTurn, outcome,
    text: outcome === "reply" ? "private reply text" : null, evidence: "stream",
    terminal_evidence: { turnId: nativeTurn, providerContinuationId: "continuation", outcome,
      text: outcome === "reply" ? "private reply text" : null, evidence: "stream" } });
  await store.transition(item.inbox_item_id, "awaiting_result");
  if (outcome === "reply") {
    await store.transition(item.inbox_item_id, "publishing");
    await store.checkpointPublication({ inbox_item_id: item.inbox_item_id, room_id: item.room_id, canonical_message_id: `published:${item.source_message_id}` });
  } else await store.transition(item.inbox_item_id, outcome === "no_reply" ? "acknowledged_no_reply" : "acknowledged_failed");
  return attempt ?? captureReceipt(database, started);
}

test("payload-free receipt projections preserve ordering, terminal bounds, blocked causality and timelines", async () => {
  const env = await fixture();
  const store = new SupervisedAgentInboxStore(env.database);
  let raw: DatabaseSync | undefined;
  try {
    const items = await store.ingestPoll({ agent_id: "projection", room_id: "room", last_observed_message_id: "205",
      messages: Array.from({ length: 205 }, (_, index) => ({ source_message_id: String(index + 1),
        source_message: { text: "payload".repeat(300) }, activation: { for_current_agent: true } })) });
    raw = new DatabaseSync(env.database);
    raw.prepare("UPDATE inbox_items SET state='acknowledged_no_reply' WHERE agent_id='projection' AND fifo_sequence<=203").run();
    raw.prepare("UPDATE inbox_items SET state='blocked',last_error='blocked' WHERE inbox_item_id=?").run(items[203]!.inbox_item_id);
    raw.prepare("INSERT INTO supervised_agent_publications VALUES(?,?,?,?,?,?)").run(items[202]!.inbox_item_id, "projection", "room", "reply-203", "canonical-203", "2026-09-20T00:00:00Z");
    const event = raw.prepare("INSERT INTO supervised_agent_inbox_events VALUES(?,?,?,'queued',?,?)");
    for (let index = 3; index <= 82; index += 1) event.run(items[203]!.inbox_item_id, index, `extra-${index}`, "2026-09-20T00:00:00Z", `event-${index}`);
    for (const [limit, count] of [[0, 2], [2, 4], [500, 202]]) {
      const full = await store.receipts("projection", limit);
      const projected = await store.receiptProjection("projection", limit);
      assert.deepEqual(projected, full.map(({ source_message: _source, activation: _activation, ...metadata }) => metadata));
      assert.equal(projected.length, count);
      assert.equal(projected.at(-1)?.receipt_state, "queued_behind_blocked");
      assert.equal(projected.at(-1)?.blocked_by_inbox_item_id, items[203]!.inbox_item_id);
      assert.equal(projected.at(-2)?.timeline.length, 64);
      assert.equal(projected.at(-2)?.timeline[0]?.event_sequence, 19);
      if (limit! > 0) assert.equal(projected.find(item => item.fifo_sequence === 203)?.canonical_message_id, "canonical-203");
      assert.ok(full.every(item => typeof item.source_message === "object" && item.activation.for_current_agent === true));
    }
    const before = await store.receiptProjection("projection");
    raw.prepare("UPDATE inbox_items SET source_message_json='invalid-json',activation_json='invalid-json' WHERE agent_id='projection'").run();
    assert.deepEqual(await store.receiptProjection("projection"), before, "projection does not load or parse either payload column");
    await assert.rejects(store.receipts("projection"), SyntaxError, "the operational full receipt reader retains its payload contract");
    raw.prepare("UPDATE inbox_items SET last_error='current error' WHERE inbox_item_id=?").run(items[203]!.inbox_item_id);
    assert.equal((await store.receiptProjection("projection")).at(-2)?.last_error, "current error", "prepared reads return current rows");
  } finally { raw?.close(); await store.close(); await env.cleanup(); }
});

test("terminal receipts and observed context are bounded while prepared effects remain durable", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-07-22T12:00:00.000Z");
    const observed = Array.from({ length: 510 }, (_, index) => ({
      source_message_id: String(index + 1), source_message: { index }, activation: {}, activation_decision: "silent",
    }));
    await store.ingestPoll({ agent_id: "bounded", room_id: "room", last_observed_message_id: "510", messages: [], observed_messages: observed });
    assert.equal((await store.observedContext("bounded", "room", 200)).at(0)?.source_message_id, "311");

    const messages = Array.from({ length: 205 }, (_, index) => ({
      source_message_id: String(1000 + index), source_message: { index }, activation: {},
    }));
    const items = await store.ingestPoll({ agent_id: "bounded", room_id: "room", last_observed_message_id: "1204", messages });
    for (const item of items) {
      await store.transition(item.inbox_item_id, "dispatching");
      await store.checkpointTurnStarted(item.inbox_item_id, `turn-${item.source_message_id}`, TEST_PROVIDER_TURN_AUTHORITY);
      await store.transition(item.inbox_item_id, "awaiting_result");
      await store.transition(item.inbox_item_id, "acknowledged_no_reply");
    }
    assert.equal((await store.receipts("bounded")).length, 200);
    const firstBoundary = await store.detail("bounded", "room");
    assert.equal(firstBoundary.history_boundary?.pruned_before_message_id, "1004");
    assert.ok(firstBoundary.history_boundary?.pruned_at, "first retention wave records an explicit pruning time");
    assert.equal((await store.detail("bounded", "room", "1004")).availability, "pruned", "newest pruned receipt wins over its retained observed-message context");
    assert.equal((await store.detail("bounded", "room", "1004")).requested_source_message_id, "1004");
    const next = await store.ingestPoll({ agent_id: "bounded", room_id: "room", last_observed_message_id: "1206", messages: [
      { source_message_id: "1205", source_message: { index: 205 }, activation: {} },
      { source_message_id: "1206", source_message: { index: 206 }, activation: {} },
    ] });
    for (const item of next) {
      await store.transition(item.inbox_item_id, "dispatching");
      await store.checkpointTurnStarted(item.inbox_item_id, `turn-${item.source_message_id}`, TEST_PROVIDER_TURN_AUTHORITY);
      await store.transition(item.inbox_item_id, "awaiting_result");
      await store.transition(item.inbox_item_id, "acknowledged_no_reply");
    }
    const secondBoundary = await store.detail("bounded", "room");
    assert.equal(secondBoundary.history_boundary?.pruned_before_message_id, "1006", "later pruning advances the durable watermark");
    assert.ok(secondBoundary.history_boundary?.pruned_at);
    assert.equal((await store.detail("bounded", "room", "1006")).availability, "pruned");
    assert.equal((await store.detail("bounded", "room", "1000")).availability, "pruned", "exact evidence survives later pruning waves");
    await store.close();

    const afterPrune = new DatabaseSync(env.database);
    assert.equal(
      (afterPrune.prepare(`SELECT COUNT(*) AS value
        FROM supervised_agent_inbox_events events
        LEFT JOIN inbox_items inbox ON inbox.inbox_item_id=events.inbox_item_id
        WHERE inbox.inbox_item_id IS NULL`).get() as { value: number }).value,
      0,
      "foreign-key cascading must remove timeline rows with pruned inbox receipts",
    );
    afterPrune.close();

    const reopened = new SupervisedAgentInboxStore(env.database);
    await reopened.removeAgent("bounded");
    assert.equal((await reopened.receipts("bounded")).length, 0);
    assert.equal((await reopened.observedContext("bounded", "room")).length, 0);
    await reopened.close();
    const afterRemoval = new DatabaseSync(env.database);
    assert.equal(
      (afterRemoval.prepare("SELECT COUNT(*) AS value FROM supervised_agent_inbox_events").get() as { value: number }).value,
      0,
      "agent removal must cascade through its retained timeline",
    );
    afterRemoval.close();
  } finally { await env.cleanup(); }
});

test("receipt projections retain only the newest timeline events for a noisy inbox item", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-07-22T12:00:00.000Z");
    const [item] = await store.ingestPoll({
      agent_id: "noisy",
      room_id: "room",
      last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "hello" }, activation: {} }],
    });

    const database = new DatabaseSync(env.database);
    const insert = database.prepare(`INSERT INTO supervised_agent_inbox_events(
      inbox_item_id,event_sequence,idempotency_key,phase,observed_at,detail
    ) VALUES (?,?,?,?,?,?)`);
    for (let index = 0; index < 80; index += 1) {
      insert.run(
        item!.inbox_item_id,
        index + 3,
        `noise-${index}`,
        "conversation_restoring",
        "2026-07-22T12:00:00.000Z",
        `event-${index}`,
      );
    }
    database.close();

    const [receipt] = await store.receipts("noisy");
    assert.equal(receipt?.timeline.length, 64);
    assert.equal(receipt?.timeline[0]?.detail, "event-16");
    assert.equal(receipt?.timeline.at(-1)?.detail, "event-79");
    await store.close();
  } finally { await env.cleanup(); }
});

test("inspector detail isolates unavailable optional execution capture from operational evidence", async () => {
  const env = await fixture(); const store = new SupervisedAgentInboxStore(env.database);
  try {
    const [item] = await store.ingestPoll({ agent_id: "detail", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { id: "1", text: "retained message" }, activation: {} }] });
    const before = await store.detail("detail", "room", "1");
    assert.deepEqual(before.recorded_execution, { availability: "not_captured" });
    assert.equal(before.runtime_control, null);
    assert.equal((await store.detail("detail", "room", "missing")).recorded_execution, undefined);
    const database = new DatabaseSync(env.database);
    try {
      database.exec("PRAGMA foreign_keys=ON");
      await store.transition(item!.inbox_item_id, "dispatching");
      const started = await store.checkpointTurnStarted(item!.inbox_item_id, "native-turn", TEST_PROVIDER_TURN_AUTHORITY);
      captureReceipt(database, started);
      const capture = new ExecutionShadowStore(database);
      const runtime = "captured-runtime:detail:generation";
      const observer = capture.bindObserver({ agentId: "detail", subjectRuntimeGenerationId: runtime, observerRuntimeGenerationId: runtime,
        daemonGenerationId: "daemon", sourceId: "source", expectedEpoch: 0, boundAtMs: 100 });
      capture.ingest("source", observer, { factId: "start", agentId: "detail", executionGenerationId: "generation", runtimeGenerationId: runtime,
        observerEpoch: 1, sourceSequence: 1, observedAtMs: 101, domain: "turn", kind: "state_changed", state: "active", sideEffects: "none",
        turnId: `captured-turn:${item!.inbox_item_id}`, providerContinuationId: "continuation", providerTurnId: "native-turn" });
      capture.ingest("source", observer, { factId: "control", agentId: "detail", executionGenerationId: "generation", runtimeGenerationId: runtime,
        observerEpoch: 1, sourceSequence: 2, observedAtMs: 102, domain: "control", kind: "state_changed", state: "responsive", sideEffects: "none" });
      const captured = await store.detail("detail", "room", "1", {
        executionGenerationId: "generation", runtimeGenerationId: runtime, daemonGenerationId: "daemon",
      });
      assert.deepEqual(captured.runtime_control, {
        control_state: "responsive", runtime_state: "ready", observed_at: "1970-01-01T00:00:00.102Z",
        execution_generation_id: "generation", daemon_generation_id: "daemon", runtime_generation_id: runtime,
      });
      assert.deepEqual(captured.recorded_execution, { availability: "available", truncated: false, evidenceIncomplete: false,
        turns: [{ turnId: `captured-turn:${item!.inbox_item_id}`, state: "active", outcome: null, operations: [] }] });
      assert.equal((await store.detail("detail", "room", "1", {
        executionGenerationId: "replacement", runtimeGenerationId: runtime, daemonGenerationId: "daemon",
      })).runtime_control, null, "a replaced provider runtime cannot project historical control health");
      assert.equal((await store.detail("detail", "room", "1", {
        executionGenerationId: "generation", runtimeGenerationId: runtime, daemonGenerationId: "replacement-daemon",
      })).runtime_control, null, "a prior daemon generation cannot project historical control health");
      assert.equal((await store.detail("detail", "room", "1", null)).runtime_control, null,
        "a manifest without a current provider birth cannot project historical control health");
      database.prepare("UPDATE execution_observers SET max_observed_sequence=last_source_sequence+1 WHERE agent_id=?").run("detail");
      assert.equal((await store.detail("detail", "room", "1", {
        executionGenerationId: "generation", runtimeGenerationId: runtime, daemonGenerationId: "daemon",
      })).runtime_control, null, "an observer with an uncommitted source frontier cannot project health");
      database.prepare("UPDATE execution_observers SET max_observed_sequence=last_source_sequence WHERE agent_id=?").run("detail");
      database.prepare("UPDATE execution_runtime_generations SET runtime_state='exited',ended_at_ms=created_at_ms+1 WHERE runtime_generation_id=?").run(runtime);
      assert.equal((await store.detail("detail", "room", "1", null)).runtime_control, null,
        "an idle provider with no current process does not expose its prior child exit as current health");
      database.exec("DROP TABLE execution_facts");
      const after = await store.detail("detail", "room", "1");
      assert.deepEqual(after, { ...captured, runtime_control: null, recorded_execution: { availability: "unavailable" } });
    } finally { database.close(); }
  } finally { await store.close(); await env.cleanup(); }
});

test("inspector detail checkpoints canonical publication and records a monotonic prune boundary", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-07-23T12:00:00.000Z");
    const items = await store.ingestPoll({ agent_id: "detail", room_id: "room", last_observed_message_id: "1", messages: [{ source_message_id: "1", source_message: { id: "1", sender: "Ada", text: "ship it", timestamp: "2026-07-23T12:00:00.000Z", thread_root_id: "1" }, activation: { decision: "activate" } }] });
    const item = items[0]!;
    await store.transition(item.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(item.inbox_item_id, "turn-detail", TEST_PROVIDER_TURN_AUTHORITY);
    await assert.rejects(() => store.checkpointNormalizedTerminal({ inbox_item_id: item.inbox_item_id, agent_id: "detail", execution_generation_id: "wrong-generation", provider_turn_id: "turn-detail", outcome: "reply", text: "wrong", evidence: "transcript", terminal_evidence: { provider: "wrong" } }), /authority binding/i);
    await store.checkpointNormalizedTerminal({ inbox_item_id: item.inbox_item_id, agent_id: "detail", execution_generation_id: "generation", provider_turn_id: "turn-detail", outcome: "reply", text: "done", evidence: "transcript", terminal_evidence: { provider: "normalized-only" } });
    await store.transition(item.inbox_item_id, "awaiting_result");
    await store.transition(item.inbox_item_id, "publishing");
    const beforePublication = await store.detail("detail", "room", "1");
    assert.equal(beforePublication.requested_source_message_id, "1");
    assert.equal(beforePublication.publication, null, "publication stays null until a canonical checkpoint exists");
    await store.checkpointPublication({ inbox_item_id: item.inbox_item_id, room_id: "room", canonical_message_id: "msg_99" });
    await store.close();
    const reopened = new SupervisedAgentInboxStore(env.database);
    const detail = await reopened.detail("detail", "room", "1");
    assert.equal(detail.availability, "available");
    assert.equal(detail.requested_source_message_id, "1");
    assert.equal(detail.receipt?.provider_turn_id, "turn-detail");
    assert.equal(detail.publication?.canonical_message_id, "msg_99");
    assert.equal((await reopened.receipts("detail"))[0]?.canonical_message_id, "msg_99",
      "the lightweight manifest receipt retains exact reply-message identity");
    assert.equal(detail.source_message?.text, "ship it");
    assert.deepEqual(detail.timeline.map((event) => event.phase).slice(-2), ["publish_started", "published"]);
    assert.equal(detail.items[0]?.sender, "Ada");
    assert.equal(detail.items[0]?.text_preview, "ship it");
    await reopened.checkpointPublication({ inbox_item_id: item.inbox_item_id, room_id: "room", canonical_message_id: "msg_99" });
    const [noReply] = await reopened.ingestPoll({ agent_id: "no-reply", room_id: "room", last_observed_message_id: "2", messages: [{ source_message_id: "2", source_message: { id: "2" }, activation: {} }] });
    await reopened.transition(noReply!.inbox_item_id, "dispatching");
    await reopened.transition(noReply!.inbox_item_id, "awaiting_result");
    await reopened.transition(noReply!.inbox_item_id, "acknowledged_no_reply");
    await assert.rejects(() => reopened.checkpointPublication({ inbox_item_id: noReply!.inbox_item_id, room_id: "room", canonical_message_id: "msg_never" }), /publishing inbox item/);
    await reopened.close();
  } finally { await env.cleanup(); }
});

for (const writeFailure of [false, true]) test(`terminal receipt settlement does not require a live observer (write failure: ${writeFailure})`, async () => {
  const env = await fixture();
  const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T17:00:00.000Z");
  let database: DatabaseSync | undefined;
  try {
    const outcomes = ["failed", "interrupted", "cancelled_by_user", "no_reply", "reply"] as const;
    const items = await store.ingestPoll({ agent_id: "captured-no-observer", room_id: "room", last_observed_message_id: "5",
      messages: outcomes.map((_, index) => ({ source_message_id: String(index + 1), source_message: {}, activation: {} })) });
    database = new DatabaseSync(env.database);
    if (writeFailure) database.exec(`CREATE TRIGGER reject_optional_terminal_settlement BEFORE UPDATE ON execution_message_attempts
      BEGIN SELECT RAISE(ABORT,'optional projection unavailable'); END`);
    for (const [index, outcome] of outcomes.entries()) {
      const attempt = await completeCapturedReceipt(store, database, items[index]!, outcome, "before");
      assert.equal((await store.get(items[index]!.inbox_item_id))?.state,
        outcome === "reply" ? "acknowledged" : outcome === "no_reply" ? "acknowledged_no_reply" : outcome === "cancelled_by_user" ? "cancelled_by_user" : "acknowledged_failed");
      assert.equal(database.prepare("SELECT conclusion FROM execution_message_attempts WHERE attempt_id=?").get(attempt)!.conclusion,
        writeFailure ? null : outcome === "reply" ? "replied" : outcome === "no_reply" ? "acknowledged_no_reply" : outcome === "cancelled_by_user" ? "interrupted" : outcome,
      "the terminal transaction settles captured history without a scheduled callback");
    }
    assert.equal(await store.head("captured-no-observer"), null, "optional write failure cannot hold the operational FIFO");
    if (writeFailure) database.exec("DROP TRIGGER reject_optional_terminal_settlement");
  } finally { database?.close(); await store.close(); await env.cleanup(); }
});

test("captured receipt settlement accepts typed authority mode and rejects non-typed modes", async () => {
  const env = await fixture();
  const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T17:00:00.000Z");
  let database: DatabaseSync | undefined;
  try {
    const [item] = await store.ingestPoll({ agent_id: "captured-authority", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: {}, activation: {} }] });
    database = new DatabaseSync(env.database);
    const attempt = await completeCapturedReceipt(store, database, item!, "no_reply", "before");
    const readAttempt = () => ({ ...database!.prepare("SELECT state,conclusion FROM execution_message_attempts WHERE attempt_id=?").get(attempt) });
    const resetAttempt = database.prepare("UPDATE execution_message_attempts SET state='active',conclusion=NULL,settled_at_ms=NULL WHERE attempt_id=?");
    const setAuthorityMode = database.prepare(`UPDATE execution_runtime_generations SET authority_mode=?
      WHERE runtime_generation_id=(SELECT runtime_generation_id FROM runs WHERE attempt_id=?)`);
    assert.deepEqual(readAttempt(),
      { state: "cleanly_concluded", conclusion: "acknowledged_no_reply" });
    assert.throws(() => setAuthorityMode.run("unsupported_mode", attempt), /CHECK constraint failed/i);
    resetAttempt.run(attempt);
    assert.deepEqual(settleCapturedExecutionAttempts(database, "captured-authority"),
      { lastFifoSequence: 1, hasMore: false, unavailable: false, changed: true });
    assert.deepEqual(readAttempt(),
      { state: "cleanly_concluded", conclusion: "acknowledged_no_reply" });
  } finally { database?.close(); await store.close(); await env.cleanup(); }
});

for (const writeFailure of [false, true]) test(`captured attempt settlement precedes receipt pruning without blocking it (write failure: ${writeFailure})`, async () => {
  const env = await fixture();
  const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T17:00:00.000Z");
  let database: DatabaseSync | undefined;
  try {
    const items = await store.ingestPoll({ agent_id: "captured-retention", room_id: "room", last_observed_message_id: "201",
      messages: Array.from({ length: 201 }, (_, index) => ({ source_message_id: String(index + 1), source_message: { text: "private input" }, activation: {} })) });
    database = new DatabaseSync(env.database);
    const first = await completeCapturedReceipt(store, database, items[0]!, "reply");
    assert.equal(database.prepare("SELECT state FROM execution_message_attempts WHERE attempt_id=?").get(first)!.state, "active",
      "late capture must still exercise the final pre-prune checkpoint");
    if (writeFailure) {
      database.exec(`CREATE TRIGGER reject_optional_settlement BEFORE UPDATE ON execution_message_attempts
        BEGIN SELECT RAISE(ABORT,'optional projection unavailable'); END`);
      assert.deepEqual(settleCapturedExecutionAttempts(database, "captured-retention"),
        { lastFifoSequence: null, hasMore: false, unavailable: true, changed: false });
    }
    for (const item of items.slice(1)) await completeCapturedReceipt(store, database, item);
    assert.equal(await store.get(items[0]!.inbox_item_id), null, "receipt retention still prunes the oldest row");
    assert.equal((await store.receipts("captured-retention")).length, 200);
    assert.equal(database.prepare("SELECT 1 FROM supervised_agent_terminal_results WHERE inbox_item_id=?").get(items[0]!.inbox_item_id), undefined);
    assert.equal(database.prepare("SELECT 1 FROM supervised_agent_provider_turn_bindings WHERE inbox_item_id=?").get(items[0]!.inbox_item_id), undefined);
    assert.deepEqual({ ...database.prepare("SELECT state,conclusion FROM execution_message_attempts WHERE attempt_id=?").get(first) },
      writeFailure ? { state: "active", conclusion: null } : { state: "cleanly_concluded", conclusion: "replied" });
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM execution_facts").get()!.count, 0, "receipt settlement never invents native facts");
    assert.ok(!JSON.stringify(database.prepare("SELECT * FROM execution_message_attempts").all()).includes("private"));
    if (writeFailure) database.exec("DROP TRIGGER reject_optional_settlement");
  } finally { database?.close(); await store.close(); await env.cleanup(); }
});

test("captured receipt settlement batches advance past invalid proof without crossing exact identities", async () => {
  const env = await fixture();
  const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T17:00:00.000Z");
  let database: DatabaseSync | undefined;
  try {
    const items = await store.ingestPoll({ agent_id: "captured-batch", room_id: "room", last_observed_message_id: "35",
      messages: Array.from({ length: 35 }, (_, index) => ({ source_message_id: String(index + 1), source_message: {}, activation: {} })) });
    database = new DatabaseSync(env.database);
    const attempts: string[] = [];
    for (const item of items) attempts.push(await completeCapturedReceipt(store, database, item,
      item.source_message_id === "5" ? "reply" : item.source_message_id === "6" ? "failed" : "no_reply"));
    database.prepare("UPDATE execution_attempt_generations SET workspace_id='other-workspace' WHERE attempt_id=?").run(attempts[0]!);
    database.prepare("UPDATE supervised_agent_provider_turn_bindings SET origin_execution_generation_id='other-generation' WHERE inbox_item_id=?").run(items[1]!.inbox_item_id);
    database.prepare("UPDATE runs SET provider_continuation_id='other-continuation' WHERE attempt_id=?").run(attempts[2]!);
    database.prepare("UPDATE inbox_items SET terminal_reason='upgrade_authority_unavailable' WHERE inbox_item_id=?").run(items[3]!.inbox_item_id);
    database.prepare("DELETE FROM supervised_agent_publications WHERE inbox_item_id=?").run(items[4]!.inbox_item_id);
    database.prepare("UPDATE supervised_agent_terminal_results SET terminal_evidence_json='{}' WHERE inbox_item_id=?").run(items[5]!.inbox_item_id);
    assert.deepEqual(settleCapturedExecutionAttempts(database, "captured-batch"), { lastFifoSequence: 32, hasMore: true, unavailable: true, changed: true });
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM execution_message_attempts WHERE state='cleanly_concluded'").get()!.count, 26);
    assert.deepEqual(settleCapturedExecutionAttempts(database, "captured-batch", { afterFifoSequence: 32 }),
      { lastFifoSequence: 35, hasMore: false, unavailable: false, changed: true });
    for (const attempt of attempts.slice(0, 6)) assert.equal(database.prepare("SELECT state FROM execution_message_attempts WHERE attempt_id=?").get(attempt)!.state, "active");
    const before = database.prepare("SELECT * FROM execution_message_attempts ORDER BY attempt_id").all();
    assert.deepEqual(settleCapturedExecutionAttempts(database, "wrong-agent", { inboxItemId: items[5]!.inbox_item_id }),
      { lastFifoSequence: null, hasMore: false, unavailable: false, changed: false });
    assert.deepEqual(settleCapturedExecutionAttempts(database, "captured-batch", { afterFifoSequence: 35 }),
      { lastFifoSequence: null, hasMore: false, unavailable: false, changed: false });
    assert.deepEqual(database.prepare("SELECT * FROM execution_message_attempts ORDER BY attempt_id").all(), before);
  } finally { database?.close(); await store.close(); await env.cleanup(); }
});

test("captured attempt conclusions preserve native failures, cancellation, no-reply and caller rollback", async () => {
  const env = await fixture();
  const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T17:00:00.000Z");
  let database: DatabaseSync | undefined;
  try {
    const outcomes = ["failed", "interrupted", "cancelled_by_user", "no_reply", "reply"] as const;
    const items = await store.ingestPoll({ agent_id: "captured-outcomes", room_id: "room", last_observed_message_id: "5",
      messages: outcomes.map((_, index) => ({ source_message_id: String(index + 1), source_message: {}, activation: {} })) });
    database = new DatabaseSync(env.database);
    for (const [index, outcome] of outcomes.entries()) await completeCapturedReceipt(store, database, items[index]!, outcome);
    const receipts = database.prepare("SELECT * FROM inbox_items ORDER BY fifo_sequence").all();
    database.exec(`CREATE TRIGGER reject_second_optional_settlement BEFORE UPDATE ON execution_message_attempts
      WHEN NEW.source_message_id='2' AND EXISTS (
        SELECT 1 FROM execution_message_attempts WHERE source_message_id='1' AND conclusion='failed'
      ) BEGIN SELECT RAISE(ABORT,'second optional write rejected after first settled'); END`);
    database.exec("BEGIN IMMEDIATE");
    database.prepare("UPDATE inbox_items SET last_error=? WHERE inbox_item_id=?")
      .run("caller mutation survives", items[0]!.inbox_item_id);
    assert.deepEqual(settleCapturedExecutionAttempts(database, "captured-outcomes"),
      { lastFifoSequence: null, hasMore: false, unavailable: true, changed: false });
    assert.equal(database.isTransaction, true, "a statement abort must preserve the caller transaction");
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM execution_message_attempts WHERE state='active'").get()!.count, 5,
      "the second update's abort must roll back the successful first projection update too");
    database.exec("COMMIT");
    assert.equal(database.prepare("SELECT last_error FROM inbox_items WHERE inbox_item_id=?").get(items[0]!.inbox_item_id)!.last_error,
      "caller mutation survives");
    database.prepare("UPDATE inbox_items SET last_error=? WHERE inbox_item_id=?")
      .run(receipts[0]!.last_error, items[0]!.inbox_item_id);
    database.exec("DROP TRIGGER reject_second_optional_settlement");

    database.exec(`CREATE TRIGGER rollback_optional_settlement BEFORE UPDATE ON execution_message_attempts
      WHEN NEW.source_message_id='2' AND EXISTS (
        SELECT 1 FROM execution_message_attempts WHERE source_message_id='1' AND conclusion='failed'
      ) BEGIN SELECT RAISE(ROLLBACK,'optional write destroyed caller transaction'); END`);
    database.exec("BEGIN IMMEDIATE");
    database.prepare("UPDATE inbox_items SET last_error=? WHERE inbox_item_id=?")
      .run("caller mutation must roll back", items[0]!.inbox_item_id);
    assert.throws(() => {
      settleCapturedExecutionAttempts(database!, "captured-outcomes");
      database!.prepare("UPDATE inbox_items SET last_error=? WHERE inbox_item_id=?")
        .run("must never commit in autocommit mode", items[1]!.inbox_item_id);
    }, /optional write destroyed caller transaction/);
    assert.equal(database.isTransaction, false, "SQLite rolled back the entire transaction");
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM execution_message_attempts WHERE state='active'").get()!.count, 5);
    assert.deepEqual(database.prepare("SELECT * FROM inbox_items ORDER BY fifo_sequence").all(), receipts,
      "transaction loss must propagate before any subsequent authoritative mutation");
    database.exec("DROP TRIGGER rollback_optional_settlement");

    database.exec("BEGIN IMMEDIATE");
    assert.deepEqual(settleCapturedExecutionAttempts(database, "captured-outcomes"),
      { lastFifoSequence: 5, hasMore: false, unavailable: false, changed: true });
    assert.equal(database.isTransaction, true, "optional helper cannot commit its caller's transaction");
    database.exec("ROLLBACK");
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM execution_message_attempts WHERE state='active'").get()!.count, 5);
    assert.deepEqual(settleCapturedExecutionAttempts(database, "captured-outcomes"),
      { lastFifoSequence: 5, hasMore: false, unavailable: false, changed: true });
    assert.deepEqual(database.prepare("SELECT conclusion FROM execution_message_attempts ORDER BY source_message_id").all().map((row) => row.conclusion),
      ["failed", "interrupted", "interrupted", "acknowledged_no_reply", "replied"]);
    const settled = database.prepare("SELECT * FROM execution_message_attempts ORDER BY attempt_id").all();
    assert.deepEqual(settleCapturedExecutionAttempts(database, "captured-outcomes"),
      { lastFifoSequence: null, hasMore: false, unavailable: false, changed: false });
    assert.deepEqual(database.prepare("SELECT * FROM execution_message_attempts ORDER BY attempt_id").all(), settled);
    assert.deepEqual(database.prepare("SELECT * FROM inbox_items ORDER BY fifo_sequence").all(), receipts);
    database.close();
    database = new DatabaseSync(env.database);
    assert.deepEqual(database.prepare("SELECT * FROM execution_message_attempts ORDER BY attempt_id").all(), settled);
  } finally { database?.close(); await store.close(); await env.cleanup(); }
});

test("captured settlement does not conclude publishing, blocked or compensatable room-move receipts", async () => {
  const env = await fixture();
  const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T17:00:00.000Z");
  let database: DatabaseSync | undefined;
  try {
    const [item] = await store.ingestPoll({ agent_id: "captured-unsettled", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: {}, activation: {} }] });
    await store.transition(item!.inbox_item_id, "dispatching");
    const started = await store.checkpointTurnStarted(item!.inbox_item_id, "native:1", TEST_PROVIDER_TURN_AUTHORITY);
    database = new DatabaseSync(env.database);
    const attempt = captureReceipt(database, started);
    for (const state of ["publishing", "blocked", "result_recovery", "cancelled_by_room_move"]) {
      database.prepare("UPDATE inbox_items SET state=? WHERE inbox_item_id=?").run(state, item!.inbox_item_id);
      assert.deepEqual(settleCapturedExecutionAttempts(database, "captured-unsettled", { inboxItemId: item!.inbox_item_id }),
        { lastFifoSequence: null, hasMore: false, unavailable: false, changed: false });
      assert.equal(database.prepare("SELECT state FROM execution_message_attempts WHERE attempt_id=?").get(attempt)!.state, "active");
    }
  } finally { database?.close(); await store.close(); await env.cleanup(); }
});

test("delivery timeline records causal phases durably across a daemon restart", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-07-20T12:00:00.000Z");
    const [item] = await store.ingestPoll({ agent_id: "timeline", room_id: "room", last_observed_message_id: "1", messages: [{ source_message_id: "1", source_message: {}, activation: {} }] });
    await store.claimHead("timeline");
    await store.checkpointDispatchIntent(item!.inbox_item_id);
    await store.checkpointTurnStarted(item!.inbox_item_id, "turn", TEST_PROVIDER_TURN_AUTHORITY);
    await store.checkpointTerminalOutcome(item!.inbox_item_id, JSON.stringify({ kind: "reply", text: "durable" }));
    await store.transition(item!.inbox_item_id, "awaiting_result", { provider_turn_id: "turn" });
    await store.transition(item!.inbox_item_id, "publishing");
    await store.close();
    const reopened = new SupervisedAgentInboxStore(env.database);
    const receipt = (await reopened.receipts("timeline"))[0]!;
    assert.deepEqual(receipt.timeline.map((event) => event.phase), ["received", "queued", "turn_started", "turn_finished", "publish_started"]);
    assert.equal(receipt.timeline.every((event) => event.observed_at === "2026-07-20T12:00:00.000Z"), true);
    await reopened.close();
  } finally { await env.cleanup(); }
});

test("current schema refuses a missing causal-event table without erasing populated inbox retry authority", async () => {
  const env = await fixture(); try {
    const first = new SupervisedAgentInboxStore(env.database);
    const [item] = await first.ingestPoll({ agent_id: "repair", room_id: "room", last_observed_message_id: "1", messages: [{ source_message_id: "msg_1", source_message: { durable: true }, activation: {} }] });
    await first.claimHead("repair");
    await first.recordRetryFailure(item!.inbox_item_id, { domain: "pre_dispatch", error: "setup unavailable" });
    await first.close();
    const damaged = new DatabaseSync(env.database);
    const original = damaged.prepare("SELECT * FROM inbox_items WHERE inbox_item_id=?").get(item!.inbox_item_id);
    damaged.exec("DROP TABLE supervised_agent_inbox_events");
    assert.equal((damaged.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, DAEMON_STATE_USER_VERSION);
    damaged.close();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reopened = new SupervisedAgentInboxStore(env.database);
      await assert.rejects(reopened.receipts("repair"), /schema mismatch|supervised_agent_inbox_events/i);
      await reopened.close();
    }
    const inspection = new DatabaseSync(env.database);
    assert.equal(inspection.prepare("SELECT 1 FROM sqlite_master WHERE name='supervised_agent_inbox_events'").get(), undefined);
    assert.deepEqual(inspection.prepare("SELECT * FROM inbox_items WHERE inbox_item_id=?").get(item!.inbox_item_id), original);
    assert.equal((inspection.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, DAEMON_STATE_USER_VERSION);
    inspection.close();
  } finally { await env.cleanup(); }
});

test("causal event journal is idempotent when an ingress replay shares a constant clock", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-07-20T12:00:00.000Z");
    await store.ingestPoll({ agent_id: "replay", room_id: "room", last_observed_message_id: "1", messages: [{ source_message_id: "1", source_message: {}, activation: {} }] });
    await store.ingestPoll({ agent_id: "replay", room_id: "room", last_observed_message_id: "1", messages: [{ source_message_id: "1", source_message: {}, activation: {} }] });
    const timeline = (await store.receipts("replay"))[0]!.timeline;
    assert.deepEqual(timeline.map((event) => event.phase), ["received", "queued"]);
    assert.deepEqual(timeline.map((event) => event.event_sequence), [1, 2]);
    await store.close();
  } finally { await env.cleanup(); }
});

test("retry attempts retain distinct causal phases while replaying one transition adds none", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-07-20T12:00:00.000Z");
    const [item] = await store.ingestPoll({ agent_id: "attempts", room_id: "room", last_observed_message_id: "1", messages: [{ source_message_id: "1", source_message: {}, activation: {} }] });
    await store.claimHead("attempts");
    await store.transition(item!.inbox_item_id, "retryable", { last_error: "retry" });
    await store.transition(item!.inbox_item_id, "pending");
    await store.claimHead("attempts");
    await store.checkpointDispatchIntent(item!.inbox_item_id);
    await store.checkpointTurnStarted(item!.inbox_item_id, "turn-2", TEST_PROVIDER_TURN_AUTHORITY);
    const phases = (await store.receipts("attempts"))[0]!.timeline.map((event) => event.phase);
    assert.deepEqual(phases, ["received", "queued", "retry_scheduled", "queued", "turn_started"]);
    await store.close();
  } finally { await env.cleanup(); }
});

test("settled child history converges on migration and settlement, retaining exact outcomes and ordering", async () => {
  const env = await fixture();
  let store = new SupervisedAgentInboxStore(env.database, () => "2026-09-01T00:00:00.000Z");
  let database: DatabaseSync | undefined;
  try {
    const [item] = await store.ingestPoll({ agent_id: "large-history", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "retain this" }, activation: {} }] });
    database = new DatabaseSync(env.database);
    await completeCapturedReceipt(store, database, item!, "reply");
    const before = await store.get(item!.inbox_item_id);
    const binding = await store.providerTurnBinding(item!.inbox_item_id);
    const terminal = database.prepare("SELECT * FROM supervised_agent_terminal_results WHERE inbox_item_id=?").get(item!.inbox_item_id);
    const publication = database.prepare("SELECT * FROM supervised_agent_publications WHERE inbox_item_id=?").get(item!.inbox_item_id);
    const seed = (id: string, count: number) => {
      database!.exec("BEGIN");
      try {
        const events = database!.prepare(`INSERT INTO supervised_agent_inbox_events
          VALUES (?,?,?,'conversation_restoring','2026-09-01T00:00:00.000Z',NULL)`);
        const repairs = database!.prepare(`INSERT INTO provider_continuation_repairs
          (repair_id,agent_id,room_id,inbox_item_id,daemon_generation,execution_generation_id,work_attempt_id,
           expected_pid,expected_process_identity,missing_continuation,replacement_continuation,phase,attempt_count,last_error,created_at,updated_at)
          VALUES (?,'large-history','room',?,1,'generation','attempt',1,'process','old','new','committed',1,NULL,?,?)`);
        for (let index = 0; index < count; index++) {
          events.run(id, index + 100, `noise:${index}`);
          repairs.run(`${id}:repair:${index}`, id, "2026-09-01T00:00:00.000Z", "2026-09-01T00:00:00.000Z");
        }
        database!.exec("COMMIT");
      } catch (error) { database!.exec("ROLLBACK"); throw error; }
    };
    seed(item!.inbox_item_id, 10_000);
    const latest = await store.latestContinuationRepair("large-history");
    const maxSequence = database.prepare("SELECT MAX(event_sequence) AS n FROM supervised_agent_inbox_events WHERE inbox_item_id=?").get(item!.inbox_item_id)!.n;
    await store.close();
    store = new SupervisedAgentInboxStore(env.database);
    await store.pruneHistory("large-history");
    assert.deepEqual(await store.get(item!.inbox_item_id), before);
    const assertBounded = (id: string) => {
      assert.equal(database!.prepare("SELECT COUNT(*) AS n FROM supervised_agent_inbox_events WHERE inbox_item_id=?").get(id)!.n,
        RETAINED_TERMINAL_TIMELINE_EVENTS + 2);
      assert.equal(database!.prepare("SELECT COUNT(*) AS n FROM provider_continuation_repairs WHERE inbox_item_id=?").get(id)!.n,
        RETAINED_TERMINAL_CONTINUATION_REPAIRS);
    };
    assertBounded(item!.inbox_item_id);
    assert.deepEqual(await store.latestContinuationRepair("large-history"), latest);
    assert.deepEqual(await store.providerTurnBinding(item!.inbox_item_id), binding);
    assert.deepEqual(database.prepare("SELECT * FROM supervised_agent_terminal_results WHERE inbox_item_id=?").get(item!.inbox_item_id), terminal);
    assert.deepEqual(database.prepare("SELECT * FROM supervised_agent_publications WHERE inbox_item_id=?").get(item!.inbox_item_id), publication);
    assert.equal(database.prepare("SELECT MAX(event_sequence) AS n FROM supervised_agent_inbox_events WHERE inbox_item_id=?").get(item!.inbox_item_id)!.n, maxSequence);
    await store.pruneHistory("large-history");
    assertBounded(item!.inbox_item_id);
    const [next] = await store.ingestPoll({ agent_id: "large-history", room_id: "room", last_observed_message_id: "2",
      messages: [{ source_message_id: "2", source_message: {}, activation: {} }] });
    seed(next!.inbox_item_id, 100);
    await store.pruneHistory("large-history");
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM provider_continuation_repairs WHERE inbox_item_id=?").get(next!.inbox_item_id)!.n, 100);
    database.exec("CREATE TRIGGER fail_child_cleanup BEFORE DELETE ON provider_continuation_repairs BEGIN SELECT RAISE(ABORT,'child cleanup interrupted'); END");
    await store.transition(next!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(next!.inbox_item_id, "next-turn", TEST_PROVIDER_TURN_AUTHORITY);
    await store.checkpointTerminalOutcome(next!.inbox_item_id, JSON.stringify({ kind: "no_reply", text: null }));
    await store.transition(next!.inbox_item_id, "awaiting_result");
    const active = await store.get(next!.inbox_item_id);
    const eventsBefore = database.prepare("SELECT COUNT(*) AS n FROM supervised_agent_inbox_events WHERE inbox_item_id=?").get(next!.inbox_item_id)!.n;
    await assert.rejects(store.transition(next!.inbox_item_id, "acknowledged_no_reply"), /child cleanup interrupted/);
    assert.deepEqual(await store.get(next!.inbox_item_id), active);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM supervised_agent_inbox_events WHERE inbox_item_id=?").get(next!.inbox_item_id)!.n, eventsBefore);
    database.exec("DROP TRIGGER fail_child_cleanup");
    await store.transition(next!.inbox_item_id, "acknowledged_no_reply");
    assertBounded(next!.inbox_item_id);
    const [failed] = await store.ingestPoll({ agent_id: "large-history", room_id: "room", last_observed_message_id: "3",
      messages: [{ source_message_id: "3", source_message: {}, activation: {} }] });
    await completeCapturedReceipt(store, database, failed!, "failed");
    const failureEvidence = database.prepare("SELECT * FROM supervised_agent_terminal_results WHERE inbox_item_id=?").get(failed!.inbox_item_id);
    seed(failed!.inbox_item_id, 100);
    database.prepare("UPDATE provider_continuation_repairs SET phase='probing' WHERE repair_id=?").run(`${failed!.inbox_item_id}:repair:99`);
    await store.pruneHistory("large-history");
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM provider_continuation_repairs WHERE inbox_item_id=?").get(failed!.inbox_item_id)!.n, 100,
      "an unfinished repair remains recoverable with its causal history");
    await store.close();
    store = new SupervisedAgentInboxStore(env.database);
    assert.equal((await store.latestContinuationRepair("large-history"))!.phase, "probing");
    database.prepare("UPDATE provider_continuation_repairs SET phase='committed' WHERE repair_id=?").run(`${failed!.inbox_item_id}:repair:99`);
    seedBoundedMcpEffectRow(database, {
      id: "generation-pin",
      agent_id: "large-history",
      room_id: "room",
      execution_generation_id: "generation",
      provider_turn_id: "native:3",
      mcp_request_id: "request",
      tool_name: "send_message",
      request: {},
      mutation: true,
      state: "executing",
      created_at: "2026-09-01T00:00:00.000Z",
      updated_at: "2026-09-01T00:00:00.000Z",
    });
    await store.pruneHistory("large-history");
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM provider_continuation_repairs WHERE inbox_item_id=?").get(failed!.inbox_item_id)!.n, 100);
    database.prepare("DELETE FROM effects WHERE id='generation-pin'").run();
    seedBoundedMcpEffectRow(database, {
      id: "generation-pin",
      agent_id: "large-history",
      room_id: "room",
      execution_generation_id: "unrelated-generation",
      provider_turn_id: "native:3",
      mcp_request_id: "request",
      tool_name: "send_message",
      request: {},
      mutation: true,
      state: "executing",
      created_at: "2026-09-01T00:00:00.000Z",
      updated_at: "2026-09-01T00:00:00.000Z",
    });
    await store.pruneHistory("large-history");
    assertBounded(failed!.inbox_item_id);
    assert.equal(database.prepare("SELECT state FROM effects WHERE id='generation-pin'").get()!.state, "executing",
      "unrelated generation authority is preserved without pinning this receipt's history");
    assert.deepEqual(database.prepare("SELECT * FROM supervised_agent_terminal_results WHERE inbox_item_id=?").get(failed!.inbox_item_id), failureEvidence);
    assert.equal((await store.get(failed!.inbox_item_id))!.state, "acknowledged_failed");
    await store.close();
    store = new SupervisedAgentInboxStore(env.database);
    await store.pruneHistory("large-history");
    assertBounded(failed!.inbox_item_id);
    await assert.rejects(store.transition(failed!.inbox_item_id, "pending"), /Invalid supervised inbox transition/);
  } finally { database?.close(); await store.close(); await env.cleanup(); }
});
