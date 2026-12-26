import {
  completeRoomSnapshot,
  mergeRoomSnapshotMessages,
  roomSnapshotsMatch,
  snapshotHasRoomId,
  snapshotMatchesRoom,
} from "../../domain/desktop-room-snapshots";
import { normalizeRoomIdentifier } from "../../domain/sidebar-rooms";
import type { AccountRoomLists } from "./account-room-lists";
import type { DeliveryRepairs } from "./delivery-repairs";
import type { FollowedStream } from "./followed-stream";
import type { FullReads } from "./full-reads";
import type { HeldStreamEvents } from "./held-stream-events";
import type { DesktopAppDataOptions } from "./options";
import type { SelectedSnapshotStore } from "./selected-snapshot-store";
import type { SnapshotReads } from "./snapshot-reads";
import type { StreamBarrier } from "./stream-barrier";
import type { createStreamEvents } from "./stream-events";

interface StreamReconciliationParts {
  barrier: Pick<StreamBarrier, "syncSelectedRoomStream">;
  events: Pick<ReturnType<typeof createStreamEvents>, "handleRoomStreamEvent">;
  fullReads: Pick<FullReads, "dropQueuedFullRead" | "fullReadIsQueued" | "gapReadOptions" | "noteFullReadOnScreen" | "queueFullRead">;
  lists: Pick<AccountRoomLists, "forgetRoom">;
  reads: Pick<SnapshotReads, "getRoomSnapshot">;
  repairs: Pick<DeliveryRepairs,
    "acknowledgeStreamGapRepairFromSnapshot" | "pendingRepairTokenFor" | "schedulePendingDeliveryRepair">;
  store: Pick<SelectedSnapshotStore,
    | "cachedSelectedSnapshots" | "dropCachedPaint" | "mergeFreshSelectedSnapshot"
    | "rememberFreshSelectedSnapshot" | "setSelectedSnapshot">;
  refreshAccountRooms: () => Promise<void>;
}

/** Reads the room of the running stream again, and applies the events that came meanwhile over the read. */
export function createStreamReconciliation(
  options: Pick<DesktopAppDataOptions, "rootRoomSnapshot" | "scheduleLiveMetadataRefresh" | "selectedSnapshot">,
  stream: FollowedStream,
  held: HeldStreamEvents,
  parts: StreamReconciliationParts,
) {
  const { syncSelectedRoomStream } = parts.barrier;
  const { handleRoomStreamEvent } = parts.events;
  const { dropQueuedFullRead, fullReadIsQueued, gapReadOptions, noteFullReadOnScreen, queueFullRead } = parts.fullReads;
  const { forgetRoom } = parts.lists;
  const { getRoomSnapshot } = parts.reads;
  const { acknowledgeStreamGapRepairFromSnapshot, pendingRepairTokenFor, schedulePendingDeliveryRepair } = parts.repairs;
  const {
    cachedSelectedSnapshots, dropCachedPaint, mergeFreshSelectedSnapshot, rememberFreshSelectedSnapshot, setSelectedSnapshot,
  } = parts.store;
  const { refreshAccountRooms } = parts;

  async function reconcileRoomStreamSnapshot(
    roomIdentifier: string,
    replaceMessages = false,
    fullRead = false,
  ): Promise<void> {
    const generation = held.hold(roomIdentifier);
    const roomKey = normalizeRoomIdentifier(roomIdentifier);
    const deliveryRepairToken = pendingRepairTokenFor(roomKey);
    const streamToken = stream.token;
    // A full read that waited for an earlier read is this read: it begins now.
    const refresh = fullRead || fullReadIsQueued(roomKey);
    if (refresh) dropQueuedFullRead();
    // One read follows this one at most: it begins after everything this read
    // met, also a newer repair token.
    let followed = false;
    const readAgain = () => {
      if (followed) return;
      followed = true;
      scheduleRoomStreamReconciliation(roomIdentifier);
    };
    try {
      // Content deletion replaces the room's messages and keeps the full read; so does an explicit refresh.
      const read = await getRoomSnapshot(
        roomIdentifier,
        replaceMessages || refresh ? undefined : gapReadOptions(roomIdentifier),
      );
      if (
        generation !== held.generation
        || !roomKey
        || !stream.isRoom(roomKey)
      ) return;
      // The sections a stream-fed read left out stay as the room shows them
      // now, including what a metadata read changed while this read ran.
      const snapshot = completeRoomSnapshot(options.selectedSnapshot.value, read);
      // The room on screen could not give them (it changed under the read): read the whole room.
      if (snapshot.unloadedSources?.length) options.scheduleLiveMetadataRefresh(0);
      if (["ROOM_DELETED", "ROOM_NOT_FOUND"].includes(snapshot.access.code ?? "")) {
        cachedSelectedSnapshots.noteFreshAccess(snapshot, [roomIdentifier]);
        dropCachedPaint();
        // The refusal does not name the room's id and code. The room on screen still does.
        const shown = options.selectedSnapshot.value;
        const known = snapshotHasRoomId(shown, roomIdentifier) ? [shown?.room?.identifier, shown?.room?.code] : [];
        setSelectedSnapshot(snapshot);
        if (snapshotMatchesRoom(options.rootRoomSnapshot.value, roomIdentifier)) options.rootRoomSnapshot.value = snapshot;
        for (const id of new Set([roomIdentifier, ...known])) if (id) forgetRoom(id);
        await syncSelectedRoomStream(null);
        void refreshAccountRooms().catch(() => undefined);
        return;
      }
      await acknowledgeStreamGapRepairFromSnapshot(
        roomIdentifier,
        snapshot,
        deliveryRepairToken,
      );
      if (
        generation !== held.generation
        || !stream.isRoom(roomKey)
      ) return;
      cachedSelectedSnapshots.noteFreshAccess(snapshot, [roomIdentifier]);
      const authoritativeMessages = (replaceMessages || deliveryRepairToken !== null) && snapshot.access.status === "ready"
        && (!snapshot.sourceStates || snapshot.sourceStates.messages?.status === "ready");
      if (authoritativeMessages) dropCachedPaint();
      setSelectedSnapshot(authoritativeMessages ? snapshot : mergeFreshSelectedSnapshot(snapshot), { activitySnapshot: true });
      rememberFreshSelectedSnapshot(snapshot, [roomIdentifier]);
      // Only a read that asked for every source counts: `read`, not the completed `snapshot`.
      noteFullReadOnScreen(read, streamToken);
      // An explicit refresh also renews the kept copy of the room, as it always did.
      if (refresh && options.rootRoomSnapshot.value && roomSnapshotsMatch(options.rootRoomSnapshot.value, snapshot)) {
        options.rootRoomSnapshot.value = mergeRoomSnapshotMessages(options.rootRoomSnapshot.value, snapshot);
      }
      const { pending, overflowed } = held.release();
      for (const buffered of pending) handleRoomStreamEvent(buffered);
      if (overflowed) readAgain();
      if (roomKey) {
        stream.settleRecoveries(roomKey);
      }
    } finally {
      if (generation === held.generation) {
        const { pending, overflowed } = held.release();
        for (const buffered of pending) handleRoomStreamEvent(buffered);
        if (
          stream.isRoom(roomKey)
          && (overflowed || fullReadIsQueued(roomKey))
        ) {
          readAgain();
        }
      }
      // A repair token this read could not close: one that arrived while the
      // read ran, or the read's own token when its answer did not get through.
      // A read that began with no token (an explicit refresh) is no
      // exception: the token it met is newer than the read.
      if (
        roomKey
        && stream.isRoom(roomKey)
      ) {
        const pendingToken = pendingRepairTokenFor(roomKey);
        if (pendingToken !== null) {
          if (pendingToken !== deliveryRepairToken) {
            // With no token of its own, a read that a newer read replaced leaves the token to that read.
            if (deliveryRepairToken !== null || generation === held.generation) readAgain();
          } else {
            schedulePendingDeliveryRepair(roomIdentifier, deliveryRepairToken);
          }
        }
      }
    }
  }

  function scheduleRoomStreamReconciliation(roomIdentifier: string): void {
    void reconcileRoomStreamSnapshot(roomIdentifier).catch(() => undefined);
  }

  /**
   * A full read of the selected room for the explicit refresh (a board
   * action, a tab that asks for fresh data, a missing thread). It goes
   * through the stream's read barrier: the events that arrive while the read
   * runs are held back and applied over it. Read on its own, the room went on
   * screen without them, and the last event of a task or of a reasoning
   * session stayed lost until the next read.
   *
   * False when no stream of this room runs: nothing can race the read then,
   * and the caller reads on its own.
   */
  async function readSelectedRoomThroughStream(roomIdentifier: string): Promise<boolean> {
    const roomKey = normalizeRoomIdentifier(roomIdentifier);
    if (!roomKey || !stream.isRoom(roomKey)) return false;
    if (!snapshotMatchesRoom(options.selectedSnapshot.value, roomIdentifier)) return false;
    if (held.room) {
      if (!held.holdsRoom(roomKey)) return false;
      // A read of this room holds the events back now, and it began before
      // this request: one full read follows it.
      queueFullRead(roomKey);
      return true;
    }
    await reconcileRoomStreamSnapshot(roomIdentifier, false, true).catch(() => undefined);
    return true;
  }

  return { readSelectedRoomThroughStream, reconcileRoomStreamSnapshot, scheduleRoomStreamReconciliation };
}
