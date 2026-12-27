import assert from "node:assert/strict";
import test from "node:test";

import type { DesktopTaskSummary } from "../../electron/ipc-types";
import { DesktopIpcError } from "../../electron/ipc-error";
import {
  runTaskDeletion,
  taskDeletionConfirmText,
  taskDeletionFailureMessage,
  taskDeletionLabel,
  taskDeletionPlan,
} from "../src/components/desktop/content/room-board/task-deletion";

type Lease = DesktopTaskSummary["activeLeases"][number];

function lease(id: string, kind: string, holderLabel: string): Lease {
  return { id, kind, holderLabel, agentKey: null, agentSessionId: null, status: "active", updatedAt: null };
}

function task(status: string, activeLeases: Lease[] = []): DesktopTaskSummary {
  return { id: "task_7", title: "Fix the lease", status, assignee: "CrestFox", activeLeases } as unknown as DesktopTaskSummary;
}

function conflict(message: string, reason: string | null = null): DesktopIpcError {
  return new DesktopIpcError({ code: "conflict", status: 409, reason, message });
}

test("an inactive task with no leases keeps the plain delete", () => {
  const done = task("done");
  const plan = taskDeletionPlan(done);
  assert.equal(taskDeletionLabel(plan), "Delete task…");
  assert.equal(
    taskDeletionConfirmText(done, plan),
    "Permanently delete “Fix the lease”? This cannot be undone. Repository files and pull requests will be kept.",
  );
});

test("an active task says each step before it is deleted", () => {
  const inReview = task("in_review", [lease("lease_w", "work", "CrestFox | codex"), lease("lease_r", "review", "LeafHarbor")]);
  const plan = taskDeletionPlan(inReview);
  assert.equal(taskDeletionLabel(plan), "Cancel and delete task…");
  assert.equal(
    taskDeletionConfirmText(inReview, plan),
    "“Fix the lease” is in review. LetAgents will cancel the task, remove CrestFox's assignment and release LeafHarbor's review, then delete it permanently. This cannot be undone. Repository files and pull requests will be kept.",
  );
  const merged = task("merged", [lease("lease_r", "review", "LeafHarbor")]);
  assert.equal(taskDeletionLabel(taskDeletionPlan(merged)), "Delete task…");
  assert.match(taskDeletionConfirmText(merged, taskDeletionPlan(merged)), /still has an active assignment\. LetAgents will release LeafHarbor's review, then delete it/);
});

test("the cancel comes first, so the task never returns to the open queue", async () => {
  const calls: string[] = [];
  const inReview = task("in_review", [lease("lease_w", "work", "CrestFox"), lease("lease_r", "review", "LeafHarbor")]);
  const outcome = await runTaskDeletion(inReview, taskDeletionPlan(inReview), {
    cancel: async () => { calls.push("cancel"); },
    releaseWork: async id => { calls.push(`release-work:${id}`); },
    releaseReview: async review => { calls.push(`release-review:${review.id}`); },
    remove: async () => { calls.push("delete"); },
  });
  assert.deepEqual(outcome, { deleted: true });
  assert.deepEqual(calls, ["cancel", "release-work:lease_w", "release-review:lease_r", "delete"]);
});

test("a lease that is no longer active does not stop the delete", async () => {
  const calls: string[] = [];
  const blocked = task("blocked", [lease("lease_w", "work", "CrestFox"), lease("lease_r", "review", "LeafHarbor")]);
  const outcome = await runTaskDeletion(blocked, taskDeletionPlan(blocked), {
    cancel: async () => { calls.push("cancel"); },
    releaseWork: async () => { throw conflict("No active work lease exists for this task", "coordination_missing_lease"); },
    releaseReview: async () => { throw new DesktopIpcError({ code: "not_found", status: 404, reason: null, message: "Active review lease not found" }); },
    remove: async () => { calls.push("delete"); },
  });
  assert.deepEqual(outcome, { deleted: true });
  assert.deepEqual(calls, ["cancel", "delete"]);
});

test("a lease that moved to someone else stops the delete", async () => {
  for (const refusal of [
    conflict("Lease lease_w is no longer the active work lease for this task", "coordination_stale_lease_reference"),
    conflict("Work lease lease_w is no longer active", "coordination_stale_lease"),
  ]) {
    const calls: string[] = [];
    const inProgress = task("in_progress", [lease("lease_w", "work", "CrestFox")]);
    const outcome = await runTaskDeletion(inProgress, taskDeletionPlan(inProgress), {
      cancel: async () => { calls.push("cancel"); },
      releaseWork: async () => { throw refusal; },
      releaseReview: async () => undefined,
      remove: async () => { calls.push("delete"); },
    });
    assert.deepEqual(outcome, { deleted: false, changed: "cancelled", error: refusal });
    assert.deepEqual(calls, ["cancel"]);
  }
  const moved = conflict("Review lease changed before it could be released; re-read and retry.", "coordination_review_lease_stale");
  const merged = task("merged", [lease("lease_r", "review", "LeafHarbor")]);
  const outcome = await runTaskDeletion(merged, taskDeletionPlan(merged), {
    cancel: async () => undefined,
    releaseWork: async () => undefined,
    releaseReview: async () => { throw moved; },
    remove: async () => { throw new Error("must not delete"); },
  });
  assert.deepEqual(outcome, { deleted: false, changed: null, error: moved });
});

test("a failed delete after the cancel says what already changed", async () => {
  const refusal = conflict("Cancel the task and release its active work or review leases before deleting it.");
  const assigned = task("assigned");
  const outcome = await runTaskDeletion(assigned, taskDeletionPlan(assigned), {
    cancel: async () => undefined,
    releaseWork: async () => undefined,
    releaseReview: async () => undefined,
    remove: async () => { throw refusal; },
  });
  assert.deepEqual(outcome, { deleted: false, changed: "cancelled", error: refusal });
  assert.equal(
    taskDeletionFailureMessage("cancelled", refusal.message),
    "The task was cancelled, but it was not deleted. Cancel the task and release its active work or review leases before deleting it.",
  );
});

test("a refused cancel stops before anything else changes", async () => {
  const forbidden = new DesktopIpcError({ code: "forbidden", status: 403, reason: null, message: "Only room admins can cancel tasks." });
  const calls: string[] = [];
  const inProgress = task("in_progress", [lease("lease_w", "work", "CrestFox")]);
  const outcome = await runTaskDeletion(inProgress, taskDeletionPlan(inProgress), {
    cancel: async () => { throw forbidden; },
    releaseWork: async () => { calls.push("release"); },
    releaseReview: async () => undefined,
    remove: async () => { calls.push("delete"); },
  });
  assert.deepEqual(outcome, { deleted: false, changed: null, error: forbidden });
  assert.deepEqual(calls, []);
});
