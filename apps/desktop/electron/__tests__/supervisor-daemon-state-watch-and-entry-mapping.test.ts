import { DAEMON_STATE_ACTIVITY_SUMMARY_LIMIT } from "#daemon-contract/index.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
  SUPERVISOR_DAEMON_PROTOCOL_VERSION,
  SUPERVISOR_STATE_ACTIVITY_SUMMARY_LIMIT,
  mapEntry,
  SupervisorDaemonClient,
  onSupervisorAgentStream,
  setFocusedAgentStream,
  supervisorStateWatchAcceptsStatus,
  supervisorStateWatchRetryDelay,
  supervisorDaemonClient,
} from "../main/supervisor-daemon.js";
import { loadHostApprovalSigner } from "../main/host-approval-auth.js";
import type { HostApprovalDecision } from "../../shared/host-approvals.js";
import { createTestDaemonServer } from "./platform.js";
import {
  daemonScriptPath,
  approvalStorage,
  hostApprovalCandidate,
  wireEntryWithCausalProjection,
  fixture,
  fakeChild,
  startWireDaemon,
  closeServer,
} from "./supervisor-daemon.fixture.js";

test("a changes-only state watch maps the daemon's changed entries, removals and order, and a whole-state answer as a snapshot", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath,
    spawnDaemon: () => { assert.fail("A state watch must not start the daemon"); },
    now: () => new Date("2026-10-09T12:00:00.000Z") });
  try {
    const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 19);
    wire.entries.push(wireEntryWithCausalProjection());
    try {
      assert.ok(await client.connectIfRunning());
      // Without a state held, the whole state is asked for and comes back as one.
      const whole = await client.watchStateChanges({ afterDaemonGeneration: 19, afterSequence: 0, waitMs: 0 });
      assert.equal(whole.complete, true);
      assert.deepEqual(whole.complete && whole.entries.map((entry) => entry.id), ["agent_1"]);
      assert.equal(wire.requests.at(-1)?.params?.changed_only, true);

      // A daemon that remembers the sequence answers with changes only.
      wire.stateChanges.value = {
        entries: [{ ...wireEntryWithCausalProjection(), id: "agent_2", display_name: "Second" }],
        removed_entry_ids: ["agent_1"],
        entry_order: ["agent_2"],
      };
      const changes = await client.watchStateChanges({ afterDaemonGeneration: 19, afterSequence: 7, waitMs: 0 });
      assert.equal(changes.complete, false);
      if (changes.complete) assert.fail("expected changes");
      assert.equal(changes.daemonGeneration, 19);
      assert.equal(changes.sequence, 8);
      assert.deepEqual(changes.changedEntries.map((entry) => [entry.id, entry.displayName]), [["agent_2", "Second"]]);
      assert.deepEqual(changes.removedEntryIds, ["agent_1"]);
      assert.deepEqual(changes.entryOrder, ["agent_2"]);

      // Malformed changes are refused rather than merged.
      wire.stateChanges.value = { entries: [], removed_entry_ids: [1 as unknown as string], entry_order: ["agent_2"] };
      await assert.rejects(client.watchStateChanges({ afterDaemonGeneration: 19, afterSequence: 7, waitMs: 0 }), /invalid state changes/);

      // The whole-state read never accepts changes.
      wire.stateChanges.value = { entries: [], removed_entry_ids: [], entry_order: [] };
      const snapshot = await client.watchState({ afterDaemonGeneration: 19, afterSequence: 7, waitMs: 0 });
      assert.deepEqual(snapshot.entries.map((entry) => entry.id), ["agent_1"]);
      assert.equal(wire.requests.at(-1)?.params?.changed_only, undefined);
    } finally {
      await closeServer(wire.server, env.socketPath);
    }
  } finally {
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("service health snapshot never starts a daemon and reads only matching bounded state", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath,
    spawnDaemon: () => { assert.fail("Troubleshooting must not start the daemon"); },
    now: () => new Date("2026-10-09T12:00:00.000Z") });
  try {
    assert.deepEqual(await client.getServiceSnapshot(), {
      status: null, state: null, observedAt: "2026-10-09T12:00:00.000Z",
    });
    const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 19);
    wire.entries.push(wireEntryWithCausalProjection());
    try {
      const snapshot = await client.getServiceSnapshot();
      assert.equal(snapshot.status?.generation, 19);
      assert.equal(snapshot.status?.implementationVersion, SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION);
      assert.equal(snapshot.state?.entries[0]?.id, "agent_1");
      assert.deepEqual(wire.requests.map(request => request.method), ["daemon.negotiate", "manifest.watch_state"]);
      assert.equal(wire.requests.at(-1)?.params?.wait_ms, 0);
      wire.maintenance.id = "hold";
      assert.equal((await client.getServiceSnapshot()).state, null, "maintenance is not an empty fleet");
      wire.maintenance.id = null;
      const watchState = client.watchState.bind(client);
      client.watchState = async input => ({ ...await watchState(input), daemonGeneration: 20 });
      await assert.rejects(client.getServiceSnapshot(), /restarted during this read/);
    } finally { await closeServer(wire.server, env.socketPath); }
    const old = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 18, undefined, "older");
    try {
      const snapshot = await client.getServiceSnapshot();
      assert.equal(snapshot.status?.implementationVersion, "older");
      assert.equal(snapshot.state, null);
      assert.deepEqual(old.requests.map(request => request.method), ["daemon.negotiate"], "no handoff or unsupported state read");
    } finally { await closeServer(old.server, env.socketPath); }
  } finally {
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("daemon client maps an ordered full-state subscription snapshot", async () => {
  const env = await fixture();
  const wire = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    19,
  );
  wire.entries.push(wireEntryWithCausalProjection());
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
    });
    const snapshot = await client.watchState({
      afterDaemonGeneration: 19,
      afterSequence: 6,
      waitMs: 10,
    });
    assert.equal(snapshot.daemonGeneration, 19);
    assert.equal(snapshot.sequence, 7);
    assert.equal(snapshot.entries[0]?.id, "agent_1");
    assert.equal(snapshot.entries[0]?.roomAgentState?.ingress.state, "observing");
    assert.deepEqual(wire.requests.at(-1), {
      method: "manifest.watch_state",
      params: {
        after_daemon_generation: 19,
        after_sequence: 6,
        wait_ms: 10,
      },
    });
  } finally {
    await closeServer(wire.server, env.socketPath);
    await env.cleanup();
  }
});

test("daemon client reads large fragmented UTF-8 snapshots and validates the completed frame", async (context) => {
  for (const mode of ["snapshot", "wrong_id", "error"] as const) {
    await context.test(mode, async () => {
      const env = await fixture();
      const charter = "Review café 🌱\n".repeat(100_000);
      const server = createTestDaemonServer(env.socketPath, socket => {
        let requestBuffer = "";
        socket.setEncoding("utf8");
        socket.on("error", () => {}); // The client deliberately closes after the first frame.
        socket.on("data", chunk => {
          requestBuffer += chunk;
          if (!requestBuffer.includes("\n")) return;
          const request = JSON.parse(requestBuffer.slice(0, requestBuffer.indexOf("\n")));
          const response = Buffer.from(JSON.stringify({
            version: SUPERVISOR_DAEMON_PROTOCOL_VERSION,
            id: mode === "wrong_id" ? "another-request" : request.id,
            ok: mode !== "error",
            error: mode === "error" ? "Fragmented daemon failure" : undefined,
            result: { daemon_generation: 19, sequence: 7, entries: [{ ...wireEntryWithCausalProjection(), charter }] },
          }));
          let offset = 0;
          const writeChunk = () => {
            if (socket.destroyed) return;
            if (offset === response.length) {
              // The delimiter arrives separately. Bytes after it are not part
              // of this request, even when they share its last socket chunk.
              socket.end("\nnot-another-json-response\n");
              return;
            }
            const end = Math.min(offset + 8_191, response.length);
            const writable = socket.write(response.subarray(offset, end));
            offset = end;
            if (writable) setImmediate(writeChunk);
            else socket.once("drain", writeChunk);
          };
          writeChunk();
        });
      });
      try {
        await new Promise<void>(resolve => server.listen(env.socketPath, resolve));
        const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, requestTimeoutMs: 10_000 });
        const pending = client.watchState({ afterDaemonGeneration: 19, afterSequence: 6, waitMs: 0 });
        if (mode === "snapshot") {
          const snapshot = await pending;
          assert.equal(snapshot.entries[0]?.charter, charter);
          assert.equal(snapshot.sequence, 7);
        } else {
          await assert.rejects(pending, mode === "wrong_id" ? /response id mismatch/ : /Fragmented daemon failure/);
        }
      } finally {
        await closeServer(server, env.socketPath);
        await env.cleanup();
      }
    });
  }
});

test("state subscriptions observe an existing daemon without spawning one", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  let spawnCount = 0;
  const client = new SupervisorDaemonClient({
    stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
    daemonScriptPath,
    spawnDaemon: () => {
      spawnCount += 1;
      return fakeChild();
    },
  });
  try {
    assert.equal(await client.connectIfRunning(), null);
    assert.equal(spawnCount, 0, "a state observer must not become the daemon lifecycle owner");

    const wire = await startWireDaemon(
      env.socketPath,
      SUPERVISOR_DAEMON_PROTOCOL_VERSION,
      23,
    );
    try {
      const status = await client.connectIfRunning();
      assert.equal(status?.generation, 23);
      assert.equal(spawnCount, 0);
    } finally {
      await closeServer(wire.server, env.socketPath);
    }
  } finally {
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("state-watch retry delay backs off exponentially and remains bounded", () => {
  assert.equal(supervisorStateWatchRetryDelay(1), 1_000);
  assert.equal(supervisorStateWatchRetryDelay(2), 2_000);
  assert.equal(supervisorStateWatchRetryDelay(5), 16_000);
  assert.equal(supervisorStateWatchRetryDelay(6), 30_000);
  assert.equal(supervisorStateWatchRetryDelay(100), 30_000);
});

test("state watches reject an older implementation until handoff installs the current daemon", () => {
  assert.equal(supervisorStateWatchAcceptsStatus({
    implementationVersion: "2.0.105",
  }), false);
  assert.equal(supervisorStateWatchAcceptsStatus({
    implementationVersion: SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
  }), true);
});

test("causal manifest projection accepts a fully valid room state and receipt timeline", () => {
  const wire = wireEntryWithCausalProjection();
  wire.source_repo_path = "/Users/test/project";
  wire.workspace_path = "/Users/test/.letagents/worktrees/project/private-attempt";
  const projected = mapEntry(wire);
  assert.equal(projected.sourceRepoPath, "/Users/test/project");
  assert.equal(projected.workspacePath, "/Users/test/.letagents/worktrees/project/private-attempt");
  assert.equal(projected.roomAgentState?.connection.state, "connected");
  assert.equal(projected.roomAgentState?.inbox.pendingCount, 2);
  assert.deepEqual(projected.deliveryReceipts, [{
    inboxItemId: "inbox_1", sourceMessageId: "msg_1", fifoSequence: 7, state: "blocked", attemptCount: 3,
    canonicalMessageId: "msg_reply_1",
    replyClientMessageId: "supervised-room:agent_1:msg_1:reply:v1",
    providerTurnId: null, blockedByMessageId: null, error: "failed", failureCode: null, terminalReason: null, updatedAt: "2026-01-01T00:00:00.000Z",
    timeline: [{ sequence: 1, phase: "blocked", observedAt: "2026-01-01T00:00:00.000Z", detail: "failed" }],
  }]);
  const settled = wireEntryWithCausalProjection();
  settled.delivery_receipts![0]!.state = "acknowledged_failed";
  settled.delivery_receipts![0]!.canonical_message_id = null;
  const settledReceipt = mapEntry(settled).deliveryReceipts?.[0];
  assert.equal(settledReceipt?.state, "acknowledged_failed");
  assert.equal(settledReceipt?.canonicalMessageId, null);
});

test("a follow-up crosses to the desktop only when every part of it is what the daemon writes", () => {
  const followUp = (value: unknown) => {
    const wire = wireEntryWithCausalProjection();
    Object.assign(wire.delivery_receipts![0]!, { state: "pending", source_message_id: "task-continuation:inbox_0", follow_up: value });
    const receipts = mapEntry(wire).deliveryReceipts!;
    assert.equal(receipts.length, 1, "the receipt itself is kept whatever the follow-up holds");
    return receipts[0]!.followUp;
  };
  const at = { at_ms: 1_790_000_030_000, attempt: 2, attempts: 3, kind: "provider_fault" };
  const scheduled = (parts: object, for_message_id: unknown = "msg_1") => ({ for_message_id, state: "scheduled", scheduled: { ...at, ...parts } });
  assert.deepEqual(followUp(scheduled({})),
    { forMessageId: "msg_1", state: "scheduled", scheduled: { atMs: 1_790_000_030_000, attempt: 2, attempts: 3, kind: "provider_fault" } });
  assert.deepEqual(followUp(scheduled({ attempt: 1, attempts: 1, kind: "no_reply" }, null)),
    { forMessageId: null, state: "scheduled", scheduled: { atMs: 1_790_000_030_000, attempt: 1, attempts: 1, kind: "no_reply" } });
  // One that waits for its owner, and one that ended with nothing started, hold no time.
  assert.deepEqual(followUp({ for_message_id: "msg_1", state: "waiting_for_owner", scheduled: null }), { forMessageId: "msg_1", state: "waiting_for_owner", scheduled: null });
  assert.deepEqual(followUp({ for_message_id: null, state: "ended", scheduled: null }), { forMessageId: null, state: "ended", scheduled: null });
  // Why it waits for its owner or ended crosses with it, for each reason that the daemon writes.
  for (const reason of ["stopped_by_owner", "skipped", "agent_changed", "task_not_held", "uncertain_action", "uncertain_resolved", "attempts_failed", "ownership_unverified", "other"]) {
    const state = ["attempts_failed", "ownership_unverified", "other"].includes(reason) ? "waiting_for_owner" : "ended";
    assert.deepEqual(followUp({ for_message_id: "msg_1", state, reason, scheduled: null }), { forMessageId: "msg_1", state, reason, scheduled: null }, reason);
  }
  // Whether the owner has sent a message since crosses with it, when it is a boolean, and is dropped otherwise: the note then stays.
  for (const later_person_turn of [true, false]) {
    assert.deepEqual(followUp({ for_message_id: "msg_1", state: "ended", reason: "stopped_by_owner", later_person_turn, scheduled: null }),
      { forMessageId: "msg_1", state: "ended", reason: "stopped_by_owner", laterPersonTurn: later_person_turn, scheduled: null });
  }
  for (const later_person_turn of ["true", 1, null]) {
    assert.deepEqual(followUp({ for_message_id: "msg_1", state: "ended", reason: "stopped_by_owner", later_person_turn, scheduled: null }),
      { forMessageId: "msg_1", state: "ended", reason: "stopped_by_owner", scheduled: null }, JSON.stringify(later_person_turn));
  }
  // A reason that this version does not know, or one that is not a text, reads as none: the follow-up is still shown, and its note stays.
  for (const reason of ["resolved_elsewhere", "", 3, null, ["skipped"]]) {
    assert.deepEqual(followUp({ for_message_id: "msg_1", state: "ended", reason, scheduled: null }), { forMessageId: "msg_1", state: "ended", scheduled: null }, JSON.stringify(reason));
  }
  // A daemon that sends none, or anything that is not what it writes, shows no follow-up.
  for (const malformed of [undefined, null, "soon", [], {}, scheduled({ at_ms: "1790000030000" }), scheduled({ at_ms: 0 }), scheduled({ at_ms: 1.5 }),
    scheduled({ attempt: 0 }), scheduled({ attempt: 4 }), scheduled({ attempts: "3" }), scheduled({ kind: "other" }), scheduled({ kind: undefined }),
    scheduled({}, ""), scheduled({}, 7), { state: "scheduled", scheduled: at },
    { for_message_id: "msg_1", state: "scheduled", scheduled: null }, { for_message_id: "msg_1", state: "scheduled" },
    { for_message_id: "msg_1", state: "later", scheduled: null }, { for_message_id: "msg_1", scheduled: null },
    { for_message_id: "msg_1", state: "ended", scheduled: at }, { for_message_id: "msg_1", state: "waiting_for_owner" }]) {
    assert.equal(followUp(malformed), undefined, JSON.stringify(malformed));
  }
  assert.equal(Object.hasOwn(mapEntry(wireEntryWithCausalProjection()).deliveryReceipts![0]!, "followUp"), false, "a receipt that is no follow-up has no such field");
});

/** A receipt timeline as the daemon keeps it for manifest.list: every phase of one delivered message, with a retry. */
function wireEntryWithFullReceiptTimeline(): Parameters<typeof mapEntry>[0] {
  const wire = wireEntryWithCausalProjection();
  const phases = ["received", "queued", "turn_started", "retry_scheduled", "turn_started", "turn_finished",
    "conversation_restoring", "conversation_restored", "publish_started", "published"] as const;
  wire.delivery_receipts = [
    { ...wire.delivery_receipts![0]!, state: "acknowledged", error: null,
      timeline: phases.map((phase, index) => ({ event_sequence: index + 1, phase, observed_at: `2026-01-01T00:00:0${index}.000Z`,
        detail: phase === "conversation_restored" ? "The saved conversation is available again." : null })) },
    // A receipt none of whose events the state channel keeps.
    { ...wire.delivery_receipts![0]!, inbox_item_id: "inbox_2", source_message_id: "msg_2", fifo_sequence: 8, state: "pending",
      attempt_count: 0, canonical_message_id: null, reply_client_message_id: "supervised-room:agent_1:msg_2:reply:v1", error: null,
      timeline: [{ event_sequence: 1, phase: "received", observed_at: "2026-01-01T00:00:10.000Z", detail: null },
        { event_sequence: 2, phase: "queued", observed_at: "2026-01-01T00:00:10.000Z", detail: null }] },
  ];
  return wire;
}

test("a state watch snapshot with trimmed receipt timelines keeps every receipt and the kept events", async () => {
  const full = wireEntryWithFullReceiptTimeline();
  // The shape the daemon's state-watch projection sends (daemon/state-watch-projection.ts, tested there):
  // every receipt, each timeline cut to its turn_started and conversation_restored events, in order.
  const trimmed: Parameters<typeof mapEntry>[0] = { ...full, delivery_receipts: full.delivery_receipts!.map((receipt) => ({
    ...receipt, timeline: receipt.timeline!.filter((event) => event.phase === "turn_started" || event.phase === "conversation_restored") })) };
  const mappedFull = mapEntry(full);
  const mappedTrimmed = mapEntry(trimmed);
  assert.equal(mappedTrimmed.deliveryReceipts?.length, 2, "a receipt with an emptied timeline is not dropped");
  assert.deepEqual(mappedTrimmed.deliveryReceipts![0]!.timeline, [
    { sequence: 3, phase: "turn_started", observedAt: "2026-01-01T00:00:02.000Z", detail: null },
    { sequence: 5, phase: "turn_started", observedAt: "2026-01-01T00:00:04.000Z", detail: null },
    { sequence: 8, phase: "conversation_restored", observedAt: "2026-01-01T00:00:07.000Z", detail: "The saved conversation is available again." },
  ]);
  assert.deepEqual(mappedTrimmed.deliveryReceipts![1]!.timeline, []);
  assert.deepEqual(
    mappedTrimmed.deliveryReceipts!.map((receipt) => ({ ...receipt, timeline: [] })),
    mappedFull.deliveryReceipts!.map((receipt) => ({ ...receipt, timeline: [] })),
    "every other receipt field reads the same",
  );

  // The same snapshot over the client's own watch_state call.
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath,
    spawnDaemon: () => { assert.fail("This read must not start the daemon"); } });
  try {
    const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 19);
    wire.entries.push(trimmed);
    try {
      await client.connectIfRunning();
      const snapshot = await client.watchState({ afterDaemonGeneration: 0, afterSequence: 0, waitMs: 0 });
      assert.deepEqual(snapshot.entries[0]?.deliveryReceipts, mappedTrimmed.deliveryReceipts);
    } finally { await closeServer(wire.server, env.socketPath); }
  } finally {
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("legacy retained timeline indexes are never promoted to durable event sequences", () => {
  const legacy = wireEntryWithCausalProjection();
  (legacy.delivery_receipts![0] as Record<string, unknown>).timeline = Array.from({ length: 64 }, (_, index) => ({
    phase: index === 63 ? "conversation_restored" : "queued",
    observed_at: "2026-01-01T00:00:00.000Z",
    detail: null,
  }));
  assert.deepEqual(
    mapEntry(legacy).deliveryReceipts,
    [],
    "a capped legacy array index is not the durable SQLite event sequence",
  );

  const withoutDurableReceiptOrder = wireEntryWithCausalProjection();
  delete (withoutDurableReceiptOrder.delivery_receipts![0] as Record<string, unknown>).fifo_sequence;
  assert.deepEqual(
    mapEntry(withoutDurableReceiptOrder).deliveryReceipts,
    [],
    "a legacy array position is not the durable inbox FIFO sequence",
  );
});

test("causal manifest projection synthesizes ingress only for an older daemon that omitted the axis", () => {
  const legacy = wireEntryWithCausalProjection();
  delete (legacy.room_agent_state as Record<string, unknown>).ingress;
  const projected = mapEntry(legacy);
  assert.equal(projected.roomAgentState?.connection.state, "connected");
  assert.deepEqual(projected.roomAgentState?.ingress, {
    state: "observing",
    observedAt: "2026-01-01T00:00:00.000Z",
    detail: null,
  });
});

test("causal manifest projection drops malformed nested state and malformed receipt rows without coercion", () => {
  const malformed = wireEntryWithCausalProjection() as unknown as {
    room_agent_state: unknown; delivery_receipts: unknown;
  };
  malformed.room_agent_state = {
    connection: { state: "connected", observed_at: 7, detail: null },
    inbox: { state: "blocked", pending_count: -1, blocked_by_message_id: null, detail: null },
    turn: { state: "responding", inbox_item_id: null, source_message_id: null, provider_turn_id: null, detail: null },
    task: { state: "none", task_id: null, title: null },
  };
  malformed.delivery_receipts = [
    { inbox_item_id: "", source_message_id: "msg_1", canonical_message_id: null, state: "blocked", attempt_count: 1, provider_turn_id: null, blocked_by_message_id: null, error: null, updated_at: "now", timeline: [] },
    { inbox_item_id: "inbox_2", source_message_id: "msg_2", canonical_message_id: null, state: "blocked", attempt_count: Number.NaN, provider_turn_id: null, blocked_by_message_id: null, error: null, updated_at: "now", timeline: [] },
    { inbox_item_id: "inbox_3", source_message_id: "msg_3", canonical_message_id: null, state: "blocked", attempt_count: 1, provider_turn_id: null, blocked_by_message_id: null, error: null, updated_at: "now", timeline: [{ phase: "invented", observed_at: "now", detail: null }] },
    { inbox_item_id: "inbox_4", source_message_id: "msg_4", canonical_message_id: "", state: "acknowledged", attempt_count: 1, provider_turn_id: null, blocked_by_message_id: null, error: null, updated_at: "now", timeline: [] },
    null,
  ];
  const projected = mapEntry(malformed as unknown as Parameters<typeof mapEntry>[0]);
  assert.equal(projected.roomAgentState, null);
  assert.deepEqual(projected.deliveryReceipts, []);
});

test("a room-scoped list asks the daemon to scope and still filters what it gets back", async () => {
  const env = await fixture();
  // list() goes through ensureRunning(), which fences non-macOS hosts. Scope the
  // established override to this test rather than the whole module.
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  if (process.platform !== "darwin") process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 19);
  wire.entries.push(
    { ...wireEntryWithCausalProjection(), id: "agent_here", room_id: "room_1" },
    { ...wireEntryWithCausalProjection(), id: "agent_elsewhere", room_id: "room_2" },
  );
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath });

    const scoped = await client.list("room_1");
    assert.deepEqual(wire.requests.at(-1), { method: "manifest.list", params: { room_id: "room_1" } });
    // This wire daemon deliberately ignores the scope, so a correct answer here
    // proves the client-side filter is still doing its job.
    assert.deepEqual(scoped.map((entry) => entry.id), ["agent_here"]);

    const everything = await client.list();
    assert.deepEqual(wire.requests.at(-1), { method: "manifest.list", params: undefined });
    assert.deepEqual(everything.map((entry) => entry.id).sort(), ["agent_elsewhere", "agent_here"]);

    await client.list(null);
    assert.deepEqual(wire.requests.at(-1), { method: "manifest.list", params: undefined });
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("list asks for the activity summary only when the caller says so", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  if (process.platform !== "darwin") process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 19);
  wire.entries.push(
    { ...wireEntryWithCausalProjection(), id: "agent_here", room_id: "room_1" },
    { ...wireEntryWithCausalProjection(), id: "agent_elsewhere", room_id: "room_2" },
  );
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath });

    const summary = await client.list(null, { activity: "summary" });
    assert.deepEqual(wire.requests.at(-1), { method: "manifest.list", params: { activity: "summary" } });
    assert.deepEqual(summary.map((entry) => entry.id).sort(), ["agent_elsewhere", "agent_here"]);

    const scoped = await client.list("room_1", { activity: "summary" });
    assert.deepEqual(wire.requests.at(-1), { method: "manifest.list", params: { room_id: "room_1", activity: "summary" } });
    assert.deepEqual(scoped.map((entry) => entry.id), ["agent_here"]);

    // Without the option, or with the full mode, an older daemon sees today's request.
    await client.list(null);
    assert.deepEqual(wire.requests.at(-1), { method: "manifest.list", params: undefined });
    await client.list("room_1");
    assert.deepEqual(wire.requests.at(-1), { method: "manifest.list", params: { room_id: "room_1" } });
    await client.list(null, {});
    assert.deepEqual(wire.requests.at(-1), { method: "manifest.list", params: undefined });
    await client.list(null, { activity: "full" });
    assert.deepEqual(wire.requests.at(-1), { method: "manifest.list", params: undefined });
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("getEntry reads one entry by id, maps it like list does, and answers null for an unknown id", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  if (process.platform !== "darwin") process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 19);
  wire.entries.push(
    { ...wireEntryWithCausalProjection(), id: "agent_here", room_id: "room_1" },
    { ...wireEntryWithCausalProjection(), id: "agent_elsewhere", room_id: "room_2" },
  );
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath });

    const found = await client.getEntry("agent_elsewhere");
    assert.deepEqual(wire.requests.at(-1), { method: "manifest.get_entry", params: { entry_id: "agent_elsewhere" } });
    assert.equal(found?.id, "agent_elsewhere");
    assert.equal(found?.roomId, "room_2");
    assert.deepEqual(found, (await client.list()).find((entry) => entry.id === "agent_elsewhere"));

    assert.equal(await client.getEntry("no_such_agent"), null);
    assert.deepEqual(wire.requests.at(-1), { method: "manifest.get_entry", params: { entry_id: "no_such_agent" } });
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("desktop and daemon agree on the state channel's activity summary limit", async () => {
  const projection = await readFile(
    join(dirname(fileURLToPath(import.meta.url)), "../../daemon/state-watch-projection.ts"),
    "utf8",
  );
  assert.ok(projection.includes('from "#daemon-contract/index.js"'));
  assert.match(projection, /export const STATE_WATCH_ACTIVITY_SUMMARY_LIMIT = DAEMON_STATE_ACTIVITY_SUMMARY_LIMIT;/);
  assert.equal(SUPERVISOR_STATE_ACTIVITY_SUMMARY_LIMIT, DAEMON_STATE_ACTIVITY_SUMMARY_LIMIT);
});

test("the state subscription bounds activity even if a daemon answers with history", async () => {
  const env = await fixture();
  // The manifest.list comparison below goes through ensureRunning(), which
  // fences non-macOS hosts. Scope the established override to this test.
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  if (process.platform !== "darwin") process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 19);
  wire.entries.push({
    ...wireEntryWithCausalProjection(),
    activity: Array.from({ length: 200 }, (_unused, index) => ({
      observed_at: `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
      sequence: 200 - index, // deliberately newest-first on the wire
      provider: "codex",
      kind: "notification",
      method: "item/tool_call",
      summary: `step ${200 - index}`,
      status: "working" as const,
      payload: { text: "x".repeat(2_000) },
      payload_truncated: false,
      payload_redacted: false,
      durable_payload_ref: null,
    })),
  });
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath });
    const snapshot = await client.watchState({ afterDaemonGeneration: 19, afterSequence: 6, waitMs: 10 });
    const activity = snapshot.entries[0]!.activity;
    assert.equal(activity.length, SUPERVISOR_STATE_ACTIVITY_SUMMARY_LIMIT);
    assert.equal(activity.at(-1)?.sequence, 200);
    assert.ok(activity.every((event) => event.payload === null));
    // Non-activity projection is untouched by the bound.
    assert.equal(snapshot.entries[0]?.roomAgentState?.ingress.state, "observing");

    // manifest.list stays the full-history read.
    const listed = await client.list();
    assert.equal(listed[0]?.activity.length, 200);
    assert.notEqual(listed[0]?.activity.at(-1)?.payload, null);
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("agent-stream watch treats `ended` as a generation boundary and reopens while focus is unchanged", async () => {
  type StreamEvent = import("../ipc-types/agents.js").DesktopAgentStreamEvent;
  type StreamBatch = import("../ipc-types/agents.js").DesktopAgentStreamBatch;
  const client = supervisorDaemonClient as unknown as {
    connectIfRunning: () => Promise<unknown>;
    watchAgentStream: (input: { entryId: string; afterSequence: number }) => Promise<{ sequence: number; streamGeneration: number; droppedEvents: number; events: StreamEvent[]; ended: boolean }>;
  };
  const originalConnect = client.connectIfRunning;
  const originalWatch = client.watchAgentStream;
  const mkEvent = (sequence: number, summary: string): StreamEvent => ({
    sequence, observedAt: "2026-07-31T00:00:00.000Z", kind: "text_delta", method: "item/agentMessage/delta", summary, payload: { delta: summary },
  });
  // A provider generation streams, exits (ended), then the next generation
  // reopens the same feed — the exact lifecycle the daemon keeps the entry for.
  const script: Array<{ sequence: number; streamGeneration: number; droppedEvents: number; events: StreamEvent[]; ended: boolean }> = [
    { sequence: 1, streamGeneration: 1, droppedEvents: 0, events: [mkEvent(1, "gen-1")], ended: false },
    { sequence: 1, streamGeneration: 1, droppedEvents: 0, events: [], ended: true },
    { sequence: 2, streamGeneration: 2, droppedEvents: 0, events: [mkEvent(2, "gen-2")], ended: false },
  ];
  const batches: StreamBatch[] = [];
  const unsubscribe = onSupervisorAgentStream((batch) => { batches.push(batch); });
  let call = 0;
  client.connectIfRunning = async () => ({ generation: 1, capabilities: { agentActivityStream: true } });
  client.watchAgentStream = async () => {
    call += 1;
    if (call <= script.length) return script[call - 1]!;
    // Steady state: a daemon long-poll that idles, so the loop can re-check
    // focus and exit cleanly on teardown instead of spinning.
    await new Promise((resolve) => setTimeout(resolve, 25));
    return { sequence: 2, streamGeneration: 2, droppedEvents: 0, events: [], ended: false };
  };
  try {
    setFocusedAgentStream("agent_live");
    const deadline = Date.now() + 8_000;
    while (batches.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(batches.length >= 3, true, "the watch must reopen after `ended` and deliver the next generation");
    assert.equal(batches[0]!.entryId, "agent_live");
    assert.deepEqual(batches[0]!.events.map((event) => event.summary), ["gen-1"]);
    assert.equal(batches[0]!.reset, true);
    assert.equal(batches[0]!.ended, false);
    assert.deepEqual(batches[1]!.events, []);
    assert.equal(batches[1]!.ended, true, "the generation boundary is reported to the renderer once");
    assert.equal(batches[1]!.reset, false);
    assert.deepEqual(batches[2]!.events.map((event) => event.summary), ["gen-2"]);
    assert.equal(batches[2]!.ended, false, "the reopened generation streams while the entry stays focused");
    assert.equal(batches[2]!.reset, true, "the renderer clears the prior provider generation before displaying the next one");
  } finally {
    setFocusedAgentStream(null);
    // Let the in-flight steady-state poll resolve so the loop observes the
    // cleared focus and exits before the client mocks are restored.
    await new Promise((resolve) => setTimeout(resolve, 80));
    unsubscribe();
    client.connectIfRunning = originalConnect;
    client.watchAgentStream = originalWatch;
  }
});

test("closing and immediately reopening Live for the same agent discards the stale poll and replays from zero", async () => {
  type StreamEvent = import("../ipc-types/agents.js").DesktopAgentStreamEvent;
  type StreamBatch = import("../ipc-types/agents.js").DesktopAgentStreamBatch;
  type WatchResult = { sequence: number; streamGeneration: number; droppedEvents: number; events: StreamEvent[]; ended: boolean };
  const client = supervisorDaemonClient as unknown as {
    connectIfRunning: () => Promise<unknown>;
    watchAgentStream: (input: { entryId: string; afterSequence: number; signal?: AbortSignal }) => Promise<WatchResult>;
  };
  const originalConnect = client.connectIfRunning;
  const originalWatch = client.watchAgentStream;
  const mkEvent = (sequence: number, summary: string): StreamEvent => ({
    sequence, observedAt: "2026-08-06T00:00:00.000Z", kind: "text_delta", method: "item/agentMessage/delta", summary, payload: { delta: summary },
  });
  const inputs: Array<{ entryId: string; afterSequence: number; signal?: AbortSignal }> = [];
  const batches: StreamBatch[] = [];
  const unsubscribe = onSupervisorAgentStream((batch) => { batches.push(batch); });
  client.connectIfRunning = async () => ({ generation: 1, capabilities: { agentActivityStream: true } });
  client.watchAgentStream = async (input) => {
    inputs.push(input);
    if (inputs.length === 1) {
      return new Promise<WatchResult>((_resolve, reject) => {
        const rejectAborted = () => reject(new Error("aborted stale watch"));
        if (input.signal?.aborted) rejectAborted();
        else input.signal?.addEventListener("abort", rejectAborted, { once: true });
      });
    }
    if (inputs.length === 2) return {
      sequence: 2, streamGeneration: 1, droppedEvents: 0,
      events: [mkEvent(1, "replayed-1"), mkEvent(2, "replayed-2")], ended: false,
    };
    await new Promise((resolve) => setTimeout(resolve, 25));
    return { sequence: 2, streamGeneration: 1, droppedEvents: 0, events: [], ended: false };
  };
  try {
    setFocusedAgentStream("agent_reopen");
    const firstDeadline = Date.now() + 2_000;
    while (inputs.length < 1 && Date.now() < firstDeadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(inputs.length, 1);

    setFocusedAgentStream(null);
    setFocusedAgentStream("agent_reopen");

    const replayDeadline = Date.now() + 500;
    while ((inputs.length < 2 || batches.length < 1) && Date.now() < replayDeadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(inputs.slice(0, 2).map((input) => input.afterSequence), [0, 0],
      "the reopened tab starts a new viewer lifecycle even though the agent id is unchanged");
    assert.deepEqual(batches.flatMap((batch) => batch.events.map((event) => event.summary)), ["replayed-1", "replayed-2"],
      "the result from the pre-close long-poll is never delivered into the reopened tab");
    assert.equal(batches[0]?.reset, true);
  } finally {
    setFocusedAgentStream(null);
    await new Promise((resolve) => setTimeout(resolve, 80));
    unsubscribe();
    client.connectIfRunning = originalConnect;
    client.watchAgentStream = originalWatch;
  }
});

// Antigravity's approvals arrive in Claude's shape under their own provider tag, and its saved rules name it too.
for (const [provider, name] of [["claude-code", "Claude"], ["antigravity", "Antigravity"]] as const)
test(`host approval client displays and signs one-time ${name} tool decisions over the daemon socket`, async () => {
  const env = await fixture(); const signer = await loadHostApprovalSigner(join(env.root, "signing-key.sealed"), approvalStorage());
  const { HostApprovalVerifier } = await import(new URL("../../daemon/host-approval-auth.ts", import.meta.url).href);
  const verifier = new HostApprovalVerifier(7, signer.publicKey);
  const candidate = hostApprovalCandidate();
  candidate.reference!.nativeRequestId = "claude-native-request";
  candidate.presentation = { ...candidate.presentation, provider, title: "Run a tool",
    details: '{"tool_name":"Write","input":{"file_path":"/tmp/qa","content":"proposed edit"}}',
    alwaysAllow: { kind: "room_workspace", version: 1, agentId: "agent_1", accountId: "owner", roomId: "room_1",
      workAttemptId: "5bff98b0-2ab1-41d7-88c4-e0eb62dff36a", workspacePath: "/private/workspace", canonicalWorkspacePath: "/private/workspace",
      provider, toolId: `${provider === "claude-code" ? "claude" : provider}:Write`, toolLabel: "Write", policySha256: "b".repeat(64) } };
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 7);
  wire.hostApprovals.challenge = () => verifier.challenge();
  const decisions: HostApprovalDecision[] = [];
  wire.hostApprovals.request = envelope => {
    const request = verifier.verify(envelope); assert.ok(request);
    if (request.operation === "list") return [candidate];
    decisions.push(request.input as HostApprovalDecision); return "decision_sent";
  };
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, loadApprovalSigner: async () => signer });
    const snapshot = await client.listHostApprovals("room_1");
    assert.equal(snapshot.available, true); assert.equal(snapshot.approvals.length, 1);
    const view = snapshot.approvals[0]!;
    assert.equal(view.presentation.provider, provider); assert.equal(view.presentation.title, "Run a tool");
    assert.equal(view.presentation.alwaysAllow?.provider, provider);
    assert.equal(view.presentation.denyScope, "request"); assert.equal(view.status, "pending");
    assert.equal(await client.decideHostApproval({ id: view.id, decision: "allow_once" }), "decision_sent");
    assert.equal(decisions.length, 1); assert.equal(decisions[0]!.expected.nativeRequestId, "claude-native-request");
    assert.equal(decisions[0]!.decision, "allow_once");
    assert.equal(decisions[0]!.projectionSha256, createHash("sha256").update(JSON.stringify(candidate.presentation)).digest("hex"));
    candidate.presentation = { ...candidate.presentation, alwaysAllow: { ...candidate.presentation.alwaysAllow!,
      provider: provider === "claude-code" ? "antigravity" : "claude-code" } };
    const mismatched = await client.listHostApprovals("room_1");
    assert.equal(mismatched.available, false, "a saved-rule scope for another provider is refused");
  } finally { await closeServer(wire.server, env.socketPath); await env.cleanup(); }
});

test("compaction projection is optional and accepts only finite structured progress", () => {
  const wire = wireEntryWithCausalProjection();
  assert.equal(mapEntry(wire).providerProgress, null);
  const progress = { state: "compacting" as const, startedAt: "2026-09-24T00:00:00Z" };
  assert.deepEqual(mapEntry({ ...wire, provider_progress: progress }).providerProgress, progress);
  assert.equal(mapEntry({ ...wire, provider_progress: { ...progress, startedAt: "invalid" } }).providerProgress, null);
});
