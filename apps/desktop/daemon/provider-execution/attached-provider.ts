import { evaluateRetirementHold } from "../convergence-policy.js";
import type { ProviderActionHandle } from "../provider-action-port.js";
import type { DaemonManifestEntry } from "../types.js";
import type { BoundWorkerAuthorization } from "../worker-runtime-custody.js";
import { loadVersionedEntry } from "./current-entry.js";
import { hasExactHostBinding, type ExactHostBindingOptions } from "./exact-host-binding.js";
import type { LaunchNotices } from "./launch-notices.js";
import type {
  ProviderExecutionCoordinatorOptions,
  ProviderExecutionStore,
  ProviderExecutionStreams,
} from "./ports.js";
import type { RecoveryTimers } from "./recovery-timers.js";

export type AttachedProviderOptions = ExactHostBindingOptions & Pick<ProviderExecutionCoordinatorOptions, "nowMs" | "transition"> & {
  store: Pick<ProviderExecutionStore, "getEntryWithVersion">;
  bindings: Pick<ProviderExecutionCoordinatorOptions["bindings"], "supervisedWorkerSession">;
  streams: Pick<ProviderExecutionStreams, "currentInstallation" | "fenceTerminalOnce">;
  authority: Pick<ProviderExecutionCoordinatorOptions["authority"], "isHandoffScheduled">;
  delivery: Pick<ProviderExecutionCoordinatorOptions["delivery"], "roomRefusesAccess">;
  inbox: Pick<ProviderExecutionCoordinatorOptions["inbox"], "head">;
  host: Pick<
    ProviderExecutionCoordinatorOptions["host"],
    | "mintSession"
    | "bindMintedSession"
    | "awaitsBindingConfirmation"
    | "confirmExactBinding"
    | "bearerNeedsRotation"
    | "blockExpiredAuthority"
    | "recordBindingRecoveryFailure"
  >;
};

/** Brings an agent whose process is installed to a bound worker and running delivery, or retires a process that ended. */
export class AttachedProviderConvergence {
  /** When the wait for an ended runtime's last turn runs out, per runtime. */
  private readonly retirementDeadlines = new WeakMap<ProviderActionHandle, number>();

  constructor(
    private readonly options: AttachedProviderOptions,
    private readonly recovery: Pick<RecoveryTimers, "schedule">,
    private readonly notices: Pick<LaunchNotices, "archiveExitedRuntimes">,
  ) {}

  async converge(
    initialEntry: DaemonManifestEntry,
    initialVersion: number,
    handle: ProviderActionHandle,
    markEnsureDelivery: () => void,
  ): Promise<void> {
    let entry = initialEntry;
    let version = initialVersion;
    const grant = this.options.host.currentGrant(entry);
    const daemonGeneration = this.options.authority.currentDaemonGeneration();
    const controlEpoch = this.options.concurrency.currentControlEpoch(entry.id);
    const requiresGrant = await this.options.host.requiresGrant(entry);
    if (requiresGrant) {
      if (!grant) return;
      const binding = await this.options.bindings.get(entry.id);
      const exactBinding = await hasExactHostBinding(this.options, entry, handle);
      const supervisedSession = binding
        ? await this.options.bindings.supervisedWorkerSession(entry.id)
        : null;
      const expiring = binding
        ? await this.options.host.bearerNeedsRotation(entry, binding)
        : false;
      let minted: BoundWorkerAuthorization | null = null;
      if ((!exactBinding || expiring) && entry.provider_ref?.execution_generation_id) {
        const executionGenerationId = entry.provider_ref.execution_generation_id;
        try {
          minted = await this.options.host.mintSession(entry, executionGenerationId);
          if (minted) {
            await this.options.host.bindMintedSession(entry.id, minted);
            const refreshed = await loadVersionedEntry(this.options, entry.id);
            if (!refreshed) return;
            entry = refreshed.entry;
            version = refreshed.version;
          }
        } catch (error) {
          if (this.options.authority.isHandoffScheduled()
            || this.options.authority.currentDaemonGeneration() !== daemonGeneration
            || this.options.concurrency.currentControlEpoch(entry.id) !== controlEpoch
            || this.options.host.currentGrant(entry) !== grant) return;
          const bearerExpiry = supervisedSession?.expires_at
            ? Date.parse(supervisedSession.expires_at)
            : Number.NaN;
          if (binding && Number.isFinite(bearerExpiry) && bearerExpiry <= this.options.nowMs()) {
            await this.options.host.blockExpiredAuthority(
              entry,
              `Worker bearer rotation failed after expiry: ${error instanceof Error ? error.message : "unknown error"}`,
            );
          }
          // Rotation failures need the same durable, visible recovery path as
          // a missing binding, even while the previous bearer is still valid.
          await this.options.host.recordBindingRecoveryFailure(
            entry.id,
            executionGenerationId,
            error,
          );
          return;
        }
      } else if (entry.provider_ref?.execution_generation_id
        && this.options.host.awaitsBindingConfirmation(entry.id, entry.provider_ref.execution_generation_id)) {
        // A bind that failed after saving its binding leaves that binding
        // exact, so this retry has nothing to mint. Skipping the bind would
        // also skip the bookkeeping that clears the bind's recovery latch.
        const executionGenerationId = entry.provider_ref.execution_generation_id;
        try {
          await this.options.host.confirmExactBinding(entry.id, () => !this.options.authority.isHandoffScheduled()
            && this.options.concurrency.currentControlEpoch(entry.id) === controlEpoch);
          const refreshed = await loadVersionedEntry(this.options, entry.id);
          if (!refreshed) return;
          entry = refreshed.entry;
          version = refreshed.version;
        } catch (error) {
          if (this.options.authority.isHandoffScheduled()
            || this.options.authority.currentDaemonGeneration() !== daemonGeneration
            || this.options.concurrency.currentControlEpoch(entry.id) !== controlEpoch
            || this.options.host.currentGrant(entry) !== grant) return;
          await this.options.host.recordBindingRecoveryFailure(entry.id, executionGenerationId, error);
          return;
        }
      }
      if (this.options.authority.isHandoffScheduled()
        || this.options.authority.currentDaemonGeneration() !== daemonGeneration
        || this.options.concurrency.currentControlEpoch(entry.id) !== controlEpoch
        || this.options.host.currentGrant(entry) !== grant) return;
      if (!await hasExactHostBinding(this.options, entry, handle, minted ?? undefined)) {
        if (entry.provider_ref?.execution_generation_id) {
          await this.options.host.recordBindingRecoveryFailure(entry.id,
            entry.provider_ref.execution_generation_id,
            new Error("Provider is running; its exact worker authority is not yet bound."));
        }
        return;
      }
    }
    const installation = this.options.streams.currentInstallation(entry.id);
    const typed = entry.delivery_mode === "daemon_inbox"
      && installation?.handle === handle
      && installation.authorityMode === "typed";
    if (!typed && entry.observed_state !== handle.observedState) {
      await this.options.transition(
        entry.id,
        handle.observedState,
        entry.condition,
        "reattached durable provider handle",
        "daemon-convergence",
        undefined,
        version,
      );
    }
    // A typed lane takes its state from execution facts, not from the handle.
    // The one exception runs toward failure only: no turn can run on a handle
    // that itself reports failed or stopped, and the fact that should have
    // failed the entry can be lost, which left the agent looking alive and
    // receiving nothing. Cursor is excluded: its handle ends only with a
    // committed terminal, which the exit path already owns.
    const typedHandleEnded = typed && entry.provider !== "cursor"
      && ["failed", "stopped"].includes(handle.observedState);
    const terminal = (typed && (["failed", "stopped"].includes(entry.observed_state) || typedHandleEnded))
      || (!typed && (["failed", "stopped"].includes(handle.observedState)
        || (handle.observedState === "idle" && !requiresGrant)));
    if (terminal) {
      if (await this.holdsRetirement(entry, handle, typedHandleEnded)) return;
      await this.options.streams.fenceTerminalOnce(
        handle,
        `manifest:${entry.id}:reattached-terminal:${entry.provider_ref?.execution_generation_id ?? "unknown"}`,
      );
      return;
    }
    if (entry.desired_state === "running" && entry.delivery_mode === "daemon_inbox") {
      // A turn an earlier runtime left open, once its message is settled, would
      // refuse the next turn of this one. It is archived as soon as it is seen.
      await this.notices.archiveExitedRuntimes(entry.id);
      markEnsureDelivery();
    }
  }

  /**
   * Retiring a runtime stops its process, and two things can make that the
   * wrong moment.
   *
   * Its message is still in flight: the inbox head has a turn started and no
   * result saved. A stop now would land before the provider finished the turn,
   * and the next message would wait behind a turn nobody can finish. Leave the
   * runtime until the result is saved; delivery wakes convergence when it
   * records one. The inbox is asked rather than the delivery lane, because a
   * lane that lost its turn (a newly minted session takes its authority to
   * record it) holds nothing while the provider is still working. The wait is
   * bounded: a runtime that never reports the result is retired anyway, and
   * the turn is then recovered from the provider's own record, never run
   * again.
   *
   * The room refuses this agent's bearer: a handle that ended while its entry
   * did not is left as it is. Replacing it is not what the room's answer asks
   * for, and the daemon cannot tell an expired bearer from a session a room
   * admin ended. A bearer that is due is still rotated above, on its
   * schedule, and an entry that itself ended is still replaced, as both were
   * before.
   */
  private async holdsRetirement(
    entry: DaemonManifestEntry,
    handle: ProviderActionHandle,
    typedHandleEnded: boolean,
  ): Promise<boolean> {
    const head = await this.options.inbox.head(entry.id);
    const decision = evaluateRetirementHold({
      head,
      nowMs: this.options.nowMs(),
      existingDeadlineMs: this.retirementDeadlines.get(handle),
      typedHandleEnded,
      observedState: entry.observed_state,
      roomRefusesAccess: this.options.delivery.roomRefusesAccess?.(entry.id) === true,
    });
    if (decision.deadlineMs !== undefined) this.retirementDeadlines.set(handle, decision.deadlineMs);
    if (decision.hold && decision.delayMs !== undefined) {
      this.recovery.schedule(entry.id, decision.delayMs);
    }
    return decision.hold;
  }
}
