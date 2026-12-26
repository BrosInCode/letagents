import { sanitizeDaemonActivityEvent } from "../credential-redaction.js";
import { EXIT_UNSETTLED_NOTICE } from "../provider-terminal-coordinator.js";
import { ACTIVITY_RECORD_CONTINUED_NOTICE, ACTIVITY_RECORD_STOPPED_NOTICE } from "../runtime-recovery-journal.js";
import { DaemonFenceLostError } from "../singleton.js";
import type { DaemonActivityEvent } from "../types.js";
import type { ProviderExecutionCoordinatorOptions, ProviderExecutionStore, ProviderExecutionStreams } from "./ports.js";

export type LaunchNoticeOptions = Pick<ProviderExecutionCoordinatorOptions, "updateManifestEntry" | "nowMs"> & {
  store: Pick<ProviderExecutionStore, "archiveExitedRuntimes">;
  streams: Pick<ProviderExecutionStreams, "currentInstallation">;
  authority: Pick<ProviderExecutionCoordinatorOptions["authority"], "fenceCommit">;
};

/** The lines the daemon writes in an agent's activity for its owner, and the record boundary that one of them reports. */
export class LaunchNotices {
  constructor(private readonly options: LaunchNoticeOptions) {}

  /**
   * Puts a provider's launch warnings in the agent's activity, which the
   * agent inspector shows, instead of only in the daemon's discarded output.
   */
  async record(entryId: string, notices: readonly string[], unlessLatest = false, exit?: string): Promise<void> {
    await this.options.updateManifestEntry(entryId, (current) => {
      if (unlessLatest && current.activity?.filter((event) => event.kind === "launch_notice").at(-1)?.summary === notices.at(-1)) return current;
      if (exit && current.activity?.some((event) => event.kind === "launch_notice" && (event.payload as { exit?: unknown } | null)?.exit === exit)) return current;
      let sequence = current.activity?.at(-1)?.sequence ?? 0;
      const observedAt = new Date(this.options.nowMs()).toISOString();
      const events = notices.map((notice): DaemonActivityEvent => sanitizeDaemonActivityEvent({
        observed_at: observedAt,
        sequence: ++sequence,
        provider: current.provider,
        kind: "launch_notice",
        method: "workspace_boundary",
        summary: notice.slice(0, 500),
        status: "idle",
        payload: exit ? { notice, exit } : { notice },
        payload_truncated: false,
        payload_redacted: false,
        durable_payload_ref: null,
      }));
      return { ...current, activity: [...(current.activity ?? []), ...events].slice(-200) };
    });
  }

  /**
   * An agent's execution record stopped under a runtime that keeps working.
   * Nothing is wrong with the agent, and nothing asks for its owner: they are
   * told once, in the agent's activity, and not again until a new record has
   * been started.
   */
  noteRecordStopped(entryId: string): void {
    if (!this.options.streams.currentInstallation(entryId)) return;
    void this.record(entryId, [ACTIVITY_RECORD_STOPPED_NOTICE], true).catch(() => undefined);
  }

  /**
   * The daemon stopped waiting for an exit of this entry to be recorded in
   * full. One line in the agent's activity says so, once for each exit: a
   * later exit that cannot be recorded either is told again.
   */
  noteExitUnsettled(entryId: string, exitId: string): void {
    void this.record(entryId, [EXIT_UNSETTLED_NOTICE], false, exitId).catch(() => undefined);
  }

  /**
   * Every earlier generation of this agent has ended, and nothing can still
   * complete its execution record. A gap or an open turn left there would
   * keep the runtime that is about to start from being recorded, and the
   * agent from taking messages, until a person used "Restart and resume". The
   * daemon records that same boundary itself and says so once in the agent's
   * activity. A failure here is not a reason to keep the agent down: the
   * launch goes ahead, and a runtime that then cannot be recorded is
   * recovered by the pass that finds it blocked.
   */
  async archiveExitedRuntimes(entryId: string): Promise<void> {
    let archived: string[] = [];
    try {
      archived = await this.options.store.archiveExitedRuntimes?.(entryId, this.options.authority.fenceCommit) ?? [];
    } catch (error) {
      if (error instanceof DaemonFenceLostError) throw error;
      return;
    }
    if (archived.length) await this.record(entryId, [ACTIVITY_RECORD_CONTINUED_NOTICE]);
  }
}
