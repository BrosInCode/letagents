import { shouldReplaceRecoveryDeadline } from "../convergence-policy.js";
import type { ProviderExecutionCoordinatorOptions } from "./ports.js";

/** At most one pending wake-up for each agent, the soonest that was asked for. */
export class RecoveryTimers {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly dueAtMs = new Map<string, number>();
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;

  constructor(
    private readonly options: Pick<ProviderExecutionCoordinatorOptions, "nowMs" | "setTimeout" | "clearTimeout">,
    private readonly onDue: (entryId: string) => void,
  ) {
    this.setTimer = options.setTimeout ?? setTimeout;
    this.clearTimer = options.clearTimeout ?? clearTimeout;
  }

  schedule(entryId: string, delayMs: number): void {
    const dueAtMs = this.options.nowMs() + Math.max(1, delayMs);
    // Keep whichever wake-up is sooner so a slow re-check never delays a
    // restart that another path scheduled for earlier.
    const existingDueAtMs = this.dueAtMs.get(entryId);
    if (!shouldReplaceRecoveryDeadline(this.timers.has(entryId), existingDueAtMs, dueAtMs)) return;
    this.clear(entryId);
    const timer = this.setTimer(() => {
      this.timers.delete(entryId);
      this.dueAtMs.delete(entryId);
      this.onDue(entryId);
    }, Math.max(1, delayMs));
    timer.unref?.();
    this.timers.set(entryId, timer);
    this.dueAtMs.set(entryId, dueAtMs);
  }

  clear(entryId: string): void {
    const timer = this.timers.get(entryId);
    this.dueAtMs.delete(entryId);
    if (!timer) return;
    this.clearTimer(timer);
    this.timers.delete(entryId);
  }

  clearAll(): void {
    for (const timer of this.timers.values()) this.clearTimer(timer);
    this.timers.clear();
    this.dueAtMs.clear();
  }
}
