import { ManifestConflictError } from "../manifest-store.js";
import {
  sameProviderActionConnectionIdentity,
  sameProviderActionConnectionSnapshot,
  validatedNativeRuntimeDeath,
  type ProviderActionHandle,
} from "../provider-action-port.js";
import { deriveProviderConfigurationSnapshot, entryLaunchPolicy } from "../provider-configuration.js";
import { DaemonFenceLostError } from "../singleton.js";
import type { DaemonManifestEntry } from "../types.js";
import type { DispatchReservations } from "./dispatch-reservations.js";
import type { LaunchNotices } from "./launch-notices.js";
import type {
  ProviderExecutionCoordinatorOptions,
  ProviderExecutionDurability,
  ProviderExecutionStore,
  ProviderExecutionStreams,
} from "./ports.js";
import { isAttachTerminal, providerRef } from "./provider-refs.js";

export type ProviderAttachOptions = Pick<
  ProviderExecutionCoordinatorOptions,
  "nowMs" | "terminalPayload" | "settleRuntimeApprovals" | "exitSettling"
> & {
  provider: Pick<ProviderExecutionCoordinatorOptions["provider"], "attach">;
  store: Pick<
    ProviderExecutionStore,
    "getAgentConfiguration" | "getEntryWithVersion" | "readRuntimeLifecycleAuthority" | "checkpointProviderBirth"
  >;
  durability: Pick<
    ProviderExecutionDurability,
    "getAttempt" | "recordTerminal" | "releaseTerminalExecutionFence" | "recoverExecutionFence"
  >;
  streams: Pick<ProviderExecutionStreams, "get" | "install">;
  authority: Pick<
    ProviderExecutionCoordinatorOptions["authority"],
    "isHandoffScheduled" | "isDispatchPaused" | "assertCurrent" | "fenceCommit" | "serializeManifestMutation"
  >;
};

/** Takes the saved native process of an agent back, or records the end that its adapter proves. */
export class ProviderAttach {
  constructor(
    private readonly options: ProviderAttachOptions,
    private readonly dispatches: Pick<DispatchReservations, "reserve">,
    private readonly notices: Pick<LaunchNotices, "record">,
  ) {}

  async attachLive(
    entry: DaemonManifestEntry,
    mayStartDelivery: () => boolean = () => true,
  ): Promise<ProviderActionHandle | null> {
    if (this.options.authority.isHandoffScheduled() || this.options.authority.isDispatchPaused?.()) return null;
    const ref = entry.provider_ref;
    if (!ref) return null;
    // The runtime this reference names has exited and its exit is not recorded yet.
    if (!this.options.streams.get(entry.id) && this.options.exitSettling?.(entry.id)) return null;
    // Attachment can acquire native channels (or retire an old child). Reserve
    // before the first await so handoff drains direct control/grant callers too.
    const reservation = this.dispatches.reserve(entry.id, ref.execution_generation_id);
    try {
      return await this.attachReserved(entry, mayStartDelivery);
    } finally {
      reservation.release();
    }
  }

  private async attachReserved(
    entry: DaemonManifestEntry,
    mayStartDelivery: () => boolean,
  ): Promise<ProviderActionHandle | null> {
    const ref = entry.provider_ref;
    if (!ref) return null;
    const attempt = await this.options.durability.getAttempt(ref.work_attempt_id);
    const execution = attempt.execution_generations.find(
      (candidate) => candidate.execution_generation_id === ref.execution_generation_id,
    );
    if (!execution) {
      throw new Error("Manifest provider reference has no matching durable execution generation.");
    }
    if (execution.terminal) {
      await this.options.settleRuntimeApprovals(entry.id);
      if (execution.terminal.native_runtime_death) {
        validatedNativeRuntimeDeath({ nativeRuntimeDeath: execution.terminal.native_runtime_death }, ref.provider_connection);
        await this.options.durability.releaseTerminalExecutionFence(ref.work_attempt_id, ref.execution_generation_id);
      }
      return null;
    }
    const configuration = await this.options.store.getAgentConfiguration(entry.id);
    const appliedRevision = configuration?.runtime_configuration_revision;
    if (!Number.isSafeInteger(appliedRevision) || appliedRevision! < 1) {
      throw new Error("Attached provider has no exact durable applied configuration.");
    }
    const frozenAuthority = ref.provider_connection
      ? await this.options.store.readRuntimeLifecycleAuthority({
          agentId: entry.id,
          executionGenerationId: ref.execution_generation_id,
          providerConnection: ref.provider_connection,
          configurationRevision: appliedRevision!,
        })
      : null;
    const attachRef = await providerRef(this.options, entry, frozenAuthority ?? undefined, appliedRevision);
    // Pending Inspector edits are a future launch contract. Never apply them
    // to a surviving runtime whose original configuration is no longer stored.
    if (entry.provider === "codex" && configuration!.config_revision === appliedRevision) {
      attachRef.launchPolicy = deriveProviderConfigurationSnapshot({
        provider: configuration!.provider,
        model: configuration!.model,
        reasoningEffort: configuration!.reasoning_effort ?? null,
        permissionProfileId: configuration!.permission_profile_id,
        configurationRevision: appliedRevision!,
      }, entryLaunchPolicy({ id: entry.id, provider: configuration!.provider, deliveryMode: entry.delivery_mode }, configuration!.provider_launch_policy)).launchPolicy;
    }
    if (this.options.authority.isHandoffScheduled() || this.options.authority.isDispatchPaused?.()) return null;
    const attachment = await this.options.provider.attach(attachRef);
    if (!attachment) {
      return null;
    }
    if (isAttachTerminal(attachment)) {
      const terminal = attachment.terminal;
      if (terminal.providerContinuationId
        && terminal.providerContinuationId !== ref.provider_continuation_id) {
        throw new Error(
          "Provider attach terminal evidence belongs to a different durable continuation.",
        );
      }
      // The adapter stopped the runtime it found, and says why. The owner reads it in the agent's activity.
      // Telling the owner never keeps the proof of the exit from being recorded.
      if (attachment.notices?.length) await this.notices.record(entry.id, attachment.notices).catch(() => undefined);
      await this.options.durability.recordTerminal(
        ref.work_attempt_id,
        execution.execution_generation_id,
        {
          ...this.options.terminalPayload(terminal, execution.actor, ref.provider_connection),
          actor: execution.actor,
          generation: execution.generation,
        },
      );
      await this.options.settleRuntimeApprovals(entry.id);
      await this.options.durability.releaseTerminalExecutionFence(
        ref.work_attempt_id,
        execution.execution_generation_id,
      );
      return null;
    }
    const handle = attachment;
    if (handle.workAttemptId !== ref.work_attempt_id
      || handle.providerContinuationId !== ref.provider_continuation_id) {
      throw new Error("Attached provider does not match the durable provider continuation.");
    }
    let authoritativeEntry = entry;
    if (handle.providerConnection && ref.provider_connection
      && !sameProviderActionConnectionIdentity(
        ref.provider_connection,
        handle.providerConnection,
      )) {
      throw new Error(
        "Attached provider returned connection evidence that conflicts with the durable manifest.",
      );
    }
    if (handle.appliedConfigurationRevision !== undefined
      && handle.appliedConfigurationRevision !== appliedRevision) {
      throw new Error("Attached provider has no exact durable applied configuration.");
    }
    handle.appliedConfigurationRevision = appliedRevision;
    const recoveredConnection = handle.providerConnection;
    const recoveredAuthority = recoveredConnection
      ? await this.options.store.readRuntimeLifecycleAuthority({
          agentId: entry.id,
          executionGenerationId: ref.execution_generation_id,
          providerConnection: recoveredConnection,
          configurationRevision: appliedRevision!,
        })
      : null;
    if (recoveredConnection && (!ref.provider_connection || recoveredAuthority === null)) {
      authoritativeEntry = await this.options.authority.serializeManifestMutation(async () => {
        for (let attemptIndex = 0; attemptIndex < 8; attemptIndex += 1) {
          await this.options.authority.assertCurrent();
          const loaded = await this.options.store.getEntryWithVersion(entry.id, "full");
          const current = loaded?.entry;
          const currentRef = current?.provider_ref;
          if (!current || !loaded || current.work_attempt_id !== ref.work_attempt_id
            || currentRef?.work_attempt_id !== ref.work_attempt_id
            || currentRef.execution_generation_id !== ref.execution_generation_id
            || currentRef.provider_continuation_id !== ref.provider_continuation_id) {
            throw new DaemonFenceLostError(
              "Provider authority changed before recovered connection evidence could be checkpointed.",
            );
          }
          if (currentRef.provider_connection
            && !sameProviderActionConnectionSnapshot(
              currentRef.provider_connection,
              recoveredConnection,
            )) {
            throw new Error(
              "Recovered provider connection conflicts with the durable manifest.",
            );
          }
          try {
            const next = await this.options.store.checkpointProviderBirth(
              loaded.version,
              {
                entry: {
                  ...current,
                  provider_ref: {
                    ...currentRef,
                    provider_connection: structuredClone(recoveredConnection),
                  },
                },
                executionGenerationId: ref.execution_generation_id,
                providerConnection: recoveredConnection,
                appliedRevision: appliedRevision!,
                requestedAuthorityMode: "typed",
                observedAtMs: this.options.nowMs(),
              },
              this.options.authority.fenceCommit,
            );
            return next.entry;
          } catch (error) {
            if (!(error instanceof ManifestConflictError)) throw error;
          }
        }
        throw new DaemonFenceLostError(
          "Recovered provider birth could not converge on the latest agent version.",
        );
      });
    }
    await this.options.durability.recoverExecutionFence(ref.work_attempt_id);
    await this.options.streams.install(
      authoritativeEntry.id,
      handle,
      ref.execution_generation_id,
      mayStartDelivery,
    );
    return handle;
  }
}
