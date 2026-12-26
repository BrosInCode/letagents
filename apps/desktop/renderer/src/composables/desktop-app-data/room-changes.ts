import type { DesktopRoomInfo, DesktopRoomMessage, DesktopRoomSnapshot } from "../../../../electron/ipc-types";
import {
  appendSnapshotMessage,
  messageReferencesMissingThreadContext,
  roomSnapshotsMatch,
  snapshotMatchesRoom,
} from "../../domain/desktop-room-snapshots";
import type { HeldStreamEvents } from "./held-stream-events";
import type { DesktopAppDataOptions } from "./options";
import type { SelectedRoomRefresh } from "./selected-room-refresh";
import type { SelectedSnapshotStore } from "./selected-snapshot-store";
import type { createStreamReconciliation } from "./stream-reconciliation";

interface RoomChangeParts {
  reconciliation: Pick<ReturnType<typeof createStreamReconciliation>, "reconcileRoomStreamSnapshot">;
  selection: Pick<SelectedRoomRefresh, "refreshSelectedSnapshot">;
  store: Pick<SelectedSnapshotStore, "cachedSelectedSnapshots" | "dropCachedPaint" | "setSelectedSnapshot">;
}

/** Applies what this person did in the app to the room on screen: a sent message, a new name, a deletion, a refresh. */
export function createRoomChanges(
  options: Pick<DesktopAppDataOptions,
    | "activeEntry" | "reconcileActiveEntry" | "rememberRootRoomSnapshot" | "resolveSelectedRoomIdentifier"
    | "rootRoomSnapshot" | "scheduleLiveMetadataRefresh" | "selectedRootRoomIdentifier" | "selectedSnapshot">,
  held: Pick<HeldStreamEvents, "bufferStreamEvent" | "room">,
  { reconciliation, selection, store }: RoomChangeParts,
) {
  const { reconcileRoomStreamSnapshot } = reconciliation;
  const { refreshSelectedSnapshot } = selection;
  const { cachedSelectedSnapshots, dropCachedPaint, setSelectedSnapshot } = store;

  function scheduleSelectedSnapshotRefresh(): void {
    // An explicit room refresh wants data newer than any read in flight.
    void refreshSelectedSnapshot(options.rootRoomSnapshot.value, { fresh: true }).catch(() => undefined);
  }

  function handleContentDeleted(roomIdentifier: string): void {
    void reconcileRoomStreamSnapshot(roomIdentifier, true).catch(() => undefined);
  }

  function handleRefreshRoom(snapshot?: DesktopRoomSnapshot): void {
    if (snapshot) {
      options.rootRoomSnapshot.value = snapshot;
      dropCachedPaint();
      cachedSelectedSnapshots.noteFreshAccess(snapshot);
      setSelectedSnapshot(snapshot, { activitySnapshot: true });
      options.selectedRootRoomIdentifier.value = snapshot.roomIdentifier;
      options.rememberRootRoomSnapshot(snapshot);
      options.reconcileActiveEntry();
      options.scheduleLiveMetadataRefresh(0);
      return;
    }
    // For the root room, refreshSelectedSnapshot only re-merges the local root
    // copy, whose event-fed tasks, reasoning and artifacts are older than what
    // is on screen. The full read scheduled below is the real refresh.
    if (!selectedRoomReusesRootSnapshot(options.rootRoomSnapshot.value)) scheduleSelectedSnapshotRefresh();
    options.scheduleLiveMetadataRefresh(0);
  }

  /**
   * Read the selected room again after something outside the stream changed
   * it (an App Agent action). For the main room `refreshSelectedSnapshot`
   * reads nothing: it shows the room as it is. So the main room takes the
   * full refresh, and every other room its own read.
   */
  async function refreshActiveRoom(): Promise<void> {
    const root = options.rootRoomSnapshot.value;
    // Settings and the Inbox keep the main room behind them: they show the
    // kept room in the same way, with no read.
    if (options.activeEntry.value.type !== "room" || selectedRoomReusesRootSnapshot(root)) {
      options.scheduleLiveMetadataRefresh(0);
      return;
    }
    await refreshSelectedSnapshot(root);
  }

  /** Whether refreshSelectedSnapshot would show the root snapshot as-is. */
  function selectedRoomReusesRootSnapshot(baseRootSnapshot: DesktopRoomSnapshot | null): boolean {
    if (!baseRootSnapshot || options.activeEntry.value.type !== "room") return false;
    const roomIdentifier = options.resolveSelectedRoomIdentifier(baseRootSnapshot);
    return !roomIdentifier || roomIdentifier === baseRootSnapshot.roomIdentifier;
  }

  function handleMessageSent(message: DesktopRoomMessage): void {
    if (held.room && snapshotMatchesRoom(options.selectedSnapshot.value, held.room)) {
      held.bufferStreamEvent({ type: "message", roomIdentifier: held.room, message, live: true });
    }
    const priorMessages = options.selectedSnapshot.value?.messages ?? [];
    setSelectedSnapshot(appendSnapshotMessage(options.selectedSnapshot.value, message, true));
    if (messageReferencesMissingThreadContext(message, priorMessages)) {
      options.scheduleLiveMetadataRefresh();
    }
  }

  function handleRoomRenamed(room: DesktopRoomInfo): void {
    if (!options.selectedSnapshot.value) return;
    setSelectedSnapshot({
      ...options.selectedSnapshot.value,
      room,
      roomIdentifier: room.identifier,
    });
    if (options.rootRoomSnapshot.value && roomSnapshotsMatch(options.rootRoomSnapshot.value, options.selectedSnapshot.value)) {
      options.rootRoomSnapshot.value = {
        ...options.rootRoomSnapshot.value,
        room,
        roomIdentifier: room.identifier,
      };
    }
  }

  return { handleContentDeleted, handleMessageSent, handleRefreshRoom, handleRoomRenamed, refreshActiveRoom };
}
