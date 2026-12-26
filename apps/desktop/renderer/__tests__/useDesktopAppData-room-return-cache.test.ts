import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DesktopAuthStatus, DesktopRoomSnapshot } from "../../electron/ipc-types";
import type { RoomEntry } from "../src/components/desktop/types";
import {
  createHarness,
  withDesktopBridge,
  accountRoomEntry,
  deferred,
  parentEntry,
  parentEntryFor,
  focusEntry,
  roomSnapshot,
  nonReadySnapshot,
  roomMessage,
  messageIds,
  focusSnapshot,
  taskSummary,
  createSwitchSimulation,
  connectedSwitchSimulation,
  acks,
  serveRooms,
} from "./useDesktopAppData.fixture";

/**
 * Opens `entry` the way the app does and returns the selected snapshot as it
 * stood right after the click, before any IPC answered.
 */
async function openRoom(
  simulation: ReturnType<typeof createSwitchSimulation>,
  entry: RoomEntry,
): Promise<{ messages: string[]; loading: boolean }> {
  const { harness } = simulation;
  harness.activeEntry.value = entry;
  // The app's entry watcher makes the same call in this task; it joins this one.
  void harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value).catch(() => undefined);
  const atClick = {
    messages: messageIds(harness.selectedSnapshot.value),
    loading: harness.state.selectedSnapshotLoading.value,
  };
  await simulation.settle();
  return atClick;
}

describe("useDesktopAppData return to a room shown earlier", () => {
  it("paints a parent room's last snapshot at the click and replaces it with the fresh one", async () => {
    const simulation = await connectedSwitchSimulation("gap");
    const { harness } = simulation;
    serveRooms(simulation, {
      room_b: roomSnapshot("room_b", { messages: [roomMessage("msg_1", "old"), roomMessage("msg_2", "deleted later")] }),
    });
    const freshReads: Array<ReturnType<typeof deferred<DesktopRoomSnapshot>>> = [];
    const fresh = () => roomSnapshot("room_b", { messages: [roomMessage("msg_1", "old"), roomMessage("msg_3", "new")] });
    try {
      await withDesktopBridge(harness.windowBridge, async () => {
        // First visit: unchanged, the room starts empty while it loads.
        const firstVisit = await openRoom(simulation, parentEntryFor("room_b"));
        assert.deepEqual(firstVisit, { messages: [], loading: true });
        assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_1", "msg_2"]);
        await openRoom(simulation, parentEntry());
        harness.getSnapshotRequests.length = 0;
        harness.deliveryRepairs.length = 0;
        simulation.timeline.length = 0;

        serveRooms(simulation, {
          room_b: () => {
            const read = deferred<DesktopRoomSnapshot>();
            freshReads.push(read);
            return read.promise;
          },
        });
        const atClick = await openRoom(simulation, parentEntryFor("room_b"));
        // Painted before any IPC answered; still loading, so nothing acts on it as fresh.
        assert.deepEqual(atClick, { messages: ["msg_1", "msg_2"], loading: true });
        assert.ok(freshReads.length >= 1);
        assert.equal(harness.state.selectedSnapshotLoading.value, true);

        // A live message and an own confirmed send arrive while the reads run.
        simulation.emit({ type: "message", roomIdentifier: "room_b", message: roomMessage("msg_4", "live"), live: true });
        harness.state.handleMessageSent(roomMessage("msg_5", "my send"));
        for (const read of freshReads.splice(0)) read.resolve(fresh());
        await simulation.settle();
        for (const read of freshReads.splice(0)) read.resolve(fresh());
        await simulation.settle();
      });
    } finally {
      // A failed assertion must not leave reads and repair retries running.
      for (const read of freshReads.splice(0)) read.resolve(fresh());
      simulation.dispose();
    }

    // msg_2 came only from the cache and is gone; msg_4 and msg_5 are kept once each.
    assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_1", "msg_3", "msg_4", "msg_5"]);
    assert.equal(harness.state.selectedSnapshotLoading.value, false);
    // The stream handshake is the same as on a first visit: two reads, one
    // acknowledgement, from a read that started after its gap.
    assert.equal(simulation.snapshotRequests("room_b"), 2);
    assert.equal(acks(harness).length, 1);
    const [room, token] = acks(harness)[0]!.split(":");
    assert.ok(simulation.timeline.slice(
      simulation.timeline.indexOf(`gap:${room}:${token}`),
      simulation.timeline.indexOf(`ack:${room}:${token}`),
    ).includes("read:room_b"));
  });

  it("keeps the cached rows when the return read fails, and replaces them on the next fresh read", async () => {
    const simulation = await connectedSwitchSimulation("clean");
    const { harness } = simulation;
    serveRooms(simulation, { room_b: roomSnapshot("room_b", { messages: [roomMessage("msg_1", "old"), roomMessage("msg_2", "gone")] }) });
    try {
      await withDesktopBridge(harness.windowBridge, async () => {
        await openRoom(simulation, parentEntryFor("room_b"));
        await openRoom(simulation, parentEntry());
        serveRooms(simulation, { room_b: async () => { throw new Error("room_b snapshot timed out"); } });
        const atClick = await openRoom(simulation, parentEntryFor("room_b"));
        assert.deepEqual(atClick.messages, ["msg_1", "msg_2"]);
        // A passing failure keeps what was shown, as a focus room did before.
        assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_1", "msg_2"]);
        assert.equal(harness.state.selectedSnapshotLoading.value, false);

        // The stream's next gap read is fresh: it replaces the cached rows.
        serveRooms(simulation, { room_b: roomSnapshot("room_b", { messages: [roomMessage("msg_1", "old"), roomMessage("msg_3", "new")] }) });
        simulation.emit({ type: "open", roomIdentifier: "room_b", checkpoint: null, gap: true, verified: false });
        await simulation.settle();
      });
    } finally {
      simulation.dispose();
    }

    assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_1", "msg_3"]);
  });

  // MorrowStorm's order on 060590354: a read that rejects kept the entry, so it painted again.
  it("does not paint a parent room from the cache again after its fresh read rejected", async () => {
    const simulation = await connectedSwitchSimulation("clean");
    const { harness } = simulation;
    try {
      await withDesktopBridge(harness.windowBridge, async () => {
        await openRoom(simulation, parentEntryFor("room_b"));
        await openRoom(simulation, parentEntry());
        serveRooms(simulation, { room_b: async () => { throw new Error("room_b snapshot timed out"); } });
        assert.deepEqual((await openRoom(simulation, parentEntryFor("room_b"))).messages, ["msg_room_b"]);
        assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_room_b"], "the rows on screen stay");
        await openRoom(simulation, parentEntry());
        // The first-visit path runs: an empty room while it loads.
        assert.deepEqual(await openRoom(simulation, parentEntryFor("room_b")), { messages: [], loading: true });
        serveRooms(simulation, {});
        await openRoom(simulation, parentEntry());
        await openRoom(simulation, parentEntryFor("room_b"));
        await openRoom(simulation, parentEntry());
        // Not blocked: a ready read adds the room again.
        assert.deepEqual((await openRoom(simulation, parentEntryFor("room_b"))).messages, ["msg_room_b"]);
      });
    } finally {
      simulation.dispose();
    }
  });

  it("does not paint a focus room from the cache again after its fresh read rejected", async () => {
    const harness = createHarness();
    await withDesktopBridge(harness.windowBridge, async () => {
      harness.nextSelectedSnapshot = Promise.resolve(focusSnapshot([roomMessage("msg_1", "Focus A")]));
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      harness.activeEntry.value = parentEntry();
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);

      harness.nextSelectedSnapshot = Promise.reject(new Error("focus_a snapshot timed out"));
      harness.nextSelectedSnapshot.catch(() => undefined);
      harness.activeEntry.value = focusEntry("focus_a", "Focus A");
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value).catch(() => undefined);
      assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_1"], "the rows on screen stay");

      harness.activeEntry.value = parentEntry();
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      const pending = deferred<DesktopRoomSnapshot>();
      harness.nextSelectedSnapshot = pending.promise;
      harness.activeEntry.value = focusEntry("focus_a", "Focus A");
      const reopen = harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      assert.deepEqual(messageIds(harness.selectedSnapshot.value), [], "no cached paint after a failed read");
      assert.equal(harness.state.selectedSnapshotLoading.value, true);
      pending.resolve(focusSnapshot([roomMessage("msg_2", "fresh")]));
      await reopen;
    });
  });

  it("keeps a focus room's cached rows when its fresh read answers 503, as before the cache", async () => {
    const harness = createHarness();
    await withDesktopBridge(harness.windowBridge, async () => {
      harness.nextSelectedSnapshot = Promise.resolve(focusSnapshot([roomMessage("msg_1", "Focus A")]));
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
      harness.activeEntry.value = parentEntry();
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);

      const failed = nonReadySnapshot("focus_a", "unavailable");
      failed.access.httpStatus = 503;
      harness.nextSelectedSnapshot = Promise.resolve(failed);
      harness.activeEntry.value = focusEntry("focus_a", "Focus A");
      await harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value);
    });

    assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_1"]);
    assert.equal(harness.selectedSnapshot.value?.access.status, "ready");
  });

  it("empties the cache on sign-out and on an account change", async () => {
    const simulation = await connectedSwitchSimulation("clean");
    const { harness } = simulation;
    const signedIn = (id: string) => ({ authenticated: true, apiUrl: "https://letagents.chat", account: { id } }) as DesktopAuthStatus;
    harness.authStatus.value = signedIn("acct_1");
    await withDesktopBridge(harness.windowBridge, async () => {
      await openRoom(simulation, parentEntryFor("room_b"));
      await openRoom(simulation, parentEntry());
      assert.deepEqual((await openRoom(simulation, parentEntryFor("room_b"))).messages, ["msg_room_b"]);
      await openRoom(simulation, parentEntry());

      harness.authStatus.value = signedIn("acct_2");
      assert.deepEqual((await openRoom(simulation, parentEntryFor("room_b"))).messages, []);
      await openRoom(simulation, parentEntry());
      assert.deepEqual((await openRoom(simulation, parentEntryFor("room_b"))).messages, ["msg_room_b"]);
      await openRoom(simulation, parentEntry());

      harness.state.invalidateSession();
      assert.deepEqual((await openRoom(simulation, parentEntryFor("room_b"))).messages, []);
    });
    simulation.dispose();
  });

  for (const status of ["forbidden", "membership_required", "unavailable"] as const) {
    it(`drops a room whose fresh read is ${status} and does not paint it from the cache again`, async () => {
      const simulation = await connectedSwitchSimulation("clean");
      const { harness } = simulation;
      await withDesktopBridge(harness.windowBridge, async () => {
        await openRoom(simulation, parentEntryFor("room_b"));
        await openRoom(simulation, parentEntry());
        const refused = nonReadySnapshot("room_b", status);
        if (status === "unavailable") refused.access.httpStatus = 503;
        serveRooms(simulation, { room_b: refused });
        assert.deepEqual((await openRoom(simulation, parentEntryFor("room_b"))).messages, ["msg_room_b"]);
        if (status === "unavailable") {
          // A passing failure keeps the rows on screen, but the room is no longer kept.
          assert.deepEqual(messageIds(harness.selectedSnapshot.value), ["msg_room_b"]);
        } else {
          // A refusal removes the cached rows at once and shows the refusal.
          assert.deepEqual(messageIds(harness.selectedSnapshot.value), []);
          assert.equal(harness.selectedSnapshot.value?.access.status, status);
        }
        await openRoom(simulation, parentEntry());
        assert.deepEqual((await openRoom(simulation, parentEntryFor("room_b"))).messages, []);
        await openRoom(simulation, parentEntry());
        serveRooms(simulation, {});
        assert.deepEqual((await openRoom(simulation, parentEntryFor("room_b"))).messages, []);
        await openRoom(simulation, parentEntry());
        // A ready read lets the room be kept again.
        assert.deepEqual((await openRoom(simulation, parentEntryFor("room_b"))).messages, ["msg_room_b"]);
      });
      simulation.dispose();
    });
  }

  it("drops a room that leaves the account's room list (left, removed, archived or deleted)", async () => {
    const simulation = await connectedSwitchSimulation("clean");
    const { harness } = simulation;
    harness.accountRooms.value = [accountRoomEntry("room_b"), accountRoomEntry("room_c")];
    await withDesktopBridge(harness.windowBridge, async () => {
      await openRoom(simulation, parentEntryFor("room_b"));
      await openRoom(simulation, parentEntryFor("room_c"));
      await openRoom(simulation, parentEntry());
      harness.accountRooms.value = [accountRoomEntry("room_c")];
      assert.deepEqual((await openRoom(simulation, parentEntryFor("room_b"))).messages, []);
      assert.deepEqual((await openRoom(simulation, parentEntryFor("room_c"))).messages, ["msg_room_c"]);
    });
    simulation.dispose();
  });

  // MorrowStorm's probe on 013609987: a queued stream update after the room
  // left the account's room list wrote the entry again.
  it("does not store a room again from a stream update that comes after the room left the room list", async () => {
    const simulation = await connectedSwitchSimulation("clean");
    const { harness } = simulation;
    harness.accountRooms.value = [accountRoomEntry("room_b")];
    let atClick: { messages: string[]; loading: boolean } | null = null;
    try {
      await withDesktopBridge(harness.windowBridge, async () => {
        await openRoom(simulation, parentEntryFor("room_b"));
        harness.nextAccountRooms = [];
        await harness.state.refreshAccountRooms();
        simulation.emit({ type: "message", roomIdentifier: "room_b", message: roomMessage("msg_7", "late"), live: true });
        assert.ok(messageIds(harness.selectedSnapshot.value).includes("msg_7"), "the late update reached the room on screen");
        await openRoom(simulation, parentEntry());
        serveRooms(simulation, { room_b: nonReadySnapshot("room_b", "forbidden") });
        atClick = await openRoom(simulation, parentEntryFor("room_b"));
      });
    } finally {
      simulation.dispose();
    }
    assert.deepEqual(atClick!.messages, [], "no cached messages paint for a removed room");
    assert.equal(harness.selectedSnapshot.value?.access.status, "forbidden");
  });

  it("keeps a dropped room out through late updates until a fresh read is ready", async () => {
    const simulation = await connectedSwitchSimulation("clean");
    const { harness } = simulation;
    harness.accountRooms.value = [accountRoomEntry("room_b")];
    try {
      await withDesktopBridge(harness.windowBridge, async () => {
        await openRoom(simulation, parentEntryFor("room_b"));
        harness.accountRooms.value = [];
        // Late updates of every kind on the room still shown: none may store it.
        simulation.emit({ type: "message", roomIdentifier: "room_b", message: roomMessage("msg_7", "late"), live: true });
        harness.state.handleMessageSent(roomMessage("msg_8", "my send"));
        harness.state.upsertSelectedTask(taskSummary("task_late"));
        await simulation.settle();
        await openRoom(simulation, parentEntry());
        assert.deepEqual((await openRoom(simulation, parentEntryFor("room_b"))).messages, []);
        // That return's read was ready: the room may be kept again.
        await openRoom(simulation, parentEntry());
        assert.deepEqual((await openRoom(simulation, parentEntryFor("room_b"))).messages, ["msg_room_b"]);
      });
    } finally {
      simulation.dispose();
    }
  });

  it("drops a room whose storage changes to local and keeps local rooms on their uncached path", async () => {
    const simulation = await connectedSwitchSimulation("clean");
    const { harness } = simulation;
    const local = roomSnapshot("room_b", { messages: [roomMessage("msg_1", "local")] });
    local.storage = { ...local.storage, effectiveMode: "local", overrideMode: "local" };
    await withDesktopBridge(harness.windowBridge, async () => {
      await openRoom(simulation, parentEntryFor("room_b"));
      harness.state.handleRefreshRoom(local);
      await openRoom(simulation, parentEntry());
      serveRooms(simulation, { room_b: local });
      assert.deepEqual((await openRoom(simulation, parentEntryFor("room_b"))).messages, []);
      await openRoom(simulation, parentEntry());
      assert.deepEqual((await openRoom(simulation, parentEntryFor("room_b"))).messages, []);
    });
    simulation.dispose();
  });

  it("keeps the 8 most recently shown rooms", async () => {
    const simulation = await connectedSwitchSimulation("clean");
    const { harness } = simulation;
    await withDesktopBridge(harness.windowBridge, async () => {
      for (let index = 1; index <= 9; index += 1) await openRoom(simulation, parentEntryFor(`room_${index}`));
      // room_parent and room_1 are the oldest of the ten rooms shown.
      assert.deepEqual((await openRoom(simulation, parentEntryFor("room_2"))).messages, ["msg_room_2"]);
      assert.deepEqual((await openRoom(simulation, parentEntryFor("room_1"))).messages, []);
      assert.deepEqual((await openRoom(simulation, parentEntryFor("room_9"))).messages, ["msg_room_9"]);
    });
    simulation.dispose();
  });
});
