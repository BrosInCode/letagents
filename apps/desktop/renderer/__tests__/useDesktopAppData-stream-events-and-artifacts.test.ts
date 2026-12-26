import { activityUnread } from '../../../../shared/ui/activity/unread';
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { effectScope } from "vue";
import type {
  DesktopAuthStatus,
  DesktopGitHubRoomEvent,
  DesktopRoomMessage,
  DesktopRoomSharedArtifact,
  DesktopRoomSnapshot,
} from "../../electron/ipc-types";
import {
  createHarness,
  withDesktopBridge,
  deferred,
  focusEntry,
  roomSnapshot,
  roomMessage,
  messageIds,
  focusSnapshot,
  taskSummary,
  reasoningSession,
  sharedArtifact,
  flushAsync,
} from "./useDesktopAppData.fixture";

describe("useDesktopAppData handleRoomStreamEvent refresh gating", () => {
  it("applies a task_update to the snapshot without scheduling a full refresh", () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot();

    harness.state.handleRoomStreamEvent({
      type: "task_update",
      roomIdentifier: "focus_a",
      task: taskSummary("task_1"),
    });

    assert.deepEqual(harness.selectedSnapshot.value?.tasks.map((task) => task.id), ["task_1"]);
    assert.deepEqual(harness.metadataRefreshCalls, []);
    assert.deepEqual(harness.getSnapshotRequests, []);
  });

  it("counts every canonical delivery through bootstrap, replay, catchup and account changes", async () => {
    const harness = createHarness();
    harness.authStatus.value = { authenticated: true, account: { id: "viewer-a" }, apiUrl: "https://example.test" } as DesktopAuthStatus;
    await withDesktopBridge(harness.windowBridge, async () => {
      const initial = deferred<DesktopRoomSnapshot>();
      harness.nextSelectedSnapshot = initial.promise;
      const loading = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      await flushAsync();
      for (const [id, eventType] of [["run", "workflow_run"], ["review", "pull_request_review_comment"], ["thread", "pull_request_review_thread"]] as const) {
        harness.state.handleRoomStreamEvent({ type: "github_event", roomIdentifier: "focus_a", event: { ...githubRoomEvent(id), eventType } });
      }
      assert.equal(activityUnread.count("focus_a"), 3);
      const snapshot = focusSnapshot();
      snapshot.githubEvents = { roomIdentifier: "focus_a", githubRoomIdentifier: null, hasMore: false,
        events: [githubRoomEvent("historic"), githubRoomEvent("run")] };
      initial.resolve(snapshot);
      await loading;
      assert.equal(activityUnread.count("focus_a"), 3, "buffer replay and initial history do not lose or duplicate arrivals");
      harness.state.handleRoomStreamEvent({ type: "github_event", roomIdentifier: "focus_a", event: githubRoomEvent("run") });
      assert.equal(activityUnread.count("focus_a"), 3);
      activityUnread.acknowledge("focus_a", ["review"]);
      assert.equal(activityUnread.count("focus_a"), 2);
      harness.state.handleRefreshRoom({ ...snapshot, githubEvents: { ...snapshot.githubEvents!, events: [githubRoomEvent("historic"), githubRoomEvent("run"), githubRoomEvent("catchup")] } });
      assert.equal(activityUnread.count("focus_a"), 3, "new IDs in a successful latest-page repair count even when old by wall clock");
      harness.authStatus.value = { authenticated: true, account: { id: "viewer-b" }, apiUrl: "https://example.test" } as DesktopAuthStatus;
      harness.state.handleRoomStreamEvent({ type: "github_event", roomIdentifier: "focus_a", event: githubRoomEvent("old-stream") });
      assert.equal(activityUnread.count("focus_a"), 0, "old account stream cannot populate the new account's badge");
    });
  });

  it("applies a github_event to the snapshot without scheduling a full refresh", () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot();

    harness.state.handleRoomStreamEvent({
      type: "github_event",
      roomIdentifier: "focus_a",
      event: githubRoomEvent("ghe_1"),
    });

    assert.deepEqual(
      harness.selectedSnapshot.value?.githubEvents?.events.map((event) => event.id),
      ["ghe_1"],
    );
    assert.deepEqual(harness.metadataRefreshCalls, []);
  });

  it("applies reasoning update and removal without scheduling a full refresh", () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot();

    harness.state.handleRoomStreamEvent({
      type: "reasoning_update",
      roomIdentifier: "focus_a",
      session: reasoningSession("reason_1"),
    });
    assert.deepEqual(
      harness.selectedSnapshot.value?.reasoningSessions.map((session) => session.id),
      ["reason_1"],
    );

    harness.state.handleRoomStreamEvent({
      type: "reasoning_remove",
      roomIdentifier: "focus_a",
      sessionId: "reason_1",
    });
    assert.deepEqual(harness.selectedSnapshot.value?.reasoningSessions, []);
    assert.deepEqual(harness.metadataRefreshCalls, []);
  });

  it("appends an ordinary agent message without scheduling a refresh", () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot([roomMessage("msg_1", "Existing")]);

    harness.state.handleRoomStreamEvent({
      type: "message",
      roomIdentifier: "focus_a",
      message: agentMessage("msg_2"),
    });

    assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_1", "msg_2"]);
    assert.deepEqual(harness.metadataRefreshCalls, []);
  });

  it("schedules a refresh when a message references a thread root outside the loaded window", () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot([roomMessage("msg_1", "Existing")]);

    harness.state.handleRoomStreamEvent({
      type: "message",
      roomIdentifier: "focus_a",
      message: threadReplyMessage("msg_2", "msg_missing"),
    });

    assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_1", "msg_2"]);
    assert.equal(harness.metadataRefreshCalls.length, 1);
  });

  it("does not schedule a refresh for a reply whose root is in the loaded window", () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot([roomMessage("msg_1", "Root")]);

    harness.state.handleRoomStreamEvent({
      type: "message",
      roomIdentifier: "focus_a",
      message: threadReplyMessage("msg_2", "msg_1", "msg_1"),
    });

    assert.deepEqual(harness.metadataRefreshCalls, []);
  });

  it("refetches only artifacts on artifact_update instead of the whole snapshot", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot();
    harness.nextArtifacts = [sharedArtifact("artifact:pr:1")];

    await withDesktopBridge(harness.windowBridge, async () => {
      harness.state.handleRoomStreamEvent({
        type: "artifact_update",
        roomIdentifier: "focus_a",
        artifactIdentityKey: "artifact:pr:1",
        artifact: null,
      });
      await flushAsync();
    });

    assert.deepEqual(harness.getArtifactsRequests, ["focus_a"]);
    assert.deepEqual(harness.getSnapshotRequests, []);
    assert.deepEqual(harness.metadataRefreshCalls, []);
    assert.deepEqual(
      harness.selectedSnapshot.value?.roomArtifacts.map((artifact) => artifact.identityKey),
      ["artifact:pr:1"],
    );
  });

  it("coalesces an artifact burst into one read and one trailing read without applying the superseded response", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot([roomMessage("msg_held", "Preserved")]);
    const first = deferred<DesktopRoomSharedArtifact[]>();
    const trailing = deferred<DesktopRoomSharedArtifact[]>();
    harness.nextArtifacts = first.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      for (let index = 0; index < 25; index += 1) artifactUpdate(harness, null);
      assert.deepEqual(harness.getArtifactsRequests, ["focus_a"]);
      harness.nextArtifacts = trailing.promise;
      first.resolve([sharedArtifact("artifact:stale")]);
      await flushAsync();
      assert.deepEqual(harness.getArtifactsRequests, ["focus_a", "focus_a"]);
      assert.deepEqual(harness.selectedSnapshot.value?.roomArtifacts, []);
      const expected = sharedArtifact("artifact:latest");
      trailing.resolve([expected]);
      await flushAsync();
      assert.deepEqual(harness.selectedSnapshot.value?.roomArtifacts, [expected]);
      assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_held"]);
      assert.deepEqual(harness.getSnapshotRequests, []);
    });
  });

  it("applies typed artifact events immediately while a trailing read preserves their freshness", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot();
    const first = deferred<DesktopRoomSharedArtifact[]>();
    const trailing = deferred<DesktopRoomSharedArtifact[]>();
    harness.nextArtifacts = first.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      artifactUpdate(harness, null);
      const pushed = sharedArtifact("artifact:pushed");
      artifactUpdate(harness, pushed);
      assert.deepEqual(harness.selectedSnapshot.value?.roomArtifacts, [pushed]);
      harness.nextArtifacts = trailing.promise;
      first.resolve([]);
      await flushAsync();
      assert.deepEqual(harness.selectedSnapshot.value?.roomArtifacts, [pushed]);
      const canonical = { ...pushed, title: "Canonical title" };
      trailing.resolve([canonical]);
      await flushAsync();
      assert.deepEqual(harness.selectedSnapshot.value?.roomArtifacts, [canonical]);
    });
  });

  it("does not replace artifacts from a newer snapshot or explicit mutation with an older read", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot();
    const pending = deferred<DesktopRoomSharedArtifact[]>();
    harness.nextArtifacts = pending.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      artifactUpdate(harness, null);
      const newer = roomSnapshot("focus_a", { roomArtifacts: [sharedArtifact("artifact:mutation")] });
      harness.state.handleRefreshRoom(newer);
      const retained = harness.selectedSnapshot.value?.roomArtifacts;
      pending.resolve([sharedArtifact("artifact:older-read")]);
      await flushAsync();
      assert.strictEqual(harness.selectedSnapshot.value?.roomArtifacts, retained);
      assert.deepEqual(harness.selectedSnapshot.value?.roomArtifacts, newer.roomArtifacts);
      assert.deepEqual(harness.getArtifactsRequests, ["focus_a"]);
    });
  });

  it("retries a failed artifact read only for a pending or later invalidation", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot();
    const first = deferred<DesktopRoomSharedArtifact[]>();
    const trailing = deferred<DesktopRoomSharedArtifact[]>();
    harness.nextArtifacts = first.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      artifactUpdate(harness, null);
      artifactUpdate(harness, null);
      harness.nextArtifacts = trailing.promise;
      first.reject(new Error("offline"));
      await flushAsync();
      assert.equal(harness.getArtifactsRequests.length, 2);
      trailing.reject(new Error("still offline"));
      await flushAsync();
      assert.equal(harness.getArtifactsRequests.length, 2);
      harness.nextArtifacts = [sharedArtifact("artifact:recovered")];
      artifactUpdate(harness, null);
      await flushAsync();
      assert.equal(harness.getArtifactsRequests.length, 3);
      assert.deepEqual(harness.selectedSnapshot.value?.roomArtifacts, harness.nextArtifacts);
    });
  });

  it("fences artifact reads and pending invalidations across account changes and session reset", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot();
    const priorAccount = deferred<DesktopRoomSharedArtifact[]>();
    const priorSession = deferred<DesktopRoomSharedArtifact[]>();
    harness.nextArtifacts = priorAccount.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      artifactUpdate(harness, null);
      artifactUpdate(harness, null);
      harness.authStatus.value = { account: { id: "account_new" } } as DesktopAuthStatus;
      harness.nextArtifacts = priorSession.promise;
      artifactUpdate(harness, null);
      harness.state.invalidateSession();
      const current = sharedArtifact("artifact:current-account-session");
      harness.nextArtifacts = [current];
      artifactUpdate(harness, null);
      await flushAsync();
      priorAccount.resolve([sharedArtifact("artifact:prior-account")]);
      priorSession.resolve([sharedArtifact("artifact:prior-session")]);
      await flushAsync();
      assert.equal(harness.getArtifactsRequests.length, 3);
      assert.deepEqual(harness.selectedSnapshot.value?.roomArtifacts, [current]);
    });
  });

  it("does not reuse an artifact read after navigating away and back to the same cached room", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot();
    const originalSnapshot = harness.selectedSnapshot.value;
    const pending = deferred<DesktopRoomSharedArtifact[]>();
    harness.nextArtifacts = pending.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      artifactUpdate(harness, null);
      artifactUpdate(harness, null);
      harness.activeEntry.value = focusEntry("focus_b");
      harness.selectedSnapshot.value = roomSnapshot("focus_b");
      harness.activeEntry.value = focusEntry("focus_a");
      harness.selectedSnapshot.value = originalSnapshot;
      harness.nextArtifacts = [sharedArtifact("artifact:return")];
      artifactUpdate(harness, null);
      await flushAsync();
      pending.resolve([sharedArtifact("artifact:before-navigation")]);
      await flushAsync();
      assert.deepEqual(harness.getArtifactsRequests, ["focus_a", "focus_a"]);
      assert.deepEqual(harness.selectedSnapshot.value?.roomArtifacts, harness.nextArtifacts);
    });
  });

  it("rejects an artifact response from a previous room-stream lifecycle", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot();
    const pending = deferred<DesktopRoomSharedArtifact[]>();
    harness.nextArtifacts = pending.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      await harness.state.syncSelectedRoomStream("focus_a");
      artifactUpdate(harness, null);
      artifactUpdate(harness, null);
      await harness.state.syncSelectedRoomStream(null);
      await harness.state.syncSelectedRoomStream("focus_a");
      pending.resolve([sharedArtifact("artifact:old-stream")]);
      await flushAsync();
      assert.deepEqual(harness.selectedSnapshot.value?.roomArtifacts, []);
      assert.deepEqual(harness.getArtifactsRequests, ["focus_a"]);
      harness.nextArtifacts = [sharedArtifact("artifact:new-stream")];
      artifactUpdate(harness, null);
      await flushAsync();
      assert.equal(harness.getArtifactsRequests.length, 2);
      assert.deepEqual(harness.selectedSnapshot.value?.roomArtifacts, harness.nextArtifacts);
    });
  });

  it("discards artifact responses and trailing refreshes after the owner scope is disposed", async () => {
    const scope = effectScope();
    const harness = scope.run(() => createHarness())!;
    harness.selectedSnapshot.value = focusSnapshot();
    const pending = deferred<DesktopRoomSharedArtifact[]>();
    harness.nextArtifacts = pending.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      artifactUpdate(harness, null);
      artifactUpdate(harness, null);
      scope.stop();
      pending.resolve([sharedArtifact("artifact:disposed")]);
      await flushAsync();
      assert.deepEqual(harness.selectedSnapshot.value?.roomArtifacts, []);
      assert.deepEqual(harness.getArtifactsRequests, ["focus_a"]);
    });
  });
});

function artifactUpdate(harness: ReturnType<typeof createHarness>, artifact: DesktopRoomSharedArtifact | null): void {
  harness.state.handleRoomStreamEvent({
    type: "artifact_update", roomIdentifier: "focus_a",
    artifactIdentityKey: artifact?.identityKey ?? "artifact:changed", artifact,
  });
}

function agentMessage(id: string): DesktopRoomMessage {
  return {
    ...roomMessage(id, id),
    source: "agent",
  };
}

function threadReplyMessage(
  id: string,
  threadRootId: string,
  threadReplyToId: string | null = null,
): DesktopRoomMessage {
  return {
    ...roomMessage(id, id),
    source: "agent",
    threadRootId,
    threadReplyToId,
  };
}

function githubRoomEvent(id: string): DesktopGitHubRoomEvent {
  return {
    id,
    eventType: "pull_request",
    action: "opened",
    githubObjectId: null,
    githubObjectUrl: null,
    title: null,
    state: null,
    actorLogin: null,
    metadata: {},
    linkedTaskId: null,
    createdAt: "2026-07-02T00:00:00.000Z",
  };
}
