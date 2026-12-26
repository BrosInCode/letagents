import { ref, toRaw } from "vue";
import type { DesktopRoomSnapshot } from "../../../../electron/ipc-types";
import type { RoomEntry } from "../../components/desktop/types";
import { snapshotCoversRoomCopy } from "../../domain/desktop-room-snapshots";
import { preserveRoomRepoStatistics } from "../../domain/repo-status";
import { normalizeRoomIdentifier } from "../../domain/sidebar-rooms";
import { clearCachedPaint } from "../selected-room-snapshot-cache";
import type { DeliveryRepairs } from "./delivery-repairs";
import type { FollowedStream } from "./followed-stream";
import type { FullReads } from "./full-reads";
import type { HeldStreamEvents } from "./held-stream-events";
import { createOptimisticSelectedSnapshot } from "./optimistic-snapshot";
import type { DesktopAppDataOptions } from "./options";
import type { RootRoomContext } from "./root-room-context";
import type { SelectedSnapshotStore } from "./selected-snapshot-store";
import type { SnapshotReads } from "./snapshot-reads";
import type { StreamBarrier } from "./stream-barrier";

interface SelectedRoomRefreshParts {
  barrier: Omit<StreamBarrier, "syncSelectedRoomStream">;
  context: Pick<RootRoomContext, "loadRootRoomContext" | "rootPathForRoomIdentifier">;
  fullReads: Pick<FullReads, "noteFullReadOnScreen" | "roomReadUnderCurrentStream">;
  reads: Pick<SnapshotReads, "getRoomSnapshot">;
  repairs: Pick<DeliveryRepairs, "acknowledgeStreamGapRepairFromSnapshot" | "pendingRepairTokenFor">;
  store: Omit<SelectedSnapshotStore, "clearSelectedSnapshotCache" | "dropCachedPaint">;
}

export type SelectedRoomRefresh = ReturnType<typeof createSelectedRoomRefresh>;

/** Shows the room that the person selected: a kept copy or a placeholder first, then its fresh read. The newest request wins. */
export function createSelectedRoomRefresh(
  options: Pick<DesktopAppDataOptions,
    | "activeEntry" | "currentParentRoom" | "rememberRootRoomSnapshot" | "repoStatus" | "resolveSelectedRoomIdentifier"
    | "rootRoomSnapshot" | "selectedRootRoomIdentifier" | "selectedSnapshot" | "sessionGeneration">,
  stream: Pick<FollowedStream, "token">,
  held: Pick<HeldStreamEvents, "room">,
  { barrier, context, fullReads, reads, repairs, store }: SelectedRoomRefreshParts,
) {
  const {
    beginRoomSnapshotBarrier, finishRoomSnapshotBarrier, queueRepairReadIfGapChanged, queueSkippedRecoveryAfterFailedRead,
  } = barrier;
  const { loadRootRoomContext, rootPathForRoomIdentifier } = context;
  const { noteFullReadOnScreen, roomReadUnderCurrentStream } = fullReads;
  const { getRoomSnapshot } = reads;
  const { acknowledgeStreamGapRepairFromSnapshot, pendingRepairTokenFor } = repairs;
  const {
    cachedSelectedSnapshots, mergeFreshSelectedSnapshot, paintCachedSelectedSnapshot, rememberFreshSelectedSnapshot,
    setSelectedSnapshot, showsCachedPaint,
  } = store;
  let selectedSnapshotRequestId = 0;
  const selectedSnapshotLoading = ref(false);
  let sameTaskSelectionRefresh: {
    key: string;
    base: DesktopRoomSnapshot | null;
    rootRead: boolean;
    promise: Promise<void>;
  } | null = null;

  /**
   * A cold start asks twice for the same selection in one task: refresh()
   * itself, and the active-entry watcher that reconcileActiveEntry woke. No
   * IPC reply or stream event can land between two calls in one task, so the
   * second call joins the first (which stays the current request) instead of
   * reading the room again. A call in a later task, or for another entry,
   * room, root snapshot object or session, runs on its own.
   *
   * The join entry ends with a microtask queued by the first call. The
   * watcher's flush was queued earlier (when reconcileActiveEntry changed the
   * entry), so it still joins; nothing from a later task can. A caller that
   * needs data newer than a read already in flight passes `fresh` and never
   * joins.
   *
   * `rootRead` says that the caller just read `baseRootSnapshot` from the
   * server. Only then does it replace a complete snapshot of the same room
   * that is on screen (see `rootSnapshotForScreen`). Such a call never joins
   * one that did not say so.
   */
  function refreshSelectedSnapshot(
    baseRootSnapshot: DesktopRoomSnapshot | null = options.rootRoomSnapshot.value,
    { fresh = false, rootRead = false }: { fresh?: boolean; rootRead?: boolean } = {},
  ): Promise<void> {
    const entry = options.activeEntry.value;
    const key = JSON.stringify([
      options.sessionGeneration.value,
      entry.id,
      entry.type,
      baseRootSnapshot?.roomIdentifier ?? null,
      baseRootSnapshot ? options.resolveSelectedRoomIdentifier(baseRootSnapshot) : null,
    ]);
    const base = baseRootSnapshot ? toRaw(baseRootSnapshot) : null;
    if (
      !fresh
      && sameTaskSelectionRefresh?.key === key
      && sameTaskSelectionRefresh.base === base
      && (!rootRead || sameTaskSelectionRefresh.rootRead)
    ) {
      return sameTaskSelectionRefresh.promise;
    }
    const promise = refreshSelectedSnapshotNow(baseRootSnapshot, rootRead);
    const current = { key, base, rootRead, promise };
    sameTaskSelectionRefresh = current;
    const forget = () => {
      if (sameTaskSelectionRefresh === current) sameTaskSelectionRefresh = null;
    };
    queueMicrotask(forget);
    promise.then(forget, forget);
    return promise;
  }

  /**
   * The root room as the screen shows it when this refresh makes no read.
   *
   * Stream events and gap reads change only the snapshot on screen. The root
   * copy keeps the tasks, reasoning, artifacts and GitHub events of its last
   * full read, so it is the older one while a complete snapshot of the root
   * room is on screen: that snapshot stays. The root copy is shown when the
   * caller just read it, or when the screen holds something else (another
   * room, a placeholder, a cached paint, a room that is not ready).
   */
  function rootSnapshotForScreen(root: DesktopRoomSnapshot, rootRead: boolean): DesktopRoomSnapshot {
    const shown = options.selectedSnapshot.value;
    if (
      !rootRead
      && snapshotCoversRoomCopy(shown, root)
      && !showsCachedPaint()
    ) return shown;
    return mergeFreshSelectedSnapshot(root);
  }

  async function refreshSelectedSnapshotNow(
    baseRootSnapshot: DesktopRoomSnapshot | null,
    rootRead = false,
  ): Promise<void> {
    const requestId = ++selectedSnapshotRequestId;

    if (!baseRootSnapshot) {
      if (requestId === selectedSnapshotRequestId) {
        setSelectedSnapshot(null, { cache: false });
        selectedSnapshotLoading.value = false;
      }
      return;
    }

    if (options.activeEntry.value.type !== "room") {
      if (requestId === selectedSnapshotRequestId) {
        setSelectedSnapshot(rootSnapshotForScreen(baseRootSnapshot, rootRead), { activitySnapshot: true });
        selectedSnapshotLoading.value = false;
      }
      return;
    }

    const selectedRoomEntry = options.activeEntry.value;
    const roomIdentifier = options.resolveSelectedRoomIdentifier(baseRootSnapshot);
    if (
      selectedRoomEntry.kind === "parent"
      && roomIdentifier
      && normalizeRoomIdentifier(roomIdentifier) !== normalizeRoomIdentifier(baseRootSnapshot.roomIdentifier)
    ) {
      // A return to a room shown earlier in this session paints its last
      // known snapshot at once; the read below replaces it. Loading stays on
      // until then, so nothing that waits for a loaded room acts on it.
      if (!paintSelectedSnapshot(requestId, selectedRoomEntry, roomIdentifier, baseRootSnapshot, { loading: true })) {
        publishOptimisticSelectedSnapshot(requestId, selectedRoomEntry, roomIdentifier, baseRootSnapshot);
      }
      try {
        const openedContext = await loadRootRoomContext({
          roomIdentifier,
          rootPath: rootPathForRoomIdentifier(roomIdentifier),
        });
        const nextRootSnapshot = openedContext.snapshot;
        const nextRepoStatus = openedContext.repoStatus;
        if (requestId !== selectedSnapshotRequestId || options.activeEntry.value.id !== selectedRoomEntry.id) return;
        options.repoStatus.value = openedContext.openedRoom?.repoStatus
          ? preserveRoomRepoStatistics(options.repoStatus.value, nextRepoStatus)
          : nextRepoStatus;
        options.rootRoomSnapshot.value = nextRootSnapshot;
        const aliases = [roomIdentifier, openedContext.openedRoom?.roomIdentifier];
        cachedSelectedSnapshots.noteFreshAccess(nextRootSnapshot, aliases);
        // This read began at the click, before the room's stream. The read
        // that the new connection asks for begins after it. When that one is
        // on screen already, with the events that came after it, this read is
        // the older of the two and must not go over it.
        setSelectedSnapshot(
          roomReadUnderCurrentStream(nextRootSnapshot) ?? mergeFreshSelectedSnapshot(nextRootSnapshot),
          { cache: false, activitySnapshot: true },
        );
        rememberFreshSelectedSnapshot(nextRootSnapshot, aliases);
        options.selectedRootRoomIdentifier.value = nextRootSnapshot.roomIdentifier;
        options.rememberRootRoomSnapshot(nextRootSnapshot, {
          aliasIdentifiers: [roomIdentifier, openedContext.openedRoom?.roomIdentifier],
          rootPath: openedContext.openedRoom?.repoPath || rootPathForRoomIdentifier(roomIdentifier),
          kind: openedContext.openedRoom ? "project" : null,
          meta: openedContext.openedRoom?.repoStatus?.branch || null,
        });
        options.activeEntry.value = options.currentParentRoom.value;
      } catch (error) {
        // A read that threw or timed out: the rows on screen stay, but the
        // entry is not painted again. A later ready read may add it again.
        cachedSelectedSnapshots.forget([roomIdentifier]);
        throw error;
      } finally {
        // A read that failed (error or timeout) keeps the cached rows on screen,
        // as a focus room does; the next fresh read of the room replaces them.
        if (requestId === selectedSnapshotRequestId) {
          clearCachedPaint();
          selectedSnapshotLoading.value = false;
        }
      }
      return;
    }
    if (!roomIdentifier || roomIdentifier === baseRootSnapshot.roomIdentifier) {
      if (requestId === selectedSnapshotRequestId) {
        setSelectedSnapshot(rootSnapshotForScreen(baseRootSnapshot, rootRead), { activitySnapshot: true });
        selectedSnapshotLoading.value = false;
      }
      return;
    }

    // A focus room keeps its earlier behaviour: the cached snapshot shows
    // without the loading state.
    if (!paintSelectedSnapshot(requestId, selectedRoomEntry, roomIdentifier, baseRootSnapshot, { loading: false })) {
      publishOptimisticSelectedSnapshot(requestId, selectedRoomEntry, roomIdentifier, baseRootSnapshot);
    }
    let barrierToken: number | null = null;
    try {
      barrierToken = await beginRoomSnapshotBarrier(roomIdentifier);
      const repairToken = pendingRepairTokenFor(roomIdentifier);
      const streamToken = stream.token;
      const nextSnapshot = await getRoomSnapshot(roomIdentifier);
      if (requestId !== selectedSnapshotRequestId || options.activeEntry.value.id !== selectedRoomEntry.id) return;
      await acknowledgeStreamGapRepairFromSnapshot(roomIdentifier, nextSnapshot, repairToken);
      if (requestId !== selectedSnapshotRequestId || options.activeEntry.value.id !== selectedRoomEntry.id) return;
      cachedSelectedSnapshots.noteFreshAccess(nextSnapshot, [roomIdentifier]);
      setSelectedSnapshot(mergeFreshSelectedSnapshot(nextSnapshot), { cacheAlias: roomIdentifier, activitySnapshot: true });
      rememberFreshSelectedSnapshot(nextSnapshot, [roomIdentifier]);
      noteFullReadOnScreen(nextSnapshot, streamToken);
      queueRepairReadIfGapChanged(roomIdentifier, repairToken);
      finishRoomSnapshotBarrier(roomIdentifier, barrierToken);
    } catch (error) {
      // As for a parent room: a failed read keeps the rows, not the entry.
      cachedSelectedSnapshots.forget([roomIdentifier]);
      throw error;
    } finally {
      queueSkippedRecoveryAfterFailedRead(roomIdentifier, barrierToken);
      if (held.room === roomIdentifier) finishRoomSnapshotBarrier(roomIdentifier, barrierToken);
      if (requestId === selectedSnapshotRequestId) selectedSnapshotLoading.value = false;
    }
  }

  /** Shows the kept copy of a room while its fresh read runs. False when there is none. */
  function paintSelectedSnapshot(
    requestId: number,
    entry: RoomEntry,
    roomIdentifier: string,
    baseRootSnapshot: DesktopRoomSnapshot,
    { loading }: { loading: boolean },
  ): boolean {
    if (requestId !== selectedSnapshotRequestId) return false;
    const placeholder = () => createOptimisticSelectedSnapshot(entry, roomIdentifier, baseRootSnapshot);
    if (!paintCachedSelectedSnapshot(roomIdentifier, placeholder, { loading })) return false;
    selectedSnapshotLoading.value = loading;
    return true;
  }

  function publishOptimisticSelectedSnapshot(
    requestId: number,
    entry: RoomEntry,
    roomIdentifier: string,
    baseRootSnapshot: DesktopRoomSnapshot,
  ): void {
    if (requestId !== selectedSnapshotRequestId) return;
    clearCachedPaint();
    setSelectedSnapshot(createOptimisticSelectedSnapshot(entry, roomIdentifier, baseRootSnapshot), { cache: false });
    selectedSnapshotLoading.value = true;
  }

  /** Whatever is being read for the selected room no longer goes on screen. */
  function dropSelectedSnapshotRequest(): void {
    selectedSnapshotRequestId += 1;
    // The dropped read no longer owns the loading state, so it cannot end it.
    selectedSnapshotLoading.value = false;
  }

  return { dropSelectedSnapshotRequest, refreshSelectedSnapshot, selectedSnapshotLoading };
}
