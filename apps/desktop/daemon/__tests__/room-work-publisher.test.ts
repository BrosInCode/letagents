import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { DaemonStateSchema } from "../daemon-state-database.js";
import {
  EffectClaimRefusedError,
  EffectExecutor,
  ROOM_WORK_GROUPED_NO_REPLY_EFFECT_KIND,
  ROOM_WORK_PUBLISH_EFFECT_KIND,
  ROOM_WORK_RETAINED_TERMINAL_EFFECTS_PER_AGENT,
  getEffect,
  listEffectsForAgent,
  roomWorkGroupedNoReplyIdempotencyKey,
  roomWorkPublishIdempotencyKey,
  supersedeRoomWorkPublishEffects,
} from "../effect-journal/index.js";
import { ExecutionShadowStore } from "../execution-shadow-store.js";
import { parseExecutionFact } from "../execution-protocol.js";
import { RoomWorkPublicationStore } from "../room-work-publication-store.js";
import { RoomWorkPublisher } from "../room-work-publisher.js";
import { publishRoomWork, type RoomWorkPublishInput, type RoomWorkPublishResult } from "../cloud-http.js";
import { captureRecordedRemoteTips } from "../../../../shared/workspace-turn-capture.mjs";
import { WorkerRuntimeCustody, type CachedWorkerAuthorization, type InstalledHostGrant } from "../worker-runtime-custody.js";
import { EntryConcurrencyGate } from "../entry-concurrency-gate.js";
import { ManifestStore } from "../manifest-store.js";
import { RoomMoveCoordinator } from "../room-move-coordinator.js";
import { WorkerBindingStore } from "../worker-binding-store.js";
import type { SupervisedIngressAgent } from "../supervised-agent-delivery.js";
import { SupervisedAgentInboxStore } from "../supervised-agent-inbox-store.js";
import { PENDING_PEER_REPORT_SQL, resolvePeerReceipt } from "../queued-peer-deliveries.js";
import { removeTestDirectory } from "../../electron/__tests__/harness.js";

/**
 * The publisher arms its own flush timer (1 s after a change, at once after a settled hint). When that
 * pass is still running as a test calls flush(), flush() returns at once without staging or publishing,
 * and the test sees nothing sent. Git work and loaded runners make the overlap real (runs 42729899747,
 * 42769491005, 42785031407). So by default the publisher never arms its timer: the test's own flush()
 * calls are the only passes. Only the publisher's scheduling is stubbed, not the global setTimeout, which
 * the stores' own bounded waits (for example a busy SQLite open on Windows) still need. Tests that drive
 * the publisher's timers themselves, or that need real time, pass realTimers.
 */
async function fixture(t: TestContext, provider: "codex" | "claude-code" | "cursor" | "open-model" | "antigravity" = "codex", { realTimers = false } = {}) {
  if (!realTimers) t.mock.method(RoomWorkPublisher.prototype as unknown as { schedule(): void }, "schedule", () => {});
  const directory = await mkdtemp(join(tmpdir(), "room-work-publisher-"));
  const workspacePath = await mkdtemp(join(tmpdir(), 'publisher-workspace-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: workspacePath, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com');
  await writeFile(join(workspacePath, 'app.ts'), 'original\n'); git('add', '.'); git('commit', '-qm', 'base');
  const location = { path: workspacePath, revision: git('rev-parse', 'HEAD') };
  t.after(() => removeTestDirectory(workspacePath));
  const path = join(directory, "state.sqlite");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL");
  new DaemonStateSchema().createSchema(db);
  const custody = new WorkerRuntimeCustody();
  const grant: InstalledHostGrant = { entryId: "agent", roomId: "room", agentKey: "owner/agent", grantId: "grant",
    supervisorGrant: "PRIVATE_HOST_BEARER", grantGeneration: 1, apiUrl: "https://letagents.test", daemonGeneration: 1,
    hostId: "host", installationId: "installation", expiresAt: "2027-01-01T00:00:00Z" };
  const worker: CachedWorkerAuthorization = { entryId: "agent", roomId: "room", agentKey: "owner/agent", workAttemptId: "workspace",
    grantId: "grant", grantGeneration: 1, daemonGeneration: 1, apiUrl: grant.apiUrl, agentSessionId: "session",
    bearer: "PRIVATE_WORKER_BEARER", bearerId: "bearer", expiresAt: null, mintedAtMs: 100,
    agentSession: { session_id: "session", session_token: "PRIVATE_SESSION_TOKEN", room_id: "room", session_kind: "worker",
      runtime: provider, actor_label: "Agent", agent_key: "owner/agent", agent_instance_id: "daemon:agent", display_name: "Agent",
      owner_label: "Owner", ide_label: "Desktop", created_at: "2026-08-31", updated_at: "2026-08-31", last_seen_at: "2026-08-31", ended_at: null } };
  custody.installHostGrant(grant); custody.installWorkerAuthorization(worker);
  const agent: SupervisedIngressAgent = { agentId: "agent", roomId: "room", provider, deliveryMode: "daemon_inbox",
    apiUrl: grant.apiUrl, agentSessionId: worker.agentSessionId, bearer: worker.bearer, handle: null,
    workAttemptId: "workspace", providerContinuationId: "conversation", providerConnection: null,
    executionGenerationId: "generation", daemonGeneration: 1 };
  const capture = new ExecutionShadowStore(db);
  const receipts = new RoomWorkPublicationStore(db);
  capture.registerRuntime({ agentId: "agent", executionGenerationId: "generation", runtimeGenerationId: "runtime",
    provider, authorityMode: "typed", configRevision: 1, createdAtMs: 100 });
  const observer = capture.bindObserver({ agentId: "agent", subjectRuntimeGenerationId: "runtime", observerRuntimeGenerationId: "runtime",
    sourceId: "source", daemonGenerationId: "1", expectedEpoch: 0, boundAtMs: 100 });
  const sent: RoomWorkPublishInput[] = [];
  const diagnostics: string[] = [];
  const options: ConstructorParameters<typeof RoomWorkPublisher>[1] = {
    custody, daemonGeneration: () => 1, isClosing: () => false, now: () => Date.parse("2026-08-31T00:00:00Z"),
    assertCurrent: async () => {}, diagnostic: (code: string) => { diagnostics.push(code); },
    publish: async (input: RoomWorkPublishInput): Promise<RoomWorkPublishResult> => { sent.push(input); return "acknowledged"; },
  };
  let publisher = new RoomWorkPublisher(db, options);
  t.after(async () => { publisher.close(); db.close(); await removeTestDirectory(directory); });
  let sequence = 0;
  const native = (id: number) => ({ turnId: `turn-${id}`, providerContinuationId: "conversation", providerTurnId: `native-${id}` });
  function fact(id: number, extra: Record<string, unknown> = {}) {
    sequence++;
    capture.ingest("source", observer, parseExecutionFact({ factId: `fact-${sequence}`, agentId: "agent", executionGenerationId: "generation",
      runtimeGenerationId: "runtime", observerEpoch: 1, sourceSequence: sequence, observedAtMs: 100 + sequence,
      ...native(id), domain: "turn", kind: "state_changed", ...(extra.domain === "execution" ? {} : { state: "active" }), sideEffects: "none", ...extra }));
    publisher.changed("agent");
  }
  function operation(id: number, extra: Record<string, unknown> = {}) {
    fact(id, { domain: "execution", kind: "started", executionId: `command-${id}`, operation: "command", ...extra });
  }
  function captureMessage(id = 1, pin = true) {
    if (pin) publisher.observeNewSources(agent)?.([`msg_${id}`]);
    const attemptId = capture.trackMessage({ agentId: "agent", roomId: "room", sourceMessageId: `msg_${id}`,
      executionGenerationId: "generation", workspaceId: "workspace", createdAtMs: 100 });
    capture.trackNativeTurn({ agentId: "agent", roomId: "room", executionGenerationId: "generation", runtimeGenerationId: "runtime",
      attemptId, ...native(id), createdAtMs: 100 });
    fact(id);
    return attemptId;
  }
  function summary(id = 1) {
    const result = capture.roomWorkSummary("agent", "room", `msg_${id}`);
    if (result.availability !== "available") assert.fail(JSON.stringify(result));
    return result;
  }
  return { db, path, location, capture, receipts, custody, grant, worker, agent, sent, diagnostics, options, fact, operation, captureMessage, summary,
    get publisher() { return publisher; },
    restart() { publisher.close(); publisher = new RoomWorkPublisher(db, options); },
    row(id = 1) { return receipts.get("agent", "room", `msg_${id}`)!; },
  };
}

test("new-source attribution is frozen, canonical and never invented from old capture", async t => {
  const f = await fixture(t);
  const hook = f.publisher.observeNewSources(f.agent)!;
  f.custody.installWorkerAuthorization({ ...f.worker, agentSessionId: "replacement", agentSession: { ...f.worker.agentSession!, session_id: "replacement" } });
  hook(["msg_1"]);
  assert.equal(f.row(), null, "a delayed poll cannot attribute work through a replaced session");
  f.custody.installWorkerAuthorization(f.worker);
  f.publisher.observeNewSources(f.agent)!(["msg_1", "desktop-initial-message:1", "msg_0", "msg_2147483648"]);
  assert.equal(f.receipts.list("agent").length, 1);
  assert.equal(f.row().sourceSessionId, "session");
  assert.throws(() => f.receipts.pin({ ...f.row(), installationId: "other" }, ["msg_1"]));
  f.captureMessage(2, false);
  f.publisher.observeNewSources(f.agent)!(["msg_2"]);
  assert.equal(f.row(2), null, "pre-journal or missed attribution stays local-only");
  assert.doesNotMatch(JSON.stringify(f.row()), /PRIVATE_|workspace|conversation/);
  f.custody.installWorkerAuthorization({ ...f.worker, agentSession: undefined });
  assert.equal(f.publisher.observeNewSources(f.agent), undefined, "bare cached session ID is not validated server identity");
});

test("the daemon-wide pin budget preserves existing provenance and makes only new sources local-only", async t => {
  const f = await fixture(t);
  f.publisher.observeNewSources(f.agent)!(["msg_1"]);
  const trigger = String(f.db.prepare("SELECT sql FROM sqlite_master WHERE name='room_work_publication_capacity'").get()!.sql);
  // Bulk seed the already-full boundary without10k repeated trigger scans.
  f.db.exec(`BEGIN; DROP TRIGGER room_work_publication_capacity;
    WITH RECURSIVE ids(n) AS (SELECT 2 UNION ALL SELECT n+1 FROM ids WHERE n<10000)
    INSERT INTO room_work_publications(agent_id,room_id,api_origin,agent_key,agent_instance_id,host_id,installation_id,source_session_id,source_message_id)
      SELECT CASE WHEN n<5000 THEN agent_id ELSE 'other-agent' END,room_id,api_origin,agent_key,agent_instance_id,host_id,installation_id,source_session_id,'msg_'||n
      FROM ids CROSS JOIN room_work_publications WHERE source_message_id='msg_1';
    ${trigger}; COMMIT;`);
  assert.doesNotThrow(() => f.receipts.pin(f.row(), ["msg_1"]), "full journal still accepts exact provenance replay");
  assert.throws(() => f.receipts.pin({ ...f.row(), agentId: "third-agent" }, ["msg_10001"]), /capacity/);
  f.publisher.observeNewSources(f.agent)!(["msg_10001"]);
  assert.equal(f.row(10001), null); assert.equal(f.db.prepare("SELECT COUNT(*) n FROM room_work_publications").get()!.n, 10000);
  assert.throws(() => f.db.exec(`INSERT INTO room_work_publications
    SELECT 'third-agent',room_id,api_origin,agent_key,agent_instance_id,host_id,installation_id,source_session_id,'msg_10001',attempt_id,revision,summary_json,digest,acknowledged_revision,state
    FROM room_work_publications WHERE source_message_id='msg_1'`), /capacity/);
});

test("publisher coalesces structural evidence, not output, and terminal state follows delivery receipt", async t => {
  const f = await fixture(t);
  const attemptId = f.captureMessage();
  f.operation(1); f.operation(1, { kind: "output", outputBytes: 42 });
  f.operation(1, { kind: "completed", outcome: "succeeded" });
  f.fact(1, { state: "terminal", turnOutcome: "completed" });
  await f.publisher.flush();
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0].revision, 1);
  assert.equal(f.sent[0].summary.recorded_state, "active");
  assert.equal(f.sent[0].summary.operation_counts.succeeded, 1);
  assert.equal(f.row().acknowledgedRevision, 1);
  const before = Number(f.db.prepare("SELECT total_changes() AS n").get()!.n);
  await f.publisher.flush();
  assert.equal(f.sent.length, 1); assert.equal(f.db.prepare("SELECT total_changes() AS n").get()!.n, before);
  f.db.prepare("UPDATE execution_message_attempts SET state='cleanly_concluded',conclusion='acknowledged_no_reply',settled_at_ms=1000 WHERE attempt_id=?").run(attemptId);
  f.publisher.changed("agent"); await f.publisher.flush();
  assert.equal(f.sent.length, 2, "a successful prior upload does not delay a new revision by retry backoff");
  assert.equal(f.sent[1].summary.recorded_state, "completed_no_reply");
  assert.equal(f.sent[1].revision, 2);
  assert.doesNotMatch(JSON.stringify(f.sent[1].summary), /PRIVATE|workspace|conversation|outputBytes|turn-|native-/);
});

test("a failed delivery that capture never recorded is published as failed from its receipt, and only then", async t => {
  const f = await fixture(t);
  const reason = "PRIVATE provider reason";
  const receipt = (id: number, state: string) => f.db.prepare(`INSERT INTO inbox_items
    (inbox_item_id,agent_id,room_id,source_message_id,source_message_json,activation_json,fifo_sequence,state,attempt_count,
     action_id,reply_client_message_id,provider_turn_id,outcome,last_error,created_at,updated_at,acknowledged_at)
    VALUES (?,?,?,?,?,?,?,?,1,?,?,?,?,?,?,?,?)`).run(`inbox-${id}`, "agent", "room", `msg_${id}`,
    JSON.stringify({ id: `msg_${id}`, text: "PRIVATE message content" }), "{}", id, state, `action-${id}`, `reply-${id}`,
    `native-${id}`, null, reason, "2026-08-31T00:00:00Z", "2026-08-31T00:00:01Z", "2026-08-31T00:00:01Z");
  f.publisher.observeNewSources(f.agent)?.(["msg_1", "msg_2", "msg_3"]);
  receipt(1, "acknowledged_failed");
  receipt(2, "acknowledged");
  f.captureMessage(3, false);
  receipt(3, "acknowledged_failed");

  assert.equal(f.receipts.stageFailedReceipt({ ...f.row(3) }), null, "an attempt capture did record is never replaced by a receipt");

  // Capture is whole: its own attempt may still arrive, so nothing is derived.
  await f.publisher.flush();
  assert.equal(f.row(1).revision, 0);

  // A gap: the observer saw a position it could never record.
  f.db.prepare("UPDATE execution_observers SET max_observed_sequence=last_source_sequence+1 WHERE agent_id='agent'").run();
  f.publisher.changed("agent");
  await f.publisher.flush();
  const failed = f.sent.find(input => input.sourceMessageId === "msg_1");
  assert.deepEqual(failed?.summary, { version: 1, recorded_state: "failed", evidence_incomplete: true, elapsed_ms: null,
    operation_counts: { unresolved: 0, succeeded: 0, failed: 0, denied_before_start: 0,
      cancelled_before_start: 0, interrupted_after_start: 0, lost_after_start: 0 } });
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE provider reason|PRIVATE message content|inbox-1|native-1/,
    "the room learns the state only: no reason, no content, no local identity");
  assert.equal(f.row(1).acknowledgedRevision, 1);
  assert.equal(f.row(2).revision, 0, "a message the agent answered is not reported from its receipt");
  assert.notEqual(f.row(3).attemptId, null);
  assert.equal(f.receipts.stageFailedReceipt({ ...f.row(2) }), null);
  assert.equal(f.sent.find(input => input.sourceMessageId === "msg_3")?.summary.recorded_state, "active",
    "a message capture did record keeps its captured evidence");

  const sent = f.sent.length;
  f.publisher.changed("agent");
  await f.publisher.flush();
  assert.equal(f.sent.length, sent, "the same receipt is not published twice");
  assert.equal(f.receipts.stageFailedReceipt(f.row(1)), null, "nor staged again");
  assert.equal(f.row(1).revision, 1);
});

for (const gap of ["with", "without"] as const) {
  test(`a summary published as complete is published again as incomplete once the daemon carries on past a boundary, ${gap} a gap, although nothing new was recorded for it`, async t => {
    const f = await fixture(t);
    f.captureMessage();
    f.operation(1);
    await f.publisher.flush();
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0]!.summary.evidence_incomplete, false, "what the room was first told");

    // The runtime ends and the daemon archives it: its observer as it stands, a new epoch, its open turn lost.
    if (gap === "with") f.db.exec("UPDATE execution_observers SET max_observed_sequence=last_source_sequence+5");
    const archived = JSON.stringify(f.db.prepare("SELECT * FROM execution_observers WHERE agent_id='agent'").get());
    f.db.prepare("INSERT INTO agent_runtime_recoveries VALUES('automatic-1','agent','room','generation','runtime','resume','complete','{}',?,'2026-08-31T00:00:02Z','2026-08-31T00:00:02Z')").run(archived);
    f.db.exec(`UPDATE execution_observers SET observer_epoch=observer_epoch+1;
      UPDATE execution_runtime_generations SET runtime_state='exited',control_state='lost',ended_at_ms=200;
      UPDATE runs SET state='lost',ended_at_ms=200`);
    f.capture.registerRuntime({ agentId: "agent", executionGenerationId: "next-generation", runtimeGenerationId: "next-runtime",
      provider: "codex", authorityMode: "typed", configRevision: 1, createdAtMs: 201 });
    f.capture.bindObserver({ agentId: "agent", subjectRuntimeGenerationId: "next-runtime", observerRuntimeGenerationId: "next-runtime",
      sourceId: "next-source", daemonGenerationId: "1", expectedEpoch: 2, boundAtMs: 201 });
    f.publisher.changed("agent");
    await f.publisher.flush();

    assert.equal(f.summary().summary.evidence_incomplete, true, "the record itself says the message's activity is incomplete");
    assert.equal(f.sent.length, 2, "and the room is told again");
    assert.equal(f.sent[1]!.summary.evidence_incomplete, true);
    assert.equal(f.row().summary?.evidence_incomplete, true, "what the room holds is what the record says");
    await f.publisher.flush();
    assert.equal(f.sent.length, 2, "once");
  });
}

test("a gap that opens in the current record publishes again a summary the room was told is complete", async t => {
  const f = await fixture(t);
  f.captureMessage();
  f.operation(1);
  await f.publisher.flush();
  assert.equal(f.sent[0]!.summary.evidence_incomplete, false);
  // A position is used up without a fact: nothing new is recorded for the message, and its record is no longer whole.
  f.db.exec("UPDATE execution_observers SET max_observed_sequence=last_source_sequence+1");
  f.publisher.changed("agent");
  await f.publisher.flush();
  assert.equal(f.summary().summary.evidence_incomplete, true);
  assert.equal(f.sent.length, 2, "the room is told again");
  assert.equal(f.row().summary?.evidence_incomplete, true);
});

for (const gap of ["with", "without"] as const) {
  test(`a second boundary, ${gap} a gap, publishes again a summary the room was told is complete`, async t => {
    const f = await fixture(t);
    // An earlier runtime of the agent was archived long ago; the observer has moved on from it.
    f.db.prepare("INSERT INTO agent_runtime_recoveries VALUES('automatic-0','agent','room','generation','runtime-long-ago','resume','complete','{}',NULL,'2026-08-30T00:00:00Z','2026-08-30T00:00:00Z')").run();
    f.captureMessage();
    f.operation(1);
    await f.publisher.flush();
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0]!.summary.evidence_incomplete, false, "the message's own runtime was whole");

    // Now the message's own runtime is archived, and a successor starts a clean observer.
    if (gap === "with") f.db.exec("UPDATE execution_observers SET max_observed_sequence=last_source_sequence+5");
    const archived = JSON.stringify(f.db.prepare("SELECT * FROM execution_observers WHERE agent_id='agent'").get());
    f.db.prepare("INSERT INTO agent_runtime_recoveries VALUES('automatic-1','agent','room','generation','runtime','resume','complete','{}',?,'2026-08-31T00:00:02Z','2026-08-31T00:00:02Z')").run(archived);
    f.db.exec(`UPDATE execution_observers SET observer_epoch=observer_epoch+1;
      UPDATE execution_runtime_generations SET runtime_state='exited',control_state='lost',ended_at_ms=200;
      UPDATE runs SET state='lost',ended_at_ms=200`);
    f.capture.registerRuntime({ agentId: "agent", executionGenerationId: "next-generation", runtimeGenerationId: "next-runtime",
      provider: "codex", authorityMode: "typed", configRevision: 1, createdAtMs: 201 });
    f.capture.bindObserver({ agentId: "agent", subjectRuntimeGenerationId: "next-runtime", observerRuntimeGenerationId: "next-runtime",
      sourceId: "next-source", daemonGenerationId: "1", expectedEpoch: 2, boundAtMs: 201 });
    f.publisher.changed("agent");
    await f.publisher.flush();

    assert.equal(f.summary().summary.evidence_incomplete, true);
    assert.equal(f.sent.length, 2, "the room is told again");
    assert.equal(f.row().summary?.evidence_incomplete, true, "and holds what the record says");
  });
}

test("a message recorded after an agent's first ten thousand facts is published: the publisher reads the newest of them", async t => {
  const f = await fixture(t);
  f.captureMessage(1);
  await f.publisher.flush();
  assert.equal(f.sent.length, 1);

  // Weeks of work fill the record, and a recovery boundary lets the next runtime start a new window behind it.
  f.db.exec(`WITH RECURSIVE positions(value) AS (SELECT 1000001 UNION ALL SELECT value+1 FROM positions WHERE value<1010000)
    INSERT INTO execution_facts(fact_id,agent_id,execution_generation_id,runtime_generation_id,observer_execution_generation_id,observer_runtime_generation_id,observer_epoch,
      source_sequence,domain,kind,state,side_effects,observed_at_ms)
    SELECT 'filler-'||value,'agent','generation','runtime','generation','runtime',1,value,'control','state_changed','responsive','none',value FROM positions`);
  const archived = JSON.stringify(f.db.prepare("SELECT * FROM execution_observers WHERE agent_id='agent'").get());
  f.db.prepare("INSERT INTO agent_runtime_recoveries VALUES('automatic-1','agent','room','generation','runtime','resume','complete','{}',?,'2026-08-31T00:00:02Z','2026-08-31T00:00:02Z')").run(archived);
  f.db.exec(`UPDATE execution_observers SET observer_epoch=observer_epoch+1;
    UPDATE execution_runtime_generations SET runtime_state='exited',control_state='lost',ended_at_ms=200;
    UPDATE runs SET state='lost',ended_at_ms=200 WHERE state IN ('none','active')`);
  f.capture.registerRuntime({ agentId: "agent", executionGenerationId: "next-generation", runtimeGenerationId: "next-runtime",
    provider: "codex", authorityMode: "typed", configRevision: 1, createdAtMs: 201 });
  const next = f.capture.bindObserver({ agentId: "agent", subjectRuntimeGenerationId: "next-runtime", observerRuntimeGenerationId: "next-runtime",
    sourceId: "next-source", daemonGenerationId: "1", expectedEpoch: 2, boundAtMs: 201 });

  // The next message, on the next runtime: its facts come after all of those.
  f.publisher.observeNewSources(f.agent)?.(["msg_2"]);
  const attemptId = f.capture.trackMessage({ agentId: "agent", roomId: "room", sourceMessageId: "msg_2",
    executionGenerationId: "next-generation", workspaceId: "workspace", createdAtMs: 300 });
  const turn = { turnId: "turn-2", providerContinuationId: "conversation", providerTurnId: "native-2" };
  f.capture.trackNativeTurn({ agentId: "agent", roomId: "room", executionGenerationId: "next-generation", runtimeGenerationId: "next-runtime",
    attemptId, ...turn, createdAtMs: 300 });
  assert.equal(f.capture.ingest("next-source", next, parseExecutionFact({ factId: "later-1", agentId: "agent", executionGenerationId: "next-generation",
    runtimeGenerationId: "next-runtime", observerEpoch: next.epoch, sourceSequence: 1, observedAtMs: 301, ...turn,
    domain: "turn", kind: "state_changed", state: "active", sideEffects: "none" })).status, "accepted");
  f.publisher.changed("agent");
  await f.publisher.flush();
  assert.ok(f.sent.some(input => input.sourceMessageId === "msg_2"), "the newest message's activity reaches the room");
  assert.deepEqual(f.diagnostics, [], "and a record of more than ten thousand facts is not an error");
});

test("after a daemon restart, a message on a runtime past one window's worth is published as incomplete, never with fewer commands as complete", async t => {
  const f = await fixture(t);
  f.captureMessage(1);
  f.operation(1, { executionId: "a" });
  f.operation(1, { executionId: "a", kind: "completed", outcome: "succeeded" });
  const fill = (from: number, to: number, epoch = 1) => f.db.prepare(`WITH RECURSIVE positions(value) AS (SELECT ? UNION ALL SELECT value+1 FROM positions WHERE value<?)
    INSERT INTO execution_facts(fact_id,agent_id,execution_generation_id,runtime_generation_id,observer_execution_generation_id,observer_runtime_generation_id,observer_epoch,
      source_sequence,domain,kind,state,side_effects,observed_at_ms)
    SELECT 'filler-'||value,'agent','generation','runtime','generation','runtime',?,value,'control','state_changed','responsive','none',value FROM positions`).run(from, to, epoch);
  fill(4, 9_995);
  // A second command of the same long turn, after all of that.
  const columns = "agent_id,execution_generation_id,runtime_generation_id,observer_execution_generation_id,observer_runtime_generation_id,observer_epoch,native_event_id,turn_id,execution_id,domain,kind,state,operation,outcome,side_effects,output_bytes,exit_code,signal_number,observed_at_ms,turn_outcome,control_evidence";
  f.db.exec(`INSERT INTO execution_facts(fact_id,source_sequence,${columns})
    SELECT 'b-'||kind, 9994+source_sequence, ${columns.replace("execution_id", "'command-b'")} FROM execution_facts WHERE execution_id='a' ORDER BY sequence`);
  f.db.exec("UPDATE execution_observers SET last_source_sequence=9997,max_observed_sequence=9997");
  f.publisher.changed("agent");
  await f.publisher.flush();
  assert.deepEqual([f.row(1).summary!.operation_counts.succeeded, f.row(1).summary!.evidence_incomplete], [2, false]);

  // An earlier runtime of the agent is archived: its boundary starts a new window under this runtime, which records on.
  // Then an update restarts the daemon, whose publisher keeps nothing it staged.
  const archived = JSON.stringify(f.db.prepare("SELECT * FROM execution_observers WHERE agent_id='agent'").get());
  f.db.prepare("INSERT INTO agent_runtime_recoveries VALUES('automatic-0','agent','room','generation','runtime-long-ago','resume','complete','{}',?,'2026-08-31T00:00:02Z','2026-08-31T00:00:02Z')").run(archived);
  f.db.exec("UPDATE execution_observers SET observer_epoch=observer_epoch+1");
  fill(9_998, 10_020, 2);
  f.db.exec("UPDATE execution_observers SET last_source_sequence=10020,max_observed_sequence=10020");
  f.restart();
  f.publisher.changed("agent");
  await f.publisher.flush();
  const latest = f.row(1).summary!;
  assert.ok(latest.operation_counts.succeeded === 2 || latest.evidence_incomplete, `the room is not told a smaller count as complete: ${JSON.stringify(latest)}`);
  assert.equal(latest.evidence_incomplete, true);
  assert.equal(f.sent.at(-1)!.summary.evidence_incomplete, true, "and the room is told so");
});

test("a delivery that failed inside a gap is still published as failed after the daemon carried on past the gap", async t => {
  const f = await fixture(t);
  f.publisher.observeNewSources(f.agent)?.(["msg_1"]);
  f.db.prepare(`INSERT INTO inbox_items
    (inbox_item_id,agent_id,room_id,source_message_id,source_message_json,activation_json,fifo_sequence,state,attempt_count,
     action_id,reply_client_message_id,provider_turn_id,outcome,last_error,created_at,updated_at,acknowledged_at)
    VALUES ('inbox-1','agent','room','msg_1','{"id":"msg_1"}','{}',1,'acknowledged_failed',1,'action-1','reply-1','native-1',NULL,NULL,
      '2026-08-31T00:00:00Z','2026-08-31T00:00:01Z','2026-08-31T00:00:01Z')`).run();

  // The record is whole again: a replacement runtime has a clean observer.
  await f.publisher.flush();
  assert.equal(f.row(1).revision, 0, "a whole record derives nothing from a receipt");

  // It got there over a recovery boundary: the gap the message failed in is archived, not closed.
  const observer = f.db.prepare("SELECT * FROM execution_observers WHERE agent_id='agent'").get()!;
  f.db.prepare("INSERT INTO agent_runtime_recoveries VALUES('automatic-1','agent','room',?,?,'resume','complete','{}',?,?,?)")
    .run(String(observer.execution_generation_id), "runtime-before-the-boundary",
      JSON.stringify({ ...observer, max_observed_sequence: Number(observer.last_source_sequence) + 1 }), "2026-08-31T00:00:02Z", "2026-08-31T00:00:02Z");
  f.publisher.changed("agent");
  await f.publisher.flush();
  assert.equal(f.sent.find(input => input.sourceMessageId === "msg_1")?.summary.recorded_state, "failed");
  assert.equal(f.sent.find(input => input.sourceMessageId === "msg_1")?.summary.evidence_incomplete, true);
});

test("failed deliveries behind any number of answered ones are all published from their receipts, a few per pass", async t => {
  const f = await fixture(t);
  const receipt = (id: string, state: string) => f.db.prepare(`INSERT INTO inbox_items
    (inbox_item_id,agent_id,room_id,source_message_id,source_message_json,activation_json,fifo_sequence,state,attempt_count,
     action_id,reply_client_message_id,provider_turn_id,outcome,last_error,created_at,updated_at,acknowledged_at)
    VALUES (?,?,?,?,?,?,?,?,1,?,?,?,?,?,?,?,?)`).run(`inbox-${id}`, "agent", "room", `msg_${id}`,
    JSON.stringify({ id: `msg_${id}` }), "{}", Number(id), state, `action-${id}`, `reply-${id}`,
    `native-${id}`, null, null, "2026-08-31T00:00:00Z", "2026-08-31T00:00:01Z", "2026-08-31T00:00:01Z");
  // Ahead of six failed messages that capture never recorded sort six that
  // were answered, and four failed ones that capture did record.
  const answered = ["10", "11", "12", "13", "14", "15"];
  const captured = ["16", "17", "18", "19"];
  const failed = ["20", "21", "22", "23", "24", "25"];
  f.publisher.observeNewSources(f.agent)?.([...answered, ...captured, ...failed].map(id => `msg_${id}`));
  for (const id of answered) receipt(id, "acknowledged");
  for (const id of captured) {
    f.captureMessage(Number(id), false);
    f.fact(Number(id), { state: "terminal", turnOutcome: "failed" });
    receipt(id, "acknowledged_failed");
  }
  for (const id of failed) receipt(id, "acknowledged_failed");
  f.db.prepare("UPDATE execution_observers SET max_observed_sequence=last_source_sequence+1 WHERE agent_id='agent'").run();
  const published = () => f.sent.filter(input => input.summary.recorded_state === "failed").map(input => input.sourceMessageId).sort();
  const staged = () => failed.filter(id => f.row(Number(id)).revision === 1).map(id => `msg_${id}`);

  f.publisher.changed("agent");
  await f.publisher.flush();
  assert.deepEqual(staged(), ["msg_20", "msg_21", "msg_22", "msg_23"], "one pass stages a bounded few, and only failed ones");

  f.publisher.changed("agent");
  await f.publisher.flush();
  assert.deepEqual(staged(), failed.map(id => `msg_${id}`), "the next pass takes the rest: none waits behind the answered ones");
  // Sending is its own bounded step, shared with the captured summaries.
  for (let pass = 0; pass < 4 && published().length < failed.length; pass += 1) {
    f.publisher.changed("agent");
    await f.publisher.flush();
  }
  assert.deepEqual(published(), failed.map(id => `msg_${id}`), "and every one of them is published");
  assert.deepEqual(f.receipts.unstagedFailedReceipts("agent", 100), [], "nothing is left to stage");
  for (const id of answered) assert.equal(f.receipts.get("agent", "room", `msg_${id}`)?.revision, 0, `msg_${id} was answered`);
  for (const id of captured) assert.notEqual(f.row(Number(id)).attemptId, null, `msg_${id} keeps its captured evidence`);

  const sent = f.sent.length;
  f.publisher.changed("agent");
  await f.publisher.flush();
  assert.equal(f.sent.length, sent, "and nothing is published twice");
});

test("network retry survives restart and coalesces newer evidence into a stable revision", async t => {
  const f = await fixture(t); f.captureMessage();
  let now = Date.parse("2026-08-31T00:00:00Z");
  f.options.now = () => now;
  f.options.publish = async input => { f.sent.push(input); throw new Error("offline PRIVATE_ERROR"); };
  await f.publisher.flush();
  assert.equal(f.row().acknowledgedRevision, 0);
  const original = f.row(); f.restart();
  await f.publisher.flush();
  assert.equal(f.sent.length, 1, "durable retry backoff survives restart without hammering offline API");
  now = Date.parse("2026-08-31T00:00:30Z");
  await f.publisher.flush();
  assert.equal(f.sent[1].revision, original.revision); assert.equal(f.row().digest, original.digest);
  f.operation(1); f.operation(1, { kind: "completed", outcome: "failed" });
  await f.publisher.flush();
  assert.equal(f.sent.length, 2, "failed upload keeps backoff even if local evidence changes");
  assert.equal(f.row().revision, 2);
  now = Date.parse("2026-08-31T00:01:00Z");
  f.options.publish = async input => { f.sent.push(input); return "acknowledged"; };
  await f.publisher.flush();
  assert.equal(f.sent[2].revision, 2); assert.equal(f.row().acknowledgedRevision, 2);
  assert.doesNotMatch(JSON.stringify(f.diagnostics), /PRIVATE|offline/);
  const effectRows = f.db.prepare("SELECT payload, outcome, last_error FROM effects").all();
  assert.doesNotMatch(JSON.stringify(effectRows), /PRIVATE|offline/, "effects journal never retains secrets or raw provider errors");
});

test("late ACK cannot acknowledge a newer revision; a clear stops the whole identity across restart", async t => {
  for (const result of ["acknowledged", "cleared", "conflict"] as const) await t.test(result, async t => {
    const f = await fixture(t); f.captureMessage();
    f.options.publish = async input => {
      f.sent.push(input);
      f.operation(1);
      f.receipts.stage(f.row(), f.summary());
      return result;
    };
    await f.publisher.flush();
    assert.equal(f.row().revision, 2); assert.equal(f.row().acknowledgedRevision, 0);
    assert.equal(f.row().state, result === "acknowledged" ? "open" : result);
    if (result === "acknowledged") {
      f.options.publish = async input => { f.sent.push(input); return "acknowledged"; };
      await f.publisher.flush(); assert.equal(f.row().acknowledgedRevision, 2);
    } else {
      if (result === "cleared") assert.equal(f.row().summary, null);
      assert.throws(() => f.receipts.stage(f.row(), f.summary()));
      f.restart(); await f.publisher.flush(); assert.equal(f.sent.length, 1);
    }
  });
});

test("staging retries a missed terminal hint after temporary storage failure without another hint", async t => {
  const f = await fixture(t); f.captureMessage();
  const prepare = DatabaseSync.prototype.prepare;
  let failed = false;
  const mock = t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, sql: string) {
    if (!failed && sql.includes("SELECT f.sequence,f.runtime_generation_id")) { failed = true; throw new Error("database is locked"); }
    return prepare.call(this, sql);
  });
  await f.publisher.flush(); assert.equal(failed, true); assert.equal(f.row().revision, 0);
  mock.mock.restore();
  await f.publisher.flush(); assert.equal(f.row().acknowledgedRevision, 1);
  f.operation(1);
  const summary = t.mock.method(ExecutionShadowStore.prototype, "roomWorkSummary", () => ({ availability: "unavailable" as const }));
  await f.publisher.flush(); assert.equal(f.row().revision, 1);
  summary.mock.restore(); f.options.now = () => Date.parse("2026-08-31T00:01:00Z");
  await f.publisher.flush(); assert.equal(f.row().acknowledgedRevision, 2);
});

test("cold catch-up projects and sends at most four sources per pass without starving failed sources", async t => {
  const f = await fixture(t);
  for (let id = 1; id <= 9; id++) { f.captureMessage(id); f.fact(id, { state: "terminal", turnOutcome: "completed" }); }
  let projections = 0;
  const original = ExecutionShadowStore.prototype.roomWorkSummary;
  t.mock.method(ExecutionShadowStore.prototype, "roomWorkSummary", function(this: ExecutionShadowStore, ...args: Parameters<typeof original>) {
    projections++; return original.apply(this, args);
  });
  f.options.publish = async input => { f.sent.push(input); throw new Error("offline"); };
  await f.publisher.flush(); assert.equal(projections, 4); assert.equal(f.sent.length, 4);
  await f.publisher.flush(); assert.equal(projections, 8); assert.equal(f.sent.length, 8);
  await f.publisher.flush(); assert.equal(projections, 9); assert.equal(f.sent.length, 9);
  assert.equal(new Set(f.sent.map(input => input.sourceMessageId)).size, 9);
  await f.publisher.flush(); assert.equal(projections, 9); assert.equal(f.sent.length, 9);
});

test("missing authority, room move, expiry and worker replacement never borrow operational recovery", async t => {
  const f = await fixture(t); f.captureMessage();
  f.custody.installHostGrant({ ...f.grant, roomId: "moved" });
  await f.publisher.flush(); assert.equal(f.sent.length, 0);
  f.custody.installHostGrant({ ...f.grant, expiresAt: "2020-01-01" });
  await f.publisher.flush(); assert.equal(f.sent.length, 0);
  f.custody.installHostGrant(f.grant);
  let assertions = 0;
  f.options.assertCurrent = async () => {
    // This pass needs no re-projection: assertion1 is scan admission and
    // assertion2 is immediately before send, after worker snapshot capture.
    if (++assertions === 2) {
      f.custody.installWorkerAuthorization({ ...f.worker, agentSessionId: "successor", agentSession: { ...f.worker.agentSession!, session_id: "successor" } });
    }
  };
  await f.publisher.flush(); assert.equal(f.sent.length, 0, "same grant does not authorize stale worker dispatch after an await");
  f.options.assertCurrent = async () => {};
  await f.publisher.flush(); assert.equal(f.sent.length, 1); assert.equal(f.sent[0].sessionId, "successor");
  assert.equal(f.row().sourceSessionId, "session", "authorized successor does not rewrite source provenance");
});

test("close aborts optional HTTP and ignores late receipts without a shutdown upload", async t => {
  const f = await fixture(t); f.captureMessage();
  let release!: (result: RoomWorkPublishResult) => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  f.options.publish = async input => { f.sent.push(input); started(); return new Promise(resolve => { release = resolve; }); };
  const pending = f.publisher.flush(); await ready;
  f.publisher.close(); assert.equal(f.sent[0].signal.aborted, true);
  release("acknowledged"); await pending;
  assert.equal(f.row().acknowledgedRevision, 0);
  await f.publisher.flush(); assert.equal(f.sent.length, 1);
});

test("capture hints expedite an existing retry timer and singleton loss never dispatches", async t => {
  const f = await fixture(t, "codex", { realTimers: true }); f.captureMessage(); f.restart(); await f.publisher.flush();
  const delays: number[] = [];
  const realTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args: Parameters<typeof setTimeout>) => { delays.push(args[1] ?? 0); return realTimeout(...args); });
  f.publisher.changed("agent");
  assert.deepEqual(delays, [1000], "new evidence replaces the30s retry wake with a1s coalescing wake");
  f.operation(1); f.options.assertCurrent = async () => { throw new Error("stale singleton"); };
  await f.publisher.flush(); assert.equal(f.sent.length, 1); assert.equal(f.row().revision, 1);
});

test("settled delivery hints publish promptly without accelerating ordinary progress", async t => {
  const f = await fixture(t, "codex", { realTimers: true }); const attempt = f.captureMessage(); f.restart(); await f.publisher.flush();
  const timers: Array<{ delay: number; fire: () => void; timer: ReturnType<typeof setTimeout> }> = [];
  const realTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback: () => void, delay: number) => {
    const timer = realTimeout(callback, 60_000); timers.push({ delay, fire: callback, timer }); return timer;
  });
  f.publisher.changed("agent");
  assert.deepEqual(timers.map(timer => timer.delay), [1000]);
  f.db.prepare("UPDATE execution_message_attempts SET state='cleanly_concluded',conclusion='acknowledged_no_reply',settled_at_ms=1000 WHERE attempt_id=?").run(attempt);
  f.publisher.settled("agent");
  assert.deepEqual(timers.map(timer => timer.delay), [1000, 0]);
  clearTimeout(timers[1].timer); timers[1].fire();
  for (let i = 0; i < 30 && f.row().acknowledgedRevision < 2; i++) await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.row().acknowledgedRevision, 2);
  assert.equal(f.sent[1].summary.recorded_state, "completed_no_reply");
  assert.equal(timers.at(-1)!.delay, 1000, "normal recovery sweep keeps its batching interval");
});

test("a settled hint survives its timer firing during an existing upload", async t => {
  const f = await fixture(t, "codex", { realTimers: true }); const attempt = f.captureMessage(); f.restart();
  let release!: (result: RoomWorkPublishResult) => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  f.options.publish = async input => { f.sent.push(input); started(); return new Promise(resolve => { release = resolve; }); };
  const uploading = f.publisher.flush(); await ready;
  const timers: Array<{ delay: number; fire: () => void; timer: ReturnType<typeof setTimeout> }> = [];
  const realTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback: () => void, delay: number) => {
    const timer = realTimeout(callback, 60_000); timers.push({ delay, fire: callback, timer }); return timer;
  });
  f.db.prepare("UPDATE execution_message_attempts SET state='cleanly_concluded',conclusion='acknowledged_no_reply',settled_at_ms=1000 WHERE attempt_id=?").run(attempt);
  f.publisher.settled("agent");
  clearTimeout(timers[0].timer); timers[0].fire();
  release("acknowledged"); await uploading;
  assert.deepEqual(timers.map(timer => timer.delay), [0, 0], "the busy flush preserves an immediate next wake");
  f.options.publish = async input => { f.sent.push(input); return "acknowledged"; };
  clearTimeout(timers[1].timer); timers[1].fire();
  for (let i = 0; i < 30 && f.row().acknowledgedRevision < 2; i++) await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.row().acknowledgedRevision, 2);
  assert.equal(f.sent[1].summary.recorded_state, "completed_no_reply");
});

for (const provider of ["codex", "claude-code"] as const) {
  test(`${provider} completed silence is published ahead of the same agent's history after restart`, async t => {
    const f = await fixture(t, provider);
    for (let id = 1; id <= 12; id++) {
      const oldAttempt = f.captureMessage(id);
      f.fact(id, { state: "terminal", turnOutcome: "completed" });
      f.db.prepare("UPDATE execution_message_attempts SET state='cleanly_concluded',conclusion='acknowledged_no_reply',settled_at_ms=1000 WHERE attempt_id=?").run(oldAttempt);
      f.receipts.stage(f.row(id), f.summary(id));
      f.receipts.acknowledge(f.row(id));
    }
    const attempt = f.captureMessage(99);
    // The server already knows the live turn is active. Older records still
    // need recovery work, as on a busy Room with many prior thread messages.
    f.receipts.stage(f.row(99), f.summary(99));
    f.receipts.acknowledge(f.row(99));
    f.restart();
    f.db.prepare("UPDATE execution_message_attempts SET state='cleanly_concluded',conclusion='acknowledged_no_reply',settled_at_ms=1000 WHERE attempt_id=?").run(attempt);
    f.publisher.settled("agent");
    await f.publisher.flush();
    assert.equal(f.sent[0]?.sourceMessageId, "msg_99", "completed silence must not sit behind older records of the same agent");
    assert.equal(f.sent[0]?.summary.recorded_state, "completed_no_reply");
    assert.equal(f.row(99).acknowledgedRevision, 2);
    assert.equal(f.sent.length, 1, "unchanged historical evidence does not get re-uploaded");
  });
}

test("completion reserves one bounded upload slot without skipping retry backoff or starving older progress", async t => {
  const f = await fixture(t);
  let now = Date.parse("2026-08-31T00:00:00Z"); f.options.now = () => now;
  for (let id = 1; id <= 8; id++) {
    f.captureMessage(id);
    f.fact(id, { state: "terminal", turnOutcome: "completed" });
    // A native terminal alone does not authorize delivery completion.
    f.receipts.stage(f.row(id), f.summary(id));
  }
  const attempt = f.captureMessage(99);
  f.db.prepare("UPDATE execution_message_attempts SET state='cleanly_concluded',conclusion='acknowledged_no_reply',settled_at_ms=1000 WHERE attempt_id=?").run(attempt);
  f.receipts.stage(f.row(99), f.summary(99));
  f.restart();
  f.options.publish = async input => {
    f.sent.push(input);
    if (input.sourceMessageId === "msg_99") throw new Error("temporary offline");
    return "acknowledged";
  };
  f.publisher.settled("agent"); await f.publisher.flush();
  assert.deepEqual(f.sent.map(item => item.sourceMessageId), ["msg_99", "msg_1", "msg_2", "msg_3"]);
  assert.equal(f.row(99).acknowledgedRevision, 0);
  await f.publisher.flush();
  assert.deepEqual(f.sent.slice(4).map(item => item.sourceMessageId), ["msg_4", "msg_5", "msg_6", "msg_7"]);
  assert.equal(f.sent.filter(item => item.sourceMessageId === "msg_99").length, 1, "a completion hint does not waive failed-publication backoff");
  now += 30_000;
  f.options.publish = async input => { f.sent.push(input); return "acknowledged"; };
  await f.publisher.flush();
  assert.deepEqual(f.sent.slice(8).map(item => item.sourceMessageId), ["msg_99", "msg_8"]);
  assert.equal(f.row(99).acknowledgedRevision, 1);
});

test("settled hints retain bounded retries when authority fails before consumption", async t => {
  const f = await fixture(t, "codex", { realTimers: true }); f.captureMessage(); f.restart();
  const timers: Array<{ delay: number; fire: () => void; timer: ReturnType<typeof setTimeout> }> = [];
  const cleared = new Set<ReturnType<typeof setTimeout>>();
  const realTimeout = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  t.mock.method(globalThis, "setTimeout", (callback: () => void, delay: number) => {
    const timer = realTimeout(callback, 60_000); timers.push({ delay, fire: callback, timer }); return timer;
  });
  t.mock.method(globalThis, "clearTimeout", (timer: ReturnType<typeof setTimeout>) => {
    cleared.add(timer); realClear(timer);
  });
  f.options.assertCurrent = async () => {
    f.publisher.settled("agent"); // A fresh hint can arrive while the pass awaits authority.
    throw new Error("singleton lost");
  };
  f.publisher.settled("agent");
  clearTimeout(timers[0].timer); timers[0].fire();
  for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(timers.map(timer => timer.delay), [0, 0, 30_000]);
  assert.ok(cleared.has(timers[1].timer), "the failure replaces the in-flight immediate wake");
  assert.equal(f.sent.length, 0);
  clearTimeout(timers[2].timer); timers[2].fire();
  for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(timers.at(-1)!.delay, 30_000, "persistent loss never creates an immediate retry loop");
  f.options.assertCurrent = async () => {};
  await f.publisher.flush();
  assert.equal(f.sent.length, 1, "the retained hint is recoverable when authority returns");
});

for (const provider of ["codex", "claude-code"] as const) {
  test(`${provider} no-reply completion bypasses historical agents in the recovery sweep`, async t => {
    const f = await fixture(t, provider);
    const attempt = f.captureMessage();
    await f.publisher.flush();
    assert.equal(f.sent[0].summary.recorded_state, "active");
    // Model a desktop with old Room participants on both sides of this agent.
    for (let id = 0; id < 14; id++) {
      f.receipts.pin({ ...f.row(), agentId: `${id < 7 ? "aaa" : "zzz"}-${id}` }, ["msg_1"]);
    }
    f.restart();
    await f.publisher.flush(); // Recovery cursor is now on aaa-0.
    f.db.prepare("UPDATE execution_message_attempts SET state='cleanly_concluded',conclusion='acknowledged_no_reply',settled_at_ms=1000 WHERE attempt_id=?").run(attempt);
    f.publisher.changed("agent");
    f.publisher.changed("agent"); // Native capture/workspace hints coalesce.
    await f.publisher.flush();
    assert.equal(f.sent.length, 2, "the very next pass publishes the changed agent, not aaa-1");
    assert.equal(f.sent[1].summary.recorded_state, "completed_no_reply");
    assert.equal(f.row().acknowledgedRevision, 2);
    await f.publisher.flush();
    assert.equal(f.sent.length, 2, "duplicate hints do not repeat the publication");
  });
}

test("live hints preserve recovery progress and a hint arriving during upload", async t => {
  const f = await fixture(t);
  const attempt = f.captureMessage();
  const oldId = "aaa-old-agent";
  const oldOrigin = { ...f.row(), agentId: oldId, agentKey: "owner/old-agent", agentInstanceId: `daemon:${oldId}` };
  f.receipts.pin(oldOrigin, ["msg_1"]);
  const oldRecord = f.receipts.get(oldId, "room", "msg_1")!;
  f.capture.registerRuntime({ agentId: oldId, executionGenerationId: "old-generation", runtimeGenerationId: "old-runtime",
    provider: "codex", authorityMode: "typed", configRevision: 1, createdAtMs: 100 });
  const oldAttempt = f.capture.trackMessage({ agentId: oldId, roomId: "room", sourceMessageId: "msg_1",
    executionGenerationId: "old-generation", workspaceId: "old-workspace", createdAtMs: 100 });
  f.receipts.stage(oldRecord, { ...f.summary(), attemptId: oldAttempt });
  f.custody.installHostGrant({ ...f.grant, entryId: oldId, agentKey: oldOrigin.agentKey });
  f.custody.installWorkerAuthorization({ ...f.worker, entryId: oldId, agentKey: oldOrigin.agentKey,
    agentSession: { ...f.worker.agentSession!, agent_key: oldOrigin.agentKey, agent_instance_id: oldOrigin.agentInstanceId } });
  f.options.publish = async input => {
    f.sent.push(input);
    if (input.agentKey === "owner/agent" && input.revision === 1) {
      f.db.prepare("UPDATE execution_message_attempts SET state='cleanly_concluded',conclusion='acknowledged_no_reply',settled_at_ms=1000 WHERE attempt_id=?").run(attempt);
      f.publisher.changed("agent");
    }
    return "acknowledged";
  };
  await f.publisher.flush();
  assert.equal(f.sent[0].agentKey, "owner/agent", "live hint is first");
  await f.publisher.flush();
  assert.equal(f.sent[1].agentKey, "owner/old-agent", "recovery is not starved by another live hint");
  await f.publisher.flush();
  assert.equal(f.sent[2].summary.recorded_state, "completed_no_reply", "the in-flight hint survives the recovery pass");
  assert.equal(f.sent[2].agentKey, "owner/agent");
});

test("a hint timer firing during an upload remains pending until a new flush can run", async t => {
  const f = await fixture(t, "codex", { realTimers: true }); f.captureMessage(); f.restart();
  let release!: (result: RoomWorkPublishResult) => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  f.options.publish = async input => { f.sent.push(input); started(); return new Promise(resolve => { release = resolve; }); };
  const uploading = f.publisher.flush(); await ready;
  const timers: Array<{ delay: number; fire: () => void; timer: ReturnType<typeof setTimeout> }> = [];
  const realTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback: () => void, delay: number) => {
    // Fired by hand only, like the tests above: a real 1 s wake could otherwise run its own pass before the last flush().
    const timer = realTimeout(callback, 60_000); timers.push({ delay, fire: callback, timer }); return timer;
  });
  f.operation(1);
  assert.equal(timers.length, 1); clearTimeout(timers[0].timer); timers[0].fire();
  release("acknowledged"); await uploading;
  assert.deepEqual(timers.map(timer => timer.delay), [1000, 1000], "busy flush cannot consume the only wake for newly captured evidence");
  f.options.publish = async input => { f.sent.push(input); return "acknowledged"; };
  await f.publisher.flush(); assert.equal(f.sent.length, 2); assert.equal(f.row().acknowledgedRevision, 2);
});

test("HTTP publication validates exact receipts, both clear responses, and never follows redirects", async t => {
  const f = await fixture(t); f.captureMessage(); await f.publisher.flush();
  const input = f.sent[0];
  const work = { attempt_id: "28f3e612-1e11-45df-93cf-6789ccbdd814", room_id: input.roomId,
    source_message_id: input.sourceMessageId, agent_key: input.agentKey, revision: input.revision, summary: input.summary };
  let response: unknown = { status: "created", work }; let status = 201;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://letagents.test/supervisor-host-grants/grant/worker-sessions/session/agent-work");
    assert.equal(init.redirect, "error"); assert.equal(init.method, "POST"); assert.ok(init.signal);
    assert.deepEqual(JSON.parse(String(init.body)), { generation: 1, room_id: "room", source_message_id: "msg_1", revision: 1, summary: input.summary });
    assert.equal((init.headers as Record<string, string>).authorization, "Bearer PRIVATE_HOST_BEARER");
    assert.equal((init.headers as Record<string, string>)["x-letagents-supervisor-generation"], "1");
    assert.doesNotMatch(String(init.body), /PRIVATE|sourceSession|workspace|native|outputBytes/);
    return new Response(JSON.stringify(response), { status });
  });
  assert.equal(await publishRoomWork(input), "acknowledged");
  response = { status: "replayed", work: { ...work, summary: { version: 1, availability: "cleared" } } }; status = 200;
  assert.equal(await publishRoomWork(input), "cleared");
  status = 409;
  for (const [code, expected] of [["payload_cleared", "cleared"], ["revision_conflict", "conflict"], ["publisher_conflict", "conflict"]]) {
    response = { code }; assert.equal(await publishRoomWork(input), expected);
  }
  response = { code: "stale_generation" }; await assert.rejects(publishRoomWork(input), /HTTP409|HTTP 409/);
  status = 200;
  for (const bad of [{ ...work, revision: 2 }, { ...work, source_message_id: "msg_2" }, { ...work, attempt_id: "private-native-handle" },
    { ...work, summary: { ...input.summary, command: "PRIVATE" } }]) {
    response = { status: "updated", work: bad }; await assert.rejects(publishRoomWork(input), /different/);
  }
});

for (const provider of ["codex", "claude-code", "cursor", "open-model", "antigravity"] as const) {
  test(`${provider} settles unchanged work without a workspace publication across restart`, async t => {
    const f = await fixture(t, provider);
    f.options.workspaceLocation = async () => f.location;
    // Earlier work must not be attributed to this read-only turn.
    await writeFile(join(f.location.path, 'app.ts'), 'previous turn\n');
    f.publisher.observeNewSources(f.agent)?.(['msg_1']);
    const baseline = await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
    assert.ok(baseline);
    const attemptId = f.captureMessage();
    f.fact(1, { state: 'terminal', turnOutcome: 'completed' });
    f.db.prepare("UPDATE execution_message_attempts SET state='cleanly_concluded',conclusion='acknowledged_no_reply',settled_at_ms=1000 WHERE attempt_id=?").run(attemptId);
    await f.publisher.captureWorkspace(f.agent, 'msg_1', 'inbox-1', null, baseline);
    await f.publisher.flush();
    const settled = JSON.parse(String(f.db.prepare('SELECT settled_json FROM room_workspace_captures').get()!.settled_json));
    assert.equal(settled.contribution.changes.state, 'ready');
    assert.deepEqual(settled.contribution.changes.files, []);
    assert.equal(settled.workspace.files.length, 1, 'cumulative prior work is retained locally');
    assert.equal(f.row().summary?.recorded_state, 'completed_no_reply');
    assert.equal(f.row().summary?.version, 1, 'execution receipt has no workspace artifact');
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM room_workspace_reviews').get()!.n, 0);
    const sent = f.sent.length;
    f.options.workspaceLocation = async () => { throw new Error('No recapture for a settled no-op'); };
    f.restart();
    await f.publisher.flush(); await f.publisher.flush();
    await f.publisher.captureWorkspace(f.agent, 'msg_1', 'inbox-1', null, baseline);
    assert.equal(f.sent.length, sent, 'no retry publication or workspace upload after restart');
    assert.equal(f.row().revision, f.row().acknowledgedRevision);
  });

  // Intermittent on the Windows runner (1 of 4 runs: one capture instead of three); the publisher is daemon-only.
  test(`${provider} publishes workspace review after a no-reply turn through the shared path`, async t => {
    const f = await fixture(t, provider);
    const reads: string[] = [];
    f.options.workspaceLocation = async workAttemptId => { reads.push(workAttemptId); return f.location; };
    f.publisher.observeNewSources(f.agent)?.(['msg_1']);
    const baseline = await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
    reads.length = 0;
    await writeFile(join(f.location.path, 'app.ts'), 'new work\n');
    const attemptId = f.captureMessage();
    await f.publisher.flush();
    assert.equal(reads.length, 0, "source changes are captured at completion, not on every stream delta");
    f.fact(1, { state: "terminal", turnOutcome: "completed" });
    await f.publisher.captureWorkspace(f.agent, "msg_1", "inbox-1", null, baseline);
    f.db.prepare("UPDATE execution_message_attempts SET state='cleanly_concluded',conclusion='acknowledged_no_reply',settled_at_ms=1000 WHERE attempt_id=?").run(attemptId);
    f.publisher.changed("agent"); await f.publisher.flush();
    assert.deepEqual(reads, ["workspace"]);
    assert.equal(f.sent.at(-1)?.summary.version, 3);
    const saved = f.sent.at(-1)!.summary;
    assert.match(saved.workspace!.patch, /\+new work/);
    assert.match(saved.contribution!.changes.patch, /-original\n\+new work/);
    f.options.workspaceLocation = async () => { throw new Error("Later workspace contents must not replace the captured turn"); };
    f.restart(); await f.publisher.flush();
    assert.deepEqual(f.row().summary?.workspace, saved.workspace, "the review snapshot survives daemon restart");
  });
}

test('unavailable capture retains uncertainty without publishing an empty workspace review', async t => {
  const f = await fixture(t);
  f.options.workspaceLocation = async () => ({ path: join(f.location.path, 'absent'), revision: null });
  f.publisher.observeNewSources(f.agent)?.(['msg_1']);
  const baseline = await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
  assert.equal(baseline, null);
  f.captureMessage();
  f.fact(1, { state: 'terminal', turnOutcome: 'completed' });
  await f.publisher.captureWorkspace(f.agent, 'msg_1', 'inbox-1', null, baseline);
  await f.publisher.flush();
  const settled = JSON.parse(String(f.db.prepare('SELECT settled_json FROM room_workspace_captures').get()!.settled_json));
  assert.equal(settled.workspace.state, 'unavailable');
  assert.equal(settled.contribution.changes.state, 'unavailable', 'unavailable is not an unchanged snapshot');
  assert.equal(f.row().summary?.version, 1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM room_workspace_reviews').get()!.n, 0);
  const sent = f.sent.length;
  f.restart(); await f.publisher.flush(); await f.publisher.flush();
  assert.equal(f.sent.length, sent);
});

for (const change of ['binary', 'rename', 'mode', 'empty deletion'] as const) {
  // Windows has no executable bit: chmod cannot change what Git sees (core.fileMode=false keeps HEAD's mode).
  // The other three changes cover a zero-line review there.
  test(`${change} with zero textual line totals still publishes a review`, { skip: change === 'mode' && process.platform === 'win32' && 'Windows has no executable bit' }, async t => {
    const f = await fixture(t);
    f.options.workspaceLocation = async () => f.location;
    if (change === 'empty deletion') await writeFile(join(f.location.path, 'empty.txt'), '');
    f.publisher.observeNewSources(f.agent)?.(['msg_1']);
    const baseline = await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
    assert.ok(baseline);
    if (change === 'binary') await writeFile(join(f.location.path, 'image.bin'), Buffer.from([0, 1, 2]));
    if (change === 'rename') await rename(join(f.location.path, 'app.ts'), join(f.location.path, 'renamed.ts'));
    if (change === 'mode') await chmod(join(f.location.path, 'app.ts'), 0o755);
    if (change === 'empty deletion') await rm(join(f.location.path, 'empty.txt'));
    f.captureMessage(); f.fact(1, { state: 'terminal', turnOutcome: 'completed' });
    await f.publisher.captureWorkspace(f.agent, 'msg_1', 'inbox-1', null, baseline);
    await f.publisher.flush();
    assert.equal(f.row().summary?.version, 3);
    const changes = f.row().summary!.contribution!.changes;
    assert.equal(changes.state, 'ready');
    assert.equal(changes.additions + changes.deletions, 0);
    assert.equal(changes.files.length, 1);
    assert.ok(f.sent.at(-1)?.reviewPage);
  });
}

/** A bare remote with a `staging` branch, a teammate who lands files on it, and clones for the agent. */
async function remoteFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'publisher-base-update-'));
  t.after(() => removeTestDirectory(root));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const remote = join(root, 'remote.git'), team = join(root, 'team');
  git(root, 'init', '-q', '--bare', '-b', 'staging', remote);
  git(root, 'clone', '-q', remote, team); git(team, 'checkout', '-q', '-B', 'staging');
  // What a teammate landed is an hour old: a commit as new as the turn is not taken for its base while the remote has not answered.
  const landed = { ...env, GIT_COMMITTER_DATE: `${Math.floor(Date.now() / 1000) - 3_600} +0000` };
  const land = async (name: string, clone = team) => { await writeFile(join(clone, name), `${name}\n`); git(clone, 'add', '-A'); execFileSync('git', ['commit', '-qm', name], { cwd: clone, env: landed }); git(clone, 'push', '-q', 'origin', 'HEAD:staging'); };
  await land('app.ts');
  const revision = git(team, 'rev-parse', 'HEAD');
  const clone = (name: string, from = remote) => { git(root, 'clone', '-q', from, join(root, name)); return join(root, name); };
  return { root, git, remote, team, land, revision, clone };
}

test('a base branch update during a turn is not published as the agent\'s contribution', async t => {
  const f = await fixture(t);
  const { git, remote, team, land, revision, clone } = await remoteFixture(t);
  const workspace = clone('agent');
  git(workspace, 'checkout', '-q', '-b', 'fix/own', 'origin/staging');
  // The daemon recorded `remote` when it provisioned the workspace.
  f.options.workspaceLocation = async () => ({ path: workspace, revision, remote });
  // Each turn here begins ten minutes after the one before, so each asks the remote anew.
  let clock = Date.parse('2026-08-31T00:00:00Z');
  f.options.now = () => clock;
  const settled = (id: number) => JSON.parse(String(f.db.prepare('SELECT settled_json FROM room_workspace_captures WHERE source_message_id=?').get(`msg_${id}`)!.settled_json));
  const paths = (changes: { files: Array<{ path: string }> }) => changes.files.map(file => file.path).sort();

  // Another session lands on staging. Turn 1 only merges it.
  await land('theirs-1.ts'); await land('theirs-2.ts');
  f.publisher.observeNewSources(f.agent)?.(['msg_1']);
  const first = await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
  assert.ok(first);
  git(workspace, 'fetch', '-q', 'origin'); git(workspace, 'merge', '-q', '--no-edit', 'origin/staging');
  f.captureMessage(1); f.fact(1, { state: 'terminal', turnOutcome: 'completed' });
  await f.publisher.captureWorkspace(f.agent, 'msg_1', 'inbox-1', null, first);
  await f.publisher.flush();
  assert.equal(settled(1).contribution.changes.state, 'ready');
  assert.deepEqual(settled(1).contribution.changes.files, []);
  assert.deepEqual(paths(settled(1).workspace), ['theirs-1.ts', 'theirs-2.ts'], 'changes since the workspace started stay the plain comparison');
  assert.equal(f.row(1).summary?.version, 1, 'a base update alone has no workspace artifact');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM room_workspace_reviews').get()!.n, 0);

  // Turn 2 takes in what landed before it, commits its own change, pushes, and then moves
  // its own remote-tracking refs. A teammate lands during the turn; that work is counted.
  await land('theirs-3.ts');
  clock += 10 * 60_000;
  f.publisher.observeNewSources(f.agent)?.(['msg_2']);
  const second = await f.publisher.beginWorkspace(f.agent, 'msg_2', 'inbox-2');
  assert.ok(second);
  git(workspace, 'fetch', '-q', 'origin'); git(workspace, 'merge', '-q', '--no-edit', 'origin/staging');
  await land('during.ts');
  git(workspace, 'fetch', '-q', 'origin'); git(workspace, 'merge', '-q', '--no-edit', 'origin/staging');
  await writeFile(join(workspace, 'app.ts'), 'app.ts\nown line\n');
  git(workspace, 'add', '-A'); git(workspace, 'commit', '-qm', 'own'); git(workspace, 'push', '-q', '-u', 'origin', 'fix/own');
  git(workspace, 'update-ref', 'refs/remotes/origin/staging', 'HEAD');
  f.captureMessage(2); f.fact(2, { state: 'terminal', turnOutcome: 'completed' });
  await f.publisher.captureWorkspace(f.agent, 'msg_2', 'inbox-2', 'Added a line', second);
  await f.publisher.flush();
  const published = f.sent.filter(sent => sent.sourceMessageId === 'msg_2').at(-1)!;
  assert.equal(published.summary.version, 3);
  assert.deepEqual(published.summary.contribution!.changes.files.map(file => [file.path, file.additions, file.deletions]), [['app.ts', 1, 0], ['during.ts', 1, 0]]);
  assert.doesNotMatch(published.summary.contribution!.changes.patch, /theirs/);
  assert.deepEqual(paths(published.summary.workspace!), ['app.ts', 'during.ts', 'theirs-1.ts', 'theirs-2.ts', 'theirs-3.ts']);
  assert.ok(published.reviewPage);

  // After a daemon restart nothing is known about the start of an open turn: the plain comparison.
  await land('theirs-4.ts');
  clock += 10 * 60_000;
  f.publisher.observeNewSources(f.agent)?.(['msg_3']);
  const third = await f.publisher.beginWorkspace(f.agent, 'msg_3', 'inbox-3');
  f.restart();
  git(workspace, 'fetch', '-q', 'origin'); git(workspace, 'merge', '-q', '--no-edit', 'origin/staging');
  f.captureMessage(3); f.fact(3, { state: 'terminal', turnOutcome: 'completed' });
  await f.publisher.captureWorkspace(f.agent, 'msg_3', 'inbox-3', null, third);
  assert.deepEqual(paths(settled(3).contribution.changes), ['theirs-4.ts']);

  // A workspace without a recorded remote is compared plainly, whatever its repository configures.
  await land('theirs-5.ts');
  f.options.workspaceLocation = async () => ({ path: workspace, revision });
  f.publisher.observeNewSources(f.agent)?.(['msg_4']);
  const fourth = await f.publisher.beginWorkspace(f.agent, 'msg_4', 'inbox-4');
  git(workspace, 'fetch', '-q', 'origin'); git(workspace, 'merge', '-q', '--no-edit', 'origin/staging');
  f.captureMessage(4); f.fact(4, { state: 'terminal', turnOutcome: 'completed' });
  await f.publisher.captureWorkspace(f.agent, 'msg_4', 'inbox-4', null, fourth);
  assert.deepEqual(paths(settled(4).contribution.changes), ['theirs-5.ts']);
});

test('the daemon asks the remote it recorded, not a repository that the workspace\'s configuration leads to', async t => {
  const f = await fixture(t);
  const { root, git, remote, land, revision, clone } = await remoteFixture(t);
  await land('theirs.ts');
  // The agent needs no push rights for this: a repository of its own on this machine,
  // with staging and one commit of the agent on top of it.
  const own = join(root, 'own.git');
  git(root, 'clone', '-q', '--bare', remote, own);
  await land('smuggled.ts', clone('builder', own));
  const redirects: Array<[string, (workspace: string) => string]> = [
    ['second-remote', workspace => { git(workspace, 'remote', 'add', 'mine', own); return 'mine'; }],
    ['origin-moved', workspace => { git(workspace, 'remote', 'set-url', 'origin', own); return 'origin'; }],
    ['rewrite', workspace => { git(workspace, 'config', `url.${own}.insteadOf`, remote); return 'origin'; }],
  ];
  for (const [index, [name, redirect]] of redirects.entries()) {
    const workspace = clone(name);
    git(workspace, 'reset', '-q', '--hard', revision);
    const from = redirect(workspace);
    f.options.workspaceLocation = async () => ({ path: workspace, revision, remote });
    const id = index + 1;
    f.publisher.observeNewSources(f.agent)?.([`msg_${id}`]);
    const baseline = await f.publisher.beginWorkspace(f.agent, `msg_${id}`, `inbox-${id}`);
    assert.ok(baseline);
    git(workspace, 'fetch', '-q', from); git(workspace, 'merge', '-q', '--no-edit', `${from}/staging`);
    f.captureMessage(id); f.fact(id, { state: 'terminal', turnOutcome: 'completed' });
    await f.publisher.captureWorkspace(f.agent, `msg_${id}`, `inbox-${id}`, null, baseline);
    const changes = JSON.parse(String(f.db.prepare('SELECT settled_json FROM room_workspace_captures WHERE source_message_id=?').get(`msg_${id}`)!.settled_json)).contribution.changes;
    assert.deepEqual(changes.files.map((file: { path: string }) => file.path), ['smuggled.ts'], `${name}: what landed on the real remote is the base; the agent's commit is on the card`);
  }
});

test('an answer serves the turns of the next minute only: a base that landed after it is counted, and a later turn asks anew', async t => {
  const f = await fixture(t);
  const { git, remote, land, revision, clone } = await remoteFixture(t);
  let clock = Date.parse('2026-08-31T12:00:00Z');
  f.options.now = () => clock;
  const asked: Array<Promise<string[] | null>> = [];
  f.options.askRemote = (address) => { assert.equal(address, remote); asked.push(captureRecordedRemoteTips(address)); return asked.at(-1)!; };
  const early = clone('early'), late = clone('late');
  let workspace = early;
  f.options.workspaceLocation = async () => ({ path: workspace, revision, remote });
  const begin = async (id: number) => { f.publisher.observeNewSources(f.agent)?.([`msg_${id}`]); return f.publisher.beginWorkspace(f.agent, `msg_${id}`, `inbox-${id}`); };
  const settle = async (id: number, baseline: string | null | undefined) => {
    f.captureMessage(id); f.fact(id, { state: 'terminal', turnOutcome: 'completed' });
    await f.publisher.captureWorkspace(f.agent, `msg_${id}`, `inbox-${id}`, null, baseline);
    const changes = JSON.parse(String(f.db.prepare('SELECT settled_json FROM room_workspace_captures WHERE source_message_id=?').get(`msg_${id}`)!.settled_json)).contribution.changes;
    return changes.files.map((file: { path: string }) => file.path).sort();
  };
  const merge = () => { git(workspace, 'fetch', '-q', 'origin'); git(workspace, 'merge', '-q', '--no-edit', 'origin/staging'); };

  // 12:00:00. A turn has no answer yet: it asks, and uses the answer in flight.
  await land('theirs-1.ts');
  const first = await begin(1);
  merge();
  assert.deepEqual(await settle(1, first), []);
  assert.equal(asked.length, 1);

  // 12:00:20. A teammate lands on staging.
  clock += 20_000;
  await land('theirs-2.ts');

  // 12:00:40. A turn merges staging. The answer of 12:00:00 serves it, and that answer does not know the
  // teammate's commit: the file is on the card. This is what reusing an answer costs.
  clock += 20_000;
  const second = await begin(2);
  merge();
  assert.deepEqual(await settle(2, second), ['theirs-2.ts']);
  assert.equal(asked.length, 1);

  // 12:01:10. Another agent's turn merges staging. The answer is older than a minute, so the turn asks
  // again and knows the commit: no card.
  clock += 30_000;
  workspace = late;
  const third = await begin(3);
  merge();
  assert.deepEqual(await settle(3, third), []);
  assert.equal(asked.length, 2);

  // Two turns that begin together, when the answer is too old again, share one question.
  clock += 2 * 60_000;
  await Promise.all([begin(4), begin(5)]);
  assert.equal(asked.length, 3);
});

test('a turn is compared with the answer it had when it began, not with what the remote says when it settles', async t => {
  const f = await fixture(t);
  const { git, remote, revision, clone } = await remoteFixture(t);
  let clock = Date.parse('2026-08-31T12:00:00Z');
  f.options.now = () => clock;
  const asked: Array<Promise<string[] | null>> = [];
  f.options.askRemote = (address) => { asked.push(captureRecordedRemoteTips(address)); return asked.at(-1)!; };
  const working = clone('working'), other = clone('other');
  let workspace = working;
  f.options.workspaceLocation = async () => ({ path: workspace, revision, remote });

  // Turn B begins and has its answer. Then it commits and pushes.
  f.publisher.observeNewSources(f.agent)?.(['msg_1']);
  const baseline = await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
  assert.ok(baseline);
  git(working, 'checkout', '-q', '-b', 'fix/own');
  await writeFile(join(working, 'b-own.ts'), 'own\n');
  git(working, 'add', '-A'); git(working, 'commit', '-qm', 'own'); git(working, 'push', '-q', '-u', 'origin', 'fix/own');
  const pushed = git(working, 'rev-parse', 'HEAD');

  // Ninety seconds later another agent's turn begins. The remote answers it with B's pushed commit.
  clock += 90_000;
  workspace = other;
  f.publisher.observeNewSources(f.agent)?.(['msg_2']);
  await f.publisher.beginWorkspace(f.agent, 'msg_2', 'inbox-2');
  assert.equal(asked.length, 2);
  assert.ok(!(await asked[0])?.includes(pushed));
  assert.ok((await asked[1])?.includes(pushed), 'the newest answer holds the commit of the turn that is still open');

  // B settles. Its own commit must be on its card.
  clock += 10_000;
  workspace = working;
  f.captureMessage(1); f.fact(1, { state: 'terminal', turnOutcome: 'completed' });
  await f.publisher.captureWorkspace(f.agent, 'msg_1', 'inbox-1', null, baseline);
  const changes = JSON.parse(String(f.db.prepare("SELECT settled_json FROM room_workspace_captures WHERE source_message_id='msg_1'").get()!.settled_json)).contribution.changes;
  assert.deepEqual(changes.files.map((file: { path: string }) => file.path), ['b-own.ts']);
  assert.equal(asked.length, 2, 'settling a turn asks the remote nothing');
});

test('a remote that failed is not asked again for five minutes, and a restarted daemon remembers no answer', async t => {
  const f = await fixture(t);
  const { root, git, land, revision, clone } = await remoteFixture(t);
  let clock = Date.parse('2026-08-31T00:00:00Z');
  f.options.now = () => clock;
  const asked: string[] = [];
  f.options.askRemote = (address) => { asked.push(address); return captureRecordedRemoteTips(address); };
  const workspace = clone('agent');
  git(workspace, 'reset', '-q', '--hard', revision);
  // The daemon's record names a remote that does not answer. The workspace's own `origin` works.
  f.options.workspaceLocation = async () => ({ path: workspace, revision, remote: join(root, 'missing.git') });
  const turn = async (id: number, name: string) => {
    await land(name);
    f.publisher.observeNewSources(f.agent)?.([`msg_${id}`]);
    const baseline = await f.publisher.beginWorkspace(f.agent, `msg_${id}`, `inbox-${id}`);
    git(workspace, 'pull', '-q', '--ff-only', 'origin', 'staging');
    f.captureMessage(id); f.fact(id, { state: 'terminal', turnOutcome: 'completed' });
    await f.publisher.captureWorkspace(f.agent, `msg_${id}`, `inbox-${id}`, null, baseline);
    return JSON.parse(String(f.db.prepare('SELECT settled_json FROM room_workspace_captures WHERE source_message_id=?').get(`msg_${id}`)!.settled_json)).contribution.changes.files.map((file: { path: string }) => file.path);
  };
  assert.deepEqual(await turn(1, 'theirs-1.ts'), ['theirs-1.ts'], 'no answer: the plain card');
  assert.equal(asked.length, 1);
  clock += 4 * 60_000;
  assert.deepEqual(await turn(2, 'theirs-2.ts'), ['theirs-2.ts']);
  assert.equal(asked.length, 1, 'the remote is left alone');
  clock += 60_000;
  assert.deepEqual(await turn(3, 'theirs-3.ts'), ['theirs-3.ts']);
  assert.equal(asked.length, 2, 'asked again after five minutes');
  f.restart();
  assert.deepEqual(await turn(4, 'theirs-4.ts'), ['theirs-4.ts']);
  assert.equal(asked.length, 3, 'a new daemon has neither the answers nor the pause of the old one');
});

test('releasing a turn forgets what was kept for it', async t => {
  const f = await fixture(t);
  const { git, remote, land, revision, clone } = await remoteFixture(t);
  const workspace = clone('agent');
  await land('theirs.ts');
  f.options.workspaceLocation = async () => ({ path: workspace, revision, remote });
  f.publisher.observeNewSources(f.agent)?.(['msg_1']);
  const baseline = await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
  assert.ok(baseline);
  await f.publisher.releaseWorkspace(f.agent, 'msg_1', 'inbox-1');
  git(workspace, 'pull', '-q', '--ff-only', 'origin', 'staging');
  f.captureMessage(1); f.fact(1, { state: 'terminal', turnOutcome: 'completed' });
  await f.publisher.captureWorkspace(f.agent, 'msg_1', 'inbox-1', null, baseline);
  const changes = JSON.parse(String(f.db.prepare('SELECT settled_json FROM room_workspace_captures').get()!.settled_json)).contribution.changes;
  assert.deepEqual(changes.files.map((file: { path: string }) => file.path), ['theirs.ts'], 'nothing is left of the turn\'s start but the saved snapshot: the plain comparison');
});

test('only a recorded remote that is reached over the network is asked', async () => {
  const { recordedRemote } = await import('../room-work-publisher.js');
  const identity = (remote_url: string, resolved_revision = 'a'.repeat(40)) => ({ remote_url, resolved_revision, bare_path: '/daemon/repos/project.git' });
  for (const remote of ['https://git.example.invalid/team/project', 'ssh://git.example.invalid/team/project', 'git@git.example.invalid:team/project']) {
    assert.equal(recordedRemote(identity(remote)), remote);
  }
  // Places on this machine, which any agent can commit to, and a room-only workspace.
  for (const local of ['/projects/checkout', 'file:///projects/bare.git', 'C:\\projects\\checkout', '../sibling']) assert.equal(recordedRemote(identity(local)), null, local);
  // A server on this machine itself is such a place too.
  for (const loopback of ['git@localhost:team/project', 'ssh://git@localhost:2222/team/project', 'http://127.0.0.1:8080/team/project',
    'git://[::1]/team/project', 'https://git.localhost/team/project', 'ssh://0.0.0.0/team/project',
    // The same machine, written in other ways.
    'ssh://127.1/team/project', 'http://0x7f.1/team/project', 'https://2130706433/team/project', 'http://0177.0.0.1/team/project',
    'git@127.200.3.4:team/project', 'ssh://localhost./team/project', 'git@LocalHost.:team/project', 'http://[::ffff:127.0.0.1]/team/project',
    'git://[0:0:0:0:0:0:0:1]/team/project', 'git://[::]/team/project', 'ssh://0/team/project', 'git@[::1]:team/project']) assert.equal(recordedRemote(identity(loopback)), null, loopback);
  for (const elsewhere of ['https://localhost.example.invalid/team/project', 'https://192.0.2.10/team/project', 'ssh://git@[2001:db8::1]/team/project',
    'git@198.51.100.7:team/project', 'https://[::ffff:192.0.2.10]/team/project']) assert.equal(recordedRemote(identity(elsewhere)), elsewhere);
  assert.equal(recordedRemote(identity('letagents-ephemeral:room', '0'.repeat(40))), null);
});

test('a remote that does not answer delays neither the start of a turn nor its capture for long', async t => {
  const f = await fixture(t, "codex", { realTimers: true });
  // The recorded remote accepts the connection and never says anything.
  const sockets: Socket[] = [];
  const silent = createServer(socket => { sockets.push(socket); socket.on('error', () => { /* The killed Git resets the connection; Windows reports it. */ }); }).listen(0, '127.0.0.1');
  await once(silent, 'listening');
  t.after(() => { for (const socket of sockets) socket.destroy(); silent.close(); });
  f.options.workspaceLocation = async () => ({ ...f.location, remote: `git://127.0.0.1:${(silent.address() as AddressInfo).port}/repository` });
  f.publisher.observeNewSources(f.agent)?.(['msg_1']);
  const started = Date.now();
  const baseline = await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
  assert.ok(baseline);
  assert.ok(Date.now() - started < 3_000, 'the turn starts while the remote is still silent');
  await writeFile(join(f.location.path, 'app.ts'), 'new work\n');
  f.captureMessage(); f.fact(1, { state: 'terminal', turnOutcome: 'completed' });
  await f.publisher.captureWorkspace(f.agent, 'msg_1', 'inbox-1', null, baseline);
  assert.equal(sockets.length, 1, 'the recorded remote was asked');
  assert.ok(Date.now() - started < 8_000, 'a turn that did not move HEAD does not wait for the remote');
  await f.publisher.flush();
  assert.match(f.row().summary!.contribution!.changes.patch, /-original\n\+new work/);
});

test('one agent\'s silent remote holds neither its own start nor another agent\'s turn, and its late answer is used', async t => {
  const f = await fixture(t);
  const { git, remote, land, revision, clone } = await remoteFixture(t);
  const workspace = clone('agent'), other = clone('other');
  await land('theirs.ts');
  let answer!: (tips: string[] | null) => void;
  f.options.askRemote = () => new Promise(resolve => { answer = resolve; });
  f.options.workspaceLocation = async () => ({ path: workspace, revision, remote });
  f.publisher.observeNewSources(f.agent)?.(['msg_1', 'msg_2']);
  const baseline = await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
  assert.ok(baseline, 'the turn starts without an answer');
  git(workspace, 'pull', '-q', '--ff-only', 'origin', 'staging');
  await writeFile(join(workspace, 'own.ts'), 'own\n'); git(workspace, 'add', '-A'); git(workspace, 'commit', '-qm', 'own'); git(workspace, 'push', '-q', 'origin', 'HEAD:fix/own');
  const pushed = git(workspace, 'rev-parse', 'HEAD');
  f.captureMessage(1); f.fact(1, { state: 'terminal', turnOutcome: 'completed' });
  let settled = false;
  const settling = f.publisher.captureWorkspace(f.agent, 'msg_1', 'inbox-1', null, baseline).then(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  // Another turn, in another workspace, begins and settles in the same queue.
  f.options.workspaceLocation = async () => ({ path: other, revision });
  const second = await f.publisher.beginWorkspace(f.agent, 'msg_2', 'inbox-2');
  assert.ok(second, 'another turn starts while the first one waits');
  await writeFile(join(other, 'second.ts'), 'second\n');
  f.captureMessage(2); f.fact(2, { state: 'terminal', turnOutcome: 'completed' });
  await f.publisher.captureWorkspace(f.agent, 'msg_2', 'inbox-2', null, second);
  const paths = (id: string) => JSON.parse(String(f.db.prepare('SELECT settled_json FROM room_workspace_captures WHERE source_message_id=?').get(id)!.settled_json))
    .contribution.changes.files.map((file: { path: string }) => file.path);
  assert.deepEqual(paths('msg_2'), ['second.ts']);
  assert.equal(settled, false, 'the first turn still waits for its answer');
  const tips = await captureRecordedRemoteTips(remote);
  assert.ok(tips?.includes(pushed), 'the turn pushed before the remote answered');
  answer(tips);
  await settling;
  assert.deepEqual(paths('msg_1'), ['own.ts'], 'the base is not on the card; the pushed work is');
});

test('unavailable baseline still offers meaningful cumulative work without inventing turn attribution', async t => {
  const f = await fixture(t);
  f.options.workspaceLocation = async () => f.location;
  f.captureMessage();
  await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
  await writeFile(join(f.location.path, 'app.ts'), 'existing work\n');
  await f.publisher.captureWorkspace(f.agent, 'msg_1', 'inbox-1', null, null);
  await f.publisher.flush();
  assert.equal(f.row().summary?.version, 3);
  assert.equal(f.row().summary?.contribution?.changes.state, 'unavailable');
  assert.match(f.row().summary!.workspace!.patch, /\+existing work/);
  assert.ok(f.sent.at(-1)?.reviewPage);
});

test('no-review settlement before execution evidence stays settled after restart', async t => {
  const f = await fixture(t);
  f.options.workspaceLocation = async () => f.location;
  f.publisher.observeNewSources(f.agent)?.(['msg_1']);
  const baseline = await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
  await f.publisher.captureWorkspace(f.agent, 'msg_1', 'inbox-1', null, baseline);
  assert.equal(f.row().summary, null);
  f.restart();
  await writeFile(join(f.location.path, 'app.ts'), 'later unrelated change\n');
  f.captureMessage(1, false);
  await f.publisher.flush();
  assert.equal(f.row().summary?.version, 1);
  assert.ok(f.sent.every(sent => !sent.reviewPage && !sent.summary.workspace));
});

test('legacy empty archive stays preserved without upload retries or payload rewriting', async t => {
  const { RoomWorkspaceStore } = await import('../room-workspace-store.js');
  const { unavailableWorkspace } = await import('../../../../shared/workspace-turn-capture.mjs');
  const f = await fixture(t);
  f.captureMessage(); f.fact(1, { state: 'terminal', turnOutcome: 'completed' });
  const captured = f.summary();
  const snapshot = unavailableWorkspace();
  const summary = { ...captured.summary, version: 3 as const, workspace: snapshot, contribution: { changes: snapshot, summary: null } };
  const store = new RoomWorkspaceStore(f.db);
  const identity = { agentId: 'agent', roomId: 'room', sourceMessageId: 'msg_1', workAttemptId: 'workspace', inboxItemId: 'inbox-1' };
  store.begin(identity);
  store.settle(identity, summary, { version: 1, workspace: snapshot, contribution: snapshot });
  f.receipts.stage(f.row(), { ...captured, summary });
  f.receipts.acknowledge(f.row());
  const oldPage = store.pendingPage('agent', 'room', 'msg_1');
  assert.ok(oldPage, 'old releases stored an empty archive');
  await f.publisher.flush();
  f.restart(); await f.publisher.flush(); await f.publisher.flush();
  assert.equal(f.sent.length, 0, 'no useless page upload or retry from old pending pages');
  assert.deepEqual(f.row().summary, summary);
  assert.deepEqual(store.pendingPage('agent', 'room', 'msg_1'), oldPage, 'old evidence is retained, not falsely acknowledged or deleted');
});

test('a background staging pass preserves a workspace captured while its authority check yielded', async t => {
  const f = await fixture(t);
  f.captureMessage();
  f.options.workspaceLocation = async () => f.location;
  await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
  await writeFile(join(f.location.path, 'app.ts'), 'real captured work\n');
  let checks = 0;
  f.options.assertCurrent = async () => {
    // First check enters flush; second occurs after stageChanged loaded its v1 row.
    if (++checks === 2) await f.publisher.captureWorkspace(f.agent, 'msg_1', 'inbox-1');
  };
  await f.publisher.flush();
  assert.equal(checks >= 2, true, 'this flush was the staging pass that yielded to the capture');
  assert.equal(f.row().summary?.version, 3);
  assert.deepEqual(f.sent.at(-1)?.summary, f.row().summary);
});

test('settled workspace bytes survive restart before execution evidence arrives', async t => {
  const f = await fixture(t);
  f.options.workspaceLocation = async () => f.location;
  f.publisher.observeNewSources(f.agent)?.(['msg_1']);
  const baseline = await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
  await writeFile(join(f.location.path, 'app.ts'), 'this turn\n');
  await f.publisher.captureWorkspace(f.agent, 'msg_1', 'inbox-1', 'Updated the application', baseline);
  assert.equal(f.row().summary, null, 'no invented execution evidence is uploaded');
  f.restart();
  await writeFile(join(f.location.path, 'app.ts'), 'later unrelated edit\n');
  f.captureMessage(1, false);
  await f.publisher.flush();
  assert.equal(f.row().summary?.version, 3);
  assert.match(f.row().summary!.contribution!.changes.patch, /\+this turn/);
  assert.doesNotMatch(f.row().summary!.workspace!.patch, /later unrelated edit/);
  assert.equal(f.row().summary!.contribution!.summary, 'Updated the application', baseline);
});

test('a second dispatch never reuses an ambiguous first baseline', async t => {
  const f = await fixture(t);
  f.options.workspaceLocation = async () => f.location;
  f.captureMessage();
  await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
  await writeFile(join(f.location.path, 'app.ts'), 'between attempts\n');
  await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
  await writeFile(join(f.location.path, 'app.ts'), 'retry result\n');
  await f.publisher.captureWorkspace(f.agent, 'msg_1', 'inbox-1');
  assert.equal(f.row().summary!.contribution!.changes.state, 'unavailable');
  assert.equal(f.row().summary!.workspace!.state, 'ready');
});

test('authority replacement during a workspace read cannot attribute successor edits', async t => {
  const f = await fixture(t);
  f.captureMessage();
  // Stage ordinary execution evidence explicitly: slow Git capture can allow
  // the background timer to do this too, before authority is replaced.
  await f.publisher.flush();
  const before = f.row().summary;
  assert.equal(before?.recorded_state, 'active');
  f.options.workspaceLocation = async () => f.location;
  await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
  f.options.workspaceLocation = async () => {
    f.custody.installWorkerAuthorization({ ...f.worker, workAttemptId: 'replacement-workspace' });
    return f.location;
  };
  await f.publisher.captureWorkspace(f.agent, 'msg_1', 'inbox-1');
  assert.deepEqual(f.row().summary, before, 'replacement cannot add workspace attribution');
  assert.equal(f.db.prepare('SELECT settled_json FROM room_workspace_captures').get()?.settled_json, null);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM room_workspace_reviews').get()?.count, 0);
});

test('failed retry invalidation cannot revive a baseline from an earlier invocation', async t => {
  const f = await fixture(t);
  f.options.workspaceLocation = async () => f.location;
  f.captureMessage();
  const old = await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
  assert.ok(old);
  f.db.exec("CREATE TRIGGER fail_baseline_invalidation BEFORE UPDATE OF baseline ON room_workspace_captures BEGIN SELECT RAISE(ABORT,'storage failure'); END");
  const retry = await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
  assert.equal(retry, null);
  assert.equal(f.db.prepare('SELECT baseline FROM room_workspace_captures').get()?.baseline, old);
  await writeFile(join(f.location.path, 'app.ts'), 'retry edits\n');
  await f.publisher.captureWorkspace(f.agent, 'msg_1', 'inbox-1', null, retry);
  assert.equal(f.row().summary!.contribution!.changes.state, 'unavailable');
});

test('retained trees can be released after observation authority has closed', async t => {
  const f = await fixture(t);
  f.options.workspaceLocation = async () => f.location;
  f.captureMessage();
  await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
  const refs = () => execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/letagents/workspace-review/'], { cwd: f.location.path, encoding: 'utf8' }).trim();
  assert.ok(refs());
  f.options.isClosing = () => true;
  await f.publisher.releaseWorkspace(f.agent, 'msg_1', 'inbox-1');
  assert.equal(refs(), '');
});


for (const archiveAvailable of [true, false]) test(`complete review pages resume after restart without recapturing (archive available=${archiveAvailable})`, async t => {
  const { randomBytes } = await import('node:crypto');
  const { decodeWorkspaceReview } = await import('../../../../shared/workspace-review.mjs');
  const f = await fixture(t);
  if (!archiveAvailable) await writeFile(f.path + '.reviews-recovery', 'temporarily unavailable');
  f.options.workspaceLocation = async () => f.location;
  f.publisher.observeNewSources(f.agent)?.(['msg_1']);
  const baseline = await f.publisher.beginWorkspace(f.agent, 'msg_1', 'inbox-1');
  f.captureMessage();
  await writeFile(join(f.location.path, 'app.ts'), randomBytes(180_000).toString('hex').match(/.{1,100}/g)!.join('\n') + '\nLAST SAVED LINE\n');
  f.fact(1, { state: 'terminal', turnOutcome: 'completed' });
  await f.publisher.captureWorkspace(f.agent, 'msg_1', 'inbox-1', 'Large change', baseline);
  const representation = String(f.db.prepare('SELECT data FROM room_workspace_reviews').get()!.data);
  assert.equal(representation.startsWith('@review1:'), archiveAvailable);
  if (!archiveAvailable) await rm(f.path + '.reviews-recovery');
  await f.publisher.flush();
  // The timer may already upload a page while workspace capture yields.
  const first = f.sent.find(value => value.reviewPage)!.reviewPage!;
  assert.ok(first.total > 1); assert.equal(first.index, 0);
  assert.ok(JSON.stringify(f.sent.at(-1)!.summary).length < 128 * 1024);
  await rm(join(f.location.path, 'app.ts'));
  f.options.workspaceLocation = async () => { throw new Error('Cannot recapture'); };
  f.restart();
  const uploaded = Number(f.db.prepare('SELECT uploaded_pages FROM room_workspace_reviews').get()!.uploaded_pages);
  for (let i = uploaded; i < first.total; i++) await f.publisher.flush();
  const pages = f.sent.flatMap(value => value.reviewPage ? [value.reviewPage] : []);
  assert.deepEqual(pages.map(page => page.index), Array.from({ length: first.total }, (_, index) => index));
  const review = decodeWorkspaceReview(pages.map(page => page.data).join(''), first.digest);
  assert.match(review.contribution.patch, /\+LAST SAVED LINE/);
  assert.equal(f.db.prepare('SELECT uploaded_pages FROM room_workspace_reviews').get()?.uploaded_pages, first.total);
});

test('optional full-review capacity cannot discard a valid compact receipt', async t => {
  const { RoomWorkspaceStore } = await import('../room-workspace-store.js');
  const f = await fixture(t);
  f.captureMessage(); await f.publisher.flush();
  const store = new RoomWorkspaceStore(f.db);
  const key = { agentId: 'agent', roomId: 'room', sourceMessageId: 'msg_1', workAttemptId: 'workspace', inboxItemId: 'inbox-1' };
  store.begin(key);
  const snapshot = { captured_at: '2026-09-08T00:00:00.000Z', branch: 'feature', base_revision: 'a'.repeat(40), state: 'ready' as const,
    files: [], additions: 0, deletions: 0, hidden_files: 0, patch: 'preview', patch_truncated: true };
  const summary = { ...f.summary().summary, version: 3 as const, workspace: snapshot, contribution: { changes: snapshot, summary: null } };
  const full = { ...snapshot, patch: 'x'.repeat(65 * 1024 * 1024), patch_truncated: false };
  store.settle(key, summary, { version: 1, workspace: full, contribution: full });
  assert.deepEqual(store.settled('agent', 'room', 'msg_1'), summary);
  assert.equal(store.pendingPage('agent', 'room', 'msg_1'), null);
});

async function settledPeerGroup(f: Awaited<ReturnType<typeof fixture>>, roomId = "room", start = 10) {
  const inbox = new SupervisedAgentInboxStore(f.path);
  try {
    const messages = [start, start + 1].map(n => ({ source_message_id: `msg_${n}`,
      source_message: { id: `msg_${n}`, source: "agent", sender: `Peer ${n}`, text: `My own argument ${n}.`,
        agent_identity: { agent_key: `owner/peer${n}`, actor_label: `Peer ${n}` }, thread_root_id: "msg_1" },
      activation: { decision: "activate", reason: "thread_participant" } }));
    await inbox.ingestPoll({ agent_id: "agent", room_id: roomId, messages, last_observed_message_id: `msg_${start + 1}` });
    f.receipts.pin({ agentId: "agent", roomId, apiOrigin: f.grant.apiUrl, agentKey: f.grant.agentKey,
      agentInstanceId: "daemon:agent", hostId: f.grant.hostId, installationId: f.grant.installationId,
      sourceSessionId: f.worker.agentSessionId }, messages.map(row => row.source_message_id));
    const head = (await inbox.claimHead("agent"))!;
    assert.equal(head.source_message_id, `msg_${start}`);
    await inbox.checkpointTurnStarted(head.inbox_item_id, `turn-${start}`, { work_attempt_id: "workspace",
      origin_execution_generation_id: "generation", provider_continuation_id: "conversation" });
    await inbox.checkpointNormalizedTerminal({ inbox_item_id: head.inbox_item_id, agent_id: "agent", execution_generation_id: "generation",
      provider_turn_id: `turn-${start}`, outcome: "no_reply", text: null, evidence: "stream",
      terminal_evidence: { turnId: `turn-${start}`, providerContinuationId: "conversation", outcome: "no_reply", text: null, evidence: "stream" } });
    await inbox.transition(head.inbox_item_id, "awaiting_result");
    await inbox.transition(head.inbox_item_id, "acknowledged_no_reply");
    return (await inbox.getBySourceMessage("agent", roomId, `msg_${start + 1}`))!;
  } finally { await inbox.close(); }
}
const pendingGrouped = (db: DatabaseSync) => db.prepare(`SELECT room_id,source_message_id FROM inbox_items i
  WHERE ${PENDING_PEER_REPORT_SQL} ORDER BY fifo_sequence`).all();

test("grouped report failure survives restart and retries through an authorized successor without fake execution", async t => {
  const f = await fixture(t);
  const child = await settledPeerGroup(f);
  let calls = 0, now = Date.parse("2026-10-01T00:00:00Z");
  f.options.now = () => now;
  f.options.reportGroupedNoReply = async input => {
    calls++;
    assert.equal(input.sourceMessageId, "msg_11");
    if (calls === 1) throw new Error("lost successful response");
    assert.equal(input.bearer, "successor-bearer");
    return "no_reply";
  };
  await f.publisher.flush();
  assert.equal(calls, 1); assert.equal(pendingGrouped(f.db).length, 1);
  await f.publisher.flush(); assert.equal(calls, 1, "existing cooldown prevents a retry loop");
  f.restart();
  f.custody.installWorkerAuthorization({ ...f.worker, agentSessionId: "successor", bearer: "successor-bearer",
    agentSession: { ...f.worker.agentSession!, session_id: "successor" } });
  now += 30_001;
  await f.publisher.flush();
  assert.equal(calls, 2); assert.deepEqual(pendingGrouped(f.db), []);
  assert.equal(f.row(11).revision, 0);
  assert.equal(f.db.prepare("SELECT 1 FROM execution_message_attempts WHERE source_message_id='msg_11'").get(), undefined);
  assert.match(String(f.db.prepare("SELECT detail FROM supervised_agent_inbox_events WHERE inbox_item_id=? AND idempotency_key='peer_batch_report:resolved'").get(child.inbox_item_id)?.detail), /no_reply/);
});

test("old-room pending grouped reports do not use current-room custody or starve the current Room", async t => {
  const f = await fixture(t);
  await settledPeerGroup(f, "old-room", 100);
  const moving = new SupervisedAgentInboxStore(f.path);
  try {
    await moving.commitRoomMoveCursor({ agent_id: "agent", source_room_id: "old-room", destination_room_id: "room", last_observed_message_id: "msg_9" });
  } finally { await moving.close(); }
  await settledPeerGroup(f);
  const reported: string[] = [];
  f.options.reportGroupedNoReply = async input => { reported.push(`${input.roomId}/${input.sourceMessageId}`); return "replied"; };
  await f.publisher.flush();
  assert.deepEqual(reported, ["room/msg_11"]);
  assert.deepEqual(pendingGrouped(f.db).map(row => `${row.room_id}/${row.source_message_id}`), ["old-room/msg_101"]);
});

test("ordinary completed work uploads before an awaited grouped receipt and each pass remains bounded", async t => {
  const f = await fixture(t);
  await settledPeerGroup(f);
  await settledPeerGroup(f, "room", 20);
  const attempt = f.captureMessage(1);
  f.fact(1, { state: "terminal", turnOutcome: "completed" });
  f.db.prepare("UPDATE execution_message_attempts SET state='cleanly_concluded',conclusion='acknowledged_no_reply',settled_at_ms=1000 WHERE attempt_id=?").run(attempt);
  const order: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let reportEntered!: () => void;
  const entered = new Promise<void>(resolve => { reportEntered = resolve; });
  f.options.publish = async () => { order.push("work"); return "acknowledged"; };
  f.options.reportGroupedNoReply = async () => { order.push("receipt"); reportEntered(); await pending; return "cancelled"; };
  const flushing = f.publisher.flush();
  try {
    await entered;
    assert.deepEqual(order, ["work", "receipt"], "a slow optional report cannot precede ready ordinary publication");
    assert.equal(f.row(1).acknowledgedRevision, f.row(1).revision);
  } finally { release(); await flushing; }
  assert.equal(pendingGrouped(f.db).length, 1, "only one grouped report was attempted in this pass");
});

test("lost-response crash recovery replays room-work and grouped effects under exact idempotency keys via EffectExecutor", async t => {
  const f = await fixture(t);
  const nowMs = Date.parse("2026-10-02T00:00:00Z");
  const child = await settledPeerGroup(f);
  f.captureMessage(1);
  f.fact(1, { state: "terminal", turnOutcome: "completed" });
  f.receipts.stage(f.row(1), f.summary(1));
  const staged = f.row(1);

  const publishKey = roomWorkPublishIdempotencyKey({
    roomId: staged.roomId,
    sourceMessageId: staged.sourceMessageId,
    revision: staged.revision,
    digest: staged.digest!,
  });
  const groupedKey = roomWorkGroupedNoReplyIdempotencyKey({
    roomId: "room",
    sourceMessageId: "msg_11",
    inboxItemId: child.inbox_item_id,
  });

  // Simulate predecessor daemon (generation 1) crashing mid-HTTP after claiming both rows.
  f.db.prepare(`
    INSERT INTO effects (
      id, agent_id, kind, idempotency_key, epoch, state, payload, outcome,
      retryable, attempt_count, max_attempts, next_attempt_at_ms, last_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 1, 'executing', ?, NULL, 1, 1, 1000000, NULL, NULL, ?, ?)
  `).run(
    "eff-crash-publish",
    "agent",
    ROOM_WORK_PUBLISH_EFFECT_KIND,
    publishKey,
    JSON.stringify({
      attempt_id: staged.attemptId,
      digest: staged.digest,
      review_page_digest: null,
      review_page_index: null,
      review_page_total: null,
      revision: staged.revision,
      room_id: staged.roomId,
      source_message_id: staged.sourceMessageId,
    }),
    "2026-10-02T00:00:00.000Z",
    "2026-10-02T00:00:00.000Z",
  );
  f.db.prepare(`
    INSERT INTO effects (
      id, agent_id, kind, idempotency_key, epoch, state, payload, outcome,
      retryable, attempt_count, max_attempts, next_attempt_at_ms, last_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 1, 'executing', ?, NULL, 1, 1, 1000000, NULL, NULL, ?, ?)
  `).run(
    "eff-crash-grouped",
    "agent",
    ROOM_WORK_GROUPED_NO_REPLY_EFFECT_KIND,
    groupedKey,
    JSON.stringify({
      inbox_item_id: child.inbox_item_id,
      room_id: "room",
      source_message_id: "msg_11",
    }),
    "2026-10-02T00:00:00.000Z",
    "2026-10-02T00:00:00.000Z",
  );

  // Successor generation 2 attaches RoomWorkPublisher to the shared EffectExecutor and runs startup recovery.
  let closing = false;
  const executor = new EffectExecutor({
    getDatabase: () => f.db,
    currentDaemonGeneration: () => 2,
    assertCurrent: async () => {},
    assertWriteFence: () => {},
    isClosing: () => closing,
    nowMs: () => nowMs,
  });
  f.custody.installHostGrant({ ...f.grant, daemonGeneration: 2 });
  f.custody.installWorkerAuthorization({ ...f.worker, daemonGeneration: 2 });
  const groupedSent: string[] = [];
  const successor = new RoomWorkPublisher(f.db, {
    ...f.options,
    daemonGeneration: () => 2,
    isClosing: () => closing,
    now: () => nowMs,
    effectExecutor: executor,
    reportGroupedNoReply: async (input) => {
      groupedSent.push(`${input.roomId}/${input.sourceMessageId}`);
      return "no_reply";
    },
  });
  t.after(() => { closing = true; successor.close(); executor.fence(); });

  const recovery = await executor.recoverOnStartup();
  assert.deepEqual(recovery.requeuedIds.sort(), ["eff-crash-grouped", "eff-crash-publish"]);
  assert.equal(getEffect(f.db, "eff-crash-publish")?.state, "prepared");
  assert.equal(getEffect(f.db, "eff-crash-publish")?.epoch, 2);
  assert.equal(getEffect(f.db, "eff-crash-grouped")?.state, "prepared");

  await successor.flush();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0]!.revision, staged.revision);
  assert.equal(f.row(1).acknowledgedRevision, staged.revision);
  assert.deepEqual(groupedSent, ["room/msg_11"]);
  assert.deepEqual(pendingGrouped(f.db), []);

  // Exact same effect rows were reused (attempt_count incremented to 2, no duplicate rows).
  const completedPublish = getEffect(f.db, "eff-crash-publish")!;
  const completedGrouped = getEffect(f.db, "eff-crash-grouped")!;
  assert.equal(completedPublish.state, "completed");
  assert.equal(completedPublish.attempt_count, 2);
  assert.equal(completedGrouped.state, "completed");
  assert.equal(completedGrouped.attempt_count, 2);
  assert.equal(listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND }).length, 1);
  assert.equal(listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_GROUPED_NO_REPLY_EFFECT_KIND }).length, 1);

  // Subsequent flushes suppress duplicates completely.
  await successor.flush();
  assert.equal(f.sent.length, 1);
  assert.equal(groupedSent.length, 1);
});

test("duplicate suppression shares in-flight effects and refuses stale or already-acknowledged claims", async t => {
  const f = await fixture(t);
  let closing = false;
  const executor = new EffectExecutor({
    getDatabase: () => f.db,
    currentDaemonGeneration: () => 1,
    assertCurrent: async () => {},
    assertWriteFence: () => {},
    isClosing: () => closing,
    nowMs: () => Date.parse("2026-10-02T00:00:00Z"),
  });
  let started!: () => void;
  let release!: (result: RoomWorkPublishResult) => void;
  const inFlight = new Promise<void>(resolve => { started = resolve; });
  const publisher = new RoomWorkPublisher(f.db, {
    ...f.options,
    isClosing: () => closing,
    effectExecutor: executor,
    publish: async (input) => {
      f.sent.push(input);
      started();
      return new Promise<RoomWorkPublishResult>(resolve => { release = resolve; });
    },
  });
  t.after(() => { closing = true; publisher.close(); executor.fence(); });

  f.captureMessage(1);
  const flushing = publisher.flush();
  await inFlight;
  const [activeEffect] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND });
  assert.ok(activeEffect);
  assert.equal(activeEffect.state, "executing");

  // Direct concurrent runEffect shares the single in-flight promise (no duplicate HTTP).
  const shared = executor.runEffect(activeEffect.id);
  release("acknowledged");
  const [settled] = await Promise.all([shared, flushing]);
  assert.equal(settled.state, "completed");
  assert.equal(f.sent.length, 1);
  assert.equal(f.row(1).acknowledgedRevision, 1);

  // Seed a stale prepared effect for an already-acknowledged revision and confirm authorizeClaim refuses it with zero HTTP.
  const stale = await executor.prepare({
    agent_id: "agent",
    kind: ROOM_WORK_PUBLISH_EFFECT_KIND,
    idempotency_key: "rw:v1:stale-manual-probe",
    payload: activeEffect.payload,
    retryable: true,
    max_attempts: 1_000_000,
  });
  await assert.rejects(() => executor.runEffect(stale.effect.id), EffectClaimRefusedError);
  assert.equal(getEffect(f.db, stale.effect.id)?.state, "failed");
  assert.equal(f.sent.length, 1);
});

test("EffectExecutor handoff fenceAndDrain aborts in-flight room-work uploads without late receipts and lets a successor finish", async t => {
  const f = await fixture(t);
  let generation = 1;
  let closing = false;
  const nowMs = Date.parse("2026-10-02T00:00:00Z");
  const executor1 = new EffectExecutor({
    getDatabase: () => f.db,
    currentDaemonGeneration: () => generation,
    assertCurrent: async () => {},
    assertWriteFence: () => {},
    isClosing: () => closing,
    nowMs: () => nowMs,
  });
  let started!: () => void;
  let release!: (result: RoomWorkPublishResult) => void;
  let observedSignal: AbortSignal | null = null;
  const inFlight = new Promise<void>(resolve => { started = resolve; });
  const publisher1 = new RoomWorkPublisher(f.db, {
    ...f.options,
    daemonGeneration: () => generation,
    isClosing: () => closing,
    now: () => nowMs,
    effectExecutor: executor1,
    publish: async (input) => {
      f.sent.push(input);
      observedSignal = input.signal;
      started();
      return new Promise<RoomWorkPublishResult>(resolve => { release = resolve; });
    },
  });
  t.after(() => { closing = true; publisher1.close(); executor1.fence(); });

  f.captureMessage(1);
  const flushing = publisher1.flush();
  await inFlight;
  assert.equal(f.sent.length, 1);

  // Handoff fenceAndDrain aborts the HTTP signal and waits for the in-flight execution to settle cleanly.
  const draining = executor1.fenceAndDrain();
  assert.equal(observedSignal!.aborted, true, "handoff fence aborts in-flight room-work HTTP");
  release("acknowledged");
  await Promise.all([draining, flushing]);

  assert.equal(f.row(1).acknowledgedRevision, 0, "late receipt after handoff abort is never acknowledged");
  const [requeued] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND });
  assert.equal(requeued?.state, "prepared", "aborted upload returns cleanly to prepared for successor recovery");
  // Further flushes on fenced executor are ignored without sending HTTP.
  await publisher1.flush();
  assert.equal(f.sent.length, 1);
  publisher1.close();

  // Successor generation 2 completes the exact prepared effect cleanly.
  generation = 2;
  f.custody.installHostGrant({ ...f.grant, daemonGeneration: 2 });
  f.custody.installWorkerAuthorization({ ...f.worker, daemonGeneration: 2 });
  const executor2 = new EffectExecutor({
    getDatabase: () => f.db,
    currentDaemonGeneration: () => generation,
    assertCurrent: async () => {},
    assertWriteFence: () => {},
    isClosing: () => closing,
    nowMs: () => nowMs,
  });
  const publisher2 = new RoomWorkPublisher(f.db, {
    ...f.options,
    daemonGeneration: () => generation,
    isClosing: () => closing,
    now: () => nowMs,
    effectExecutor: executor2,
    publish: async (input) => { f.sent.push(input); return "acknowledged"; },
  });
  t.after(() => { publisher2.close(); executor2.fence(); });

  await executor2.recoverOnStartup();
  await publisher2.flush();
  assert.equal(f.sent.length, 2);
  assert.equal(f.row(1).acknowledgedRevision, 1);
  assert.equal(getEffect(f.db, requeued!.id)?.state, "completed");
  assert.equal(getEffect(f.db, requeued!.id)?.epoch, 2);
  // Secret custody: zero bearers or tokens in the effects table.
  const allEffects = JSON.stringify(f.db.prepare("SELECT payload, outcome, last_error FROM effects").all());
  assert.doesNotMatch(allEffects, /PRIVATE_HOST_BEARER|PRIVATE_WORKER_BEARER|PRIVATE_SESSION_TOKEN/);
});

test("terminal room-work effects stay bounded per agent while preserving active effects and immutable provenance", async t => {
  const f = await fixture(t);
  f.captureMessage(1);
  f.fact(1, { state: "terminal", turnOutcome: "completed" });
  f.captureMessage(2);
  f.receipts.stage(f.row(2), f.summary(2));
  const staged2 = f.row(2);
  const keepKey = roomWorkPublishIdempotencyKey({
    roomId: staged2.roomId,
    sourceMessageId: staged2.sourceMessageId,
    revision: staged2.revision,
    digest: staged2.digest!,
  });
  const now = Date.parse("2026-10-02T00:00:00Z");
  f.options.now = () => now;
  const seedCount = ROOM_WORK_RETAINED_TERMINAL_EFFECTS_PER_AGENT + 20;
  f.db.exec("BEGIN IMMEDIATE");
  const insert = f.db.prepare(`
    INSERT INTO effects (
      id, agent_id, kind, idempotency_key, epoch, state, payload, outcome,
      retryable, attempt_count, max_attempts, next_attempt_at_ms, last_error, created_at, updated_at
    ) VALUES (?, 'agent', ?, ?, 1, 'completed', '{"seeded":true}', '{"status":"acknowledged"}', 1, 1, 1000000, NULL, NULL, ?, ?)
  `);
  for (let i = 0; i < seedCount; i += 1) {
    const ts = new Date(Date.parse("2026-08-01T00:00:00Z") + i * 1000).toISOString();
    insert.run(`eff-old-${i}`, ROOM_WORK_PUBLISH_EFFECT_KIND, `rw:v1:seed-${i}`, ts, ts);
  }
  // Also seed one genuinely active pending prepared row (waiting on backoff) that must NEVER be pruned.
  f.db.prepare(`
    INSERT INTO effects (
      id, agent_id, kind, idempotency_key, epoch, state, payload, outcome,
      retryable, attempt_count, max_attempts, next_attempt_at_ms, last_error, created_at, updated_at
    ) VALUES ('eff-active-keep', 'agent', ?, ?, 1, 'prepared', ?, NULL, 1, 1, 1000000, ?, 'publication_unavailable', '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z')
  `).run(
    ROOM_WORK_PUBLISH_EFFECT_KIND,
    keepKey,
    JSON.stringify({
      attempt_id: staged2.attemptId,
      digest: staged2.digest,
      review_page_digest: null,
      review_page_index: null,
      review_page_total: null,
      revision: staged2.revision,
      room_id: staged2.roomId,
      source_message_id: staged2.sourceMessageId,
    }),
    now + 30_000,
  );
  f.db.exec("COMMIT");

  await f.publisher.flush();
  assert.equal(f.row(1).acknowledgedRevision, 1);

  const terminalCount = Number((f.db.prepare(`
    SELECT COUNT(*) AS n FROM effects
    WHERE agent_id = 'agent' AND kind IN (?, ?) AND state IN ('completed', 'failed')
  `).get(ROOM_WORK_PUBLISH_EFFECT_KIND, ROOM_WORK_GROUPED_NO_REPLY_EFFECT_KIND) as { n: number }).n);
  assert.equal(terminalCount, ROOM_WORK_RETAINED_TERMINAL_EFFECTS_PER_AGENT);
  assert.equal(getEffect(f.db, "eff-active-keep")?.state, "prepared", "active prepared effects are never pruned");
  assert.equal(getEffect(f.db, "eff-old-0"), null, "oldest terminal room-work effects are pruned");
  assert.equal(f.row(1).acknowledgedRevision, 1, "room_work_publications provenance remains intact");
});

test("failed room_work_publish settlement recovers without restart, unblocks newer revisions, and never touches live in-flight work", async t => {
  await t.test("Layer 1: completion-only SQLite write failure rolls back and reschedules retry without spin", async t => {
    const f = await fixture(t);
    let now = Date.parse("2026-10-02T00:00:00Z");
    f.options.now = () => now;
    f.captureMessage(1);
    f.db.exec(`
      CREATE TRIGGER fail_room_work_complete
      BEFORE UPDATE OF state ON effects
      WHEN NEW.kind = '${ROOM_WORK_PUBLISH_EFFECT_KIND}' AND NEW.state = 'completed'
      BEGIN SELECT RAISE(ABORT, 'simulated_complete_write_failure'); END;
    `);
    await f.publisher.flush();
    assert.equal(f.sent.length, 1);
    assert.equal(f.row(1).acknowledgedRevision, 0, "domain acknowledgment rolled back with failed completion");
    assert.ok(f.diagnostics.includes("storage_unavailable"));
    assert.ok(!f.diagnostics.includes("publication_unavailable"));
    const [effect] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND });
    assert.equal(effect?.state, "prepared", "Layer 1 immediately rescheduled executing row back to prepared");
    assert.equal(effect?.next_attempt_at_ms, now + 30_000);
    assert.equal(effect?.last_error, "settlement_write_failed");

    f.db.exec("DROP TRIGGER fail_room_work_complete;");
    now += 1_000;
    await f.publisher.flush();
    assert.equal(f.sent.length, 1, "backoff prevents immediate tight-loop spin before 30s");

    now = Date.parse("2026-10-02T00:00:30Z");
    await f.publisher.flush();
    assert.equal(f.sent.length, 2, "recovered without restart once backoff elapsed");
    assert.equal(f.row(1).acknowledgedRevision, 1);
    const completed = getEffect(f.db, effect!.id)!;
    assert.equal(completed.state, "completed");
    assert.equal(completed.attempt_count, 2);
  });

  await t.test("Layer 2: full update outage leaves row executing and next flush recovers same revision without restart", async t => {
    const f = await fixture(t);
    let now = Date.parse("2026-10-02T00:00:00Z");
    f.options.now = () => now;
    f.captureMessage(1);
    f.db.exec(`
      CREATE TRIGGER fail_room_work_all_updates
      BEFORE UPDATE ON effects
      WHEN OLD.kind = '${ROOM_WORK_PUBLISH_EFFECT_KIND}' AND OLD.state = 'executing'
      BEGIN SELECT RAISE(ABORT, 'simulated_storage_outage'); END;
    `);
    await f.publisher.flush();
    assert.equal(f.sent.length, 1);
    assert.equal(f.row(1).acknowledgedRevision, 0, "domain acknowledgment rolled back");
    assert.ok(f.diagnostics.includes("storage_unavailable"));
    assert.ok(!f.diagnostics.includes("publication_unavailable"));
    const [stuck] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND });
    assert.equal(stuck?.state, "executing", "row remained executing when all updates failed");

    f.db.exec("DROP TRIGGER fail_room_work_all_updates;");
    now += 1_000;
    await f.publisher.flush();
    assert.equal(f.sent.length, 1, "Layer 2 recovers row to prepared with 30s deadline without spinning at 1s");
    const recovered = getEffect(f.db, stuck!.id)!;
    assert.equal(recovered.state, "prepared");
    assert.equal(recovered.next_attempt_at_ms, Date.parse("2026-10-02T00:00:30Z"));

    now = Date.parse("2026-10-02T00:00:30Z");
    await f.publisher.flush();
    assert.equal(f.sent.length, 2, "recovered row retried and completed without daemon restart");
    assert.equal(f.row(1).acknowledgedRevision, 1);
    assert.equal(getEffect(f.db, stuck!.id)?.state, "completed");
  });

  await t.test("Layer 2: inactive executing row unblocks newer summary revision while preserving backoff", async t => {
    const f = await fixture(t);
    let now = Date.parse("2026-10-02T00:00:00Z");
    f.options.now = () => now;
    f.captureMessage(1);
    f.db.exec(`
      CREATE TRIGGER fail_room_work_all_updates_rev
      BEFORE UPDATE ON effects
      WHEN OLD.kind = '${ROOM_WORK_PUBLISH_EFFECT_KIND}' AND OLD.state = 'executing'
      BEGIN SELECT RAISE(ABORT, 'simulated_storage_outage'); END;
    `);
    await f.publisher.flush();
    assert.equal(f.sent.length, 1);
    assert.equal(f.row(1).acknowledgedRevision, 0);
    const [stuckRev1] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND });
    assert.equal(stuckRev1?.state, "executing");

    f.db.exec("DROP TRIGGER fail_room_work_all_updates_rev;");
    now += 1_000;
    f.operation(1);
    f.operation(1, { kind: "completed", outcome: "succeeded" });
    await f.publisher.flush();
    assert.equal(f.row(1).revision, 2);
    assert.equal(f.sent.length, 1, "newer revision inherits the recovered backoff deadline instead of dispatching at 1s");
    assert.equal(getEffect(f.db, stuckRev1!.id)?.state, "failed");
    const active = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND, states: ["prepared"] });
    assert.equal(active.length, 1);
    assert.equal(active[0]!.next_attempt_at_ms, Date.parse("2026-10-02T00:00:30Z"));

    now = Date.parse("2026-10-02T00:00:30Z");
    await f.publisher.flush();
    assert.equal(f.sent.length, 2, "rev 2 dispatches and succeeds without daemon restart");
    assert.equal(f.sent[1]!.revision, 2);
    assert.equal(f.row(1).acknowledgedRevision, 2);
  });

  await t.test("control: genuinely active in-flight executing upload is never recovered or superseded", async t => {
    const f = await fixture(t);
    let closing = false;
    let now = Date.parse("2026-10-02T00:00:00Z");
    const executor = new EffectExecutor({
      getDatabase: () => f.db,
      currentDaemonGeneration: () => 1,
      assertCurrent: async () => {},
      assertWriteFence: () => {},
      isClosing: () => closing,
      nowMs: () => now,
    });
    let started!: () => void;
    let release!: (result: RoomWorkPublishResult) => void;
    const inFlight = new Promise<void>(resolve => { started = resolve; });
    let holdFirst = true;
    const publisher = new RoomWorkPublisher(f.db, {
      ...f.options,
      isClosing: () => closing,
      now: () => now,
      effectExecutor: executor,
      publish: async (input) => {
        f.sent.push(input);
        if (holdFirst) {
          holdFirst = false;
          started();
          return new Promise<RoomWorkPublishResult>(resolve => { release = resolve; });
        }
        return "acknowledged";
      },
    });
    t.after(() => { closing = true; publisher.close(); executor.fence(); });

    f.captureMessage(1);
    f.receipts.stage(f.row(1), f.summary(1));
    const staged = f.row(1);
    const prepared = await executor.prepare({
      agent_id: "agent",
      kind: ROOM_WORK_PUBLISH_EFFECT_KIND,
      idempotency_key: roomWorkPublishIdempotencyKey({
        roomId: staged.roomId,
        sourceMessageId: staged.sourceMessageId,
        revision: staged.revision,
        digest: staged.digest!,
      }),
      payload: {
        room_id: staged.roomId,
        source_message_id: staged.sourceMessageId,
        attempt_id: staged.attemptId!,
        revision: staged.revision,
        digest: staged.digest!,
        review_page_index: null,
        review_page_total: null,
        review_page_digest: null,
      },
      retryable: true,
      max_attempts: 1_000_000,
    });

    const activeRun = executor.runEffect(prepared.effect.id);
    await inFlight;
    assert.equal(executor.isEffectActive(prepared.effect.id), true);
    assert.equal(getEffect(f.db, prepared.effect.id)?.state, "executing");

    // Advance local summary to rev 2 and run flush() well past RETRY_MS while rev 1 is genuinely live.
    f.operation(1);
    f.receipts.stage(f.row(1), f.summary(1));
    assert.equal(f.row(1).revision, 2);
    now += 60_000;
    await publisher.flush();
    assert.equal(f.sent.length, 1, "flush never duplicates or supersedes a genuinely active in-flight upload");
    assert.equal(getEffect(f.db, prepared.effect.id)?.state, "executing");

    release("acknowledged");
    const settled = await activeRun;
    assert.equal(settled.state, "completed");

    await publisher.flush();
    assert.equal(f.sent.length, 2, "once in-flight rev 1 finishes, rev 2 publishes cleanly");
    assert.equal(f.sent[1]!.revision, 2);
    assert.equal(f.row(1).acknowledgedRevision, 2);
  });
});

test("failed room_work_grouped_no_reply settlement recovers without daemon restart", async t => {
  await t.test("Layer 1: completion write failure rolls back peer receipt and reschedules retry", async t => {
    const f = await fixture(t);
    let now = Date.parse("2026-10-02T00:00:00Z");
    f.options.now = () => now;
    await settledPeerGroup(f);
    const calls: string[] = [];
    f.options.reportGroupedNoReply = async (input) => {
      calls.push(`${input.roomId}/${input.sourceMessageId}`);
      return "no_reply";
    };
    f.db.exec(`
      CREATE TRIGGER fail_grouped_complete
      BEFORE UPDATE OF state ON effects
      WHEN NEW.kind = '${ROOM_WORK_GROUPED_NO_REPLY_EFFECT_KIND}' AND NEW.state = 'completed'
      BEGIN SELECT RAISE(ABORT, 'simulated_grouped_complete_failure'); END;
    `);
    await f.publisher.flush();
    assert.equal(calls.length, 1);
    assert.equal(pendingGrouped(f.db).length, 1, "peer receipt rolled back on settlement write failure");
    assert.ok(f.diagnostics.includes("storage_unavailable"));
    const [effect] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_GROUPED_NO_REPLY_EFFECT_KIND });
    assert.equal(effect?.state, "prepared");
    assert.equal(effect?.next_attempt_at_ms, now + 30_000);

    f.db.exec("DROP TRIGGER fail_grouped_complete;");
    now += 1_000;
    await f.publisher.flush();
    assert.equal(calls.length, 1, "grouped retry obeys 30s backoff");

    now = Date.parse("2026-10-02T00:00:30Z");
    await f.publisher.flush();
    assert.equal(calls.length, 2);
    assert.deepEqual(pendingGrouped(f.db), []);
    assert.equal(getEffect(f.db, effect!.id)?.state, "completed");
  });

  await t.test("Layer 2: full update outage leaves grouped row executing and next flush recovers without restart", async t => {
    const f = await fixture(t);
    let now = Date.parse("2026-10-02T00:00:00Z");
    f.options.now = () => now;
    await settledPeerGroup(f);
    const calls: string[] = [];
    f.options.reportGroupedNoReply = async (input) => {
      calls.push(`${input.roomId}/${input.sourceMessageId}`);
      return "no_reply";
    };
    f.db.exec(`
      CREATE TRIGGER fail_grouped_all_updates
      BEFORE UPDATE ON effects
      WHEN OLD.kind = '${ROOM_WORK_GROUPED_NO_REPLY_EFFECT_KIND}' AND OLD.state = 'executing'
      BEGIN SELECT RAISE(ABORT, 'simulated_grouped_outage'); END;
    `);
    await f.publisher.flush();
    assert.equal(calls.length, 1);
    assert.equal(pendingGrouped(f.db).length, 1, "peer receipt rolled back");
    const [stuck] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_GROUPED_NO_REPLY_EFFECT_KIND });
    assert.equal(stuck?.state, "executing");

    f.db.exec("DROP TRIGGER fail_grouped_all_updates;");
    now += 1_000;
    await f.publisher.flush();
    assert.equal(calls.length, 1, "Layer 2 recovers grouped row to prepared with 30s deadline");
    assert.equal(getEffect(f.db, stuck!.id)?.state, "prepared");
    assert.equal(getEffect(f.db, stuck!.id)?.next_attempt_at_ms, Date.parse("2026-10-02T00:00:30Z"));

    now = Date.parse("2026-10-02T00:00:30Z");
    await f.publisher.flush();
    assert.equal(calls.length, 2, "grouped receipt retried and resolved without daemon restart");
    assert.deepEqual(pendingGrouped(f.db), []);
    assert.equal(getEffect(f.db, stuck!.id)?.state, "completed");
  });
});

test("superseding a revision transfers its durable retry deadline atomically even if replacement admission fails", async t => {
  const f = await fixture(t);
  let now = Date.parse("2026-10-02T00:00:00Z");
  const deadline = now + 30_000;
  f.options.now = () => now;
  f.options.publish = async input => { f.sent.push(input); throw new Error("offline"); };
  f.captureMessage(1);
  await f.publisher.flush();
  assert.equal(f.sent.length, 1);
  assert.equal(f.row(1).revision, 1);
  const [rev1Effect] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND });
  assert.equal(rev1Effect?.state, "prepared");
  assert.equal(rev1Effect?.next_attempt_at_ms, deadline);

  // Advance summary to rev 2 and block replacement admission in SQLite.
  now = Date.parse("2026-10-02T00:00:01Z");
  f.operation(1);
  f.operation(1, { kind: "completed", outcome: "succeeded" });
  f.db.exec(`
    CREATE TRIGGER fail_replacement_insert
    BEFORE INSERT ON effects
    WHEN NEW.kind = '${ROOM_WORK_PUBLISH_EFFECT_KIND}'
    BEGIN SELECT RAISE(ABORT, 'simulated_replacement_insert_failure'); END;
  `);
  await f.publisher.flush();
  assert.equal(f.row(1).revision, 2);
  assert.equal(f.sent.length, 1, "failed replacement admission never dispatches immediately");
  assert.ok(f.diagnostics.includes("storage_unavailable"));
  const afterRollback = getEffect(f.db, rev1Effect!.id)!;
  assert.equal(afterRollback.state, "prepared", "old prepared row is rolled back intact when replacement admission fails");
  assert.equal(afterRollback.next_attempt_at_ms, deadline, "durable retry deadline stays intact on rollback");
  assert.equal(listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND }).length, 1);

  // Drop fault at t = 2s: supersession now commits atomically and preserves the 30s deadline (no 2s retry).
  f.db.exec("DROP TRIGGER fail_replacement_insert;");
  now = Date.parse("2026-10-02T00:00:02Z");
  f.options.publish = async input => { f.sent.push(input); return "acknowledged"; };
  await f.publisher.flush();
  assert.equal(f.sent.length, 1, "replacement effect preserves the 30s deadline and does not retry at 2s");
  assert.equal(getEffect(f.db, rev1Effect!.id)?.state, "failed");
  const preparedAfter = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND, states: ["prepared"] });
  assert.equal(preparedAfter.length, 1);
  assert.equal(preparedAfter[0]!.next_attempt_at_ms, deadline);

  // Restart at t = 5s: deadline still honored across restart.
  f.restart();
  now = Date.parse("2026-10-02T00:00:05Z");
  await f.publisher.flush();
  assert.equal(f.sent.length, 1, "inherited retry deadline survives restart");

  // At t = 30s: rev 2 dispatches and settles cleanly.
  now = deadline;
  await f.publisher.flush();
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1]!.revision, 2);
  assert.equal(f.row(1).acknowledgedRevision, 2);
  assert.equal(getEffect(f.db, preparedAfter[0]!.id)?.state, "completed");
});

test("supersedeRoomWorkPublishEffects reuses an already-prepared replacement without violating effects_immutable_identity", async t => {
  const f = await fixture(t);
  const nowIso = "2026-10-02T00:00:05.000Z";
  const staleDeadline = Date.parse("2026-10-02T00:00:30.000Z");
  const digest1 = "1".repeat(64);
  const digest2 = "2".repeat(64);
  const staleKey = roomWorkPublishIdempotencyKey({ roomId: "room", sourceMessageId: "msg_1", revision: 1, digest: digest1 });
  const replacementKey = roomWorkPublishIdempotencyKey({ roomId: "room", sourceMessageId: "msg_1", revision: 2, digest: digest2 });

  f.db.prepare(`
    INSERT INTO effects (
      id, agent_id, kind, idempotency_key, epoch, state, payload, outcome,
      retryable, attempt_count, max_attempts, next_attempt_at_ms, last_error, created_at, updated_at
    ) VALUES (?, 'agent', ?, ?, 1, 'prepared', ?, NULL, 1, 1, 1000000, ?, 'publication_unavailable', ?, ?)
  `).run(
    "eff-stale-rev1",
    ROOM_WORK_PUBLISH_EFFECT_KIND,
    staleKey,
    JSON.stringify({
      attempt_id: "attempt-1",
      digest: digest1,
      review_page_digest: null,
      review_page_index: null,
      review_page_total: null,
      revision: 1,
      room_id: "room",
      source_message_id: "msg_1",
    }),
    staleDeadline,
    nowIso,
    nowIso,
  );
  f.db.prepare(`
    INSERT INTO effects (
      id, agent_id, kind, idempotency_key, epoch, state, payload, outcome,
      retryable, attempt_count, max_attempts, next_attempt_at_ms, last_error, created_at, updated_at
    ) VALUES (?, 'agent', ?, ?, 1, 'prepared', ?, NULL, 1, 0, 1000000, NULL, NULL, ?, ?)
  `).run(
    "eff-existing-rev2",
    ROOM_WORK_PUBLISH_EFFECT_KIND,
    replacementKey,
    JSON.stringify({
      attempt_id: "attempt-1",
      digest: digest2,
      review_page_digest: null,
      review_page_index: null,
      review_page_total: null,
      revision: 2,
      room_id: "room",
      source_message_id: "msg_1",
    }),
    nowIso,
    nowIso,
  );

  const result = supersedeRoomWorkPublishEffects(f.db, () => {}, {
    staleEffectIds: ["eff-stale-rev1"],
    replacement: {
      agent_id: "agent",
      idempotency_key: replacementKey,
      epoch: 1,
      payload: {
        room_id: "room",
        source_message_id: "msg_1",
        attempt_id: "attempt-1",
        revision: 2,
        digest: digest2,
        review_page_index: null,
        review_page_total: null,
        review_page_digest: null,
      },
    },
    nowIso,
  });

  assert.equal(result.created, false);
  assert.equal(result.effect.id, "eff-existing-rev2");
  assert.equal(result.effect.state, "prepared");
  assert.equal(result.effect.next_attempt_at_ms, null, "reused prepared replacement stays unchanged without violating immutability");
  assert.equal(getEffect(f.db, "eff-stale-rev1")?.state, "failed");
  assert.equal(getEffect(f.db, "eff-stale-rev1")?.last_error, "superseded_by_newer_revision");
});

test("downgrade/reupgrade and closed publications retire stranded prepared room-work rows with zero duplicate upload", async t => {
  const f = await fixture(t);
  let now = Date.parse("2026-10-02T00:00:00Z");
  f.options.now = () => now;
  f.options.publish = async input => { f.sent.push(input); throw new Error("503 unavailable"); };
  f.captureMessage(1);
  await f.publisher.flush();
  assert.equal(f.sent.length, 1);
  const [rev1Effect] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND, states: ["prepared"] });
  assert.ok(rev1Effect);

  // Simulate rollback to .16: legacy build uploads and acknowledges rev 1 directly,
  // leaving the newer build's prepared effect row stranded in `effects`.
  f.receipts.acknowledge(f.row(1));
  assert.equal(f.row(1).acknowledgedRevision, 1);

  // Reupgrade to .17: next flush must send ZERO duplicate HTTP and retire the stranded row.
  f.restart();
  f.options.publish = async input => { f.sent.push(input); return "acknowledged"; };
  now += 40_000;
  await f.publisher.flush();
  assert.equal(f.sent.length, 1, "reupgrade after legacy acknowledgement must not duplicate the upload");
  const retired = getEffect(f.db, rev1Effect.id)!;
  assert.equal(retired.state, "failed");
  assert.equal(retired.last_error, "publication_already_acknowledged");
  assert.deepEqual(
    listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND, states: ["prepared", "executing"] }),
    [],
    "no stranded active room-work journal row remains after downgrade/reupgrade",
  );

  // Also cover an agent with ZERO remaining open publications (e.g. externally stopped/conflict):
  // the sweep must still discover the agent via `effects` and retire its stranded row.
  f.fact(1, { state: "terminal", turnOutcome: "completed" });
  f.options.publish = async input => { f.sent.push(input); throw new Error("503 unavailable"); };
  f.captureMessage(2);
  await f.publisher.flush();
  assert.equal(f.sent.length, 2);
  const [rev2Effect] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND, states: ["prepared"] });
  assert.ok(rev2Effect);
  f.receipts.stop(f.row(1), "conflict");
  f.receipts.stop(f.row(2), "conflict");
  assert.equal(
    Number((f.db.prepare("SELECT COUNT(*) AS n FROM room_work_publications WHERE agent_id='agent' AND state='open'").get() as { n: number }).n),
    0,
  );
  f.restart();
  await f.publisher.flush();
  assert.equal(getEffect(f.db, rev2Effect.id)?.state, "failed");
  assert.equal(getEffect(f.db, rev2Effect.id)?.last_error, "publication_closed");
  assert.deepEqual(
    listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND, states: ["prepared", "executing"] }),
    [],
  );
});

test("externally resolved grouped receipt retires stranded prepared room_work_grouped_no_reply row", async t => {
  const f = await fixture(t);
  let now = Date.parse("2026-10-02T00:00:00Z");
  f.options.now = () => now;
  const child = await settledPeerGroup(f);
  let calls = 0;
  f.options.reportGroupedNoReply = async () => { calls += 1; throw new Error("503 unavailable"); };
  await f.publisher.flush();
  assert.equal(calls, 1);
  const [groupedEffect] = listEffectsForAgent(f.db, "agent", {
    kind: ROOM_WORK_GROUPED_NO_REPLY_EFFECT_KIND,
    states: ["prepared"],
  });
  assert.ok(groupedEffect);

  // Another path resolves the grouped receipt directly, leaving the prepared effect obsolete.
  resolvePeerReceipt(f.db, child.inbox_item_id, "no_reply", "2026-10-02T00:00:05.000Z");
  f.options.reportGroupedNoReply = async () => { calls += 1; return "no_reply"; };
  now += 5_000;
  await f.publisher.flush();
  assert.equal(calls, 1, "resolved grouped receipt must not be reported again");
  assert.equal(getEffect(f.db, groupedEffect.id)?.state, "failed");
  assert.equal(getEffect(f.db, groupedEffect.id)?.last_error, "grouped_receipt_already_resolved");
  assert.deepEqual(
    listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_GROUPED_NO_REPLY_EFFECT_KIND, states: ["prepared", "executing"] }),
    [],
  );
});

test("temporary missing authority preserves retries while room move retires old-room prepared effects", async t => {
  const f = await fixture(t);
  let now = Date.parse("2026-10-02T00:00:00Z");
  const deadline = now + 30_000;
  f.options.now = () => now;
  f.captureMessage(1);
  await settledPeerGroup(f);
  let groupedCalls = 0;
  f.options.publish = async input => { f.sent.push(input); throw new Error("503 unavailable"); };
  f.options.reportGroupedNoReply = async () => { groupedCalls += 1; throw new Error("503 unavailable"); };
  await f.publisher.flush();
  assert.equal(f.sent.length, 1);
  assert.equal(groupedCalls, 1);
  const [pubEffect] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND, states: ["prepared"] });
  const [grpEffect] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_GROUPED_NO_REPLY_EFFECT_KIND, states: ["prepared"] });
  assert.ok(pubEffect && grpEffect);
  assert.equal(pubEffect.next_attempt_at_ms, deadline);
  assert.equal(grpEffect.next_attempt_at_ms, deadline);

  // Temporary missing authority (stopped agent / restart / handoff) must preserve prepared rows and deadlines.
  f.custody.deleteHostGrant("agent");
  f.custody.deleteWorkerAuthorization("agent");
  now += 5_000;
  await f.publisher.flush();
  assert.equal(getEffect(f.db, pubEffect.id)?.state, "prepared");
  assert.equal(getEffect(f.db, pubEffect.id)?.next_attempt_at_ms, deadline);
  assert.equal(getEffect(f.db, grpEffect.id)?.state, "prepared");
  assert.equal(getEffect(f.db, grpEffect.id)?.next_attempt_at_ms, deadline);

  // Restoring authority for the same room lets both retries succeed on schedule.
  f.custody.installHostGrant(f.grant);
  f.custody.installWorkerAuthorization(f.worker);
  f.options.publish = async input => { f.sent.push(input); return "acknowledged"; };
  f.options.reportGroupedNoReply = async () => { groupedCalls += 1; return "no_reply"; };
  now = deadline;
  await f.publisher.flush();
  assert.equal(f.sent.length, 2);
  assert.equal(groupedCalls, 2);
  assert.equal(getEffect(f.db, pubEffect.id)?.state, "completed");
  assert.equal(getEffect(f.db, grpEffect.id)?.state, "completed");

  // Durable room move (live matching grant + worker authority in room-2) retires old-room prepared rows.
  f.fact(1, { state: "terminal", turnOutcome: "completed" });
  f.options.publish = async input => { f.sent.push(input); throw new Error("503 unavailable"); };
  f.options.reportGroupedNoReply = async () => { groupedCalls += 1; throw new Error("503 unavailable"); };
  f.captureMessage(2);
  await settledPeerGroup(f, "room", 20);
  await f.publisher.flush();
  const [pubMoved] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND, states: ["prepared"] });
  const [grpMoved] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_GROUPED_NO_REPLY_EFFECT_KIND, states: ["prepared"] });
  assert.ok(pubMoved && grpMoved);

  f.custody.installHostGrant({ ...f.grant, roomId: "room-2" });
  f.custody.installWorkerAuthorization({
    ...f.worker,
    roomId: "room-2",
    agentSession: { ...f.worker.agentSession!, room_id: "room-2" },
  });
  await f.publisher.flush();
  assert.equal(getEffect(f.db, pubMoved.id)?.state, "failed");
  assert.equal(getEffect(f.db, pubMoved.id)?.last_error, "room_origin_superseded");
  assert.equal(getEffect(f.db, grpMoved.id)?.state, "failed");
  assert.equal(getEffect(f.db, grpMoved.id)?.last_error, "room_origin_superseded");
});

test("recoverInactiveExecutingForAgent protects genuinely active uploads while recovering orphaned executing rows", async t => {
  const f = await fixture(t);
  let closing = false;
  const nowMs = Date.parse("2026-10-02T00:00:00Z");
  const executor = new EffectExecutor({
    getDatabase: () => f.db,
    currentDaemonGeneration: () => 1,
    assertCurrent: async () => {},
    assertWriteFence: () => {},
    isClosing: () => closing,
    nowMs: () => nowMs,
  });
  let started!: () => void;
  let release!: (result: RoomWorkPublishResult) => void;
  const inFlight = new Promise<void>(resolve => { started = resolve; });
  const publisher = new RoomWorkPublisher(f.db, {
    ...f.options,
    isClosing: () => closing,
    now: () => nowMs,
    effectExecutor: executor,
    publish: async (input) => {
      f.sent.push(input);
      started();
      return new Promise<RoomWorkPublishResult>(resolve => { release = resolve; });
    },
  });
  t.after(() => { closing = true; publisher.close(); executor.fence(); });

  f.captureMessage(1);
  const flushing = publisher.flush();
  await inFlight;
  const [liveEffect] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND, states: ["executing"] });
  assert.ok(liveEffect);

  // Also seed an orphaned inactive `executing` grouped row (no in-flight promise in executor).
  f.db.prepare(`
    INSERT INTO effects (
      id, agent_id, kind, idempotency_key, epoch, state, payload, outcome,
      retryable, attempt_count, max_attempts, next_attempt_at_ms, last_error, created_at, updated_at
    ) VALUES ('eff-orphan-grouped', 'agent', ?, 'rwg:v1:orphan', 1, 'executing', ?, NULL, 1, 1, 1000000, NULL, NULL, ?, ?)
  `).run(
    ROOM_WORK_GROUPED_NO_REPLY_EFFECT_KIND,
    JSON.stringify({ inbox_item_id: "inbox-orphan", room_id: "room", source_message_id: "msg_99" }),
    "2026-10-02T00:00:00.000Z",
    "2026-10-02T00:00:00.000Z",
  );

  const recovered = publisher.recoverInactiveExecutingForAgent("agent");
  assert.equal(recovered, 1, "only the orphaned executing row is recovered");
  assert.equal(getEffect(f.db, liveEffect.id)?.state, "executing", "genuinely active in-flight execution stays protected");
  assert.equal(getEffect(f.db, "eff-orphan-grouped")?.state, "prepared", "orphaned executing row recovers to prepared");

  release("acknowledged");
  await flushing;
  assert.equal(getEffect(f.db, liveEffect.id)?.state, "completed");
});

test("real RoomMoveCoordinator rollback preserves source-room retries across intermediate boundaries while terminal active move retires them", async t => {
  const f = await fixture(t);
  let now = Date.parse("2026-10-02T00:00:00Z");
  const deadline = now + 30_000;
  f.options.now = () => now;

  const manifestStore = new ManifestStore(f.path);
  manifestStore.attachDatabase(f.db);
  const inboxStore = new SupervisedAgentInboxStore(f.path);
  inboxStore.attachDatabase(f.db);
  const bindingStore = new WorkerBindingStore(f.path, undefined, f.path);
  bindingStore.attachDatabase(f.db);

  await manifestStore.write([{
    id: "agent",
    room_id: "room",
    display_name: "Agent",
    provider: "codex",
    model: null,
    charter: "Handle room work.",
    desired_state: "running",
    observed_state: "working",
    condition: "none",
    permission_profile_id: null,
    delivery_mode: "daemon_inbox",
    created_by: "user-1",
    created_at: "2026-10-02T00:00:00.000Z",
    work_attempt_id: "workspace",
    provider_ref: {
      work_attempt_id: "workspace",
      provider_continuation_id: "conversation",
      provider_connection: null,
      execution_generation_id: "generation",
    },
    last_worker_binding: {
      agent_session_id: "session",
      work_attempt_id: "workspace",
      execution_generation_id: "generation",
      updated_at: "2026-10-02T00:00:00.000Z",
    },
  }]);
  await bindingStore.bind({
    entry_id: "agent",
    room_id: "room",
    work_attempt_id: "workspace",
    execution_generation_id: "generation",
    agent_session_id: "session",
    api_url: f.grant.apiUrl,
    agent_session_token: "source-bearer",
  });

  const gate = new EntryConcurrencyGate({ isHandoffScheduled: () => false });
  const coordinator = new RoomMoveCoordinator({
    store: manifestStore,
    inbox: inboxStore,
    bindings: bindingStore,
    runtimeCustody: f.custody,
    deliveryHttp: {
      joinRoom: async ({ roomId }) => ({ roomId }),
      latest: async () => ({ messages: [{ id: "msg_99" }] }),
    },
    authority: {
      currentGeneration: () => 1,
      isHandoffScheduled: () => false,
      assertCurrent: async () => {},
      ownsDaemonGeneration: async (gen) => gen === 1,
      fenceCommit: async (commit) => { await commit(); },
    },
    entryConcurrency: gate,
    serializeEntry: async (_entryId, operation) => operation(),
    updateManifestEntry: async (entryId, update) => {
      const loaded = await manifestStore.getEntryWithVersion(entryId);
      assert.ok(loaded);
      const saved = await manifestStore.replaceEntry(loaded.version, update(loaded.entry));
      return saved.entry;
    },
    currentHandle: () => ({
      workAttemptId: "workspace",
      providerContinuationId: "conversation",
      providerConnection: null,
      executionGenerationId: "generation",
    } as never),
    pauseIngress: () => {},
    restartDelivery: async () => {},
    scheduleRecovery: () => {},
    nowIso: () => new Date(now).toISOString(),
  });
  const moveExecutor = new EffectExecutor({
    getDatabase: () => (f.db.isOpen ? f.db : null),
    currentDaemonGeneration: () => 1,
    assertCurrent: async () => {},
    assertWriteFence: () => {},
    isClosing: () => false,
    nowMs: () => now,
  });
  t.after(() => moveExecutor.fence());
  coordinator.attachEffectExecutor(moveExecutor, f.db, () => {});

  // 1. Fail both summary upload and grouped peer report at t=0 -> both prepared with 30s backoff.
  f.captureMessage(1);
  await settledPeerGroup(f, "room", 10);
  let groupedCalls = 0;
  f.options.publish = async input => { f.sent.push(input); throw new Error("503 unavailable"); };
  f.options.reportGroupedNoReply = async () => { groupedCalls += 1; throw new Error("503 unavailable"); };
  await f.publisher.flush();
  assert.equal(f.sent.length, 1);
  assert.equal(groupedCalls, 1);
  const [pubEffect] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND, states: ["prepared"] });
  const [grpEffect] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_GROUPED_NO_REPLY_EFFECT_KIND, states: ["prepared"] });
  assert.ok(pubEffect && grpEffect);
  assert.equal(pubEffect.next_attempt_at_ms, deadline);
  assert.equal(grpEffect.next_attempt_at_ms, deadline);

  // 2. Boundary 1: destination membership committed (`rotating_credentials`, agents.room_id='room-2') + missing authority.
  const preparedMove = await coordinator.prepareInspector({
    entryId: "agent",
    destinationRoomId: "room-2",
    requestId: "rb-1",
    daemonGeneration: 1,
  });
  const rotatingMove = await coordinator.commitInspector({
    operationId: preparedMove.operation_id,
    entryId: "agent",
    daemonGeneration: 1,
  });
  assert.equal(rotatingMove.phase, "rotating_credentials");
  assert.equal((await manifestStore.getEntry("agent"))?.room_id, "room-2");
  f.custody.deleteHostGrant("agent");
  f.custody.deleteWorkerAuthorization("agent");
  now += 2_000;
  await f.publisher.flush();
  assert.equal(getEffect(f.db, pubEffect.id)?.state, "prepared", "summary retry survives rotating_credentials with destination room_id");
  assert.equal(getEffect(f.db, pubEffect.id)?.next_attempt_at_ms, deadline);
  assert.equal(getEffect(f.db, grpEffect.id)?.state, "prepared", "grouped retry survives rotating_credentials with destination room_id");
  assert.equal(getEffect(f.db, grpEffect.id)?.next_attempt_at_ms, deadline);

  // 3. Boundary 2: rollback_required restores source agents.room_id='room' while destination custody is still live.
  const rollbackMove = await coordinator.rollbackInspector({
    operationId: rotatingMove.operation_id,
    entryId: "agent",
    daemonGeneration: 1,
    detail: "destination mint failed",
  });
  assert.equal(rollbackMove.phase, "rollback_required");
  assert.equal((await manifestStore.getEntry("agent"))?.room_id, "room");
  f.custody.installHostGrant({ ...f.grant, roomId: "room-2" });
  f.custody.installWorkerAuthorization({
    ...f.worker,
    roomId: "room-2",
    agentSession: { ...f.worker.agentSession!, room_id: "room-2" },
  });
  now += 2_000;
  await f.publisher.flush();
  assert.equal(getEffect(f.db, pubEffect.id)?.state, "prepared", "summary retry survives rollback_required before destination custody clears");
  assert.equal(getEffect(f.db, pubEffect.id)?.next_attempt_at_ms, deadline);
  assert.equal(getEffect(f.db, grpEffect.id)?.state, "prepared", "grouped retry survives rollback_required before destination custody clears");
  assert.equal(getEffect(f.db, grpEffect.id)?.next_attempt_at_ms, deadline);

  // 4. Complete compensation rollback -> move becomes failed, source custody restored, both retries succeed at deadline.
  const failedMove = await coordinator.commitInspector({
    operationId: rollbackMove.operation_id,
    entryId: "agent",
    daemonGeneration: 1,
  });
  assert.equal(failedMove.phase, "failed");
  assert.equal((await manifestStore.getEntry("agent"))?.room_id, "room");
  f.custody.installHostGrant(f.grant);
  f.custody.installWorkerAuthorization(f.worker);
  f.options.publish = async input => { f.sent.push(input); return "acknowledged"; };
  f.options.reportGroupedNoReply = async () => { groupedCalls += 1; return "no_reply"; };
  now = deadline;
  await f.publisher.flush();
  assert.equal(f.sent.length, 2, "summary retries and succeeds after room-move rollback");
  assert.equal(f.row(1).acknowledgedRevision, 1);
  assert.equal(groupedCalls, 2, "grouped receipt retries and succeeds after room-move rollback");
  assert.deepEqual(pendingGrouped(f.db), []);
  assert.equal(getEffect(f.db, pubEffect.id)?.state, "completed");
  assert.equal(getEffect(f.db, grpEffect.id)?.state, "completed");

  // 5. Successful terminal room move (`active`) retires source-room prepared rows atomically,
  // and durable agents.room_id mismatch retires any later stray source-room row even without live authority.
  f.fact(1, { state: "terminal", turnOutcome: "completed" });
  f.captureMessage(2);
  await settledPeerGroup(f, "room", 20);
  f.options.publish = async input => { f.sent.push(input); throw new Error("503 unavailable"); };
  f.options.reportGroupedNoReply = async () => { groupedCalls += 1; throw new Error("503 unavailable"); };
  await f.publisher.flush();
  const [pubMove2] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_PUBLISH_EFFECT_KIND, states: ["prepared"] });
  const [grpMove2] = listEffectsForAgent(f.db, "agent", { kind: ROOM_WORK_GROUPED_NO_REPLY_EFFECT_KIND, states: ["prepared"] });
  assert.ok(pubMove2 && grpMove2);

  const okPrepared = await coordinator.prepareInspector({
    entryId: "agent",
    destinationRoomId: "room-2",
    requestId: "ok-1",
    daemonGeneration: 1,
  });
  const okRotating = await coordinator.commitInspector({
    operationId: okPrepared.operation_id,
    entryId: "agent",
    daemonGeneration: 1,
  });
  assert.equal(okRotating.phase, "rotating_credentials");
  await coordinator.acknowledgeSourceRevocation({
    operationId: okRotating.operation_id,
    entryId: "agent",
    daemonGeneration: 1,
    sourceAgentSessionId: "session",
  });
  f.custody.installHostGrant({ ...f.grant, roomId: "room-2" });
  await bindingStore.bind({
    entry_id: "agent",
    room_id: "room-2",
    work_attempt_id: "workspace",
    execution_generation_id: "generation",
    agent_session_id: "session-dest",
    api_url: f.grant.apiUrl,
    agent_session_token: "dest-bearer",
  });
  const activeMove = await coordinator.commitInspector({
    operationId: okRotating.operation_id,
    entryId: "agent",
    daemonGeneration: 1,
  });
  assert.equal(activeMove.phase, "active");
  assert.equal(getEffect(f.db, pubMove2.id)?.state, "failed");
  assert.equal(getEffect(f.db, pubMove2.id)?.last_error, "room_moved");
  assert.equal(getEffect(f.db, grpMove2.id)?.state, "failed");
  assert.equal(getEffect(f.db, grpMove2.id)?.last_error, "room_moved");

  // Stray old-room prepared row after terminal active move is retired by durable agents.room_id even with missing custody.
  f.db.prepare(`
    INSERT INTO effects (
      id, agent_id, kind, idempotency_key, epoch, state, payload, outcome,
      retryable, attempt_count, max_attempts, next_attempt_at_ms, last_error, created_at, updated_at
    ) VALUES ('eff-stray-old-room', 'agent', ?, 'rw:v1:stray-old-room', 1, 'prepared', ?, NULL, 1, 1, 1000000, ?, 'publication_unavailable', ?, ?)
  `).run(
    ROOM_WORK_PUBLISH_EFFECT_KIND,
    JSON.stringify({
      attempt_id: f.row(2).attemptId,
      digest: f.row(2).digest,
      review_page_digest: null,
      review_page_index: null,
      review_page_total: null,
      revision: f.row(2).revision,
      room_id: "room",
      source_message_id: "msg_2",
    }),
    now + 30_000,
    new Date(now).toISOString(),
    new Date(now).toISOString(),
  );
  f.custody.deleteHostGrant("agent");
  f.custody.deleteWorkerAuthorization("agent");
  await f.publisher.flush();
  assert.equal(getEffect(f.db, "eff-stray-old-room")?.state, "failed");
  assert.equal(getEffect(f.db, "eff-stray-old-room")?.last_error, "room_moved");
});
