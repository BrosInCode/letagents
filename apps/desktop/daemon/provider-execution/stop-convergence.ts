import { recordedProcessState } from "../convergence-policy.js";
import { ExecutionProtocolError } from "../execution-protocol.js";
import {
  validatedNativeRuntimeDeath,
  type ProviderActionHandle,
  type ProviderActionTerminal,
} from "../provider-action-port.js";
import type { DaemonManifestEntry } from "../types.js";
import { loadVersionedEntry } from "./current-entry.js";
import type {
  ProviderExecutionCoordinatorOptions,
  ProviderExecutionDurability,
  ProviderExecutionStore,
  ProviderExecutionStreams,
} from "./ports.js";
import { INCOMPLETE_PROCESS_REF_ERROR, isAttachTerminal, providerRef } from "./provider-refs.js";

export type StopConvergenceOptions = Pick<
  ProviderExecutionCoordinatorOptions,
  "nowMs" | "transition" | "terminalPayload" | "settleRuntimeApprovals" | "observeProviderExit" | "exitSettling"
> & {
  provider: Pick<ProviderExecutionCoordinatorOptions["provider"], "attach" | "stop" | "stopRef" | "capabilities">;
  store: Pick<ProviderExecutionStore, "getAgentConfiguration" | "getEntryWithVersion">;
  durability: Pick<ProviderExecutionDurability, "getAttempt" | "recordTerminal" | "releaseTerminalExecutionFence">;
  streams: Pick<ProviderExecutionStreams, "get">;
};

/** Brings a stopped or paused agent to rest, and never reports it before its recorded process is proven gone. */
export class StopConvergence {
  constructor(
    private readonly options: StopConvergenceOptions,
    private readonly attachLive: (entry: DaemonManifestEntry) => Promise<ProviderActionHandle | null>,
  ) {}

  async converge(
    initialEntry: DaemonManifestEntry,
    initialVersion: number,
  ): Promise<void> {
    let entry = initialEntry;
    let version = initialVersion;
    let handle = this.options.streams.get(entry.id) ?? null;
    // The exit being recorded is what stops or pauses this entry.
    if (!handle && this.options.exitSettling?.(entry.id)) return;
    const exactCursorRef = entry.provider_ref?.provider_connection?.kind === "cursor_cli"
      ? entry.provider_ref
      : null;
    const exactStopRef = !handle ? exactCursorRef : null;
    if (exactStopRef && this.options.provider.stopRef) {
      await this.stopUnattachedExactRef(entry, version, exactStopRef);
      return;
    }
    if (!handle && entry.provider_ref) {
      const ref = entry.provider_ref;
      if (entry.provider === "open-model" || ref.provider_connection?.kind === "opencode_server") {
        if (await this.stopUnattachedOpenModelRef(entry, version, ref)) return;
      } else if (await this.stopEndedUnprovenRef(entry, version, ref)) {
        return;
      }
      try {
        handle = await this.attachLive(entry);
      } catch (error) {
        if (error instanceof ExecutionProtocolError && error.code === "identity_mismatch") {
          const latest = await loadVersionedEntry(this.options, entry.id);
          if (!latest || latest.entry.desired_state === "running") return;
          await this.stopRetiredPreTypedRuntime(latest.entry, latest.version);
          return;
        }
        throw error;
      }
      const afterAttach = await loadVersionedEntry(this.options, entry.id);
      if (!afterAttach || afterAttach.entry.desired_state === "running") return;
      entry = afterAttach.entry;
      version = afterAttach.version;
    }
    if (handle) {
      await this.options.transition(
        entry.id,
        "stopping",
        entry.condition,
        `desired state changed to ${entry.desired_state}`,
        "daemon-convergence",
        undefined,
        version,
      );
      await this.options.provider.stop(handle, {
        actionId: `manifest:${entry.id}:${entry.desired_state}:${this.options.nowMs()}`,
      });
      return;
    }
    await this.options.transition(
      entry.id,
      entry.desired_state === "paused" ? "paused" : "stopped",
      "none",
      "desired state converged without a live provider",
      "daemon-convergence",
      undefined,
      version,
    );
  }

  private async stopUnattachedExactRef(
    entry: DaemonManifestEntry,
    version: number,
    ref: NonNullable<DaemonManifestEntry["provider_ref"]>,
    alreadySettledTerminal = false,
  ): Promise<void> {
    const targetState = entry.desired_state === "paused" ? "paused" : "stopped";
    const settledAtTarget = alreadySettledTerminal
      && entry.observed_state === targetState
      && entry.condition === "none";
    if (!settledAtTarget) {
      await this.options.transition(
        entry.id,
        "stopping",
        entry.condition,
        `desired state changed to ${entry.desired_state}`,
        "daemon-convergence",
        undefined,
        version,
      );
    }
    const terminal = await this.options.provider.stopRef!(await providerRef(this.options, entry), {
      actionId: `manifest:${entry.id}:${entry.desired_state}:${this.options.nowMs()}`,
    });
    const attempt = await this.options.durability.getAttempt(ref.work_attempt_id);
    const execution = attempt.execution_generations.find(
      (candidate) => candidate.execution_generation_id === ref.execution_generation_id,
    );
    if (!execution) {
      throw new Error(
        "Provider exact-reference stop has no matching durable execution generation.",
      );
    }
    if (!execution.terminal) {
      await this.options.durability.recordTerminal(
        ref.work_attempt_id,
        ref.execution_generation_id,
        {
          ...this.options.terminalPayload(terminal, execution.actor, ref.provider_connection),
          actor: execution.actor,
          generation: execution.generation,
        },
      );
    }
    await this.options.settleRuntimeApprovals(entry.id);
    if (entry.desired_state === "stopped") {
      await this.options.durability.releaseTerminalExecutionFence(
        ref.work_attempt_id,
        ref.execution_generation_id,
      );
    }
    if (!settledAtTarget) {
      await this.options.observeProviderExit(
        entry.id,
        terminal,
        "daemon-provider",
        ref.execution_generation_id,
        undefined,
      );
    }
  }

  /**
   * Stop an unattached Open Model runtime via exact process-birth fencing so
   * pre-typed sidecars ("legacy" / "typed_shadow"), unresponsive HTTP servers,
   * or protocol-only terminals without proven native death never release the
   * fence or report "stopped" before the exact process birth is confirmed gone.
   */
  private async stopUnattachedOpenModelRef(
    entry: DaemonManifestEntry,
    version: number,
    ref: NonNullable<DaemonManifestEntry["provider_ref"]>,
  ): Promise<boolean> {
    const attempt = await this.options.durability.getAttempt(ref.work_attempt_id);
    const execution = attempt.execution_generations.find(
      (candidate) => candidate.execution_generation_id === ref.execution_generation_id,
    );
    if (!execution) {
      throw new Error(
        "Provider exact-reference stop has no matching durable execution generation.",
      );
    }
    if (execution.terminal?.native_runtime_death) {
      validatedNativeRuntimeDeath(
        { nativeRuntimeDeath: execution.terminal.native_runtime_death },
        ref.provider_connection,
      );
      await this.options.settleRuntimeApprovals(entry.id);
      if (entry.desired_state === "stopped") {
        await this.options.durability.releaseTerminalExecutionFence(
          ref.work_attempt_id,
          ref.execution_generation_id,
        );
      }
      await this.options.transition(
        entry.id,
        entry.desired_state === "paused" ? "paused" : "stopped",
        "none",
        "desired state converged without a live provider",
        "daemon-convergence",
        undefined,
        version,
      );
      return true;
    }
    const capabilities = await this.options.provider.capabilities(ref.work_attempt_id, entry.provider);
    if (!capabilities.exactProcessStop || !this.options.provider.stopRef) return false;
    await this.stopUnattachedExactRef(entry, version, ref, Boolean(execution.terminal));
    return true;
  }

  /**
   * Stop or pause of an entry whose generation has a stored terminal record
   * with no witnessed process death. The record is not proof that the process
   * is gone, so the entry is not reported stopped until the adapter has
   * proved the recorded process birth gone. A generation with no terminal
   * record keeps the ordinary path: attach, then stop the handle.
   */
  private async stopEndedUnprovenRef(
    entry: DaemonManifestEntry,
    version: number,
    ref: NonNullable<DaemonManifestEntry["provider_ref"]>,
  ): Promise<boolean> {
    const recorded = recordedProcessState(ref.provider_connection);
    if (recorded === "none") return false;
    const attempt = await this.options.durability.getAttempt(ref.work_attempt_id);
    const execution = attempt.execution_generations.find(
      (candidate) => candidate.execution_generation_id === ref.execution_generation_id,
    );
    if (!execution?.terminal || execution.terminal.native_runtime_death) return false;
    if (recorded === "incomplete") throw new Error(INCOMPLETE_PROCESS_REF_ERROR);
    const capabilities = await this.options.provider.capabilities(ref.work_attempt_id, entry.provider);
    if (!capabilities.exactProcessStop || !this.options.provider.stopRef) return false;
    await this.stopUnattachedExactRef(entry, version, ref, true);
    return true;
  }

  /**
   * Stop a pre-upgrade runtime whose frozen authority_mode is not "typed"
   * without promoting it into typed observation or delivery.
   */
  private async stopRetiredPreTypedRuntime(
    entry: DaemonManifestEntry,
    version: number,
  ): Promise<void> {
    const ref = entry.provider_ref;
    if (!ref) return;
    const attempt = await this.options.durability.getAttempt(ref.work_attempt_id);
    const execution = attempt.execution_generations.find(
      (candidate) => candidate.execution_generation_id === ref.execution_generation_id,
    );
    if (execution?.terminal?.native_runtime_death) {
      validatedNativeRuntimeDeath(
        { nativeRuntimeDeath: execution.terminal.native_runtime_death },
        ref.provider_connection,
      );
      await this.options.settleRuntimeApprovals(entry.id);
      if (entry.desired_state === "stopped") {
        await this.options.durability.releaseTerminalExecutionFence(
          ref.work_attempt_id,
          ref.execution_generation_id,
        );
      }
      await this.options.transition(
        entry.id,
        entry.desired_state === "paused" ? "paused" : "stopped",
        "none",
        "desired state converged without a live provider",
        "daemon-convergence",
        undefined,
        version,
      );
      return;
    }
    const capabilities = await this.options.provider.capabilities(ref.work_attempt_id, entry.provider);
    if (capabilities.exactProcessStop && this.options.provider.stopRef) {
      await this.stopUnattachedExactRef(entry, version, ref);
      return;
    }
    const attachment = await this.options.provider.attach(await providerRef(this.options, entry));
    if (!attachment) {
      throw new Error("Retired pre-typed runtime could not be attached or proven stopped.");
    }
    let terminal: ProviderActionTerminal;
    if (isAttachTerminal(attachment)) {
      terminal = attachment.terminal;
    } else {
      const latest = await loadVersionedEntry(this.options, entry.id);
      if (!latest || latest.entry.desired_state === "running") return;
      await this.options.transition(
        entry.id,
        "stopping",
        latest.entry.condition,
        `desired state changed to ${latest.entry.desired_state}`,
        "daemon-convergence",
        undefined,
        latest.version,
      );
      terminal = await this.options.provider.stop(attachment, {
        actionId: `manifest:${entry.id}:${latest.entry.desired_state}:${this.options.nowMs()}`,
      });
    }
    if (execution) {
      if (!execution.terminal) {
        await this.options.durability.recordTerminal(
          ref.work_attempt_id,
          ref.execution_generation_id,
          {
            ...this.options.terminalPayload(terminal, execution.actor, ref.provider_connection),
            actor: execution.actor,
            generation: execution.generation,
          },
        );
      }
      await this.options.settleRuntimeApprovals(entry.id);
      if (entry.desired_state === "stopped") {
        await this.options.durability.releaseTerminalExecutionFence(
          ref.work_attempt_id,
          ref.execution_generation_id,
        );
      }
    }
    await this.options.observeProviderExit(
      entry.id,
      terminal,
      "daemon-provider",
      ref.execution_generation_id,
      undefined,
    );
  }
}
