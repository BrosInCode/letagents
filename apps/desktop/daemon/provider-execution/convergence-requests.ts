import { CONVERGENCE_CONFLICT_RETRY_LIMIT, shouldScheduleConflictRetry } from "../convergence-policy.js";
import { ProviderStopError } from "../daemon-error-policy.js";
import { ManifestConflictError } from "../manifest-store.js";
import type { LaunchNotices } from "./launch-notices.js";
import type {
  ConvergenceRequestKind,
  ProviderExecutionCoordinatorOptions,
  ProviderExecutionStore,
} from "./ports.js";
import type { RecoveryTimers } from "./recovery-timers.js";

/**
 * Raised when repeated snapshot-to-commit `ManifestConflictError` retries hit
 * `CONVERGENCE_CONFLICT_RETRY_LIMIT` instead of looping indefinitely.
 */
export class ConvergenceConflictExhaustedError extends Error {
  readonly code = "convergence_conflict_exhausted" as const;

  constructor(
    readonly entryId: string,
    readonly attempts: number,
    cause: ManifestConflictError,
  ) {
    super(
      `Convergence conflict retry limit (${attempts}) exhausted for ${entryId}: ${cause.message}`,
      { cause },
    );
    this.name = "ConvergenceConflictExhaustedError";
  }
}

export type ConvergenceRequestOptions = Pick<
  ProviderExecutionCoordinatorOptions,
  "autoConverge" | "refreshManagedRuntime" | "recordSchedulerFailure"
> & {
  store: Pick<ProviderExecutionStore, "getEntry">;
  authority: Pick<ProviderExecutionCoordinatorOptions["authority"], "isHandoffScheduled" | "isDispatchPaused">;
  concurrency: Pick<ProviderExecutionCoordinatorOptions["concurrency"], "serializeEntry">;
  delivery: Pick<ProviderExecutionCoordinatorOptions["delivery"], "start">;
};

/** Queues the convergence passes of each agent one after another, with what follows a pass and what a failed one does. */
export class ConvergenceRequests {
  private readonly requests = new Map<string, Promise<void>>();
  private readonly pendingReminders = new Map<string, symbol>();
  private readonly conflictRetryAttempts = new Map<string, number>();

  constructor(
    private readonly options: ConvergenceRequestOptions,
    private readonly recovery: Pick<RecoveryTimers, "schedule">,
    private readonly notices: Pick<LaunchNotices, "record">,
    private readonly converge: (entryId: string, kind: ConvergenceRequestKind) => Promise<{ ensureDelivery: boolean }>,
  ) {}

  request(entryId: string, kind: ConvergenceRequestKind = "owned"): void {
    if (this.options.authority.isHandoffScheduled() || this.options.authority.isDispatchPaused?.() || !this.options.autoConverge) return;
    if (kind === "rehydration" && this.pendingReminders.has(entryId)) return;
    const reminder = kind === "rehydration" ? Symbol() : null;
    if (reminder) this.pendingReminders.set(entryId, reminder);
    let ensureDelivery = false;
    const previous = this.requests.get(entryId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.options.concurrency.serializeEntry(
        entryId,
        async () => {
          if (reminder && this.pendingReminders.get(entryId) === reminder) this.pendingReminders.delete(entryId);
          ({ ensureDelivery } = await this.converge(entryId, kind));
        },
      ))
      .then(async () => {
        if (ensureDelivery
          && !this.options.authority.isHandoffScheduled()
          && !this.options.authority.isDispatchPaused?.()) {
          // Run delivery/room-move admission after releasing `serializeEntry` so
          // pending room-move reconciliation can enter `entryConcurrency.runRoomMove`
          // without deadlocking behind this convergence pass.
          await this.options.delivery.start(entryId, "ensure");
        }
        if (!this.options.authority.isDispatchPaused?.()) {
          const pending = await this.options.refreshManagedRuntime?.(entryId);
          if (pending) {
            // The agent is still to be replaced. It is tried again from here, so
            // a turn held back for the replacement never waits on another event.
            this.recovery.schedule(entryId, pending.retryAfterMs);
            if (pending.notice) await this.notices.record(entryId, [pending.notice]);
          }
        }
        this.conflictRetryAttempts.delete(entryId);
      })
      .catch(async (error) => {
        if (error instanceof ManifestConflictError) {
          const attempts = (this.conflictRetryAttempts.get(entryId) ?? 0) + 1;
          if (shouldScheduleConflictRetry(attempts)) {
            if (!this.options.authority.isHandoffScheduled()
              && !this.options.authority.isDispatchPaused?.()
              && this.options.autoConverge) {
              this.conflictRetryAttempts.set(entryId, attempts);
              console.warn("[provider_execution] convergence_conflict_retry", JSON.stringify({
                entryId,
                kind,
                attempt: attempts,
                limit: CONVERGENCE_CONFLICT_RETRY_LIMIT,
                error: error.message,
              }));
              // Queue the retry before `next` settles so `drainConvergence()`
              // waits for it and the retry runs under `serializeEntry`.
              this.request(entryId, kind);
            } else {
              this.conflictRetryAttempts.delete(entryId);
            }
            return;
          }
          this.conflictRetryAttempts.delete(entryId);
          const exhausted = new ConvergenceConflictExhaustedError(
            entryId,
            CONVERGENCE_CONFLICT_RETRY_LIMIT,
            error,
          );
          const current = await this.options.store.getEntry(entryId, "summary").catch(() => undefined);
          const failure = current?.desired_state === "stopped"
            ? new ProviderStopError(exhausted)
            : exhausted;
          await this.options.recordSchedulerFailure(
            entryId,
            failure,
            "daemon-convergence",
          ).catch(() => undefined);
          return;
        }
        this.conflictRetryAttempts.delete(entryId);
        await this.options.recordSchedulerFailure(
          entryId,
          error,
          "daemon-convergence",
        ).catch(() => undefined);
      })
      .finally(() => {
        if (reminder && this.pendingReminders.get(entryId) === reminder) this.pendingReminders.delete(entryId);
        if (this.requests.get(entryId) === next) {
          this.requests.delete(entryId);
        }
      });
    this.requests.set(entryId, next);
  }

  /** The next conflict of this agent is counted as the first. */
  forgetConflicts(entryId: string): void {
    this.conflictRetryAttempts.delete(entryId);
  }

  async drain(): Promise<void> {
    while (this.requests.size > 0) {
      await Promise.all([...this.requests.values()]);
    }
  }

  /** In-flight convergence is authority-fenced; handoff never waits on its transport. */
  detach(): void {
    this.requests.clear();
    this.pendingReminders.clear();
    this.conflictRetryAttempts.clear();
  }
}
