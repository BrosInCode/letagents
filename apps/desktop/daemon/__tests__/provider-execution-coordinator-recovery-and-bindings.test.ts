import "../../electron/__tests__/isolated-home.js";
import assert from "node:assert/strict";
import test from "node:test";
import { advanceReconciliationState } from "../reconciler-state.js";
import { ProviderExecutionCoordinator } from "../provider-execution-coordinator.js";
import type { ProviderActionHandle } from "../provider-action-port.js";
import type { WorkerSessionBinding } from "../worker-binding-store.js";
import type { BoundWorkerAuthorization, InstalledHostGrant } from "../worker-runtime-custody.js";
import {
  baseEntry,
  returnedHandle,
  openModelHandle,
  terminal,
  provider,
  harness,
} from "./provider-execution-coordinator.fixture.js";

function ownedRecoveryHarness() {
  const runtime = harness({
    entry: {
      ...baseEntry(), delivery_mode: "daemon_inbox", observed_state: "recovering",
      condition: "coordination_blocked", last_error: "resumed provider awaits exact worker wait evidence",
      provider_ref: {
        work_attempt_id: "attempt-1", execution_generation_id: "generation-2",
        provider_continuation_id: "continuation-1", provider_connection: returnedHandle.providerConnection,
      },
    },
    provider: provider({ attach: async () => returnedHandle }),
  });
  runtime.executionGenerations.push({
    execution_generation_id: "generation-2", work_attempt_id: "attempt-1",
    started_at: "2026-08-26T00:00:01.000Z", actor: "test", generation: 2, terminal: null,
  });
  let grant: InstalledHostGrant = {
    entryId: "agent-1", roomId: "room-1", agentKey: "owner/agent-1",
    grantId: "grant-1", supervisorGrant: "supervisor-secret", grantGeneration: 1,
    apiUrl: "https://letagents.test", daemonGeneration: 7, hostId: "host-1",
    installationId: "installation-1", expiresAt: "2099-01-01T00:00:00.000Z",
  };
  let binding: WorkerSessionBinding = {
    entry_id: "agent-1", room_id: "room-1", work_attempt_id: "attempt-1",
    execution_generation_id: "generation-1", agent_session_id: "session-1",
    credential_ref: "old-bearer-id", api_url: grant.apiUrl, room_cursor: "7",
    last_sequence: 9, last_observed_at_ms: 1_000, updated_at: "2026-08-26T00:00:00.000Z",
  };
  let credential = "old-secret";
  let mintCalls = 0;
  let bindCalls = 0;
  let deliveryStarts = 0;
  let waitStages = 0;
  const failures: unknown[] = [];
  runtime.options.bindings = {
    get: async () => binding,
    credentialFor: async () => credential,
    supervisedWorkerSession: async () => null, openExecutionWithoutBinding: async () => null,
  };
  runtime.options.host = {
    ...runtime.options.host,
    requiresGrant: () => true,
    currentGrant: () => grant,
    ensureGrantFresh: async () => grant,
    mintSession: async (entry, executionGenerationId): Promise<BoundWorkerAuthorization> => {
      mintCalls += 1;
      return {
        executionGenerationId, agentSessionId: "session-1", bearer: "current-secret",
        bearerId: "current-bearer-id", expiresAt: grant.expiresAt, apiUrl: grant.apiUrl,
        authority: { entryId: entry.id, roomId: entry.room_id, workAttemptId: entry.work_attempt_id!, grant },
      };
    },
    bindMintedSession: async (_entryId, minted) => {
      bindCalls += 1;
      binding = {
        ...binding, entry_id: "agent-1", room_id: "room-1", work_attempt_id: "attempt-1",
        execution_generation_id: minted.executionGenerationId, agent_session_id: minted.agentSessionId,
        credential_ref: minted.bearerId, api_url: minted.apiUrl,
      };
      credential = minted.bearer;
      runtime.setEntry({ ...runtime.entry(), condition: "none", last_error: null });
    },
    recordBindingRecoveryFailure: async (_id, _generation, error) => { failures.push(error); },
  };
  runtime.options.streams.stageWorkerBindingAfterResume = async () => { waitStages += 1; throw new Error("owned agents never poll"); };
  runtime.options.delivery.start = async () => { deliveryStarts += 1; };
  return {
    ...runtime, failures,
    get binding() { return binding; },
    get mintCalls() { return mintCalls; },
    get bindCalls() { return bindCalls; },
    get deliveryStarts() { return deliveryStarts; },
    get waitStages() { return waitStages; },
    replaceGrant: () => { grant = { ...grant, grantId: "grant-2" }; },
  };
}

test("a crashed Cursor generation with a blocked FIFO head cannot recover as a healthy idle lane", async () => {
  const runtime = ownedRecoveryHarness();
  const crash = { ...terminal(returnedHandle), exitCode: 1, terminalCause: "crashed" as const };
  runtime.executionGenerations[0]!.terminal = runtime.options.terminalPayload(crash, "test");
  runtime.setEntry({
    ...runtime.entry(), provider: "cursor", observed_state: "failed", condition: "none",
    provider_ref: { ...runtime.entry().provider_ref!,
      provider_connection: { kind: "cursor_cli", pid: null, processIdentity: null } },
  });
  const detail = "Cursor supervised turn failed: Cursor's live MCP connector ended before the turn became terminal.";
  runtime.options.inbox.head = async () => ({ room_id: "room-1", state: "blocked", last_error: detail }) as never;
  let launches = 0;
  runtime.options.provider.resume = async () => { launches++; return returnedHandle; };
  runtime.options.provider.spawn = async () => { launches++; return returnedHandle; };

  await runtime.coordinator.converge("agent-1");
  await runtime.coordinator.converge("agent-1");

  assert.equal(runtime.entry().observed_state, "recovering");
  assert.equal(runtime.entry().condition, "coordination_blocked");
  assert.equal(runtime.entry().last_error, detail);
  assert.equal(launches, 0);
  assert.equal(runtime.installed.length, 0);
  assert.equal(runtime.executionGenerations.length, 1);

  // Explicit recovery clears the runtime reference and settles the failed
  // head. Convergence can then create a fresh lane for the remaining FIFO.
  runtime.setEntry({ ...runtime.entry(), provider_ref: null, observed_state: "starting", condition: "none", last_error: null });
  runtime.options.inbox.head = async () => null;
  runtime.options.host.requiresGrant = () => false;
  runtime.options.provider.spawn = async () => {
    launches++;
    return { ...returnedHandle, pid: null, observedState: "idle",
      providerContinuationId: "replacement-continuation",
      providerConnection: { kind: "cursor_cli", pid: null, processIdentity: null } };
  };
  await runtime.coordinator.converge("agent-1");
  assert.equal(launches, 1);
  assert.equal(runtime.installed.length, 1);
  assert.equal(runtime.executionGenerations.length, 2);
  assert.equal(runtime.entry().provider_ref?.provider_continuation_id, "replacement-continuation");
});

test("a crashed Cursor lane whose failed turn already settled resumes its conversation without manual recovery", async () => {
  const runtime = ownedRecoveryHarness();
  const crash = { ...terminal(returnedHandle), exitCode: 143, terminalCause: "crashed" as const };
  runtime.executionGenerations[0]!.terminal = runtime.options.terminalPayload(crash, "test");
  const idle = { kind: "cursor_cli" as const, pid: null, processIdentity: null };
  runtime.setEntry({
    ...runtime.entry(), provider: "cursor", observed_state: "failed", condition: "none",
    provider_ref: { ...runtime.entry().provider_ref!, provider_connection: idle },
  });
  // Delivery recorded the crashed turn as interrupted, so no blocked head remains.
  runtime.options.inbox.head = async () => null;
  runtime.options.host.requiresGrant = () => false;
  const capabilities = runtime.options.provider.capabilities;
  runtime.options.provider.capabilities = async (...args) => ({ ...await capabilities(...args), resume: true });
  const resumed: Array<string | null> = [];
  runtime.options.provider.resume = async (ref) => {
    resumed.push(ref.providerContinuationId);
    return { ...returnedHandle, pid: null, observedState: "idle", providerConnection: idle };
  };
  runtime.options.provider.spawn = async () => { throw new Error("a settled crash keeps its conversation"); };

  await runtime.coordinator.converge("agent-1");

  assert.deepEqual(resumed, ["continuation-1"], "the lane restarts on the same Cursor conversation");
  assert.equal(runtime.installed.length, 1);
  assert.equal(runtime.executionGenerations.length, 2);
  assert.notEqual(runtime.entry().condition, "coordination_blocked");
});

test("a Cursor lane that ended on a protocol error after its turn settled as lost resumes its conversation without manual recovery", async () => {
  const runtime = ownedRecoveryHarness();
  // An unproven-authority ending retires the lane as a protocol error. The
  // delivery has already settled the lost turn, so no blocked head remains.
  const ended = { ...terminal(returnedHandle), exitCode: 1, terminalCause: "protocol_error" as const };
  runtime.executionGenerations[0]!.terminal = runtime.options.terminalPayload(ended, "test");
  const idle = { kind: "cursor_cli" as const, pid: null, processIdentity: null };
  runtime.setEntry({
    ...runtime.entry(), provider: "cursor", observed_state: "failed", condition: "none",
    provider_ref: { ...runtime.entry().provider_ref!, provider_connection: idle },
  });
  runtime.options.inbox.head = async () => null;
  runtime.options.host.requiresGrant = () => false;
  const capabilities = runtime.options.provider.capabilities;
  runtime.options.provider.capabilities = async (...args) => ({ ...await capabilities(...args), resume: true });
  const resumed: Array<string | null> = [];
  runtime.options.provider.resume = async (ref) => {
    resumed.push(ref.providerContinuationId);
    return { ...returnedHandle, pid: null, observedState: "idle", providerConnection: idle };
  };
  runtime.options.provider.spawn = async () => { throw new Error("a settled protocol ending keeps its conversation"); };

  await runtime.coordinator.converge("agent-1");

  assert.deepEqual(resumed, ["continuation-1"], "the lane restarts on the same Cursor conversation");
  assert.equal(runtime.installed.length, 1);
  assert.notEqual(runtime.entry().condition, "coordination_blocked");
});

test("a Cursor lane that keeps ending on protocol errors stops restarting at the crash-loop limit", async () => {
  const runtime = ownedRecoveryHarness();
  const nowMs = 20_000_000;
  runtime.options.nowMs = () => nowMs;
  const ended = { ...terminal(returnedHandle), exitCode: 1, terminalCause: "protocol_error" as const };
  runtime.executionGenerations[0]!.terminal = runtime.options.terminalPayload(ended, "test");
  const idle = { kind: "cursor_cli" as const, pid: null, processIdentity: null };
  let reconciliation = runtime.entry().reconciliation;
  for (let ending = 0; ending < 5; ending += 1) {
    reconciliation = advanceReconciliationState(advanceReconciliationState(reconciliation, "idle", nowMs - 60_000 + ending), "failed", nowMs - 60_000 + ending);
  }
  runtime.setEntry({
    ...runtime.entry(), provider: "cursor", observed_state: "failed", condition: "none", reconciliation,
    provider_ref: { ...runtime.entry().provider_ref!, provider_connection: idle },
  });
  runtime.options.inbox.head = async () => null;
  runtime.options.host.requiresGrant = () => false;
  let launches = 0;
  runtime.options.provider.resume = async () => { launches++; return returnedHandle; };
  runtime.options.provider.spawn = async () => { launches++; return returnedHandle; };

  await runtime.coordinator.converge("agent-1");

  assert.equal(launches, 0, "five failed lanes inside the window start nothing more");
  assert.equal(runtime.entry().condition, "quarantined", "the owner sees a quarantined agent, not an endless restart loop");
});

test("a live generation without an attachable handle re-checks with capped backoff and one durable write", async () => {
  const runtime = ownedRecoveryHarness();
  let attaches = 0;
  runtime.options.provider.attach = async () => { attaches++; return null; };
  let launches = 0;
  runtime.options.provider.resume = async () => { launches++; return returnedHandle; };
  runtime.options.provider.spawn = async () => { launches++; return returnedHandle; };
  const transition = runtime.options.transition;
  let transitions = 0;
  runtime.options.transition = async (...args) => { transitions++; return transition(...args); };
  const timers: Array<{ callback: () => void; delay: number }> = [];
  const coordinator = new ProviderExecutionCoordinator({ ...runtime.options,
    setTimeout: ((callback: () => void, delay: number) => {
      timers.push({ callback, delay });
      return { unref() {} };
    }) as unknown as typeof setTimeout,
    clearTimeout: (() => {}) as typeof clearTimeout,
  });

  await coordinator.converge("agent-1");
  for (let fired = 0; fired < 6; fired++) {
    timers.at(-1)!.callback();
    await coordinator.drainConvergence();
  }

  assert.equal(runtime.entry().condition, "coordination_blocked");
  assert.equal(runtime.entry().last_error, "durable execution generation remains live without an attachable provider handle");
  assert.equal(launches, 0, "an unproven old runtime never gets a competing successor");
  assert.equal(attaches, 7, "each timer really re-runs attach");
  assert.deepEqual(timers.map(timer => timer.delay), [60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000]);
  assert.equal(transitions, 1, "repeated checks of an unchanged state do not rewrite the manifest");
});

for (const desired of ["running", "paused"] as const) test(`while a ${desired} entry's exit is being settled, a pass neither attaches its exited runtime nor starts or stops anything`, async () => {
  const runtime = ownedRecoveryHarness();
  runtime.setEntry({ ...runtime.entry(), desired_state: desired, observed_state: "idle", condition: "none", last_error: null });
  const calls: string[] = [];
  runtime.options.provider.attach = async () => { calls.push("attach"); return returnedHandle; };
  runtime.options.provider.resume = async () => { calls.push("resume"); return returnedHandle; };
  runtime.options.provider.spawn = async () => { calls.push("spawn"); return returnedHandle; };
  runtime.options.provider.stop = async (current) => { calls.push("stop"); return terminal(current); };
  const transition = runtime.options.transition;
  runtime.options.transition = async (...args) => { calls.push(`transition:${args[1]}`); return transition(...args); };
  let settling = true;
  const coordinator = new ProviderExecutionCoordinator({ ...runtime.options, exitSettling: () => settling });

  // The exit let go of the runtime; its generation has no terminal yet.
  await coordinator.converge("agent-1");
  assert.equal(await coordinator.attachLiveProvider(runtime.entry()), null, "nor does any other caller get the exited runtime");
  assert.deepEqual(calls, [], "the settlement owns the entry until the exit is recorded");
  assert.deepEqual(runtime.installed, []);
  assert.equal(runtime.entry().observed_state, "idle");

  // Once the exit is recorded the same pass acts as it always did.
  settling = false;
  await coordinator.converge("agent-1");
  assert.equal(calls[0], "attach");
});

test("a sooner recovery replaces a pending later one and never the reverse", async () => {
  const runtime = harness({});
  const scheduled: number[] = [];
  const cleared: number[] = [];
  const coordinator = new ProviderExecutionCoordinator({ ...runtime.options,
    setTimeout: ((_callback: () => void, delay: number) => {
      scheduled.push(delay);
      return { unref() {}, delay };
    }) as unknown as typeof setTimeout,
    clearTimeout: ((timer: { delay: number }) => { cleared.push(timer.delay); }) as unknown as typeof clearTimeout,
  });
  coordinator.scheduleRecovery("agent-1", 60_000);
  coordinator.scheduleRecovery("agent-1", 5_000);
  coordinator.scheduleRecovery("agent-1", 60_000);
  assert.deepEqual(scheduled, [60_000, 5_000]);
  assert.deepEqual(cleared, [60_000]);
});

test("resume after a crashed generation names the frozen lifecycle authority of the saved birth", async () => {
  const resumed: Array<{ ref?: string; request?: string }> = [];
  const runtime = harness({
    entry: {
      ...baseEntry(), provider: "open-model", delivery_mode: "daemon_inbox", observed_state: "failed",
      provider_ref: {
        work_attempt_id: "attempt-1", execution_generation_id: "generation-1",
        provider_continuation_id: "continuation-1", provider_connection: openModelHandle.providerConnection,
      },
    },
    frozenAuthorityMode: "typed",
    provider: provider({
      capabilities: async () => ({
        deliveryModes: ["daemon_inbox"], resume: true, midTurnInjection: false,
        transcriptAccess: true, permissionPromptBridging: false, survivesRestart: true,
      }),
      attach: async () => null,
      resume: async (ref, request) => {
        resumed.push({ ref: ref.lifecycleAuthorityMode, request: request.lifecycleAuthorityMode });
        return openModelHandle;
      },
    }),
  });
  runtime.executionGenerations.push({
    execution_generation_id: "generation-1", work_attempt_id: "attempt-1",
    started_at: "2026-08-26T00:00:00.000Z", actor: "test", generation: 1,
    terminal: runtime.options.terminalPayload({ ...terminal(openModelHandle), exitCode: 1, terminalCause: "crashed" }, "test"),
  });

  await runtime.coordinator.converge("agent-1");

  assert.deepEqual(resumed, [{ ref: "typed", request: "typed" }],
    "a daemon-inbox resume carries the typed birth instead of defaulting to typed_shadow");
});

test("a successful grant-bound resume resets scheduler retry budgets", async () => {
  const runtime = ownedRecoveryHarness();
  const crash = { ...terminal(returnedHandle), exitCode: 1, terminalCause: "crashed" as const };
  for (const generation of runtime.executionGenerations) generation.terminal = runtime.options.terminalPayload(crash, "test");
  runtime.setEntry({ ...runtime.entry(), observed_state: "failed", condition: "none", last_error: null });
  runtime.options.provider.capabilities = async () => ({ deliveryModes: ["daemon_inbox"], resume: true,
    midTurnInjection: false, transcriptAccess: true, permissionPromptBridging: false, survivesRestart: true });
  runtime.options.provider.attach = async () => null;
  let resumes = 0;
  runtime.options.provider.resume = async () => { resumes++; return returnedHandle; };
  let cleared = 0;
  runtime.options.host.clearSuccessfulRecovery = () => { cleared++; };
  const grant = runtime.options.host.currentGrant(runtime.entry())!;
  runtime.options.host.mintAuthorization = async () => ({ agentSessionId: "session-1", bearer: "test-only", bearerId: "bearer-1",
    expiresAt: grant.expiresAt, apiUrl: grant.apiUrl,
    authority: { entryId: "agent-1", roomId: "room-1", workAttemptId: "attempt-1", grant } });
  runtime.options.host.recordMintedSession = async (_entry, id, minted) => ({ ...minted, executionGenerationId: id });

  await runtime.coordinator.converge("agent-1");

  assert.equal(resumes, 1, "the saved continuation was resumed");
  assert.equal(cleared, 1, "a live handle on the grant path counts as a successful launch");
});

test("a healthy processless Cursor lane remains idle and delivery-capable", async () => {
  const runtime = ownedRecoveryHarness();
  runtime.binding.execution_generation_id = "generation-2";
  const connection = { kind: "cursor_cli" as const, pid: null, processIdentity: null };
  runtime.setEntry({ ...runtime.entry(), provider: "cursor", condition: "none", last_error: null,
    provider_ref: { ...runtime.entry().provider_ref!, provider_connection: connection } });
  runtime.liveHandles.set("agent-1", {
    ...returnedHandle, pid: null, providerConnection: connection, observedState: "idle",
  });

  await runtime.coordinator.converge("agent-1");

  assert.equal(runtime.entry().observed_state, "idle");
  assert.equal(runtime.entry().condition, "none");
  assert.equal(runtime.deliveryStarts, 1);
  assert.equal(runtime.mintCalls, 0);
});

test("exact Cursor host binding remains current while its per-turn child is replaced", async () => {
  const runtime = ownedRecoveryHarness();
  const cursorHandle: ProviderActionHandle = {
    ...returnedHandle,
    pid: 81_001,
    providerConnection: { kind: "cursor_cli", pid: 81_001, processIdentity: "wrapper-birth:1" },
  };
  runtime.binding.execution_generation_id = "generation-2";
  runtime.setEntry({
    ...runtime.entry(),
    provider: "cursor",
    observed_state: "idle",
    condition: "none",
    last_error: null,
    provider_ref: {
      work_attempt_id: "attempt-1",
      execution_generation_id: "generation-2",
      provider_continuation_id: "continuation-1",
      provider_connection: { kind: "cursor_cli", pid: null, processIdentity: null },
    },
  });
  runtime.liveHandles.set("agent-1", cursorHandle);
  const getBinding = runtime.options.bindings.get;
  let bindingReads = 0;
  runtime.options.bindings.get = async (entryId) => {
    const current = await getBinding(entryId);
    if (bindingReads++ === 0) {
      cursorHandle.pid = 81_002;
      cursorHandle.providerConnection = {
        kind: "cursor_cli", pid: 81_002, processIdentity: "wrapper-birth:2",
      };
    }
    return current;
  };

  await runtime.coordinator.converge("agent-1");

  assert.equal(runtime.mintCalls, 0);
  assert.equal(runtime.bindCalls, 0);
  assert.equal(runtime.deliveryStarts, 1);
  assert.equal(runtime.entry().condition, "none");
  assert.equal(runtime.entry().observed_state, "working");
});

test("malformed Cursor child PIDs cannot satisfy the exact host-binding predicate", async () => {
  for (const pid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const runtime = ownedRecoveryHarness();
    runtime.binding.execution_generation_id = "generation-2";
    runtime.setEntry({
      ...runtime.entry(),
      provider: "cursor",
      observed_state: "idle",
      condition: "none",
      last_error: null,
      provider_ref: {
        work_attempt_id: "attempt-1",
        execution_generation_id: "generation-2",
        provider_continuation_id: "continuation-1",
        provider_connection: { kind: "cursor_cli", pid: null, processIdentity: null },
      },
    });
    runtime.liveHandles.set("agent-1", {
      ...returnedHandle,
      pid,
      providerConnection: { kind: "cursor_cli", pid, processIdentity: "wrapper-birth:1" },
    });

    await runtime.coordinator.converge("agent-1");

    assert.equal(runtime.mintCalls, 1, String(pid));
    assert.equal(runtime.bindCalls, 1, String(pid));
  }
});

test("a recovery retry on an exact binding left by a failed bind confirms it instead of skipping it", async () => {
  for (const outcome of ["confirmed", "refused", "not awaiting"] as const) {
    const runtime = ownedRecoveryHarness();
    runtime.binding.execution_generation_id = "generation-2";
    runtime.setEntry({ ...runtime.entry(), observed_state: "recovering", condition: "coordination_blocked",
      last_error: "Restoring room access (attempt 1 of 3) failed: The operation was aborted due to timeout. Retrying automatically." });
    runtime.liveHandles.set("agent-1", { ...returnedHandle, observedState: "idle" });
    let confirmations = 0;
    const refusal = new Error("Native activity endpoint rejected the daemon bridge with HTTP 403.");
    runtime.options.host.awaitsBindingConfirmation = (entryId, executionGenerationId) =>
      outcome !== "not awaiting" && entryId === "agent-1" && executionGenerationId === "generation-2";
    let guard: (() => boolean) | null = null;
    runtime.options.host.confirmExactBinding = async (_entryId, mayPublish) => {
      confirmations += 1;
      guard = mayPublish;
      if (outcome === "refused") throw refusal;
      runtime.setEntry({ ...runtime.entry(), observed_state: "idle", condition: "none", last_error: null });
    };

    await runtime.coordinator.converge("agent-1");

    assert.equal(runtime.mintCalls, 0, outcome);
    assert.equal(runtime.bindCalls, 0, outcome);
    assert.equal(confirmations, outcome === "not awaiting" ? 0 : 1, outcome);
    if (outcome === "confirmed") {
      assert.equal(runtime.entry().observed_state, "idle");
      assert.equal(runtime.entry().condition, "none");
      assert.deepEqual(runtime.failures, []);
      assert.equal(runtime.deliveryStarts, 1);
      assert.equal(guard!(), true);
      runtime.bumpControlEpoch();
      assert.equal(guard!(), false, "a Stop during the retry withdraws its permission to publish");
    } else if (outcome === "refused") {
      assert.deepEqual(runtime.failures, [refusal], "a refused confirmation counts against the retry budget");
      assert.equal(runtime.deliveryStarts, 0);
    } else {
      assert.equal(runtime.entry().condition, "coordination_blocked", "only a failed bind is confirmed");
    }
  }
});

test("daemon-owned reattach binds the current generation despite a still-present predecessor credential", async () => {
  const runtime = ownedRecoveryHarness();
  await runtime.coordinator.converge("agent-1");
  assert.equal(runtime.mintCalls, 1);
  assert.equal(runtime.binding.execution_generation_id, "generation-2");
  assert.equal(runtime.binding.agent_session_id, "session-1");
  assert.equal(runtime.binding.room_cursor, "7", "recovery retains worker cursor and durable ingress owns polling");
  assert.equal(runtime.binding.last_sequence, 9);
  assert.equal(runtime.entry().condition, "none");
  assert.equal(runtime.entry().observed_state, "working");
  assert.equal(runtime.deliveryStarts, 1);
  assert.equal(runtime.waitStages, 0);
  assert.deepEqual(runtime.failures, []);
});

test("a resolved mint/bind call without exact read-back never makes an owned provider ready", async () => {
  const runtime = ownedRecoveryHarness();
  runtime.options.host.bindMintedSession = async () => {};
  await runtime.coordinator.converge("agent-1");
  assert.equal(runtime.entry().condition, "coordination_blocked");
  assert.equal(runtime.entry().observed_state, "recovering");
  assert.equal(runtime.deliveryStarts, 0);
  assert.equal(runtime.failures.length, 1);
  assert.equal(runtime.waitStages, 0);
});

test("owned convergence rejects a cursor for another room before attaching or minting", async () => {
  const runtime = ownedRecoveryHarness();
  runtime.options.inbox.cursor = async () => ({ agent_id: "agent-1", room_id: "other-room", last_observed_message_id: "7" });
  await runtime.coordinator.converge("agent-1");
  assert.equal(runtime.installed.length, 0);
  assert.equal(runtime.mintCalls, 0);
  assert.equal(runtime.deliveryStarts, 0);
});

test("owned recovery cannot start delivery after grant, daemon, continuation, or handle changes", async () => {
  for (const move of ["grant", "daemon", "continuation", "handle"] as const) {
    const runtime = ownedRecoveryHarness();
    const bind = runtime.options.host.bindMintedSession;
    runtime.options.host.bindMintedSession = async (...args) => {
      await bind(...args);
      if (move === "grant") runtime.replaceGrant();
      if (move === "daemon") runtime.setHandoff(true);
      if (move === "continuation") runtime.setEntry({
        ...runtime.entry(), provider_ref: { ...runtime.entry().provider_ref!, provider_continuation_id: "replacement" },
      });
      if (move === "handle") runtime.liveHandles.set("agent-1", { ...returnedHandle });
    };
    await runtime.coordinator.converge("agent-1");
    assert.equal(runtime.deliveryStarts, 0, move);
    assert.equal(runtime.waitStages, 0, move);
  }
});

test("while an agent is still to be replaced the scheduler converges again after the wait it is given, and tells the owner what it is told to", async () => {
  const runtime = harness({ entry: { ...baseEntry(), delivery_mode: "daemon_inbox" } });
  const timers: Array<{ callback: () => void; delay: number }> = [];
  const answers: Array<void | { retryAfterMs: number; notice?: string }> = [
    { retryAfterMs: 1_000 },
    { retryAfterMs: 2_000, notice: "Still waiting to restart this agent so it stops running with your own setup." },
    undefined,
  ];
  let refreshes = 0;
  const failures: unknown[] = [];
  const coordinator = new ProviderExecutionCoordinator({ ...runtime.options,
    refreshManagedRuntime: async () => { refreshes += 1; return answers.shift(); },
    recordSchedulerFailure: async (_entryId, error) => { failures.push(error); },
    setTimeout: ((callback: () => void, delay: number) => { timers.push({ callback, delay }); return { unref() {} }; }) as unknown as typeof setTimeout,
    clearTimeout: (() => {}) as typeof clearTimeout,
  });
  const notices = () => (runtime.entry().activity ?? []).filter((event) => event.kind === "launch_notice").map((event) => event.summary);

  coordinator.request("agent-1");
  await coordinator.drainConvergence();
  assert.deepEqual(timers.map((timer) => timer.delay), [1_000], "one wake-up, after the wait it was given");
  assert.deepEqual(notices(), []);

  // Nothing else happens until that wake-up: it is what converges again.
  timers.shift()!.callback();
  await coordinator.drainConvergence();
  assert.equal(refreshes, 2);
  assert.deepEqual(timers.map((timer) => timer.delay), [2_000]);
  assert.deepEqual(notices(), ["Still waiting to restart this agent so it stops running with your own setup."]);

  // Replaced: no further wake-up is set.
  timers.shift()!.callback();
  await coordinator.drainConvergence();
  assert.equal(refreshes, 3);
  assert.deepEqual(timers, []);
  assert.deepEqual(failures, []);

  // A replacement that fails outright is the agent's error, recorded as every scheduler failure is.
  const failed = new Error("LetAgents could not restart this agent to stop it running with your own setup, so its messages are waiting.");
  const failing = new ProviderExecutionCoordinator({ ...runtime.options,
    refreshManagedRuntime: async () => { throw failed; },
    recordSchedulerFailure: async (_entryId, error) => { failures.push(error); },
    setTimeout: ((callback: () => void, delay: number) => { timers.push({ callback, delay }); return { unref() {} }; }) as unknown as typeof setTimeout,
  });
  failing.request("agent-1");
  await failing.drainConvergence();
  assert.deepEqual(failures, [failed]);
  assert.deepEqual(timers, [], "and it is not tried again behind the owner's back");
});
