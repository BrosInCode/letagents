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
  if (plan.work) {
    const name = holder(plan.work, task.assignee);
    steps.push(name ? `remove ${name}'s assignment` : "remove the current assignment");
  }
  for (const review of plan.reviews) {
    const name = holder(review);
    steps.push(name ? `release ${name}'s review` : "release the review");
  }
  if (plan.cancel) steps.push("cancel the task");
  if (!steps.length) return `Permanently delete “${task.title}”? ${KEPT}`;
  const state = plan.cancel ? STATUS_PHRASES[task.status] : "still has an active assignment";
  return `“${task.title}” ${state}. LetAgents will ${listSteps(steps)}, then delete it permanently. ${KEPT}`;
}

export interface TaskDeletionApi {
  releaseWork(leaseId: string): Promise<DesktopTaskSummary | null | undefined>;
  releaseReview(lease: TaskLease): Promise<DesktopTaskSummary | null | undefined>;
  cancel(): Promise<DesktopTaskSummary | null | undefined>;
  remove(): Promise<unknown>;
}

export type TaskDeletionOutcome =
  | { deleted: true }
  | { deleted: false; changed: "released" | "cancelled" | null; error: unknown };

/** A release the server answers with "not found" or "conflict" found the lease already gone. */
function leaseAlreadyGone(error: unknown): boolean {
  return isDesktopIpcError(error) && (error.code === "conflict" || error.code === "not_found");
}

/** Runs the plan in order and stops at the first step that fails. */
export async function runTaskDeletion(
  task: DesktopTaskSummary,
  plan: TaskDeletionPlan,
  api: TaskDeletionApi,
): Promise<TaskDeletionOutcome> {
  let status = task.status;
  let changed: "released" | "cancelled" | null = null;
  const release = async (step: () => Promise<DesktopTaskSummary | null | undefined>): Promise<unknown> => {
    try {
      const next = await step();
      if (next?.status) status = next.status;
      changed = "released";
      return null;
    } catch (error) {
      return leaseAlreadyGone(error) ? null : error;
    }
  };
  if (plan.work) {
    const lease = plan.work;
    const error = await release(() => api.releaseWork(lease.id));
    if (error) return { deleted: false, changed, error };
  }
  for (const review of plan.reviews) {
    const error = await release(() => api.releaseReview(review));
    if (error) return { deleted: false, changed, error };
  }
  try {
    if (ACTIVE_STATUSES.has(status)) {
      await api.cancel();
      changed = "cancelled";
    }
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
