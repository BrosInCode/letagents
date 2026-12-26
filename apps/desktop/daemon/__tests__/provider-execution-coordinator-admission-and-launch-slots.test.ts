import "../../electron/__tests__/isolated-home.js";
import assert from "node:assert/strict";
import test from "node:test";
import { providerAcquisitionIdentity, retainProviderAcquisitionEvidence } from "../../../../shared/provider-acquisition-evidence.mjs";
import { validatedNativeRuntimeDeath } from "../provider-action-port.js";
import { ProviderExecutionCoordinator } from "../provider-execution-coordinator.js";
import type { InstalledHostGrant } from "../worker-runtime-custody.js";
import { ExecutionDelegationCoordinator } from "../execution-delegation-coordinator.js";
import { launchProgress } from "../launch-progress.js";
import { setTurnStartLatencyReporter, type StartLatencyRecord } from "../turn-start-latency.js";
import {
  baseEntry,
  returnedHandle,
  provider,
  harness,
} from "./provider-execution-coordinator.fixture.js";

for (const mismatch of [null, "workAttemptId", "roomId", "supervisorEntryId", "supervisorExecutionGenerationId", "provider", "death", "continuation"] as const) {
  test(`failed acquisition terminal uses only its exact launch evidence: ${mismatch ?? "matching"}`, async () => {
    const port = provider();
    const original = new Error("Claude bootstrap_turn deadline");
    const connection = { kind: "claude_cli" as const, pid: 4444, processIdentity: "new-birth-4444" };
    port.spawn = async request => {
      const supplied = { ...request, ...(mismatch && ["workAttemptId", "roomId", "supervisorEntryId", "supervisorExecutionGenerationId"].includes(mismatch)
        ? { [mismatch]: "wrong-launch" } : {}) };
      const identity = providerAcquisitionIdentity(mismatch === "provider" ? "codex" : "claude-code", supplied,
        mismatch === "continuation" ? "wrong-continuation" : null);
      const receipt = { endedAt: "2026-08-26T00:00:03.000Z", exitCode: null, signal: "SIGTERM",
        terminalCause: "protocol_error" as const, providerContinuationId: "new-continuation",
        nativeRuntimeDeath: { ...connection, processIdentity: mismatch === "death" ? "wrong-birth" : connection.processIdentity } };
      retainProviderAcquisitionEvidence(original, identity, connection, receipt);
      // The transfer must retain the acquired identity, not later mutable objects.
      connection.pid = 5555;
      receipt.providerContinuationId = "later-mutation";
      throw original;
    };
    const runtime = harness({ provider: port, entry: { ...baseEntry(), provider: "claude-code", delivery_mode: "daemon_inbox" } });
    const format = runtime.options.terminalPayload;
    runtime.options.terminalPayload = (value, actor, expected) => {
      validatedNativeRuntimeDeath(value, expected);
      return format(value, actor, expected);
    };
    let releases = 0;
    runtime.options.durability.releaseTerminalExecutionFence = async () => { releases += 1; };
    await assert.rejects(runtime.coordinator.converge("agent-1"), mismatch ? /does not match/ : error => error === original);
    assert.equal(runtime.installed.length, 0);
    assert.equal(runtime.liveHandles.size, 0);
    assert.equal(runtime.terminalWrites.length, mismatch ? 0 : 1);
    assert.equal(releases, mismatch ? 0 : 1);
    if (!mismatch) {
      const saved = runtime.terminalWrites[0]!.terminal;
      assert.deepEqual(saved.native_runtime_death, { kind: "claude_cli", pid: 4444, processIdentity: "new-birth-4444" });
      assert.equal(saved.signal, "SIGTERM");
      assert.equal(saved.provider_continuation_id, "new-continuation");
      assert.equal(saved.terminal_cause, "protocol_error");
    }
  });
}

test("rehydration reminders share one failed native admission and retain its diagnostic", async () => {
  let started!: () => void;
  const launched = new Promise<void>(resolve => { started = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let launches = 0;
  const runtime = harness({ provider: provider({ spawn: async () => {
    launches++; started(); await gate; throw new Error("native bootstrap failed");
  } }) });
  runtime.options.recordSchedulerFailure = async () => {
    runtime.setEntry({ ...runtime.entry(), observed_state: "failed", condition: "coordination_blocked", last_error: "native bootstrap failed" });
  };
  runtime.coordinator.request("agent-1", "rehydration");
  await launched;
  for (let i = 0; i < 5; i++) runtime.coordinator.request("agent-1", "rehydration");
  const drained = runtime.coordinator.drainConvergence();
  release();
  await drained;
  assert.equal(launches, 1);
  assert.equal(runtime.executionGenerations.length, 1);
  assert.equal(runtime.entry().last_error, "native bootstrap failed");
  // Timestamp, projection and inbox progress are not new launch authority.
  runtime.setEntry({ ...runtime.entry(), updated_at: "2099-01-01T00:00:00.000Z" });
  runtime.options.inbox.cursor = async () => ({ agent_id: "agent-1", room_id: "room-1", last_observed_message_id: "999" });
  runtime.coordinator.request("agent-1", "rehydration");
  await runtime.coordinator.drainConvergence();
  assert.equal(launches, 1);
  assert.equal(runtime.entry().observed_state, "failed");
});

for (const change of ["configuration", "control", "grant", "expiry", "continuation", "daemon"] as const) {
  test(`rehydration preserves ${change} changed during failure projection`, async () => {
    let launches = 0;
    const runtime = harness({ provider: provider({ spawn: async () => { launches++; throw new Error("bootstrap failed"); } }) });
    let revision = 1;
    const readConfiguration = runtime.options.store.getAgentConfiguration;
    runtime.options.store.getAgentConfiguration = async id => ({ ...(await readConfiguration(id))!, config_revision: revision });
    let grant: InstalledHostGrant = {
      entryId: "agent-1", roomId: "room-1", agentKey: "agent-key", grantId: "grant-1", grantGeneration: 1,
      supervisorGrant: "secret", apiUrl: "https://example.test", daemonGeneration: 7, hostId: "host-1",
      installationId: "installation-1", ownerAccountId: "owner", scopeKey: "scope", expiresAt: "2099-01-01T00:00:00.000Z",
    };
    runtime.options.host.currentGrant = () => grant;
    let projecting!: () => void;
    const projected = new Promise<void>(resolve => { projecting = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    runtime.options.recordSchedulerFailure = async () => { projecting(); await gate; };
    runtime.coordinator.request("agent-1", "rehydration");
    await projected;
    if (change === "configuration") revision++;
    if (change === "control") runtime.bumpControlEpoch();
    if (change === "grant") grant = { ...grant, grantId: "grant-2" };
    if (change === "expiry") grant = { ...grant, expiresAt: "2099-02-01T00:00:00.000Z" };
    if (change === "daemon") runtime.options.authority.currentDaemonGeneration = () => 8;
    if (change === "continuation") runtime.setEntry({ ...runtime.entry(), provider_ref: {
      work_attempt_id: "attempt-1", execution_generation_id: runtime.executionGenerations[0]!.execution_generation_id, provider_continuation_id: "saved-conversation",
      provider_connection: returnedHandle.providerConnection,
    } });
    runtime.coordinator.request("agent-1", "rehydration");
    runtime.coordinator.request("agent-1", "rehydration");
    const drained = runtime.coordinator.drainConvergence();
    release();
    await drained;
    assert.equal(launches, 2, "exactly one follow-up uses the changed inputs");
    runtime.coordinator.request("agent-1", "rehydration");
    await runtime.coordinator.drainConvergence();
    assert.equal(launches, 2, "the new failed inputs are retained");
  });
}

for (const trigger of ["grant_replay", "room_pointer"] as const) {
  for (const delegationState of ["empty", "unchanged", "changed"] as const) {
    test(`${trigger} with ${delegationState} delegation inventory preserves failed-launch admission`, async () => {
      let launches = 0;
      const runtime = harness({ provider: provider({ spawn: async () => {
        launches++;
        throw new Error("native bootstrap failed");
      } }) });
      const grant: InstalledHostGrant = {
        entryId: "agent-1", roomId: "room-1", agentKey: "agent-key", grantId: "grant-1", grantGeneration: 1,
        supervisorGrant: "secret", apiUrl: "https://example.test", daemonGeneration: 7, hostId: "host-1",
        installationId: "installation-1", ownerAccountId: "owner", scopeKey: "owner", expiresAt: "2099-01-01T00:00:00.000Z",
      };
      runtime.options.host.currentGrant = () => grant;
      let revision = 1;
      const readConfiguration = runtime.options.store.getAgentConfiguration;
      runtime.options.store.getAgentConfiguration = async id => ({ ...(await readConfiguration(id))!, config_revision: revision });
      let wakes = 0, reconciliations = 0;
      const diagnostics: unknown[] = [];
      const delegations = new ExecutionDelegationCoordinator({
        entries: {
          getEntry: async () => runtime.entry(), listRoomEntries: async () => [runtime.entry()],
          listExecutionDelegationInstanceIds: async () => [], getExecutionApproval: async () => null,
          listExecutionDelegationsForApprovalPublication: async () => [], readExecutionApprovalProjection: async () => null,
        },
        authority: {
          currentHostGrant: () => grant, installHostGrant: async () => ({ status: "installed" as const }),
          syncExecutionDelegation: async () => { reconciliations++; return { changed: delegationState === "changed" }; },
          recordDelegatedApproval: async () => { throw new Error("unexpected approval"); },
          validateExecutionDelegation: async () => { throw new Error("unexpected delegation validation"); },
        },
        approvals: { admitDelegatable: async () => [], applyRecordedDecision: async () => {} },
        remote: { listExecutionDelegationIds: async () => ({ delegationInstanceIds: delegationState === "empty" ? [] : ["delegation-1"], nextCursor: null }) },
        requestConvergence: (id, kind) => { wakes++; runtime.coordinator.request(id, kind); },
        diagnostic: (_domain, _id, error) => { diagnostics.push(error); },
      });
      async function reconcile() {
        const previousWakes = wakes;
        if (trigger === "grant_replay") await delegations.installHostGrant({ entry_id: "agent-1" } as never);
        else delegations.requestRoom("room-1");
        for (let i = 0; i < 20 && wakes === previousWakes; i++) await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(wakes, previousWakes + 1);
        await runtime.coordinator.drainConvergence();
      }
      try {
        runtime.coordinator.request("agent-1", "rehydration");
        await runtime.coordinator.drainConvergence();
        assert.equal(launches, 1);
        await reconcile();
        assert.deepEqual(diagnostics, []);
        assert.equal(reconciliations, delegationState === "empty" ? 0 : 1);
        assert.equal(launches, delegationState === "changed" ? 2 : 1, "an unchanged inventory is not new launch authority");
        if (delegationState !== "changed") {
          revision++;
          await reconcile();
          assert.equal(launches, 2, "changed launch inputs remain eligible through an unchanged inventory reminder");
          await reconcile();
          assert.equal(launches, 2, "unchanged failed inputs remain suppressed after that change");
        }
      } finally {
        await delegations.fenceAndDrain();
      }
    });
  }
}

test("owned convergence and the existing single recovery timer bypass reminder suppression", async () => {
  let launches = 0;
  const runtime = harness({ provider: provider({ spawn: async () => { launches++; throw new Error("bootstrap failed"); } }) });
  const timers: Array<() => void> = [];
  const coordinator = new ProviderExecutionCoordinator({ ...runtime.options,
    setTimeout: ((callback: () => void) => { timers.push(callback); return { unref() {} }; }) as unknown as typeof setTimeout,
  });
  coordinator.request("agent-1", "rehydration");
  await coordinator.drainConvergence();
  coordinator.request("agent-1");
  await coordinator.drainConvergence();
  assert.equal(launches, 2);
  coordinator.scheduleRecovery("agent-1", 100);
  coordinator.scheduleRecovery("agent-1", 100);
  assert.equal(timers.length, 1);
  timers[0]!();
  await coordinator.drainConvergence();
  assert.equal(launches, 3);
});

test("reminders before inbox admission and grant refresh do not poison launch identity", async () => {
  let launches = 0;
  const runtime = harness({ entry: { ...baseEntry(), delivery_mode: "daemon_inbox" },
    provider: provider({ spawn: async () => { launches++; throw new Error("bootstrap failed"); } }),
  });
  runtime.options.inbox.cursor = async () => null;
  runtime.coordinator.request("agent-1", "rehydration");
  await runtime.coordinator.drainConvergence();
  assert.equal(launches, 0);
  runtime.options.inbox.cursor = async () => ({ agent_id: "agent-1", room_id: "room-1", last_observed_message_id: "5" });
  runtime.options.host.requiresGrant = () => true;
  let grant: InstalledHostGrant | null = null;
  runtime.options.host.currentGrant = () => grant;
  runtime.coordinator.request("agent-1", "rehydration");
  await runtime.coordinator.drainConvergence();
  assert.equal(launches, 0);
  grant = { entryId: "agent-1", roomId: "room-1", agentKey: "agent", grantId: "old", grantGeneration: 1,
    supervisorGrant: "secret", apiUrl: "https://example.test", daemonGeneration: 7, hostId: "host", installationId: "installation",
    ownerAccountId: "owner", scopeKey: "scope", expiresAt: "2099-01-01T00:00:00.000Z" };
  runtime.options.host.ensureGrantFresh = async () => { grant = { ...grant!, grantId: "renewed" }; return grant; };
  runtime.options.host.mintAuthorization = async () => ({ agentSessionId: "session-1", bearer: "secret", bearerId: "bearer-1",
    expiresAt: grant!.expiresAt, apiUrl: grant!.apiUrl, authority: { entryId: "agent-1", roomId: "room-1", workAttemptId: "attempt-1", grant: grant! } });
  runtime.options.host.recordMintedSession = async (_entry, id, minted) => ({ ...minted, executionGenerationId: id });
  runtime.coordinator.request("agent-1", "rehydration");
  await runtime.coordinator.drainConvergence();
  runtime.coordinator.request("agent-1", "rehydration");
  await runtime.coordinator.drainConvergence();
  assert.equal(launches, 1, "the actual renewed grant is the failure identity");
});

test("failed admission retains the Open Model credential actually consumed before a late replacement", async () => {
  const consumed: Array<string | null | undefined> = [];
  const runtime = harness({ entry: { ...baseEntry(), provider: "open-model" }, provider: provider({ spawn: async input => {
    consumed.push(input.providerCredential?.apiKey); throw new Error("bootstrap failed");
  } }) });
  let credential = { entryId: "agent-1", apiKey: "old-key", baseUrl: "https://models.example.test/v1", model: "test-model", daemonGeneration: 7 };
  runtime.options.host.currentOpenModelCredential = () => credential;
  const startGeneration = runtime.options.durability.startGeneration;
  runtime.options.durability.startGeneration = async (...args) => {
    const execution = await startGeneration(...args);
    credential = { ...credential, apiKey: "new-key" };
    return execution;
  };
  runtime.coordinator.request("agent-1", "rehydration");
  await runtime.coordinator.drainConvergence();
  runtime.coordinator.request("agent-1", "rehydration");
  await runtime.coordinator.drainConvergence();
  assert.deepEqual(consumed, ["old-key", "new-key"]);
  runtime.coordinator.request("agent-1", "rehydration");
  await runtime.coordinator.drainConvergence();
  assert.equal(consumed.length, 2);
});

test("failed admission uses the work attempt created inside convergence", async () => {
  let launches = 0, provisions = 0;
  const runtime = harness({ entry: { ...baseEntry(), workspace_path: null, work_attempt_id: null },
    provider: provider({ spawn: async () => { launches++; throw new Error("bootstrap failed"); } }),
  });
  runtime.options.workspace.ephemeral.provision = async () => { provisions++; return { path: "/tmp/work" } as never; };
  runtime.options.durability.createAttempt = async () => runtime.options.durability.getAttempt("attempt-1");
  runtime.coordinator.request("agent-1", "rehydration");
  await runtime.coordinator.drainConvergence();
  runtime.coordinator.request("agent-1", "rehydration");
  await runtime.coordinator.drainConvergence();
  assert.equal(runtime.entry().work_attempt_id, "attempt-1");
  assert.equal(provisions, 1);
  assert.equal(launches, 1);
});

test("rejected serialization releases pending reminder demand without caching a launch failure", async () => {
  let launches = 0;
  const runtime = harness({ provider: provider({ spawn: async () => { launches++; throw new Error("bootstrap failed"); } }) });
  const serialize = runtime.options.concurrency.serializeEntry;
  runtime.options.concurrency.serializeEntry = async () => { throw new Error("entry lane unavailable"); };
  runtime.coordinator.request("agent-1", "rehydration");
  await runtime.coordinator.drainConvergence();
  assert.equal(launches, 0);
  runtime.options.concurrency.serializeEntry = serialize;
  runtime.coordinator.request("agent-1", "rehydration");
  await runtime.coordinator.drainConvergence();
  assert.equal(launches, 1);
});

test("healthy reminders still settle approvals, refresh runtime and start delivery", async () => {
  const runtime = harness({ entry: { ...baseEntry(), delivery_mode: "daemon_inbox" } });
  let settled = 0, refreshed = 0, deliveries = 0;
  runtime.options.settleRuntimeApprovals = async () => { settled++; };
  runtime.options.refreshManagedRuntime = async () => { refreshed++; };
  runtime.options.delivery.start = async () => { deliveries++; };
  runtime.coordinator.request("agent-1", "rehydration");
  await runtime.coordinator.drainConvergence();
  const before = { settled, refreshed, deliveries };
  runtime.coordinator.request("agent-1", "rehydration");
  await runtime.coordinator.drainConvergence();
  assert.equal(runtime.executionGenerations.length, 1);
  assert.ok(settled > before.settled);
  assert.ok(refreshed > before.refreshed);
  assert.ok(deliveries > before.deliveries);
});

test("handoff drains queued reminders without a successor admission", async () => {
  let launches = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const launched = new Promise<void>(resolve => { started = resolve; });
  const runtime = harness({ provider: provider({ spawn: async () => { launches++; started(); await gate; throw new Error("bootstrap failed"); } }) });
  runtime.coordinator.request("agent-1", "rehydration");
  await launched;
  runtime.coordinator.request("agent-1", "rehydration");
  runtime.setHandoff(true);
  release();
  await runtime.coordinator.drainConvergence();
  assert.equal(launches, 1);
  runtime.coordinator.detachConvergence();
});

test("a cold launch waits for a daemon-wide launch slot and rechecks its authority once admitted", async () => {
  for (const outcome of ["launched", "stopped while queued"] as const) {
    let launches = 0;
    let admit!: () => void;
    let released = false;
    const acquired: string[] = [];
    const heldDuringLaunch: boolean[] = [];
    const heldDuringInstall: boolean[] = [];
    const runtime = harness({ provider: provider({ spawn: async () => {
      launches++;
      heldDuringLaunch.push(!released);
      return returnedHandle;
    } }) });
    const install = runtime.options.streams.install;
    runtime.options.streams.install = async (...args) => { heldDuringInstall.push(!released); return install(...args); };
    const coordinator = new ProviderExecutionCoordinator({
      ...runtime.options,
      pacing: {
        acquire: async (lane, entryId) => {
          acquired.push(`${lane}:${entryId}`);
          await new Promise<void>((resolve) => { admit = resolve; });
          return () => { released = true; };
        },
        run: async () => { throw new Error("launches pace through acquire"); },
      },
    });
    const converging = coordinator.converge("agent-1");
    for (let turn = 0; turn < 20 && !acquired.length; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(acquired, ["launch:agent-1"], outcome);
    assert.equal(launches, 0, `${outcome}: nothing starts while queued`);
    if (outcome === "stopped while queued") runtime.bumpControlEpoch();
    admit();
    await converging;
    assert.equal(launches, outcome === "launched" ? 1 : 0, outcome);
    assert.equal(runtime.installed.length, outcome === "launched" ? 1 : 0, outcome);
    assert.equal(runtime.executionGenerations.at(-1)?.terminal ? "terminal" : "live",
      outcome === "launched" ? "live" : "terminal", `${outcome}: an unlaunched generation is closed`);
    assert.equal(released, true, `${outcome}: the slot is returned`);
    if (outcome === "launched") {
      assert.deepEqual(heldDuringLaunch, [true], "the slot covers the cold launch itself");
      assert.deepEqual(heldDuringInstall, [false], "and is returned before the post-launch binding work");
    }
  }
});

test("a provider whose process is up returns its launch slot before its remote bootstrap turn finishes", async () => {
  let released = false;
  let releasedOnNativeStart: boolean | null = null;
  let finishBootstrap: (() => void) | null = null;
  const runtime = harness({ provider: provider({ spawn: async (request) => {
    request.onNativeStarted?.();
    releasedOnNativeStart = released;
    await new Promise<void>((resolve) => { finishBootstrap = resolve; });
    return returnedHandle;
  } }) });
  const coordinator = new ProviderExecutionCoordinator({
    ...runtime.options,
    pacing: {
      acquire: async () => () => { released = true; },
      run: async () => { throw new Error("launches pace through acquire"); },
    },
  });
  const converging = coordinator.converge("agent-1");
  for (let turn = 0; turn < 50 && !finishBootstrap; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(releasedOnNativeStart, true, "the next agent can launch while this one waits on its model");
  finishBootstrap!();
  await converging;
  assert.equal(runtime.installed.length, 1);
});

test("a completed launch reports its start-up phases, split at the native ready signal; a stopped one reports nothing", async () => {
  const records: StartLatencyRecord[] = [];
  setTurnStartLatencyReporter(record => { records.push(record); });
  try {
    for (const nativeSignal of [true, false]) {
      records.length = 0;
      const runtime = harness({ provider: provider({ spawn: async (request) => {
        if (nativeSignal) request.onNativeStarted?.();
        return returnedHandle;
      } }) });
      await runtime.coordinator.converge("agent-1");
      assert.equal(runtime.installed.length, 1);
      assert.deepEqual(records.map(record => [record.event, record.sample.provider, "launch" in record.sample ? record.sample.launch : null,
        Object.keys(record.sample.phases_ms)]), [["provider_launch_latency", "codex", "fresh",
        ["prepare", "runtime_verify", "slot_wait", "admission", "process", ...(nativeSignal ? ["bootstrap"] : []), "install"]]]);
    }

    records.length = 0;
    let admit: (() => void) | null = null;
    const runtime = harness({ provider: provider({ spawn: async () => returnedHandle }) });
    const coordinator = new ProviderExecutionCoordinator({
      ...runtime.options,
      pacing: {
        acquire: async () => { await new Promise<void>((resolve) => { admit = resolve; }); return () => {}; },
        run: async () => { throw new Error("launches pace through acquire"); },
      },
    });
    const converging = coordinator.converge("agent-1");
    for (let turn = 0; turn < 20 && !admit; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    runtime.bumpControlEpoch();
    admit!();
    await converging;
    assert.deepEqual(records, []);
  } finally {
    setTurnStartLatencyReporter(null);
  }
});

test("live launch progress follows the launch phases, records a failure kind, and forgets a launch that stopped early", async () => {
  for (const nativeSignal of [true, false]) {
    let notified = 0;
    const seen: Array<string | null> = [];
    const runtime = harness({ provider: provider({ spawn: async (request) => {
      seen.push(launchProgress.view("agent-1")?.current ?? null);
      if (nativeSignal) {
        request.onNativeStarted?.();
        seen.push(launchProgress.view("agent-1")?.current ?? null);
      }
      return returnedHandle;
    } }) });
    const coordinator = new ProviderExecutionCoordinator({ ...runtime.options, notifyProgressChanged: () => { notified += 1; } });
    await coordinator.converge("agent-1");
    const view = launchProgress.view("agent-1")!;
    assert.deepEqual(seen, nativeSignal ? ["process", "bootstrap"] : ["process"]);
    assert.equal(view.state, "launched");
    assert.equal(view.current, null);
    assert.deepEqual(view.phases.map((phase) => phase.phase),
      ["prepare", "runtime_verify", "slot_wait", "admission", "process", ...(nativeSignal ? ["bootstrap"] : []), "install"]);
    assert.ok(view.phases.every((phase) => typeof phase.ms === "number"));
    assert.ok(notified >= view.phases.length, "each phase change wakes the state watch");
  }

  const failing = harness({ provider: provider({ spawn: async () => {
    throw Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" });
  } }) });
  await assert.rejects(failing.coordinator.converge("agent-1"));
  const failed = launchProgress.view("agent-1")!;
  assert.equal(failed.state, "failed");
  assert.deepEqual(failed.failure, { phase: "process", action: "install" });
  assert.equal(JSON.stringify(failed).includes("ENOENT"), false, "no error text leaves the daemon");

  let recorded = 0;
  const unbound = harness({ provider: provider({ spawn: async () => returnedHandle }) });
  unbound.options.streams.install = async () => { throw new Error("stream install failed"); };
  unbound.options.host.recordBindingRecoveryFailure = async () => { recorded += 1; };
  await new ProviderExecutionCoordinator(unbound.options).converge("agent-1");
  assert.equal(recorded, 1, "the saved process's failure is recorded, not thrown");
  assert.deepEqual(launchProgress.view("agent-1")!.failure, { phase: "install", action: "retry" },
    "a launch that ends without a throw still ends its start-up row");

  let admit: (() => void) | null = null;
  const stopped = harness({ provider: provider({ spawn: async () => returnedHandle }) });
  const coordinator = new ProviderExecutionCoordinator({
    ...stopped.options,
    pacing: {
      acquire: async () => { await new Promise<void>((resolve) => { admit = resolve; }); return () => {}; },
      run: async () => { throw new Error("launches pace through acquire"); },
    },
  });
  const converging = coordinator.converge("agent-1");
  for (let turn = 0; turn < 20 && !admit; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(launchProgress.view("agent-1")?.current, "slot_wait");
  stopped.bumpControlEpoch();
  admit!();
  await converging;
  assert.equal(launchProgress.view("agent-1"), null, "a launch that never ran leaves the manifest to tell the rest");
});

test("a launch waits for the daemon's runtime verification before it takes a launch slot, and a failed verification ends it there", async (t) => {
  let finishVerification: (() => void) | null = null;
  let verifications = 0;
  const acquired: string[] = [];
  const seen: Array<string | null> = [];
  const runtime = harness({ provider: provider({
    verifyBundledRuntime: () => {
      verifications += 1;
      seen.push(launchProgress.view("agent-1")?.current ?? null);
      return new Promise<void>((resolve) => { finishVerification = resolve; });
    },
    spawn: async () => returnedHandle,
  }) });
  const coordinator = new ProviderExecutionCoordinator({
    ...runtime.options,
    pacing: {
      acquire: async (lane, entryId) => { acquired.push(`${lane}:${entryId}`); return () => {}; },
      run: async () => { throw new Error("launches pace through acquire"); },
    },
  });
  const converging = coordinator.converge("agent-1");
  for (let turn = 0; turn < 50 && !finishVerification; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(verifications, 1);
  assert.deepEqual(seen, ["runtime_verify"], "the wait is reported as its own phase");
  assert.deepEqual(acquired, [], "no launch slot is held while the launch waits");
  finishVerification!();
  await converging;
  assert.equal(runtime.installed.length, 1);
  assert.deepEqual(acquired, ["launch:agent-1"]);
  assert.deepEqual(launchProgress.view("agent-1")!.phases.map((phase) => phase.phase),
    ["prepare", "runtime_verify", "slot_wait", "admission", "process", "install"]);

  const failing = harness({ provider: provider({
    verifyBundledRuntime: async () => {
      throw new Error("The bundled LetAgents MCP runtime failed its complete tree integrity check (expected a, found b).");
    },
    spawn: async () => { throw new Error("a failed verification never reaches spawn"); },
  }) });
  await assert.rejects(failing.coordinator.converge("agent-1"), /complete tree integrity check/);
  const failed = launchProgress.view("agent-1")!;
  assert.equal(failed.state, "failed");
  assert.deepEqual(failed.failure, { phase: "runtime_verify", action: "retry" });
  assert.equal(failing.installed.length, 0);

  const legacy = harness({ provider: provider({ spawn: async () => returnedHandle }) });
  await legacy.coordinator.converge("agent-1");
  assert.equal(legacy.installed.length, 1, "a port without the check launches as before");

  // The bound is a setTimeout on the event loop's monotonic clock, but the
  // phase is measured with Date.now(). On Windows runners the two clocks
  // disagree by a few ms, so with real timers the phase sometimes read
  // under 50 although the launch did wait for the bound. One mocked clock
  // drives both, so the wait is proven exactly: held at 49 ms, released at 50.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  let stalledCheckStarted = false;
  const stalled = harness({ provider: provider({
    verifyBundledRuntime: () => { stalledCheckStarted = true; return new Promise<void>(() => {}); },
    spawn: async () => returnedHandle,
  }) });
  let stalledLaunchEnded = false;
  const stalledLaunch = new ProviderExecutionCoordinator({ ...stalled.options, runtimeVerifyWaitMs: 50 })
    .converge("agent-1").finally(() => { stalledLaunchEnded = true; });
  // The bound's timer is armed in the same synchronous step that starts the check.
  for (let turn = 0; turn < 50 && !stalledCheckStarted; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(stalledCheckStarted);
  t.mock.timers.tick(49);
  for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stalledLaunchEnded, false, "the launch is still held before the bound");
  assert.equal(stalled.installed.length, 0);
  assert.equal(launchProgress.view("agent-1")!.current, "runtime_verify");
  t.mock.timers.tick(1);
  await stalledLaunch;
  assert.equal(stalled.installed.length, 1, "a check that never answers holds a launch only for the bound");
  const bounded = launchProgress.view("agent-1")!;
  assert.equal(bounded.state, "launched");
  assert.equal(bounded.phases.find((phase) => phase.phase === "runtime_verify")?.ms, 50);
});
