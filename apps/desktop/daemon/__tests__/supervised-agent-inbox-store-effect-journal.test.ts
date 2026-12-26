import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SupervisedAgentInboxStore } from "../supervised-agent-inbox-store.js";
import { DaemonStateSchema } from "../daemon-state-database.js";
import { ManifestStore } from "../manifest-store.js";
import {
  TEST_PROVIDER_TURN_AUTHORITY,
  fixture,
  seedActiveAgent,
} from "./supervised-agent-inbox-store.fixture.js";

test("history pruning cannot delete a newer generation's exactly-once effect when provider turn ids repeat", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T12:00:00.000Z");
    const settle = async (sourceMessageId: string, providerTurnId: string, authority: typeof TEST_PROVIDER_TURN_AUTHORITY) => {
      const item = await store.enqueueCorrection({
        agent_id: "reused-turn", room_id: "room", source_message_id: sourceMessageId,
        source_message: { text: sourceMessageId }, activation: {},
      });
      await store.transition(item.inbox_item_id, "dispatching");
      await store.checkpointTurnStarted(item.inbox_item_id, providerTurnId, authority);
      await store.transition(item.inbox_item_id, "awaiting_result");
      return item;
    };
    const old = await settle("old", "shared-turn", {
      work_attempt_id: "attempt",
      origin_execution_generation_id: "origin-old",
      provider_continuation_id: "continuation-old",
    });
    await store.transition(old.inbox_item_id, "acknowledged_no_reply");
    for (let index = 0; index < 199; index += 1) {
      const filler = await settle(`filler-${index}`, `filler-turn-${index}`, TEST_PROVIDER_TURN_AUTHORITY);
      await store.transition(filler.inbox_item_id, "acknowledged_no_reply");
    }
    const current = await settle("current", "shared-turn", {
      work_attempt_id: "attempt",
      origin_execution_generation_id: "origin-current",
      provider_continuation_id: "continuation-current",
    });
    await seedActiveAgent(env, { agentId: "reused-turn", roomId: "room", workAttemptId: "attempt", executionGenerationId: "origin-current", providerContinuationId: "continuation-current" });
    const effectInput = {
      agent_id: "reused-turn", room_id: "room", execution_generation_id: "origin-current",
      work_attempt_id: "attempt", current_execution_generation_id: "origin-current", provider_continuation_id: "continuation-current",
      provider_turn_id: "shared-turn", mcp_request_id: "effect-current", tool_name: "claim_task",
      request: { task_id: "task-current" },
    };
    const prepared = await store.prepareEffect(effectInput);
    await store.markEffectExecuting({ effect_id: prepared.effect.effect_id, ...effectInput });
    await store.completeEffect({
      effect_id: prepared.effect.effect_id,
      result: { claimed: true },
      expected: {
        agent_id: "reused-turn", work_attempt_id: "attempt", provider_turn_id: "shared-turn",
      },
    });
    await store.transition(current.inbox_item_id, "acknowledged_no_reply");
    assert.equal(await store.get(old.inbox_item_id), null, "the old generation receipt is independently prunable");
    const replay = await store.prepareEffect(effectInput);
    assert.equal(replay.created, false, "the newer generation's durable request id remains an exactly-once barrier");
    assert.equal(replay.effect.state, "completed");
    assert.deepEqual(replay.effect.result, { claimed: true });
    await store.close();
  } finally { await env.cleanup(); }
});

test("effect journal is exactly-once and rejects request-id or turn identity reuse", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-07-22T12:00:00.000Z");
    const [item] = await store.ingestPoll({
      agent_id: "stone", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "run effect" }, activation: {} }],
    });
    await store.transition(item!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(item!.inbox_item_id, "turn", {
      ...TEST_PROVIDER_TURN_AUTHORITY,
      origin_execution_generation_id: "run",
    });
    await seedActiveAgent(env, { agentId: "stone", roomId: "room", workAttemptId: "attempt", executionGenerationId: "run", providerContinuationId: "continuation" });
    const authority = {
      agent_id: "stone", room_id: "room", execution_generation_id: "run", provider_turn_id: "turn",
      work_attempt_id: "attempt", current_execution_generation_id: "run", provider_continuation_id: "continuation",
      mcp_request_id: "request-1", tool_name: "claim_task", request: { task_id: "task-1" },
    };
    await assert.rejects(() => store.prepareEffect({ ...authority, execution_generation_id: "other-run" }), /authority binding/i);
    const first = await store.prepareEffect(authority);
    assert.equal(first.created, true);
    await store.markEffectExecuting({ effect_id: first.effect.effect_id, ...authority });
    const completed = await store.completeEffect({
      effect_id: first.effect.effect_id,
      result: { claimed: true },
      expected: { agent_id: "stone", work_attempt_id: "attempt", provider_turn_id: "turn" },
    });
    assert.equal(completed.state, "completed");
    assert.deepEqual(completed.result, { claimed: true });
    const replay = await store.prepareEffect(authority);
    assert.equal(replay.created, false);
    assert.equal(replay.effect.effect_id, first.effect.effect_id);
    assert.deepEqual(replay.effect.result, { claimed: true });
    await assert.rejects(() => store.prepareEffect({ ...authority, tool_name: "cancel_task" }), /request id was reused/);
    await assert.rejects(() => store.completeEffect({
      effect_id: first.effect.effect_id,
      expected: { agent_id: "stone", work_attempt_id: "other-attempt", provider_turn_id: "turn" },
    }), /durable provider-turn authority binding/);
    await store.close();
  } finally { await env.cleanup(); }
});

test("effect recovery redrives reads, quarantines mutations, and accepts a late exact completion", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T18:00:00.000Z");
    const [item] = await store.ingestPoll({
      agent_id: "effect-recovery", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "recover tools" }, activation: {} }],
    });
    await store.transition(item!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(item!.inbox_item_id, "turn", {
      work_attempt_id: "attempt", origin_execution_generation_id: "run", provider_continuation_id: "continuation",
    });
    await seedActiveAgent(env, {
      agentId: "effect-recovery", roomId: "room", workAttemptId: "attempt",
      executionGenerationId: "run", providerContinuationId: "continuation",
    });
    const base = {
      agent_id: "effect-recovery", room_id: "room", execution_generation_id: "run", provider_turn_id: "turn",
      work_attempt_id: "attempt", current_execution_generation_id: "run", provider_continuation_id: "continuation",
    };
    const read = { ...base, mcp_request_id: "read", tool_name: "get_board", request: {} };
    const mutation = { ...base, mcp_request_id: "mutation", tool_name: "send_message", request: { text: "once" } };

    const firstRead = await store.prepareEffect(read);
    assert.equal(firstRead.effect.mutation, false);
    await store.markEffectExecuting({ effect_id: firstRead.effect.effect_id, ...read });
    const retriedRead = await store.prepareEffect(read);
    assert.equal(retriedRead.effect.state, "prepared", "an exact duplicate safely reopens a read-only execution");
    await store.markEffectExecuting({ effect_id: firstRead.effect.effect_id, ...read });
    assert.equal((await store.completeEffect({
      effect_id: firstRead.effect.effect_id, result: { tasks: [] },
      expected: { agent_id: base.agent_id, work_attempt_id: base.work_attempt_id, provider_turn_id: base.provider_turn_id },
    })).state, "completed");

    const firstMutation = await store.prepareEffect(mutation);
    assert.equal(firstMutation.effect.mutation, true);
    await store.markEffectExecuting({ effect_id: firstMutation.effect.effect_id, ...mutation });
    const uncertain = await store.prepareEffect(mutation);
    assert.equal(uncertain.effect.state, "uncertain", "a mutation crossing its execution boundary is never invoked twice");
    assert.match(uncertain.effect.error ?? "", /may have completed.*verify external state/i);
    assert.equal((await store.prepareEffect(mutation)).effect.state, "uncertain", "uncertainty is durable and idempotent");
    assert.deepEqual((await store.completeEffect({
      effect_id: firstMutation.effect.effect_id, result: { sent: true },
      expected: { agent_id: base.agent_id, work_attempt_id: base.work_attempt_id, provider_turn_id: base.provider_turn_id },
    })).result, { sent: true }, "a delayed exact completion can converge the durable outcome");

    const restartRead = { ...read, mcp_request_id: "restart-read" };
    const restartMutation = { ...mutation, mcp_request_id: "restart-mutation" };
    const restartReadEffect = await store.prepareEffect(restartRead);
    const restartMutationEffect = await store.prepareEffect(restartMutation);
    await store.markEffectExecuting({ effect_id: restartReadEffect.effect.effect_id, ...restartRead });
    await store.markEffectExecuting({ effect_id: restartMutationEffect.effect.effect_id, ...restartMutation });
    await store.normalizeInterruptedEffects(base.agent_id);

    const inspection = new DatabaseSync(env.database);
    try {
      const state = (effectId: string) => (inspection.prepare("SELECT state FROM effects WHERE id=?").get(effectId) as { state: string }).state;
      assert.equal(state(restartReadEffect.effect.effect_id), "prepared");
      assert.equal(state(restartMutationEffect.effect.effect_id), "uncertain");
    } finally { inspection.close(); }
    await store.close();
  } finally { await env.cleanup(); }
});

test("33 active-turn uncertain mutations retain exact replay and late-completion authority beyond bounded diagnostics", async () => {
  const env = await fixture(); try {
    let clock = Date.parse("2026-08-05T18:20:00.000Z");
    const store = new SupervisedAgentInboxStore(env.database, () => new Date(clock++).toISOString());
    const [item] = await store.ingestPoll({
      agent_id: "uncertain-budget", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: {}, activation: {} }],
    });
    await store.transition(item!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(item!.inbox_item_id, "current-turn", {
      work_attempt_id: "attempt", origin_execution_generation_id: "run", provider_continuation_id: "continuation",
    });
    await seedActiveAgent(env, {
      agentId: "uncertain-budget", roomId: "room", workAttemptId: "attempt",
      executionGenerationId: "run", providerContinuationId: "continuation",
    });
    const base = {
      agent_id: "uncertain-budget", room_id: "room", execution_generation_id: "run",
      provider_turn_id: "current-turn", work_attempt_id: "attempt", current_execution_generation_id: "run",
      provider_continuation_id: "continuation",
    };
    const requests = Array.from({ length: 33 }, (_, index) => ({
      ...base, mcp_request_id: `mutation-${index + 1}`,
      tool_name: "send_message", request: { text: `message-${index + 1}` },
    }));
    const effects = [];
    for (const request of requests) {
      const prepared = await store.prepareEffect(request);
      effects.push(prepared.effect);
      await store.markEffectExecuting({ effect_id: prepared.effect.effect_id, ...request });
      assert.equal((await store.prepareEffect(request)).effect.state, "uncertain");
    }

    const compacted = new DatabaseSync(env.database);
    try {
      assert.equal((compacted.prepare("SELECT COUNT(*) AS count FROM effects WHERE agent_id=? AND state='uncertain'")
        .get(base.agent_id) as { count: number }).count, 32, "only the Inspector diagnostic window retains full rows");
      assert.equal((compacted.prepare("SELECT COUNT(*) AS count FROM effect_tombstones WHERE agent_id=?")
        .get(base.agent_id) as { count: number }).count, 1, "request 1 retains a compact durable identity");
      assert.equal((compacted.prepare(`SELECT COUNT(*) AS count FROM (
          SELECT id AS effect_id FROM effects
          WHERE agent_id=? AND kind='bounded_mcp_effect'
            AND json_extract(payload,'$.execution_generation_id')=?
            AND json_extract(payload,'$.provider_turn_id')=?
          UNION ALL
          SELECT effect_id FROM effect_tombstones
          WHERE agent_id=? AND execution_generation_id=? AND provider_turn_id=?
        )`).get(
        base.agent_id, base.execution_generation_id, base.provider_turn_id,
        base.agent_id, base.execution_generation_id, base.provider_turn_id,
      ) as { count: number }).count, requests.length,
      "compaction preserves the same identities counted by bounded per-turn effect admission");
      assert.equal(compacted.prepare("SELECT 1 FROM effects WHERE id=?").get(effects[0]!.effect_id), undefined);
    } finally { compacted.close(); }

    const firstReplay = await store.prepareEffect(requests[0]!);
    assert.equal(firstReplay.created, false);
    assert.equal(firstReplay.effect.effect_id, effects[0]!.effect_id);
    assert.equal(firstReplay.effect.state, "uncertain", "request 1 cannot become executable after diagnostic compaction");
    await assert.rejects(() => store.prepareEffect({ ...requests[0]!, request: { text: "different" } }), /request id was reused/i);
    const lateCompletion = await store.completeEffect({
      effect_id: effects[0]!.effect_id, result: { message_id: "remote-1" },
      expected: { agent_id: base.agent_id, work_attempt_id: base.work_attempt_id, provider_turn_id: base.provider_turn_id },
    });
    assert.equal(lateCompletion.state, "completed");
    assert.deepEqual(lateCompletion.result, { message_id: "remote-1" });
    const completedReplay = await store.prepareEffect(requests[0]!);
    assert.equal(completedReplay.effect.state, "completed");
    assert.deepEqual(completedReplay.effect.result, { message_id: "remote-1" });

    const admitted = await store.prepareEffect({
      ...base, mcp_request_id: "new-live-effect",
      tool_name: "get_board", request: {},
    });
    assert.equal(admitted.created, true, "terminal uncertainty does not consume unresolved-effect admission quota");
    const visible = await store.detail(base.agent_id, "room", "1");
    assert.equal(visible.uncertain_effects.length, 32);
    assert.equal(visible.uncertain_effects.some((effect) => effect.effect_id === effects[0]!.effect_id), false,
      "the compact tombstone remains dedupe authority without expanding the Inspector window");
    assert.match(visible.uncertain_effects[0]?.error ?? "", /may have completed/i);

    await store.transition(item!.inbox_item_id, "awaiting_result");
    await store.transition(item!.inbox_item_id, "acknowledged_no_reply");
    const terminalAuthority = new DatabaseSync(env.database);
    try {
      assert.equal((terminalAuthority.prepare("SELECT COUNT(*) AS count FROM effect_tombstones WHERE effect_id=?")
        .get(effects[0]!.effect_id) as { count: number }).count, 1,
      "terminal receipt retention keeps delayed completion/replay authority while its binding exists");
    } finally { terminalAuthority.close(); }
    const later = await store.ingestPoll({
      agent_id: "uncertain-budget", room_id: "room", last_observed_message_id: "201",
      messages: Array.from({ length: 200 }, (_, index) => ({
        source_message_id: String(index + 2), source_message: {}, activation: {},
      })),
    });
    for (const laterItem of later) {
      await store.transition(laterItem.inbox_item_id, "blocked", { last_error: "terminal retention fixture" });
      await store.skipBlocked(laterItem.inbox_item_id);
    }
    const detail = await store.detail("uncertain-budget", "room", "1");
    assert.equal(detail.availability, "pruned", "uncertain effects do not pin their parent receipt beyond ordinary retention");
    assert.equal(detail.uncertain_effects.length, 0,
      "full diagnostics are removed once ordinary receipt retention removes the exact provider-turn binding");
    assert.equal((await store.receipts("uncertain-budget")).length, 200);

    const bounded = new DatabaseSync(env.database);
    try {
      assert.equal((bounded.prepare("SELECT COUNT(*) AS count FROM effects WHERE agent_id=? AND state='uncertain'")
        .get("uncertain-budget") as { count: number }).count, 0);
      assert.equal((bounded.prepare("SELECT COUNT(*) AS count FROM effect_tombstones WHERE agent_id=?")
        .get("uncertain-budget") as { count: number }).count, 0,
      "bounded receipt retention removes the provider-turn binding before compact dedupe identity is discarded");
    } finally { bounded.close(); }
    await store.close();
  } finally { await env.cleanup(); }
});

test("effect journal bounds per-turn rows and payload bytes without stranding completed side effects", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T17:00:00.000Z");
    const [item] = await store.ingestPoll({
      agent_id: "bounded-effects", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "many tools" }, activation: {} }],
    });
    await store.transition(item!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(item!.inbox_item_id, "bounded-turn", {
      ...TEST_PROVIDER_TURN_AUTHORITY,
      origin_execution_generation_id: "run",
    });
    await seedActiveAgent(env, {
      agentId: "bounded-effects", roomId: "room", workAttemptId: "attempt",
      executionGenerationId: "run", providerContinuationId: "continuation",
    });
    const base = {
      agent_id: "bounded-effects", room_id: "room", execution_generation_id: "run",
      provider_turn_id: "bounded-turn", work_attempt_id: "attempt",
      current_execution_generation_id: "run", provider_continuation_id: "continuation",
      tool_name: "send_message",
    };
    await assert.rejects(() => store.prepareEffect({
      ...base, mcp_request_id: "oversized-request", request: { text: "x".repeat(65 * 1024) },
    }), /request exceeds the 65536-byte durable limit/i);

    const effects = [];
    const first = await store.prepareEffect({
      ...base, mcp_request_id: "effect-0", request: { text: "small" },
    });
    effects.push(first.effect);
    for (let index = 1; index <= 8; index += 1) {
      effects.push((await store.prepareEffect({
        ...base, mcp_request_id: `effect-${index}`, request: { text: "x".repeat(60 * 1024) },
      })).effect);
    }
    await assert.rejects(() => store.prepareEffect({
      ...base, mcp_request_id: "request-budget-overflow", request: { text: "x".repeat(60 * 1024) },
    }), /durable request budget/i);
    for (let index = effects.length; index < 127; index += 1) {
      effects.push((await store.prepareEffect({
        ...base, mcp_request_id: `effect-${index}`, request: { index },
      })).effect);
    }
    const competingStore = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T17:00:00.000Z");
    const raced = await Promise.allSettled([
      store.prepareEffect({ ...base, mcp_request_id: "effect-final-a", request: { contender: "a" } }),
      competingStore.prepareEffect({ ...base, mcp_request_id: "effect-final-b", request: { contender: "b" } }),
    ]);
    const admitted = raced.filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof store.prepareEffect>>> => result.status === "fulfilled");
    const rejected = raced.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    assert.equal(admitted.length, 1, "BEGIN IMMEDIATE serializes independent stores racing the final turn slot");
    assert.equal(rejected.length, 1);
    assert.match(String(rejected[0]!.reason), /at most 128 effects/i);
    effects.push(admitted[0]!.value.effect);
    await competingStore.close();
    await assert.rejects(() => store.prepareEffect({
      ...base, mcp_request_id: "effect-128", request: { over: true },
    }), /at most 128 effects/i);
    assert.equal((await store.prepareEffect({
      ...base, mcp_request_id: "effect-0", request: { text: "small" },
    })).created, false, "an exact replay remains available after admission reaches its cap");
    await assert.rejects(() => store.prepareRoomMoveEffect({
      agent_id: base.agent_id,
      room_id: base.room_id,
      effect_execution_generation_id: base.execution_generation_id,
      provider_turn_id: base.provider_turn_id,
      mcp_request_id: "move-after-cap",
      request: { name: "destination" },
      destination_room_id: "destination",
      daemon_generation: 1,
      work_attempt_id: base.work_attempt_id,
      execution_generation_id: base.current_execution_generation_id,
      provider_continuation_id: base.provider_continuation_id,
      agent_session_id: "agent-session",
      activating_inbox_item_id: item!.inbox_item_id,
    }), /at most 128 effects/i, "room moves share the same transactional per-turn admission cap");
    for (let index = 0; index < 4; index += 1) {
      await store.markEffectExecuting({ effect_id: effects[index]!.effect_id, ...base });
      const completed = await store.completeEffect({
        effect_id: effects[index]!.effect_id,
        result: { text: "r".repeat(250 * 1024) },
        expected: { agent_id: base.agent_id, work_attempt_id: base.work_attempt_id, provider_turn_id: base.provider_turn_id },
      });
      assert.equal(completed.state, "completed");
    }
    await store.markEffectExecuting({ effect_id: effects[4]!.effect_id, ...base });
    const omittedForBudget = await store.completeEffect({
      effect_id: effects[4]!.effect_id,
      result: { text: "r".repeat(250 * 1024) },
      expected: { agent_id: base.agent_id, work_attempt_id: base.work_attempt_id, provider_turn_id: base.provider_turn_id },
    });
    assert.deepEqual(omittedForBudget.result, {
      supervised_effect_result_omitted: true,
      reason: "durable_size_limit",
      serialized_bytes: 256011,
    }, "an already-executed effect settles with explicit omission instead of becoming immortal");

    await store.markEffectExecuting({ effect_id: effects[5]!.effect_id, ...base });
    const omittedUnserializable = await store.completeEffect({
      effect_id: effects[5]!.effect_id,
      result: { value: 1n },
      expected: { agent_id: base.agent_id, work_attempt_id: base.work_attempt_id, provider_turn_id: base.provider_turn_id },
    });
    assert.deepEqual(omittedUnserializable.result, {
      supervised_effect_result_omitted: true,
      reason: "not_json_serializable",
      serialized_bytes: null,
    });
    const checkPreparedOutcome = new DatabaseSync(env.database);
    try {
      assert.throws(
        () => checkPreparedOutcome.prepare("UPDATE effects SET outcome='{\"staged\":true}' WHERE id=?").run(effects[6]!.effect_id),
        /CHECK constraint failed|invalid/i,
        "unified effects schema forbids storing an outcome on a prepared effect",
      );
    } finally { checkPreparedOutcome.close(); }

    await store.markEffectExecuting({ effect_id: effects[7]!.effect_id, ...base });
    const failed = await store.completeEffect({
      effect_id: effects[7]!.effect_id,
      error: "failure ".repeat(8 * 1024),
      expected: { agent_id: base.agent_id, work_attempt_id: base.work_attempt_id, provider_turn_id: base.provider_turn_id },
    });
    assert.equal(failed.state, "failed");
    assert.ok(Buffer.byteLength(failed.error ?? "", "utf8") <= 16 * 1024);
    assert.match(failed.error ?? "", /\[truncated\]$/);
    const completionPastOrdinaryCap = await store.prepareEffect({
      ...base, mcp_request_id: "completion-after-cap", tool_name: "complete_room_turn",
      request: { outcome: "reply", text: "The final answer still fits." }, mutation: true,
    });
    assert.equal(completionPastOrdinaryCap.effect.state, "completed",
      "ordinary tools cannot exhaust the reserved structured-completion contract");
    await store.close();
  } finally { await env.cleanup(); }
});

test("effect retention is globally bounded across terminal turns while unresolved evidence remains durable", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T17:30:00.000Z");
    await seedActiveAgent(env, {
      agentId: "unresolved-retention", roomId: "room", workAttemptId: "attempt",
      executionGenerationId: "run-unresolved", providerContinuationId: "continuation",
    });
    const unresolvedItems = await store.ingestPoll({
      agent_id: "unresolved-retention",
      room_id: "room",
      last_observed_message_id: "129",
      messages: Array.from({ length: 129 }, (_, index) => ({
        source_message_id: String(index + 1), source_message: { index }, activation: {},
      })),
    });
    for (let index = 0; index < 128; index += 1) {
      const item = unresolvedItems[index]!;
      const providerTurnId = `unresolved-turn-${index}`;
      await store.transition(item.inbox_item_id, "dispatching");
      await store.checkpointTurnStarted(item.inbox_item_id, providerTurnId, {
        work_attempt_id: "attempt",
        origin_execution_generation_id: "run-unresolved",
        provider_continuation_id: "continuation",
      });
      const input = {
        agent_id: "unresolved-retention", room_id: "room", execution_generation_id: "run-unresolved",
        provider_turn_id: providerTurnId, work_attempt_id: "attempt",
        current_execution_generation_id: "run-unresolved", provider_continuation_id: "continuation",
        mcp_request_id: `unresolved-effect-${index}`, tool_name: "send_message", request: { index },
      };
      const prepared = await store.prepareEffect(input);
      await store.markEffectExecuting({ effect_id: prepared.effect.effect_id, ...input });
      await store.transition(item.inbox_item_id, "awaiting_result");
      await store.transition(item.inbox_item_id, "acknowledged_no_reply");
    }
    const blockedItem = unresolvedItems[128]!;
    await store.transition(blockedItem.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(blockedItem.inbox_item_id, "unresolved-turn-blocked", {
      work_attempt_id: "attempt",
      origin_execution_generation_id: "run-unresolved",
      provider_continuation_id: "continuation",
    });
    await assert.rejects(() => store.prepareEffect({
      agent_id: "unresolved-retention", room_id: "room", execution_generation_id: "run-unresolved",
      provider_turn_id: "unresolved-turn-blocked", work_attempt_id: "attempt",
      current_execution_generation_id: "run-unresolved", provider_continuation_id: "continuation",
      mcp_request_id: "unresolved-effect-blocked", tool_name: "send_message", request: { blocked: true },
    }), /at most 128 unresolved effects across turns/i);
    await store.transition(blockedItem.inbox_item_id, "awaiting_result");
    await store.transition(blockedItem.inbox_item_id, "acknowledged_no_reply");

    await seedActiveAgent(env, {
      agentId: "completed-retention", roomId: "room", workAttemptId: "attempt",
      executionGenerationId: "run-completed", providerContinuationId: "continuation",
    });
    const completedItems = await store.ingestPoll({
      agent_id: "completed-retention",
      room_id: "room",
      last_observed_message_id: "205",
      messages: Array.from({ length: 205 }, (_, index) => ({
        source_message_id: String(index + 1), source_message: { index }, activation: {},
      })),
    });
    for (let index = 0; index < completedItems.length; index += 1) {
      const item = completedItems[index]!;
      const providerTurnId = `completed-turn-${index}`;
      await store.transition(item.inbox_item_id, "dispatching");
      await store.checkpointTurnStarted(item.inbox_item_id, providerTurnId, {
        work_attempt_id: "attempt",
        origin_execution_generation_id: "run-completed",
        provider_continuation_id: "continuation",
      });
      const input = {
        agent_id: "completed-retention", room_id: "room", execution_generation_id: "run-completed",
        provider_turn_id: providerTurnId, work_attempt_id: "attempt",
        current_execution_generation_id: "run-completed", provider_continuation_id: "continuation",
        mcp_request_id: `completed-effect-${index}`, tool_name: "send_message", request: { index },
      };
      const prepared = await store.prepareEffect(input);
      await store.markEffectExecuting({ effect_id: prepared.effect.effect_id, ...input });
      await store.completeEffect({
        effect_id: prepared.effect.effect_id,
        result: { index },
        expected: { agent_id: input.agent_id, work_attempt_id: input.work_attempt_id, provider_turn_id: input.provider_turn_id },
      });
      await store.transition(item.inbox_item_id, "awaiting_result");
      await store.transition(item.inbox_item_id, "acknowledged_no_reply");
      if (index === 0) {
        // A completed turn-control journal intentionally keeps its exact
        // provider-turn coordinates for audit/operator history. Reproduce that
        // durable terminal shape before enough later receipts trigger pruning.
        const journal = new DatabaseSync(env.database);
        journal.prepare(`UPDATE agents SET last_turn_control_sequence=1,
          turn_control_inbox_item_id=?, turn_control_status='completed', turn_control_json=?
          WHERE agent_id=?`).run(
          item.inbox_item_id,
          JSON.stringify({
            action_id: "completed-control", action_sequence: 1, work_attempt_id: "attempt",
            execution_generation_id: "run-completed", target_room_id: "room",
            target_source_message_id: item.source_message_id, target_provider_continuation_id: "continuation",
            inbox_item_id: item.inbox_item_id, provider_turn_id: providerTurnId,
            has_correction: false, correction_text: null, correction_strategy: null,
            operator_resolution: null, status: "completed", capability: "native_interrupt",
            interrupted: true, resumed: false, state: null, stages: [], error: null,
            recorded_at: "2026-08-05T17:30:00.000Z", updated_at: "2026-08-05T17:30:00.000Z",
          }),
          "completed-retention",
        );
        journal.close();
      }
    }
    assert.equal((await store.receipts("unresolved-retention")).length, 129,
      "unresolved execution evidence pins only the globally capped receipt set");
    assert.equal((await store.receipts("completed-retention")).length, 200);
    assert.equal((await store.get(completedItems[0]!.inbox_item_id))?.source_message_id, "1",
      "the exact completed turn-control target remains inside the fixed receipt budget");
    assert.equal(await store.get(completedItems[1]!.inbox_item_id), null,
      "pinning the control target does not grow the bounded terminal history");
    await store.close();

    const inspection = new DatabaseSync(env.database);
    assert.equal((inspection.prepare(`SELECT COUNT(*) AS count FROM effects
      WHERE agent_id='unresolved-retention' AND state IN ('prepared','executing')`).get() as { count: number }).count, 128);
    assert.equal((inspection.prepare(`SELECT COUNT(*) AS count FROM effects
      WHERE agent_id='completed-retention'`).get() as { count: number }).count, 200,
    "completed effects are pruned with the same retained receipt scope");
    assert.equal(inspection.prepare("PRAGMA foreign_key_check").get(), undefined);
    assert.doesNotThrow(() => new DaemonStateSchema().createSchema(inspection),
      "retention cannot detach a completed turn-control journal from its exact inbox binding on reopen");
    assert.ok(inspection.prepare(`SELECT 1 FROM supervised_agent_provider_turn_bindings
      WHERE inbox_item_id=?`).get(completedItems[0]!.inbox_item_id),
    "the pinned receipt keeps its exact provider-turn authority binding");
    inspection.close();
  } finally { await env.cleanup(); }
});

test("effect completion releases every terminal receipt pin and converges physical history", async () => {
  const env = await fixture();
  const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T18:00:00.000Z");
  try {
    await seedActiveAgent(env, {
      agentId: "effect-unpin", roomId: "room", workAttemptId: "attempt",
      executionGenerationId: "run", providerContinuationId: "continuation",
    });
    const settle = async (index: number, withEffect: boolean) => {
      const item = await store.enqueueCorrection({
        agent_id: "effect-unpin", room_id: "room", source_message_id: `effect-unpin-${index}`,
        source_message: { index }, activation: { decision: "activate" },
      });
      assert.equal((await store.claimHead("effect-unpin"))?.inbox_item_id, item.inbox_item_id);
      const providerTurnId = `effect-unpin-turn-${index}`;
      await store.checkpointTurnStarted(item.inbox_item_id, providerTurnId, {
        work_attempt_id: "attempt", origin_execution_generation_id: "run", provider_continuation_id: "continuation",
      });
      let effectId: string | null = null;
      if (withEffect) {
        const input = {
          agent_id: "effect-unpin", room_id: "room", execution_generation_id: "run",
          provider_turn_id: providerTurnId, work_attempt_id: "attempt",
          current_execution_generation_id: "run", provider_continuation_id: "continuation",
          mcp_request_id: `effect-unpin-request-${index}`, tool_name: "send_message", request: { index },
        };
        const prepared = await store.prepareEffect(input);
        await store.markEffectExecuting({ effect_id: prepared.effect.effect_id, ...input });
        effectId = prepared.effect.effect_id;
      }
      await store.transition(item.inbox_item_id, "awaiting_result");
      await store.transition(item.inbox_item_id, "acknowledged_no_reply");
      return { effectId, providerTurnId };
    };

    for (let index = 0; index < 200; index += 1) await settle(index, false);
    const executing = [];
    for (let index = 200; index < 328; index += 1) executing.push(await settle(index, true));
    let inspection = new DatabaseSync(env.database);
    assert.equal(Number((inspection.prepare(`SELECT COUNT(*) AS count FROM inbox_items
      WHERE agent_id='effect-unpin'`).get() as { count: number }).count), 328,
    "executing effects intentionally pin their terminal receipts above ordinary history retention");
    assert.equal(Number((inspection.prepare(`SELECT COUNT(*) AS count FROM effects
      WHERE agent_id='effect-unpin' AND state='executing'`).get() as { count: number }).count), 128);
    inspection.close();

    for (const effect of executing) {
      await store.completeEffect({
        effect_id: effect.effectId!, result: { completed: true },
        expected: { agent_id: "effect-unpin", work_attempt_id: "attempt", provider_turn_id: effect.providerTurnId },
      });
    }
    inspection = new DatabaseSync(env.database);
    assert.equal(Number((inspection.prepare(`SELECT COUNT(*) AS count FROM inbox_items
      WHERE agent_id='effect-unpin'`).get() as { count: number }).count), 200,
    "the final unpin transaction converges immediately to the exact receipt budget");
    assert.equal(Number((inspection.prepare(`SELECT COUNT(*) AS count FROM effects
      WHERE agent_id='effect-unpin' AND state IN ('prepared','executing')`).get() as { count: number }).count), 0);
    assert.ok(Number((inspection.prepare(`SELECT COUNT(*) AS count FROM effects
      WHERE agent_id='effect-unpin'`).get() as { count: number }).count) <= 128);
    assert.deepEqual(inspection.prepare("PRAGMA foreign_key_check").all(), []);
    inspection.close();

    await store.close();
    const reopened = new SupervisedAgentInboxStore(env.database);
    assert.equal((await reopened.receipts("effect-unpin")).length, 200);
    await reopened.close();
    const reopenedManifest = new ManifestStore(env.database);
    assert.equal((await reopenedManifest.getEntry("effect-unpin"))?.provider_ref?.execution_generation_id, "run");
    await reopenedManifest.close();
  } finally {
    await store.close().catch(() => undefined);
    await env.cleanup();
  }
});

test("an effect that loses runtime authority before execution is durably failed", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T13:00:00.000Z");
    const [item] = await store.ingestPoll({
      agent_id: "stop-race", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "run effect" }, activation: {} }],
    });
    await store.transition(item!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(item!.inbox_item_id, "turn-stop-race", TEST_PROVIDER_TURN_AUTHORITY);
    await seedActiveAgent(env, {
      agentId: "stop-race", roomId: "room", workAttemptId: "attempt",
      executionGenerationId: "generation", providerContinuationId: "continuation",
    });
    const authority = {
      agent_id: "stop-race", room_id: "room", execution_generation_id: "generation",
      provider_turn_id: "turn-stop-race", work_attempt_id: "attempt",
      current_execution_generation_id: "generation", provider_continuation_id: "continuation",
      mcp_request_id: "request-stop-race", tool_name: "claim_task", request: { task_id: "task" },
    };
    const prepared = await store.prepareEffect(authority);

    const manifest = new ManifestStore(env.database);
    const current = await manifest.load();
    await manifest.write(current.entries.map((candidate) => candidate.id === "stop-race"
      ? { ...candidate, desired_state: "stopped" as const }
      : candidate));
    await manifest.close();

    await assert.rejects(
      () => store.markEffectExecuting({ effect_id: prepared.effect.effect_id, ...authority }),
      /lost its exact current runtime authority/,
    );
    const replay = await store.prepareEffect(authority);
    assert.equal(replay.effect.state, "failed", "the rejected execution CAS cannot leave an immortal prepared row");
    assert.match(replay.effect.error ?? "", /lost its exact current runtime authority/);
    await store.close();
  } finally { await env.cleanup(); }
});
