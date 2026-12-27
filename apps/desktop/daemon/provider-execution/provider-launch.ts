import {
  UNATTACHABLE_GENERATION_RECHECK_MAX_MS,
  UNATTACHABLE_GENERATION_RECHECK_MS,
  WORKSPACE_REPOSITORY_RETRY_MAX_MS,
  WORKSPACE_REPOSITORY_RETRY_MS,
  computeCappedBackoffMs,
  recordedProcessState,
} from "../convergence-policy.js";
import { supervisedProviderLabel } from "../cloud-http.js";
import { isEphemeralWorkspaceMarker } from "../ephemeral-workspace-provisioner.js";
import { launchProgress } from "../launch-progress.js";
import type { ProviderActionHandle } from "../provider-action-port.js";
import { deriveProviderConfigurationSnapshot, entryLaunchPolicy } from "../provider-configuration.js";
import {
  assertSupervisedPermissionProfileAvailable,
  assertSupervisedRentalPermissionProfileAvailable,
} from "../supervised-permission-profiles.js";
import { turnStartLatency } from "../turn-start-latency.js";
import type { DaemonManifestEntry } from "../types.js";
import type { BoundWorkerAuthorization } from "../worker-runtime-custody.js";
import { providerAcquisitionIdentity, providerAcquisitionEvidence } from "../../../../shared/provider-acquisition-evidence.mjs";
import type { AttachedProviderConvergence } from "./attached-provider.js";
import { launchEntryIfCurrent, launchVersionedEntryIfCurrent, loadVersionedEntry } from "./current-entry.js";
import type { DispatchReservations } from "./dispatch-reservations.js";
import type { LaunchAdmissions } from "./launch-admission.js";
import type { LaunchNotices } from "./launch-notices.js";
import { launchRequest } from "./launch-request.js";
import type {
  ProviderExecutionCoordinatorOptions,
  ProviderExecutionDurability,
  ProviderExecutionStore,
  ProviderExecutionStreams,
} from "./ports.js";
import type { ProviderBirthJournal } from "./provider-birth.js";
import { INCOMPLETE_PROCESS_REF_ERROR, frozenLifecycleAuthority, providerRef } from "./provider-refs.js";
import type { RecoveryTimers } from "./recovery-timers.js";
import type { ReturnedProviderFence } from "./returned-provider-fence.js";

/**
 * The longest a launch waits for the daemon's background check of the bundled
 * MCP runtime. That check only spares the launch its own first hash, which runs
 * regardless; a filesystem that never answers must not hold launches forever.
 */
const RUNTIME_VERIFY_WAIT_MS = 180_000;
const UNATTACHABLE_GENERATION_CAUSE = "durable execution generation remains live without an attachable provider handle";
const UNPROVEN_PREDECESSOR_CAUSE = "the earlier provider process is not proven gone after its recorded end; no replacement starts until it is";

export type ProviderLaunchOptions = Pick<
  ProviderExecutionCoordinatorOptions,
  | "runtimeVerifyWaitMs"
  | "notifyProgressChanged"
  | "notifyLaunchProgressChanged"
  | "transition"
  | "terminalPayload"
  | "completeTurnControlForRuntimeRecovery"
  | "socketPath"
  | "nowMs"
  | "pacing"
> & {
  provider: Pick<
    ProviderExecutionCoordinatorOptions["provider"],
    "capabilities" | "spawn" | "resume" | "stopRef" | "verifyBundledRuntime"
  >;
  store: Pick<
    ProviderExecutionStore,
    "pendingRuntimeRecovery" | "getEntryWithVersion" | "getAgentConfiguration" | "readRuntimeLifecycleAuthority"
  >;
  durability: Pick<
    ProviderExecutionDurability,
    "getAttempt" | "startGeneration" | "recordTerminal" | "releaseTerminalExecutionFence" | "checkpoint"
  >;
  bindings: Pick<ProviderExecutionCoordinatorOptions["bindings"], "get">;
  streams: Pick<ProviderExecutionStreams, "install">;
  authority: Pick<
    ProviderExecutionCoordinatorOptions["authority"],
    "isHandoffScheduled" | "isDispatchPaused" | "currentDaemonGeneration" | "ownsDaemonGeneration"
  >;
  concurrency: Pick<ProviderExecutionCoordinatorOptions["concurrency"], "currentControlEpoch">;
  inbox: Pick<ProviderExecutionCoordinatorOptions["inbox"], "head">;
  host: Pick<
    ProviderExecutionCoordinatorOptions["host"],
    | "requiresGrant"
    | "currentGrant"
    | "mintAuthorization"
    | "recordMintedSession"
    | "bindMintedSession"
    | "currentOpenModelCredential"
    | "recordBindingRecoveryFailure"
    | "clearSuccessfulRecovery"
  >;
  workspace: { ephemeral: Pick<ProviderExecutionCoordinatorOptions["workspace"]["ephemeral"], "ensureRepository"> };
};

/** The other parts of provider execution that one launch goes through. */
export type ProviderLaunchParts = {
  recovery: Pick<RecoveryTimers, "schedule">;
  notices: Pick<LaunchNotices, "record" | "archiveExitedRuntimes">;
  admissions: Pick<LaunchAdmissions, "identity" | "recordFailure" | "forget">;
  dispatches: Pick<DispatchReservations, "reserve">;
  births: Pick<ProviderBirthJournal, "persistDispatchedProvider">;
  returnedProviders: Pick<
    ReturnedProviderFence,
    "terminalizeUnlaunchedGeneration" | "fenceUnpersistedReturnedProvider" | "revalidateReturnedProviderControl"
  >;
  attached: Pick<AttachedProviderConvergence, "converge">;
};

/** Starts or resumes a native process, from the proof that no earlier one still runs to the installed handle. */
export class ProviderLaunch {
  private readonly unattachableRechecks = new Map<string, number>();
  private readonly workspaceRepositoryRetries = new Map<string, number>();

  constructor(
    private readonly options: ProviderLaunchOptions,
    private readonly parts: ProviderLaunchParts,
  ) {}

  /** The next wait for this agent's room-only workspace is the shortest one. */
  forgetWorkspaceRetries(entryId: string): void {
    this.workspaceRepositoryRetries.delete(entryId);
  }

  /** Every wait of every agent starts at its shortest again. */
  forgetWaits(): void {
    this.unattachableRechecks.clear();
    this.workspaceRepositoryRetries.clear();
  }

  async launch(
    initialEntry: DaemonManifestEntry,
    initialVersion: number,
    initialControlEpoch: number,
    markEnsureDelivery: () => void,
  ): Promise<void> {
    // Unresolved native dispatch may recover its exact handle, never replay in a successor.
    if (await this.options.store.pendingRuntimeRecovery(initialEntry.id)) return;
    const launchTiming = turnStartLatency.beginLaunch(initialEntry.id, initialEntry.provider);
    launchProgress.begin(initialEntry.id, () => (this.options.notifyLaunchProgressChanged ?? this.options.notifyProgressChanged)?.());
    let entry = initialEntry;
    let version = initialVersion;
    let launchControlEpoch = initialControlEpoch;
    const attempt = await this.options.durability.getAttempt(entry.work_attempt_id!);
    const activeExecution = attempt.execution_generations.find(
      (candidate) => candidate.terminal === null,
    );
    const resumableCursorLane = entry.provider === "cursor"
      && entry.delivery_mode === "daemon_inbox"
      && entry.provider_ref?.provider_connection?.kind === "cursor_cli";
    if (resumableCursorLane && !activeExecution) {
      const head = await this.options.inbox.head(entry.id);
      if (head?.room_id === entry.room_id && head.state === "blocked") {
        await this.options.transition(
          entry.id,
          "recovering",
          "coordination_blocked",
          head.last_error ?? "The failed Cursor delivery needs attention before its runtime can recover.",
          "daemon-convergence",
          undefined,
          version,
        );
        return;
      }
    }
    if (activeExecution && !resumableCursorLane) {
      // Repeated checks must not rewrite the manifest or append a notice each
      // time; only the first observation of this state is durable news.
      if (entry.observed_state !== "recovering" || entry.condition !== "coordination_blocked"
        || entry.last_error !== UNATTACHABLE_GENERATION_CAUSE) {
        await this.options.transition(
          entry.id,
          "recovering",
          "coordination_blocked",
          UNATTACHABLE_GENERATION_CAUSE,
          "daemon-convergence",
          undefined,
          version,
        );
      }
      const checks = (this.unattachableRechecks.get(entry.id) ?? 0) + 1;
      this.unattachableRechecks.set(entry.id, checks);
      this.parts.recovery.schedule(entry.id, computeCappedBackoffMs(
        checks,
        UNATTACHABLE_GENERATION_RECHECK_MS,
        UNATTACHABLE_GENERATION_RECHECK_MAX_MS,
      ));
      return;
    }
    if (!await this.retireUnprovenPredecessor(entry)) return;
    this.unattachableRechecks.delete(entry.id);
    const currentAfterPredecessor = await launchVersionedEntryIfCurrent(this.options, entry.id, launchControlEpoch);
    if (!currentAfterPredecessor) return;
    entry = currentAfterPredecessor.entry;
    version = currentAfterPredecessor.version;
    await this.parts.notices.archiveExitedRuntimes(entry.id);
    if (!activeExecution && entry.turn_control && entry.turn_control.status !== "completed") {
      entry = await this.options.completeTurnControlForRuntimeRecovery(entry);
    }
    const priorBinding = entry.provider_ref
      ? await this.options.bindings.get(entry.id)
      : null;
    const resumeWorker = priorBinding
      && priorBinding.room_id === entry.room_id
      && priorBinding.work_attempt_id === attempt.work_attempt_id
      ? {
          agentSessionId: priorBinding.agent_session_id,
          apiUrl: priorBinding.api_url,
          roomCursor: priorBinding.room_cursor ?? null,
        }
      : null;
    const ref = entry.provider_ref ? await providerRef(this.options, entry, await frozenLifecycleAuthority(this.options, entry) ?? undefined) : null;
    const requiresGrant = await this.options.host.requiresGrant(entry);
    const mintedAuthorization = requiresGrant
      ? await this.options.host.mintAuthorization(entry)
      : null;
    if (requiresGrant && !mintedAuthorization) return;
    const currentAfterMint = await launchVersionedEntryIfCurrent(this.options, entry.id, launchControlEpoch);
    if (!currentAfterMint) return;
    entry = currentAfterMint.entry;
    version = currentAfterMint.version;
    const capabilities = await this.options.provider.capabilities(
      attempt.work_attempt_id,
      entry.provider,
    );
    const currentAfterCapabilities = await launchVersionedEntryIfCurrent(
      this.options,
      entry.id,
      launchControlEpoch,
    );
    if (!currentAfterCapabilities) return;
    entry = currentAfterCapabilities.entry;
    version = currentAfterCapabilities.version;
    const deliveryMode = entry.delivery_mode ?? "daemon_inbox";
    if (capabilities.deliveryModes && !capabilities.deliveryModes.includes(deliveryMode)) {
      await this.options.transition(
        entry.id,
        "failed",
        "coordination_blocked",
        `${supervisedProviderLabel(entry.provider)} does not support ${deliveryMode} room delivery.`,
        "daemon-convergence",
        undefined,
        version,
      );
      return;
    }
    const requestedAuthorityMode = "typed" as const;
    const resumed = Boolean(ref && capabilities.resume);
    if (requiresGrant) {
      const grant = this.options.host.currentGrant(entry);
      if (!grant || !await this.options.authority.ownsDaemonGeneration(grant.daemonGeneration)) return;
    }
    if (isEphemeralWorkspaceMarker(attempt.workspace_identity)) {
      // A room-only workspace made by an older version gets its own
      // repository before any provider starts in it. This runs before the
      // entry says "starting": a failure is reported and retried, instead of
      // leaving the agent starting with nothing to wake it.
      try {
        await this.options.workspace.ephemeral.ensureRepository(attempt.workspace_path);
        this.workspaceRepositoryRetries.delete(entry.id);
      } catch (error) {
        const retries = (this.workspaceRepositoryRetries.get(entry.id) ?? 0) + 1;
        const delayMs = computeCappedBackoffMs(
          retries,
          WORKSPACE_REPOSITORY_RETRY_MS,
          WORKSPACE_REPOSITORY_RETRY_MAX_MS,
        );
        await this.options.transition(
          entry.id,
          "failed",
          "coordination_blocked",
          `Could not prepare the agent's room-only workspace (${error instanceof Error ? error.message : String(error)}). Retrying in ${Math.round(delayMs / 1000)} seconds.`,
          "daemon-convergence",
          undefined,
          version,
        );
        this.workspaceRepositoryRetries.set(entry.id, retries);
        this.parts.recovery.schedule(entry.id, delayMs);
        return;
      }
    }
    await this.options.transition(
      entry.id,
      entry.provider_ref ? "recovering" : "starting",
      "none",
      entry.provider_ref
        ? "recovering durable provider continuation"
        : "starting daemon-owned provider",
      "daemon-convergence",
      undefined,
      version,
    );
    const currentAfterTransition = await launchEntryIfCurrent(
      this.options,
      entry.id,
      launchControlEpoch,
    );
    if (!currentAfterTransition) return;
    entry = currentAfterTransition;
    if (requiresGrant) {
      const grant = this.options.host.currentGrant(entry);
      if (!grant || !await this.options.authority.ownsDaemonGeneration(grant.daemonGeneration)) return;
    }
    const launchConfiguration = await this.options.store.getAgentConfiguration(entry.id);
    if (!launchConfiguration) {
      throw new Error("Agent configuration disappeared before provider launch.");
    }
    const permissionProfileId = entry.id.startsWith("supervised_rental_")
      ? assertSupervisedRentalPermissionProfileAvailable(
          launchConfiguration.provider,
          launchConfiguration.permission_profile_id,
          entry.id,
        )
      : assertSupervisedPermissionProfileAvailable(
          launchConfiguration.provider,
          launchConfiguration.permission_profile_id,
        );
    const launchSnapshot = deriveProviderConfigurationSnapshot({
      supervisorEntryId: entry.id,
      provider: launchConfiguration.provider,
      model: launchConfiguration.model,
      reasoningEffort: launchConfiguration.reasoning_effort ?? null,
      permissionProfileId,
      configurationRevision: launchConfiguration.config_revision,
      // A rental never carries its owner's own setup, whatever is stored.
    }, entryLaunchPolicy({ id: entry.id, provider: launchConfiguration.provider, deliveryMode: entry.delivery_mode }, launchConfiguration.provider_launch_policy));
    const openModelCredential = entry.provider === "open-model"
      ? this.options.host.currentOpenModelCredential(
          entry.id,
          this.options.authority.currentDaemonGeneration(),
        )
      : null;
    if (entry.provider === "open-model"
      && (!openModelCredential
        || openModelCredential.daemonGeneration
          !== this.options.authority.currentDaemonGeneration())) {
      throw new Error("Waiting for desktop Open Model credential handoff.");
    }
    const reusesActiveCursorExecution = Boolean(resumableCursorLane && activeExecution);
    const generationNumber = reusesActiveCursorExecution
      ? activeExecution!.generation
      : attempt.execution_generations.reduce(
          (max, candidate) => Math.max(max, candidate.generation),
          0,
        ) + 1;
    if (this.options.authority.isDispatchPaused?.()) return;
    const execution = reusesActiveCursorExecution
      ? activeExecution!
      : await this.options.durability.startGeneration(
          attempt.work_attempt_id,
          "daemon-provider",
          generationNumber,
        );
    if (reusesActiveCursorExecution && priorBinding
      && priorBinding.execution_generation_id !== execution.execution_generation_id) {
      throw new Error(
        "Process-less Cursor recovery found a worker binding for a different execution generation.",
      );
    }
    // No provider was asked to start yet. A generation left open by a failure
    // here would be taken for a live process by every later pass.
    const closeAfterFailure = async (): Promise<void> => {
      if (reusesActiveCursorExecution) return;
      try {
        await this.parts.returnedProviders.terminalizeUnlaunchedGeneration(
          attempt,
          execution.execution_generation_id,
          generationNumber,
          execution.started_at,
        );
      } catch (cleanupError) {
        // The launch's own error is the one to report; the next pass closes the generation.
        console.warn("[provider_execution] unlaunched_generation_not_closed", JSON.stringify({
          entryId: entry.id, executionGenerationId: execution.execution_generation_id,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        }));
      }
    };
    let currentAfterGeneration: DaemonManifestEntry | null;
    try {
      currentAfterGeneration = await launchEntryIfCurrent(this.options, entry.id, launchControlEpoch);
    } catch (error) {
      await closeAfterFailure();
      throw error;
    }
    if (!currentAfterGeneration || this.options.authority.isDispatchPaused?.()) {
      if (!reusesActiveCursorExecution) {
        await this.parts.returnedProviders.terminalizeUnlaunchedGeneration(
          attempt,
          execution.execution_generation_id,
          generationNumber,
          execution.started_at,
        );
      }
      return;
    }
    let mintedHostSession: BoundWorkerAuthorization | null = null;
    let releaseLaunchSlot: () => void = () => {};
    let spawn: ReturnType<typeof launchRequest>;
    let acquisition: ReturnType<typeof providerAcquisitionIdentity>;
    try {
      spawn = launchRequest({
        entry,
        attempt,
        executionGenerationId: execution.execution_generation_id,
        generationNumber,
        launchSnapshot,
        launchConfiguration,
        requestedAuthorityMode,
        resumeWorker,
        openModelCredential,
        socketPath: this.options.socketPath,
        onProgress: () => this.options.notifyProgressChanged?.(),
        // A provider whose remaining startup is a remote model turn (Claude's
        // bootstrap) returns its launch slot as soon as its process is up.
        onNativeStarted: () => {
          launchTiming?.mark("process");
          launchProgress.mark(entry.id, "process");
          releaseLaunchSlot();
        },
      });
      acquisition = providerAcquisitionIdentity(launchSnapshot.provider, spawn, resumed ? ref!.providerContinuationId : null);
    } catch (error) {
      await closeAfterFailure();
      throw error;
    }
    let handle: ProviderActionHandle | null = null;
    let providerPersisted = false;
    let providerDispatched = false;
    let unpersistedReturnedProviderFenced = false;
    try {
      if (mintedAuthorization) {
        mintedHostSession = await this.options.host.recordMintedSession(
          entry,
          execution.execution_generation_id,
          mintedAuthorization,
        );
        if (!mintedHostSession) throw new Error("Waiting for desktop credential handoff.");
        Object.assign(spawn, {
          supervisorWorkerSession: {
            agentSessionId: mintedHostSession.agentSessionId,
            apiUrl: mintedHostSession.apiUrl,
            roomCursor: null,
          },
        });
      }
      // Cold launches share a daemon-wide limit. The slot is taken before the
      // final authority check below, so a launch that queued behind other
      // agents is checked again, and its own startup budget starts only once
      // it is admitted. It covers the local process start; see onNativeStarted.
      launchTiming?.mark("prepare");
      launchProgress.mark(entry.id, "prepare");
      // The sealed MCP runtime's integrity check runs once per daemon, in the
      // background from daemon start. A launch that comes before it has
      // finished waits for it here, before it takes a launch slot, so the
      // wait is reported as its own phase and holds no slot another agent
      // could use. A failed check ends the launch here, as it would in spawn.
      const runtimeVerification = this.options.provider.verifyBundledRuntime?.();
      if (runtimeVerification) await boundedRuntimeVerification(runtimeVerification, this.options.runtimeVerifyWaitMs ?? RUNTIME_VERIFY_WAIT_MS);
      launchTiming?.mark("runtime_verify");
      launchProgress.mark(entry.id, "runtime_verify");
      releaseLaunchSlot = this.options.pacing ? await this.options.pacing.acquire("launch", entry.id) : () => {};
      launchTiming?.mark("slot_wait");
      launchProgress.mark(entry.id, "slot_wait");
      // Capture consumed inputs before the final existing authority check. No
      // new await is inserted between that check and native dispatch.
      const admission = await this.parts.admissions.identity(initialEntry, launchControlEpoch, launchConfiguration,
        mintedAuthorization?.authority.grant ?? this.options.host.currentGrant(entry), openModelCredential);
      if (!await launchEntryIfCurrent(this.options, entry.id, launchControlEpoch) || this.options.authority.isDispatchPaused?.()) {
        if (!reusesActiveCursorExecution) {
          await this.parts.returnedProviders.terminalizeUnlaunchedGeneration(
            attempt,
            execution.execution_generation_id,
            generationNumber,
            execution.started_at,
          );
        }
        return;
      }
      const dispatchReservation = this.parts.dispatches.reserve(
        entry.id,
        execution.execution_generation_id,
      );
      let fatalReservationError: unknown;
      try {
        try {
          try {
            launchTiming?.mark("admission");
            launchProgress.mark(entry.id, "admission");
            handle = resumed
              ? await this.options.provider.resume(ref!, { ...spawn, resumeFrom: ref })
              : await this.options.provider.spawn(spawn);
            launchTiming?.markProcessReturned();
            launchProgress.markProcessReturned(entry.id);
          } catch (error) {
            if (admission) this.parts.admissions.recordFailure(entry.id, admission);
            throw error;
          } finally {
            releaseLaunchSlot();
          }
          this.parts.admissions.forget(entry.id);
          providerDispatched = true;
          if (handle.appliedConfigurationRevision !== launchSnapshot.configurationRevision
            // A process started with its owner's setup must say so: that is what later ends it when the owner turns it off.
            || (handle.ownerSetup === true) !== (launchSnapshot.homeHarness === true)) {
            throw new Error(
              "Provider launch did not attest the complete configuration snapshot.",
            );
          }
          await this.parts.births.persistDispatchedProvider(
            dispatchReservation.token,
            entry.id,
            handle,
            execution.execution_generation_id,
            launchSnapshot.configurationRevision,
            requestedAuthorityMode,
          );
          providerPersisted = true;
          // A retiring daemon owns only the atomic provider-birth checkpoint.
          // Its successor can reconcile the secondary attempt checkpoint from
          // that durable manifest without extending the handoff boundary.
          if (this.options.authority.isHandoffScheduled()) return;
          if (handle.launchNotices?.length) await this.parts.notices.record(entry.id, handle.launchNotices);
          await this.options.durability.checkpoint(attempt.work_attempt_id, {
            room_cursor: null,
            provider_continuation_id: handle.providerContinuationId,
          });
          let control = await this.parts.returnedProviders.revalidateReturnedProviderControl(
            entry.id,
            handle,
            execution.execution_generation_id,
            generationNumber,
            launchControlEpoch,
          );
          if (control === "handoff" || control === "fenced") return;
          launchControlEpoch = this.options.concurrency.currentControlEpoch(entry.id);
          if (this.options.authority.isHandoffScheduled()) return;
          await this.options.streams.install(
            entry.id,
            handle,
            execution.execution_generation_id,
            () => !mintedHostSession
              && !this.options.authority.isHandoffScheduled()
              && this.options.concurrency.currentControlEpoch(entry.id) === launchControlEpoch,
          );
          if (this.options.authority.isHandoffScheduled()) return;
          control = await this.parts.returnedProviders.revalidateReturnedProviderControl(
            entry.id,
            handle,
            execution.execution_generation_id,
            generationNumber,
            launchControlEpoch,
          );
          if (control === "handoff" || control === "fenced") return;
          launchControlEpoch = this.options.concurrency.currentControlEpoch(entry.id);
          if (mintedHostSession) {
            control = await this.parts.returnedProviders.revalidateReturnedProviderControl(
              entry.id,
              handle,
              execution.execution_generation_id,
              generationNumber,
              launchControlEpoch,
            );
            if (control === "handoff" || control === "fenced") return;
            launchControlEpoch = this.options.concurrency.currentControlEpoch(entry.id);
            try {
              await this.options.host.bindMintedSession(
                entry.id,
                mintedHostSession,
                () => !this.options.authority.isHandoffScheduled()
                  && this.options.concurrency.currentControlEpoch(entry.id)
                    === launchControlEpoch,
              );
            } catch (error) {
              if (this.options.authority.isHandoffScheduled()) return;
              control = await this.parts.returnedProviders.revalidateReturnedProviderControl(
                entry.id,
                handle,
                execution.execution_generation_id,
                generationNumber,
                launchControlEpoch,
              );
              if (control === "handoff" || control === "fenced") return;
              await this.options.host.recordBindingRecoveryFailure(
                entry.id,
                execution.execution_generation_id,
                error,
              );
              return;
            }
            if (this.options.authority.isHandoffScheduled()) return;
            control = await this.parts.returnedProviders.revalidateReturnedProviderControl(
              entry.id,
              handle,
              execution.execution_generation_id,
              generationNumber,
              launchControlEpoch,
            );
            if (control === "handoff" || control === "fenced") return;
            launchControlEpoch = this.options.concurrency.currentControlEpoch(entry.id);
          }
          control = await this.parts.returnedProviders.revalidateReturnedProviderControl(
            entry.id,
            handle,
            execution.execution_generation_id,
            generationNumber,
            launchControlEpoch,
          );
          if (control === "handoff" || control === "fenced") return;
          launchTiming?.mark("install");
          launchTiming?.complete(resumed ? "resume" : "fresh");
          launchProgress.mark(entry.id, "install");
        } catch (error) {
          if (providerDispatched && !providerPersisted && handle) {
            try {
              await this.parts.returnedProviders.fenceUnpersistedReturnedProvider(
                attempt,
                execution.execution_generation_id,
                generationNumber,
                handle,
              );
              unpersistedReturnedProviderFenced = true;
            } catch (cleanupError) {
              fatalReservationError = cleanupError;
              throw new AggregateError(
                [error, cleanupError],
                "Returned provider could not be journaled or exactly fenced.",
              );
            }
          }
          throw error;
        }
      } finally {
        dispatchReservation.release(fatalReservationError);
      }
    } catch (error) {
      // Each path below ends this launch: the start-up row says so, whether or not the error is rethrown.
      if (!(providerPersisted && this.options.authority.isHandoffScheduled())) launchProgress.fail(entry.id, error);
      if (reusesActiveCursorExecution && !providerPersisted) {
        await this.options.host.recordBindingRecoveryFailure(
          entry.id,
          execution.execution_generation_id,
          error,
        );
        return;
      }
      if (providerPersisted && this.options.authority.isHandoffScheduled()) return;
      if (providerPersisted) {
        await this.options.host.recordBindingRecoveryFailure(
          entry.id,
          execution.execution_generation_id,
          error,
        );
        return;
      }
      if (providerDispatched || unpersistedReturnedProviderFenced) throw error;
      const acquired = providerAcquisitionEvidence(error, acquisition);
      const terminal = this.options.terminalPayload(acquired?.terminal ?? {
        endedAt: new Date().toISOString(),
        exitCode: null,
        signal: null,
        terminalCause: "protocol_error",
        providerContinuationId: entry.provider_ref?.provider_continuation_id ?? null,
      }, "daemon-provider", acquired?.connection);
      try {
        await this.options.durability.recordTerminal(
          attempt.work_attempt_id,
          execution.execution_generation_id,
          {
            ...terminal,
            generation: generationNumber,
            actor: "daemon-provider",
          },
        );
        await this.options.durability.releaseTerminalExecutionFence(
          attempt.work_attempt_id,
          execution.execution_generation_id,
        );
      } catch (cleanupError) {
        const launchMessage = error instanceof Error
          ? error.message
          : "unknown provider launch failure";
        const cleanupMessage = cleanupError instanceof Error
          ? cleanupError.message
          : "unknown failed-launch cleanup failure";
        throw new Error(
          `Provider launch failed (${launchMessage}) and durable cleanup failed (${cleanupMessage}).`,
          { cause: error },
        );
      }
      throw error;
    } finally {
      releaseLaunchSlot();
    }
    if (!handle) throw new Error("Provider launch returned no handle.");
    // A live handle is the launch succeeding, whatever binding work follows.
    // Resetting here, not only on the plain path below, keeps grant-bound and
    // resumed agents from carrying exhausted retry budgets into their next
    // failure.
    this.options.host.clearSuccessfulRecovery(entry.id);
    if (requiresGrant) {
      const current = await loadVersionedEntry(this.options, entry.id);
      if (current) await this.parts.attached.converge(current.entry, current.version, handle, markEnsureDelivery);
      return;
    }
    const currentAfterLaunch = await loadVersionedEntry(this.options, entry.id);
    if (!currentAfterLaunch || currentAfterLaunch.entry.desired_state !== "running") return;
    await this.options.transition(
      entry.id,
      handle.observedState,
      "none",
      resumed
        ? "provider resumed under daemon authority"
        : "provider launched under daemon authority",
      "daemon-convergence",
      undefined,
      currentAfterLaunch.version,
    );
  }

  /**
   * A stored terminal record ends a generation. It does not say that the
   * process is gone, unless it carries the witnessed death of that exact
   * process. A daemon that ended between the record and the stop of the
   * process leaves a record without that witness and a process that still
   * runs. Before a replacement starts, the adapter proves the recorded
   * process birth gone: it signals that exact birth if it is alive, and it
   * never signals a process id that another process now has. False means no
   * replacement may start in this pass; the entry says why and is checked
   * again.
   */
  private async retireUnprovenPredecessor(entry: DaemonManifestEntry): Promise<boolean> {
    const ref = entry.provider_ref;
    const connection = ref?.provider_connection;
    const recorded = recordedProcessState(connection);
    if (!ref || recorded === "none") return true;
    const attempt = await this.options.durability.getAttempt(ref.work_attempt_id);
    const execution = attempt.execution_generations.find(
      (candidate) => candidate.execution_generation_id === ref.execution_generation_id,
    );
    if (!execution?.terminal || execution.terminal.native_runtime_death) return true;
    try {
      if (recorded === "incomplete") throw new Error(INCOMPLETE_PROCESS_REF_ERROR);
      const capabilities = await this.options.provider.capabilities(ref.work_attempt_id, entry.provider);
      if (!capabilities.exactProcessStop || !this.options.provider.stopRef) return true;
      await this.options.provider.stopRef(await providerRef(this.options, entry), {
        actionId: `manifest:${entry.id}:retire-predecessor:${this.options.nowMs()}`,
      });
      return true;
    } catch (error) {
      console.warn("[provider_execution] predecessor_not_proven_gone", JSON.stringify({
        entryId: entry.id, executionGenerationId: ref.execution_generation_id,
        error: error instanceof Error ? error.message : String(error),
      }));
      // Re-read after `stopRef` so any write caused during predecessor stop
      // cannot trigger a self-conflict on the subsequent coordination transition.
      const latest = await loadVersionedEntry(this.options, entry.id);
      if (!latest || latest.entry.desired_state !== "running") return false;
      if (latest.entry.observed_state !== "recovering" || latest.entry.condition !== "coordination_blocked"
        || latest.entry.last_error !== UNPROVEN_PREDECESSOR_CAUSE) {
        await this.options.transition(
          entry.id,
          "recovering",
          "coordination_blocked",
          UNPROVEN_PREDECESSOR_CAUSE,
          "daemon-convergence",
          undefined,
          latest.version,
        );
      }
      const checks = (this.unattachableRechecks.get(entry.id) ?? 0) + 1;
      this.unattachableRechecks.set(entry.id, checks);
      this.parts.recovery.schedule(entry.id, computeCappedBackoffMs(
        checks,
        UNATTACHABLE_GENERATION_RECHECK_MS,
        UNATTACHABLE_GENERATION_RECHECK_MAX_MS,
      ));
      return false;
    }
  }
}

/** Waits for the background runtime check, at most `waitMs`; one that outlives the bound is left to the launch's own check. */
async function boundedRuntimeVerification(verification: Promise<void>, waitMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); });
  // A rejection after the bound passed is the launch's own check to repeat; it is not unhandled here.
  verification.catch(() => undefined);
  try { await Promise.race([verification, expiry]); } finally { clearTimeout(timer); }
}
