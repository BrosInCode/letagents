import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DesktopAppInfo, DesktopRoomSnapshot } from "../../electron/ipc-types";
import {
  createHarness,
  withDesktopBridge,
  deferred,
  parentEntry,
  focusEntry,
  roomSnapshot,
  nonReadySnapshot,
  focusRoomInfo,
  roomMessage,
  messageIds,
  focusSnapshot,
  taskSummary,
  flushAsync,
} from "./useDesktopAppData.fixture";

describe("useDesktopAppData handleRoomStreamEvent refresh gating", () => {
  it("ignores transport open until the server establishes a sync boundary", () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot([roomMessage("msg_1", "Existing")]);

    harness.state.handleRoomStreamEvent({
      type: "open",
      roomIdentifier: "focus_a",
      checkpoint: "msg_1",
      gap: false,
      verified: false,
    });

    assert.deepEqual(harness.metadataRefreshCalls, []);
    assert.deepEqual(harness.getSnapshotRequests, []);
  });

  it("falls back to a full snapshot when the stream reports a cursor gap", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot([roomMessage("msg_9", "Stale")]);

    await withDesktopBridge(harness.windowBridge, async () => {
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      harness.getSnapshotRequests.length = 0;
      harness.state.handleRoomStreamEvent({
        type: "open",
        roomIdentifier: "focus_a",
        checkpoint: "msg_4",
        gap: true,
        verified: false,
      });
      await flushAsync();
    });

    assert.deepEqual(harness.getSnapshotRequests, ["focus_a"]);
  });

  it("reads only the stream-fed sources after a gap in a loaded room and keeps its other sections", async () => {
    const harness = createHarness();
    const loaded = {
      ...focusSnapshot([roomMessage("msg_1", "Existing")]),
      tasks: [taskSummary("task_1")],
      participants: [{ participantKey: "river" }],
      participantHiddenCount: 2,
      presence: [{ actorLabel: "agent:river" }],
      recentActivity: [{ id: "agent:river" }],
      focusRooms: [focusRoomInfo("focus_child", "Child")],
      boardSettings: { managerMode: "intent_required", activeManager: null, pendingIntentCount: 3 },
    } as unknown as DesktopRoomSnapshot;
    harness.nextSelectedSnapshot = Promise.resolve(loaded);

    await withDesktopBridge(harness.windowBridge, async () => {
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      assert.deepEqual(harness.getSnapshotOptions, [undefined], "opening a room reads every source");
      // What the main process answers to a stream-fed read: the poll-only sections are empty placeholders.
      harness.nextSelectedSnapshot = Promise.resolve({
        ...focusSnapshot([roomMessage("msg_1", "Existing"), roomMessage("msg_2", "Missed")]),
        tasks: [taskSummary("task_1"), taskSummary("task_2")],
        unloadedSources: ["focusRooms", "participants", "presence", "activityHistory", "boardSettings"],
      } as DesktopRoomSnapshot);
      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "focus_a", checkpoint: "msg_2", gap: true, verified: true, deliveryRepairToken: 7,
      });
      await flushAsync();
      await flushAsync();
    });

    assert.deepEqual(harness.getSnapshotOptions.at(-1), { sources: "stream_fed" });
    const shown = harness.selectedSnapshot.value!;
    assert.deepEqual(shown.messages.map((message) => message.id), ["msg_1", "msg_2"]);
    assert.deepEqual(shown.tasks.map((task) => task.id), ["task_1", "task_2"]);
    assert.deepEqual(shown.participants, loaded.participants);
    assert.equal(shown.participantHiddenCount, 2);
    assert.deepEqual(shown.presence, loaded.presence);
    assert.deepEqual(shown.recentActivity, loaded.recentActivity);
    assert.deepEqual(shown.focusRooms, loaded.focusRooms);
    assert.deepEqual(shown.boardSettings, loaded.boardSettings);
    assert.equal(shown.unloadedSources, undefined, "the room on screen is a complete snapshot again");
    assert.deepEqual(harness.deliveryRepairs.map((entry) => entry.repair), [{ token: 7 }]);
    assert.deepEqual(harness.metadataRefreshCalls, [], "no second read is needed");
  });

  it("reads the whole room after a gap when the room on screen was never fully read", async () => {
    const harness = createHarness();
    // The placeholder a room shows while its first read runs, or after that read failed.
    harness.selectedSnapshot.value = {
      ...focusSnapshot(),
      unloadedSources: ["focusRooms", "tasks", "participants", "presence", "reasoning", "activityHistory", "roomArtifacts", "boardSettings", "messages", "githubEvents"],
    } as DesktopRoomSnapshot;

    await withDesktopBridge(harness.windowBridge, async () => {
      await harness.state.syncSelectedRoomStream("focus_a");
      harness.state.handleRoomStreamEvent({ type: "open", roomIdentifier: "focus_a", checkpoint: null, gap: true, verified: false });
      await flushAsync();
    });

    assert.deepEqual(harness.getSnapshotRequests, ["focus_a"]);
    assert.deepEqual(harness.getSnapshotOptions, [undefined]);
    assert.equal(harness.selectedSnapshot.value!.unloadedSources, undefined);
  });

  it("asks for a full read when the room on screen changed under a stream-fed read", async () => {
    const harness = createHarness();
    await withDesktopBridge(harness.windowBridge, async () => {
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      let resolveRead!: (snapshot: DesktopRoomSnapshot) => void;
      harness.nextSelectedSnapshot = new Promise<DesktopRoomSnapshot>((resolve) => { resolveRead = resolve; });
      harness.state.handleRoomStreamEvent({ type: "open", roomIdentifier: "focus_a", checkpoint: null, gap: true, verified: false });
      await flushAsync();
      assert.deepEqual(harness.getSnapshotOptions.at(-1), { sources: "stream_fed" });
      // While the read runs, the room on screen stops being a complete snapshot.
      harness.selectedSnapshot.value = { ...harness.selectedSnapshot.value!, unloadedSources: ["participants"] };
      resolveRead({
        ...focusSnapshot([roomMessage("msg_2", "Missed")]),
        unloadedSources: ["focusRooms", "participants", "presence", "activityHistory", "boardSettings"],
      } as DesktopRoomSnapshot);
      await flushAsync();
      await flushAsync();
    });

    assert.deepEqual(harness.metadataRefreshCalls, [0], "the full room read fills what the partial read could not");
    assert.deepEqual(harness.selectedSnapshot.value!.messages.map((message) => message.id), ["msg_2"]);
  });

  it("acknowledges the authoritative gap snapshot to the room stream once", async () => {
    const harness = createHarness();
    const priorTask = { ...taskSummary("task_1"), updatedAt: "2026-08-11T10:00:00.000Z" };
    harness.selectedSnapshot.value = roomSnapshot("focus_a", {
      kind: "focus",
      parentRoomId: "room_parent",
      messages: [roomMessage("msg_1", "Existing")],
      tasks: [priorTask],
    });
    const repairedSnapshot = roomSnapshot("focus_a", {
      kind: "focus",
      parentRoomId: "room_parent",
      messages: [
        roomMessage("msg_1", "Existing"),
        roomMessage("msg_2", "Missed target"),
      ],
      tasks: [
        { ...priorTask, updatedAt: "2026-08-11T10:01:00.000Z" },
        { ...taskSummary("task_2"), updatedAt: "2026-08-11T10:02:00.000Z" },
      ],
    });
    harness.nextSelectedSnapshot = Promise.resolve(harness.selectedSnapshot.value);

    await withDesktopBridge(harness.windowBridge, async () => {
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      harness.deliveryRepairs.length = 0;
      harness.nextSelectedSnapshot = Promise.resolve(repairedSnapshot);
      harness.state.handleRoomStreamEvent({
        type: "open",
        roomIdentifier: "focus_a",
        checkpoint: "msg_2",
        gap: true,
        verified: true,
        deliveryRepairToken: 41,
      });
      await flushAsync();
      await flushAsync();
    });

    assert.equal(harness.deliveryRepairs.length, 1);
    assert.equal(harness.deliveryRepairs[0]?.roomIdentifier, "focus_a");
    assert.deepEqual(harness.deliveryRepairs[0]?.repair, { token: 41 });
  });

  it("retries a rejected gap acknowledgement with the same token", async () => {
    const harness = createHarness({ deliveryRepairRetryMs: 1 });
    harness.selectedSnapshot.value = focusSnapshot([roomMessage("msg_1", "Existing")]);
    harness.nextSelectedSnapshot = Promise.resolve(focusSnapshot([
      roomMessage("msg_1", "Existing"),
      roomMessage("msg_2", "Missed target"),
    ]));
    harness.deliveryRepairFailures = 1;

    await withDesktopBridge(harness.windowBridge, async () => {
      await harness.state.syncSelectedRoomStream("focus_a");
      harness.state.handleRoomStreamEvent({
        type: "open",
        roomIdentifier: "focus_a",
        gap: true,
        verified: true,
        deliveryRepairToken: 42,
      });
      await waitForDesktop(() => harness.deliveryRepairs.length === 2);
    });

    assert.deepEqual(
      harness.deliveryRepairs.map(({ repair }) => repair),
      [{ token: 42 }, { token: 42 }],
    );
  });

  it("retries a not-ready gap snapshot until its delivery sources recover", async () => {
    const harness = createHarness({ deliveryRepairRetryMs: 5 });
    harness.selectedSnapshot.value = focusSnapshot([roomMessage("msg_1", "Existing")]);
    const firstSnapshot = deferred<DesktopRoomSnapshot>();
    harness.nextSelectedSnapshot = firstSnapshot.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      await harness.state.syncSelectedRoomStream("focus_a");
      harness.state.handleRoomStreamEvent({
        type: "open",
        roomIdentifier: "focus_a",
        gap: true,
        verified: true,
        deliveryRepairToken: 43,
      });
      await waitForDesktop(() => harness.getSnapshotRequests.length === 1);
      firstSnapshot.resolve(nonReadySnapshot("focus_a", "unavailable"));
      harness.nextSelectedSnapshot = Promise.resolve(focusSnapshot([
        roomMessage("msg_1", "Existing"),
        roomMessage("msg_2", "Recovered target"),
      ]));
      await waitForDesktop(() => harness.deliveryRepairs.length === 1);
    });

    assert.deepEqual(harness.deliveryRepairs[0]?.repair, { token: 43 });
    assert.equal(harness.getSnapshotRequests.length, 2);
  });

  it("retries when the repair IPC appears after a same-room bridge upgrade", async () => {
    const harness = createHarness({ deliveryRepairRetryMs: 5 });
    harness.selectedSnapshot.value = focusSnapshot([roomMessage("msg_1", "Existing")]);
    harness.nextSelectedSnapshot = Promise.resolve(focusSnapshot([
      roomMessage("msg_1", "Existing"),
      roomMessage("msg_2", "Recovered target"),
    ]));
    harness.repairStreamDeliveryAvailable = false;

    await withDesktopBridge(harness.windowBridge, async () => {
      await harness.state.syncSelectedRoomStream("focus_a");
      harness.state.handleRoomStreamEvent({
        type: "open",
        roomIdentifier: "focus_a",
        gap: true,
        verified: true,
        deliveryRepairToken: 44,
      });
      await waitForDesktop(() => messageIds(harness.selectedSnapshot.value).includes("msg_2"));
      harness.repairStreamDeliveryAvailable = true;
      await waitForDesktop(() => harness.deliveryRepairs.length === 1);
    });

    assert.equal(harness.deliveryRepairs[0]?.repair.token, 44);
    assert.equal(harness.getSnapshotRequests.length, 2);
  });

  it("cancels a pending delivery retry when the room stream stops", async () => {
    const harness = createHarness({ deliveryRepairRetryMs: 20 });
    harness.selectedSnapshot.value = focusSnapshot();
    harness.nextSelectedSnapshot = Promise.resolve(focusSnapshot([roomMessage("msg_2", "Missed")]));
    harness.deliveryRepairFailures = 1;

    await withDesktopBridge(harness.windowBridge, async () => {
      await harness.state.syncSelectedRoomStream("focus_a");
      harness.state.handleRoomStreamEvent({
        type: "open",
        roomIdentifier: "focus_a",
        gap: true,
        verified: true,
        deliveryRepairToken: 45,
      });
      await waitForDesktop(() => harness.deliveryRepairs.length === 1);
      await harness.state.syncSelectedRoomStream(null);
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    assert.equal(harness.deliveryRepairs.length, 1);
  });

  it("cancels a pending delivery retry when stream ownership moves rooms", async () => {
    const harness = createHarness({ deliveryRepairRetryMs: 20 });
    harness.selectedSnapshot.value = focusSnapshot();
    harness.nextSelectedSnapshot = Promise.resolve(focusSnapshot([roomMessage("msg_2", "Missed")]));
    harness.deliveryRepairFailures = 1;

    await withDesktopBridge(harness.windowBridge, async () => {
      await harness.state.syncSelectedRoomStream("focus_a");
      harness.state.handleRoomStreamEvent({
        type: "open",
        roomIdentifier: "focus_a",
        gap: true,
        verified: true,
        deliveryRepairToken: 46,
      });
      await waitForDesktop(() => harness.deliveryRepairs.length === 1);
      await harness.state.syncSelectedRoomStream("focus_b");
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    assert.equal(harness.deliveryRepairs.length, 1);
  });

  it("replays non-message events that arrive while the verified snapshot is loading", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot();
    const pending = deferred<DesktopRoomSnapshot>();
    harness.nextSelectedSnapshot = pending.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      const refresh = harness.state.refreshSelectedSnapshot();
      await flushAsync();
      harness.state.handleRoomStreamEvent({
        type: "task_update",
        roomIdentifier: "focus_a",
        task: taskSummary("task_during_snapshot"),
      });
      pending.resolve(focusSnapshot());
      await refresh;
    });

    assert.deepEqual(
      harness.selectedSnapshot.value?.tasks.map((task) => task.id),
      ["task_during_snapshot"],
    );
  });

  it("replays a local task removal after a stale snapshot and buffered update", async () => {
    const harness = createHarness();
    const task = taskSummary("task_removed");
    harness.selectedSnapshot.value = { ...focusSnapshot(), tasks: [task] };
    const pending = deferred<DesktopRoomSnapshot>();
    harness.nextSelectedSnapshot = pending.promise;
    await withDesktopBridge(harness.windowBridge, async () => {
      const refresh = harness.state.refreshSelectedSnapshot();
      await flushAsync();
      harness.state.handleRoomStreamEvent({ type: "task_update", roomIdentifier: "focus_a", task });
      harness.state.handleRoomStreamEvent({ type: "task_remove", roomIdentifier: "focus_a", taskId: task.id });
      pending.resolve({ ...focusSnapshot(), tasks: [task] });
      await refresh;
    });
    assert.deepEqual(harness.selectedSnapshot.value?.tasks, []);
    assert.deepEqual(harness.metadataRefreshCalls, []);
    assert.equal(harness.getSnapshotRequests.length, 1);
  });

  it("waits for stream readiness and buffers events even before a selected snapshot exists", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = null;
    const streamReady = deferred<void>();
    const snapshotReady = deferred<DesktopRoomSnapshot>();
    harness.nextStreamReady = streamReady.promise;
    harness.nextSelectedSnapshot = snapshotReady.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      const refresh = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      await flushAsync();
      assert.deepEqual(harness.getSnapshotRequests, []);
      harness.state.handleRoomStreamEvent({
        type: "task_update",
        roomIdentifier: "focus_a",
        task: taskSummary("task_before_snapshot"),
      });
      streamReady.resolve();
      await flushAsync();
      assert.deepEqual(harness.getSnapshotRequests, ["focus_a"]);
      snapshotReady.resolve(focusSnapshot());
      await refresh;
    });

    assert.deepEqual(harness.selectedSnapshot.value?.tasks.map((task) => task.id), ["task_before_snapshot"]);
  });

  it("releases an exact barrier when stream startup rejects", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot();
    harness.nextStreamReady = Promise.reject(new Error("stream unavailable"));

    await withDesktopBridge(harness.windowBridge, async () => {
      await assert.rejects(harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value), /stream unavailable/);
      harness.state.handleRoomStreamEvent({
        type: "task_update", roomIdentifier: "focus_a", task: taskSummary("task_after_rejection"),
      });
    });

    assert.deepEqual(harness.selectedSnapshot.value?.tasks.map((task) => task.id), ["task_after_rejection"]);
  });

  it("a stale startup rejection cannot release a newer room barrier", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = null;
    const roomAReady = deferred<void>();
    harness.nextStreamReady = roomAReady.promise;
    await withDesktopBridge(harness.windowBridge, async () => {
      const refreshA = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      const refreshARejection = assert.rejects(refreshA, /stale stream failure/);
      await flushAsync();

      const roomBReady = deferred<void>();
      const roomBSnapshot = deferred<DesktopRoomSnapshot>();
      harness.nextStreamReady = roomBReady.promise;
      harness.nextSelectedSnapshot = roomBSnapshot.promise;
      harness.activeEntry.value = focusEntry("focus_b", "Focus B");
      const refreshB = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      await flushAsync();
      harness.state.handleRoomStreamEvent({
        type: "task_update", roomIdentifier: "focus_b", task: taskSummary("task_b"),
      });

      roomAReady.reject(new Error("stale stream failure"));
      await refreshARejection;
      roomBReady.resolve();
      await flushAsync();
      roomBSnapshot.resolve(roomSnapshot("focus_b", { kind: "focus", parentRoomId: "room_parent" }));
      await refreshB;
    });

    assert.equal(harness.selectedSnapshot.value?.roomIdentifier, "focus_b");
    assert.deepEqual(harness.selectedSnapshot.value?.tasks.map((task) => task.id), ["task_b"]);
  });

  it("times out a hung snapshot, releases its buffer, and ignores late resolution", async () => {
    const harness = createHarness({ snapshotTimeoutMs: 5 });
    harness.selectedSnapshot.value = focusSnapshot();
    const hungSnapshot = deferred<DesktopRoomSnapshot>();
    harness.nextSelectedSnapshot = hungSnapshot.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      const refresh = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      await flushAsync();
      harness.state.handleRoomStreamEvent({
        type: "task_update", roomIdentifier: "focus_a", task: taskSummary("task_during_timeout"),
      });
      await assert.rejects(refresh, /snapshot timed out/);
      assert.deepEqual(harness.selectedSnapshot.value?.tasks.map((task) => task.id), ["task_during_timeout"]);

      hungSnapshot.resolve(focusSnapshot());
      await flushAsync();
      assert.deepEqual(harness.selectedSnapshot.value?.tasks.map((task) => task.id), ["task_during_timeout"]);

      harness.nextSelectedSnapshot = Promise.resolve(roomSnapshot("focus_a", {
        kind: "focus",
        parentRoomId: "room_parent",
        tasks: [taskSummary("task_recovered")],
      }));
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
    });

    assert.deepEqual(harness.selectedSnapshot.value?.tasks.map((task) => task.id), ["task_recovered"]);
  });

  it("bounds the full root refresh aggregate and releases buffered events", async () => {
    const harness = createHarness({ snapshotTimeoutMs: 5 });
    harness.activeEntry.value = parentEntry();
    harness.selectedSnapshot.value = roomSnapshot("room_parent");
    harness.nextSelectedSnapshot = Promise.resolve(roomSnapshot("room_parent"));
    const appInfo = deferred<DesktopAppInfo>();
    harness.nextAppInfo = appInfo.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      const refresh = harness.state.refresh();
      await flushAsync();
      harness.state.handleRoomStreamEvent({
        type: "task_update", roomIdentifier: "room_parent", task: taskSummary("task_during_root_timeout"),
      });
      await assert.rejects(refresh, /root room refresh snapshot timed out/);
      assert.deepEqual(
        harness.selectedSnapshot.value?.tasks.map((task) => task.id),
        ["task_during_root_timeout"],
      );

      appInfo.resolve({} as DesktopAppInfo);
      await flushAsync();
    });

    assert.deepEqual(
      harness.selectedSnapshot.value?.tasks.map((task) => task.id),
      ["task_during_root_timeout"],
    );
  });

  it("catches fire-and-forget refresh failures and releases the barrier", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot();
    harness.nextStreamReady = Promise.reject(new Error("refresh stream failed"));

    await withDesktopBridge(harness.windowBridge, async () => {
      harness.state.handleRefreshRoom();
      await flushAsync();
      harness.state.handleRoomStreamEvent({
        type: "task_update", roomIdentifier: "focus_a", task: taskSummary("task_after_scheduled_failure"),
      });
    });

    assert.deepEqual(
      harness.selectedSnapshot.value?.tasks.map((task) => task.id),
      ["task_after_scheduled_failure"],
    );
  });

  it("runs exactly one reconciliation when degraded startup later reaches verified SSE", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = null;
    const streamReady = deferred<void>();
    harness.nextStreamReady = streamReady.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      const initial = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      await flushAsync();
      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "focus_a", gap: true, verified: false,
      });
      streamReady.resolve();
      await initial;
      assert.deepEqual(harness.getSnapshotRequests, ["focus_a"]);

      harness.nextSelectedSnapshot = Promise.resolve(focusSnapshot());
      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "focus_a", gap: false, verified: true,
      });
      await flushAsync();
    });

    assert.deepEqual(harness.getSnapshotRequests, ["focus_a", "focus_a"]);
  });

  it("queues verified recovery until the degraded initial barrier accepts its snapshot", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = null;
    const streamReady = deferred<void>();
    const initialSnapshot = deferred<DesktopRoomSnapshot>();
    const reconciliation = deferred<DesktopRoomSnapshot>();
    harness.nextStreamReady = streamReady.promise;
    harness.nextSelectedSnapshot = initialSnapshot.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      const initial = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      await flushAsync();
      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "focus_a", gap: true, verified: false,
      });
      streamReady.resolve();
      await flushAsync();
      assert.deepEqual(harness.getSnapshotRequests, ["focus_a"]);

      harness.nextSelectedSnapshot = reconciliation.promise;
      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "focus_a", gap: false, verified: true,
      });
      harness.state.handleRoomStreamEvent({
        type: "task_update", roomIdentifier: "focus_a", task: taskSummary("task_during_barrier"),
      });
      assert.deepEqual(harness.getSnapshotRequests, ["focus_a"]);

      initialSnapshot.resolve(focusSnapshot());
      await initial;
      await flushAsync();
      assert.deepEqual(harness.getSnapshotRequests, ["focus_a", "focus_a"]);

      // The degraded marker remains until this accepted reconciliation. A
      // duplicate verified frame must not start a third fetch.
      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "focus_a", gap: false, verified: true,
      });
      assert.deepEqual(harness.getSnapshotRequests, ["focus_a", "focus_a"]);
      reconciliation.resolve(roomSnapshot("focus_a", {
        kind: "focus",
        parentRoomId: "room_parent",
        tasks: [taskSummary("task_during_barrier")],
      }));
      await flushAsync();

      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "focus_a", gap: false, verified: true,
      });
      await flushAsync();
    });

    assert.deepEqual(harness.getSnapshotRequests, ["focus_a", "focus_a"]);
    assert.deepEqual(harness.selectedSnapshot.value?.tasks.map((task) => task.id), ["task_during_barrier"]);
  });

  it("a stale room gap recovery cannot clear the next room's event buffer", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot();
    const roomA = deferred<DesktopRoomSnapshot>();
    harness.nextSelectedSnapshot = roomA.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "focus_a", gap: true, verified: true,
      });
      await flushAsync();

      const roomB = deferred<DesktopRoomSnapshot>();
      harness.nextSelectedSnapshot = roomB.promise;
      harness.activeEntry.value = focusEntry("focus_b", "Focus B");
      const refreshB = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      await flushAsync();
      harness.state.handleRoomStreamEvent({
        type: "task_update", roomIdentifier: "focus_b", task: taskSummary("task_b"),
      });

      roomA.resolve(focusSnapshot());
      await flushAsync();
      roomB.resolve(roomSnapshot("focus_b", { kind: "focus", parentRoomId: "room_parent" }));
      await refreshB;
    });

    assert.equal(harness.selectedSnapshot.value?.roomIdentifier, "focus_b");
    assert.deepEqual(harness.selectedSnapshot.value?.tasks.map((task) => task.id), ["task_b"]);
  });

  it("ignores late verified recovery from a degraded room after the barrier switches", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = null;
    const roomA = deferred<DesktopRoomSnapshot>();
    harness.nextSelectedSnapshot = roomA.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      const refreshA = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      await flushAsync();
      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "focus_a", gap: true, verified: false,
      });

      const roomB = deferred<DesktopRoomSnapshot>();
      harness.nextSelectedSnapshot = roomB.promise;
      harness.activeEntry.value = focusEntry("focus_b", "Focus B");
      const refreshB = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      await flushAsync();
      harness.state.handleRoomStreamEvent({
        type: "task_update", roomIdentifier: "focus_b", task: taskSummary("task_b"),
      });

      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "focus_a", gap: false, verified: true,
      });
      await flushAsync();
      assert.deepEqual(harness.getSnapshotRequests, ["focus_a", "focus_b"]);

      roomB.resolve(roomSnapshot("focus_b", { kind: "focus", parentRoomId: "room_parent" }));
      await refreshB;
      roomA.resolve(focusSnapshot());
      await refreshA;
    });

    assert.equal(harness.selectedSnapshot.value?.roomIdentifier, "focus_b");
    assert.deepEqual(harness.selectedSnapshot.value?.tasks.map((task) => task.id), ["task_b"]);
    assert.deepEqual(harness.getSnapshotRequests, ["focus_a", "focus_b"]);
  });

  it("ignores a late degraded gap from the prior room while the next barrier is active", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = null;
    const roomA = deferred<DesktopRoomSnapshot>();
    harness.nextSelectedSnapshot = roomA.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      const refreshA = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      await flushAsync();

      const roomB = deferred<DesktopRoomSnapshot>();
      harness.nextSelectedSnapshot = roomB.promise;
      harness.activeEntry.value = focusEntry("focus_b", "Focus B");
      const refreshB = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      await flushAsync();
      harness.state.handleRoomStreamEvent({
        type: "task_update", roomIdentifier: "focus_b", task: taskSummary("task_b"),
      });

      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "focus_a", gap: true, verified: false,
      });
      await flushAsync();
      assert.deepEqual(harness.getSnapshotRequests, ["focus_a", "focus_b"]);

      roomB.resolve(roomSnapshot("focus_b", { kind: "focus", parentRoomId: "room_parent" }));
      await refreshB;
      roomA.resolve(focusSnapshot());
      await refreshA;
    });

    assert.equal(harness.selectedSnapshot.value?.roomIdentifier, "focus_b");
    assert.deepEqual(harness.selectedSnapshot.value?.tasks.map((task) => task.id), ["task_b"]);
    assert.deepEqual(harness.getSnapshotRequests, ["focus_a", "focus_b"]);
  });

  it("moves stream ownership when cached parent selection skips a snapshot barrier", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = focusSnapshot();
    await withDesktopBridge(harness.windowBridge, async () => {
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      harness.getSnapshotRequests.length = 0;

      harness.selectedSnapshot.value = roomSnapshot("room_parent");
      await harness.state.syncSelectedRoomStream("room_parent");
      const rootRecovery = deferred<DesktopRoomSnapshot>();
      harness.nextSelectedSnapshot = rootRecovery.promise;
      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "focus_a", gap: true, verified: false,
      });
      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "room_parent", gap: true, verified: false,
      });
      await flushAsync();
      assert.deepEqual(harness.getSnapshotRequests, ["room_parent"]);

      harness.state.handleRoomStreamEvent({
        type: "task_update", roomIdentifier: "room_parent", task: taskSummary("task_parent"),
      });
      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "room_parent", gap: false, verified: true,
      });
      rootRecovery.resolve(roomSnapshot("room_parent"));
      await flushAsync();
    });

    assert.equal(harness.selectedSnapshot.value?.roomIdentifier, "room_parent");
    assert.deepEqual(harness.selectedSnapshot.value?.tasks.map((task) => task.id), ["task_parent"]);
    assert.deepEqual(harness.getSnapshotRequests, ["room_parent"]);
  });

  it("retires a completed degraded barrier when the next room starts loading", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = null;
    const roomAReady = deferred<void>();
    const roomA = deferred<DesktopRoomSnapshot>();
    harness.nextStreamReady = roomAReady.promise;
    harness.nextSelectedSnapshot = roomA.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      const refreshA = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      await flushAsync();
      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "focus_a", gap: true, verified: false,
      });
      roomAReady.resolve();
      await flushAsync();
      roomA.resolve(focusSnapshot());
      await refreshA;

      const roomB = deferred<DesktopRoomSnapshot>();
      harness.nextStreamReady = Promise.resolve();
      harness.nextSelectedSnapshot = roomB.promise;
      harness.activeEntry.value = focusEntry("focus_b", "Focus B");
      const refreshB = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      await flushAsync();
      // Preserve the stale visible room that made snapshotMatches(A) unsafe as
      // an ownership check while B's authoritative snapshot is still pending.
      harness.selectedSnapshot.value = focusSnapshot();
      harness.state.handleRoomStreamEvent({
        type: "task_update", roomIdentifier: "focus_b", task: taskSummary("task_b"),
      });
      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "focus_a", gap: false, verified: true,
      });
      await flushAsync();
      assert.deepEqual(harness.getSnapshotRequests, ["focus_a", "focus_b"]);

      roomB.resolve(roomSnapshot("focus_b", { kind: "focus", parentRoomId: "room_parent" }));
      await refreshB;
    });

    assert.equal(harness.selectedSnapshot.value?.roomIdentifier, "focus_b");
    assert.deepEqual(harness.selectedSnapshot.value?.tasks.map((task) => task.id), ["task_b"]);
    assert.deepEqual(harness.getSnapshotRequests, ["focus_a", "focus_b"]);
  });

  it("carries degraded recovery authority into a repeated same-room barrier", async () => {
    const harness = createHarness();
    harness.selectedSnapshot.value = null;
    const firstReady = deferred<void>();
    const firstSnapshot = deferred<DesktopRoomSnapshot>();
    harness.nextStreamReady = firstReady.promise;
    harness.nextSelectedSnapshot = firstSnapshot.promise;

    await withDesktopBridge(harness.windowBridge, async () => {
      const firstRefresh = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      await flushAsync();
      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "focus_a", gap: true, verified: false,
      });
      firstReady.resolve();
      await flushAsync();
      firstSnapshot.resolve(focusSnapshot());
      await firstRefresh;

      const secondSnapshot = deferred<DesktopRoomSnapshot>();
      const reconciliation = deferred<DesktopRoomSnapshot>();
      harness.nextStreamReady = Promise.resolve();
      harness.nextSelectedSnapshot = secondSnapshot.promise;
      const secondRefresh = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      await flushAsync();
      harness.state.handleRoomStreamEvent({
        type: "task_update", roomIdentifier: "focus_a", task: taskSummary("task_during_second_barrier"),
      });
      harness.nextSelectedSnapshot = reconciliation.promise;
      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "focus_a", gap: false, verified: true,
      });
      assert.deepEqual(harness.getSnapshotRequests, ["focus_a", "focus_a"]);

      secondSnapshot.resolve(focusSnapshot());
      await secondRefresh;
      await flushAsync();
      assert.deepEqual(harness.getSnapshotRequests, ["focus_a", "focus_a", "focus_a"]);
      reconciliation.resolve(roomSnapshot("focus_a", {
        kind: "focus",
        parentRoomId: "room_parent",
        tasks: [taskSummary("task_during_second_barrier")],
      }));
      await flushAsync();

      harness.state.handleRoomStreamEvent({
        type: "open", roomIdentifier: "focus_a", gap: false, verified: true,
      });
      await flushAsync();
    });

    assert.deepEqual(harness.getSnapshotRequests, ["focus_a", "focus_a", "focus_a"]);
    assert.deepEqual(
      harness.selectedSnapshot.value?.tasks.map((task) => task.id),
      ["task_during_second_barrier"],
    );
  });
});

async function waitForDesktop(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for desktop repair state");
    await flushAsync();
  }
}
