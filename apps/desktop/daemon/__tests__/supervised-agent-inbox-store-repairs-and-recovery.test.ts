import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SupervisedAgentInboxStore } from "../supervised-agent-inbox-store.js";
import {
  TEST_PROVIDER_TURN_AUTHORITY,
  fixture,
  seedActiveAgent,
} from "./supervised-agent-inbox-store.fixture.js";

test("blocked FIFO head exposes the causal wait and retry resumes that exact item", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    const [one] = await store.ingestPoll({ agent_id: "stone", room_id: "room", last_observed_message_id: "1", messages: [
      { source_message_id: "1", source_message: { text: "one" }, activation: {} },
    ] });
    await store.transition(one!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(one!.inbox_item_id, "turn_1", TEST_PROVIDER_TURN_AUTHORITY);
    await store.transition(one!.inbox_item_id, "awaiting_result", { provider_turn_id: "turn_1" });
    const noReply = await store.transition(one!.inbox_item_id, "acknowledged_no_reply", { outcome: "no_reply" });
    assert.equal(noReply.state, "acknowledged_no_reply");
    assert.ok(noReply.acknowledged_at);
    // A separate agent exercises the blocked-head behavior independently.
    const [blocked] = await store.ingestPoll({ agent_id: "blocked", room_id: "room", last_observed_message_id: "1", messages: [{ source_message_id: "b", source_message: {}, activation: {} }] });
    const [later] = await store.ingestPoll({ agent_id: "blocked", room_id: "room", last_observed_message_id: "2", messages: [{ source_message_id: "c", source_message: {}, activation: {} }] });
    await store.transition(blocked!.inbox_item_id, "dispatching");
    await assert.rejects(() => store.transition(later!.inbox_item_id, "dispatching"), /FIFO head/);
    await store.transition(blocked!.inbox_item_id, "blocked", { last_error: "terminal failure" });
    assert.equal((await store.head("blocked"))?.inbox_item_id, blocked!.inbox_item_id);
    const blockedReceipts = await store.receipts("blocked");
    assert.equal(blockedReceipts[1]!.receipt_state, "queued_behind_blocked");
    const retriedBlocked = await store.retryBlocked(blocked!.inbox_item_id);
    assert.equal(retriedBlocked.blocked_by_inbox_item_id, null);
    assert.equal(retriedBlocked.next_attempt_at_ms, null);
    assert.equal(later!.state, "pending");
    assert.equal((await store.claimHead("blocked"))?.inbox_item_id, blocked!.inbox_item_id);
    await store.close();
  } finally { await env.cleanup(); }
});

test("continuation repair journal resumes across daemon generations and releases only its exact head", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-07-27T12:00:00.000Z");
    const [item] = await store.ingestPoll({
      agent_id: "repairable",
      room_id: "room",
      last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "hello" }, activation: {} }],
    });
    await store.transition(item!.inbox_item_id, "blocked", {
      failure_code: "provider_continuation_missing",
      last_error: "thread not found: 00000000-0000-0000-0000-000000000001",
    });
    const repair = await store.beginContinuationRepair({
      agent_id: "repairable",
      room_id: "room",
      inbox_item_id: item!.inbox_item_id,
      daemon_generation: 4,
      execution_generation_id: "execution_1",
      work_attempt_id: "attempt_1",
      expected_pid: 4100,
      expected_process_identity: "pid-4100-birth-1",
      missing_continuation: "00000000-0000-0000-0000-000000000001",
    });
    await store.checkpointContinuationReplacement(
      repair.repair_id,
      "00000000-0000-0000-0000-000000000002",
    );
    await store.close();

    const successor = new SupervisedAgentInboxStore(env.database, () => "2026-07-27T12:00:07.000Z");
    const resumed = await successor.beginContinuationRepair({
      agent_id: "repairable",
      room_id: "room",
      inbox_item_id: item!.inbox_item_id,
      daemon_generation: 5,
      execution_generation_id: "execution_1",
      work_attempt_id: "attempt_1",
      expected_pid: 4100,
      expected_process_identity: "pid-4100-birth-1",
      missing_continuation: "00000000-0000-0000-0000-000000000001",
    });
    assert.equal(resumed.repair_id, repair.repair_id);
    assert.equal(resumed.daemon_generation, 5);
    assert.equal(resumed.phase, "replacement_created");
    assert.equal(resumed.replacement_continuation, "00000000-0000-0000-0000-000000000002");
    await assert.rejects(
      successor.commitContinuationRepair(
        resumed.repair_id,
        "00000000-0000-0000-0000-000000000003",
        true,
      ),
      /different replacement conversation/,
      "the journal cannot be committed with an uncheckpointed continuation",
    );
    const released = await successor.commitContinuationRepair(
      resumed.repair_id,
      resumed.replacement_continuation!,
      true,
    );
    assert.equal(released.state, "pending");
    assert.equal(released.failure_code, null);
    assert.equal(released.attempt_count, 0);
    assert.equal((await successor.latestContinuationRepair("repairable"))?.phase, "committed");
    assert.deepEqual(
      (await successor.receipts("repairable"))[0]!.timeline.map((event) => event.phase),
      ["received", "queued", "blocked", "conversation_restoring", "conversation_restored"],
    );
    await successor.close();
  } finally { await env.cleanup(); }
});

test("a committed repair can be durably exhausted without reopening the blocked head", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-07-27T12:00:00.000Z");
    const [item] = await store.ingestPoll({
      agent_id: "repair-loop",
      room_id: "room",
      last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "hello" }, activation: {} }],
    });
    await store.transition(item!.inbox_item_id, "blocked", {
      failure_code: "provider_continuation_missing",
      last_error: "thread not found: thread-1",
    });
    const repair = await store.beginContinuationRepair({
      agent_id: "repair-loop",
      room_id: "room",
      inbox_item_id: item!.inbox_item_id,
      daemon_generation: 4,
      execution_generation_id: "execution_1",
      work_attempt_id: "attempt_1",
      expected_pid: 4100,
      expected_process_identity: "pid-4100-birth-1",
      missing_continuation: "thread-1",
    });
    await store.commitContinuationRepair(repair.repair_id, "thread-1", false);
    await store.transition(item!.inbox_item_id, "dispatching");
    await store.transition(item!.inbox_item_id, "blocked", {
      failure_code: "provider_continuation_missing",
      last_error: "thread not found: thread-1",
    });

    const exhausted = await store.exhaustCommittedContinuationRepair(
      item!.inbox_item_id,
      repair.repair_id,
      "Automatic recovery stopped to prevent a retry loop.",
    );
    assert.equal(exhausted.state, "blocked");
    assert.equal(exhausted.attempt_count, 0);
    assert.equal(exhausted.last_error, "Automatic recovery stopped to prevent a retry loop.");
    await store.exhaustCommittedContinuationRepair(
      item!.inbox_item_id,
      repair.repair_id,
      "Automatic recovery stopped to prevent a retry loop.",
    );
    assert.equal(
      (await store.receipts("repair-loop"))[0]!.timeline.filter((event) =>
        event.detail === "Automatic recovery stopped to prevent a retry loop.").length,
      1,
      "replayed exhaustion records one durable blocked event",
    );
    await store.close();
  } finally { await env.cleanup(); }
});

test("every re-block within one attempt is journaled, after trimmed history and after restarts", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    const blockedEvents = async (agent: string) => (await store.receipts(agent))[0]!.timeline.filter((event) => event.phase === "blocked").length;

    // Retry re-reads the same turn; retention may already have trimmed older events.
    await store.ingestPoll({ agent_id: "reread", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: {}, activation: {} }] });
    const item = (await store.claimHead("reread"))!;
    await store.checkpointTurnStarted(item.inbox_item_id, "turn-1", TEST_PROVIDER_TURN_AUTHORITY);
    const reblock = async () => {
      await store.transition(item.inbox_item_id, "awaiting_result");
      await store.transition(item.inbox_item_id, "result_recovery", { last_error: "Re-reading the same completed turn." });
      await store.transition(item.inbox_item_id, "blocked", { last_error: "Still unreadable; not rerun." });
    };
    await reblock();
    await store.retryBlocked(item.inbox_item_id); await store.claimHead("reread"); await reblock();
    assert.equal(await blockedEvents("reread"), 2);
    const trim = new DatabaseSync(env.database);
    trim.prepare(`DELETE FROM supervised_agent_inbox_events WHERE inbox_item_id=? AND phase='blocked'
      AND event_sequence=(SELECT MIN(event_sequence) FROM supervised_agent_inbox_events WHERE inbox_item_id=? AND phase='blocked')`)
      .run(item.inbox_item_id, item.inbox_item_id);
    trim.close();
    await store.retryBlocked(item.inbox_item_id); await store.claimHead("reread"); await reblock();
    assert.equal(await blockedEvents("reread"), 2, "the third block is kept although an older one was trimmed");

    // Startup recovery blocks the same unstarted dispatch twice within attempt 0.
    await store.ingestPoll({ agent_id: "restarts", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: {}, activation: {} }] });
    const restarted = (await store.claimHead("restarts"))!;
    await store.normalizeStartupRecovery("restarts");
    await store.retryBlocked(restarted.inbox_item_id); await store.claimHead("restarts");
    await store.normalizeStartupRecovery("restarts");
    assert.equal((await store.get(restarted.inbox_item_id))?.state, "blocked");
    assert.equal(await blockedEvents("restarts"), 2);
    await store.normalizeStartupRecovery("restarts");
    assert.equal(await blockedEvents("restarts"), 2, "a row left blocked is not journaled again");

    // A row that stays in result_recovery across two restarts is one fact, journaled once.
    await store.ingestPoll({ agent_id: "rereading", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: {}, activation: {} }] });
    const rereading = (await store.claimHead("rereading"))!;
    await store.checkpointTurnStarted(rereading.inbox_item_id, "turn-1", TEST_PROVIDER_TURN_AUTHORITY);
    await store.transition(rereading.inbox_item_id, "awaiting_result");
    await store.transition(rereading.inbox_item_id, "result_recovery", { last_error: "Re-reading the same completed turn." });
    await store.normalizeStartupRecovery("rereading");
    await store.normalizeStartupRecovery("rereading");
    const recoveryEvents = (await store.receipts("rereading"))[0]!.timeline
      .filter((event) => event.phase === "result_unreadable" && /no new model turn will start/.test(event.detail ?? ""));
    assert.equal(recoveryEvents.length, 1);
    await store.close();
  } finally { await env.cleanup(); }
});

test("startup recovery requeues only checkpoint-gated unstarted work and preserves exact-turn recovery", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    for (const agentId of ["cursor-gated", "provider-ambiguous", "exact-recovery", "no-reply-crash"]) {
      await store.ingestPoll({
        agent_id: agentId,
        room_id: "room",
        last_observed_message_id: "1",
        messages: [{ source_message_id: "1", source_message: {}, activation: {} }],
      });
      await store.claimHead(agentId);
    }
    await store.normalizeStartupRecovery("cursor-gated", { resetCheckpointGatedUnstartedDispatch: true });
    assert.equal((await store.head("cursor-gated"))?.state, "pending", "Cursor's turn-id-before-release contract proves no native dispatch");

    await store.normalizeStartupRecovery("provider-ambiguous");
    assert.equal((await store.head("provider-ambiguous"))?.state, "blocked", "the same shape remains ambiguous for other providers");

    const exact = await store.head("exact-recovery");
    assert.ok(exact);
    await store.checkpointTurnStarted(exact.inbox_item_id, "provider:exact-turn", TEST_PROVIDER_TURN_AUTHORITY);
    await store.transition(exact.inbox_item_id, "retryable", { last_error: "idle provider-state checkpoint failed" });
    await store.normalizeStartupRecovery("exact-recovery");
    const recovered = await store.head("exact-recovery");
    assert.equal(recovered?.state, "pending");
    assert.equal(recovered?.provider_turn_id, "provider:exact-turn", "recovery inspects the exact turn and never reruns it");
    // Delivery also normalizes whenever one agent's lane restarts, with the daemon still running.
    assert.equal(recovered?.last_error, "Room delivery restarted while awaiting the exact persisted provider turn; recovering it without rerunning.");

    const noReply = await store.head("no-reply-crash");
    assert.ok(noReply);
    await store.checkpointTurnStarted(noReply.inbox_item_id, "provider:no-reply", TEST_PROVIDER_TURN_AUTHORITY);
    await seedActiveAgent(env, {
      agentId: "no-reply-crash", roomId: "room", workAttemptId: "attempt",
      executionGenerationId: "generation", providerContinuationId: "continuation",
    });
    const orphanInput = {
      agent_id: "no-reply-crash", room_id: "room", execution_generation_id: "generation",
      work_attempt_id: "attempt", current_execution_generation_id: "generation",
      provider_continuation_id: "continuation", provider_turn_id: "provider:no-reply",
      mcp_request_id: "handoff-orphan", tool_name: "send_message", request: { text: "unused" },
    };
    await store.prepareEffect(orphanInput);
    await store.checkpointTerminalOutcome(noReply.inbox_item_id, JSON.stringify({ kind: "no_reply", text: null }));
    await store.normalizeStartupRecovery("no-reply-crash");
    assert.equal((await store.get(noReply.inbox_item_id))?.state, "acknowledged_no_reply");
    assert.equal((await store.prepareEffect(orphanInput)).effect.state, "failed",
      "restart normalization settles a prepared effect that never acquired execution authority");
    await store.close();
  } finally { await env.cleanup(); }
});

test("exact native failures settle without replay and preserve terminal winners across restart", async () => {
  for (const kind of ["failed", "interrupted"] as const) {
    for (const winner of ["failure", "reply", "no_reply", "stop", "transition"] as const) {
      const env = await fixture();
      let store = new SupervisedAgentInboxStore(env.database);
      try {
        const [item, tail] = await store.ingestPoll({ agent_id: "native", room_id: "room", last_observed_message_id: "2",
          messages: ["1", "2"].map((source_message_id) => ({ source_message_id, source_message: {}, activation: {} })) });
        await store.claimHead("native");
        await store.checkpointTurnStarted(item!.inbox_item_id, "native-turn", TEST_PROVIDER_TURN_AUTHORITY);
        const failureDetail = "Provider rejected this turn.";
        const proof = { turnId: "native-turn", providerContinuationId: "continuation", outcome: kind, text: null, evidence: "stream", error: failureDetail };
        const checkpoint = { inbox_item_id: item!.inbox_item_id, agent_id: "native", execution_generation_id: "generation",
          provider_turn_id: "native-turn", outcome: kind, text: null, evidence: "stream" as const,
          failure_detail: failureDetail, terminal_evidence: proof };
        await assert.rejects(() => store.transition(item!.inbox_item_id, "acknowledged_failed"), /exact native terminal/);
        await assert.rejects(() => store.checkpointTerminalOutcome(item!.inbox_item_id, JSON.stringify({ kind })), /exact terminal checkpoint/);
        await assert.rejects(() => store.checkpointNormalizedTerminal({ ...checkpoint, terminal_evidence: { ...proof, providerContinuationId: "wrong" } }), /exact continuation/);
        await assert.rejects(() => store.checkpointNormalizedTerminal({ ...checkpoint, evidence: "none" }), /exact continuation/);
        await assert.rejects(() => store.checkpointNormalizedTerminal({ ...checkpoint, execution_generation_id: "other-generation" }), /authority binding/);
        if (winner === "reply" || winner === "no_reply") {
          await store.checkpointNormalizedTerminal({ ...checkpoint, outcome: winner,
            text: winner === "reply" ? "saved reply" : null, failure_detail: null, terminal_evidence: {} });
          await store.checkpointNormalizedTerminal(checkpoint);
          assert.equal(await store.nativeFailure(item!.inbox_item_id), null);
          assert.equal(JSON.parse((await store.get(item!.inbox_item_id))!.outcome!).kind, winner);
          continue;
        }
        await store.checkpointNormalizedTerminal(checkpoint);
        await store.checkpointNormalizedTerminal(checkpoint);
        await assert.rejects(() => store.checkpointNormalizedTerminal({ ...checkpoint, outcome: "reply", text: "late reply", failure_detail: null }), /already accepted/);
        await assert.rejects(() => store.transition(item!.inbox_item_id, "awaiting_result", { outcome: JSON.stringify({ kind: "reply", text: "spoof" }) }), /overwritten/);
        await assert.rejects(() => store.checkpointTerminalOutcome(item!.inbox_item_id, JSON.stringify({ kind: "no_reply" })), /overwritten/);
        await assert.rejects(() => store.transition(item!.inbox_item_id, "acknowledged_failed", { last_error: null }), /unchanged exact native terminal/);
        if (winner === "stop") {
          const settled = await store.cancelInterruptedTurn(item!.inbox_item_id);
          assert.equal(settled?.state, "acknowledged_failed");
          assert.equal(settled?.last_error, failureDetail);
        } else if (winner === "transition") {
          const settled = await store.transition(item!.inbox_item_id, "acknowledged_failed", { last_error: "Provider rejected this turn." });
          assert.equal(settled.state, "acknowledged_failed");
          assert.equal(settled.last_error, "Provider rejected this turn.");
        }
        await store.close(); store = new SupervisedAgentInboxStore(env.database);
        await store.normalizeStartupRecovery("native");
        const recoveredFailure = await store.get(item!.inbox_item_id);
        assert.equal(recoveredFailure?.state, "acknowledged_failed");
        assert.equal(recoveredFailure?.last_error, failureDetail);
        assert.equal(await store.nativeFailure(item!.inbox_item_id), kind);
        assert.equal((await store.head("native"))?.inbox_item_id, tail!.inbox_item_id);
        assert.equal((await store.cursor("native"))?.last_observed_message_id, "2");
        const events = (await store.receipts("native"))[0]!.timeline;
        assert.equal(events.filter((event) => event.phase === "turn_finished").length, 1);
        assert.equal(events.some((event) => ["published", "no_reply", "user_cancelled"].includes(event.phase)), false);
        assert.deepEqual(await store.normalizeStartupRecovery("native"), []);
      } finally { await store.close(); await env.cleanup(); }
    }
  }
});

test("inconsistent native failure journals refuse recovery and Stop without changing delivery", async () => {
  for (const kind of ["failed", "interrupted"] as const) {
    for (const corruption of ["null", "malformed", "unreadable", "reply", "missing_binding", "wrong_binding", "null_and_missing_binding"] as const) {
      const env = await fixture(); let store = new SupervisedAgentInboxStore(env.database);
      const database = new DatabaseSync(env.database);
      try {
        const [item] = await store.ingestPoll({ agent_id: "native", room_id: "room", last_observed_message_id: "1",
          messages: [{ source_message_id: "1", source_message: {}, activation: {} }] });
        await store.claimHead("native");
        await store.checkpointTurnStarted(item!.inbox_item_id, "native-turn", TEST_PROVIDER_TURN_AUTHORITY);
        await store.checkpointNormalizedTerminal({ inbox_item_id: item!.inbox_item_id, agent_id: "native",
          execution_generation_id: "generation", provider_turn_id: "native-turn", outcome: kind, text: null, evidence: "stream",
          terminal_evidence: { turnId: "native-turn", providerContinuationId: "continuation", outcome: kind, text: null, evidence: "stream" } });
        if (["null", "malformed", "unreadable", "reply", "null_and_missing_binding"].includes(corruption)) {
          const outcome = corruption === "malformed" ? "{" : corruption === "reply" || corruption === "unreadable"
            ? JSON.stringify({ kind: corruption, text: corruption === "reply" ? "must not publish" : null, evidence: "stream" }) : null;
          database.prepare("UPDATE inbox_items SET outcome=? WHERE inbox_item_id=?").run(outcome, item!.inbox_item_id);
        }
        if (corruption === "missing_binding" || corruption === "null_and_missing_binding") {
          database.prepare("DELETE FROM supervised_agent_provider_turn_bindings WHERE inbox_item_id=?").run(item!.inbox_item_id);
        } else if (corruption === "wrong_binding") {
          database.prepare("UPDATE supervised_agent_provider_turn_bindings SET provider_continuation_id='other' WHERE inbox_item_id=?").run(item!.inbox_item_id);
        }
        const before = database.prepare("SELECT * FROM inbox_items WHERE inbox_item_id=?").get(item!.inbox_item_id);
        await assert.rejects(() => store.nativeFailure(item!.inbox_item_id), /exact native terminal/);
        await assert.rejects(() => store.cancelInterruptedTurn(item!.inbox_item_id), /exact native terminal/);
        await assert.rejects(() => store.normalizeStartupRecovery("native"), /exact native terminal/);
        await store.close(); store = new SupervisedAgentInboxStore(env.database);
        await assert.rejects(() => store.normalizeStartupRecovery("native"), /exact native terminal/, `${kind}:${corruption}`);
        assert.deepEqual(database.prepare("SELECT * FROM inbox_items WHERE inbox_item_id=?").get(item!.inbox_item_id), before);
        assert.equal(database.prepare("SELECT COUNT(*) AS n FROM supervised_agent_publications").get()?.n, 0);
      } finally { database.close(); await store.close(); await env.cleanup(); }
    }
  }
});

test("failed receipts retain bounded history without hiding uncertain partial mutations", async () => {
  const env = await fixture(); const store = new SupervisedAgentInboxStore(env.database);
  try {
    const items = await store.ingestPoll({ agent_id: "native", room_id: "room", last_observed_message_id: "202",
      messages: Array.from({ length: 202 }, (_, index) => ({ source_message_id: String(index + 1), source_message: {}, activation: {} })) });
    await seedActiveAgent(env, { agentId: "native", roomId: "room", workAttemptId: "attempt", executionGenerationId: "generation", providerContinuationId: "continuation" });
    for (const [index, item] of items.entries()) {
      await store.claimHead("native");
      const turnId = `native-${index}`;
      await store.checkpointTurnStarted(item.inbox_item_id, turnId, TEST_PROVIDER_TURN_AUTHORITY);
      if (index === 201) {
        const request = { agent_id: "native", room_id: "room", work_attempt_id: "attempt", execution_generation_id: "generation",
          current_execution_generation_id: "generation", provider_continuation_id: "continuation", provider_turn_id: turnId,
          mcp_request_id: "partial-mutation", tool_name: "send_message", request: { text: "partially applied" } };
        const prepared = await store.prepareEffect(request);
        await store.markEffectExecuting({ ...request, effect_id: prepared.effect.effect_id });
      }
      await store.checkpointNormalizedTerminal({ inbox_item_id: item.inbox_item_id, agent_id: "native", execution_generation_id: "generation",
        provider_turn_id: turnId, outcome: "failed", text: null, evidence: "stream",
        terminal_evidence: { turnId, providerContinuationId: "continuation", outcome: "failed", text: null, evidence: "stream" } });
      await store.transition(item.inbox_item_id, "acknowledged_failed");
    }
    assert.equal(await store.head("native"), null);
    assert.equal((await store.receipts("native")).length, 200);
    const database = new DatabaseSync(env.database);
    try {
      assert.equal(database.prepare("SELECT state FROM effects WHERE kind='bounded_mcp_effect' AND json_extract(payload,'$.mcp_request_id')='partial-mutation'").get()?.state, "executing");
      await store.normalizeStartupRecovery("native");
      assert.equal(database.prepare("SELECT state FROM effects WHERE kind='bounded_mcp_effect' AND json_extract(payload,'$.mcp_request_id')='partial-mutation'").get()?.state, "uncertain");
      assert.equal(database.prepare("SELECT COUNT(*) AS n FROM supervised_agent_terminal_results").get()?.n, 200);
      assert.equal(database.prepare("SELECT COUNT(*) AS n FROM supervised_agent_publications").get()?.n, 0);
    } finally { database.close(); }
  } finally { await store.close(); await env.cleanup(); }
});
