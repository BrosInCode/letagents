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

function conflict(message: string): DesktopIpcError {
  return new DesktopIpcError({ code: "conflict", status: 409, reason: null, message });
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
    "“Fix the lease” is in review. LetAgents will remove CrestFox's assignment, release LeafHarbor's review and cancel the task, then delete it permanently. This cannot be undone. Repository files and pull requests will be kept.",
  );
  const merged = task("merged", [lease("lease_r", "review", "LeafHarbor")]);
  assert.equal(taskDeletionLabel(taskDeletionPlan(merged)), "Delete task…");
  assert.match(taskDeletionConfirmText(merged, taskDeletionPlan(merged)), /still has an active assignment\. LetAgents will release LeafHarbor's review, then delete it/);
});

test("the steps run in order: release, cancel, delete", async () => {
  const calls: string[] = [];
  const inReview = task("in_review", [lease("lease_w", "work", "CrestFox"), lease("lease_r", "review", "LeafHarbor")]);
  const outcome = await runTaskDeletion(inReview, taskDeletionPlan(inReview), {
    releaseWork: async id => { calls.push(`release-work:${id}`); return task("in_review"); },
    releaseReview: async review => { calls.push(`release-review:${review.id}`); return task("in_review"); },
    cancel: async () => { calls.push("cancel"); return task("cancelled"); },
    remove: async () => { calls.push("delete"); },
  });
  assert.deepEqual(outcome, { deleted: true });
  assert.deepEqual(calls, ["release-work:lease_w", "release-review:lease_r", "cancel", "delete"]);
});

test("a lease that is already gone does not stop the delete", async () => {
  const calls: string[] = [];
  const blocked = task("blocked", [lease("lease_w", "work", "CrestFox")]);
  const outcome = await runTaskDeletion(blocked, taskDeletionPlan(blocked), {
    releaseWork: async () => { throw conflict("Work lease lease_w is no longer active"); },
    releaseReview: async () => null,
    cancel: async () => { calls.push("cancel"); return null; },
    remove: async () => { calls.push("delete"); },
  });
  assert.deepEqual(outcome, { deleted: true });
  assert.deepEqual(calls, ["cancel", "delete"]);
});

test("a failed delete after the cancel says what already changed", async () => {
  const refusal = conflict("Cancel the task and release its active work or review leases before deleting it.");
  const assigned = task("assigned");
  const outcome = await runTaskDeletion(assigned, taskDeletionPlan(assigned), {
    releaseWork: async () => null,
    releaseReview: async () => null,
    cancel: async () => task("cancelled"),
    remove: async () => { throw refusal; },
  });
  assert.deepEqual(outcome, { deleted: false, changed: "cancelled", error: refusal });
  assert.equal(
    taskDeletionFailureMessage("cancelled", refusal.message),
    "The task was cancelled, but it was not deleted. Cancel the task and release its active work or review leases before deleting it.",
  );
});

test("a refused release stops before anything else changes", async () => {
  const forbidden = new DesktopIpcError({ code: "forbidden", status: 403, reason: null, message: "Only room admins can release this lease." });
  const calls: string[] = [];
  const inProgress = task("in_progress", [lease("lease_w", "work", "CrestFox")]);
  const outcome = await runTaskDeletion(inProgress, taskDeletionPlan(inProgress), {
    releaseWork: async () => { throw forbidden; },
    releaseReview: async () => null,
    cancel: async () => { calls.push("cancel"); return null; },
    remove: async () => { calls.push("delete"); },
  });
  assert.deepEqual(outcome, { deleted: false, changed: null, error: forbidden });
  assert.deepEqual(calls, []);
});
