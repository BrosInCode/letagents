import "../../electron/__tests__/isolated-home.js";
import assert from "node:assert/strict";
import test from "node:test";
import { ActivityWriteBatcher } from "../activity-write-batcher.js";
import type { ProviderExecutionCoordinatorOptions } from "../provider-execution-coordinator.js";
import type {
  ProviderActionHandle,
  ProviderActionPort,
  ProviderActionTerminal,
} from "../provider-action-port.js";
import type { DaemonManifestEntry } from "../types.js";
import {
  baseEntry,
  returnedHandle,
  claudeHandle,
  terminal,
  provider,
  harness,
} from "./provider-execution-coordinator.fixture.js";

test("handoff during native dispatch journals the exact returned provider without installing listeners", async () => {
  let runtime!: ReturnType<typeof harness>;
  const port = provider({
    spawn: async () => {
      runtime.setHandoff(true);
      return returnedHandle;
    },
  });
  runtime = harness({ provider: port });

  await runtime.coordinator.converge("agent-1");

  assert.equal(runtime.entry().provider_ref?.provider_continuation_id, "continuation-1");
  assert.equal(runtime.entry().provider_ref?.execution_generation_id, "generation-1");
  assert.deepEqual(
    runtime.checkpoints,
    [],
    "handoff may fence later configuration/checkpoint bookkeeping once provider_ref is durable",
  );
  assert.equal(runtime.installed.length, 0, "retiring daemon never owns returned-handle callbacks");
  await runtime.coordinator.drainDispatches();
});

test("the handoff birth checkpoint retires the entry's pending activity right after it commits, inside the commit lane", async () => {
  let runtime!: ReturnType<typeof harness>;
  const port = provider({
    spawn: async () => {
      runtime.setHandoff(true);
      return returnedHandle;
    },
  });
  runtime = harness({ provider: port });
  const batcher = new ActivityWriteBatcher({ serialize: (operation) => operation(), commit: async () => {} });
  batcher.admit({ agentId: "agent-1", event: { observed_at: "2026-08-26T00:00:00.000Z", sequence: 9, provider: "codex", kind: "tool",
    method: "m", summary: "late", status: "working", payload: {}, payload_truncated: false, payload_redacted: false, durable_payload_ref: null },
  runtimeUpdate: null, limit: 200 });
  const calls: { entryId: string; birthCommitted: boolean; inCommitLane: boolean }[] = [];
  let inCommitLane = false;
  const serializeCommit = runtime.options.authority.serializeManifestCommit;
  runtime.options.authority.serializeManifestCommit = async (operation) => serializeCommit(async () => {
    inCommitLane = true;
    try { return await operation(); } finally { inCommitLane = false; }
  });
  runtime.options.retirePendingActivity = (entryId) => {
    calls.push({ entryId, birthCommitted: runtime.entry().provider_ref?.provider_continuation_id === "continuation-1", inCommitLane });
    batcher.retireEntry(entryId);
  };

  await runtime.coordinator.converge("agent-1");

  assert.deepEqual(calls, [{ entryId: "agent-1", birthCommitted: true, inCommitLane: true }]);
  assert.equal(batcher.mayWrite("agent-1"), false, "no later batch may write this entry's activity");
  assert.equal(batcher.pendingState("agent-1"), null, "its pending events are dropped");
  await runtime.coordinator.drainDispatches();
  await batcher.close();
});

test("ordinary provider birth holds manifest mutation authority through generation acceptance", async () => {
  const runtime = harness();
  let mutationTail = Promise.resolve();
  runtime.options.authority.serializeManifestMutation = async (operation) => {
    const previous = mutationTail;
    let release!: () => void;
    mutationTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  };

  const originalCheckpoint = runtime.options.store.checkpointProviderBirth;
  let checkpointEntered!: () => void;
  const checkpointStarted = new Promise<void>((resolve) => { checkpointEntered = resolve; });
  let releaseCheckpoint!: () => void;
  const checkpointGate = new Promise<void>((resolve) => { releaseCheckpoint = resolve; });
  let birthCommitted!: () => void;
  const birthCommit = new Promise<void>((resolve) => { birthCommitted = resolve; });
  runtime.options.store.checkpointProviderBirth = async (...args) => {
    checkpointEntered();
    await checkpointGate;
    const result = await originalCheckpoint(...args);
    birthCommitted();
    return result;
  };

  const persistence = runtime.coordinator.persistProviderHandle(
    "agent-1",
    returnedHandle,
    "generation-1",
    1,
    "typed",
  );
  await checkpointStarted;
  let peerEntered = false;
  const peerMutation = runtime.options.authority.serializeManifestMutation(async () => {
    peerEntered = true;
    const before = (await runtime.options.store.getEntryWithVersion("agent-1"))?.version;
    await birthCommit;
    assert.equal(
      (await runtime.options.store.getEntryWithVersion("agent-1"))?.version,
      before,
      "a peer manifest transition must not capture version before provider birth commits",
    );
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(peerEntered, false, "provider birth keeps a peer transition outside the mutation lane");
  releaseCheckpoint();

  await Promise.all([persistence, peerMutation]);
});

test("pause winning after native return fences that exact handle and terminalizes its generation", async () => {
  let stopCalls = 0;
  let runtime!: ReturnType<typeof harness>;
  const port = provider({
    spawn: async () => {
      runtime.setEntry({ ...runtime.entry(), desired_state: "paused" });
      runtime.bumpControlEpoch();
      return returnedHandle;
    },
    stop: async (current) => {
      stopCalls += 1;
      assert.equal(current, returnedHandle);
      return terminal(current);
    },
  });
  runtime = harness({ provider: port });

  await runtime.coordinator.converge("agent-1");

  assert.equal(stopCalls, 1);
  assert.deepEqual(runtime.stoppedDelivery, ["agent-1"]);
  assert.equal(runtime.installed.length, 0);
  assert.equal(runtime.terminalWrites.length, 1);
  assert.equal(runtime.terminalWrites[0]?.executionGenerationId, "generation-1");
  assert.equal(runtime.terminalWrites[0]?.terminal.terminal_cause, "stopped");
  assert.equal(runtime.observedTerminals.length, 1);
});

test("attach terminal evidence is durable before the execution fence is released", async () => {
  const ordered: string[] = [];
  const current = baseEntry();
  current.provider_ref = {
    work_attempt_id: "attempt-1",
    execution_generation_id: "generation-1",
    provider_continuation_id: "continuation-1",
    provider_connection: null,
  };
  const attachTerminal: ProviderActionTerminal = {
    endedAt: "2026-08-26T00:00:03.000Z",
    exitCode: 0,
    signal: null,
    terminalCause: "exited",
    providerContinuationId: "continuation-1",
  };
  const runtime = harness({
    entry: current,
    provider: provider({ attach: async () => ({ state: "terminal", terminal: attachTerminal }) }),
  });
  runtime.executionGenerations.push({
    execution_generation_id: "generation-1",
    work_attempt_id: "attempt-1",
    started_at: "2026-08-26T00:00:00.000Z",
    actor: "daemon-provider",
    generation: 1,
    terminal: null,
  });
  const internals = runtime.coordinator as unknown as {
    options: ProviderExecutionCoordinatorOptions;
  };
  const originalRecord = internals.options.durability.recordTerminal;
  internals.options.durability.recordTerminal = async (...args) => {
    ordered.push("terminal");
    return originalRecord(...args);
  };
  internals.options.durability.releaseTerminalExecutionFence = async () => {
    ordered.push("release");
  };

  internals.options.settleRuntimeApprovals = async () => { ordered.push("close"); };
  const attached = await runtime.coordinator.attachLiveProvider(current);
  assert.equal(attached, null);
  assert.deepEqual(ordered, ["terminal", "close", "release"]);
  assert.equal(runtime.installed.length, 0);
});

test("a runtime that its adapter stopped when it found it is closed, its owner reads why, and the agent starts again unless its owner paused it", async () => {
  const line = "Codex reported approval policy \"never\" and sandbox \"dangerFullAccess\" for this agent's conversation. "
    + "That is not Read-only access, so LetAgents stopped the agent. It starts again by itself, unless you paused it.";
  const stopped: ProviderActionTerminal = {
    endedAt: "2026-08-26T00:00:03.000Z", exitCode: null, signal: "SIGTERM", terminalCause: "stopped", providerContinuationId: "continuation-1",
    nativeRuntimeDeath: { kind: "codex_app_server", pid: 4242, processIdentity: "birth-4242" },
  };
  for (const [noticeWriteFails, paused] of [[false, false], [true, false], [false, true]]) {
    const current = baseEntry();
    current.permission_profile_id = "read_only";
    if (paused) current.desired_state = "paused";
    current.provider_ref = { work_attempt_id: "attempt-1", execution_generation_id: "generation-1",
      provider_continuation_id: "continuation-1", provider_connection: returnedHandle.providerConnection };
    const launches: string[] = [];
    let attaches = 0;
    const runtime = harness({ entry: current, provider: provider({
      attach: async () => { attaches++; return { state: "terminal", terminal: stopped, notices: [line] }; },
      resume: async (ref) => { launches.push(`resume:${ref.providerContinuationId}`); return returnedHandle; },
      spawn: async () => { launches.push("spawn"); return returnedHandle; },
    }) });
    runtime.executionGenerations.push({ execution_generation_id: "generation-1", work_attempt_id: "attempt-1",
      started_at: "2026-08-26T00:00:00.000Z", actor: "daemon-provider", generation: 1, terminal: null });
    if (noticeWriteFails) {
      const updateManifestEntry = runtime.options.updateManifestEntry;
      // Only the write of the owner's line fails.
      runtime.options.updateManifestEntry = async (entryId, update) => updateManifestEntry(entryId, (entry) => {
        const next = update(entry);
        if (next.activity?.some((event) => event.kind === "launch_notice" && event.summary === line)) throw new Error("manifest write failed");
        return next;
      });
    }

    // One pass: the attach answers with the proof that the process is gone, the exit is recorded,
    // nothing is attached, and the same pass starts the agent again. The old process is asked nothing more.
    await runtime.coordinator.converge(current.id);
    assert.equal(attaches, 1);
    assert.equal(runtime.terminalWrites.length, 1, "the proof is recorded whether or not the line could be written");
    assert.equal(runtime.terminalWrites[0]?.executionGenerationId, "generation-1");
    assert.equal(runtime.terminalWrites[0]?.terminal.terminal_cause, "stopped");
    // The line's last words: an agent that is set to run starts again by itself, and one its owner paused does not.
    assert.equal(launches.length, paused ? 0 : 1, paused ? "a paused agent stays stopped" : "the agent starts again by itself");
    // The owner reads the adapter's own line in the agent's activity.
    assert.deepEqual((runtime.entry().activity ?? []).filter((event) => event.kind === "launch_notice").map((event) => event.summary),
      noticeWriteFails ? [] : [line]);
  }
});

test("Codex reattachment carries only the exact applied permission configuration", async () => {
  for (const pendingEdit of [false, true]) {
    const current = baseEntry();
    current.permission_profile_id = "ask_before_write";
    current.provider_ref = { work_attempt_id: "attempt-1", execution_generation_id: "generation-1",
      provider_continuation_id: "continuation-1", provider_connection: returnedHandle.providerConnection };
    let attachedPolicy: unknown = "not called";
    const runtime = harness({ entry: current, provider: provider({ attach: async ref => {
      attachedPolicy = ref.launchPolicy;
      return null;
    } }) });
    runtime.executionGenerations.push({ execution_generation_id: "generation-1", work_attempt_id: "attempt-1",
      started_at: "2026-08-26T00:00:00.000Z", actor: "daemon-provider", generation: 1, terminal: null });
    if (pendingEdit) {
      const { options } = runtime.coordinator as unknown as { options: ProviderExecutionCoordinatorOptions };
      const original = options.store.getAgentConfiguration;
      options.store.getAgentConfiguration = async id => ({ ...(await original(id))!, config_revision: 2 });
    }
    await runtime.coordinator.attachLiveProvider(current);
    assert.deepEqual(attachedPolicy, pendingEdit ? undefined : {
      approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly", networkAccess: false },
    }, "an unapplied edit cannot overwrite the surviving runtime's permission authority");
  }
});

test("convergence retries durable approval settlement before stopped or recovery early returns", async () => {
  const entry = baseEntry(); entry.desired_state = "stopped";
  const runtime = harness({ entry });
  let attempts = 0;
  runtime.options.settleRuntimeApprovals = async () => {
    attempts++;
    if (attempts === 1) throw new Error("closure write failed");
  };
  runtime.options.store.pendingRuntimeRecovery = async () => ({ operation_id: "recovery" } as never);
  await assert.rejects(runtime.coordinator.converge(entry.id), /closure write failed/);
  await runtime.coordinator.converge(entry.id);
  assert.equal(attempts, 2);
  assert.equal(runtime.executionGenerations.length, 0, "no successor starts ahead of settlement");
});

test("failed attach closure is retried from durable terminal without reattaching", async () => {
  const entry = baseEntry();
  entry.provider_ref = { work_attempt_id: "attempt-1", execution_generation_id: "generation-1",
    provider_continuation_id: "continuation-1", provider_connection: claudeHandle.providerConnection };
  let attaches = 0; let closes = 0; let releases = 0;
  const runtime = harness({ entry, provider: provider({ attach: async () => {
    attaches++;
    return { state: "terminal", terminal: { endedAt: "2026-08-26T00:00:03.000Z", exitCode: 0,
      signal: null, terminalCause: "exited", providerContinuationId: "continuation-1",
      nativeRuntimeDeath: { kind: "claude_cli", pid: 4444, processIdentity: "birth-4444" } } };
  } }) });
  runtime.executionGenerations.push({ execution_generation_id: "generation-1", work_attempt_id: "attempt-1",
    started_at: "2026-08-26T00:00:00.000Z", actor: "daemon-provider", generation: 1, terminal: null });
  runtime.options.settleRuntimeApprovals = async () => { if (++closes === 1) throw new Error("closure unavailable"); };
  runtime.options.durability.releaseTerminalExecutionFence = async () => { releases++; };
  await assert.rejects(runtime.coordinator.attachLiveProvider(entry), /closure unavailable/);
  assert.equal(runtime.terminalWrites.length, 1);
  assert.equal(releases, 0, "no fence release before closure commits");
  assert.equal(await runtime.coordinator.attachLiveProvider(entry), null);
  assert.equal(closes, 2); assert.equal(attaches, 1); assert.equal(runtime.terminalWrites.length, 1);
  assert.equal(releases, 1, "retry completes the release interrupted by the failed closure");
});

test("a pause stops the agent's process, and the agent is marked paused only once that process has ended or is proven gone", async () => {
  const paused = (attach: ProviderActionPort["attach"]) => {
    const current: DaemonManifestEntry = { ...baseEntry(), desired_state: "paused", observed_state: "idle", delivery_mode: "daemon_inbox",
      provider_ref: { work_attempt_id: "attempt-1", execution_generation_id: "generation-1", provider_continuation_id: "continuation-1",
        provider_connection: returnedHandle.providerConnection } };
    const stops: ProviderActionHandle[] = [];
    const runtime = harness({ entry: current, provider: provider({ attach, stop: async (handle) => { stops.push(handle); return terminal(handle); } }) });
    runtime.executionGenerations.push({ execution_generation_id: "generation-1", work_attempt_id: "attempt-1",
      started_at: "2026-08-26T00:00:00.000Z", actor: "daemon-provider", generation: 1, terminal: null });
    return { runtime, stops };
  };
  // The daemon holds no process, as after a restart. The process is still there: it is re-attached and stopped.
  // Its exit is what marks the agent paused, so until then it is only stopping.
  const alive = paused(async () => returnedHandle);
  await alive.runtime.coordinator.converge("agent-1");
  assert.equal(alive.stops.length, 1);
  assert.equal(alive.runtime.entry().observed_state, "stopping");
  // The provider proves the process gone: its end is recorded, and then the agent is paused.
  const gone = paused(async () => ({ state: "terminal", terminal: { endedAt: "2026-08-26T00:00:03.000Z", exitCode: null, signal: null,
    terminalCause: "crashed", providerContinuationId: "continuation-1" } }));
  await gone.runtime.coordinator.converge("agent-1");
  assert.equal(gone.runtime.entry().observed_state, "paused");
  assert.equal(gone.runtime.terminalWrites.length, 1);
  // The provider cannot tell: the agent is not marked paused at all.
  const unsure = paused(async () => { throw new Error("attach is ambiguous; the recorded process identity cannot be verified."); });
  await assert.rejects(unsure.runtime.coordinator.converge("agent-1"), /ambiguous/);
  assert.equal(unsure.runtime.entry().observed_state, "idle");
  // The one route with no proof: nothing the provider could attach to. The agent is marked paused with no
  // recorded end, which is why the roster asks for that record before it treats a paused agent's process as gone.
  const unattachable = paused(async () => null);
  await unattachable.runtime.coordinator.converge("agent-1");
  assert.equal(unattachable.runtime.entry().observed_state, "paused");
  assert.deepEqual([unattachable.stops.length, unattachable.runtime.terminalWrites.length], [0, 0]);
});
