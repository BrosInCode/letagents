import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  DesktopAppInfo,
  DesktopRoomSnapshot,
  RepoStatus,
} from "../../electron/ipc-types";
import { SERVER_LIST_PENDING_MESSAGE } from "../../../../shared/local-room-identity.mjs";
import {
  createHarness,
  withDesktopBridge,
  accountRoomEntry,
  deferred,
  parentEntry,
  focusEntry,
  roomSnapshot,
  nonReadySnapshot,
  roomMessage,
  messageIds,
  focusSnapshot,
  taskSummary,
  reasoningSession,
  sharedArtifact,
  flushAsync,
  repoStatusFixture,
  canceledOpenRoom,
} from "./useDesktopAppData.fixture";

describe("useDesktopAppData selected focus room snapshots", () => {
  it("shows an optimistic snapshot only for uncached focus room loads", async () => {
    const harness = createHarness();

    await withDesktopBridge(harness.windowBridge, async () => {
      const firstSnapshot = deferred<DesktopRoomSnapshot>();
      harness.nextSelectedSnapshot = firstSnapshot.promise;

      const firstRefresh = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);

      assert.equal(harness.state.selectedSnapshotLoading.value, true);
      assert.equal(harness.selectedSnapshot.value?.roomIdentifier, "focus_a");
      assert.deepEqual(harness.selectedSnapshot.value?.messages, []);

      firstSnapshot.resolve(roomSnapshot("focus_a", {
        kind: "focus",
        parentRoomId: "room_parent",
        messages: [roomMessage("msg_1", "Cached focus message")],
      }));
      await firstRefresh;

      assert.equal(harness.state.selectedSnapshotLoading.value, false);
      assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_1"]);
    });
  });

  it("keeps cached focus messages visible while refreshing in the background", async () => {
    const harness = createHarness();

    await withDesktopBridge(harness.windowBridge, async () => {
      harness.nextSelectedSnapshot = Promise.resolve(roomSnapshot("focus_a", {
        kind: "focus",
        parentRoomId: "room_parent",
        messages: [roomMessage("msg_1", "Cached focus message")],
      }));
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);

      harness.activeEntry.value = parentEntry();
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);

      const backgroundSnapshot = deferred<DesktopRoomSnapshot>();
      harness.nextSelectedSnapshot = backgroundSnapshot.promise;
      harness.activeEntry.value = focusEntry("focus_a", "Focus A");

      const backgroundRefresh = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      await flushAsync();

      assert.equal(harness.state.selectedSnapshotLoading.value, false);
      assert.equal(harness.selectedSnapshot.value?.roomIdentifier, "focus_a");
      assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_1"]);
      assert.deepEqual(harness.getSnapshotRequests, ["focus_a", "focus_a"]);

      backgroundSnapshot.resolve(roomSnapshot("focus_a", {
        kind: "focus",
        parentRoomId: "room_parent",
        messages: [
          roomMessage("msg_1", "Cached focus message"),
          roomMessage("msg_2", "Fresh focus message"),
        ],
      }));
      await backgroundRefresh;

      assert.equal(harness.state.selectedSnapshotLoading.value, false);
      assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_1", "msg_2"]);
    });
  });

  it("keeps independent cached snapshots for multiple focus rooms and updates them after sends", async () => {
    const harness = createHarness();

    await withDesktopBridge(harness.windowBridge, async () => {
      harness.nextSelectedSnapshot = Promise.resolve(roomSnapshot("focus_a", {
        kind: "focus",
        parentRoomId: "room_parent",
        messages: [roomMessage("msg_1", "Focus A")],
      }));
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      harness.state.handleMessageSent(roomMessage("msg_3", "Local send in Focus A"));

      harness.activeEntry.value = focusEntry("focus_b", "Focus B");
      harness.nextSelectedSnapshot = Promise.resolve(roomSnapshot("focus_b", {
        kind: "focus",
        parentRoomId: "room_parent",
        messages: [roomMessage("msg_2", "Focus B")],
      }));
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);

      const focusARefresh = deferred<DesktopRoomSnapshot>();
      harness.nextSelectedSnapshot = focusARefresh.promise;
      harness.activeEntry.value = focusEntry("focus_a", "Focus A");
      const pendingFocusA = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);

      assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_1", "msg_3"]);
      assert.equal(harness.state.selectedSnapshotLoading.value, false);

      focusARefresh.resolve(roomSnapshot("focus_a", {
        kind: "focus",
        parentRoomId: "room_parent",
        messages: [roomMessage("msg_1", "Focus A")],
      }));
      await pendingFocusA;

      const focusBRefresh = deferred<DesktopRoomSnapshot>();
      harness.nextSelectedSnapshot = focusBRefresh.promise;
      harness.activeEntry.value = focusEntry("focus_b", "Focus B");
      const pendingFocusB = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);

      assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_2"]);
      assert.equal(harness.state.selectedSnapshotLoading.value, false);

      focusBRefresh.resolve(roomSnapshot("focus_b", {
        kind: "focus",
        parentRoomId: "room_parent",
        messages: [
          roomMessage("msg_2", "Focus B"),
          roomMessage("msg_4", "Fresh Focus B"),
        ],
      }));
      await pendingFocusB;

      assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_2", "msg_4"]);
    });
  });

  it("keeps cache current when selectedSnapshot is updated outside the data composable", async () => {
    const harness = createHarness();

    await withDesktopBridge(harness.windowBridge, async () => {
      harness.nextSelectedSnapshot = Promise.resolve(roomSnapshot("focus_a", {
        kind: "focus",
        parentRoomId: "room_parent",
        messages: [roomMessage("msg_1", "Focus A")],
      }));
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);

      harness.selectedSnapshot.value = roomSnapshot("focus_a", {
        kind: "focus",
        parentRoomId: "room_parent",
        messages: [
          roomMessage("msg_1", "Focus A"),
          roomMessage("msg_5", "Live metadata refresh"),
        ],
      });

      harness.activeEntry.value = parentEntry();
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);

      const focusARefresh = deferred<DesktopRoomSnapshot>();
      harness.nextSelectedSnapshot = focusARefresh.promise;
      harness.activeEntry.value = focusEntry("focus_a", "Focus A");
      const pendingFocusA = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);

      assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_1", "msg_5"]);
      assert.equal(harness.state.selectedSnapshotLoading.value, false);

      focusARefresh.resolve(roomSnapshot("focus_a", {
        kind: "focus",
        parentRoomId: "room_parent",
        messages: [
          roomMessage("msg_1", "Focus A"),
          roomMessage("msg_5", "Live metadata refresh"),
        ],
      }));
      await pendingFocusA;
    });
  });

  it("drops a cached focus snapshot after an authoritative non-ready refresh", async () => {
    const harness = createHarness();

    await withDesktopBridge(harness.windowBridge, async () => {
      harness.nextSelectedSnapshot = Promise.resolve(roomSnapshot("focus_a", {
        kind: "focus",
        parentRoomId: "room_parent",
        messages: [roomMessage("msg_1", "Focus A")],
      }));
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);

      harness.activeEntry.value = parentEntry();
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);

      harness.nextSelectedSnapshot = Promise.resolve(nonReadySnapshot("focus_a", "forbidden"));
      harness.activeEntry.value = focusEntry("focus_a", "Focus A");
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      assert.equal(harness.selectedSnapshot.value?.access.status, "forbidden");

      harness.activeEntry.value = parentEntry();
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);

      const focusARefresh = deferred<DesktopRoomSnapshot>();
      harness.nextSelectedSnapshot = focusARefresh.promise;
      harness.activeEntry.value = focusEntry("focus_a", "Focus A");
      const pendingFocusA = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);

      assert.equal(harness.state.selectedSnapshotLoading.value, true);
      assert.equal(harness.selectedSnapshot.value?.roomIdentifier, "focus_a");
      assert.deepEqual(messageIds(harness.selectedSnapshot.value), []);

      focusARefresh.resolve(roomSnapshot("focus_a", {
        kind: "focus",
        parentRoomId: "room_parent",
        messages: [roomMessage("msg_2", "Focus A restored")],
      }));
      await pendingFocusA;
      assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_2"]);
    });
  });
});

it("keeps watcher statistics when room refresh finishes later and when reopening the same room", async () => {
  const openingStatus = {
    ...repoStatusFixture(), isGitRepo: true, defaultBranch: "master", branchDelta: null, branchDeltas: [],
  };
  const harness = createHarness({ openedRoom: {
    ...canceledOpenRoom(), canceled: false, repoPath: openingStatus.rootPath,
    repoStatus: openingStatus, roomIdentifier: "room_parent", snapshot: roomSnapshot("room_parent"),
  } });
  harness.activeEntry.value = parentEntry();
  const appInfo = deferred<DesktopAppInfo>();
  harness.nextAppInfo = appInfo.promise;
  const delta = { branch: "staging", baseBranch: "master", filesChanged: 2, additions: 8, deletions: 3 };
  const watchedStatus = { ...openingStatus, branchDelta: delta, branchDeltas: [delta] };

  await withDesktopBridge(harness.windowBridge, async () => {
    const refresh = harness.state.refresh();
    await flushAsync();
    // The watcher can deliver full statistics while other refresh requests wait.
    harness.repoStatus.value = watchedStatus;
    appInfo.resolve({} as DesktopAppInfo);
    await refresh;
    assert.deepEqual(harness.repoStatus.value, watchedStatus);
    await harness.state.refresh();
    assert.deepEqual(harness.repoStatus.value, watchedStatus);
    assert.equal(harness.rootRoomSnapshot.value?.roomIdentifier, "room_parent");
  });
});

describe("useDesktopAppData root room refresh", () => {
  it("restores an alias-only selection after the API renames its project, without a folder or workspace fallback", async () => {
    const canonical = "github.com/brosincode/letagents";
    const harness = createHarness({ selectedRootRoomIdentifier: "sky-lake" });
    harness.rootRoomSnapshot.value = null;
    harness.activeEntry.value = { ...parentEntry(), roomIdentifier: canonical };
    harness.nextAccountRooms = [accountRoomEntry(canonical, { displayName: "letagents", name: "sky-lake" })];
    const canonicalSnapshot = roomSnapshot(canonical);
    canonicalSnapshot.room!.displayName = "letagents";
    const bridge = harness.windowBridge as { letagentsDesktop: { room: {
      getSnapshot: (identifier: string | null) => Promise<DesktopRoomSnapshot>;
    } } };
    bridge.letagentsDesktop.room.getSnapshot = async (identifier) => {
      harness.getSnapshotRequests.push(identifier);
      if (identifier === "sky-lake") {
        const missing = nonReadySnapshot(identifier, "unavailable");
        missing.access.httpStatus = 404;
        return missing;
      }
      assert.equal(identifier, canonical, "must not fall back to another workspace room");
      return canonicalSnapshot;
    };
    await withDesktopBridge(harness.windowBridge, () => harness.state.refresh());
    assert.deepEqual(harness.getSnapshotRequests, ["sky-lake", canonical]);
    assert.equal(harness.rootRoomSnapshot.value?.roomIdentifier, canonical);
    assert.equal(harness.selectedSnapshot.value?.roomIdentifier, canonical);
    assert.equal(harness.rootRoomSnapshot.value?.room?.displayName, "letagents");
  });

  it("reads a folder-derived server room again after the account list answered, instead of staying unavailable", async () => {
    const id = "local-autodownloader-7d47027e95";
    const harness = createHarness({ selectedRootRoomIdentifier: id });
    harness.rootRoomSnapshot.value = null;
    harness.activeEntry.value = { ...parentEntry(), roomIdentifier: id };
    harness.nextAccountRooms = [accountRoomEntry(id, { displayName: "fern-river" })];
    const bridge = harness.windowBridge as { letagentsDesktop: { room: {
      getSnapshot: (identifier: string | null) => Promise<DesktopRoomSnapshot>;
    } } };
    bridge.letagentsDesktop.room.getSnapshot = async (identifier) => {
      harness.getSnapshotRequests.push(identifier);
      // The first read ran before the room list answered: no local record, retryable.
      return harness.getSnapshotRequests.length === 1 ? nonReadySnapshot(identifier!, "unavailable") : roomSnapshot(id);
    };
    await withDesktopBridge(harness.windowBridge, () => harness.state.refresh());
    assert.deepEqual(harness.getSnapshotRequests.slice(0, 2), [id, id]);
    assert.equal(harness.rootRoomSnapshot.value?.access.status, "ready");
  });

  it("reads a root room that waits for the room list again when a list answer arrives, once", async () => {
    const id = "local-autodownloader-7d47027e95";
    const harness = createHarness({ selectedRootRoomIdentifier: id });
    harness.activeEntry.value = { ...parentEntry(), roomIdentifier: id };
    const waiting = nonReadySnapshot(id, "unavailable");
    waiting.access.message = SERVER_LIST_PENDING_MESSAGE;
    harness.rootRoomSnapshot.value = waiting;
    harness.nextAccountRooms = [accountRoomEntry(id, { displayName: "fern-river" })];
    const bridge = harness.windowBridge as { letagentsDesktop: { room: {
      getSnapshot: (identifier: string | null) => Promise<DesktopRoomSnapshot>;
    } } };
    let online = false;
    bridge.letagentsDesktop.room.getSnapshot = async (identifier) => {
      harness.getSnapshotRequests.push(identifier);
      if (online) return roomSnapshot(id);
      const again = nonReadySnapshot(identifier!, "unavailable");
      again.access.message = SERVER_LIST_PENDING_MESSAGE;
      return again;
    };
    await withDesktopBridge(harness.windowBridge, async () => {
      // Offline: the answer holds only this device's rooms, so nothing is read again, tick after tick.
      harness.nextAccountRooms = [accountRoomEntry("local_5c489963", { source: "local" })];
      for (let tick = 0; tick < 3; tick += 1) await harness.state.refreshAccountRooms();
      assert.equal(harness.getSnapshotRequests.length, 0);
      assert.equal(harness.listAccountRoomsCalls.length, 3, "one list call per tick, no full refresh");
      // The network is back and the list answers: the waiting room is read again.
      online = true;
      harness.nextAccountRooms = [accountRoomEntry(id, { displayName: "fern-river" })];
      await harness.state.refreshAccountRooms();
      const reads = harness.getSnapshotRequests.filter((request) => request === id).length;
      assert.ok(reads >= 1);
      assert.equal(harness.rootRoomSnapshot.value?.access.status, "ready");
      // The room is ready now: the next list answer reads nothing.
      const before = harness.getSnapshotRequests.length;
      await harness.state.refreshAccountRooms();
      assert.equal(harness.getSnapshotRequests.length, before);
    });
  });

  it("opens the room without waiting for a slow folder Git status, and applies the status when it comes", async () => {
    // A cold Git read of a repository with hundreds of worktrees took over 15 s.
    // The room had arrived in a second, but the first load waited for both and
    // timed out as "This room didn't load".
    const harness = createHarness({ selectedRootRoomIdentifier: "room_parent", snapshotTimeoutMs: 4_000 });
    harness.rootRoomSnapshot.value = null;
    harness.activeEntry.value = parentEntry();
    let answerStatus: (status: RepoStatus) => void = () => undefined;
    const bridge = harness.windowBridge as { letagentsDesktop: { repos: { getStatus: () => Promise<RepoStatus> } } };
    bridge.letagentsDesktop.repos.getStatus = () => new Promise((resolve) => { answerStatus = resolve; });

    await withDesktopBridge(harness.windowBridge, async () => {
      const started = Date.now();
      await harness.state.refresh();
      assert.ok(Date.now() - started < 2_500, "the room waits one short grace for Git, not one per caller");
      assert.ok(harness.rootRoomSnapshot.value, "the root room loaded");
      assert.equal(harness.selectedSnapshot.value?.access.status, "ready", "the room shows, not an error");
      assert.equal(harness.repoStatus.value, null, "no folder details yet");
      answerStatus({ ...repoStatusFixture(), branch: "late-branch" });
      await flushAsync();
    });
    assert.equal(harness.repoStatus.value?.branch, "late-branch", "the late Git status is applied to the same room");
  });

  it("keeps live tasks, reasoning and artifacts when a board action refreshes the root room", async () => {
    const harness = createHarness();
    harness.activeEntry.value = parentEntry();
    harness.rootRoomSnapshot.value = roomSnapshot("room_parent", {
      tasks: [
        { ...taskSummary("task_1"), status: "merged" },
        { ...taskSummary("task_2"), status: "in_progress" },
      ],
    });

    await withDesktopBridge(harness.windowBridge, async () => {
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      harness.getSnapshotRequests.length = 0;
      harness.metadataRefreshCalls.length = 0;
      harness.nextArtifacts = [sharedArtifact("artifact:pr:1")];
      harness.state.handleRoomStreamEvent({
        type: "task_update",
        roomIdentifier: "room_parent",
        task: { ...taskSummary("task_2"), status: "merged" },
      });
      harness.state.handleRoomStreamEvent({
        type: "reasoning_update",
        roomIdentifier: "room_parent",
        session: reasoningSession("reason_live"),
      });
      harness.state.handleRoomStreamEvent({
        type: "artifact_update",
        roomIdentifier: "room_parent",
        artifact: sharedArtifact("artifact:pr:1"),
      });
      await flushAsync();
      // Board "Mark Done" hands back the saved task, then asks for a refresh.
      harness.state.upsertSelectedTask({ ...taskSummary("task_1"), status: "done" });
      harness.state.handleRefreshRoom();
      await flushAsync();
    });

    const selected = harness.selectedSnapshot.value;
    assert.deepEqual(selected?.tasks.map((task) => `${task.id}:${task.status}`), ["task_1:done", "task_2:merged"]);
    assert.deepEqual(selected?.reasoningSessions.map((session) => session.id), ["reason_live"]);
    assert.deepEqual(selected?.roomArtifacts.map((artifact) => artifact.identityKey), ["artifact:pr:1"]);
    // The full server read owns the refresh; the root copy is left as it was.
    assert.deepEqual(harness.metadataRefreshCalls, [0]);
    assert.deepEqual(harness.rootRoomSnapshot.value?.tasks.map((task) => task.status), ["merged", "in_progress"]);
  });

  it("still reloads a focus room's own snapshot when it is refreshed", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot([]);

    await withDesktopBridge(harness.windowBridge, async () => {
      harness.state.handleRefreshRoom();
      await flushAsync();
    });

    assert.deepEqual(harness.getSnapshotRequests, ["focus_a"]);
    assert.deepEqual(harness.metadataRefreshCalls, [0]);
  });
});

describe("useDesktopAppData session invalidation", () => {
  it("drops a pre-sign-out root and account refresh that resolves after the session is cleared", async () => {
    const harness = createHarness();
    const appInfo = deferred<DesktopAppInfo>();
    harness.nextAppInfo = appInfo.promise;
    harness.nextAccountRooms = [accountRoomEntry("private_room")];

    await withDesktopBridge(harness.windowBridge, async () => {
      const refresh = harness.state.refresh();
      await flushAsync();

      harness.state.invalidateSession();
      harness.rootRoomSnapshot.value = null;
      harness.selectedSnapshot.value = null;
      harness.accountRooms.value = [];
      harness.settingsAccountRooms.value = [];

      appInfo.resolve({} as DesktopAppInfo);
      await refresh;
    });

    assert.equal(harness.rootRoomSnapshot.value, null);
    assert.equal(harness.selectedSnapshot.value, null);
    assert.deepEqual(harness.accountRooms.value, []);
    assert.deepEqual(harness.settingsAccountRooms.value, []);
  });
});

describe("useDesktopAppData refreshAccountRooms", () => {
  it("issues a single include-archived fetch and splits archived from visible rooms", async () => {
    const harness = createHarness();
    harness.nextAccountRooms = [
      accountRoomEntry("room_visible", { archived: false }),
      accountRoomEntry("room_archived", { archived: true }),
    ];

    await withDesktopBridge(harness.windowBridge, async () => {
      await harness.state.refreshAccountRooms();
    });

    assert.deepEqual(harness.listAccountRoomsCalls, [
      { includeArchived: true, limit: 100 },
    ]);
    assert.deepEqual(
      harness.accountRooms.value.map((room) => room.roomIdentifier),
      ["room_visible"],
    );
    assert.deepEqual(
      harness.settingsAccountRooms.value.map((room) => room.roomIdentifier),
      ["room_visible", "room_archived"],
    );
  });
});
