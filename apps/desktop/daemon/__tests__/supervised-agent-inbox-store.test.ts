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

const ACTIVATE = { decision: "activate", reason: "explicit_mention", addressed: true };

function personMessage(id: string, text = `person ${id}`) {
  return { source_message_id: id, source_message: { id, sender: "Dana", source: "browser", agent_identity: null, text }, activation: ACTIVATE };
}

function agentMessage(id: string) {
  return { source_message_id: id, source_message: { id, sender: "Peer | Dana's agent | Codex", source: "agent",
    agent_identity: { agent_key: "dana/peer", actor_label: "Peer" }, text: `agent ${id}` }, activation: ACTIVATE };
}

function boardNotice(id: string, text = `Board intent bi_${id} was approved. Continue the exact approved action.`) {
  return { source_message_id: id, source_message: { id, sender: "letagents", source: "system", agent_identity: null, text,
    timestamp: `2026-10-01 07:00:0${id.slice(-1)}+00` }, activation: ACTIVATE };
}

function taskWakeNotice(id: string, rule: string, task: string, from: string, to: string) {
  return { source_message_id: id, source_message: { id, sender: "letagents", source: "wake_rule", agent_identity: null,
    text: `Your wake rule ${rule} fired: ${task} moved to ${to}.\nYour note: close out ${task}.\n\n- ${task}: ${from} → ${to}\n\nThis rule is finished.` },
  activation: { decision: "activate", reason: "wake_rule", addressed: true } };
}

async function queueOrder(store: SupervisedAgentInboxStore, agentId: string): Promise<string[]> {
  return (await store.receipts(agentId)).filter((item) => !item.acknowledged_at).map((item) => item.source_message_id);
}

let queuedTurn = 0;

/** Start the claimed head's provider turn and finish it without a reply. */
async function runQueuedTurn(store: SupervisedAgentInboxStore, item: { inbox_item_id: string; agent_id: string },
  outcome: "no_reply" | "failed" = "no_reply", turn = `queued-turn-${++queuedTurn}`): Promise<void> {
  if (!(await store.get(item.inbox_item_id))!.provider_turn_id) await store.checkpointTurnStarted(item.inbox_item_id, turn, TEST_PROVIDER_TURN_AUTHORITY);
  await store.checkpointNormalizedTerminal({ inbox_item_id: item.inbox_item_id, agent_id: item.agent_id, execution_generation_id: "generation",
    provider_turn_id: turn, outcome, text: null, evidence: "stream",
    terminal_evidence: { turnId: turn, providerContinuationId: "continuation", outcome, text: null, evidence: "stream" } });
  if (outcome === "failed") return store.transition(item.inbox_item_id, "acknowledged_failed").then(() => undefined);
  await store.transition(item.inbox_item_id, "awaiting_result");
  await store.transition(item.inbox_item_id, "acknowledged_no_reply");
}

type QueuedNoticePayload = { instruction: string; activating_superseded_by: string | null; notices: Array<{ id: string; text: string; superseded_by: string | null }> };

test("a person's message is queued ahead of untouched automated work behind the head, FIFO among people", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-10-01T07:00:00.000Z");
    const [head] = await store.ingestPoll({ agent_id: "busy", room_id: "room", last_observed_message_id: "1", messages: [agentMessage("1")] });
    await store.claimHead("busy");
    await store.ingestPoll({ agent_id: "busy", room_id: "room", last_observed_message_id: "4",
      messages: [boardNotice("2"), agentMessage("3"), personMessage("4")] });
    assert.deepEqual(await queueOrder(store, "busy"), ["1", "4", "2", "3"], "the person passes notices and agent messages, never the head");
    const [person] = (await store.receipts("busy")).filter((item) => item.source_message_id === "4");
    assert.equal(person!.timeline.at(-1)?.detail, "Queued ahead of 2 earlier automated deliveries.");
    const replay = await store.ingestPoll({ agent_id: "busy", room_id: "room", last_observed_message_id: "6",
      messages: [personMessage("4"), agentMessage("5"), personMessage("6")] });
    assert.deepEqual(replay.map((item) => item.source_message_id), ["4", "5", "6"]);
    assert.deepEqual(replay.map((item) => item.fifo_sequence), [2, 6, 3], "returned items carry their committed positions");
    assert.deepEqual(await queueOrder(store, "busy"), ["1", "4", "6", "2", "3", "5"]);
    assert.equal((await store.get(head!.inbox_item_id))!.fifo_sequence, 1);
    assert.equal(await store.claimHead("busy"), null, "the in-flight head keeps FIFO authority");
    await runQueuedTurn(store, head!);
    const claimed: string[] = [];
    for (let item = await store.claimHead("busy"); item; item = await store.claimHead("busy")) {
      claimed.push(item.source_message_id);
      await runQueuedTurn(store, item);
    }
    assert.deepEqual(claimed, ["4", "6", "2", "3", "5"]);
    await store.ingestPoll({ agent_id: "paused", room_id: "room", last_observed_message_id: "1", messages: [agentMessage("1")] });
    await store.ingestPoll({ agent_id: "paused", room_id: "room", last_observed_message_id: "2", messages: [personMessage("2")] });
    assert.deepEqual(await queueOrder(store, "paused"), ["1", "2"], "an unclaimed head is never passed");
    await store.close();
  } finally { await env.cleanup(); }
});

test("people stop overtaking an automated delivery after five later people's messages passed it", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    await store.ingestPoll({ agent_id: "chatty", room_id: "room", last_observed_message_id: "2", messages: [agentMessage("1"), agentMessage("2")] });
    await store.claimHead("chatty");
    for (let id = 3; id <= 9; id += 1) {
      await store.ingestPoll({ agent_id: "chatty", room_id: "room", last_observed_message_id: String(id), messages: [personMessage(String(id))] });
    }
    assert.deepEqual(await queueOrder(store, "chatty"), ["1", "3", "4", "5", "6", "7", "2", "8", "9"]);
    await store.close();
  } finally { await env.cleanup(); }
});

test("a claimed notice carries the notices queued behind it, and they settle only when its turn completes", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-10-01T07:00:00.000Z");
    const [head] = await store.ingestPoll({ agent_id: "manager", room_id: "room", last_observed_message_id: "1", messages: [agentMessage("1")] });
    await store.claimHead("manager");
    await store.ingestPoll({ agent_id: "manager", room_id: "room", last_observed_message_id: "6", messages: [
      taskWakeNotice("2", "wake_a", "task_4", "in_review", "merged"), boardNotice("3"), agentMessage("4"),
      taskWakeNotice("5", "wake_a", "task_4", "merged", "done"), taskWakeNotice("6", "wake_b", "task_4", "merged", "done"),
    ] });
    assert.deepEqual(await queueOrder(store, "manager"), ["1", "2", "3", "4", "5", "6"], "ingestion settles nothing");
    await runQueuedTurn(store, head!);
    const claimed = (await store.claimHead("manager"))!;
    assert.equal(claimed.source_message_id, "2", "the oldest notice keeps its FIFO turn");
    assert.equal(claimed.activation.reason, "wake_rule", "the server activation is preserved");
    const payload = claimed.activation.queued_notices as QueuedNoticePayload;
    assert.equal(payload.activating_superseded_by, "5", "a newer firing of the same rule about task_4");
    assert.deepEqual(payload.notices.map(({ id, superseded_by }) => [id, superseded_by]), [["3", null], ["5", null], ["6", null]],
      "another agent's message is not a notice; a different rule about the same task is not superseded");
    assert.match(payload.notices[0]!.text, /bi_3 was approved/);
    assert.match(payload.instruction, /Check the current board/);
    assert.deepEqual(await queueOrder(store, "manager"), ["2", "3", "4", "5", "6"], "nothing settles at claim");
    await store.checkpointTurnStarted(claimed.inbox_item_id, "turn-2", TEST_PROVIDER_TURN_AUTHORITY);
    assert.deepEqual(await queueOrder(store, "manager"), ["2", "3", "4", "5", "6"], "nothing settles when the turn starts");
    const terminal = () => store.checkpointNormalizedTerminal({ inbox_item_id: claimed.inbox_item_id, agent_id: "manager",
      execution_generation_id: "generation", provider_turn_id: "turn-2", outcome: "no_reply", text: null, evidence: "stream",
      terminal_evidence: { turnId: "turn-2", providerContinuationId: "continuation", outcome: "no_reply", text: null, evidence: "stream" } });
    await terminal();
    assert.deepEqual(await queueOrder(store, "manager"), ["2", "4"], "the completed turn settles the notices it carried");
    const settled = (await store.getBySourceMessage("manager", "room", "5"))!;
    assert.equal(settled.state, "acknowledged_no_reply");
    assert.equal(settled.provider_turn_id, null);
    assert.equal(settled.attempt_count, 0);
    assert.equal(settled.last_error, "Delivered in the turn for 2 together with other queued notices, so this notice had no separate turn.");
    const timeline = (await store.receipts("manager")).find((item) => item.source_message_id === "5")!.timeline;
    assert.deepEqual(timeline.map((event) => event.phase), ["received", "queued", "no_reply"]);
    await terminal();
    assert.equal((await store.receipts("manager")).find((item) => item.source_message_id === "5")!.timeline.length, 3, "a repeated checkpoint settles nothing twice");
    await assert.rejects(store.transition(settled.inbox_item_id, "pending"), /Invalid supervised inbox transition/);
    await store.close();
  } finally { await env.cleanup(); }
});

test("a notice skipped, reset or retried before its turn starts leaves the notices behind it queued", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    await store.ingestPoll({ agent_id: "skipper", room_id: "room", last_observed_message_id: "3",
      messages: [boardNotice("1"), taskWakeNotice("2", "wake_a", "task_4", "in_review", "merged"), boardNotice("3")] });
    let head = (await store.claimHead("skipper"))!;
    assert.deepEqual(queuedNoticeIdsOf(head), ["2", "3"]);
    await store.resetPreNativeHandoff(head.inbox_item_id);
    await store.ingestPoll({ agent_id: "skipper", room_id: "room", last_observed_message_id: "4", messages: [boardNotice("4")] });
    head = (await store.claimHead("skipper"))!;
    assert.deepEqual(queuedNoticeIdsOf(head), ["2", "3", "4"], "a new claim recomputes the batch");
    await store.transition(head.inbox_item_id, "blocked", { last_error: "provider unavailable" });
    await store.retryBlocked(head.inbox_item_id);
    head = (await store.claimHead("skipper"))!;
    assert.deepEqual(queuedNoticeIdsOf(head), ["2", "3", "4"]);
    await store.transition(head.inbox_item_id, "blocked", { last_error: "provider unavailable" });
    await store.skipBlocked(head.inbox_item_id);
    assert.deepEqual(await queueOrder(store, "skipper"), ["2", "3", "4"], "skipping notice 1 drops only notice 1");
    for (const id of ["2", "3", "4"]) assert.equal((await store.getBySourceMessage("skipper", "room", id))!.last_error, null);
    const next = (await store.claimHead("skipper"))!;
    assert.equal(next.source_message_id, "2");
    assert.deepEqual(queuedNoticeIdsOf(next), ["3", "4"]);
    await store.close();
  } finally { await env.cleanup(); }
});

function queuedNoticeIdsOf(item: { activation: Record<string, unknown> }): string[] {
  return ((item.activation.queued_notices as QueuedNoticePayload | undefined)?.notices ?? []).map((entry) => entry.id);
}

test("a steady stream of agent messages and notices cannot defer an older board intent", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    const intent = (id: string) => boardNotice(id, `New board intent bi_${id}: use approve_board_intent or deny_board_intent to decide it.`);
    const ciWake = (id: string) => ({ source_message_id: id, source_message: { id, sender: "letagents", source: "wake_rule", agent_identity: null,
      text: `Your wake rule wake_${id} fired: CI finished on #8: 1 failed.\n\nThis rule keeps watching.` }, activation: ACTIVATE });
    await store.ingestPoll({ agent_id: "m", room_id: "room", last_observed_message_id: "3", messages: [agentMessage("1"), intent("2"), agentMessage("3")] });
    const ran: Array<{ id: string; carried: string[] }> = [];
    const agentIds = ["1", "3"];
    let next = 4;
    for (let cycle = 0; cycle < 18; cycle += 1) {
      const head = (await store.claimHead("m"))!;
      ran.push({ id: head.source_message_id, carried: queuedNoticeIdsOf(head) });
      // While this turn runs, one agent message and one wake notice arrive.
      const agent = String(next++); const wake = String(next++);
      agentIds.push(agent);
      await store.ingestPoll({ agent_id: "m", room_id: "room", last_observed_message_id: wake, messages: [agentMessage(agent), ciWake(wake)] });
      await runQueuedTurn(store, head);
    }
    assert.deepEqual(ran.slice(0, 3), [{ id: "1", carried: [] }, { id: "2", carried: ["5"] }, { id: "3", carried: [] }],
      "the intent runs on turn 2, as in plain FIFO, carrying the wake notice that arrived meanwhile");
    const agentTurns = ran.filter((turn) => agentIds.includes(turn.id)).map((turn) => Number(turn.id));
    assert.deepEqual(agentTurns, agentIds.slice(0, agentTurns.length).map(Number), "agent messages keep FIFO order");
    const pending = await queueOrder(store, "m");
    const oldestPendingAgent = Math.min(...pending.filter((id) => agentIds.includes(id)).map(Number));
    assert.ok(pending.filter((id) => !agentIds.includes(id)).every((id) => Number(id) > oldestPendingAgent),
      "no notice waits behind an agent message that arrived after it");
    const delivered = new Set(ran.flatMap((turn) => [turn.id, ...turn.carried]));
    for (const receipt of await store.receipts("m")) {
      if (!receipt.acknowledged_at) continue;
      assert.ok(delivered.has(receipt.source_message_id), `${receipt.source_message_id} was settled only after a turn carried it`);
    }
    await store.close();
  } finally { await env.cleanup(); }
});

test("at most sixteen notices ride in one turn; the rest wait for the next notice turn and none are dropped", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    const [head] = await store.ingestPoll({ agent_id: "m", room_id: "room", last_observed_message_id: "100", messages: [personMessage("100")] });
    await store.claimHead("m");
    await store.ingestPoll({ agent_id: "m", room_id: "room", last_observed_message_id: "118", messages: [
      boardNotice("101"), ...Array.from({ length: 17 }, (_, index) => boardNotice(String(102 + index))),
    ] });
    await runQueuedTurn(store, head!);
    const first = (await store.claimHead("m"))!;
    assert.equal(first.source_message_id, "101");
    assert.deepEqual(queuedNoticeIdsOf(first), Array.from({ length: 16 }, (_, index) => String(102 + index)));
    await runQueuedTurn(store, first);
    assert.deepEqual(await queueOrder(store, "m"), ["118"]);
    await store.close();
  } finally { await env.cleanup(); }
});

const ROW_TOUCHES: Record<string, (database: DatabaseSync, item: { inbox_item_id: string; agent_id: string; room_id: string }) => void> = {
  "a provider-turn binding": (database, item) => database.prepare(`INSERT INTO supervised_agent_provider_turn_bindings
    (inbox_item_id,agent_id,room_id,work_attempt_id,origin_execution_generation_id,provider_continuation_id,provider_turn_id)
    VALUES (?,?,?,'attempt','generation','continuation',?)`).run(item.inbox_item_id, item.agent_id, item.room_id, `bound-${item.agent_id}`),
  "turn-control history": (database, item) => {
    database.prepare(`INSERT INTO agents(agent_id,sort_order,created_by,created_at,display_name,room_id,provider,charter,desired_state,observed_state,condition,turn_control_inbox_item_id,turn_control_status,turn_control_json)
      VALUES (?,(SELECT COALESCE(MAX(sort_order),0)+1 FROM agents),'test','2026-10-01T07:00:00.000Z',?,?,'codex','test','running','working','none',?,'completed',?)`)
      .run(item.agent_id, item.agent_id, item.room_id, item.inbox_item_id, JSON.stringify({ action_id: "touch", status: "completed", inbox_item_id: item.inbox_item_id }));
  },
  "a retry event": (database, item) => database.prepare(`INSERT INTO supervised_agent_inbox_events
    (inbox_item_id,event_sequence,idempotency_key,phase,observed_at,detail) VALUES (?,3,'retry_failure:pre_dispatch:1','retry_scheduled','2026-10-01T07:00:00.000Z','x')`)
    .run(item.inbox_item_id),
  "a non-pending state": (database, item) => database.prepare("UPDATE inbox_items SET state='retryable' WHERE inbox_item_id=?").run(item.inbox_item_id),
};

for (const [touch, apply] of Object.entries(ROW_TOUCHES)) {
  test(`a queued row with ${touch} is a barrier for people and for notice batches`, async () => {
    const env = await fixture();
    const database = new DatabaseSync(env.database);
    try {
      const store = new SupervisedAgentInboxStore(env.database);
      await store.ingestPoll({ agent_id: "people", room_id: "room", last_observed_message_id: "2", messages: [agentMessage("1"), boardNotice("2")] });
      await store.claimHead("people");
      apply(database, (await store.getBySourceMessage("people", "room", "2"))!);
      await store.ingestPoll({ agent_id: "people", room_id: "room", last_observed_message_id: "4", messages: [boardNotice("3"), personMessage("4")] });
      assert.deepEqual(await queueOrder(store, "people"), ["1", "2", "4", "3"], "the person does not pass the touched row");

      await store.ingestPoll({ agent_id: "batch", room_id: "room", last_observed_message_id: "3", messages: [boardNotice("1"), boardNotice("2"), boardNotice("3")] });
      apply(database, (await store.getBySourceMessage("batch", "room", "2"))!);
      const head = (await store.claimHead("batch"))!;
      assert.equal(head.source_message_id, "1");
      assert.deepEqual(queuedNoticeIdsOf(head), [], "the batch stops at the touched row");
      await store.close();
    } finally { database.close(); await env.cleanup(); }
  });
}

test("a row revived by a room-move rollback and rows from another room are barriers", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    await store.bootstrapCursor({ agent_id: "mover", room_id: "old", last_observed_message_id: "9" });
    const [current] = await store.ingestPoll({ agent_id: "mover", room_id: "old", expected_cursor: "9", last_observed_message_id: "11",
      messages: [agentMessage("10"), boardNotice("11")] });
    await store.claimHead("mover");
    await store.checkpointTurnStarted(current!.inbox_item_id, "turn-move", TEST_PROVIDER_TURN_AUTHORITY);
    await store.commitRoomMoveQueue({ operation_id: "move_1", agent_id: "mover", old_room_id: "old", after_fifo_sequence: current!.fifo_sequence });
    await store.commitRoomMoveCursor({ agent_id: "mover", source_room_id: "old", destination_room_id: "new", last_observed_message_id: "40" });
    await store.rollbackRoomMoveIngress({ operation_id: "move_1", agent_id: "mover", source_room_id: "old", destination_room_id: "new",
      source_cursor_present: true, source_cursor: "11", after_fifo_sequence: current!.fifo_sequence });
    await store.ingestPoll({ agent_id: "mover", room_id: "old", last_observed_message_id: "13", messages: [boardNotice("12"), personMessage("13")] });
    assert.deepEqual(await queueOrder(store, "mover"), ["10", "11", "13", "12"], "the person does not pass the revived row");

    await store.ingestPoll({ agent_id: "rooms", room_id: "a", last_observed_message_id: "2", messages: [agentMessage("1"), boardNotice("2")] });
    const inFlight = await store.claimHead("rooms");
    await store.commitRoomMoveCursor({ agent_id: "rooms", source_room_id: "a", destination_room_id: "b", last_observed_message_id: "10" });
    await store.ingestPoll({ agent_id: "rooms", room_id: "b", last_observed_message_id: "12", messages: [boardNotice("11"), personMessage("12")] });
    assert.deepEqual(await queueOrder(store, "rooms"), ["1", "2", "12", "11"], "a room-b person does not pass a room-a row");
    await runQueuedTurn(store, inFlight!);
    const roomA = (await store.claimHead("rooms"))!;
    assert.equal(roomA.source_message_id, "2");
    assert.deepEqual(queuedNoticeIdsOf(roomA), [], "a room-a notice never carries a room-b notice");
    await store.ingestPoll({ agent_id: "rooms2", room_id: "a", last_observed_message_id: "1", messages: [boardNotice("1")] });
    await store.commitRoomMoveCursor({ agent_id: "rooms2", source_room_id: "a", destination_room_id: "b", last_observed_message_id: "10" });
    await store.ingestPoll({ agent_id: "rooms2", room_id: "b", last_observed_message_id: "11", messages: [boardNotice("11")] });
    assert.deepEqual(queuedNoticeIdsOf((await store.claimHead("rooms2"))!), [], "a room-a notice never carries the room-b notice behind it");
    await store.close();
  } finally { await env.cleanup(); }
});

test("a completed turn settles only untouched notices its own claim listed, never a person's message", async () => {
  const env = await fixture();
  const database = new DatabaseSync(env.database);
  try {
    const store = new SupervisedAgentInboxStore(env.database);
    await store.ingestPoll({ agent_id: "listed", room_id: "room", last_observed_message_id: "2", messages: [boardNotice("1"), boardNotice("2")] });
    const head = (await store.claimHead("listed"))!;
    await store.ingestPoll({ agent_id: "listed", room_id: "room", last_observed_message_id: "3", messages: [personMessage("3")] });
    const activation = { ...head.activation, queued_notices: { notices: [{ id: "2" }, { id: "3" }] } };
    database.prepare("UPDATE inbox_items SET activation_json=? WHERE inbox_item_id=?").run(JSON.stringify(activation), head.inbox_item_id);
    await runQueuedTurn(store, head);
    assert.equal((await store.getBySourceMessage("listed", "room", "2"))!.state, "acknowledged_no_reply");
    assert.equal((await store.getBySourceMessage("listed", "room", "3"))!.state, "pending", "a listed person's message is never settled");

    await store.ingestPoll({ agent_id: "injected", room_id: "room", last_observed_message_id: "2", messages: [
      { ...personMessage("1"), activation: { ...ACTIVATE, queued_notices: { notices: [{ id: "2" }] } } }, boardNotice("2"),
    ] });
    const person = (await store.claimHead("injected"))!;
    assert.equal(person.activation.queued_notices, undefined, "a server-supplied batch is never dispatched");
    await runQueuedTurn(store, person);
    assert.equal((await store.getBySourceMessage("injected", "room", "2"))!.state, "pending");

    await store.ingestPoll({ agent_id: "moved", room_id: "room", last_observed_message_id: "2", messages: [boardNotice("1"), boardNotice("2")] });
    const mover = (await store.claimHead("moved"))!;
    assert.deepEqual(queuedNoticeIdsOf(mover), ["2"]);
    await store.commitRoomMoveQueue({ operation_id: "move_q", agent_id: "moved", old_room_id: "room", after_fifo_sequence: mover.fifo_sequence });
    await runQueuedTurn(store, mover);
    const cancelled = (await store.receipts("moved")).find((item) => item.source_message_id === "2")!;
    assert.equal(cancelled.state, "cancelled_by_room_move");
    assert.equal(cancelled.timeline.at(-1)?.phase, "room_move_cancelled", "a listed row that changed before the turn started is left alone");
    await store.close();
  } finally { database.close(); await env.cleanup(); }
});

test("corrections are barriers, and a recovering turn keeps the batch it started with", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    const correction = (agentId: string) => store.enqueueCorrection({ agent_id: agentId, room_id: "room", source_message_id: "correction:action-1",
      source_message: { text: "use the new plan", sender: { kind: "supervisor_correction" } },
      activation: { decision: "activate", reason: "human_correction", addressed: true } });
    await store.ingestPoll({ agent_id: "corrected", room_id: "room", last_observed_message_id: "1", messages: [agentMessage("1")] });
    await store.claimHead("corrected");
    await correction("corrected");
    await store.ingestPoll({ agent_id: "corrected", room_id: "room", last_observed_message_id: "3", messages: [boardNotice("2"), personMessage("3")] });
    assert.deepEqual(await queueOrder(store, "corrected"), ["1", "correction:action-1", "3", "2"], "a person does not pass a correction");

    await store.ingestPoll({ agent_id: "notified", room_id: "room", last_observed_message_id: "1", messages: [boardNotice("1")] });
    await correction("notified");
    await store.ingestPoll({ agent_id: "notified", room_id: "room", last_observed_message_id: "2", messages: [boardNotice("2")] });
    assert.deepEqual(queuedNoticeIdsOf((await store.claimHead("notified"))!), [], "a notice batch never reaches past a correction");

    await store.ingestPoll({ agent_id: "asked", room_id: "room", last_observed_message_id: "1", messages: [boardNotice("1")] });
    await store.ingestPoll({ agent_id: "asked", room_id: "room", last_observed_message_id: "3", messages: [personMessage("2"), boardNotice("3")] });
    assert.deepEqual(await queueOrder(store, "asked"), ["1", "2", "3"]);
    assert.deepEqual(queuedNoticeIdsOf((await store.claimHead("asked"))!), [], "a notice batch never reaches past a person's message");

    await store.ingestPoll({ agent_id: "recovering", room_id: "room", last_observed_message_id: "2", messages: [boardNotice("1"), boardNotice("2")] });
    const started = (await store.claimHead("recovering"))!;
    await store.checkpointTurnStarted(started.inbox_item_id, "turn-recover", TEST_PROVIDER_TURN_AUTHORITY);
    await store.normalizeStartupRecovery("recovering");
    await store.ingestPoll({ agent_id: "recovering", room_id: "room", last_observed_message_id: "3", messages: [boardNotice("3")] });
    const recovered = (await store.claimHead("recovering"))!;
    assert.equal(recovered.provider_turn_id, "turn-recover");
    assert.deepEqual(recovered.activation, started.activation, "the recovered turn's prompt is not rebuilt");
    assert.deepEqual(await queueOrder(store, "recovering"), ["1", "2", "3"]);
    await runQueuedTurn(store, recovered, "no_reply", "turn-recover");
    assert.deepEqual(await queueOrder(store, "recovering"), ["3"], "the recovered turn settles the notices it started with");
    await store.close();
  } finally { await env.cleanup(); }
});

test("a turn that fails, is stopped, or ends unreadable after it starts leaves its listed notices queued", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    for (const agentId of ["failed", "stopped", "unreadable"]) {
      await store.ingestPoll({ agent_id: agentId, room_id: "room", last_observed_message_id: "3",
        messages: [boardNotice("1"), boardNotice("2"), boardNotice("3")] });
    }
    const failed = (await store.claimHead("failed"))!;
    assert.deepEqual(queuedNoticeIdsOf(failed), ["2", "3"]);
    await runQueuedTurn(store, failed, "failed");
    assert.deepEqual(await queueOrder(store, "failed"), ["2", "3"], "a failed turn keeps its notices for the next turn");

    const stopped = (await store.claimHead("stopped"))!;
    await store.checkpointTurnStarted(stopped.inbox_item_id, "turn-stopped", TEST_PROVIDER_TURN_AUTHORITY);
    await store.cancelInterruptedTurn(stopped.inbox_item_id);
    assert.deepEqual(await queueOrder(store, "stopped"), ["2", "3"], "a turn stopped after it started keeps its notices queued");

    const unreadable = (await store.claimHead("unreadable"))!;
    await store.checkpointTurnStarted(unreadable.inbox_item_id, "turn-unreadable", TEST_PROVIDER_TURN_AUTHORITY);
    const unreadableTerminal = (outcome: "unreadable" | "no_reply") => store.checkpointNormalizedTerminal({ inbox_item_id: unreadable.inbox_item_id,
      agent_id: "unreadable", execution_generation_id: "generation", provider_turn_id: "turn-unreadable", outcome, text: null,
      evidence: outcome === "unreadable" ? "none" : "stream",
      terminal_evidence: { turnId: "turn-unreadable", providerContinuationId: "continuation", outcome, text: null, evidence: outcome === "unreadable" ? "none" : "stream" } });
    await unreadableTerminal("unreadable");
    assert.deepEqual(await queueOrder(store, "unreadable"), ["1", "2", "3"], "an unreadable result settles nothing");
    await unreadableTerminal("no_reply");
    assert.deepEqual(await queueOrder(store, "unreadable"), ["1"], "the re-read completion settles them once");
    await store.close();
  } finally { await env.cleanup(); }
});

test("the pass budget survives head changes: one person per turn passes a peer message at most five times", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    await store.ingestPoll({ agent_id: "m", room_id: "room", last_observed_message_id: "2", messages: [personMessage("1"), agentMessage("2")] });
    const ran: string[] = [];
    let next = 3;
    for (let cycle = 0; cycle < 10; cycle += 1) {
      const head = (await store.claimHead("m"))!;
      ran.push(head.source_message_id);
      const person = String(next++);
      await store.ingestPoll({ agent_id: "m", room_id: "room", last_observed_message_id: person, messages: [personMessage(person)] });
      await runQueuedTurn(store, head);
    }
    assert.deepEqual(ran, ["1", "3", "4", "5", "6", "7", "2", "8", "9", "10"]);
    const peer = (await store.receipts("m")).find((item) => item.source_message_id === "2")!;
    assert.deepEqual(peer.timeline.filter((event) => event.detail?.startsWith("A person's message")).map((event) => event.detail),
      ["3", "4", "5", "6", "7"].map((id) => `A person's message (${id}) was queued ahead of this one.`));
    await store.close();
  } finally { await env.cleanup(); }
});

test("documented limits: a blocked head shows its old batch until Retry, and a person queued after the claim does not unlist a notice", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database);
    await store.ingestPoll({ agent_id: "crash", room_id: "room", last_observed_message_id: "3", messages: [boardNotice("1"), boardNotice("2"), boardNotice("3")] });
    const head = (await store.claimHead("crash"))!;
    await store.checkpointDispatchIntent(head.inbox_item_id);
    await store.normalizeStartupRecovery("crash");
    const blocked = (await store.get(head.inbox_item_id))!;
    assert.equal(blocked.state, "blocked");
    assert.deepEqual(queuedNoticeIdsOf(blocked), ["2", "3"], "the blocked head keeps the list it was claimed with");
    await store.ingestPoll({ agent_id: "crash", room_id: "room", last_observed_message_id: "4", messages: [boardNotice("4")] });
    await store.retryBlocked(head.inbox_item_id);
    assert.deepEqual(queuedNoticeIdsOf((await store.claimHead("crash"))!), ["2", "3", "4"], "Retry rebuilds it");

    await store.ingestPoll({ agent_id: "late", room_id: "room", last_observed_message_id: "2", messages: [boardNotice("1"), boardNotice("2")] });
    const claimed = (await store.claimHead("late"))!;
    await store.ingestPoll({ agent_id: "late", room_id: "room", last_observed_message_id: "3", messages: [personMessage("3")] });
    assert.deepEqual(await queueOrder(store, "late"), ["1", "3", "2"]);
    await runQueuedTurn(store, claimed);
    assert.equal((await store.getBySourceMessage("late", "room", "2"))!.state, "acknowledged_no_reply",
      "the turn's prompt already carried notice 2, so it settles even though the person now sits ahead of it");
    await store.close();
  } finally { await env.cleanup(); }
});
