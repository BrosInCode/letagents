import {
  CONVERGENCE_CONFLICT_RETRY_LIMIT,
  RETIREMENT_SETTLEMENT_WAIT_MS,
  evaluateFailedRestartGate,
} from "./convergence-policy.js";
import { ProviderStopError } from "./daemon-error-policy.js";
import { launchProgress } from "./launch-progress.js";
import { ManifestConflictError } from "./manifest-store.js";
import type { ProviderActionHandle, ProviderActionRef } from "./provider-action-port.js";
import { AttachedProviderConvergence } from "./provider-execution/attached-provider.js";
import { ConvergenceRequests } from "./provider-execution/convergence-requests.js";
import { launchVersionedEntryIfCurrent, loadVersionedEntry } from "./provider-execution/current-entry.js";
import { DispatchReservations } from "./provider-execution/dispatch-reservations.js";
import { LaunchAdmissions } from "./provider-execution/launch-admission.js";
import { LaunchNotices } from "./provider-execution/launch-notices.js";
import type { ConvergenceRequestKind, ProviderExecutionCoordinatorOptions } from "./provider-execution/ports.js";
import { ProviderAttach } from "./provider-execution/provider-attach.js";
import { ProviderBirthJournal } from "./provider-execution/provider-birth.js";
import { ProviderLaunch } from "./provider-execution/provider-launch.js";
import { providerRef } from "./provider-execution/provider-refs.js";
import { RecoveryTimers } from "./provider-execution/recovery-timers.js";
import { ReturnedProviderFence } from "./provider-execution/returned-provider-fence.js";
import { StopConvergence } from "./provider-execution/stop-convergence.js";
import { ensureWorkAttempt } from "./provider-execution/work-attempt.js";
import { DaemonFenceLostError } from "./singleton.js";
import { assertSupervisedRentalPermissionProfileAvailable } from "./supervised-permission-profiles.js";
import type { DaemonManifestEntry } from "./types.js";

export { CONVERGENCE_CONFLICT_RETRY_LIMIT, RETIREMENT_SETTLEMENT_WAIT_MS };
export { ConvergenceConflictExhaustedError } from "./provider-execution/convergence-requests.js";
export type {
  ConvergenceRequestKind,
  ProviderExecutionConfiguration,
  ProviderExecutionCoordinatorOptions,
  ProviderExecutionDurability,
  ProviderExecutionStore,
  ProviderExecutionStreams,
} from "./provider-execution/ports.js";

/**
 * Owns provider execution identity from convergence admission through exact
 * dispatch persistence, attach/install, terminal fencing, and recovery retry.
 */
export class ProviderExecutionCoordinator {
  private readonly requests: ConvergenceRequests;
  private readonly recoveryTimers: RecoveryTimers;
  private readonly attached: AttachedProviderConvergence;
  private readonly launches: ProviderLaunch;
  private readonly stops: StopConvergence;
  private readonly dispatches: DispatchReservations;
  private readonly admissions: LaunchAdmissions;
  private readonly notices: LaunchNotices;
  private readonly births: ProviderBirthJournal;
  private readonly attachments: ProviderAttach;
  private readonly returnedProviders: ReturnedProviderFence;

  constructor(private readonly options: ProviderExecutionCoordinatorOptions) {
    this.admissions = new LaunchAdmissions(options);
    this.notices = new LaunchNotices(options);
    this.dispatches = new DispatchReservations(options);
    this.births = new ProviderBirthJournal(options, this.dispatches);
    this.attachments = new ProviderAttach(options, this.dispatches, this.notices);
    this.recoveryTimers = new RecoveryTimers(options, (entryId) => this.request(entryId));
    this.requests = new ConvergenceRequests(
      options, this.recoveryTimers, this.notices, (entryId, kind) => this.convergeLocked(entryId, kind),
    );
    this.attached = new AttachedProviderConvergence(options, this.recoveryTimers, this.notices);
    this.returnedProviders = new ReturnedProviderFence(options);
    this.launches = new ProviderLaunch(options, {
      recovery: this.recoveryTimers,
      notices: this.notices,
      admissions: this.admissions,
      dispatches: this.dispatches,
      births: this.births,
      returnedProviders: this.returnedProviders,
      attached: this.attached,
    });
    this.stops = new StopConvergence(options, (entry) => this.attachLiveProvider(entry));
  }

  /** See `provider-execution/provider-refs.ts`. */
  providerRef(
    entry: DaemonManifestEntry,
    lifecycleAuthorityMode?: "typed",
    appliedRevision?: number,
  ): Promise<ProviderActionRef> {
    return providerRef(this.options, entry, lifecycleAuthorityMode, appliedRevision);
  }

  request(entryId: string, kind: ConvergenceRequestKind = "owned"): void {
    this.requests.request(entryId, kind);
  }

  drainConvergence(): Promise<void> {
    return this.requests.drain();
  }

  /** In-flight convergence is authority-fenced; handoff never waits on its transport. */
  detachConvergence(): void {
    this.requests.detach();
    this.admissions.forgetAll();
  }

  scheduleRecovery(entryId: string, delayMs: number): void {
    this.recoveryTimers.schedule(entryId, delayMs);
  }

  clearRecovery(entryId: string): void {
    this.recoveryTimers.clear(entryId);
  }

  /** Every pending wake-up ends, and each wait starts at its shortest again. */
  clearRecoveryTimers(): void {
    this.recoveryTimers.clearAll();
    this.launches.forgetWaits();
  }

  drainDispatches(entryIds?: readonly string[]): Promise<void> {
    return this.dispatches.drain(entryIds);
  }

  noteRecordStopped(entryId: string): void {
    this.notices.noteRecordStopped(entryId);
  }

  noteExitUnsettled(entryId: string, exitId: string): void {
    this.notices.noteExitUnsettled(entryId, exitId);
  }

  /** The owner-visible lines of a conversation repair: recorded in the agent's activity as a launch's are. */
  noteRepairNotices(entryId: string, notices: readonly string[]): Promise<void> {
    return this.notices.record(entryId, notices);
  }

  /** For delivery, before a new turn: see `LaunchNotices.archiveExitedRuntimes`. */
  archiveEndedRuntimes(entryId: string): Promise<void> {
    return this.notices.archiveExitedRuntimes(entryId);
  }

  persistProviderHandle(
    entryId: string,
    handle: ProviderActionHandle,
    executionGenerationId: string,
    appliedRevision: number,
    requestedAuthorityMode: "typed",
  ): Promise<void> {
    return this.births.persistProviderHandle(entryId, handle, executionGenerationId, appliedRevision, requestedAuthorityMode);
  }

  attachLiveProvider(
    entry: DaemonManifestEntry,
    mayStartDelivery?: () => boolean,
  ): Promise<ProviderActionHandle | null> {
    return this.attachments.attachLive(entry, mayStartDelivery);
  }

  async converge(entryId: string, kind: ConvergenceRequestKind = "owned"): Promise<void> {
    const { ensureDelivery } = await this.convergeLocked(entryId, kind);
    if (ensureDelivery
      && !this.options.authority.isHandoffScheduled()
      && !this.options.authority.isDispatchPaused?.()) {
      await this.options.delivery.start(entryId, "ensure");
    }
  }

  private async convergeLocked(
    entryId: string,
    kind: ConvergenceRequestKind = "owned",
  ): Promise<{ ensureDelivery: boolean }> {
    let ensureDelivery = false;
    const markEnsureDelivery = () => { ensureDelivery = true; };
    if (this.options.authority.isHandoffScheduled() || this.options.authority.isDispatchPaused?.()) {
      return { ensureDelivery };
    }
    // Owned lifecycle/terminal/timer work can retry even identical launch inputs.
    if (kind === "owned") this.admissions.forget(entryId);
    await this.options.settleRuntimeApprovals(entryId);
    if (await this.options.store.pendingRuntimeRecovery(entryId)) return { ensureDelivery };
    const loaded = await loadVersionedEntry(this.options, entryId);
    if (!loaded) {
      this.admissions.forget(entryId);
      this.launches.forgetWorkspaceRetries(entryId);
      this.requests.forgetConflicts(entryId);
      return { ensureDelivery };
    }
    let { entry, version } = loaded;
    let launchControlEpoch = this.options.concurrency.currentControlEpoch(entryId);

    const historicalControl = entry.turn_control;
    if (historicalControl && historicalControl.status !== "completed"
      && entry.work_attempt_id === historicalControl.work_attempt_id) {
      const attempt = await this.options.durability.getAttempt(historicalControl.work_attempt_id);
      const controlledExecution = attempt.execution_generations.find(
        (candidate) => candidate.execution_generation_id
          === historicalControl.execution_generation_id,
      );
      if (controlledExecution?.terminal) {
        await this.options.completeTurnControlForRuntimeRecovery(entry);
        const refreshed = await loadVersionedEntry(this.options, entryId);
        if (!refreshed) return { ensureDelivery };
        entry = refreshed.entry;
        version = refreshed.version;
      }
    }

    const closeUndispatched = async () => {
      if (!this.options.streams.get(entryId)) await this.returnedProviders.closeUndispatchedGeneration(entry);
    };
    if (entry.desired_state === "running") {
      await closeUndispatched();
      await this.convergeRunning(entry, version, launchControlEpoch, kind, markEnsureDelivery);
      return { ensureDelivery };
    }
    try {
      // A stop never waits for this repair: the next pass tries it again.
      await closeUndispatched().catch((error: unknown) => {
        console.warn("[provider_execution] unlaunched_generation_not_closed", JSON.stringify({
          entryId, error: error instanceof Error ? error.message : String(error),
        }));
      });
      await this.stops.converge(entry, version);
      this.admissions.forget(entryId);
      // A stopped agent starts its next attempt at the shortest wait.
      this.launches.forgetWorkspaceRetries(entryId);
      return { ensureDelivery };
    } catch (error) {
      if (error instanceof ManifestConflictError || error instanceof DaemonFenceLostError) throw error;
      // A pause that fails is not a failed stop.
      throw entry.desired_state === "stopped" ? new ProviderStopError(error) : error;
    }
  }

  private async convergeRunning(
    initialEntry: DaemonManifestEntry,
    initialVersion: number,
    initialControlEpoch: number,
    kind: ConvergenceRequestKind,
    markEnsureDelivery: () => void,
  ): Promise<void> {
    let entry = initialEntry;
    let version = initialVersion;
    let launchControlEpoch = initialControlEpoch;
    if (entry.condition === "quarantined") return;
    if (entry.id.startsWith("supervised_rental_")) {
      const rentalConfiguration = await this.options.store.getAgentConfiguration(entry.id);
      try {
        if (!rentalConfiguration) throw new Error("Rental agent configuration is unavailable.");
        assertSupervisedRentalPermissionProfileAvailable(
          rentalConfiguration.provider,
          rentalConfiguration.permission_profile_id,
          entry.id,
        );
      } catch (error) {
        await this.options.delivery.stop(entry.id).catch(() => undefined);
        await this.options.transition(
          entry.id,
          "failed",
          "quarantined",
          error instanceof Error ? error.message : "Unsafe rental permission profile.",
          "daemon-convergence",
          undefined,
          version,
        );
        return;
      }
    }
    if (await this.options.host.requiresGrant(entry) && !this.options.host.currentGrant(entry)) return;
    if (entry.delivery_mode === "daemon_inbox") {
      const cursor = await this.options.inbox.cursor(entry.id);
      if (!cursor || cursor.agent_id !== entry.id || cursor.room_id !== entry.room_id) return;
    }
    if (await this.options.host.requiresGrant(entry) && !await this.options.host.ensureGrantFresh(entry)) return;
    const currentAfterGrant = await launchVersionedEntryIfCurrent(this.options, entry.id, launchControlEpoch);
    if (!currentAfterGrant) return;
    entry = currentAfterGrant.entry;
    version = currentAfterGrant.version;
    if (entry.desired_state !== "running"
      || this.options.concurrency.currentControlEpoch(entry.id) !== launchControlEpoch
      || this.options.authority.isHandoffScheduled()) return;
    if (entry.observed_state === "failed") {
      const gate = evaluateFailedRestartGate(entry.reconciliation, this.options.nowMs());
      if (gate.kind === "quarantine") {
        await this.options.transition(
          entry.id,
          "failed",
          "quarantined",
          "crash-loop threshold reached before provider restart",
          "daemon-convergence",
          undefined,
          version,
        );
        return;
      }
      if (gate.kind === "wait") {
        this.scheduleRecovery(entry.id, gate.delayMs);
        return;
      }
    }
    entry = await ensureWorkAttempt(this.options, entry);
    const currentAfterAttempt = await launchVersionedEntryIfCurrent(this.options, entry.id, launchControlEpoch);
    if (!currentAfterAttempt) return;
    entry = currentAfterAttempt.entry;
    version = currentAfterAttempt.version;
    let handle = this.options.streams.get(entry.id) ?? null;
    // The daemon lets go of a runtime the moment its process exits, and
    // records the exit after this pass. Until then the generation has no
    // terminal: attaching would take the exited runtime back and deliver its
    // exit a second time, and launching would report a live generation with
    // nothing to attach. The settlement converges this entry when it is done.
    if (!handle && this.options.exitSettling?.(entry.id)) return;
    if (!handle && entry.provider_ref) {
      try {
        handle = await this.attachLiveProvider(entry);
      } catch (error) {
        if ((error as { providerAttachOutcome?: unknown })?.providerAttachOutcome !== "in_progress") {
          throw error;
        }
        await this.options.transition(
          entry.id,
          "recovering",
          "none",
          "exact Cursor turn wrapper is still finishing; retrying without launching a successor",
          "daemon-convergence",
          undefined,
          version,
        );
        this.scheduleRecovery(entry.id, 250);
        return;
      }
      const afterAttach = await loadVersionedEntry(this.options, entry.id);
      if (!afterAttach || afterAttach.entry.desired_state !== "running") return;
      entry = afterAttach.entry;
      version = afterAttach.version;
    }
    if (handle) {
      await this.attached.converge(entry, version, handle, markEnsureDelivery);
      return;
    }
    if (kind === "rehydration" && this.admissions.failedIdentity(entry.id) !== undefined) {
      const configuration = await this.options.store.getAgentConfiguration(entry.id);
      const admission = configuration && await this.admissions.identity(entry, launchControlEpoch, configuration);
      if (admission && admission === this.admissions.failedIdentity(entry.id)) return;
    }
    try {
      await this.launches.launch(entry, version, launchControlEpoch, markEnsureDelivery);
    } catch (error) {
      if (!(error instanceof ManifestConflictError)) launchProgress.fail(entry.id, error);
      throw error;
    } finally {
      launchProgress.settle(entry.id);
    }
  }
}
