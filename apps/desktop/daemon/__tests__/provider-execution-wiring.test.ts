/**
 * How the parts of provider execution are wired to each other: the order of
 * the durable writes and native calls of one launch, stop, failure and
 * recovery, what shutdown waits for, and that every timer, launch slot and
 * reservation is given back. The rules of each single step are tested in
 * the provider-execution-coordinator-*.test.ts files.
 */
import "../../electron/__tests__/isolated-home.js";
import assert from "node:assert/strict";
import test from "node:test";
import { ProviderStopError } from "../daemon-error-policy.js";
import { launchProgress } from "../launch-progress.js";
import { ManifestConflictError } from "../manifest-store.js";
import type { ProviderActionHandle, ProviderActionPort, ProviderActionTerminal } from "../provider-action-port.js";
import {
  CONVERGENCE_CONFLICT_RETRY_LIMIT,
  ConvergenceConflictExhaustedError,
  ProviderExecutionCoordinator,
  type ProviderExecutionCoordinatorOptions,
} from "../provider-execution-coordinator.js";
import type { ProviderInstallationToken } from "../provider-stream-coordinator.js";
import { DaemonFenceLostError } from "../singleton.js";
import type { DaemonManifestEntry, ExecutionTerminalPayload } from "../types.js";

const connection = { kind: "codex_app_server" as const, url: "http://127.0.0.1:4242", pid: 4242, processIdentity: "birth-4242" };

const newHandle = (over: Partial<ProviderActionHandle> = {}): ProviderActionHandle => ({
  workAttemptId: "attempt-1", pid: 4242, providerContinuationId: "continuation-1", providerConnection: { ...connection },
  appliedConfigurationRevision: 1, observedState: "working", ...over,
});

const ended = (cause: ProviderActionTerminal["terminalCause"] = "stopped"): ProviderActionTerminal => ({
  endedAt: "2026-08-26T00:00:02.000Z", exitCode: 0, signal: null, terminalCause: cause, providerContinuationId: "continuation-1",
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };

type Generation = { execution_generation_id: string; work_attempt_id: string; started_at: string; actor: string; generation: number; terminal: ExecutionTerminalPayload | null };

/**
 * One daemon with real per-entry serialization, versioned entries and a
 * hand-driven clock. `calls` is the ordered record of everything the
 * coordinator asked its ports to do.
 */
function daemon(port: Partial<ProviderActionPort> = {}, entries: Array<Partial<DaemonManifestEntry>> = [{}]) {
  const calls: string[] = [];
  const world = new Map<string, { entry: DaemonManifestEntry; version: number; epoch: number; generations: Generation[] }>();
  for (const [index, over] of entries.entries()) {
    const id = over.id ?? `agent-${index + 1}`;
    world.set(id, { version: 1, epoch: 0, generations: [], entry: {
      id, room_id: "room-1", display_name: "Agent", provider: "codex", model: null, charter: "Help", desired_state: "running",
      observed_state: "absent", condition: "none", permission_profile_id: "full_access", provider_launch_policy: {}, created_by: "test",
      created_at: "2026-08-26T00:00:00.000Z", workspace_path: "/tmp/work", work_attempt_id: `attempt-${index + 1}`,
      delivery_mode: "daemon_inbox", ...over,
    } });
  }
  const at = (id: string) => world.get(id)!;
  const byAttempt = (id: string) => [...world.values()].find((item) => item.entry.work_attempt_id === id)!;
  const state = { handoff: false, paused: false, now: 1_000 };
  const live = new Map<string, ProviderActionHandle>();
  const installations = new Map<string, ProviderInstallationToken>();
  const timers = new Map<number, { fire: () => void; delay: number; unref: boolean }>();
  const created: number[] = [];
  const failures: Array<{ entryId: string; error: unknown }> = [];
  const slots = { acquired: 0, returned: 0 };
  const lanes = new Map<string, Promise<unknown>>();
  let timerIds = 0;
  const recorded = <A extends unknown[], R>(name: string, run: (...args: A) => R | Promise<R>) =>
    async (...args: A): Promise<R> => { calls.push(name); return run(...args); };
  const provider: ProviderActionPort = {
    capabilities: async () => ({ deliveryModes: ["daemon_inbox"], resume: true, midTurnInjection: false, transcriptAccess: false,
      permissionPromptBridging: false, survivesRestart: false }),
    spawn: async (request) => newHandle({ workAttemptId: request.workAttemptId }),
    attach: async () => null,
    attachAction: async () => ({ state: "absent" }),
    resume: async (_ref, request) => newHandle({ workAttemptId: request.workAttemptId }),
    poke: async () => {},
    stop: async () => ended(),
    onExit: async () => () => {},
    ...port,
  };
  for (const name of ["spawn", "resume", "attach", "stop", "stopRef"] as const) {
    const run = provider[name] as ((...args: unknown[]) => Promise<unknown>) | undefined;
    if (run) Object.assign(provider, { [name]: async (...args: unknown[]) => {
      const actionId = (args[1] as { actionId?: string } | undefined)?.actionId;
      calls.push(name.startsWith("stop") ? `${name} ${actionId}` : name);
      return run(...args);
    } });
  }
  const options: ProviderExecutionCoordinatorOptions = {
    provider,
    store: {
      pendingRuntimeRecovery: async () => null,
      archiveExitedRuntimes: recorded("archive", () => []),
      getEntry: async (id) => world.get(id)?.entry,
      getEntryWithVersion: async (id) => { const item = world.get(id); return item && { entry: item.entry, version: item.version }; },
      getAgentConfiguration: async (id) => ({ provider: at(id).entry.provider, model: null, reasoning_effort: null,
        permission_profile_id: "full_access", provider_launch_policy: {}, config_revision: 1, runtime_configuration_revision: 1 }),
      readRuntimeLifecycleAuthority: async () => "typed",
      replaceEntry: async () => { throw new Error("unused"); },
      markRuntimeConfigurationApplied: async () => { throw new Error("unused"); },
      checkpointProviderBirth: async (expected, input, fence) => {
        const item = at(input.entry.id);
        if (expected !== item.version) throw new ManifestConflictError("birth version moved");
        await fence(async () => { calls.push("birth"); item.entry = input.entry; item.version += 1; });
        return { version: item.version, entry: item.entry, authorityMode: "typed" };
      },
    },
    durability: {
      getAttempt: async (id) => ({ work_attempt_id: id, workspace_path: "/tmp/work",
        workspace_identity: { repo: "repo", remote_url: "https://example.test/repo.git", resolved_revision: "a".repeat(40), bare_path: "/tmp/repo.git" },
        execution_generations: byAttempt(id).generations }) as never,
      createAttempt: async () => { throw new Error("existing attempt must be reused"); },
      startGeneration: recorded("generation", (id: string, actor: string, generation: number) => {
        const next: Generation = { execution_generation_id: `generation-${generation}`, work_attempt_id: id, started_at: "", actor, generation, terminal: null };
        byAttempt(id).generations.push(next);
        return next as never;
      }) as never,
      recordTerminal: async (id, generationId, payload) => {
        calls.push(`terminal ${generationId} ${payload.terminal_cause}`);
        const found = byAttempt(id).generations.find((item) => item.execution_generation_id === generationId);
        if (found) found.terminal = payload;
        return found as never;
      },
      releaseTerminalExecutionFence: async () => { calls.push("release"); },
      recoverExecutionFence: async () => { calls.push("recover-fence"); },
      checkpoint: async () => { calls.push("checkpoint"); return {} as never; },
    },
    bindings: { get: async () => null, credentialFor: async () => null, supervisedWorkerSession: async () => null, openExecutionWithoutBinding: async () => null },
    streams: {
      liveHandles: live,
      get: (id) => live.get(id),
      currentInstallation: (id) => installations.get(id),
      remove: (installation) => { calls.push("uninstall"); installations.delete(installation.entryId); return live.delete(installation.entryId); },
      install: async (id, handle, executionGenerationId) => {
        calls.push("install");
        live.set(id, handle);
        installations.set(id, { entryId: id, handle, executionGenerationId, authorityMode: "typed" } as unknown as ProviderInstallationToken);
      },
      fenceTerminalOnce: async (_handle, actionId) => { calls.push(`fence ${actionId}`); },
    },
    authority: {
      isHandoffScheduled: () => state.handoff,
      isDispatchPaused: () => state.paused,
      currentDaemonGeneration: () => 7,
      assertCurrent: async () => {},
      ownsDaemonGeneration: async () => !state.handoff,
      fenceCommit: async (commit) => { if (state.handoff) throw new DaemonFenceLostError("handoff"); await commit(); },
      serializeManifestMutation: (operation) => operation(),
      serializeManifestCommit: (operation) => operation(),
    },
    concurrency: {
      currentControlEpoch: (id) => at(id).epoch,
      serializeEntry: (id, operation) => {
        const next = (lanes.get(id) ?? Promise.resolve()).catch(() => undefined).then(operation);
        lanes.set(id, next);
        return next;
      },
    },
    updateManifestEntry: async (id, update) => { const item = at(id); item.entry = update(item.entry); item.version += 1; return item.entry; },
    transition: async (id, observed, condition, cause, _actor, _reconciliation, expected) => {
      const item = at(id);
      if (expected !== undefined && expected !== item.version) throw new ManifestConflictError(`expected ${expected}, found ${item.version}`);
      calls.push(`state ${observed}${condition === "none" ? "" : ` ${condition}`}`);
      item.entry = { ...item.entry, observed_state: observed, condition, last_error: condition === "none" ? null : cause };
      item.version += 1;
    },
    terminalPayload: (value, actor) => ({ ended_at: value.endedAt, exit_code: value.exitCode, signal: value.signal, stdio_archive_ref: null,
      stdio_tail: "", terminal_cause: value.terminalCause, actor, generation: 0, provider_continuation_id: value.providerContinuationId }),
    settleRuntimeApprovals: async () => { calls.push("approvals"); },
    refreshManagedRuntime: async () => { calls.push("refresh"); },
    observeProviderExit: async (_id, _terminal, _actor, generationId) => { calls.push(`exit ${generationId}`); },
    completeTurnControlForRuntimeRecovery: async (entry) => entry,
    delivery: { stop: async () => { calls.push("delivery-stop"); }, start: async (_id, mode) => { calls.push(`delivery-start ${mode}`); } },
    inbox: { head: async () => null, cursor: async (id) => ({ agent_id: id, room_id: "room-1", last_observed_message_id: "1" }) },
    host: {
      requiresGrant: () => false, currentGrant: () => null, ensureGrantFresh: async () => null, mintAuthorization: async () => null,
      recordMintedSession: async () => null, mintSession: async () => null, bindMintedSession: async () => {}, awaitsBindingConfirmation: () => false,
      confirmExactBinding: async () => {}, bearerNeedsRotation: async () => false, blockExpiredAuthority: async () => {},
      currentOpenModelCredential: () => null,
      recordBindingRecoveryFailure: async (entryId, _generation, error) => { calls.push("binding-failure"); failures.push({ entryId, error }); },
      clearSuccessfulRecovery: () => { calls.push("budget-reset"); },
    },
    workspace: {
      ephemeral: { provision: async () => { throw new Error("unused"); }, ensureRepository: async () => "present" as const },
      git: { provision: async () => { throw new Error("unused"); } },
      gitCommand: async () => "",
    },
    socketPath: "/tmp/daemon.sock",
    autoConverge: true,
    nowMs: () => state.now,
    recordSchedulerFailure: async (entryId, error) => { calls.push("scheduler-failure"); failures.push({ entryId, error }); },
    setTimeout: ((fire: () => void, delay: number) => {
      const id = ++timerIds;
      const timer = { fire: () => { timers.delete(id); fire(); }, delay, unref: false };
      timers.set(id, timer);
      created.push(delay);
      return { id, unref: () => { timer.unref = true; } };
    }) as unknown as typeof setTimeout,
    clearTimeout: ((timer: { id: number }) => { timers.delete(timer.id); }) as unknown as typeof clearTimeout,
    pacing: {
      acquire: async () => { slots.acquired += 1; let open = true; return () => { if (open) { open = false; slots.returned += 1; } }; },
      run: async () => { throw new Error("launches pace through acquire"); },
    },
  };
  const coordinator = new ProviderExecutionCoordinator(options);
  return {
    calls, coordinator, options, state, live, installations, timers, created, failures, slots,
    entry: (id = "agent-1") => at(id).entry,
    generations: (id = "agent-1") => at(id).generations,
    set: (over: Partial<DaemonManifestEntry>, id = "agent-1") => { const item = at(id); item.entry = { ...item.entry, ...over }; item.version += 1; },
    /** What a person's Start, Stop or Pause does before it asks for convergence. */
    desire: (desired: DaemonManifestEntry["desired_state"], id = "agent-1") => {
      const item = at(id); item.entry = { ...item.entry, desired_state: desired }; item.version += 1; item.epoch += 1;
    },
    take: () => calls.splice(0),
  };
}

const ref = { work_attempt_id: "attempt-1", execution_generation_id: "generation-1", provider_continuation_id: "continuation-1", provider_connection: connection };
const openGeneration = (): Generation => ({ execution_generation_id: "generation-1", work_attempt_id: "attempt-1", started_at: "", actor: "daemon-provider", generation: 1, terminal: null });

test("a start writes the generation, the birth and the checkpoint before it installs the runtime, and starts delivery on the pass that finds it installed", async () => {
  const runtime = daemon();
  runtime.coordinator.request("agent-1");
  await runtime.coordinator.drainConvergence();
  assert.deepEqual(runtime.take(), [
    "approvals", "archive", "state starting", "generation", "spawn", "birth", "checkpoint", "install", "budget-reset", "state working", "refresh",
  ]);
  assert.equal(runtime.entry().provider_ref?.execution_generation_id, "generation-1");
  assert.equal(runtime.entry().run_id, "generation-1");

  runtime.coordinator.request("agent-1");
  await runtime.coordinator.drainConvergence();
  assert.deepEqual(runtime.take(), ["approvals", "archive", "delivery-start ensure", "refresh"]);
  assert.deepEqual(runtime.failures, []);
  assert.deepEqual(runtime.slots, { acquired: 1, returned: 1 });
  assert.equal(runtime.timers.size, 0);
});

test("a stop during a turn stops the installed handle once and leaves its exit to the exit path; a failed stop is named one, a failed pause is not", async () => {
  for (const desired of ["stopped", "paused"] as const) {
    const refusal = new Error("the process would not end");
    let refuse = false;
    const stopped: ProviderActionHandle[] = [];
    const runtime = daemon({ stop: async (handle) => { stopped.push(handle); if (refuse) throw refusal; return ended(); } });
    await runtime.coordinator.converge("agent-1");
    const working = runtime.live.get("agent-1")!;
    runtime.take();

    runtime.desire(desired);
    runtime.coordinator.request("agent-1");
    await runtime.coordinator.drainConvergence();
    assert.deepEqual(runtime.take(), ["approvals", "state stopping", `stop manifest:agent-1:${desired}:1000`, "refresh"], desired);
    assert.equal(stopped[0], working, "the exact handle that runs the turn");
    assert.equal(runtime.generations()[0]!.terminal, null, "the exit path, not this pass, records the end");

    refuse = true;
    runtime.coordinator.request("agent-1");
    await runtime.coordinator.drainConvergence();
    assert.equal(runtime.failures.length, 1, desired);
    const failure = runtime.failures[0]!.error;
    if (desired === "stopped") {
      assert.ok(failure instanceof ProviderStopError);
      assert.equal(failure.cause, refusal);
    } else assert.equal(failure, refusal, "a pause that fails is reported as it is");
  }
});

test("a stop or a pause that wins while the provider starts ends that exact process, before or after it was installed", async () => {
  for (const desired of ["stopped", "paused"] as const) for (const moment of ["spawn", "install"] as const) {
    const label = `${desired} during ${moment}`;
    const runtime = daemon();
    const during = <A extends unknown[], R>(run: (...args: A) => Promise<R>) => async (...args: A) => {
      const result = await run(...args);
      runtime.desire(desired);
      return result;
    };
    if (moment === "spawn") runtime.options.provider.spawn = during(runtime.options.provider.spawn);
    else runtime.options.streams.install = during(runtime.options.streams.install);
    await runtime.coordinator.converge("agent-1");

    const calls = runtime.take();
    assert.deepEqual(calls.slice(calls.indexOf("checkpoint") + 1), [
      ...(moment === "install" ? ["install"] : []),
      "delivery-stop", "state stopping", `stop manifest:agent-1:${desired}:dispatch-fence:1`,
      ...(moment === "install" ? ["uninstall"] : []),
      "terminal generation-1 stopped", "approvals",
      // A paused agent keeps its workspace fenced for the resume.
      ...(desired === "stopped" ? ["release"] : []),
      "exit generation-1",
    ], label);
    assert.equal(runtime.live.size, 0, label);
    await runtime.coordinator.drainDispatches();
    assert.deepEqual(runtime.slots, { acquired: 1, returned: 1 }, label);
  }
});

test("a control change that leaves the agent running does not end the process it started", async () => {
  const runtime = daemon();
  const spawn = runtime.options.provider.spawn;
  runtime.options.provider.spawn = async (request) => { const handle = await spawn(request); runtime.desire("running"); return handle; };
  await runtime.coordinator.converge("agent-1");
  assert.equal(runtime.calls.some((call) => call.startsWith("stop")), false);
  assert.equal(runtime.live.size, 1);
  assert.equal(runtime.entry().observed_state, "working");
});

test("a provider that fails to start closes its generation, gives back everything it held, and reports the provider's own error", async () => {
  const failure = new Error("native bootstrap failed");
  const runtime = daemon({ spawn: async () => { throw failure; } });
  runtime.coordinator.request("agent-1");
  await runtime.coordinator.drainConvergence();
  assert.deepEqual(runtime.take(), [
    "approvals", "archive", "state starting", "generation", "spawn", "terminal generation-1 protocol_error", "release", "scheduler-failure",
  ]);
  assert.deepEqual(runtime.failures, [{ entryId: "agent-1", error: failure }]);
  assert.equal(runtime.failures[0]!.error, failure, "the same error object, not a copy");
  assert.deepEqual(runtime.slots, { acquired: 1, returned: 1 });
  await runtime.coordinator.drainDispatches();
  assert.equal(launchProgress.view("agent-1")!.state, "failed");

  runtime.options.durability.recordTerminal = async () => { throw new Error("disk full"); };
  await assert.rejects(runtime.coordinator.converge("agent-1"), (error: Error) => {
    assert.equal(error.message, "Provider launch failed (native bootstrap failed) and durable cleanup failed (disk full).");
    assert.equal(error.cause, failure);
    return true;
  });
});

test("a launch that ends before its provider is called still gives back its slot and closes its generation", async () => {
  for (const moment of ["slot", "verification"] as const) {
    const failure = new Error(`${moment} failed`);
    const runtime = daemon({ ...(moment === "verification" ? { verifyBundledRuntime: async () => { throw failure; } } : {}) });
    if (moment === "slot") runtime.options.pacing!.acquire = async () => { throw failure; };
    await assert.rejects(runtime.coordinator.converge("agent-1"), (error) => error === failure);
    assert.equal(runtime.calls.includes("spawn"), false);
    assert.equal(runtime.generations()[0]!.terminal?.terminal_cause, "protocol_error", moment);
    assert.equal(runtime.slots.acquired, runtime.slots.returned, moment);
    await runtime.coordinator.drainDispatches();
  }
  // Paused for an update while it waited for its slot.
  const paused = daemon();
  const acquire = paused.options.pacing!.acquire;
  paused.options.pacing!.acquire = async (...args) => { paused.state.paused = true; return acquire(...args); };
  await paused.coordinator.converge("agent-1");
  assert.equal(paused.calls.includes("spawn"), false);
  assert.equal(paused.generations()[0]!.terminal?.terminal_cause, "stopped", "an unlaunched generation is closed as stopped");
  assert.deepEqual(paused.slots, { acquired: 1, returned: 1 });
});

test("a start request that cannot be built closes its generation and throws its own error", async () => {
  const failure = new Error("request failed");
  const runtime = daemon();
  Object.defineProperty(runtime.options, "socketPath", { get: () => { throw failure; } });
  await assert.rejects(runtime.coordinator.converge("agent-1"), (error) => error === failure);
  assert.equal(runtime.calls.includes("spawn"), false);
  assert.equal(runtime.generations()[0]!.terminal?.terminal_cause, "stopped");
});

test("a returned process that cannot be journaled is stopped and closed; one that cannot be stopped either blocks every later drain", async () => {
  const unattested = newHandle({ appliedConfigurationRevision: 2 });
  const fenced = daemon({ spawn: async () => unattested });
  await assert.rejects(fenced.coordinator.converge("agent-1"), /did not attest the complete configuration snapshot/);
  const calls = fenced.take();
  assert.deepEqual(calls.slice(calls.indexOf("spawn")),
    ["spawn", "stop manifest:unjournaled-dispatch-fence:generation-1", "terminal generation-1 stopped", "release"]);
  await fenced.coordinator.drainDispatches();

  const unstoppable = new Error("the process would not end");
  const fatal = daemon({ spawn: async () => unattested, stop: async () => { throw unstoppable; } }, [{}, {}]);
  await assert.rejects(fatal.coordinator.converge("agent-1"), (error: AggregateError) => {
    assert.ok(error instanceof AggregateError);
    assert.match((error.errors[0] as Error).message, /did not attest/);
    assert.equal(error.errors[1], unstoppable);
    return true;
  });
  for (const ids of [undefined, ["agent-1"], ["agent-2"]]) {
    await assert.rejects(fatal.coordinator.drainDispatches(ids), (error) => error === unstoppable, `drain ${ids}`);
  }
});

test("a failure after the birth is saved keeps the process and goes to binding recovery, not to a second launch", async () => {
  const failure = new Error("stream install failed");
  const runtime = daemon();
  runtime.options.streams.install = async () => { throw failure; };
  runtime.coordinator.request("agent-1");
  await runtime.coordinator.drainConvergence();
  assert.deepEqual(runtime.failures, [{ entryId: "agent-1", error: failure }]);
  assert.equal(runtime.calls.at(-2), "binding-failure");
  assert.equal(runtime.calls.some((call) => call.startsWith("stop") || call.startsWith("terminal")), false);
  assert.equal(runtime.generations()[0]!.terminal, null);
});

test("a failed agent waits out its restart time on one timer, then starts again by itself", async () => {
  const runtime = daemon({}, [{ observed_state: "failed",
    reconciliation: { exit_timestamps_ms: [900], next_restart_at_ms: 6_000 } as unknown as DaemonManifestEntry["reconciliation"] }]);
  runtime.coordinator.request("agent-1");
  runtime.coordinator.request("agent-1");
  await runtime.coordinator.drainConvergence();
  assert.deepEqual(runtime.created, [5_000], "two passes keep one timer");
  assert.equal([...runtime.timers.values()][0]!.unref, true, "a waiting retry never keeps the daemon alive");
  assert.equal(runtime.calls.includes("spawn"), false);

  runtime.state.now = 6_000;
  [...runtime.timers.values()][0]!.fire();
  await runtime.coordinator.drainConvergence();
  assert.equal(runtime.calls.filter((call) => call === "spawn").length, 1);
  assert.equal(runtime.timers.size, 0);
  // The fired timer is forgotten, so a later wait can be set again.
  runtime.coordinator.scheduleRecovery("agent-1", 60_000);
  assert.deepEqual(runtime.created, [5_000, 60_000]);
});

test("a saved conversation is taken back before anything new is started, and only its proven end lets a resume start", async () => {
  const attached = daemon({ attach: async () => newHandle() }, [{ observed_state: "recovering", provider_ref: ref }]);
  attached.generations().push(openGeneration());
  attached.coordinator.request("agent-1");
  await attached.coordinator.drainConvergence();
  assert.deepEqual(attached.take(),
    ["approvals", "attach", "recover-fence", "install", "archive", "delivery-start ensure", "refresh"]);

  const gone = daemon({ attach: async () => ({ state: "terminal", terminal: ended("crashed") }) }, [{ observed_state: "recovering", provider_ref: ref }]);
  gone.generations().push(openGeneration());
  await gone.coordinator.converge("agent-1");
  assert.deepEqual(gone.take(), [
    "approvals", "attach", "terminal generation-1 crashed", "approvals", "release",
    "archive", "state recovering", "generation", "resume", "birth", "checkpoint", "install", "budget-reset", "state working",
  ]);
  assert.equal(gone.entry().provider_ref?.execution_generation_id, "generation-2");

  const finishing = daemon({ attach: async () => { throw Object.assign(new Error("busy"), { providerAttachOutcome: "in_progress" }); } },
    [{ observed_state: "working", provider_ref: ref }]);
  finishing.generations().push(openGeneration());
  await finishing.coordinator.converge("agent-1");
  assert.deepEqual(finishing.take(), ["approvals", "attach", "state recovering"]);
  assert.deepEqual(finishing.created, [250]);
});

test("a stop of a saved conversation takes it back to end it, and an agent with no process is settled without one", async () => {
  const runtime = daemon({ attach: async () => newHandle() }, [{ desired_state: "stopped", observed_state: "idle", provider_ref: ref }]);
  runtime.generations().push(openGeneration());
  await runtime.coordinator.converge("agent-1");
  assert.deepEqual(runtime.take(),
    ["approvals", "attach", "recover-fence", "install", "state stopping", "stop manifest:agent-1:stopped:1000"]);

  const absent = daemon({}, [{ desired_state: "paused", observed_state: "idle" }]);
  await absent.coordinator.converge("agent-1");
  assert.deepEqual(absent.take(), ["approvals", "state paused"]);
});

test("conflicting writes are retried inside the same drain, and the count starts over after a pass that succeeds", async (t) => {
  t.mock.method(console, "warn", () => {});
  const runtime = daemon();
  const transition = runtime.options.transition;
  let conflicts = CONVERGENCE_CONFLICT_RETRY_LIMIT;
  runtime.options.transition = async (...args) => {
    if (conflicts > 0) { conflicts -= 1; throw new ManifestConflictError("moved"); }
    return transition(...args);
  };
  runtime.coordinator.request("agent-1");
  await runtime.coordinator.drainConvergence();
  assert.equal(runtime.failures.length, 0, "the last allowed retry succeeds");
  assert.equal(runtime.live.size, 1);

  // The next conflicts get the whole allowance again, and one more ends it.
  runtime.desire("stopped");
  conflicts = CONVERGENCE_CONFLICT_RETRY_LIMIT + 1;
  runtime.coordinator.request("agent-1");
  await runtime.coordinator.drainConvergence();
  assert.equal(conflicts, 0);
  const failure = runtime.failures[0]!.error as ProviderStopError;
  assert.ok(failure instanceof ProviderStopError);
  assert.ok(failure.cause instanceof ConvergenceConflictExhaustedError);
  assert.equal(failure.cause.code, "convergence_conflict_exhausted");
  assert.equal(failure.cause.attempts, CONVERGENCE_CONFLICT_RETRY_LIMIT);
  assert.ok(failure.cause.cause instanceof ManifestConflictError);
});

test("passes for one agent never overlap, and a slow start of one agent does not hold another", async () => {
  const slow = deferred<ProviderActionHandle>();
  const runtime = daemon({ spawn: async (request) => request.workAttemptId === "attempt-1"
    ? slow.promise : newHandle({ workAttemptId: request.workAttemptId }) }, [{}, {}]);
  runtime.coordinator.request("agent-1");
  runtime.coordinator.request("agent-1");
  runtime.coordinator.request("agent-2");
  await settle();
  assert.equal(runtime.live.has("agent-2"), true);
  assert.equal(runtime.live.has("agent-1"), false);
  assert.equal(runtime.generations().length, 1, "the second pass waits for the first");
  slow.resolve(newHandle());
  await runtime.coordinator.drainConvergence();
  assert.equal(runtime.generations().length, 1, "and then finds the runtime the first one started");
  assert.equal(runtime.calls.filter((call) => call === "delivery-start ensure").length, 1);
});

test("a second request waits for everything the first pass still does after it lets go of the agent", async () => {
  const refreshed = deferred();
  const runtime = daemon();
  runtime.options.refreshManagedRuntime = async () => { runtime.calls.push("refresh"); await refreshed.promise; };
  runtime.coordinator.request("agent-1");
  await settle();
  assert.equal(runtime.take().at(-1), "refresh");
  runtime.coordinator.request("agent-1");
  await settle();
  assert.deepEqual(runtime.take(), [], "the first pass is not over");
  refreshed.resolve();
  await runtime.coordinator.drainConvergence();
  assert.deepEqual(runtime.take(), ["approvals", "archive", "delivery-start ensure", "refresh"]);
});

test("a stop that arrives with the last read before the provider is called still prevents the start", async () => {
  const runtime = daemon();
  const cursor = runtime.options.inbox.cursor;
  runtime.options.inbox.cursor = async (id) => {
    // After the generation exists, the only cursor read left is the launch identity's.
    if (runtime.generations().length > 0) runtime.desire("stopped");
    return cursor(id);
  };
  await runtime.coordinator.converge("agent-1");
  assert.equal(runtime.entry().desired_state, "stopped", "the stop did arrive in that read");
  assert.equal(runtime.calls.includes("spawn"), false);
  assert.equal(runtime.generations()[0]!.terminal?.terminal_cause, "stopped");
  assert.deepEqual(runtime.slots, { acquired: 1, returned: 1 });
});

test("shutdown during a start waits for that start, and only for the agents it asks about", async () => {
  const started = deferred<ProviderActionHandle>();
  const runtime = daemon({ spawn: async () => started.promise }, [{}, {}]);
  runtime.coordinator.request("agent-1");
  await settle();
  const drained: string[] = [];
  const all = runtime.coordinator.drainDispatches().then(() => { drained.push("all"); });
  const mine = runtime.coordinator.drainDispatches(["agent-1"]).then(() => { drained.push("agent-1"); });
  const convergence = runtime.coordinator.drainConvergence().then(() => { drained.push("convergence"); });
  await runtime.coordinator.drainDispatches(["agent-2"]);
  await settle();
  assert.deepEqual(drained, [], "a native start in progress holds the drain");

  runtime.state.handoff = true;
  started.resolve(newHandle());
  await Promise.all([all, mine, convergence]);
  const calls = runtime.take();
  assert.deepEqual(calls.slice(calls.indexOf("spawn")), ["spawn", "birth", "refresh"],
    "the retiring daemon saves the birth for its successor and does nothing else with the process");
  assert.equal(runtime.entry().provider_ref?.provider_continuation_id, "continuation-1");
  assert.deepEqual(runtime.failures, []);
  assert.deepEqual(runtime.slots, { acquired: 1, returned: 1 });
});

test("a birth the handoff caught inside the ordinary commit is saved through the retiring daemon's own lane", async () => {
  const runtime = daemon();
  const fence = runtime.options.authority.fenceCommit;
  runtime.options.authority.fenceCommit = async (commit) => { runtime.state.handoff = true; return fence(commit); };
  const retired: string[] = [];
  runtime.options.retirePendingActivity = (entryId) => { retired.push(`${entryId} ${runtime.entry().provider_ref?.execution_generation_id}`); };
  // One competing write: the handoff save reads the entry again.
  const checkpoint = runtime.options.store.checkpointProviderBirth;
  let saves = 0;
  runtime.options.store.checkpointProviderBirth = async (...args) => {
    saves += 1;
    if (saves === 2) runtime.set({ display_name: "Renamed" });
    return checkpoint(...args);
  };
  await runtime.coordinator.converge("agent-1");
  assert.equal(saves, 3);
  assert.deepEqual(retired, ["agent-1 generation-1"]);
  assert.equal(runtime.entry().display_name, "Renamed");
  assert.equal(runtime.calls.includes("checkpoint"), false);
  await runtime.coordinator.drainDispatches();
});

test("shutdown during a reattach waits for it, and a paused or retiring daemon starts nothing new", async () => {
  const answer = deferred<ProviderActionHandle | null>();
  const runtime = daemon({ attach: async () => answer.promise }, [{ provider_ref: ref }]);
  runtime.generations().push(openGeneration());
  const attaching = runtime.coordinator.attachLiveProvider(runtime.entry());
  await settle();
  let drained = false;
  const drain = runtime.coordinator.drainDispatches().then(() => { drained = true; });
  await settle();
  assert.equal(drained, false);
  answer.reject(new Error("transport closed"));
  await assert.rejects(attaching, /transport closed/);
  await drain;

  runtime.take();
  for (const gate of ["paused", "handoff"] as const) {
    runtime.state[gate] = true;
    assert.equal(await runtime.coordinator.attachLiveProvider(runtime.entry()), null, gate);
    await runtime.coordinator.converge("agent-1");
    runtime.coordinator.request("agent-1");
    await runtime.coordinator.drainConvergence();
    assert.deepEqual(runtime.take(), [], gate);
    runtime.state[gate] = false;
  }
});

test("a detached daemon forgets its queue at once, and clearing the timers leaves none behind and starts every wait over", async () => {
  const started = deferred<ProviderActionHandle>();
  const busy = daemon({ spawn: async () => started.promise });
  busy.coordinator.request("agent-1");
  await settle();
  busy.coordinator.detachConvergence();
  await busy.coordinator.drainConvergence();
  assert.equal(busy.live.size, 0, "the drain did not wait for the native start");
  started.resolve(newHandle());
  await settle();
  assert.equal(busy.live.size, 1);

  // A generation that is alive with nothing to attach waits longer each time.
  const blocked = daemon({}, [{ provider_ref: ref }, {}]);
  blocked.generations().push(openGeneration());
  const pass = async () => { blocked.coordinator.clearRecovery("agent-1"); await blocked.coordinator.converge("agent-1"); };
  await pass();
  await pass();
  blocked.coordinator.scheduleRecovery("agent-2", 10);
  assert.deepEqual(blocked.created, [60_000, 120_000, 10]);
  assert.equal(blocked.timers.size, 2);
  blocked.coordinator.clearRecoveryTimers();
  assert.equal(blocked.timers.size, 0);
  await pass();
  assert.deepEqual(blocked.created, [60_000, 120_000, 10, 60_000]);
  blocked.coordinator.clearRecovery("agent-1");
  assert.equal(blocked.timers.size, 0);
});

test("the wait for the runtime check leaves no timer behind, whether the check passes, fails or never answers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cleared: unknown[] = [];
  const armed: unknown[] = [];
  const arm = globalThis.setTimeout, clear = globalThis.clearTimeout;
  t.mock.method(globalThis, "setTimeout", ((...args: Parameters<typeof setTimeout>) => { const timer = arm(...args); armed.push(timer); return timer; }) as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((timer: NodeJS.Timeout) => { cleared.push(timer); clear(timer); }) as typeof clearTimeout);
  const checks: Array<() => Promise<void>> = [async () => {}, async () => { throw new Error("digest mismatch"); }, () => new Promise(() => {})];
  for (const [index, verifyBundledRuntime] of checks.entries()) {
    const runtime = daemon({ verifyBundledRuntime });
    const launching = runtime.coordinator.converge("agent-1").catch(() => undefined);
    await settle();
    if (index === 2) { assert.equal(runtime.live.size, 0); t.mock.timers.tick(180_000); }
    await launching;
    assert.equal(runtime.live.size, index === 1 ? 0 : 1);
    assert.equal(armed.length, index + 1);
    assert.deepEqual(cleared, armed);
  }
});

test("an owed replacement and an owner notice are handled after the pass, and a refresh that fails is a failure of the pass", async () => {
  const runtime = daemon();
  runtime.options.refreshManagedRuntime = async () => ({ retryAfterMs: 3_000, notice: "Waiting for the current turn." });
  runtime.coordinator.request("agent-1");
  await runtime.coordinator.drainConvergence();
  assert.deepEqual(runtime.created, [3_000]);
  assert.equal(runtime.entry().activity?.at(-1)?.summary, "Waiting for the current turn.");
  runtime.coordinator.clearRecovery("agent-1");

  const failure = new Error("refresh failed");
  runtime.options.refreshManagedRuntime = async () => { throw failure; };
  runtime.coordinator.request("agent-1");
  await runtime.coordinator.drainConvergence();
  assert.deepEqual(runtime.failures, [{ entryId: "agent-1", error: failure }]);
  assert.equal(runtime.timers.size, 0);
});
