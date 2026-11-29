import type { DesktopTaskSummary } from "../../../../../../electron/ipc-types";
import { isDesktopIpcError } from "../../../../../../electron/ipc-error.js";
import { compactPerson } from "./formatters";
import { reviewLeases, workLease } from "./task-state";
import type { TaskLease } from "./types";

/**
 * The server deletes a task only when it is not active and holds no active
 * work or review lease (src/api/db/content-deletion.ts). The board offers one
 * confirmed action that does those steps first, instead of a delete the
 * server is sure to refuse.
 */
const ACTIVE_STATUSES: ReadonlySet<string> = new Set(["assigned", "in_progress", "in_review", "blocked"]);
const STATUS_PHRASES: Record<string, string> = {
  assigned: "is assigned",
  in_progress: "is in progress",
  in_review: "is in review",
  blocked: "is blocked",
};
const KEPT = "This cannot be undone. Repository files and pull requests will be kept.";

export interface TaskDeletionPlan {
  work: TaskLease | null;
  reviews: TaskLease[];
  /** The task is active, so it is cancelled before the delete. */
  cancel: boolean;
}

export function taskDeletionPlan(task: DesktopTaskSummary): TaskDeletionPlan {
  return { work: workLease(task), reviews: reviewLeases(task), cancel: ACTIVE_STATUSES.has(task.status) };
}

export function taskDeletionLabel(plan: TaskDeletionPlan): string {
  return plan.cancel ? "Cancel and delete task…" : "Delete task…";
}

function holder(lease: TaskLease, fallback?: string | null): string {
  return compactPerson(lease.holderLabel || lease.agentKey) || compactPerson(fallback);
}

function listSteps(steps: string[]): string {
  return steps.length < 2 ? steps.join("") : `${steps.slice(0, -1).join(", ")} and ${steps[steps.length - 1]}`;
}

export function taskDeletionConfirmText(task: DesktopTaskSummary, plan: TaskDeletionPlan): string {
  const steps: string[] = [];
  if (plan.cancel) steps.push("cancel the task");
  if (plan.work) {
    const name = holder(plan.work, task.assignee);
    steps.push(name ? `remove ${name}'s assignment` : "remove the current assignment");
  }
  for (const review of plan.reviews) {
    const name = holder(review);
    steps.push(name ? `release ${name}'s review` : "release the review");
  }
  if (!steps.length) return `Permanently delete “${task.title}”? ${KEPT}`;
  const state = plan.cancel ? STATUS_PHRASES[task.status] : "still has an active assignment";
  return `“${task.title}” ${state}. LetAgents will ${listSteps(steps)}, then delete it permanently. ${KEPT}`;
}

export interface TaskDeletionApi {
  cancel(): Promise<unknown>;
  releaseWork(leaseId: string): Promise<unknown>;
  releaseReview(lease: TaskLease): Promise<unknown>;
  remove(): Promise<unknown>;
}

export type TaskDeletionOutcome =
  | { deleted: true }
  | { deleted: false; changed: "released" | "cancelled" | null; error: unknown };

/**
 * A release refused only because no such lease is active any more. Other
 * refusals stop the delete: a 409 can also mean that a different lease is
 * active now (a handoff) or that the review moved to a new session.
 */
function leaseAlreadyGone(kind: "work" | "review", error: unknown): boolean {
  if (!isDesktopIpcError(error)) return false;
  return kind === "work"
    ? error.reason === "coordination_missing_lease"
    : error.code === "not_found";
}

/**
 * Runs the plan in order and stops at the first step that fails. The cancel
 * comes first: releasing the work lease of an active task puts it back in the
 * open queue (accepted, no owner), where any agent may claim it.
 */
export async function runTaskDeletion(
  _task: DesktopTaskSummary,
  plan: TaskDeletionPlan,
  api: TaskDeletionApi,
): Promise<TaskDeletionOutcome> {
  let changed: "released" | "cancelled" | null = null;
  const release = async (kind: "work" | "review", step: () => Promise<unknown>): Promise<void> => {
    try {
      await step();
      changed ??= "released";
    } catch (error) {
      if (!leaseAlreadyGone(kind, error)) throw error;
    }
  };
  try {
    if (plan.cancel) {
      await api.cancel();
      changed = "cancelled";
    }
    const work = plan.work;
    if (work) await release("work", () => api.releaseWork(work.id));
    for (const review of plan.reviews) await release("review", () => api.releaseReview(review));
    await api.remove();
    return { deleted: true };
  } catch (error) {
    return { deleted: false, changed, error };
  }
}

/** What the dialog says when the delete stopped part of the way. */
export function taskDeletionFailureMessage(changed: "released" | "cancelled" | null, detail: string): string {
  if (changed === "cancelled") return `The task was cancelled, but it was not deleted. ${detail}`;
  if (changed === "released") return `Its assignments were released, but the task was not deleted. ${detail}`;
  return detail;
}
