import "../../electron/__tests__/isolated-home.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CONVERGENCE_CONFLICT_RETRY_LIMIT,
  ConvergenceConflictExhaustedError,
  ProviderExecutionCoordinator,
  type ProviderExecutionCoordinatorOptions,
} from "../provider-execution-coordinator.js";
import { ManifestConflictError, ManifestStore } from "../manifest-store.js";
import { ManifestTransitionCoordinator } from "../manifest-transition-coordinator.js";
import { ProviderSchedulerFailureCoordinator } from "../provider-scheduler-failure-coordinator.js";
import { DaemonFenceLostError } from "../singleton.js";
import type { ProviderActionHandle, ProviderActionPort } from "../provider-action-port.js";
import type { DaemonManifestEntry, ExecutionTerminalPayload } from "../types.js";
import { launchProgress } from "../launch-progress.js";
import { EntryConcurrencyGate } from "../entry-concurrency-gate.js";
import { ProviderStopError } from "../daemon-error-policy.js";
import {
  baseEntry,
  returnedHandle,
  terminal,
  provider,
  harness,
} from "./provider-execution-coordinator.fixture.js";

async function realSqliteSchedulerHarness(input: {
  entry?: DaemonManifestEntry;
  provider?: ProviderActionPort;
  assertCurrent?: () => Promise<void>;
  onBeforeTransition?: (attempt: number) => Promise<void>;
  onDeliveryStop?: (entryId: string) => void;
  refreshManagedRuntime?: ProviderExecutionCoordinatorOptions["refreshManagedRuntime"];
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "letagents-pec-cas-"));
  const store = new ManifestStore(join(dir, "manifest.sqlite"));
  await store.initialize();
  const initialEntry = input.entry ?? baseEntry();
  launchProgress.begin(initialEntry.id);
  launchProgress.settle(initialEntry.id);
  await store.createEntry(initialEntry);
  const workAttemptId = initialEntry.work_attempt_id ?? "attempt-1";
  store.database!.prepare(`
    INSERT INTO work_attempts (
      work_attempt_id, task_id, lease_id, current_lease_epoch, workspace_path,
      workspace_repo, workspace_remote_url, workspace_resolved_revision, workspace_bare_path,
      state, created_at, concluded_at, conclusion_cause, postmortem_diff
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)
  `).run(
    workAttemptId,
    initialEntry.id,
    "lease-1",
    1,
    initialEntry.workspace_path,
    "repo",
    "https://example.test/repo.git",
    "a".repeat(40),
    "/tmp/repo.git",
    "active",
    "2026-08-26T00:00:00.000Z",
  );
  const liveHandles = new Map<string, ProviderActionHandle>();
  const executionGenerations: Array<{
    execution_generation_id: string;
    work_attempt_id: string;
    started_at: string;
    actor: string;
    generation: number;
    terminal: ExecutionTerminalPayload | null;
  }> = [];
  const auditEvents: Array<{ from: string; to: string; cause: string; generation: number }> = [];
  const schedulerFailures: unknown[] = [];
  const scheduledRecoveryDelays: number[] = [];
  let mutationChain: Promise<unknown> = Promise.resolve();
  let entryChain: Promise<unknown> = Promise.resolve();
  const serializeMutation = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = mutationChain.catch(() => undefined).then(operation);
    mutationChain = run;
    return run;
  };
  const serializeEntry = <T>(_entryId: string, operation: () => Promise<T>): Promise<T> => {
    const run = entryChain.catch(() => undefined).then(operation);
    entryChain = run;
    return run;
  };
  const assertCurrent = input.assertCurrent ?? (async () => {});
  const transitions = new ManifestTransitionCoordinator({
    store,
    authority: {
      assertCurrent,
      serializeMutation,
      serializeCommit: async (operation) => operation(),
      fenceCommit: async (commit) => commit(),
    },
    audit: {
      append: async (event) => {
        auditEvents.push({ from: event.from, to: event.to, cause: event.cause, generation: event.generation });
      },
    },
    nowMs: () => 1_000,
  });
  let transitionCalls = 0;
  let coordinator!: ProviderExecutionCoordinator;
  const failures = new ProviderSchedulerFailureCoordinator({
    nativeHeartbeatIntervalMs: 1_000,
    currentDaemonGeneration: () => 7,
    nowMs: () => 1_000,
    serializeEntry,
    serializeManifest: serializeMutation,
    manifest: {
      load: () => store.load(),
      updateEntry: (entryId, update) => transitions.updateEntry(entryId, update),
    },
    transitionOnce: (entryId, to, condition, cause, actor, reconciliation, notice, terminalPayload) =>
      transitions.transitionOnce(entryId, to, condition, cause, actor, reconciliation, notice, terminalPayload),
    audit: {
      append: async (event) => {
        auditEvents.push({ from: event.from, to: event.to, cause: event.cause, generation: event.generation });
      },
    },
    scheduleRecovery: (_entryId, delayMs) => { scheduledRecoveryDelays.push(delayMs); },
  });
  const port = input.provider ?? provider();
  const options: ProviderExecutionCoordinatorOptions = {
    ...(input.refreshManagedRuntime ? { refreshManagedRuntime: input.refreshManagedRuntime } : {}),
    settleRuntimeApprovals: async () => {},
    provider: port,
    store,
    durability: {
      getAttempt: async () => ({
        work_attempt_id: initialEntry.work_attempt_id ?? "attempt-1",
        workspace_path: initialEntry.workspace_path,
        workspace_identity: {
          repo: "repo",
          remote_url: "https://example.test/repo.git",
          resolved_revision: "a".repeat(40),
          bare_path: "/tmp/repo.git",
        },
        execution_generations: executionGenerations,
        checkpoints: [],
      }) as never,
      createAttempt: async () => { throw new Error("existing attempt must be reused"); },
      startGeneration: async (attemptId, actor, generation) => {
        const execution = {
          execution_generation_id: `generation-${generation}`,
          work_attempt_id: attemptId,
          started_at: "2026-08-26T00:00:01.000Z",
          actor,
          generation,
          terminal: null,
        };
        store.database!.prepare(
          "INSERT INTO work_attempt_executions VALUES (?, ?, ?, ?, ?, NULL)",
        ).run(
          execution.execution_generation_id,
          execution.work_attempt_id,
          execution.started_at,
          execution.actor,
          execution.generation,
        );
        executionGenerations.push(execution);
        return execution;
      },
      recordTerminal: async () => ({}) as never,
      releaseTerminalExecutionFence: async () => {},
      recoverExecutionFence: async () => {},
      checkpoint: async () => ({}) as never,
    },
    bindings: {
      get: async () => null,
      credentialFor: async () => null,
      supervisedWorkerSession: async () => null, openExecutionWithoutBinding: async () => null,
    },
    streams: {
      liveHandles,
      get: (entryId) => liveHandles.get(entryId),
      currentInstallation: () => undefined,
      remove: () => false,
      install: async (entryId, current) => { liveHandles.set(entryId, current); },
      fenceTerminalOnce: async (current, actionId) => { await port.stop(current, { actionId }); },
    },
    authority: {
      isHandoffScheduled: () => false,
      currentDaemonGeneration: () => 7,
      assertCurrent,
      ownsDaemonGeneration: async (generation) => generation === 7,
      fenceCommit: async (commit) => commit(),
      serializeManifestMutation: serializeMutation,
      serializeManifestCommit: async (operation) => operation(),
    },
    concurrency: {
      currentControlEpoch: () => 0,
      serializeEntry,
    },
    updateManifestEntry: (entryId, update) => transitions.updateEntry(entryId, update),
    transition: async (entryId, to, condition, cause, actor, reconciliation, expectedVersion) => {
      transitionCalls += 1;
      await input.onBeforeTransition?.(transitionCalls);
      await transitions.transition(entryId, to, condition, cause, actor, reconciliation, expectedVersion);
    },
    terminalPayload: (value, actor) => ({
      ...(value.nativeRuntimeDeath ? { native_runtime_death: value.nativeRuntimeDeath } : {}),
      ended_at: value.endedAt,
      exit_code: value.exitCode,
      signal: value.signal,
      stdio_archive_ref: null,
      stdio_tail: "",
      terminal_cause: value.terminalCause,
      actor,
      generation: 7,
      provider_continuation_id: value.providerContinuationId,
    }),
    observeProviderExit: async () => {},
    completeTurnControlForRuntimeRecovery: async (current) => current,
    delivery: {
      stop: async (entryId) => { input.onDeliveryStop?.(entryId); },
      start: async () => {},
    },
    inbox: {
      head: async () => null,
      cursor: async () => ({ agent_id: initialEntry.id, room_id: initialEntry.room_id, last_observed_message_id: "1" }),
    },
    host: {
      requiresGrant: () => false,
      currentGrant: () => null,
      ensureGrantFresh: async () => null,
      mintAuthorization: async () => null,
      recordMintedSession: async () => null,
      mintSession: async () => null,
      bindMintedSession: async () => {},
      awaitsBindingConfirmation: () => false,
      confirmExactBinding: async () => {},
      bearerNeedsRotation: async () => false,
      blockExpiredAuthority: async () => {},
      currentOpenModelCredential: () => null,
      recordBindingRecoveryFailure: async () => {},
      clearSuccessfulRecovery: () => {},
    },
    workspace: {
      ephemeral: {
        provision: async () => { throw new Error("unused"); },
        ensureRepository: async () => "present" as const,
      },
      git: { provision: async () => { throw new Error("unused"); } },
      gitCommand: async () => "",
    },
    socketPath: "/tmp/daemon.sock",
    autoConverge: true,
    nowMs: () => 1_000,
    recordSchedulerFailure: async (entryId, error, actor) => {
      schedulerFailures.push(error);
      await failures.record(entryId, error, actor);
    },
    setTimeout: ((fn: () => void, delay?: number) => {
      scheduledRecoveryDelays.push(delay ?? 0);
      return { unref() {}, fn } as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeout: (() => {}) as typeof clearTimeout,
  };
  coordinator = new ProviderExecutionCoordinator(options);
  return {
    coordinator,
    store,
    transitions,
    liveHandles,
    executionGenerations,
    auditEvents,
    schedulerFailures,
    scheduledRecoveryDelays,
    transitionCalls: () => transitionCalls,
    cleanup: async () => {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("request() recovers from a real concurrent manifest write on the running path without coordination_blocked or stale commands", async (t) => {
  await t.test("benign concurrent write retries cleanly and spawns once", async () => {
    let spawns = 0;
    let injectedConcurrentWrite = false;
    let env!: Awaited<ReturnType<typeof realSqliteSchedulerHarness>>;
    env = await realSqliteSchedulerHarness({
      provider: provider({
        spawn: async () => {
          spawns += 1;
          return returnedHandle;
        },
      }),
      onBeforeTransition: async () => {
        if (injectedConcurrentWrite) return;
        injectedConcurrentWrite = true;
        // Real concurrent SQLite write outside serializeEntry, matching e.g. ProviderStreamCoordinator.
        await env.transitions.updateEntry("agent-1", (current) => ({
          ...current,
          display_name: "Agent Updated Concurrently",
        }));
      },
    });
    try {
      env.coordinator.request("agent-1");
      await env.coordinator.drainConvergence();

      assert.equal(injectedConcurrentWrite, true);
      assert.equal(env.transitionCalls(), 3, "expected 1 conflicted starting transition, 1 retry starting transition, and 1 post-launch working transition");
      assert.equal(env.schedulerFailures.length, 0, "concurrent conflict must not record a scheduler failure");
      assert.equal(spawns, 1, "conflicted stale pass must not spawn; automatic retry spawns once");
      const final = await env.store.getEntry("agent-1");
      assert.equal(final?.display_name, "Agent Updated Concurrently");
      assert.equal(final?.observed_state, "working");
      assert.equal(final?.condition, "none");
      assert.equal(final?.last_error ?? null, null);
      assert.equal(env.auditEvents.some((event) => /coordination_blocked|convergence scheduler failure/i.test(event.cause)), false);
      const progress = launchProgress.view("agent-1");
      assert.equal(progress?.state, "launched", "retryable conflict must not leave launchProgress failed");
      assert.equal(progress?.attempt, 1, "retryable conflict must not inflate launch attempt counter");
      assert.equal(progress?.failure, null);
    } finally {
      await env.cleanup();
    }
  });

  await t.test("concurrent flip to stopped rejects stale starting transition and converges to stopped with 0 spawns", async () => {
    let abortedSpawns = 0;
    let flippedToStopped = false;
    let flippedEnv!: Awaited<ReturnType<typeof realSqliteSchedulerHarness>>;
    flippedEnv = await realSqliteSchedulerHarness({
      provider: provider({
        spawn: async () => {
          abortedSpawns += 1;
          return returnedHandle;
        },
      }),
      onBeforeTransition: async () => {
        if (flippedToStopped) return;
        flippedToStopped = true;
        await flippedEnv.transitions.updateEntry("agent-1", (current) => ({
          ...current,
          desired_state: "stopped",
        }));
      },
    });
    try {
      flippedEnv.coordinator.request("agent-1");
      await flippedEnv.coordinator.drainConvergence();

      assert.equal(flippedToStopped, true);
      assert.equal(abortedSpawns, 0, "stale running pass must not spawn after concurrent stop");
      assert.equal(flippedEnv.schedulerFailures.length, 0);
      assert.equal(flippedEnv.auditEvents.some((event) => event.to === "starting"), false, "rejected starting transition must never be committed or audited");
      assert.equal(launchProgress.view("agent-1"), null, "aborted running pass flipped to stopped must not leave a failed launchProgress entry");
      const final = await flippedEnv.store.getEntry("agent-1");
      assert.equal(final?.desired_state, "stopped");
      assert.equal(final?.observed_state, "stopped");
      assert.equal(final?.condition, "none");
    } finally {
      await flippedEnv.cleanup();
    }
  });
});

test("request() recovers from a real concurrent manifest write on the stopped path without ProviderStopError or stale stop calls", async (t) => {
  await t.test("benign concurrent write while stopping retries cleanly and stops once", async () => {
    let stops = 0;
    let injected = false;
    let stoppedEnv!: Awaited<ReturnType<typeof realSqliteSchedulerHarness>>;
    stoppedEnv = await realSqliteSchedulerHarness({
      entry: { ...baseEntry(), desired_state: "stopped", observed_state: "working" },
      provider: provider({
        stop: async (current) => {
          stops += 1;
          return terminal(current);
        },
      }),
      onBeforeTransition: async () => {
        if (injected) return;
        injected = true;
        await stoppedEnv.transitions.updateEntry("agent-1", (current) => ({
          ...current,
          display_name: "Concurrent Write While Stopping",
        }));
      },
    });
    try {
      stoppedEnv.liveHandles.set("agent-1", returnedHandle);
      stoppedEnv.coordinator.request("agent-1");
      await stoppedEnv.coordinator.drainConvergence();

      assert.equal(injected, true);
      assert.equal(stoppedEnv.transitionCalls(), 2, "expected 1 conflicted stopping transition plus 1 retry stopping transition");
      assert.equal(stoppedEnv.schedulerFailures.length, 0, "stopped-path conflict must not become ProviderStopError");
      assert.equal(stops, 1, "stale pass must not call provider.stop; retry stops once");
      const final = await stoppedEnv.store.getEntry("agent-1");
      assert.equal(final?.observed_state, "stopping");
      assert.equal(final?.condition, "none");
    } finally {
      await stoppedEnv.cleanup();
    }
  });

  await t.test("concurrent flip back to running aborts stale stop with 0 provider.stop calls", async () => {
    let abortedStops = 0;
    let flippedToRunning = false;
    let flippedEnv!: Awaited<ReturnType<typeof realSqliteSchedulerHarness>>;
    flippedEnv = await realSqliteSchedulerHarness({
      entry: { ...baseEntry(), desired_state: "stopped", observed_state: "working" },
      provider: provider({
        stop: async (current) => {
          abortedStops += 1;
          return terminal(current);
        },
      }),
      onBeforeTransition: async () => {
        if (flippedToRunning) return;
        flippedToRunning = true;
        await flippedEnv.transitions.updateEntry("agent-1", (current) => ({
          ...current,
          desired_state: "running",
        }));
      },
    });
    try {
      flippedEnv.liveHandles.set("agent-1", returnedHandle);
      flippedEnv.coordinator.request("agent-1");
      await flippedEnv.coordinator.drainConvergence();

      assert.equal(flippedToRunning, true);
      assert.equal(abortedStops, 0, "stale stop must abort without calling provider.stop when desired_state flipped to running");
      assert.equal(flippedEnv.schedulerFailures.length, 0);
      const final = await flippedEnv.store.getEntry("agent-1");
      assert.equal(final?.desired_state, "running");
      assert.equal(final?.observed_state, "working");
      assert.equal(final?.condition, "none");
    } finally {
      await flippedEnv.cleanup();
    }
  });
});

test("retireUnprovenPredecessor re-reads the entry version after provider.stopRef writes before failing", async () => {
  let stopRefCalls = 0;
  let env!: Awaited<ReturnType<typeof realSqliteSchedulerHarness>>;
  env = await realSqliteSchedulerHarness({
    entry: {
      ...baseEntry(),
      desired_state: "running",
      observed_state: "failed",
      provider_ref: {
        work_attempt_id: "attempt-1",
        execution_generation_id: "generation-1",
        provider_continuation_id: "continuation-1",
        provider_connection: {
          kind: "codex_app_server",
          url: "http://127.0.0.1:4242",
          pid: 4242,
          processIdentity: "birth-4242",
        },
      },
    },
    provider: provider({
      capabilities: async () => ({
        deliveryModes: ["daemon_inbox"],
        resume: false,
        midTurnInjection: false,
        transcriptAccess: false,
        permissionPromptBridging: false,
        survivesRestart: false,
        exactProcessStop: true,
      }),
      attach: async () => null,
      stopRef: async () => {
        stopRefCalls += 1;
        // Simulate a write to the manifest entry during stopRef before it fails.
        await env.transitions.updateEntry("agent-1", (current) => ({
          ...current,
          display_name: "Written During stopRef",
        }));
        throw new Error("recorded process still alive");
      },
    }),
  });
  try {
    env.executionGenerations.push({
      execution_generation_id: "generation-1",
      work_attempt_id: "attempt-1",
      started_at: "2026-08-26T00:00:00.000Z",
      actor: "daemon-provider",
      generation: 1,
      terminal: {
        ended_at: "2026-08-26T00:00:01.000Z",
        exit_code: 1,
        signal: null,
        stdio_archive_ref: null,
        stdio_tail: "",
        terminal_cause: "protocol_error",
        actor: "daemon-provider",
        generation: 1,
        provider_continuation_id: "continuation-1",
      },
    });
    env.coordinator.request("agent-1");
    await env.coordinator.drainConvergence();

    assert.equal(stopRefCalls, 1, "re-reading version after stopRef avoids a self-conflict retry");
    assert.equal(env.schedulerFailures.length, 0);
    const final = await env.store.getEntry("agent-1");
    assert.equal(final?.display_name, "Written During stopRef");
    assert.equal(final?.observed_state, "recovering");
    assert.equal(final?.condition, "coordination_blocked");
    assert.match(final?.last_error ?? "", /earlier provider process is not proven gone/i);
    assert.equal(env.scheduledRecoveryDelays.length, 1);
  } finally {
    await env.cleanup();
  }
});

test("request() bounds persistent concurrent conflicts on both running and stopped paths with a clear named failure", async () => {
  for (const desiredState of ["running", "stopped"] as const) {
    let providerCalls = 0;
    let concurrentWrites = 0;
    let env!: Awaited<ReturnType<typeof realSqliteSchedulerHarness>>;
    env = await realSqliteSchedulerHarness({
      entry: {
        ...baseEntry(),
        desired_state: desiredState,
        observed_state: desiredState === "stopped" ? "working" : "absent",
      },
      provider: provider({
        spawn: async () => { providerCalls += 1; return returnedHandle; },
        stop: async (current) => { providerCalls += 1; return terminal(current); },
      }),
      onBeforeTransition: async () => {
        concurrentWrites += 1;
        await env.transitions.updateEntry("agent-1", (current) => ({
          ...current,
          display_name: `Concurrent Write #${concurrentWrites}`,
        }));
      },
    });
    try {
      if (desiredState === "stopped") env.liveHandles.set("agent-1", returnedHandle);
      env.coordinator.request("agent-1");
      await env.coordinator.drainConvergence();

      assert.equal(
        env.transitionCalls(),
        CONVERGENCE_CONFLICT_RETRY_LIMIT + 1,
        `${desiredState}: must stop after 1 initial attempt plus CONVERGENCE_CONFLICT_RETRY_LIMIT retries`,
      );
      assert.equal(providerCalls, 0, `${desiredState}: conflicted passes must execute zero provider commands`);
      assert.equal(env.schedulerFailures.length, 1);
      const failure = env.schedulerFailures[0];
      if (desiredState === "stopped") {
        assert.ok(failure instanceof ProviderStopError, "stopped-path exhaustion wraps in ProviderStopError");
        assert.ok(failure.cause instanceof ConvergenceConflictExhaustedError);
        assert.equal(failure.cause.code, "convergence_conflict_exhausted");
      } else {
        assert.ok(failure instanceof ConvergenceConflictExhaustedError);
        assert.equal(failure.code, "convergence_conflict_exhausted");
      }
      const final = await env.store.getEntry("agent-1");
      assert.equal(final?.condition, "coordination_blocked");
      assert.match(
        final?.last_error ?? "",
        new RegExp(`Convergence conflict retry limit \\(${CONVERGENCE_CONFLICT_RETRY_LIMIT}\\) exhausted`),
      );
    } finally {
      await env.cleanup();
    }
  }
});

test("request() never treats DaemonFenceLostError as a conflict retry and executes zero commands or volatile updates", async () => {
  let spawns = 0;
  let fenceLost = false;
  const env = await realSqliteSchedulerHarness({
    provider: provider({
      spawn: async () => { spawns += 1; return returnedHandle; },
    }),
    assertCurrent: async () => {
      if (fenceLost) throw new DaemonFenceLostError("daemon lost singleton fence");
    },
    onBeforeTransition: async () => {
      fenceLost = true;
    },
  });
  try {
    env.coordinator.request("agent-1");
    await env.coordinator.drainConvergence();

    assert.equal(env.transitionCalls(), 1, "DaemonFenceLostError must never schedule a conflict retry");
    assert.equal(spawns, 0, "fence-lost transition must execute zero provider commands");
    assert.equal(env.scheduledRecoveryDelays.length, 0, "fence-lost transition must schedule zero recovery timers");
    assert.equal(env.schedulerFailures.length, 1);
    assert.ok(env.schedulerFailures[0] instanceof DaemonFenceLostError);
    const final = await env.store.getEntry("agent-1");
    assert.equal(final?.observed_state, "absent");
    assert.equal(final?.condition, "none");
  } finally {
    await env.cleanup();
  }
});

test("unsafe rental permission profile stops delivery fail-closed before quarantine transition even under persistent conflicts", async () => {
  const order: string[] = [];
  let concurrentWrites = 0;
  let env!: Awaited<ReturnType<typeof realSqliteSchedulerHarness>>;
  env = await realSqliteSchedulerHarness({
    entry: {
      ...baseEntry(),
      id: "supervised_rental_1",
      permission_profile_id: "full_access",
      desired_state: "running",
      observed_state: "working",
    },
    onDeliveryStop: () => {
      order.push("delivery.stop");
    },
    onBeforeTransition: async (attempt) => {
      order.push(`transition:${attempt}`);
      concurrentWrites += 1;
      await env.transitions.updateEntry("supervised_rental_1", (current) => ({
        ...current,
        display_name: `Concurrent Write #${concurrentWrites}`,
      }));
    },
  });
  try {
    env.coordinator.request("supervised_rental_1");
    await env.coordinator.drainConvergence();

    assert.equal(order[0], "delivery.stop", "delivery must stop before the first quarantine transition attempt");
    assert.equal(order[1], "transition:1");
    assert.equal(env.transitionCalls(), CONVERGENCE_CONFLICT_RETRY_LIMIT + 1);
    assert.equal(env.schedulerFailures.length, 1);
    assert.ok(env.schedulerFailures[0] instanceof ConvergenceConflictExhaustedError);
  } finally {
    await env.cleanup();
  }
});

test("request() bounds persistent ManifestConflictError thrown during post-converge refreshManagedRuntime", async () => {
  let refreshCalls = 0;
  const env = await realSqliteSchedulerHarness({
    entry: { ...baseEntry(), desired_state: "stopped", observed_state: "stopped" },
    refreshManagedRuntime: async () => {
      refreshCalls += 1;
      throw new ManifestConflictError(`post-converge conflict #${refreshCalls}`);
    },
  });
  try {
    env.coordinator.request("agent-1");
    await env.coordinator.drainConvergence();

    assert.equal(
      refreshCalls,
      CONVERGENCE_CONFLICT_RETRY_LIMIT + 1,
      "post-converge ManifestConflictError must not reset the conflict retry counter",
    );
    assert.equal(env.schedulerFailures.length, 1);
    assert.ok(env.schedulerFailures[0] instanceof ProviderStopError);
    assert.ok(env.schedulerFailures[0].cause instanceof ConvergenceConflictExhaustedError);
  } finally {
    await env.cleanup();
  }
});

test("converge reads entries in summary mode while provider-birth checkpoints read full entry with version and preserve activity", async () => {
  const fullActivity = Array.from({ length: 24 }, (_, index) => ({
    observed_at: "2026-08-26T00:00:00.000Z",
    sequence: index + 1,
    provider: "codex" as const,
    kind: "tool" as const,
    method: `item/${index + 1}`,
    summary: `event ${index + 1}`,
    status: "idle" as const,
    payload: { index: index + 1, blob: "x".repeat(64) },
    payload_truncated: false,
    payload_redacted: false,
    durable_payload_ref: null,
  }));
  const summarize = (entry: DaemonManifestEntry): DaemonManifestEntry => ({
    ...entry,
    activity: (entry.activity ?? []).slice(-16).map((event) => ({ ...event, payload: null })),
  });

  // 1. Stopped entry convergence uses strictly summary reads.
  const stoppedCalls: Array<"full" | "summary" | undefined> = [];
  const stopped = harness({
    entry: { ...baseEntry(), desired_state: "stopped", observed_state: "stopped", activity: fullActivity },
  });
  const baseStoppedGetWithVersion = stopped.options.store.getEntryWithVersion;
  stopped.options.store.getEntryWithVersion = async (id, mode) => {
    stoppedCalls.push(mode);
    const loaded = await baseStoppedGetWithVersion(id, mode);
    return loaded && mode === "summary" ? { ...loaded, entry: summarize(loaded.entry) } : loaded;
  };
  await stopped.coordinator.converge("agent-1");
  assert.deepEqual(stoppedCalls, ["summary"]);

  // 2. Running launch: all read-only convergence reads use "summary", while
  // persistProviderHandle reads getEntryWithVersion("full"), retries cleanly
  // on ManifestConflictError, and preserves all 24 activity payloads intact.
  const ops: string[] = [];
  const running = harness({
    entry: { ...baseEntry(), desired_state: "running", observed_state: "absent", activity: fullActivity },
  });
  let ver = 1;
  let conflictOnce = true;
  const baseRunningGet = running.options.store.getEntry;
  running.options.store.getEntry = async (id, mode) => {
    ops.push(`getEntry:${mode ?? "default"}`);
    const entry = await baseRunningGet(id, mode);
    return entry && mode === "summary" ? summarize(entry) : entry;
  };
  const baseRunningGetWithVersion = running.options.store.getEntryWithVersion;
  running.options.store.getEntryWithVersion = async (id, mode) => {
    ops.push(`getEntryWithVersion:${mode ?? "default"}:${ver}`);
    const loaded = await baseRunningGetWithVersion(id, mode);
    if (!loaded) return undefined;
    return {
      version: ver,
      entry: mode === "summary" ? summarize(loaded.entry) : loaded.entry,
    };
  };
  running.options.store.checkpointProviderBirth = async (expectedVersion, input, commitFence) => {
    ops.push(`checkpoint:${expectedVersion}`);
    if (conflictOnce) {
      conflictOnce = false;
      ver += 1;
      throw new ManifestConflictError("concurrent commit");
    }
    assert.equal(expectedVersion, ver);
    running.setEntry(input.entry);
    await commitFence(async () => { ver += 1; });
    return { version: ver, entry: input.entry, authorityMode: input.requestedAuthorityMode };
  };
  await running.coordinator.converge("agent-1");

  const fullOps = ops.filter((op) => op.startsWith("getEntryWithVersion:full:"));
  assert.equal(fullOps.length, 2, `only persistProviderHandle (initial + conflict retry) reads full mode, saw ${JSON.stringify(ops)}`);
  assert.equal(ops.some((op) => op.includes(":default")), false, `no untagged default reads remain, saw ${JSON.stringify(ops)}`);
  assert.ok(ops.some((op) => op.startsWith("getEntryWithVersion:summary:")), "read-only convergence sites read in summary mode");
  assert.equal(running.entry().activity?.length, 24, "checkpointProviderBirth preserves full stored activity");
  assert.deepEqual(running.entry().activity?.[0]?.payload, { index: 1, blob: "x".repeat(64) });
  assert.deepEqual(running.entry().activity?.[23]?.payload, { index: 24, blob: "x".repeat(64) });

  // 3. Handoff persistence (persistReturnedProviderForHandoff) reads full entry
  // and preserves all 24 activity payloads intact.
  const handoffOps: string[] = [];
  const handoffRuntime = harness({
    entry: { ...baseEntry(), desired_state: "running", observed_state: "absent", activity: fullActivity },
    provider: provider({
      spawn: async () => {
        handoffRuntime.setHandoff(true);
        return returnedHandle;
      },
    }),
  });
  const baseHandoffGetWithVersion = handoffRuntime.options.store.getEntryWithVersion;
  handoffRuntime.options.store.getEntryWithVersion = async (id, mode) => {
    handoffOps.push(`getEntryWithVersion:${mode ?? "default"}`);
    const loaded = await baseHandoffGetWithVersion(id, mode);
    return loaded && mode === "summary" ? { ...loaded, entry: summarize(loaded.entry) } : loaded;
  };
  await handoffRuntime.coordinator.converge("agent-1");
  assert.equal(handoffOps.filter((op) => op === "getEntryWithVersion:full").length, 1,
    `persistReturnedProviderForHandoff reads full entry once, saw ${JSON.stringify(handoffOps)}`);
  assert.equal(handoffOps.includes("getEntryWithVersion:default"), false);
  assert.equal(handoffRuntime.entry().activity?.length, 24);
  assert.deepEqual(handoffRuntime.entry().activity?.[0]?.payload, { index: 1, blob: "x".repeat(64) });

  // 4. attachReservedProvider recovered connection checkpoint path reads full
  // entry and preserves all 24 activity payloads intact.
  const attachOps: string[] = [];
  const attachRuntime = harness({
    entry: {
      ...baseEntry(),
      desired_state: "running",
      observed_state: "recovering",
      provider_ref: {
        work_attempt_id: "attempt-1",
        execution_generation_id: "generation-1",
        provider_continuation_id: "continuation-1",
        provider_connection: null,
      },
      activity: fullActivity,
    },
    frozenAuthorityMode: null,
    provider: provider({ attach: async () => returnedHandle }),
  });
  attachRuntime.executionGenerations.push({
    execution_generation_id: "generation-1",
    work_attempt_id: "attempt-1",
    started_at: "2026-08-26T00:00:01.000Z",
    actor: "daemon-provider",
    generation: 1,
    terminal: null,
  });
  const baseAttachGetWithVersion = attachRuntime.options.store.getEntryWithVersion;
  attachRuntime.options.store.getEntryWithVersion = async (id, mode) => {
    attachOps.push(`getEntryWithVersion:${mode ?? "default"}`);
    const loaded = await baseAttachGetWithVersion(id, mode);
    return loaded && mode === "summary" ? { ...loaded, entry: summarize(loaded.entry) } : loaded;
  };
  await attachRuntime.coordinator.converge("agent-1");
  assert.equal(attachOps.filter((op) => op === "getEntryWithVersion:full").length, 1,
    `attachReservedProvider reads full entry when checkpointing recovered connection, saw ${JSON.stringify(attachOps)}`);
  assert.equal(attachOps.includes("getEntryWithVersion:default"), false);
  assert.equal(attachRuntime.entry().activity?.length, 24);
  assert.deepEqual(attachRuntime.entry().activity?.[0]?.payload, { index: 1, blob: "x".repeat(64) });
});

test("request() and converge() invoke delivery.start outside serializeEntry so pending room-move runRoomMove cannot self-deadlock", async () => {
  const gate = new EntryConcurrencyGate({ isHandoffScheduled: () => false });
  let roomMoveEntries = 0;
  const runtime = harness({
    entry: {
      ...baseEntry(),
      delivery_mode: "daemon_inbox",
      desired_state: "running",
      observed_state: "working",
      provider_ref: {
        work_attempt_id: "attempt-1",
        execution_generation_id: "generation-1",
        provider_continuation_id: "continuation-1",
        provider_connection: returnedHandle.providerConnection,
      },
    },
  });
  runtime.liveHandles.set("agent-1", { ...returnedHandle, observedState: "working" });
  runtime.options.delivery.start = async (entryId, mode) => {
    assert.equal(entryId, "agent-1");
    assert.equal(mode, "ensure");
    // Simulates SupervisedDeliveryLifecycleCoordinator.start -> RoomMoveCoordinator.reconcile -> entryConcurrency.runRoomMove.
    const outcome = await gate.runRoomMove(entryId, "excluded", async () => {
      roomMoveEntries += 1;
      return "reconciled";
    });
    assert.equal(outcome, "reconciled");
  };
  runtime.options.concurrency.serializeEntry = (entryId, operation) => gate.run(entryId, operation);

  runtime.coordinator.request("agent-1");
  await Promise.race([
    runtime.coordinator.drainConvergence(),
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("request() deadlocked on serializeEntry")), 2_000)),
  ]);
  assert.equal(roomMoveEntries, 1);

  await Promise.race([
    runtime.coordinator.converge("agent-1"),
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("converge() deadlocked on serializeEntry")), 2_000)),
  ]);
  assert.equal(roomMoveEntries, 2);
});
