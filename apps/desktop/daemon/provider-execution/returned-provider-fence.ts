import type { ProviderActionHandle } from "../provider-action-port.js";
import type { TaskWorkAttempt } from "../types.js";
import type {
  ProviderExecutionCoordinatorOptions,
  ProviderExecutionDurability,
  ProviderExecutionStore,
  ProviderExecutionStreams,
} from "./ports.js";

export type ReturnedProviderFenceOptions = Pick<
  ProviderExecutionCoordinatorOptions,
  "terminalPayload" | "transition" | "settleRuntimeApprovals" | "observeProviderExit"
> & {
  provider: Pick<ProviderExecutionCoordinatorOptions["provider"], "stop">;
  store: Pick<ProviderExecutionStore, "getEntry">;
  durability: Pick<ProviderExecutionDurability, "getAttempt" | "recordTerminal" | "releaseTerminalExecutionFence">;
  streams: Pick<ProviderExecutionStreams, "currentInstallation" | "remove">;
  authority: Pick<ProviderExecutionCoordinatorOptions["authority"], "isHandoffScheduled" | "serializeManifestMutation">;
  concurrency: Pick<ProviderExecutionCoordinatorOptions["concurrency"], "currentControlEpoch">;
  delivery: Pick<ProviderExecutionCoordinatorOptions["delivery"], "stop">;
};

/** Ends a generation that a start opened and must not keep: never launched, not saved, or stopped by a person meanwhile. */
export class ReturnedProviderFence {
  constructor(private readonly options: ReturnedProviderFenceOptions) {}

  async terminalizeUnlaunchedGeneration(
    attempt: TaskWorkAttempt,
    executionGenerationId: string,
    generation: number,
  ): Promise<void> {
    const terminal = this.options.terminalPayload({
      endedAt: new Date().toISOString(),
      exitCode: 0,
      signal: null,
      terminalCause: "stopped",
      providerContinuationId: null,
    }, "daemon-provider");
    await this.options.durability.recordTerminal(
      attempt.work_attempt_id,
      executionGenerationId,
      { ...terminal, generation, actor: "daemon-provider" },
    );
    await this.options.durability.releaseTerminalExecutionFence(
      attempt.work_attempt_id,
      executionGenerationId,
    );
  }

  async fenceUnpersistedReturnedProvider(
    attempt: TaskWorkAttempt,
    executionGenerationId: string,
    generation: number,
    handle: ProviderActionHandle,
  ): Promise<void> {
    const terminal = await this.options.provider.stop(handle, {
      actionId: `manifest:unjournaled-dispatch-fence:${executionGenerationId}`,
    });
    await this.options.durability.recordTerminal(
      attempt.work_attempt_id,
      executionGenerationId,
      {
        ...this.options.terminalPayload(terminal, "daemon-provider", handle.providerConnection),
        generation,
        actor: "daemon-provider",
      },
    );
    await this.options.durability.releaseTerminalExecutionFence(
      attempt.work_attempt_id,
      executionGenerationId,
    );
  }

  private async fenceReturnedProviderAfterControl(
    entryId: string,
    handle: ProviderActionHandle,
    executionGenerationId: string,
    generation: number,
  ): Promise<boolean> {
    await this.options.authority.serializeManifestMutation(async () => undefined);
    const current = await this.options.store.getEntry(entryId, "summary");
    if (!current || current.desired_state === "running") return false;
    await this.options.delivery.stop(entryId).catch(() => undefined);
    await this.options.transition(
      entryId,
      "stopping",
      current.condition,
      `desired state changed to ${current.desired_state} during provider dispatch`,
      "daemon-convergence",
    );
    const installation = this.options.streams.currentInstallation(entryId);
    const terminal = await this.options.provider.stop(handle, {
      actionId: `manifest:${entryId}:${current.desired_state}:dispatch-fence:${generation}`,
    });
    if (installation?.handle === handle
      && installation.executionGenerationId === executionGenerationId) {
      this.options.streams.remove(installation);
    }
    const attempt = current.work_attempt_id
      ? await this.options.durability.getAttempt(current.work_attempt_id)
      : null;
    const execution = attempt?.execution_generations.find(
      (candidate) => candidate.execution_generation_id === executionGenerationId,
    );
    if (attempt && execution && !execution.terminal) {
      await this.options.durability.recordTerminal(
        attempt.work_attempt_id,
        executionGenerationId,
        {
          ...this.options.terminalPayload(terminal, execution.actor, handle.providerConnection),
          generation: execution.generation,
        },
      );
      await this.options.settleRuntimeApprovals(entryId);
      if (current.desired_state === "stopped") {
        await this.options.durability.releaseTerminalExecutionFence(
          attempt.work_attempt_id,
          executionGenerationId,
        );
      }
    }
    await this.options.observeProviderExit(
      entryId,
      terminal,
      "daemon-provider",
      executionGenerationId,
      handle,
    );
    return true;
  }

  async revalidateReturnedProviderControl(
    entryId: string,
    handle: ProviderActionHandle,
    executionGenerationId: string,
    generation: number,
    expectedEpoch: number,
  ): Promise<"current" | "fenced" | "handoff"> {
    if (this.options.authority.isHandoffScheduled()) return "handoff";
    if (this.options.concurrency.currentControlEpoch(entryId) === expectedEpoch) return "current";
    return await this.fenceReturnedProviderAfterControl(
      entryId,
      handle,
      executionGenerationId,
      generation,
    )
      ? "fenced"
      : this.options.authority.isHandoffScheduled() ? "handoff" : "current";
  }
}
