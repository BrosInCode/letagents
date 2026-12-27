import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SupervisedAgentInboxStore } from "../supervised-agent-inbox-store.js";
import { ManifestStore } from "../manifest-store.js";
import { RETAINED_TERMINAL_TIMELINE_EVENTS } from "../supervised-agent-history-retention.js";
import {
  TEST_PROVIDER_TURN_AUTHORITY,
  fixture,
  seedActiveAgent,
} from "./supervised-agent-inbox-store.fixture.js";

test("skip message is honest, pre-turn only, and releases the next FIFO item", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    const [first, second] = await store.ingestPoll({
      agent_id: "skipper",
      room_id: "room",
      last_observed_message_id: "2",
      messages: [
        { source_message_id: "1", source_message: {}, activation: {} },
        { source_message_id: "2", source_message: {}, activation: {} },
      ],
    });
    await store.transition(first!.inbox_item_id, "blocked", { last_error: "safe pre-turn failure" });
    const skipped = await store.skipBlocked(first!.inbox_item_id);
    assert.equal(skipped.state, "cancelled_by_user");
    assert.ok(skipped.acknowledged_at);
    assert.equal((await store.receipts("skipper"))[0]!.timeline.at(-1)?.phase, "user_cancelled");
    assert.equal((await store.claimHead("skipper"))?.inbox_item_id, second!.inbox_item_id);

    const [ambiguous] = await store.ingestPoll({
      agent_id: "ambiguous",
      room_id: "room",
      last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: {}, activation: {} }],
    });
    await store.transition(ambiguous!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(ambiguous!.inbox_item_id, "turn-started", TEST_PROVIDER_TURN_AUTHORITY);
    await store.transition(ambiguous!.inbox_item_id, "blocked", { last_error: "terminal evidence ambiguous" });
    await assert.rejects(
      store.skipBlocked(ambiguous!.inbox_item_id),
      /provider work may already have started/,
    );
    assert.equal((await store.get(ambiguous!.inbox_item_id))?.state, "blocked");
    await store.close();
  } finally { await env.cleanup(); }
});

test("a started message can be skipped once its turn is finished or belongs to a replaced conversation", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    const seed = (agentId: string, providerContinuationId: string) => seedActiveAgent(env, { agentId, roomId: "room",
      workAttemptId: TEST_PROVIDER_TURN_AUTHORITY.work_attempt_id, executionGenerationId: "generation-2", providerContinuationId });
    const ingest = (agent: string, ids: string[]) => store.ingestPoll({ agent_id: agent, room_id: "room", last_observed_message_id: ids.at(-1)!,
      messages: ids.map((id) => ({ source_message_id: id, source_message: {}, activation: {} })) });
    const startBlocked = async (agent: string, id: string, terminal: "unreadable" | "reply" | null) => {
      const item = (await store.claimHead(agent))!;
      assert.equal(item.source_message_id, id);
      await store.checkpointTurnStarted(item.inbox_item_id, `turn-${id}`, TEST_PROVIDER_TURN_AUTHORITY);
      if (terminal) {
        await store.checkpointNormalizedTerminal({ inbox_item_id: item.inbox_item_id, agent_id: agent,
          execution_generation_id: TEST_PROVIDER_TURN_AUTHORITY.origin_execution_generation_id, provider_turn_id: `turn-${id}`,
          outcome: terminal, text: terminal === "reply" ? "Saved answer" : null, evidence: terminal === "reply" ? "stream" : "none", terminal_evidence: {} });
      }
      await store.transition(item.inbox_item_id, "awaiting_result");
      await store.transition(item.inbox_item_id, terminal === "reply" ? "publishing" : "result_recovery");
      return store.transition(item.inbox_item_id, "blocked", { last_error: "The same turn was re-read and was not rerun." });
    };

    // The field case: the model finished with no readable answer, then the
    // agent was paused and resumed, so a new runtime generation owns it.
    const [, next] = await ingest("finished", ["1", "2"]);
    await seed("finished", TEST_PROVIDER_TURN_AUTHORITY.provider_continuation_id);
    const finished = await startBlocked("finished", "1", "unreadable");
    assert.deepEqual(await store.blockedHeadSkip("finished"), { inbox_item_id: finished.inbox_item_id, refusal: null });
    const skipped = await store.skipBlocked(finished.inbox_item_id);
    assert.equal(skipped.state, "cancelled_by_user");
    assert.match(skipped.last_error ?? "", /not rerun and its answer was dropped/);
    const event = (await store.receipts("finished"))[0]!.timeline.at(-1)!;
    assert.equal(event.phase, "user_cancelled");
    assert.match(event.detail ?? "", /not rerun/);
    assert.equal((await store.claimHead("finished"))?.inbox_item_id, next!.inbox_item_id);
    await assert.rejects(store.retryBlocked(finished.inbox_item_id), /Invalid supervised inbox transition/);

    // Retry and Skip on the same blocked head: exactly one of them applies.
    await ingest("race", ["1"]);
    const raced = await startBlocked("race", "1", "unreadable");
    const outcomes = await Promise.allSettled([store.retryBlocked(raced.inbox_item_id), store.skipBlocked(raced.inbox_item_id)]);
    assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
    assert.equal((await store.get(raced.inbox_item_id))?.state, "pending", "the first serialized request wins");

    // No terminal result: skippable only once the agent's own runtime record
    // shows the conversation that ran it was replaced.
    await ingest("unsettled", ["1"]);
    const unsettled = await startBlocked("unsettled", "1", null);
    const running = /provider work may already have started and may still be running.*Retry delivery.*Start fresh/;
    await assert.rejects(store.skipBlocked(unsettled.inbox_item_id), running, "no runtime record proves nothing");
    await seed("unsettled", TEST_PROVIDER_TURN_AUTHORITY.provider_continuation_id);
    assert.match((await store.blockedHeadSkip("unsettled"))?.refusal ?? "", running);
    await assert.rejects(store.skipBlocked(unsettled.inbox_item_id), running);
    await seed("unsettled", "replacement-continuation");
    assert.equal((await store.blockedHeadSkip("unsettled"))?.refusal, null);
    assert.equal((await store.skipBlocked(unsettled.inbox_item_id)).state, "cancelled_by_user");

    // A saved reply is posted by Retry, never dropped by Skip.
    await ingest("saved", ["1"]);
    await seed("saved", "replacement-continuation");
    const saved = await startBlocked("saved", "1", "reply");
    assert.match((await store.blockedHeadSkip("saved"))?.refusal ?? "", /saved reply/);
    await assert.rejects(store.skipBlocked(saved.inbox_item_id), /saved reply/);
    assert.equal((await store.get(saved.inbox_item_id))?.state, "blocked");

    // A stop or correction that is still settling this message owns it.
    await ingest("stopping", ["1"]);
    await seed("stopping", TEST_PROVIDER_TURN_AUTHORITY.provider_continuation_id);
    const stopping = await startBlocked("stopping", "1", "unreadable");
    const journal = new DatabaseSync(env.database);
    journal.prepare(`UPDATE agents SET turn_control_inbox_item_id=?, turn_control_status='dispatching',
      turn_control_json=? WHERE agent_id=?`)
      .run(stopping.inbox_item_id, JSON.stringify({ action_id: "stop-1", status: "dispatching", inbox_item_id: stopping.inbox_item_id }), "stopping");
    await assert.rejects(store.skipBlocked(stopping.inbox_item_id), /stop or correction for this message is still being settled/);
    journal.prepare("UPDATE agents SET turn_control_inbox_item_id=NULL, turn_control_status=NULL, turn_control_json=NULL WHERE agent_id=?").run("stopping");
    journal.close();
    assert.equal((await store.skipBlocked(stopping.inbox_item_id)).state, "cancelled_by_user");

    // Only the FIFO head can be skipped, even if a later row reads as blocked.
    const [head, later] = await ingest("head", ["1", "2"]);
    await store.transition((await store.claimHead("head"))!.inbox_item_id, "blocked", { last_error: "blocked head" });
    const corrupt = new DatabaseSync(env.database);
    corrupt.prepare("UPDATE inbox_items SET state='blocked' WHERE inbox_item_id=?").run(later!.inbox_item_id);
    corrupt.close();
    await assert.rejects(store.skipBlocked(later!.inbox_item_id), /Only the current FIFO head/);
    assert.equal((await store.get(head!.inbox_item_id))?.state, "blocked");
    await store.close();
  } finally { await env.cleanup(); }
});

test("Skip on a follow-up says that it was skipped only when no turn started for it; a follow-up that started keeps the text of a started turn", async () => {
  const SKIPPED = "You skipped the next attempt, and the task and its work lease are left as they are.";
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    const ingest = (agent: string, id: string) => store.ingestPoll({ agent_id: agent, room_id: "room", last_observed_message_id: "9",
      messages: [{ source_message_id: id, source_message: {}, activation: {} }] });
    // A follow-up that was blocked and never started, and a room message that was blocked and never started.
    const [unstarted] = await ingest("unstarted", "task-continuation:parent");
    await store.transition(unstarted!.inbox_item_id, "blocked", { last_error: "The model provider needs authentication or account access." });
    assert.equal((await store.skipBlocked(unstarted!.inbox_item_id)).last_error, SKIPPED);
    const [message] = await ingest("message", "msg_1");
    await store.transition(message!.inbox_item_id, "blocked", { last_error: "safe pre-turn failure" });
    assert.equal((await store.skipBlocked(message!.inbox_item_id)).last_error, null, "a room message that never started has no text, as before");

    // A follow-up whose turn finished, and whose answer is dropped by Skip. It runs as an ordinary item, and has the id of a follow-up
    // by the time that it is skipped: a follow-up cannot be claimed without the record of the failure that it follows.
    await ingest("started", "1");
    await seedActiveAgent(env, { agentId: "started", roomId: "room", workAttemptId: TEST_PROVIDER_TURN_AUTHORITY.work_attempt_id,
      executionGenerationId: "generation-2", providerContinuationId: TEST_PROVIDER_TURN_AUTHORITY.provider_continuation_id });
    const item = (await store.claimHead("started"))!;
    await store.checkpointTurnStarted(item.inbox_item_id, "turn-started", TEST_PROVIDER_TURN_AUTHORITY);
    await store.checkpointNormalizedTerminal({ inbox_item_id: item.inbox_item_id, agent_id: "started",
      execution_generation_id: TEST_PROVIDER_TURN_AUTHORITY.origin_execution_generation_id, provider_turn_id: "turn-started",
      outcome: "unreadable", text: null, evidence: "none", terminal_evidence: {} });
    await store.transition(item.inbox_item_id, "awaiting_result");
    await store.transition(item.inbox_item_id, "result_recovery");
    await store.transition(item.inbox_item_id, "blocked", { last_error: "The same turn was re-read and was not rerun." });
    const raw = new DatabaseSync(env.database);
    raw.prepare("UPDATE inbox_items SET source_message_id='task-continuation:parent' WHERE inbox_item_id=?").run(item.inbox_item_id);
    raw.close();
    const skipped = await store.skipBlocked(item.inbox_item_id);
    assert.equal(skipped.source_message_id, "task-continuation:parent");
    assert.match(skipped.last_error ?? "", /not rerun and its answer was dropped/);
    assert.notEqual(skipped.last_error, SKIPPED, "a turn started, so \"the agent did not try again\" would be untrue");
    await store.close();
  } finally { await env.cleanup(); }
});

test("repeated pre-turn skips retain exactly bounded physical history", async () => {
  const env = await fixture();
  const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T13:00:00.000Z");
  let oldest = "";
  let newest = "";
  try {
    for (let index = 1; index <= 205; index += 1) {
      const item = await store.enqueueCorrection({
        agent_id: "bounded-skip", room_id: "room", source_message_id: `skip-${index}`,
        source_message: { index }, activation: { decision: "activate" },
      });
      if (index === 1) oldest = item.inbox_item_id;
      newest = item.inbox_item_id;
      await store.transition(item.inbox_item_id, "blocked", { last_error: "safe pre-turn failure" });
      assert.equal((await store.skipBlocked(item.inbox_item_id)).state, "cancelled_by_user");
    }
    const inspection = new DatabaseSync(env.database);
    assert.equal(Number((inspection.prepare(`SELECT COUNT(*) AS count FROM inbox_items
      WHERE agent_id='bounded-skip' AND state='cancelled_by_user'`).get() as { count: number }).count), 200);
    assert.ok(Number((inspection.prepare(`SELECT COUNT(*) AS count FROM supervised_agent_inbox_events e
      JOIN inbox_items i USING (inbox_item_id) WHERE i.agent_id='bounded-skip'`).get() as { count: number }).count) <= 800);
    assert.equal(inspection.prepare("SELECT 1 FROM inbox_items WHERE inbox_item_id=?").get(oldest), undefined);
    assert.ok(inspection.prepare("SELECT 1 FROM inbox_items WHERE inbox_item_id=?").get(newest));
    assert.deepEqual(inspection.prepare("PRAGMA foreign_key_check").all(), []);
    inspection.close();
    await store.close();
    const reopened = new SupervisedAgentInboxStore(env.database);
    assert.equal((await reopened.receipts("bounded-skip")).length, 200);
    await reopened.close();
  } finally {
    await store.close().catch(() => undefined);
    await env.cleanup();
  }
});

test("cancelInterruptedTurn settles an in-flight head and releases the next FIFO item", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    const [first, second] = await store.ingestPoll({
      agent_id: "interrupt",
      room_id: "room",
      last_observed_message_id: "2",
      messages: [
        { source_message_id: "1", source_message: {}, activation: {} },
        { source_message_id: "2", source_message: {}, activation: {} },
      ],
    });
    // A dispatching head (no provider result yet) is settled cancelled_by_user.
    assert.equal((await store.claimHead("interrupt"))?.inbox_item_id, first!.inbox_item_id);
    const settled = await store.cancelInterruptedTurn(first!.inbox_item_id);
    assert.equal(settled?.state, "cancelled_by_user");
    assert.ok(settled?.acknowledged_at);
    assert.equal(settled?.last_error, "Stopped by the user.");
    assert.equal((await store.receipts("interrupt"))[0]!.timeline.at(-1)?.phase, "user_cancelled");
    // The FIFO advances to the next item — the cancelled head is terminal.
    assert.equal((await store.claimHead("interrupt"))?.inbox_item_id, second!.inbox_item_id);

    // Awaiting-result is still pre-publish, so it is also interruptible.
    const outcome = JSON.stringify({ kind: "reply", text: "partial", evidence: "transcript" });
    await store.checkpointTurnStarted(second!.inbox_item_id, "turn-2", TEST_PROVIDER_TURN_AUTHORITY);
    await store.transition(second!.inbox_item_id, "awaiting_result", { provider_turn_id: "turn-2", outcome });
    const settledSecond = await store.cancelInterruptedTurn(second!.inbox_item_id, "Redirected by the user.");
    assert.equal(settledSecond?.state, "cancelled_by_user");
    assert.equal(settledSecond?.last_error, "Redirected by the user.");

    // A vanished item is an idempotent no-op (an interrupt that already settled).
    assert.equal(await store.cancelInterruptedTurn("does-not-exist"), null);
    await store.close();
  } finally { await env.cleanup(); }
});

test("cancelInterruptedTurn never overrides a committed publication or a terminal outcome", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    const [publishing] = await store.ingestPoll({
      agent_id: "publisher", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: {}, activation: {} }],
    });
    const outcome = JSON.stringify({ kind: "reply", text: "hi", evidence: "transcript" });
    await store.claimHead("publisher");
    await store.checkpointTurnStarted(publishing!.inbox_item_id, "turn-1", TEST_PROVIDER_TURN_AUTHORITY);
    await store.transition(publishing!.inbox_item_id, "awaiting_result", { provider_turn_id: "turn-1", outcome });
    await store.transition(publishing!.inbox_item_id, "publishing", { outcome });
    // Once the turn commits to publishing, the interrupt loses the race: the
    // published reply stays authoritative and the item is left untouched.
    const raced = await store.cancelInterruptedTurn(publishing!.inbox_item_id);
    assert.equal(raced?.state, "publishing");
    assert.equal((await store.get(publishing!.inbox_item_id))?.state, "publishing");

    const [done] = await store.ingestPoll({
      agent_id: "settled", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: {}, activation: {} }],
    });
    await store.claimHead("settled");
    await store.checkpointTurnStarted(done!.inbox_item_id, "turn-9", TEST_PROVIDER_TURN_AUTHORITY);
    await store.transition(done!.inbox_item_id, "awaiting_result", { provider_turn_id: "turn-9", outcome: JSON.stringify({ kind: "no_reply", text: null, evidence: "transcript" }) });
    await store.transition(done!.inbox_item_id, "acknowledged_no_reply", {});
    const terminal = await store.cancelInterruptedTurn(done!.inbox_item_id);
    assert.equal(terminal?.state, "acknowledged_no_reply");
    await store.close();
  } finally { await env.cleanup(); }
});

test("enqueueCorrection appends a same-session FIFO turn without moving the ingress cursor, idempotently", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-07-31T00:00:00.000Z");
    await store.bootstrapCursor({ agent_id: "corrector", room_id: "room", last_observed_message_id: null });
    const [observed] = await store.ingestPoll({
      agent_id: "corrector", room_id: "room", last_observed_message_id: "7",
      messages: [{ source_message_id: "7", source_message: { text: "please act" }, activation: {} }],
    });
    assert.equal((await store.cursor("corrector"))?.last_observed_message_id, "7");

    const correction = await store.enqueueCorrection({
      agent_id: "corrector", room_id: "room", source_message_id: "correction:action-1",
      source_message: { text: "Use the revised plan", sender: { kind: "supervisor_correction" } },
      activation: { decision: "activate", reason: "human_correction", addressed: true },
    });
    assert.equal(correction.state, "pending");
    assert.equal(correction.source_message_id, "correction:action-1");
    assert.equal((correction.source_message as { text?: string }).text, "Use the revised plan");
    assert.equal(correction.action_id, "supervised-room:corrector:room:correction:action-1:action:v1");
    assert.ok(correction.fifo_sequence > observed!.fifo_sequence, "the correction runs after already-queued work");
    // A correction is not an observed room message; the ingress cursor is untouched.
    assert.equal((await store.cursor("corrector"))?.last_observed_message_id, "7");

    // Idempotent: a retried control action re-enqueues the exact same item.
    const again = await store.enqueueCorrection({
      agent_id: "corrector", room_id: "room", source_message_id: "correction:action-1",
      source_message: { text: "different text should be ignored" }, activation: {},
    });
    assert.equal(again.inbox_item_id, correction.inbox_item_id);
    assert.equal((again.source_message as { text?: string }).text, "Use the revised plan");

    // FIFO: the correction becomes the head only after the earlier item settles.
    assert.equal((await store.claimHead("corrector"))?.inbox_item_id, observed!.inbox_item_id);
    await store.cancelInterruptedTurn(observed!.inbox_item_id);
    assert.equal((await store.claimHead("corrector"))?.inbox_item_id, correction.inbox_item_id);
    await store.close();
  } finally { await env.cleanup(); }
});

test("room move compensation restores only its source queue and exact pre-move cursor idempotently", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-07-22T12:00:00.000Z");
    await store.bootstrapCursor({ agent_id: "mover", room_id: "old-room", last_observed_message_id: "9" });
    const [current, later] = await store.ingestPoll({
      agent_id: "mover", room_id: "old-room", expected_cursor: "9", last_observed_message_id: "11",
      messages: [
        { source_message_id: "10", source_message: { text: "move" }, activation: {} },
        { source_message_id: "11", source_message: { text: "later" }, activation: {} },
      ],
    });
    await store.setIngressHealth({ agent_id: "mover", room_id: "old-room", execution_generation_id: "run", state: "observing" });
    await store.transition(current!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(current!.inbox_item_id, "turn-move", TEST_PROVIDER_TURN_AUTHORITY);
    await store.transition(current!.inbox_item_id, "awaiting_result");
    await store.transition(current!.inbox_item_id, "acknowledged_no_reply");
    const cancelled = await store.commitRoomMoveQueue({ operation_id: "move_1", agent_id: "mover", old_room_id: "old-room", after_fifo_sequence: current!.fifo_sequence });
    assert.equal(cancelled, 1);
    assert.equal((await store.get(later!.inbox_item_id))?.state, "cancelled_by_room_move");
    assert.equal((await store.receipts("mover"))[1]?.timeline.at(-1)?.phase, "room_move_cancelled");
    assert.equal(await store.cursor("mover"), null);
    assert.equal(await store.ingressHealth("mover"), null);
    await store.commitRoomMoveCursor({ agent_id: "mover", source_room_id: "old-room", destination_room_id: "new-room", last_observed_message_id: "40" });
    const restored = await store.rollbackRoomMoveIngress({
      operation_id: "move_1", agent_id: "mover", source_room_id: "old-room", destination_room_id: "new-room",
      source_cursor_present: true, source_cursor: "11", after_fifo_sequence: current!.fifo_sequence,
    });
    assert.equal(restored, 1);
    assert.equal((await store.get(current!.inbox_item_id))?.state, "acknowledged_no_reply");
    assert.equal((await store.get(later!.inbox_item_id))?.state, "pending");
    assert.equal((await store.cursor("mover"))?.room_id, "old-room");
    assert.equal((await store.cursor("mover"))?.last_observed_message_id, "11");
    assert.equal((await store.receipts("mover"))[1]?.timeline.at(-1)?.phase, "retry_scheduled");
    assert.equal(await store.rollbackRoomMoveIngress({
      operation_id: "move_1", agent_id: "mover", source_room_id: "old-room", destination_room_id: "new-room",
      source_cursor_present: true, source_cursor: "11", after_fifo_sequence: current!.fifo_sequence,
    }), 0, "a crash replay cannot enqueue the restored message twice");
    await store.close();
  } finally { await env.cleanup(); }
});

test("room-move compensation pins cancelled history until rollback or terminal release", async () => {
  const env = await fixture();
  let inbox = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T12:30:00.000Z");
  const manifest = new ManifestStore(env.database);
  try {
    await seedActiveAgent(env, {
      agentId: "bounded-move", roomId: "old-room", workAttemptId: "attempt",
      executionGenerationId: "generation", providerContinuationId: "continuation",
    });
    const generation = 1;
    for (let index = 1; index <= 205; index += 1) {
      await inbox.enqueueCorrection({
        agent_id: "bounded-move", room_id: "old-room", source_message_id: `move-${index}`,
        source_message: { text: `queued ${index}` }, activation: { decision: "activate" },
      });
    }
    const prepareMove = (operationId: string, destinationRoomId: string) => manifest.prepareRoomMove({
      operation_id: operationId,
      request_id: operationId,
      agent_id: "bounded-move",
      source_room_id: "old-room",
      destination_room_id: destinationRoomId,
      daemon_generation: generation,
      work_attempt_id: "attempt",
      execution_generation_id: "generation",
      agent_session_id: "session",
      activating_inbox_item_id: null,
      provider_turn_id: null,
      effect_id: null,
      phase: "membership_committed",
    });

    await prepareMove("move-rollback", "new-room");
    assert.equal(await inbox.commitRoomMoveQueue({
      operation_id: "move-rollback", agent_id: "bounded-move", old_room_id: "old-room", after_fifo_sequence: 0,
    }), 205);
    let inspection = new DatabaseSync(env.database);
    assert.equal(Number((inspection.prepare(`SELECT COUNT(*) AS count FROM inbox_items
      WHERE agent_id='bounded-move' AND state='cancelled_by_room_move'`).get() as { count: number }).count), 205,
    "nonterminal move authority may temporarily exceed receipt history because every row is rollback state");
    const noisyItem = inspection.prepare("SELECT inbox_item_id FROM inbox_items WHERE agent_id='bounded-move' ORDER BY fifo_sequence DESC LIMIT 1").get()!;
    const addNoise = inspection.prepare(`INSERT INTO supervised_agent_inbox_events
      VALUES (?,?,?,'conversation_restoring','2026-08-05T12:30:00.000Z',NULL)`);
    for (let index = 0; index < 100; index++) addNoise.run(String(noisyItem.inbox_item_id), index + 100, `move-noise:${index}`);
    inspection.close();
    await inbox.pruneHistory("bounded-move");
    await inbox.close();
    inbox = new SupervisedAgentInboxStore(env.database);
    await inbox.pruneHistory("bounded-move");

    assert.equal(await inbox.rollbackRoomMoveIngress({
      operation_id: "move-rollback", agent_id: "bounded-move", source_room_id: "old-room", destination_room_id: "new-room",
      source_cursor_present: false, source_cursor: null, after_fifo_sequence: 0,
    }), 205, "all compensation rows survive long enough to be restored");
    await manifest.advanceRoomMove({
      operationId: "move-rollback", agentId: "bounded-move", expectedDaemonGeneration: generation,
      expectedExecutionGenerationId: "generation", from: ["membership_committed"], to: "failed",
    });
    inspection = new DatabaseSync(env.database);
    assert.equal(Number((inspection.prepare(`SELECT COUNT(*) AS count FROM inbox_items
      WHERE agent_id='bounded-move' AND state='pending'`).get() as { count: number }).count), 205);
    inspection.close();

    await prepareMove("move-success", "final-room");
    assert.equal(await inbox.commitRoomMoveQueue({
      operation_id: "move-success", agent_id: "bounded-move", old_room_id: "old-room", after_fifo_sequence: 0,
    }), 205);
    inspection = new DatabaseSync(env.database);
    const settledNoise = inspection.prepare(`INSERT INTO supervised_agent_inbox_events
      VALUES (?,?,?,'conversation_restoring','2026-08-05T12:30:00.000Z',NULL)`);
    for (let index = 0; index < 100; index++) settledNoise.run(String(noisyItem.inbox_item_id), index + 1000, `settled-move-noise:${index}`);
    inspection.close();
    await manifest.advanceRoomMove({
      operationId: "move-success", agentId: "bounded-move", expectedDaemonGeneration: generation,
      expectedExecutionGenerationId: "generation", from: ["membership_committed"], to: "active",
    });
    inspection = new DatabaseSync(env.database);
    assert.equal(Number((inspection.prepare(`SELECT COUNT(*) AS count FROM inbox_items
      WHERE agent_id='bounded-move' AND state='cancelled_by_room_move'`).get() as { count: number }).count), 200,
    "terminal move release converges compensation rows to the ordinary history budget");
    await inbox.pruneHistory("bounded-move");
    await inbox.pruneHistory("bounded-move");
    assert.equal(inspection.prepare(`SELECT COUNT(*) AS n FROM supervised_agent_inbox_events
      WHERE inbox_item_id=? AND idempotency_key GLOB 'room_move_cancelled:move-success:*'`).get(String(noisyItem.inbox_item_id))!.n, 1);
    assert.ok(Number(inspection.prepare("SELECT COUNT(*) AS n FROM supervised_agent_inbox_events WHERE inbox_item_id=?")
      .get(String(noisyItem.inbox_item_id))!.n) <= RETAINED_TERMINAL_TIMELINE_EVENTS + 3);
    assert.deepEqual(inspection.prepare("PRAGMA foreign_key_check").all(), []);
    inspection.close();

    await inbox.close();
    await manifest.close();
    const reopenedInbox = new SupervisedAgentInboxStore(env.database);
    assert.equal((await reopenedInbox.receipts("bounded-move")).length, 200);
    await reopenedInbox.close();
    const reopenedManifest = new ManifestStore(env.database);
    assert.equal((await reopenedManifest.getRoomMove("move-success"))?.phase, "active");
    await reopenedManifest.close();
  } finally {
    await inbox.close().catch(() => undefined);
    await manifest.close().catch(() => undefined);
    await env.cleanup();
  }
});

test("prepared room moves remain discoverable across restart until their acknowledged turn is reconciled", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-07-22T12:00:00.000Z");
    const [item] = await store.ingestPoll({
      agent_id: "mover", room_id: "old-room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "move" }, activation: {} }],
    });
    await store.transition(item!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(item!.inbox_item_id, "turn-move", TEST_PROVIDER_TURN_AUTHORITY);
    await seedActiveAgent(env, { agentId: "mover", roomId: "old-room", workAttemptId: "attempt", executionGenerationId: "generation", providerContinuationId: "continuation" });
    const prepared = await store.prepareRoomMoveEffect({
      agent_id: "mover", room_id: "old-room", effect_execution_generation_id: "generation",
      provider_turn_id: "turn-move", mcp_request_id: "join-1", request: { name: "new-room" },
      destination_room_id: "new-room", daemon_generation: 1, work_attempt_id: "attempt",
      execution_generation_id: "generation", provider_continuation_id: "continuation",
      agent_session_id: "session", activating_inbox_item_id: item!.inbox_item_id,
    });
    await store.transition(item!.inbox_item_id, "awaiting_result");
    await store.transition(item!.inbox_item_id, "acknowledged_no_reply");
    await store.close();

    const reopened = new SupervisedAgentInboxStore(env.database);
    assert.equal((await reopened.preparedRoomMoves("mover"))[0]?.effect_id, prepared.effect.effect_id);
    assert.equal((await reopened.inboxForProviderTurn("mover", "turn-move"))?.state, "acknowledged_no_reply");
    await reopened.close();
  } finally { await env.cleanup(); }
});
