import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
  SUPERVISOR_DAEMON_PROTOCOL_VERSION,
  mapAgentInspectorDetail,
  mapEntry,
  SupervisorDaemonClient,
} from "../main/supervisor-daemon.js";
import { loadHostApprovalSigner } from "../main/host-approval-auth.js";
import { PIPE_ALLOWANCE_MS } from "./platform.js";
import {
  daemonScriptPath,
  approvalStorage,
  fixture,
  startWireDaemon,
  closeServer,
} from "./supervisor-daemon.fixture.js";

test("agent inspector detail mapper validates every bounded wire section", () => {
  const input = { entryId: "agent_1", roomId: "room_1", sourceMessageId: "msg_1" };
  const wire = {
    availability: "available", entry_id: "agent_1", room_id: "room_1", requested_source_message_id: "msg_1", inbox_item_id: "inbox_1",
    source_message: { id: "msg_1", room_id: "room_1", sender: "Ada", text: "ship it", created_at: "2026-01-01T00:00:00.000Z", reply_to: null, thread_root_id: "msg_1", activation: { decision: "activate" } },
    receipt: { state: "acknowledged", attempt_count: 1, provider_turn_id: "turn_1", outcome: { kind: "reply", text: "done", evidence: "transcript" }, last_error: null, blocked_by_inbox_item_id: null, next_attempt_at_ms: null },
    terminal: { outcome: "reply", normalized_text: "done", evidence_source: "transcript", observed_at: "2026-01-01T00:00:01.000Z" },
    publication: { client_message_id: "client_1", canonical_message_id: "msg_2", room_id: "room_1" },
    timeline: [{ event_sequence: 1, phase: "published", observed_at: "2026-01-01T00:00:02.000Z", detail: "msg_2" }],
    items: [{ source_message_id: "msg_1", inbox_item_id: "inbox_1", state: "acknowledged", attempt_count: 1, updated_at: "2026-01-01T00:00:02.000Z", sender: "Ada", text_preview: "ship it", created_at: "2026-01-01T00:00:00.000Z", outcome: { kind: "reply", text: "done" }, provider_turn_id: "turn_1", last_error: null, canonical_message_id: "msg_2" }],
    uncertain_effects: [{ effect_id: "effect_1", tool_name: "send_message", mcp_request_id: "request_1", error: "May have completed.", created_at: "2026-01-01T00:00:01.000Z", updated_at: "2026-01-01T00:00:02.000Z" }],
    history_boundary: { earliest_retained_observed_message_id: "msg_1", earliest_retained_inbox_message_id: "msg_1", earliest_retained_receipt_sequence: 1, pruned_before_message_id: null, pruned_at: null },
  };
  const usage = { providerContinuationId: "thread", executionGenerationId: "generation", daemonGeneration: 1,
    account: { state: "available", windows: [{ id: "primary", label: "5 hours", usedPercent: 31, resetsAt: null, observedAt: "2026-10-10T20:00:00.000Z" }] }, context: null, compaction: null };
  assert.deepEqual(mapAgentInspectorDetail({ ...wire, usage }, input).usage, usage);
  assert.equal(mapAgentInspectorDetail({ ...wire, usage: { ...usage, daemonGeneration: "1" } }, input).usage, null);
  const mapped = mapAgentInspectorDetail(wire, input);
  assert.equal(mapped.requested_source_message_id, "msg_1");
  assert.equal(mapped.items[0]?.sender, "Ada");
  assert.equal(mapped.uncertain_effects[0]?.effect_id, "effect_1");
  assert.equal(mapped.timeline[0]?.sequence, 1);
  assert.equal(mapped.timeline[0]?.observedAt, "2026-01-01T00:00:02.000Z");
  assert.equal(mapped.recorded_execution, undefined, "older supervisors remain compatible");
  assert.equal(mapped.runtime_control, undefined, "older supervisors may omit control health");
  assert.equal(mapped.prepared_context, null, "older supervisors have no captured room context");
  const intervention = { actionId: "control-1", recordedAt: "2026-01-01T00:01:00.000Z",
    hasCorrection: true, correctionText: "Keep the API unchanged", strategy: "native",
    operatorResolution: null, status: "uncertain", interrupted: null, resumed: null };
  assert.deepEqual(mapAgentInspectorDetail({ ...wire, latest_intervention: intervention }, input).latest_intervention, intervention);
  assert.equal(mapAgentInspectorDetail({ ...wire, latest_intervention: { ...intervention, status: "applied" } }, input).latest_intervention, null);
  assert.equal(mapAgentInspectorDetail({ ...wire, availability: "pruned", inbox_item_id: null, source_message: null,
    receipt: null, terminal: null, publication: null, timeline: [], latest_intervention: intervention }, input).latest_intervention, null);
  const context = { preparedAt: "2026-01-01T00:00:00.000Z", totalMessages: 1, omittedMessages: 0,
    messages: [{ id: "msg-0", sender: "Ada", text: "Keep the API unchanged", truncated: false }] };
  assert.deepEqual(mapAgentInspectorDetail({ ...wire, prepared_context: context }, input).prepared_context, context);
  for (const invalid of [
    { ...context, preparedAt: "invalid" }, { ...context, totalMessages: 2 }, { ...context, omittedMessages: -1 },
    { ...context, totalMessages: 31, messages: Array(31).fill(context.messages[0]) },
    { ...context, messages: [{ ...context.messages[0], text: "a".repeat(2_001) }] },
    { ...context, messages: [{ ...context.messages[0], truncated: "false" }] },
  ]) {
    const result = mapAgentInspectorDetail({ ...wire, prepared_context: invalid }, input);
    assert.equal(result.prepared_context, null);
    assert.deepEqual(result.receipt, mapped.receipt, "malformed optional context cannot hide receipts");
  }
  assert.equal(mapAgentInspectorDetail({ ...wire, availability: "pruned", inbox_item_id: null, source_message: null,
    receipt: null, terminal: null, publication: null, timeline: [], prepared_context: context }, input).prepared_context, null);
  const runtimeControl = { control_state: "degraded", runtime_state: "ready", observed_at: "2026-01-01T00:00:03.000Z",
    execution_generation_id: "generation-1", daemon_generation_id: "4" };
  assert.deepEqual(mapAgentInspectorDetail({ ...wire, runtime_control: runtimeControl }, input).runtime_control, runtimeControl);
  assert.deepEqual(mapAgentInspectorDetail({ ...wire, runtime_control: { ...runtimeControl, runtime_generation_id: "opaque-birth" } }, input).runtime_control,
    { ...runtimeControl, runtime_generation_id: "opaque-birth" });
  for (const invalidBirth of [null, "", "   ", 42]) {
    assert.deepEqual(mapAgentInspectorDetail({ ...wire, runtime_control: { ...runtimeControl, runtime_generation_id: invalidBirth } }, input).runtime_control, runtimeControl);
  }
  const malformedRuntimeControl = mapAgentInspectorDetail({ ...wire, runtime_control: { ...runtimeControl, control_state: "failed" } }, input);
  assert.equal(malformedRuntimeControl.runtime_control, null, "malformed optional control evidence is isolated");
  assert.deepEqual(malformedRuntimeControl.receipt, mapped.receipt);
  const operation = { executionId: "command-1", operation: "command", outcome: "failed", startObserved: true, outputBytes: 50, sideEffects: "possible", exitCode: 1, signalNumber: null };
  const turn = { turnId: "retained-turn-1", state: "terminal", outcome: "completed", operations: [operation] };
  const execution = { availability: "available", truncated: false, evidenceIncomplete: true, turns: [turn] };
  assert.deepEqual(mapAgentInspectorDetail({ ...wire, recorded_execution: execution }, input).recorded_execution, execution);
  const unverified = { ...execution, turns: [] };
  assert.deepEqual(mapAgentInspectorDetail({ ...wire, recorded_execution: unverified }, input).recorded_execution, unverified);
  for (const availability of ["not_captured", "unavailable"]) {
    assert.deepEqual(mapAgentInspectorDetail({ ...wire, recorded_execution: { availability } }, input).recorded_execution, { availability });
  }
  for (const invalid of [
    null, { ...execution, rawOutput: "never display" }, { ...execution, evidenceIncomplete: false, turns: [] },
    { ...execution, evidenceIncomplete: "false" }, { ...execution, turns: [turn, turn] },
    { ...execution, turns: Array.from({ length: 33 }, (_, i) => ({ ...turn, turnId: `turn-${i}` })) },
    { ...execution, turns: [{ ...turn, operations: Array.from({ length: 129 }, (_, i) => ({ ...operation, executionId: `op-${i}` })) }] },
    { ...execution, turns: Array.from({ length: 2 }, (_, i) => ({ ...turn, turnId: `turn-${i}`, operations: Array.from({ length: 65 }, (_, j) => ({ ...operation, executionId: `op-${j}` })) })) },
    { ...execution, turns: [{ ...turn, state: "active" }] },
    { ...execution, turns: [{ ...turn, operations: [operation, operation] }] },
    ...[
      { ...operation, command: "not part of this projection" }, { ...operation, operation: "invented" },
      { ...operation, executionId: "bad\nidentity" }, { ...operation, outputBytes: -1 },
      { ...operation, outputBytes: Number.MAX_SAFE_INTEGER + 1 }, { ...operation, exitCode: 1.1 },
      { ...operation, signalNumber: 0 }, { ...operation, outcome: null },
      { ...operation, outcome: "denied_before_start" },
    ].map((row) => ({ ...execution, turns: [{ ...turn, operations: [row] }] })),
  ]) {
    const result = mapAgentInspectorDetail({ ...wire, recorded_execution: invalid }, input);
    assert.deepEqual(result.recorded_execution, { availability: "unavailable" });
    assert.deepEqual(result.receipt, mapped.receipt, "optional evidence cannot take delivery receipts down");
  }
  for (const kind of ["failed", "interrupted"]) {
    const settled = mapAgentInspectorDetail({ ...wire,
      receipt: { ...wire.receipt, state: "acknowledged_failed", outcome: { kind } },
      terminal: { ...wire.terminal, outcome: kind, normalized_text: null },
      publication: null,
      items: [{ ...wire.items[0], state: "acknowledged_failed", outcome: { kind }, canonical_message_id: null }],
    }, input);
    assert.equal(settled.receipt?.state, "acknowledged_failed");
    assert.equal(settled.receipt?.outcome?.kind, kind);
    assert.equal(settled.items[0]?.state, "acknowledged_failed");
    assert.equal(settled.publication, null);
  }
  assert.throws(() => mapAgentInspectorDetail({ ...wire, room_id: "room_2" }, input), /invalid or unfenced/);
  assert.throws(() => mapAgentInspectorDetail({ ...wire, requested_source_message_id: "msg_other" }, input), /invalid or unfenced/);
  assert.throws(() => mapAgentInspectorDetail({ ...wire, source_message: { ...wire.source_message, id: "msg_other" } }, input), /invalid or unfenced/);
  assert.throws(() => mapAgentInspectorDetail(wire, { entryId: "agent_1", roomId: "room_1", sourceMessageId: null }), /invalid or unfenced/);
  assert.doesNotThrow(() => mapAgentInspectorDetail({ ...wire, availability: "not_loaded", requested_source_message_id: null, inbox_item_id: null, source_message: null, receipt: null, terminal: null, publication: null, timeline: [] }, { entryId: "agent_1", roomId: "room_1", sourceMessageId: null }));
  assert.equal(mapAgentInspectorDetail({ ...wire, availability: "pruned", inbox_item_id: null, source_message: null, receipt: null, terminal: null, publication: null, timeline: [], recorded_execution: execution }, input).recorded_execution, undefined, "a missing exact source never displays nested execution evidence");
  assert.throws(() => mapAgentInspectorDetail({ ...wire, items: [{ ...wire.items[0], state: "invented" }] }, input), /invalid or unfenced/);
  assert.throws(() => mapAgentInspectorDetail({ ...wire, timeline: Array.from({ length: 101 }, () => wire.timeline[0]) }, input), /invalid or unfenced/);
  assert.throws(() => mapAgentInspectorDetail({ ...wire, timeline: [{ ...wire.timeline[0], event_sequence: 0 }] }, input), /invalid or unfenced/);
  assert.throws(() => mapAgentInspectorDetail({ ...wire, uncertain_effects: Array.from({ length: 33 }, () => wire.uncertain_effects[0]) }, input), /invalid or unfenced/);
  assert.throws(() => mapAgentInspectorDetail({ ...wire, history_boundary: { ...wire.history_boundary, earliest_retained_receipt_sequence: -1 } }, input), /invalid or unfenced/);
});

test("agent inspector detail is capability-negotiated and preserves its optional exact-source fence", async () => {
  const env = await fixture(); const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 36);
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, spawnDaemon: () => { throw new Error("healthy daemon must be reused"); } });
    const detail = await client.getAgentInspectorDetail({ entryId: "agent_1", roomId: "room_1", sourceMessageId: null });
    assert.equal(detail.availability, "not_loaded");
    assert.deepEqual(wire.requests.find((request) => request.method === "supervisor.get_agent_inspector_detail")?.params, { entry_id: "agent_1", room_id: "room_1", source_message_id: null });
    await client.getAgentInspectorDetail({ entryId: "agent_1", roomId: "room_1", sourceMessageId: null, refreshAccountUsage: true });
    assert.deepEqual(wire.requests.filter((request) => request.method === "supervisor.get_agent_inspector_detail").at(-1)?.params,
      { entry_id: "agent_1", room_id: "room_1", source_message_id: null, refresh_account_usage: true }, "only the Overview's read asks for the account's limits");
    await assert.rejects(() => client.getAgentInspectorDetail({ entryId: "", roomId: "room_1" }), /exact non-empty/);
  } finally { await closeServer(wire.server, env.socketPath); if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; await env.cleanup(); }
});

test("Inspector settings and room-move RPCs preserve strict typed coordinates", async () => {
  const env = await fixture(); const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 39);
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, spawnDaemon: () => { throw new Error("healthy daemon must be reused"); } });
    const configuration = await client.getAgentConfiguration("agent_1", 39);
    assert.equal(configuration.configRevision, 1);
    assert.equal(configuration.supervisedPermissionProfiles[0]?.id, "full_access");
    assert.equal(configuration.supervisedPermissionProfiles[0]?.status, "available");
    await client.updateAgentConfiguration({
      entryId: "agent_1", daemonGeneration: 39, expectedRevision: 1,
      // Cast deliberately simulates a compromised renderer attempting to
      // submit native flags through the public bridge.
      configuration: { model: null, reasoningEffort: null, charter: "help", permissionProfileId: "full_access", providerLaunchPolicy: { sandboxPolicy: "weakened" } } as never,
    });
    assert.deepEqual(await client.applyAgentConfiguration({
      entryId: "agent_1", daemonGeneration: 39, expectedConfigurationRevision: 2,
    }), { outcome: "restarting" });
    const prepared = await client.prepareRoomMove({ entryId: "agent_1", destinationRoomId: "room_2", requestId: "request_1", daemonGeneration: 39 });
    assert.equal(prepared.phase, "prepared");
    const committed = await client.commitRoomMove({ operationId: prepared.operationId, entryId: "agent_1", daemonGeneration: 39 });
    assert.equal(committed.phase, "bootstrapping_destination_tail");
    const acknowledged = await client.acknowledgeRoomMoveSourceRevocation({ operationId: prepared.operationId, entryId: "agent_1", daemonGeneration: 39, sourceAgentSessionId: "session_1" });
    assert.equal(acknowledged.sourceCredentialsRevoked, true);
    const current = await client.getCurrentRoomMove({ entryId: "agent_1", daemonGeneration: 39 });
    assert.equal(current?.entryId, "agent_1");
    assert.equal(await client.getCurrentRoomMove({ entryId: "agent_none", daemonGeneration: 39 }), null);
    await client.rollbackRoomMove({ operationId: prepared.operationId, entryId: "agent_1", daemonGeneration: 39, error: "owner API unavailable" });
    assert.deepEqual(wire.requests.find((request) => request.method === "supervisor.prepare_room_move")?.params, { entry_id: "agent_1", destination_room_id: "room_2", request_id: "request_1", daemon_generation: 39 });
    assert.deepEqual(wire.requests.find((request) => request.method === "supervisor.acknowledge_room_move_source_revocation")?.params, { operation_id: prepared.operationId, entry_id: "agent_1", source_agent_session_id: "session_1", daemon_generation: 39 });
    assert.deepEqual(wire.requests.find((request) => request.method === "supervisor.rollback_room_move")?.params, { operation_id: prepared.operationId, entry_id: "agent_1", error: "owner API unavailable", daemon_generation: 39 });
    assert.deepEqual(wire.requests.find((request) => request.method === "supervisor.get_current_room_move")?.params, { entry_id: "agent_1", daemon_generation: 39 });
    assert.deepEqual(wire.requests.find((request) => request.method === "supervisor.update_agent_configuration")?.params, {
      entry_id: "agent_1", daemon_generation: 39, expected_revision: 1,
      configuration: { model: null, reasoning_effort: null, charter: "help", permission_profile_id: "full_access" },
    }, "the renderer bridge must never forward native provider policy");
    assert.deepEqual(wire.requests.find((request) => request.method === "supervisor.apply_agent_configuration")?.params, {
      entry_id: "agent_1", daemon_generation: 39, expected_configuration_revision: 2,
    });
    await assert.rejects(() => client.prepareRoomMove({ entryId: "agent_1", destinationRoomId: "room_2", requestId: undefined as unknown as string, daemonGeneration: 39 }), /exact typed/);
    await assert.rejects(() => client.getAgentConfiguration("agent_1", "39" as unknown as number), /exact typed/);
    await assert.rejects(() => client.applyAgentConfiguration({ entryId: "agent_1", daemonGeneration: 39, expectedConfigurationRevision: 0 }), /exact typed/);
    await assert.rejects(() => client.applyAgentConfiguration({ entryId: "agent_invalid", daemonGeneration: 39, expectedConfigurationRevision: 2 }), /invalid configuration apply result/);
  } finally { await closeServer(wire.server, env.socketPath); if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; await env.cleanup(); }
});

test("saving an agent's settings sends the image-input choice only when the draft has one", async () => {
  const env = await fixture(); const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 39);
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, spawnDaemon: () => { throw new Error("healthy daemon must be reused"); } });
    const base = { model: "local-model", reasoningEffort: null, charter: "help", permissionProfileId: "full_access" } as const;
    const sentConfigurations = () => wire.requests.filter((request) => request.method === "supervisor.update_agent_configuration").map((request) => request.params!.configuration);
    await client.updateAgentConfiguration({ entryId: "agent_1", daemonGeneration: 39, expectedRevision: 1, configuration: { ...base, imageInput: true } });
    await client.updateAgentConfiguration({ entryId: "agent_1", daemonGeneration: 39, expectedRevision: 2, configuration: { ...base, imageInput: false } });
    await client.updateAgentConfiguration({ entryId: "agent_1", daemonGeneration: 39, expectedRevision: 3, configuration: { ...base } });
    await client.updateAgentConfiguration({ entryId: "agent_1", daemonGeneration: 39, expectedRevision: 4, configuration: { ...base, imageInput: undefined } });
    // A value that is not a real boolean is never forwarded as a choice.
    await client.updateAgentConfiguration({ entryId: "agent_1", daemonGeneration: 39, expectedRevision: 5, configuration: { ...base, imageInput: "true" } as never });
    const sent = sentConfigurations();
    assert.equal(sent.length, 5);
    assert.deepEqual(sent[0], { model: "local-model", reasoning_effort: null, charter: "help", permission_profile_id: "full_access", image_input: true });
    assert.deepEqual(sent[1], { model: "local-model", reasoning_effort: null, charter: "help", permission_profile_id: "full_access", image_input: false },
      "an explicit off is sent, so the owner can turn the choice back off");
    for (const configuration of sent.slice(2)) {
      assert.deepEqual(configuration, { model: "local-model", reasoning_effort: null, charter: "help", permission_profile_id: "full_access" });
      assert.equal(Object.hasOwn(configuration, "image_input"), false);
    }
  } finally { await closeServer(wire.server, env.socketPath); if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; await env.cleanup(); }
});

test("an agent's image-input choice is read only when the background service says its agent app asks", async () => {
  const env = await fixture(); const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 39);
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, spawnDaemon: () => { throw new Error("healthy daemon must be reused"); } });
    const update = async (expectedRevision: number) => {
      const result = await client.updateAgentConfiguration({
        entryId: "agent_1", daemonGeneration: 39, expectedRevision,
        configuration: { model: null, reasoningEffort: null, charter: "help", permissionProfileId: "full_access" },
      });
      assert.equal(result.outcome, "updated");
      return result.outcome === "updated" ? result.configuration : assert.fail("expected an updated configuration");
    };

    // An older background service says nothing about image input: no key at all, not "off".
    assert.equal(Object.hasOwn(await client.getAgentConfiguration("agent_1", 39), "imageInput"), false);
    assert.equal(Object.hasOwn(await update(1), "imageInput"), false);

    wire.configurationExtras.value = { image_input_available: true, image_input: true };
    assert.equal((await client.getAgentConfiguration("agent_1", 39)).imageInput, true);
    assert.equal((await update(1)).imageInput, true);

    wire.configurationExtras.value = { image_input_available: true, image_input: false };
    assert.equal((await client.getAgentConfiguration("agent_1", 39)).imageInput, false);

    // Available but unreadable reads as off, and the key stays present so the switch is offered.
    for (const unreadable of [undefined, null, "true", 1]) {
      wire.configurationExtras.value = { image_input_available: true, image_input: unreadable };
      const configuration = await client.getAgentConfiguration("agent_1", 39);
      assert.equal(Object.hasOwn(configuration, "imageInput"), true, String(unreadable));
      assert.equal(configuration.imageInput, false, String(unreadable));
    }

    // Without an exact `image_input_available: true` the value is ignored, even when it says on.
    for (const available of [undefined, false, "true", 1, null]) {
      wire.configurationExtras.value = { image_input_available: available, image_input: true };
      assert.equal(Object.hasOwn(await client.getAgentConfiguration("agent_1", 39), "imageInput"), false, String(available));
      assert.equal(Object.hasOwn(await update(1), "imageInput"), false, String(available));
    }
    wire.configurationExtras.value = { image_input: true };
    assert.equal(Object.hasOwn(await client.getAgentConfiguration("agent_1", 39), "imageInput"), false, "a bare image_input is not an offer");
  } finally { await closeServer(wire.server, env.socketPath); if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; await env.cleanup(); }
});

test("configuration apply waits for the authority-bearing daemon result beyond the ordinary request deadline", async () => {
  const env = await fixture(); const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    39,
    undefined,
    SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
    0,
    false,
    true,
    0,
    undefined,
    0,
    0,
    45 + PIPE_ALLOWANCE_MS,
  );
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      requestTimeoutMs: 15 + PIPE_ALLOWANCE_MS,
      spawnDaemon: () => { throw new Error("healthy daemon must be reused"); },
    });
    const startedAt = Date.now();
    assert.deepEqual(await client.applyAgentConfiguration({
      entryId: "agent_1",
      daemonGeneration: 39,
      expectedConfigurationRevision: 2,
    }), { outcome: "restarting" });
    assert.ok(Date.now() - startedAt >= 35 + PIPE_ALLOWANCE_MS, "configuration apply waits beyond the injected ordinary request deadline");
  } finally { await closeServer(wire.server, env.socketPath); if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; await env.cleanup(); }
});

test("sharing an agent's live activity is sent only as a request the app signed, and reads as off from an older service", async () => {
  const env = await fixture();
  const signer = await loadHostApprovalSigner(join(env.root, "signing-key.sealed"), approvalStorage());
  const { HostApprovalVerifier } = await import(new URL("../../daemon/host-approval-auth.ts", import.meta.url).href);
  const verifier = new HostApprovalVerifier(7, signer.publicKey);
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 7);
  const configuration = (sharing: Record<string, unknown>) => ({
    entry_id: "agent", daemon_generation: 7, provider: "codex", model: null, reasoning_effort: null, charter: "help",
    permission_profile_id: "full_access", supervised_permission_profiles: [], provider_launch_policy: {},
    config_revision: 2, runtime_configuration_revision: 2, ...sharing,
  });
  const operations: unknown[] = [];
  let reply: unknown = null;
  wire.hostApprovals.challenge = () => verifier.challenge();
  wire.hostApprovals.request = envelope => {
    const authenticated = verifier.verify(envelope);
    assert.ok(authenticated, "the daemon's own verifier accepts the app's signature for this operation");
    operations.push(authenticated);
    return reply;
  };
  const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, loadApprovalSigner: async () => signer });
  try {
    reply = { outcome: "updated", configuration: configuration({ share_live_activity: true, live_sharing_availability: "available" }) };
    const on = await client.setAgentLiveSharing({ entryId: "agent", daemonGeneration: 7, enabled: true });
    assert.deepEqual(on.outcome === "updated" && on.configuration.liveSharing, { enabled: true, availability: "available" });
    assert.deepEqual(operations, [{ operation: "set_live_sharing", input: { entryId: "agent", daemonGeneration: 7, enabled: true } }]);
    assert.equal(wire.requests.some((request) => request.method === "supervisor.update_agent_configuration"), false,
      "it never travels as the unsigned settings update");
    reply = { outcome: "invalid", error: "Not available for this agent." };
    assert.deepEqual(await client.setAgentLiveSharing({ entryId: "agent", daemonGeneration: 7, enabled: true }),
      { outcome: "invalid", error: "Not available for this agent." });
    for (const sharing of [{}, { share_live_activity: true }, { share_live_activity: true, live_sharing_availability: "elsewhere" }]) {
      reply = { outcome: "updated", configuration: configuration(sharing) };
      const read = await client.setAgentLiveSharing({ entryId: "agent", daemonGeneration: 7, enabled: false });
      assert.equal(read.outcome === "updated" && Object.hasOwn(read.configuration, "liveSharing"), false, "an older or unknown service offers no switch");
    }
    reply = { outcome: "updated", configuration: configuration({ share_live_activity: "true", live_sharing_availability: "available" }) };
    const unclear = await client.setAgentLiveSharing({ entryId: "agent", daemonGeneration: 7, enabled: true });
    assert.equal(unclear.outcome === "updated" && unclear.configuration.liveSharing?.enabled, false, "anything but an exact true reads as off");

    const sent = operations.length;
    for (const malformed of [
      { entryId: "agent", daemonGeneration: 7 },
      { entryId: "agent", daemonGeneration: 7, enabled: "true" },
      { entryId: "", daemonGeneration: 7, enabled: true },
      { entryId: "agent", daemonGeneration: 7, enabled: true, expectedRevision: 1 },
    ]) await assert.rejects(client.setAgentLiveSharing(malformed as never));
    await assert.rejects(client.setAgentLiveSharing({ entryId: "agent", daemonGeneration: 7, enabled: true },
      () => { throw new Error("Sender changed"); }), /Sender changed/);
    assert.equal(operations.length, sent);
  } finally { await closeServer(wire.server, env.socketPath); await env.cleanup(); }
});

test("turning an agent's use of the owner's own setup on or off is sent only as a request the app signed", async () => {
  const env = await fixture();
  const signer = await loadHostApprovalSigner(join(env.root, "signing-key.sealed"), approvalStorage());
  const { HostApprovalVerifier } = await import(new URL("../../daemon/host-approval-auth.ts", import.meta.url).href);
  const verifier = new HostApprovalVerifier(7, signer.publicKey);
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 7);
  const configuration = (enabled: boolean, revision: number, availability = "available", pending: unknown = undefined) => ({
    entry_id: "agent", daemon_generation: 7, provider: "codex", model: null, reasoning_effort: null, charter: "help",
    permission_profile_id: "full_access", supervised_permission_profiles: [], provider_launch_policy: {},
    config_revision: revision, runtime_configuration_revision: 1, home_harness: enabled, home_harness_availability: availability,
    ...(pending === undefined ? {} : { home_harness_pending: pending }),
  });
  const operations: unknown[] = [];
  let reply: unknown = null;
  wire.hostApprovals.challenge = () => verifier.challenge();
  wire.hostApprovals.request = envelope => {
    const authenticated = verifier.verify(envelope);
    assert.ok(authenticated, "the daemon's own verifier accepts the app's signature for this operation");
    operations.push(authenticated);
    return reply;
  };
  const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, loadApprovalSigner: async () => signer });
  try {
    reply = { outcome: "updated", configuration: configuration(true, 2) };
    const on = await client.setAgentHomeHarness({ entryId: "agent", daemonGeneration: 7, expectedRevision: 1, enabled: true });
    assert.equal(on.outcome, "updated");
    assert.deepEqual(on.outcome === "updated" && on.configuration.homeHarness, { enabled: true, pending: false, availability: "available" });
    assert.equal(Object.hasOwn(on, "restart"), false, "nothing was restarted, and nothing says it was");
    assert.deepEqual(operations, [
      { operation: "set_home_harness", input: { entryId: "agent", daemonGeneration: 7, expectedRevision: 1, enabled: true } },
    ]);
    assert.equal(wire.requests.some((request) => request.method === "supervisor.update_agent_configuration"), false,
      "it never travels as the unsigned settings update");

    reply = { outcome: "conflict", configuration: configuration(false, 3) };
    const conflict = await client.setAgentHomeHarness({ entryId: "agent", daemonGeneration: 7, expectedRevision: 2, enabled: false });
    assert.equal(conflict.outcome, "conflict");
    reply = { outcome: "invalid", error: "A rented agent works for someone else and cannot use your own setup." };
    assert.deepEqual(await client.setAgentHomeHarness({ entryId: "agent", daemonGeneration: 7, expectedRevision: 2, enabled: true }),
      { outcome: "invalid", error: "A rented agent works for someone else and cannot use your own setup." });
    reply = { outcome: "updated", configuration: configuration(true, 3, "rental") };
    const rental = await client.setAgentHomeHarness({ entryId: "agent", daemonGeneration: 7, expectedRevision: 2, enabled: true });
    assert.deepEqual(rental.outcome === "updated" && rental.configuration.homeHarness, { enabled: false, pending: false, availability: "rental" },
      "a rental reads as off whatever the service says");
    // An agent that collects its own messages is named as such, and reads as off and not waiting.
    reply = { outcome: "updated", configuration: configuration(true, 3, "polling", true) };
    const polling = await client.setAgentHomeHarness({ entryId: "agent", daemonGeneration: 7, expectedRevision: 2, enabled: true });
    assert.deepEqual(polling.outcome === "updated" && polling.configuration.homeHarness, { enabled: false, pending: false, availability: "polling" });
    reply = { outcome: "updated", configuration: configuration(true, 3, "elsewhere", true) };
    const unknown = await client.setAgentHomeHarness({ entryId: "agent", daemonGeneration: 7, expectedRevision: 2, enabled: true });
    assert.equal(unknown.outcome === "updated" && Object.hasOwn(unknown.configuration, "homeHarness"), false, "an availability this app does not know offers nothing");
    reply = { outcome: "updated", configuration: configuration(true, 3, "rental", true) };
    const rentalWaiting = await client.setAgentHomeHarness({ entryId: "agent", daemonGeneration: 7, expectedRevision: 2, enabled: true });
    assert.deepEqual(rentalWaiting.outcome === "updated" && rentalWaiting.configuration.homeHarness, { enabled: false, pending: false, availability: "rental" },
      "and never as waiting for a restart to get it");

    // A process that is still running with the other choice is reported, exactly when the service says so.
    reply = { outcome: "updated", configuration: configuration(true, 4, "available", true) };
    const waiting = await client.setAgentHomeHarness({ entryId: "agent", daemonGeneration: 7, expectedRevision: 3, enabled: true });
    assert.deepEqual(waiting.outcome === "updated" && waiting.configuration.homeHarness, { enabled: true, pending: true, availability: "available" });
    for (const unclear of ["true", 1, null]) {
      reply = { outcome: "updated", configuration: configuration(true, 4, "available", unclear) };
      const read = await client.setAgentHomeHarness({ entryId: "agent", daemonGeneration: 7, expectedRevision: 3, enabled: true });
      assert.equal(read.outcome === "updated" && read.configuration.homeHarness?.pending, false, String(unclear));
    }
    // Turning it off restarts an idle agent. What the service did about the running process is passed on as it was.
    for (const [apply, restart] of [
      ["restarting", "restarting"], ["busy_active_turn", "busy"], ["conflict", "not_restarted"],
      ["unsupported", "not_restarted"], ["unavailable", "not_restarted"], ["already_applied", "not_restarted"],
    ] as const) {
      reply = { outcome: "updated", configuration: configuration(false, 5, "available", apply !== "restarting"), apply };
      const off = await client.setAgentHomeHarness({ entryId: "agent", daemonGeneration: 7, expectedRevision: 4, enabled: false });
      assert.equal(off.outcome === "updated" && off.restart, restart, apply);
    }

    // Nothing is signed for a request that is not exactly a choice for one agent, or from another sender.
    const sent = operations.length;
    for (const malformed of [
      { entryId: "agent", daemonGeneration: 7, expectedRevision: 1 },
      { entryId: "agent", daemonGeneration: 7, expectedRevision: 1, enabled: "true" },
      { entryId: "agent", daemonGeneration: 7, expectedRevision: 0, enabled: true },
      { entryId: "", daemonGeneration: 7, expectedRevision: 1, enabled: true },
      { entryId: "agent", daemonGeneration: 7, expectedRevision: 1, enabled: true, providerLaunchPolicy: {} },
    ]) await assert.rejects(client.setAgentHomeHarness(malformed as never));
    await assert.rejects(client.setAgentHomeHarness({ entryId: "agent", daemonGeneration: 7, expectedRevision: 1, enabled: true },
      () => { throw new Error("Sender changed"); }), /Sender changed/);
    assert.equal(operations.length, sent);

    // Host approval signing that was never enrolled cannot turn it on.
    wire.hostApprovals.challenge = () => null;
    const unenrolled = await client.setAgentHomeHarness({ entryId: "agent", daemonGeneration: 7, expectedRevision: 1, enabled: true });
    assert.equal(unenrolled.outcome, "invalid");
    assert.equal(operations.length, sent);
  } finally { await closeServer(wire.server, env.socketPath); await env.cleanup(); }
});

test("an agent's use of the owner's own setup is read as off unless the background service says exactly otherwise", async () => {
  const wire = (overrides: Record<string, unknown>) => mapEntry({
    id: "agent", room_id: "room", display_name: "Agent", provider: "codex", model: null, charter: "help",
    desired_state: "paused", observed_state: "absent", condition: "none", permission_profile_id: "full_access",
    created_by: "desktop", created_at: "2026-10-01T00:00:00.000Z", ...overrides,
  } as never);
  for (const state of ["on", "after_restart", "until_restart"] as const) assert.equal(wire({ home_harness: state }).homeHarness, state);
  for (const value of [undefined, false, true, "true", "off", 1, null]) {
    assert.equal(Object.hasOwn(wire({ home_harness: value }), "homeHarness"), false, String(value));
  }
  // The stored policy alone is never read as the setting on this side.
  assert.equal(Object.hasOwn(wire({ provider_launch_policy: { letagentsOwnerIsolation: false } }), "homeHarness"), false);
});

test("an agent whose saved access level has not reached its process is marked pending only when the background service says exactly that", async () => {
  const wire = (overrides: Record<string, unknown>) => mapEntry({
    id: "agent", room_id: "room", display_name: "Agent", provider: "open-model", model: null, charter: "help",
    desired_state: "running", observed_state: "idle", condition: "none", permission_profile_id: "ask_before_write",
    created_by: "desktop", created_at: "2026-10-01T00:00:00.000Z", ...overrides,
  } as never);
  assert.equal(wire({ permission_pending: true }).permissionPending, true);
  for (const value of [undefined, false, "true", 1, null]) {
    assert.equal(Object.hasOwn(wire({ permission_pending: value }), "permissionPending"), false, String(value));
  }
  // The stored policy alone is never read as the state on this side.
  assert.equal(Object.hasOwn(wire({ provider_launch_policy: { letagentsPermissionChangedAt4: false } }), "permissionPending"), false);
});
