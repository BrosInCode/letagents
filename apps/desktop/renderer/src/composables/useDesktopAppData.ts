import { activityUnread } from '../../../../../shared/ui/activity/unread';
import { SERVER_LIST_PENDING_MESSAGE } from "../../../../../shared/local-room-identity.mjs";
import { computed, toRaw, watch } from "vue";
import type {
  DesktopRoomInfo,
  DesktopRoomMessage,
  DesktopRoomSnapshot,
  RepoStatus,
} from "../../../electron/ipc-types";
import { reuseUnchanged } from "../domain/reuse-unchanged";
import {
  appendSnapshotMessage,
  messageReferencesMissingThreadContext,
  roomSnapshotsMatch,
  snapshotMatchesRoom,
} from "../domain/desktop-room-snapshots";
import { desktopIpc } from "../ipc/index.js";
import { sessionIsCurrent, type DesktopAppDataOptions } from "./desktop-app-data/options";
import { createSnapshotReads } from "./desktop-app-data/snapshot-reads";
import { createRootRoomContext } from "./desktop-app-data/root-room-context";
import { createSelectedSnapshotStore } from "./desktop-app-data/selected-snapshot-store";
import { createHeldStreamEvents } from "./desktop-app-data/held-stream-events";
import { createFollowedStream } from "./desktop-app-data/followed-stream";
import { createFullReads } from "./desktop-app-data/full-reads";
import { createArtifactRefresh } from "./desktop-app-data/artifact-refresh";
import { createDeliveryRepairs } from "./desktop-app-data/delivery-repairs";
import { createStreamEvents } from "./desktop-app-data/stream-events";
import { createStreamBarrier } from "./desktop-app-data/stream-barrier";
import { createStreamReconciliation } from "./desktop-app-data/stream-reconciliation";
import { createSelectedRoomRefresh } from "./desktop-app-data/selected-room-refresh";
import { createFullLoad } from "./desktop-app-data/full-load";

export function useDesktopAppData(options: DesktopAppDataOptions) {
  watch([
    () => options.authStatus.value?.authenticated ? options.authStatus.value.account?.id : null,
    () => options.authStatus.value?.apiUrl,
    () => options.sessionGeneration.value,
  ], ([account, apiUrl, generation]) => {
    activityUnread.setScope(account ? JSON.stringify([apiUrl, account, generation]) : null);
  }, { immediate: true, flush: "sync" });

  const reads = createSnapshotReads(options);
  const context = createRootRoomContext(options, reads);
  const stream = createFollowedStream();
  const held = createHeldStreamEvents(options);
  // Made before the store, so that its watcher runs before the store's watchers.
  const { refreshSelectedRoomArtifacts } = createArtifactRefresh(
    options, stream, held, (snapshot) => setSelectedSnapshot(snapshot),
  );
  const store = createSelectedSnapshotStore(options);
  const { cachedSelectedSnapshots, clearSelectedSnapshotCache, dropCachedPaint, setSelectedSnapshot } = store;
  const fullReads = createFullReads(options, stream, store);
  const { fullReadIsQueued } = fullReads;

  const repairs = createDeliveryRepairs(options, stream, (roomIdentifier) => scheduleRoomStreamReconciliation(roomIdentifier));
  const { clearPendingDeliveryRepairs, pendingRepairTokenFor, setPendingDeliveryRepair } = repairs;

  const events = createStreamEvents(options, stream, held, {
    setPendingDeliveryRepair,
    setSelectedSnapshot,
    refreshSelectedRoomArtifacts,
    reconcile: (roomIdentifier) => scheduleRoomStreamReconciliation(roomIdentifier),
  });
  const { handleRoomStreamEvent, upsertSelectedTask } = events;

  const barrier = createStreamBarrier(options, stream, held, {
    clearPendingDeliveryRepairs,
    pendingRepairTokenFor,
    fullReadIsQueued,
    handleRoomStreamEvent,
    reconcile: (roomIdentifier) => scheduleRoomStreamReconciliation(roomIdentifier),
  });
  const { syncSelectedRoomStream } = barrier;

  const {
    readSelectedRoomThroughStream, reconcileRoomStreamSnapshot, scheduleRoomStreamReconciliation,
  } = createStreamReconciliation(options, stream, held, {
    barrier, events, fullReads, reads, repairs, store, refreshAccountRooms: () => refreshAccountRooms(),
  });

  const selection = createSelectedRoomRefresh(options, stream, held, { barrier, context, fullReads, reads, repairs, store });
  const { dropSelectedSnapshotRequest, refreshSelectedSnapshot, selectedSnapshotLoading } = selection;

  const { refresh } = createFullLoad(options, stream, held, {
    barrier, context, fullReads, reads, repairs, store, selection,
  });

  function invalidateSession(): void {
    options.sessionGeneration.value += 1;
    dropSelectedSnapshotRequest();
    clearSelectedSnapshotCache();
    clearPendingDeliveryRepairs();
  }

  async function refreshAccountRooms(): Promise<void> {
    // A single `include_archived=true` fetch covers both consumers: the sidebar
    // uses the non-archived subset while Settings needs the full list. This
    // replaces the previous pair of `/account/rooms` requests per refresh tick.
    const sessionGeneration = options.sessionGeneration.value;
    const allAccountRooms =
      (await desktopIpc.room.listAccountRooms?.({ includeArchived: true, limit: 100 }).catch(() => [])) || [];
    if (!sessionIsCurrent(options, sessionGeneration)) return;
    // The two lists are separate arrays; their room objects are shared only
    // when unchanged. Never mutate a room entry in place.
    // An unchanged poll keeps the previous references, so the sidebar and
    // Settings do not recompute when the room list did not change.
    options.settingsAccountRooms.value = reuseUnchanged(toRaw(options.settingsAccountRooms.value), allAccountRooms);
    options.accountRooms.value = reuseUnchanged(
      toRaw(options.accountRooms.value),
      allAccountRooms.filter((room) => !room.archived),
    );
    // A room read while the list was unknown shows "waiting for your room list".
    // A server list is here, so read that room once more (once per list answer).
    // Offline, the answer holds only this device's rooms (`source: "local"`): the server list is still unknown.
    if (!allAccountRooms.some((room) => room.source !== "local")) return;
    const waiting = (snapshot: DesktopRoomSnapshot | null) => Boolean(snapshot
      && snapshot.access.status === "unavailable" && !snapshot.access.httpStatus
      && snapshot.access.message === SERVER_LIST_PENDING_MESSAGE);
    if (waiting(options.rootRoomSnapshot.value)) await refresh();
    else if (waiting(options.selectedSnapshot.value)) {
      await refreshSelectedSnapshot(options.rootRoomSnapshot.value, { fresh: true });
    }
  }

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

  const repoStatusValue = computed<RepoStatus>(() => options.repoStatus.value || {
    rootPath: options.appInfo.value?.workspaceRoot || "",
    isGitRepo: false,
    gitHeadPath: null,
    head: null,
    branch: null,
    detached: false,
    defaultBranch: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    changes: {
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
    },
    dirty: false,
    roomIdentifier: null,
    roomSource: null,
    worktrees: [],
  });

  return {
    clearSelectedSnapshotCache,
    handleMessageSent,
    handleRefreshRoom,
    handleContentDeleted,
    handleRoomRenamed,
    handleRoomStreamEvent,
    invalidateSession,
    readSelectedRoomThroughStream,
    refresh,
    refreshAccountRooms,
    refreshActiveRoom,
    refreshSelectedSnapshot,
    repoStatusValue,
    selectedSnapshotLoading,
    syncSelectedRoomStream,
    upsertSelectedTask,
  };
}
