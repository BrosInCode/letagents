import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SupervisedAgentInboxStore } from "../supervised-agent-inbox-store.js";
import { WorkerBindingStore } from "../worker-binding-store.js";
import {
  TEST_PROVIDER_TURN_AUTHORITY,
  fixture,
  seedActiveAgent,
} from "./supervised-agent-inbox-store.fixture.js";

test("poll ingestion advances its cursor atomically, deduplicates replay, and retains FIFO", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-07-20T12:00:00.000Z");
    const first = await store.ingestPoll({ agent_id: "stone", room_id: "room", last_observed_message_id: "2", messages: [
      { source_message_id: "1", source_message: { text: "one" }, activation: { for_current_agent: true } },
      { source_message_id: "2", source_message: { text: "two" }, activation: { for_current_agent: true } },
    ] });
    assert.deepEqual(first.map((item) => item.fifo_sequence), [1, 2]);
    const replay = await store.ingestPoll({ agent_id: "stone", room_id: "room", last_observed_message_id: "3", messages: [
      { source_message_id: "2", source_message: { text: "changed but ignored" }, activation: { for_current_agent: true } },
      { source_message_id: "3", source_message: { text: "three" }, activation: { for_current_agent: true } },
    ] });
    assert.deepEqual(replay.map((item) => item.fifo_sequence), [2, 3]);
    assert.equal((await store.cursor("stone"))?.last_observed_message_id, "3");
    await store.ingestPoll({ agent_id: "stone", room_id: "room", last_observed_message_id: null, messages: [] });
    assert.equal((await store.cursor("stone"))?.last_observed_message_id, "3", "a replay without a cursor cannot regress durable progress");
    await store.ingestPoll({ agent_id: "stone", room_id: "room", last_observed_message_id: "1", messages: [] });
    assert.equal((await store.cursor("stone"))?.last_observed_message_id, "3", "a delayed older poll cannot regress the cursor");
    await assert.rejects(() => store.ingestPoll({ agent_id: "stone", room_id: "room", expected_cursor: "2", last_observed_message_id: "4", messages: [] }), /cursor changed/);
    assert.equal((await store.head("stone"))?.source_message_id, "1");
    assert.match(first[0]!.action_id, /stone:room:1:action:v1$/);
    assert.match(first[0]!.reply_client_message_id, /stone:room:1:reply:v1$/);
    await store.close();
  } finally { await env.cleanup(); }
});

test("message interventions require exact native-turn, message, room and execution authority", async () => {
  const env = await fixture();
  const store = new SupervisedAgentInboxStore(env.database);
  try {
    await seedActiveAgent(env, { agentId: "stone", roomId: "room", workAttemptId: "attempt",
      executionGenerationId: "generation", providerContinuationId: "continuation" });
    const [item] = await store.ingestPoll({ agent_id: "stone", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "Fix auth" }, activation: {} }] });
    await store.transition(item!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(item!.inbox_item_id, "native-1", TEST_PROVIDER_TURN_AUTHORITY);
    const database = new DatabaseSync(env.database);
    try {
      const baseControl: Record<string, unknown> = {
        action_id: "control-1",
        action_sequence: 1,
        work_attempt_id: "attempt",
        execution_generation_id: "generation",
        target_room_id: "room",
        target_source_message_id: "1",
        target_provider_continuation_id: "continuation",
        inbox_item_id: item!.inbox_item_id,
        provider_turn_id: "native-1",
        has_correction: true,
        correction_text: "Keep the API unchanged",
        correction_strategy: "native",
        operator_resolution: null,
        status: "uncertain",
        capability: "native_interrupt",
        interrupted: null,
        resumed: null,
        state: null,
        stages: [],
        error: null,
        recorded_at: "2026-09-20T09:00:00.000Z",
        updated_at: "2026-09-20T09:00:00.000Z",
      };
      const writeControl = (control: Record<string, unknown>) => {
        database.prepare(`UPDATE agents SET last_turn_control_sequence=1,
          turn_control_inbox_item_id=?, turn_control_status=?, turn_control_json=?
          WHERE agent_id='stone'`).run(item!.inbox_item_id, String(control.status), JSON.stringify(control));
      };
      writeControl(baseControl);
      assert.equal((await store.detail("stone", "room", "1")).latest_intervention?.status, "uncertain");
      assert.equal((await store.detail("stone", "room", "1")).latest_intervention?.correctionText, "Keep the API unchanged");
      for (const field of [
        "provider_turn_id", "target_source_message_id", "target_room_id",
        "work_attempt_id", "execution_generation_id", "target_provider_continuation_id",
      ]) {
        writeControl({ ...baseControl, [field]: "different" });
        assert.equal((await store.detail("stone", "room", "1")).latest_intervention, null, field);
        writeControl(baseControl);
      }
    } finally { database.close(); }
  } finally { await store.close(); await env.cleanup(); }
});

test("a successful poll exposes received work and observing health in one notification", async () => {
  const env = await fixture();
  let observer: DatabaseSync | null = null;
  const snapshots: Array<{ inboxCount: number; state: string | null; detail: string | null; generation: string | null }> = [];
  const store = new SupervisedAgentInboxStore(
    env.database,
    () => "2026-08-28T00:28:08.282Z",
    () => {
      if (!observer) return;
      const inbox = observer.prepare("SELECT COUNT(*) AS count FROM inbox_items WHERE agent_id=?").get("cloudfern") as Record<string, unknown>;
      const health = observer.prepare("SELECT state,detail,execution_generation_id FROM supervised_agent_ingress_health WHERE agent_id=?").get("cloudfern") as Record<string, unknown> | undefined;
      snapshots.push({
        inboxCount: Number(inbox.count),
        state: health ? String(health.state) : null,
        detail: health?.detail === null || health?.detail === undefined ? null : String(health.detail),
        generation: health ? String(health.execution_generation_id) : null,
      });
    },
  );
  try {
    await store.setIngressHealth({
      agent_id: "cloudfern",
      room_id: "focus_82",
      execution_generation_id: "generation-current",
      state: "backoff",
      detail: "fetch failed",
    });
    observer = new DatabaseSync(env.database);

    await store.ingestSuccessfulPoll({
      agent_id: "cloudfern",
      room_id: "focus_82",
      execution_generation_id: "generation-current",
      last_observed_message_id: "5",
      messages: [{ source_message_id: "5", source_message: { text: "just checking if you are alive" }, activation: {} }],
    });

    assert.deepEqual(snapshots, [{
      inboxCount: 1,
      state: "observing",
      detail: null,
      generation: "generation-current",
    }], "no observer can see the new message paired with the previous backoff state");
  } finally {
    observer?.close();
    await store.close();
    await env.cleanup();
  }
});

test("unchanged empty successful polls preserve durable state without notifications and still validate ingress", async () => {
  const env = await fixture();
  let timestamp = "2026-09-20T00:00:00.000Z";
  const notifications: Array<string | undefined> = [];
  const store = new SupervisedAgentInboxStore(env.database, () => timestamp, (agentId) => notifications.push(agentId));
  let observer: DatabaseSync | undefined;
  const poll = { agent_id: "quiet", room_id: "room", execution_generation_id: "generation",
    last_observed_message_id: "1", expected_cursor: "1", messages: [] };
  try {
    await store.ingestSuccessfulPoll({ ...poll, expected_cursor: null,
      messages: [{ source_message_id: "1", source_message: { text: "retained" }, activation: {} }] });
    assert.deepEqual(notifications, ["quiet"]);
    notifications.length = 0;
    observer = new DatabaseSync(env.database);
    const state = () => ["supervised_agent_ingress_cursors", "supervised_agent_ingress_health", "supervised_agent_history_boundaries"]
      .map((table) => observer!.prepare(`SELECT * FROM ${table}`).all());
    const before = state();
    const version = observer.prepare("PRAGMA data_version").get()!.data_version;
    timestamp = "2026-09-21T00:00:00.000Z";
    for (const cursor of ["1", "0", null]) {
      assert.deepEqual(await store.ingestSuccessfulPoll({ ...poll, last_observed_message_id: cursor }), []);
    }
    assert.deepEqual(state(), before, "idle polling does not rewrite timestamps or prune history boundaries");
    assert.equal(observer.prepare("PRAGMA data_version").get()!.data_version, version, "no SQLite pages changed");
    assert.deepEqual(notifications, []);
    await assert.rejects(store.ingestSuccessfulPoll({ ...poll, expected_cursor: "0" }), /cursor changed/);
    await assert.rejects(store.ingestSuccessfulPoll({ ...poll, room_id: "other" }), /ingress room changed/);
    await assert.rejects(store.ingestSuccessfulPoll({ ...poll, last_observed_message_id: "invalid" }), /numeric room message/);
    assert.deepEqual(notifications, []);

    await store.ingestSuccessfulPoll({ ...poll, execution_generation_id: "replacement" });
    assert.equal((await store.ingressHealth("quiet"))?.execution_generation_id, "replacement");
    assert.deepEqual(notifications, ["quiet"], "generation changes cannot take the no-op path");
    await store.setIngressHealth({ agent_id: "quiet", room_id: "room", execution_generation_id: "replacement", state: "backoff", detail: "retry" });
    notifications.length = 0;
    await store.ingestSuccessfulPoll({ ...poll, execution_generation_id: "replacement" });
    assert.deepEqual(await store.ingressHealth("quiet"), { room_id: "room", execution_generation_id: "replacement", state: "observing", detail: null });
    assert.deepEqual(notifications, ["quiet"], "an empty recovery poll clears backoff and notifies after commit");

    notifications.length = 0;
    await store.ingestSuccessfulPoll({ ...poll, execution_generation_id: "replacement", last_observed_message_id: "502",
      observed_messages: Array.from({ length: 501 }, (_, index) => ({ source_message_id: String(index + 2),
        source_message: {}, activation: {}, activation_decision: "ignore" })) });
    assert.equal((await store.cursor("quiet"))?.last_observed_message_id, "502");
    assert.equal(observer.prepare("SELECT COUNT(*) AS n FROM supervised_agent_observed_messages WHERE agent_id='quiet'").get()!.n, 501,
      "silent growth is pruned to 500 recent observations plus the active message's pinned provenance");
    assert.deepEqual(notifications, ["quiet"]);
  } finally { observer?.close(); await store.close(); await env.cleanup(); }
});

test("new-source observation follows commit and excludes replay, synthetic insertion and rolled-back polls", async () => {
  const env = await fixture();
  const store = new SupervisedAgentInboxStore(env.database);
  let observer: DatabaseSync | undefined;
  const snapshots: Array<{ ids: string[]; persisted: string[]; cursor: string | null }> = [];
  let throwHint = false;
  const onInserted = (ids: readonly string[]) => {
    snapshots.push({ ids: [...ids],
      persisted: observer!.prepare("SELECT source_message_id FROM inbox_items ORDER BY fifo_sequence").all().map(row => String(row.source_message_id)),
      cursor: observer!.prepare("SELECT last_observed_message_id FROM supervised_agent_ingress_cursors WHERE agent_id='stone'").get()?.last_observed_message_id as string | null });
    if (throwHint) throw new Error("optional observer unavailable");
  };
  const message = (source_message_id: string) => ({ source_message_id, source_message: {}, activation: {} });
  const poll = { agent_id: "stone", room_id: "room", execution_generation_id: "generation", onInserted };
  try {
    await store.bootstrapCursor({ agent_id: "stone", room_id: "room", last_observed_message_id: null });
    observer = new DatabaseSync(env.database);
    await store.ingestSuccessfulPoll({ ...poll, last_observed_message_id: "msg_2", messages: [message("msg_1"), message("noncanonical")],
      observed_messages: [{ ...message("msg_2"), activation_decision: "silent" }] });
    assert.deepEqual(snapshots, [{ ids: ["msg_1", "noncanonical"], persisted: ["msg_1", "noncanonical"], cursor: "msg_2" }],
      "a separate connection sees committed rows/cursor; canonical filtering belongs to the publisher, not ingress");
    await store.ingestSuccessfulPoll({ ...poll, last_observed_message_id: "msg_2", messages: [message("msg_1"), message("noncanonical")] });
    const synthetic = { agent_id: "stone", room_id: "room", ...message("initial"), onInserted };
    await store.enqueueInitialMessage(synthetic);
    await store.enqueueCorrection({ ...synthetic, source_message_id: "correction" });
    assert.equal(snapshots.length, 1, "replay and synthetic routes never reopen attribution");

    throwHint = true;
    await store.ingestSuccessfulPoll({ ...poll, last_observed_message_id: "msg_3", messages: [message("msg_1"), message("msg_3")] });
    assert.deepEqual(snapshots[1], { ids: ["msg_3"], persisted: ["msg_1", "noncanonical", "initial", "correction", "msg_3"], cursor: "msg_3" });
    assert.equal((await store.cursor("stone"))?.last_observed_message_id, "msg_3", "observer failure cannot reject committed ingress");
    await store.ingestSuccessfulPoll({ ...poll, last_observed_message_id: "msg_3", messages: [message("msg_2")] });
    assert.equal(snapshots.length, 2, "an older observed/pruned source is not fresh attribution just because its inbox row was absent");
    assert.ok(observer.prepare("SELECT 1 FROM inbox_items WHERE source_message_id='msg_2'").get(), "observation never changes ingestion behavior");
    observer.exec(`CREATE TRIGGER reject_second_observed_source BEFORE INSERT ON inbox_items
      WHEN NEW.source_message_id='msg_5' BEGIN SELECT RAISE(ABORT,'rejected second source'); END;`);
    await assert.rejects(store.ingestSuccessfulPoll({ ...poll, last_observed_message_id: "msg_5", messages: [message("msg_4"), message("msg_5")] }), /rejected second source/);
    assert.equal(snapshots.length, 2, "even an earlier INSERT in a failed batch cannot publish a hint");
    assert.equal(observer.prepare("SELECT COUNT(*) n FROM inbox_items WHERE source_message_id IN ('msg_4','msg_5')").get()!.n, 0);
    assert.equal((await store.cursor("stone"))?.last_observed_message_id, "msg_3");
  } finally { observer?.close(); await store.close(); await env.cleanup(); }
});

test("the same source id in separate rooms remains separate durable inbox and observed context", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    const [first] = await store.ingestPoll({
      agent_id: "stone", room_id: "room_a", last_observed_message_id: "msg_1",
      messages: [{ source_message_id: "msg_1", source_message: { text: "first room" }, activation: {} }],
      observed_messages: [{ source_message_id: "msg_1", source_message: { text: "first room" }, activation: {}, activation_decision: "activate" }],
    });
    await store.commitRoomMoveQueue({ agent_id: "stone", old_room_id: "room_a", after_fifo_sequence: first!.fifo_sequence });
    const [second] = await store.ingestPoll({
      agent_id: "stone", room_id: "room_b", last_observed_message_id: "msg_1",
      messages: [{ source_message_id: "msg_1", source_message: { text: "second room" }, activation: {} }],
      observed_messages: [{ source_message_id: "msg_1", source_message: { text: "second room" }, activation: {}, activation_decision: "activate" }],
    });
    assert.ok(first && second);
    assert.notEqual(first.inbox_item_id, second.inbox_item_id);
    assert.notEqual(first.action_id, second.action_id);
    assert.notEqual(first.reply_client_message_id, second.reply_client_message_id);
    assert.match(first.action_id, /stone:room_a:msg_1:action:v1$/);
    assert.match(second.reply_client_message_id, /stone:room_b:msg_1:reply:v1$/);
    assert.equal((await store.detail("stone", "room_a", "msg_1")).source_message?.text, "first room");
    assert.equal((await store.detail("stone", "room_b", "msg_1")).source_message?.text, "second room");
    assert.equal((await store.observedContext("stone", "room_a"))[0]?.source_message_id, "msg_1");
    assert.equal((await store.observedContext("stone", "room_b"))[0]?.source_message_id, "msg_1");
    await store.close();
  } finally { await env.cleanup(); }
});

test("ingress cannot silently change an agent room and a non-head cannot block", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    const [first] = await store.ingestPoll({ agent_id: "stone", room_id: "room_A", last_observed_message_id: "1", messages: [{ source_message_id: "1", source_message: {}, activation: {} }] });
    const [second] = await store.ingestPoll({ agent_id: "stone", room_id: "room_A", last_observed_message_id: "2", messages: [{ source_message_id: "2", source_message: {}, activation: {} }] });
    await assert.rejects(() => store.ingestPoll({ agent_id: "stone", room_id: "room_B", last_observed_message_id: "3", messages: [] }), /room changed/);
    await assert.rejects(() => store.transition(second!.inbox_item_id, "blocked", { last_error: "must not hide head" }), /current FIFO head/);
    await store.transition(first!.inbox_item_id, "dispatching");
    await store.transition(first!.inbox_item_id, "blocked", { last_error: "actual head" });
    assert.equal((await store.receipts("stone"))[1]!.blocked_by_inbox_item_id, first!.inbox_item_id);
    await store.close();
  } finally { await env.cleanup(); }
});

test("worker session secrets are memory-only and must be re-delivered after reopen", async () => {
  const env = await fixture(); try {
    const token = "do-not-write-this-secret-to-sqlite";
    const store = new WorkerBindingStore(env.legacy, undefined, env.database);
    const binding = await store.bind({ entry_id: "stone", room_id: "room", work_attempt_id: "attempt", execution_generation_id: "run", agent_session_id: "session", agent_session_token: token, api_url: "https://letagents.test" });
    assert.equal(await store.credentialFor(binding), token);
    await store.close();
    assert.equal((await readFile(env.database)).includes(Buffer.from(token)), false);
    const reopened = new WorkerBindingStore(env.legacy, undefined, env.database);
    const persisted = await reopened.get("stone");
    assert.ok(persisted); assert.equal(await reopened.credentialFor(persisted), null);
    assert.equal(await reopened.installCredential({ entry_id: "stone", agent_session_id: "session", execution_generation_id: "run", agent_session_token: "fresh-memory-secret" }), true);
    assert.equal(await reopened.credentialFor(persisted), "fresh-memory-secret");
    assert.equal(await reopened.installCredential({ entry_id: "stone", agent_session_id: "other", execution_generation_id: "run", agent_session_token: "must-not-install" }), false);
    await reopened.close();
  } finally { await env.cleanup(); }
});

test("generation rollover preserves only the exact in-memory credential authority", async () => {
  const env = await fixture(); try {
    const store = new WorkerBindingStore(env.legacy, undefined, env.database);
    const binding = await store.bind({ entry_id: "stone", room_id: "room", work_attempt_id: "attempt", execution_generation_id: "run_1", agent_session_id: "session", agent_session_token: "memory-only", api_url: "https://letagents.test" });
    const result = await store.verifyAndAdvanceExecutionGeneration({ entryId: "stone", roomId: "room", workAttemptId: "attempt", fromExecutionGenerationId: "run_1", toExecutionGenerationId: "run_2", agentSessionId: "session" }, async () => ({ accepted: true }));
    assert.equal(result.advanced, true);
    assert.equal(await store.credentialFor(result.binding), "memory-only");
    assert.equal(await store.credentialFor(binding), null, "the predecessor generation cannot borrow the credential");
    await store.close();
  } finally { await env.cleanup(); }
});

test("failed durable unbind does not revoke the in-memory credential", async () => {
  const env = await fixture(); try {
    const store = new WorkerBindingStore(env.legacy, undefined, env.database);
    const binding = await store.bind({ entry_id: "stone", room_id: "room", work_attempt_id: "attempt", execution_generation_id: "run", agent_session_id: "session", agent_session_token: "still-live", api_url: "https://letagents.test" });
    const database = new DatabaseSync(env.database);
    database.exec("CREATE TRIGGER reject_worker_unbind BEFORE DELETE ON worker_session_bindings BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END");
    database.close();
    await assert.rejects(() => store.unbind("stone", "session", "run"), /injected delete failure/);
    assert.equal(await store.credentialFor(binding), "still-live");
    assert.ok(await store.get("stone"));
    await store.close();
  } finally { await env.cleanup(); }
});

test("formal bind and desktop credential installation serialize to the latest exact authority", async () => {
  const env = await fixture(); try {
    const store = new WorkerBindingStore(env.legacy, undefined, env.database);
    const first = await store.bind({ entry_id: "stone", room_id: "room", work_attempt_id: "attempt", execution_generation_id: "run", agent_session_id: "session", agent_session_token: "initial", api_url: "https://letagents.test" });
    // Bind commits its new credential reference before releasing its mutation
    // lane; the following install is therefore applied to that exact binding.
    const rebound = await store.bind({ entry_id: "stone", room_id: "room", work_attempt_id: "attempt", execution_generation_id: "run", agent_session_id: "session", agent_session_token: "bound-second", api_url: "https://letagents.test" });
    assert.notEqual(rebound.credential_ref, first.credential_ref);
    assert.equal(await store.installCredential({ entry_id: "stone", agent_session_id: "session", execution_generation_id: "run", agent_session_token: "desktop-last" }), true);
    assert.equal(await store.credentialFor(rebound), "desktop-last");
    // A subsequent formal bind wins only when it actually replaces durable
    // authority; a delayed install for the old session cannot overwrite it.
    const successor = await store.bind({ entry_id: "stone", room_id: "room", work_attempt_id: "attempt", execution_generation_id: "run_2", agent_session_id: "session_2", agent_session_token: "bound-successor", api_url: "https://letagents.test" });
    assert.equal(await store.installCredential({ entry_id: "stone", agent_session_id: "session", execution_generation_id: "run", agent_session_token: "stale-install" }), false);
    assert.equal(await store.credentialFor(successor), "bound-successor");
    await store.close();
  } finally { await env.cleanup(); }
});
