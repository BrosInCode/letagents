/**
 * What provider execution needs from the rest of the daemon. Every part of it
 * declares the slice it uses, and all of them are given the one options object
 * the daemon built, so a port is always read when it is called.
 */
import type { ConvergencePacing } from "../convergence-pacer.js";
import type { WorkDurabilityStore } from "../durability-store.js";
import type { EphemeralWorkspaceProvisioner } from "../ephemeral-workspace-provisioner.js";
import type {
  ProviderActionHandle,
  ProviderActionPort,
  ProviderActionTerminal,
} from "../provider-action-port.js";
import type { ProviderInstallationToken } from "../provider-stream-coordinator.js";
import type { SupervisedAgentInboxStore } from "../supervised-agent-inbox-store.js";
import type { DaemonManifestEntry, ExecutionTerminalPayload } from "../types.js";
import type { WorkerBindingStore, WorkerSessionBinding } from "../worker-binding-store.js";
import type {
  BoundWorkerAuthorization,
  InstalledHostGrant,
  InstalledOpenModelCredential,
  MintedWorkerAuthorization,
} from "../worker-runtime-custody.js";
import type { GitCommand, WorkspaceProvisioner } from "../workspace-provisioner.js";

export type CommitFence = (commit: () => Promise<void>) => Promise<void>;

export type ConvergenceRequestKind = "owned" | "rehydration";

export type ProviderExecutionConfiguration = {
  provider: string;
  model: string | null;
  reasoning_effort: DaemonManifestEntry["reasoning_effort"];
  permission_profile_id: string | null;
  provider_launch_policy: unknown;
  config_revision: number;
  runtime_configuration_revision: number;
  /** The owner says this Open Model agent's model reads images. Absent is off. */
  image_input?: boolean;
};

export type ProviderExecutionStore = {
  pendingRuntimeRecovery(agentId: string): Promise<unknown>;
  /** Archive what the agent's exited runtimes left unfinished in its execution record. Resolves with the runtimes archived. */
  archiveExitedRuntimes?(agentId: string, commitFence: CommitFence): Promise<string[]>;
  getEntry(entryId: string, activityMode?: "full" | "summary"): Promise<DaemonManifestEntry | undefined>;
  getEntryWithVersion(entryId: string, activityMode?: "full" | "summary"): Promise<{ entry: DaemonManifestEntry; version: number } | undefined>;
  getAgentConfiguration(entryId: string): Promise<ProviderExecutionConfiguration | undefined>;
  readRuntimeLifecycleAuthority(input: {
    agentId: string;
    executionGenerationId: string;
    providerConnection: NonNullable<ProviderActionHandle["providerConnection"]>;
    configurationRevision: number;
  }): Promise<"typed" | null>;
  replaceEntry(
    expectedVersion: number,
    entry: DaemonManifestEntry,
    commitFence: CommitFence,
  ): Promise<{ version: number }>;
  markRuntimeConfigurationApplied(
    expectedVersion: number,
    input: {
      agentId: string;
      executionGenerationId: string;
      appliedRevision: number;
    },
    commitFence: CommitFence,
  ): Promise<{ version: number }>;
  checkpointProviderBirth(
    expectedVersion: number,
    input: {
      entry: DaemonManifestEntry;
      executionGenerationId: string;
      providerConnection: NonNullable<ProviderActionHandle["providerConnection"]>;
      appliedRevision: number;
      managedLaunchContract?: string;
      requestedAuthorityMode: "typed";
      observedAtMs: number;
    },
    commitFence: CommitFence,
  ): Promise<{ version: number; entry: DaemonManifestEntry; authorityMode: "typed" | null }>;
};

export type ProviderExecutionDurability = Pick<
  WorkDurabilityStore,
  | "getAttempt"
  | "createAttempt"
  | "startGeneration"
  | "recordTerminal"
  | "releaseTerminalExecutionFence"
  | "recoverExecutionFence"
  | "checkpoint"
>;

export type ProviderExecutionStreams = {
  liveHandles: Map<string, ProviderActionHandle>;
  get(entryId: string): ProviderActionHandle | undefined;
  currentInstallation(entryId: string): ProviderInstallationToken | undefined;
  remove(installation: ProviderInstallationToken): boolean;
  install(
    entryId: string,
    handle: ProviderActionHandle,
    executionGenerationId: string,
    mayStartDelivery?: () => boolean,
  ): Promise<void>;
  fenceTerminalOnce(handle: ProviderActionHandle, actionId: string): Promise<void>;
};

export type ProviderExecutionCoordinatorOptions = {
  provider: ProviderActionPort;
  /** Test-only: the bound on the runtime_verify wait. */
  runtimeVerifyWaitMs?: number;
  store: ProviderExecutionStore;
  durability: ProviderExecutionDurability;
  bindings: Pick<WorkerBindingStore, "get" | "credentialFor" | "supervisedWorkerSession" | "openExecutionWithoutBinding">;
  streams: ProviderExecutionStreams;
  authority: {
    isHandoffScheduled(): boolean;
    isDispatchPaused?(): boolean;
    currentDaemonGeneration(): number;
    assertCurrent(): Promise<void>;
    ownsDaemonGeneration(expectedGeneration: number): Promise<boolean>;
    fenceCommit: CommitFence;
    serializeManifestMutation<T>(operation: () => Promise<T>): Promise<T>;
    serializeManifestCommit<T>(operation: () => Promise<T>): Promise<T>;
  };
  concurrency: {
    currentControlEpoch(entryId: string): number;
    serializeEntry<T>(entryId: string, operation: () => Promise<T>): Promise<T>;
  };
  notifyProgressChanged?(): void;
  /** Start-up progress changed; it carries no receipts, so no capture refresh is needed. */
  notifyLaunchProgressChanged?(): void;
  /**
   * Called inside the commit lane right after a retiring daemon checkpointed
   * an entry's provider birth outside the manifest lane: batched activity
   * admitted earlier must never be written over that record.
   */
  retirePendingActivity?(entryId: string): void;
  updateManifestEntry(
    entryId: string,
    update: (entry: DaemonManifestEntry) => DaemonManifestEntry,
  ): Promise<DaemonManifestEntry>;
  transition(
    entryId: string,
    observedState: DaemonManifestEntry["observed_state"],
    condition: DaemonManifestEntry["condition"],
    cause: string,
    actor: string,
    reconciliation?: DaemonManifestEntry["reconciliation"],
    expectedVersion?: number,
  ): Promise<void>;
  terminalPayload(terminal: ProviderActionTerminal, actor: string, connection?: ProviderActionHandle["providerConnection"]): ExecutionTerminalPayload;
  settleRuntimeApprovals(entryId: string): Promise<void>;
  /** Resolves with when to converge again while a replacement is still owed, and what to tell the owner meanwhile. */
  refreshManagedRuntime?(entryId: string): Promise<void | { retryAfterMs: number; notice?: string }>;
  /** The entry's runtime has exited and that exit is still being recorded. Whoever records it converges the entry again. */
  exitSettling?(entryId: string): boolean;
  observeProviderExit(
    entryId: string,
    terminal: ProviderActionTerminal,
    actor: string,
    executionGenerationId?: string,
    handle?: ProviderActionHandle,
  ): Promise<void>;
  completeTurnControlForRuntimeRecovery(entry: DaemonManifestEntry): Promise<DaemonManifestEntry>;
  delivery: {
    stop(entryId: string): Promise<unknown>;
    start(entryId: string, mode?: "ensure" | "wake"): Promise<unknown>;
    /** The room refuses the bearer this agent's delivery polls with. */
    roomRefusesAccess?(entryId: string): boolean;
  };
  inbox: {
    head: SupervisedAgentInboxStore["head"];
    cursor(entryId: string): Promise<{
      agent_id: string;
      room_id: string;
      last_observed_message_id: string | null;
    } | null>;
  };
  host: {
    requiresGrant(entry: DaemonManifestEntry): boolean | Promise<boolean>;
    currentGrant(entry: DaemonManifestEntry): InstalledHostGrant | null;
    ensureGrantFresh(entry: DaemonManifestEntry): Promise<InstalledHostGrant | null>;
    mintAuthorization(entry: DaemonManifestEntry): Promise<MintedWorkerAuthorization | null>;
    recordMintedSession(
      entry: DaemonManifestEntry,
      executionGenerationId: string,
      authorization: MintedWorkerAuthorization,
    ): Promise<BoundWorkerAuthorization | null>;
    mintSession(
      entry: DaemonManifestEntry,
      executionGenerationId: string,
    ): Promise<BoundWorkerAuthorization | null>;
    bindMintedSession(
      entryId: string,
      session: BoundWorkerAuthorization,
      mayPublish?: () => boolean,
    ): Promise<void>;
    awaitsBindingConfirmation(entryId: string, executionGenerationId: string): boolean;
    confirmExactBinding(entryId: string, mayPublish: () => boolean): Promise<void>;
    bearerNeedsRotation(entry: DaemonManifestEntry, binding: WorkerSessionBinding): Promise<boolean>;
    blockExpiredAuthority(entry: DaemonManifestEntry, detail: string): Promise<void>;
    currentOpenModelCredential(
      entryId: string,
      daemonGeneration: number,
    ): InstalledOpenModelCredential | null;
    recordBindingRecoveryFailure(
      entryId: string,
      executionGenerationId: string,
      error: unknown,
    ): Promise<void>;
    clearSuccessfulRecovery(entryId: string): void;
  };
  workspace: {
    ephemeral: Pick<EphemeralWorkspaceProvisioner, "provision" | "ensureRepository">;
    git: Pick<WorkspaceProvisioner, "provision">;
    gitCommand: GitCommand;
  };
  socketPath: string;
  autoConverge: boolean;
  nowMs(): number;
  recordSchedulerFailure(entryId: string, error: unknown, actor: string): Promise<void>;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  /** Daemon-wide limit on concurrent cold provider launches. */
  pacing?: ConvergencePacing;
};
