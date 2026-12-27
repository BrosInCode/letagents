import { ManifestConflictError } from "../manifest-store.js";
import { serializeDaemonDeploymentId } from "../manifest-entry-projection.js";
import type { ProviderActionHandle } from "../provider-action-port.js";
import { DaemonFenceLostError } from "../singleton.js";
import type { DaemonManifestEntry } from "../types.js";
import type { DispatchReservations } from "./dispatch-reservations.js";
import type { ProviderExecutionCoordinatorOptions, ProviderExecutionStore } from "./ports.js";

export type ProviderBirthOptions = Pick<ProviderExecutionCoordinatorOptions, "nowMs" | "retirePendingActivity"> & {
  store: Pick<ProviderExecutionStore, "getEntryWithVersion" | "checkpointProviderBirth">;
  authority: Omit<ProviderExecutionCoordinatorOptions["authority"], "isDispatchPaused" | "ownsDaemonGeneration">;
};

/**
 * Saves which native process a start returned. A daemon that is being
 * replaced saves it through its own commit lane, and only while the exact
 * dispatch reservation of that start is still open.
 */
export class ProviderBirthJournal {
  constructor(
    private readonly options: ProviderBirthOptions,
    private readonly dispatches: Pick<DispatchReservations, "active">,
  ) {}

  async persistProviderHandle(
    entryId: string,
    handle: ProviderActionHandle,
    executionGenerationId: string,
    appliedRevision: number,
    requestedAuthorityMode: "typed",
  ): Promise<void> {
    const providerConnection = handle.providerConnection;
    if (!handle.providerContinuationId || !providerConnection) {
      throw new Error("Provider launch did not return an exact durable native birth.");
    }
    await this.options.authority.serializeManifestMutation(async () => {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await this.options.authority.assertCurrent();
        const loaded = await this.options.store.getEntryWithVersion(entryId, "full");
        const current = loaded?.entry;
        if (!current || !loaded || current.work_attempt_id !== handle.workAttemptId) {
          throw new DaemonFenceLostError("Provider birth no longer matches the durable work attempt.");
        }
        try {
          await this.options.store.checkpointProviderBirth(
            loaded.version,
            {
              entry: providerBirthEntry(current, handle, executionGenerationId),
              executionGenerationId,
              providerConnection,
              appliedRevision,
              managedLaunchContract: handle.managedLaunchContract,
              requestedAuthorityMode,
              observedAtMs: this.options.nowMs(),
            },
            this.options.authority.fenceCommit,
          );
          return;
        } catch (error) {
          if (!(error instanceof ManifestConflictError)) throw error;
        }
      }
      throw new DaemonFenceLostError("Provider birth could not converge on the latest agent version.");
    });
  }

  async persistDispatchedProvider(
    token: symbol,
    entryId: string,
    handle: ProviderActionHandle,
    executionGenerationId: string,
    appliedRevision: number,
    requestedAuthorityMode: "typed",
  ): Promise<void> {
    if (this.options.authority.isHandoffScheduled()) {
      await this.persistReturnedProviderForHandoff(
        token,
        entryId,
        handle,
        executionGenerationId,
        appliedRevision,
        requestedAuthorityMode,
      );
      return;
    }
    try {
      await this.persistProviderHandle(
        entryId,
        handle,
        executionGenerationId,
        appliedRevision,
        requestedAuthorityMode,
      );
    } catch (error) {
      if (!this.options.authority.isHandoffScheduled()
        || !(error instanceof DaemonFenceLostError)) throw error;
      await this.persistReturnedProviderForHandoff(
        token,
        entryId,
        handle,
        executionGenerationId,
        appliedRevision,
        requestedAuthorityMode,
      );
    }
  }

  private async persistReturnedProviderForHandoff(
    token: symbol,
    entryId: string,
    handle: ProviderActionHandle,
    executionGenerationId: string,
    appliedRevision: number,
    requestedAuthorityMode: "typed",
  ): Promise<void> {
    if (!handle.providerContinuationId) {
      throw new Error("Provider launch did not return a durable continuation id.");
    }
    const reservation = this.dispatches.active(token);
    if (!this.options.authority.isHandoffScheduled()
      || !reservation
      || reservation.entryId !== entryId
      || reservation.executionGenerationId !== executionGenerationId
      || reservation.daemonGeneration !== this.options.authority.currentDaemonGeneration()) {
      throw new DaemonFenceLostError("Retiring provider dispatch reservation is no longer exact.");
    }
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await this.options.authority.assertCurrent();
      const activeBeforeRead = this.dispatches.active(token);
      if (!this.options.authority.isHandoffScheduled()
        || activeBeforeRead !== reservation
        || activeBeforeRead.daemonGeneration !== this.options.authority.currentDaemonGeneration()) {
        throw new DaemonFenceLostError("Retiring provider dispatch persistence gate closed.");
      }
      const loaded = await this.options.store.getEntryWithVersion(entryId, "full");
      const current = loaded?.entry;
      if (!current || !loaded || current.work_attempt_id !== handle.workAttemptId) {
        throw new DaemonFenceLostError(
          "Retiring provider dispatch no longer matches the durable work attempt.",
        );
      }
      if (!handle.providerConnection) throw new Error("Provider handoff requires an exact native birth.");
      const updated = providerBirthEntry(current, handle, executionGenerationId);
      try {
        // Deliberately bypass the ordinary manifest-mutation lane: handoff has
        // fenced new mutations, but the retiring daemon must still journal an
        // already-returned native birth before yielding singleton authority.
        await this.options.store.checkpointProviderBirth(
          loaded.version,
          {
            entry: updated,
            executionGenerationId,
            providerConnection: handle.providerConnection,
            appliedRevision,
            managedLaunchContract: handle.managedLaunchContract,
            requestedAuthorityMode,
            observedAtMs: this.options.nowMs(),
          },
          (commit) => this.options.authority.serializeManifestCommit(async () => {
            const active = this.dispatches.active(token);
            if (!this.options.authority.isHandoffScheduled()
              || active !== reservation
              || active.daemonGeneration !== this.options.authority.currentDaemonGeneration()) {
              throw new DaemonFenceLostError(
                "Retiring provider dispatch persistence gate closed.",
              );
            }
            await this.options.authority.assertCurrent();
            await commit();
            this.options.retirePendingActivity?.(entryId);
          }),
        );
        return;
      } catch (error) {
        if (!(error instanceof ManifestConflictError)) throw error;
      }
    }
    throw new DaemonFenceLostError(
      "Retiring provider dispatch persistence could not converge on the latest agent version.",
    );
  }
}

function providerBirthEntry(
  current: DaemonManifestEntry,
  handle: ProviderActionHandle,
  executionGenerationId: string,
): DaemonManifestEntry {
  if (!handle.providerContinuationId || !handle.providerConnection) {
    throw new Error("Provider launch did not return an exact durable native birth.");
  }
  return {
    ...current,
    run_id: executionGenerationId,
    deployment_id: serializeDaemonDeploymentId(current.id, executionGenerationId),
    provider_ref: {
      work_attempt_id: handle.workAttemptId,
      provider_continuation_id: handle.providerContinuationId,
      provider_connection: structuredClone(handle.providerConnection),
      execution_generation_id: executionGenerationId,
    },
  };
}
