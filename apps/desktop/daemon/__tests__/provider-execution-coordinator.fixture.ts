// Shared fixtures for the provider execution coordinator tests, split out of provider-execution-coordinator.test.ts.
// It is not a test file: the *.test.ts glob does not match it.
import assert from "node:assert/strict";
import { ProviderExecutionCoordinator, type ProviderExecutionCoordinatorOptions } from "../provider-execution-coordinator.js";
import { ManifestConflictError } from "../manifest-store.js";
import type {
  ProviderActionHandle,
  ProviderActionPort,
  ProviderActionTerminal,
} from "../provider-action-port.js";
import type { DaemonManifestEntry, ExecutionTerminalPayload, TaskWorkAttempt } from "../types.js";
import type { ProviderInstallationToken } from "../provider-stream-coordinator.js";

export const baseEntry = (): DaemonManifestEntry => ({
  id: "agent-1",
  room_id: "room-1",
  display_name: "Agent",
  provider: "codex",
  model: null,
  charter: "Help",
  desired_state: "running",
  observed_state: "absent",
  condition: "none",
  permission_profile_id: "full_access",
  provider_launch_policy: {},
  created_by: "test",
  created_at: "2026-08-26T00:00:00.000Z",
  workspace_path: "/tmp/work",
  work_attempt_id: "attempt-1",
});

export const returnedHandle: ProviderActionHandle = {
  workAttemptId: "attempt-1",
  pid: 4242,
  providerContinuationId: "continuation-1",
  providerConnection: {
    kind: "codex_app_server",
    url: "http://127.0.0.1:4242",
    pid: 4242,
    processIdentity: "birth-4242",
  },
  appliedConfigurationRevision: 1,
  observedState: "working",
};

export const openModelHandle: ProviderActionHandle = {
  ...returnedHandle,
  providerConnection: {
    kind: "opencode_server",
    url: "http://127.0.0.1:4343",
    pid: 4343,
    processIdentity: "birth-4343",
    serverAuthPath: "/tmp/opencode-auth.json",
  },
};

export const claudeHandle: ProviderActionHandle = {
  ...returnedHandle,
  providerConnection: {
    kind: "claude_cli",
    pid: 4444,
    processIdentity: "birth-4444",
  },
};

export function terminal(current: ProviderActionHandle): ProviderActionTerminal {
  return {
    endedAt: "2026-08-26T00:00:02.000Z",
    exitCode: 0,
    signal: null,
    terminalCause: "stopped",
    providerContinuationId: current.providerContinuationId,
  };
}

export function provider(overrides: Partial<ProviderActionPort> = {}): ProviderActionPort {
  return {
    capabilities: async () => ({
      deliveryModes: ["mcp_polling", "daemon_inbox"],
      resume: false,
      midTurnInjection: false,
      transcriptAccess: false,
      permissionPromptBridging: false,
      survivesRestart: false,
    }),
    spawn: async () => returnedHandle,
    attach: async () => null,
    attachAction: async () => ({ state: "absent" }),
    resume: async () => returnedHandle,
    poke: async () => {},
    stop: async (current) => terminal(current),
    onExit: async () => () => {},
    ...overrides,
  };
}

export function harness(input: {
  provider?: ProviderActionPort;
  entry?: DaemonManifestEntry;
  handoff?: boolean;
  controlEpoch?: number;
  frozenAuthorityMode?: "legacy" | "typed_shadow" | "typed" | null;
  currentInstallation?: (entryId: string) => ProviderInstallationToken | undefined;
  workspaceIdentity?: TaskWorkAttempt["workspace_identity"];
} = {}) {
  let manifestEntry = input.entry ?? baseEntry();
  let agentVersion = 1;
  let handoff = input.handoff ?? false;
  let controlEpoch = input.controlEpoch ?? 0;
  let frozenAuthorityMode: "legacy" | "typed_shadow" | "typed" | null =
    input.frozenAuthorityMode !== undefined
      ? input.frozenAuthorityMode
      : manifestEntry.provider_ref?.provider_connection?.pid != null ? "typed" : null;
  const liveHandles = new Map<string, ProviderActionHandle>();
  const installed: ProviderActionHandle[] = [];
  const stoppedDelivery: string[] = [];
  const observedTerminals: ProviderActionTerminal[] = [];
  const terminalWrites: Array<{ executionGenerationId: string; terminal: ExecutionTerminalPayload }> = [];
  const checkpoints: Array<{ room_cursor: string | null; provider_continuation_id: string | null }> = [];
  const executionGenerations: Array<{
    execution_generation_id: string;
    work_attempt_id: string;
    started_at: string;
    actor: string;
    generation: number;
    terminal: ExecutionTerminalPayload | null;
  }> = [];
  const port = input.provider ?? provider();
  const options: ProviderExecutionCoordinatorOptions = {
    settleRuntimeApprovals: async () => {},
    provider: port,
    store: {
      pendingRuntimeRecovery: async () => null,
      load: async () => ({ entries: [manifestEntry], versions: { [manifestEntry.id]: agentVersion } }),
      getEntry: async (entryId) => entryId === manifestEntry.id ? manifestEntry : undefined,
      getEntryWithVersion: async (entryId) => entryId === manifestEntry.id ? { entry: manifestEntry, version: agentVersion } : undefined,
      getAgentConfiguration: async () => ({
        provider: manifestEntry.provider,
        model: manifestEntry.model,
        reasoning_effort: null,
        permission_profile_id: manifestEntry.permission_profile_id,
        provider_launch_policy: manifestEntry.provider_launch_policy,
        config_revision: 1,
        runtime_configuration_revision: 1,
      }),
      readRuntimeLifecycleAuthority: async () => frozenAuthorityMode,
      checkpointProviderBirth: async (expectedVersion, input, commitFence) => {
        assert.equal(expectedVersion, agentVersion);
        await commitFence(async () => {
          manifestEntry = input.entry;
          agentVersion += 1;
        });
        if (input.providerConnection.pid !== null && frozenAuthorityMode === null) {
          frozenAuthorityMode = input.requestedAuthorityMode;
        }
        return {
          version: agentVersion,
          entry: manifestEntry,
          authorityMode: input.providerConnection.pid === null
            ? null
            : frozenAuthorityMode,
        };
      },
      replaceEntry: async (expectedVersion, updated, commitFence) => {
        assert.equal(expectedVersion, agentVersion);
        await commitFence(async () => {
          manifestEntry = updated;
          agentVersion += 1;
        });
        return { version: agentVersion };
      },
      markRuntimeConfigurationApplied: async (expectedVersion, _update, commitFence) => {
        assert.equal(expectedVersion, agentVersion);
        await commitFence(async () => { agentVersion += 1; });
        return { version: agentVersion };
      },
    },
    durability: {
      getAttempt: async () => ({
        work_attempt_id: "attempt-1",
        workspace_path: "/tmp/work",
        workspace_identity: input.workspaceIdentity ?? {
          repo: "repo",
          remote_url: "https://example.test/repo.git",
          resolved_revision: "a".repeat(40),
          bare_path: "/tmp/repo.git",
        },
        execution_generations: executionGenerations,
        checkpoints,
      }) as never,
      createAttempt: async () => { throw new Error("existing attempt must be reused"); },
      startGeneration: async (_workAttemptId, actor, generation) => {
        const execution = {
          execution_generation_id: `generation-${generation}`,
          work_attempt_id: "attempt-1",
          started_at: "2026-08-26T00:00:01.000Z",
          actor,
          generation,
          terminal: null,
        };
        executionGenerations.push(execution);
        return execution;
      },
      recordTerminal: async (_workAttemptId, executionGenerationId, payload) => {
        terminalWrites.push({ executionGenerationId, terminal: payload });
        const execution = executionGenerations.find(
          (candidate) => candidate.execution_generation_id === executionGenerationId,
        );
        if (execution) execution.terminal = payload;
        return execution as never;
      },
      releaseTerminalExecutionFence: async () => {},
      recoverExecutionFence: async () => {},
      checkpoint: async (_workAttemptId, checkpoint) => {
        checkpoints.push({
          room_cursor: checkpoint.room_cursor,
          provider_continuation_id: checkpoint.provider_continuation_id,
        });
        return {} as never;
      },
    },
    bindings: {
      get: async () => null,
      credentialFor: async () => null,
      supervisedWorkerSession: async () => null, openExecutionWithoutBinding: async () => null,
    },
    streams: {
      liveHandles,
      get: (entryId) => liveHandles.get(entryId),
      currentInstallation: input.currentInstallation ?? (() => undefined),
      remove: (entryId, expected) => {
        const current = liveHandles.get(entryId);
        if (!current || expected && current !== expected) return false;
        liveHandles.delete(entryId);
        return true;
      },
      install: async (entryId, current) => {
        installed.push(current);
        liveHandles.set(entryId, current);
      },
      stageWorkerBindingAfterResume: async () => {},
      fenceTerminalOnce: async (current, actionId) => {
        await port.stop(current, { actionId });
      },
    },
    authority: {
      isHandoffScheduled: () => handoff,
      currentDaemonGeneration: () => 7,
      assertCurrent: async () => {},
      ownsDaemonGeneration: async (generation) => !handoff && generation === 7,
      fenceCommit: async (commit) => {
        if (handoff) throw new Error("ordinary fence closed during handoff");
        await commit();
      },
      serializeManifestMutation: async (operation) => operation(),
      serializeManifestCommit: async (operation) => operation(),
    },
    concurrency: {
      currentControlEpoch: () => controlEpoch,
      serializeEntry: async (_entryId, operation) => operation(),
    },
    updateManifestEntry: async (_entryId, update) => {
      if (handoff) throw new (await import("../singleton.js")).DaemonFenceLostError("handoff");
      manifestEntry = update(manifestEntry);
      agentVersion += 1;
      return manifestEntry;
    },
    transition: async (entryId, observedState, condition, cause, _actor, reconciliation, expectedVersion) => {
      if (expectedVersion !== undefined && expectedVersion !== agentVersion) {
        throw new ManifestConflictError(`Agent ${entryId} version ${agentVersion} does not match expected ${expectedVersion}.`);
      }
      manifestEntry = {
        ...manifestEntry,
        observed_state: observedState,
        condition,
        last_error: condition === "none" ? null : cause,
        ...(reconciliation !== undefined ? { reconciliation } : {}),
      };
      agentVersion += 1;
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
    observeProviderExit: async (_entryId, value) => { observedTerminals.push(value); },
    completeTurnControlForRuntimeRecovery: async (current) => current,
    delivery: {
      stop: async (entryId) => { stoppedDelivery.push(entryId); },
      start: async () => {},
    },
    inbox: { head: async () => null, cursor: async () => ({ agent_id: "agent-1", room_id: "room-1", last_observed_message_id: "1" }) },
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
      currentOpenModelCredential: (entryId, daemonGeneration) => manifestEntry.provider === "open-model"
        ? { entryId, apiKey: "test-key", baseUrl: "https://models.example.test/v1", model: "test-model", daemonGeneration }
        : null,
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
    recordSchedulerFailure: async () => {},
  };
  const coordinator = new ProviderExecutionCoordinator(options);
  return {
    coordinator,
    options,
    liveHandles,
    installed,
    stoppedDelivery,
    observedTerminals,
    terminalWrites,
    checkpoints,
    executionGenerations,
    entry: () => manifestEntry,
    setEntry: (next: DaemonManifestEntry) => { manifestEntry = next; agentVersion += 1; },
    setHandoff: (next: boolean) => { handoff = next; },
    bumpControlEpoch: () => { controlEpoch += 1; },
  };
}
