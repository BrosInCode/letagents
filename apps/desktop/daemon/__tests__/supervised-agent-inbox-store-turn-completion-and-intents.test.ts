import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SupervisedAgentInboxStore } from "../supervised-agent-inbox-store.js";
import { seedBoundedMcpEffectRow } from "./helpers/bounded-effect-seed.js";
import {
  TEST_PROVIDER_TURN_AUTHORITY,
  fixture,
  seedActiveAgent,
} from "./supervised-agent-inbox-store.fixture.js";

test("structured room-turn completion is an atomic durable singleton across concurrency and restart", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T13:10:00.000Z");
    const [item] = await store.ingestPoll({
      agent_id: "cursor-completion", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "answer this" }, activation: {} }],
    });
    await store.transition(item!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(item!.inbox_item_id, "cursor-turn", TEST_PROVIDER_TURN_AUTHORITY);
    await seedActiveAgent(env, {
      agentId: "cursor-completion", roomId: "room", workAttemptId: "attempt",
      executionGenerationId: "generation", providerContinuationId: "continuation",
    });
    const authority = {
      agent_id: "cursor-completion", room_id: "room", execution_generation_id: "generation",
      provider_turn_id: "cursor-turn", work_attempt_id: "attempt",
      current_execution_generation_id: "generation", provider_continuation_id: "continuation",
    };
    const completion = { outcome: "reply" as const, text: "Durable public answer." };
    const preCompletionEffect = await store.prepareEffect({
      ...authority, mcp_request_id: "read-before-complete", tool_name: "get_board",
      request: {}, mutation: false,
    });
    const preCompletionMoveInput = {
      agent_id: authority.agent_id,
      room_id: authority.room_id,
      effect_execution_generation_id: authority.execution_generation_id,
      provider_turn_id: authority.provider_turn_id,
      mcp_request_id: "move-before-complete",
      request: { name: "next-room" },
      destination_room_id: "next-room",
      daemon_generation: 1,
      work_attempt_id: authority.work_attempt_id,
      execution_generation_id: authority.current_execution_generation_id,
      provider_continuation_id: authority.provider_continuation_id,
      agent_session_id: "cursor-completion-session",
      activating_inbox_item_id: item!.inbox_item_id,
    };
    const preCompletionMove = await store.prepareRoomMoveEffect(preCompletionMoveInput);
    const competingStore = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T13:10:00.000Z");
    const concurrent = await Promise.all([
      store.prepareEffect({
        ...authority, mcp_request_id: "complete-1", tool_name: "complete_room_turn",
        request: completion, mutation: true,
      }),
      competingStore.prepareEffect({
        ...authority, mcp_request_id: "complete-2", tool_name: "complete_room_turn",
        request: completion, mutation: true,
      }),
    ]);
    assert.equal(concurrent[0]!.effect.state, "completed");
    assert.equal(concurrent[1]!.effect.state, "completed");
    assert.equal(concurrent[0]!.effect.effect_id, concurrent[1]!.effect.effect_id,
      "independent stores converge on the one exact-turn proposal");
    assert.equal((await competingStore.prepareEffect({
      ...authority, mcp_request_id: "read-before-complete", tool_name: "get_board",
      request: {}, mutation: false,
    })).effect.effect_id, preCompletionEffect.effect.effect_id,
    "completion keeps idempotent replay of an already-admitted effect available");
    await assert.rejects(() => competingStore.markEffectExecuting({
      effect_id: preCompletionEffect.effect.effect_id,
      ...authority,
    }), /already complete.*may no longer execute/i,
    "an effect prepared before completion cannot cross its execution boundary afterward");
    assert.equal((await competingStore.prepareEffect({
      ...authority, mcp_request_id: "read-before-complete", tool_name: "get_board",
      request: {}, mutation: false,
    })).effect.state, "failed", "the completion fence is durable across exact replay");
    assert.equal((await competingStore.prepareRoomMoveEffect(preCompletionMoveInput)).effect.effect_id,
      preCompletionMove.effect.effect_id,
      "the exact prepared room move remains replayable for completion-coupled reconciliation");
    await assert.rejects(competingStore.prepareRoomMoveEffect({
      ...preCompletionMoveInput,
      mcp_request_id: "move-after-complete",
      request: { name: "another-room" },
      destination_room_id: "another-room",
    }), /already complete.*no new effects/i,
    "join_room cannot bypass the completed-turn admission seal");
    await assert.rejects(competingStore.prepareEffect({
      ...authority, mcp_request_id: "read-after-complete", tool_name: "get_board",
      request: {}, mutation: false,
    }), /already complete.*no new effects/i,
    "the atomic completion transaction seals the effect lane for every later request id");
    await competingStore.close();
    await store.close();

    // Simulate the only pre-atomic crash shape that can exist across an
    // upgrade: the request is durable but its old two-phase callback did not
    // checkpoint completion. Reopen must finish it locally, never quarantine.
    const legacy = new DatabaseSync(env.database);
    const completedId = concurrent[0]!.effect.effect_id;
    legacy.prepare("DELETE FROM effects WHERE id=?").run(completedId);
    seedBoundedMcpEffectRow(legacy, {
      id: completedId,
      agent_id: authority.agent_id,
      room_id: authority.room_id,
      execution_generation_id: authority.execution_generation_id,
      provider_turn_id: authority.provider_turn_id,
      mcp_request_id: concurrent[0]!.effect.mcp_request_id,
      tool_name: "complete_room_turn",
      request: completion,
      mutation: true,
      state: "executing",
      retryable: true,
      max_attempts: 8,
      attempt_count: 1,
    });
    legacy.close();

    const reopened = new SupervisedAgentInboxStore(env.database);
    const recovered = await reopened.prepareEffect({
      ...authority, mcp_request_id: "complete-after-restart", tool_name: "complete_room_turn",
      request: completion, mutation: true,
    });
    assert.equal(recovered.effect.state, "completed");
    assert.equal(recovered.effect.effect_id, concurrent[0]!.effect.effect_id);
    assert.equal((await reopened.prepareEffect({
      ...authority, mcp_request_id: "read-before-complete", tool_name: "get_board",
      request: {}, mutation: false,
    })).effect.state, "failed", "restart preserves the execution fence on pre-completion effects");
    const durable = await reopened.roomTurnCompletionEffects("cursor-completion", "generation", "cursor-turn");
    assert.equal(durable.length, 1);
    assert.equal(durable[0]?.state, "completed");
    assert.deepEqual(durable[0]?.request, { outcome: "reply", text: "Durable public answer." });
    assert.deepEqual(await reopened.roomTurnCompletionEffects("cursor-completion", "different-generation", "cursor-turn"), []);
    assert.deepEqual(await reopened.roomTurnCompletionEffects("cursor-completion", "generation", "different-turn"), []);

    await assert.rejects(() => reopened.prepareEffect({
      ...authority, mcp_request_id: "complete-conflict", tool_name: "complete_room_turn",
      request: { outcome: "no_reply" }, mutation: true,
    }), /different completion proposal/i);
    assert.equal((await reopened.roomTurnCompletionEffects("cursor-completion", "generation", "cursor-turn")).length, 1);
    await reopened.close();
  } finally { await env.cleanup(); }
});

test("room-turn completion waits until every already-executing effect has durably finished", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T13:12:00.000Z");
    const [item] = await store.ingestPoll({
      agent_id: "completion-order", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "mutate then answer" }, activation: {} }],
    });
    await store.transition(item!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(item!.inbox_item_id, "ordered-turn", TEST_PROVIDER_TURN_AUTHORITY);
    await seedActiveAgent(env, {
      agentId: "completion-order", roomId: "room", workAttemptId: "attempt",
      executionGenerationId: "generation", providerContinuationId: "continuation",
    });
    const authority = {
      agent_id: "completion-order", room_id: "room", execution_generation_id: "generation",
      provider_turn_id: "ordered-turn", work_attempt_id: "attempt",
      current_execution_generation_id: "generation", provider_continuation_id: "continuation",
    };
    const mutation = await store.prepareEffect({
      ...authority, mcp_request_id: "mutation", tool_name: "send_message",
      request: { text: "side effect first" }, mutation: true,
    });
    await store.markEffectExecuting({ effect_id: mutation.effect.effect_id, ...authority });
    const read = await store.prepareEffect({
      ...authority, mcp_request_id: "oversized-read", tool_name: "get_board",
      request: {}, mutation: false,
    });
    await store.markEffectExecuting({ effect_id: read.effect.effect_id, ...authority });
    await assert.rejects(store.prepareEffect({
      ...authority, mcp_request_id: "completion-too-early", tool_name: "complete_room_turn",
      request: { outcome: "no_reply" }, mutation: true,
    }), /cannot complete while an earlier effect is still executing/i,
    "completion cannot claim to be the last action while an earlier effect is across its execution boundary");
    const legacy = new DatabaseSync(env.database);
    seedBoundedMcpEffectRow(legacy, {
      id: "legacy-completion",
      agent_id: authority.agent_id,
      room_id: authority.room_id,
      execution_generation_id: authority.execution_generation_id,
      provider_turn_id: authority.provider_turn_id,
      mcp_request_id: "legacy-completion-request",
      tool_name: "complete_room_turn",
      request: { outcome: "no_reply" },
      mutation: true,
      state: "executing",
      retryable: true,
      max_attempts: 8,
      attempt_count: 1,
      created_at: "2026-08-05T13:12:00.000Z",
      updated_at: "2026-08-05T13:12:00.000Z",
    });
    legacy.close();
    await assert.rejects(store.prepareEffect({
      ...authority, mcp_request_id: "legacy-completion-request", tool_name: "complete_room_turn",
      request: { outcome: "no_reply" }, mutation: true,
    }), /cannot complete while an earlier effect is still executing/i,
    "restart replay of a pre-atomic completion cannot bypass the same ordering fence");
    await store.completeEffect({
      effect_id: mutation.effect.effect_id,
      result: { delivered: true },
      expected: { agent_id: authority.agent_id, work_attempt_id: authority.work_attempt_id, provider_turn_id: authority.provider_turn_id },
    });
    const completion = await store.prepareEffect({
      ...authority, mcp_request_id: "legacy-completion-request", tool_name: "complete_room_turn",
      request: { outcome: "no_reply" }, mutation: true,
    });
    assert.equal(completion.effect.state, "completed");
    await store.close();
  } finally { await env.cleanup(); }
});

test("reply publication settles unexecuted ordinary effects but preserves prepared room moves", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-05T13:15:00.000Z");
    const [item] = await store.ingestPoll({
      agent_id: "terminal-effect", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "finish" }, activation: {} }],
    });
    await store.transition(item!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(item!.inbox_item_id, "turn-terminal", TEST_PROVIDER_TURN_AUTHORITY);
    await seedActiveAgent(env, {
      agentId: "terminal-effect", roomId: "room", workAttemptId: "attempt",
      executionGenerationId: "generation", providerContinuationId: "continuation",
    });
    const base = {
      agent_id: "terminal-effect", room_id: "room", execution_generation_id: "generation",
      provider_turn_id: "turn-terminal", work_attempt_id: "attempt",
      current_execution_generation_id: "generation", provider_continuation_id: "continuation",
    };
    const ordinary = await store.prepareEffect({
      ...base, mcp_request_id: "use-final", tool_name: "send_message", request: { reply_to: "1", text: "answer" },
    });
    const move = await store.prepareEffect({
      ...base, mcp_request_id: "move", tool_name: "join_room", request: { name: "next-room" },
    });
    const read = await store.prepareEffect({
      ...base, mcp_request_id: "large-board-read", tool_name: "get_board", request: {}, mutation: false,
    });
    await store.markEffectExecuting({ effect_id: read.effect.effect_id, ...base });
    await store.checkpointTerminalOutcome(item!.inbox_item_id, JSON.stringify({ kind: "reply", text: "answer" }));
    await store.transition(item!.inbox_item_id, "awaiting_result");
    await store.transition(item!.inbox_item_id, "publishing");
    await store.checkpointPublication({
      inbox_item_id: item!.inbox_item_id, room_id: "room", canonical_message_id: "published-answer",
    });

    assert.equal((await store.prepareEffect({
      ...base, mcp_request_id: "use-final", tool_name: "send_message", request: { reply_to: "1", text: "answer" },
    })).effect.state, "failed");
    assert.equal((await store.prepareEffect({
      ...base, mcp_request_id: "large-board-read", tool_name: "get_board", request: {}, mutation: false,
    })).effect.state, "failed", "terminal publication settles an abandoned read journal");
    assert.equal((await store.preparedRoomMoves("terminal-effect"))[0]?.effect_id, move.effect.effect_id,
      "the post-publication room-move journal remains available for reconciliation");
    assert.notEqual(ordinary.effect.effect_id, move.effect.effect_id);
    await store.close();
  } finally { await env.cleanup(); }
});

test("GIF intent survives restart, can be replaced or cleared, and never completes a turn", async () => {
  const env = await fixture();
  let store = new SupervisedAgentInboxStore(env.database);
  const authority = { agent_id: "gif-agent", room_id: "room", execution_generation_id: "generation",
    provider_turn_id: "native-turn", work_attempt_id: "attempt", current_execution_generation_id: "generation",
    provider_continuation_id: "continuation" };
  try {
    const [item] = await store.ingestPoll({ agent_id: authority.agent_id, room_id: "room", last_observed_message_id: "msg_1",
      messages: [{ source_message_id: "msg_1", source_message: { id: "msg_1", text: "Good work" }, activation: {} }] });
    await store.transition(item!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(item!.inbox_item_id, authority.provider_turn_id, TEST_PROVIDER_TURN_AUTHORITY);
    await seedActiveAgent(env, { agentId: authority.agent_id, roomId: "room", workAttemptId: "attempt",
      executionGenerationId: "generation", providerContinuationId: "continuation" });
    const gif = { provider: "giphy", id: "abc123", title: "Nice work", text_fallback_only: true };
    const request = { ...authority, mcp_request_id: "gif", tool_name: "set_reply_gif", request: { gif }, mutation: true };
    await assert.rejects(store.prepareEffect(request, async () => { throw new Error("authority lost"); }), /authority lost/);
    assert.equal(await store.replyGif(item!.inbox_item_id), null);
    const first = await store.prepareEffect(request);
    assert.equal(first.effect.state, "completed");
    assert.deepEqual(await store.replyGif(item!.inbox_item_id), gif);
    assert.equal((await store.get(item!.inbox_item_id))!.state, "dispatching");
    await store.close(); store = new SupervisedAgentInboxStore(env.database);
    assert.deepEqual(await store.prepareEffect(request), { created: false, effect: first.effect });
    assert.deepEqual(await store.replyGif(item!.inbox_item_id), gif);
    await store.prepareEffect({ ...request, mcp_request_id: "clear", request: { gif: null } });
    assert.equal(await store.replyGif(item!.inbox_item_id), null);
    await assert.rejects(store.prepareEffect({ ...request, mcp_request_id: "other-room", request: { gif, room_id: "different" } }), /Invalid GIF/);
    await store.prepareEffect({ ...authority, mcp_request_id: "finish", tool_name: "complete_room_turn", request: { outcome: "no_reply" } });
    await assert.rejects(store.prepareEffect({ ...request, mcp_request_id: "too-late" }), /already complete/);
  } finally { await store.close(); await env.cleanup(); }
});

test("suggested reply intent survives restart, can be replaced or cleared, works on any turn, and never completes a turn", async () => {
  const env = await fixture();
  let store = new SupervisedAgentInboxStore(env.database);
  const authority = { agent_id: "suggest-agent", room_id: "room", execution_generation_id: "generation",
    provider_turn_id: "native-turn", work_attempt_id: "attempt", current_execution_generation_id: "generation",
    provider_continuation_id: "continuation" };
  try {
    const [item] = await store.ingestPoll({ agent_id: authority.agent_id, room_id: "room", last_observed_message_id: "msg_1",
      messages: [{ source_message_id: "msg_1", source_message: { id: "msg_1", text: "Is CI green?" }, activation: {} }] });
    await store.transition(item!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(item!.inbox_item_id, authority.provider_turn_id, TEST_PROVIDER_TURN_AUTHORITY);
    await seedActiveAgent(env, { agentId: authority.agent_id, roomId: "room", workAttemptId: "attempt",
      executionGenerationId: "generation", providerContinuationId: "continuation" });
    const request = { ...authority, mcp_request_id: "suggest", tool_name: "set_reply_suggestion", request: { text: "  Yes, merge it  " }, mutation: true };
    assert.equal(await store.replySuggestion(item!.inbox_item_id), null);
    const first = await store.prepareEffect(request);
    assert.equal(first.effect.state, "completed");
    assert.equal(await store.replySuggestion(item!.inbox_item_id), "Yes, merge it");
    assert.equal((await store.get(item!.inbox_item_id))!.state, "dispatching");
    await store.close(); store = new SupervisedAgentInboxStore(env.database);
    assert.equal(await store.replySuggestion(item!.inbox_item_id), "Yes, merge it");
    await store.prepareEffect({ ...request, mcp_request_id: "replace", request: { text: "Use option 2" } });
    assert.equal(await store.replySuggestion(item!.inbox_item_id), "Use option 2");
    await store.prepareEffect({ ...request, mcp_request_id: "clear", request: { text: null } });
    assert.equal(await store.replySuggestion(item!.inbox_item_id), null);
    await assert.rejects(store.prepareEffect({ ...request, mcp_request_id: "empty", request: { text: "   " } }), /Invalid reply suggestion/);
    await assert.rejects(store.prepareEffect({ ...request, mcp_request_id: "long", request: { text: "x".repeat(501) } }), /Invalid reply suggestion/);
    await assert.rejects(store.prepareEffect({ ...request, mcp_request_id: "extra", request: { text: "Yes", room_id: "other" } }), /Invalid reply suggestion/);
    await store.prepareEffect({ ...authority, mcp_request_id: "finish", tool_name: "complete_room_turn", request: { outcome: "no_reply" } });
    await assert.rejects(store.prepareEffect({ ...request, mcp_request_id: "too-late" }), /already complete/);
  } finally { await store.close(); await env.cleanup(); }
});

test("reply attachment intent survives restart, can be replaced or cleared, journals no path, and never completes a turn", async () => {
  const env = await fixture();
  let store = new SupervisedAgentInboxStore(env.database);
  const authority = { agent_id: "files-agent", room_id: "room", execution_generation_id: "generation",
    provider_turn_id: "native-turn", work_attempt_id: "attempt", current_execution_generation_id: "generation",
    provider_continuation_id: "continuation" };
  const file = (name: string) => ({ spool_id: "c".repeat(32), name, mime_type: "image/png", size_bytes: 9, sha256: "d".repeat(64) });
  try {
    const [item] = await store.ingestPoll({ agent_id: authority.agent_id, room_id: "room", last_observed_message_id: "msg_1",
      messages: [{ source_message_id: "msg_1", source_message: { id: "msg_1", text: "Show me" }, activation: {} }] });
    await store.transition(item!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(item!.inbox_item_id, authority.provider_turn_id, TEST_PROVIDER_TURN_AUTHORITY);
    await seedActiveAgent(env, { agentId: authority.agent_id, roomId: "room", workAttemptId: "attempt",
      executionGenerationId: "generation", providerContinuationId: "continuation" });
    const request = { ...authority, mcp_request_id: "files", tool_name: "set_reply_attachments", request: { files: [file("before.png")] }, mutation: true };
    assert.deepEqual(await store.replyAttachments(item!.inbox_item_id), []);
    const first = await store.prepareEffect(request);
    assert.equal(first.effect.state, "completed");
    assert.match(JSON.stringify(first.effect.result), /REPLY_ATTACHMENTS_RECORDED/);
    assert.deepEqual(await store.replyAttachments(item!.inbox_item_id), [file("before.png")]);
    assert.equal((await store.get(item!.inbox_item_id))!.state, "dispatching");
    await store.close(); store = new SupervisedAgentInboxStore(env.database);
    assert.deepEqual(await store.prepareEffect(request), { created: false, effect: first.effect });
    await store.prepareEffect({ ...request, mcp_request_id: "replace", request: { files: [file("after.png")] } });
    assert.deepEqual(await store.replyAttachments(item!.inbox_item_id), [file("after.png")]);
    await store.prepareEffect({ ...request, mcp_request_id: "clear", request: { files: null } });
    assert.deepEqual(await store.replyAttachments(item!.inbox_item_id), []);
    for (const invalid of [{ files: ["/Users/owner/.ssh/id_ed25519"] }, { files: [{ ...file("a.png"), path: "/workspace/a.png" }] }, { files: [file("a/b.png")] }]) {
      await assert.rejects(store.prepareEffect({ ...request, mcp_request_id: `invalid-${JSON.stringify(invalid).length}`, request: invalid }), /Invalid reply attachments/);
    }
    await store.prepareEffect({ ...authority, mcp_request_id: "finish", tool_name: "complete_room_turn", request: { outcome: "no_reply" } });
    await assert.rejects(store.prepareEffect({ ...request, mcp_request_id: "too-late" }), /already complete/);
  } finally { await store.close(); await env.cleanup(); }
});

test("reply-thread intent commits atomically, deduplicates exact requests and permits later work", async () => {
  const env = await fixture();
  let store = new SupervisedAgentInboxStore(env.database);
  const authority = {
    agent_id: "thread-agent", room_id: "room", execution_generation_id: "generation",
    provider_turn_id: "native-turn", work_attempt_id: "attempt",
    current_execution_generation_id: "generation", provider_continuation_id: "continuation",
  };
  try {
    const [item] = await store.ingestPoll({ agent_id: authority.agent_id, room_id: "room", last_observed_message_id: "msg_1",
      messages: [{ source_message_id: "msg_1", source_message: { id: "msg_1", text: "answer here" }, activation: {} }] });
    await store.transition(item!.inbox_item_id, "dispatching");
    await store.checkpointTurnStarted(item!.inbox_item_id, authority.provider_turn_id, TEST_PROVIDER_TURN_AUTHORITY);
    await seedActiveAgent(env, { agentId: authority.agent_id, roomId: "room", workAttemptId: "attempt",
      executionGenerationId: "generation", providerContinuationId: "continuation" });
    // A busy turn can outlive the rolling observation window. Silent later
    // messages must not erase the provenance of its still-active source.
    await store.ingestPoll({ agent_id: authority.agent_id, room_id: "room", last_observed_message_id: "msg_502", messages: [],
      observed_messages: Array.from({ length: 501 }, (_, n) => ({ source_message_id: `msg_${n + 2}`,
        source_message: { id: `msg_${n + 2}` }, activation: {}, activation_decision: "ignore" })) });
    const request = { ...authority, mcp_request_id: "intent", tool_name: "set_reply_thread", request: {}, mutation: true };
    await assert.rejects(store.prepareEffect(request, async () => { throw new Error("authority lost before commit"); }), /authority lost/);
    assert.equal(await store.hasInterceptedThreadReply(item!.inbox_item_id), false, "no half-committed intent");
    const first = await store.prepareEffect(request);
    assert.equal(first.effect.state, "completed");
    assert.equal(first.effect.mutation, true);
    assert.deepEqual(first.effect.request, {});
    assert.equal(await store.hasInterceptedThreadReply(item!.inbox_item_id), true);
    assert.equal((await store.get(item!.inbox_item_id))?.state, "dispatching", "routing cannot complete the turn");
    await store.close(); store = new SupervisedAgentInboxStore(env.database);
    assert.deepEqual(await store.prepareEffect(request), { created: false, effect: first.effect }, "lost receipt response is safe across restart");
    const second = await store.prepareEffect({ ...request, mcp_request_id: "intent-again" });
    assert.equal(second.effect.state, "completed");
    for (const mcp_request_id of ["intent", "intent-again"]) {
      await assert.rejects(store.prepareEffect({ ...request, mcp_request_id, tool_name: "send_message", request: { text: "different" } }), /reused/);
    }
    for (const tool_name of ["get_board", "update_task"]) {
      const next = await store.prepareEffect({ ...authority, mcp_request_id: tool_name, tool_name, request: {} });
      assert.equal(next.effect.state, "prepared", `${tool_name} remains available after thread selection`);
    }
    await store.prepareEffect({ ...authority, mcp_request_id: "finish", tool_name: "complete_room_turn", request: { outcome: "no_reply" } });
    await assert.rejects(store.prepareEffect({ ...request, mcp_request_id: "too-late" }), /already complete/);
    await store.checkpointNormalizedTerminal({ inbox_item_id: item!.inbox_item_id, agent_id: authority.agent_id,
      execution_generation_id: "generation", provider_turn_id: "native-turn", outcome: "no_reply", text: null, evidence: "stream",
      terminal_evidence: { turnId: "native-turn", providerContinuationId: "continuation", outcome: "no_reply", text: null, evidence: "stream" } });
    await store.transition(item!.inbox_item_id, "awaiting_result");
    await store.transition(item!.inbox_item_id, "acknowledged_no_reply");
    const db = new DatabaseSync(env.database);
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM supervised_agent_observed_messages WHERE source_message_id='msg_1'").get()!.n, 0,
        "terminal turns release their provenance pin back to normal retention");
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM supervised_agent_publications").get()!.n, 0, "no intent publishes text");
    } finally { db.close(); }
  } finally { await store.close(); await env.cleanup(); }
});

test("reply-thread intent rejects foreign or stale authority, extra arguments and synthetic sources", async () => {
  for (const sourceKind of ["observed", "synthetic", "copied-parent"] as const) {
    const env = await fixture();
    const store = new SupervisedAgentInboxStore(env.database);
    try {
      const source = { source_message_id: sourceKind === "copied-parent" ? "task-continuation:parent" : "msg_1",
        source_message: { id: "msg_1", text: "source" }, activation: {} };
      const item = sourceKind === "observed"
        ? (await store.ingestPoll({ agent_id: "thread-agent", room_id: "room", last_observed_message_id: "msg_1", messages: [source] }))[0]!
        : await store.enqueueCorrection({ agent_id: "thread-agent", room_id: "room", ...source });
      await store.transition(item.inbox_item_id, "dispatching");
      await store.checkpointTurnStarted(item.inbox_item_id, "native-turn", TEST_PROVIDER_TURN_AUTHORITY);
      await seedActiveAgent(env, { agentId: "thread-agent", roomId: "room", workAttemptId: "attempt",
        executionGenerationId: "generation", providerContinuationId: "continuation" });
      const input = { agent_id: "thread-agent", room_id: "room", execution_generation_id: "generation", provider_turn_id: "native-turn",
        work_attempt_id: "attempt", current_execution_generation_id: "generation", provider_continuation_id: "continuation",
        mcp_request_id: "intent", tool_name: "set_reply_thread", request: {}, mutation: true };
      if (sourceKind !== "observed") {
        await assert.rejects(store.prepareEffect(input), /observed activating room message/);
      } else {
        for (const key of ["agent_id", "room_id", "execution_generation_id", "provider_turn_id", "work_attempt_id", "current_execution_generation_id", "provider_continuation_id"] as const) {
          await assert.rejects(store.prepareEffect({ ...input, [key]: "foreign" }), /authority/);
        }
        for (const request of [null, [], { room_id: "other" }, { thread_parent_id: "msg_2" }, { text: "answer" }]) {
          await assert.rejects(store.prepareEffect({ ...input, request }), /empty object/);
        }
        await assert.rejects(store.prepareEffect({ ...input, mutation: false }), /classification/);
        await store.cancelInterruptedTurn(item.inbox_item_id);
        await assert.rejects(store.prepareEffect(input), /authority/);
      }
      assert.equal(await store.hasInterceptedThreadReply(item.inbox_item_id), false);
    } finally { await store.close(); await env.cleanup(); }
  }
});
