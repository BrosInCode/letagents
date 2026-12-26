import { activityUnread } from '../../../../../shared/ui/activity/unread';
import { computed, watch } from "vue";
import type { RepoStatus } from "../../../electron/ipc-types";
import type { DesktopAppDataOptions } from "./desktop-app-data/options";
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
import { createAccountRoomLists } from "./desktop-app-data/account-room-lists";
import { createFullLoad } from "./desktop-app-data/full-load";
import { createAccountRoomsRefresh } from "./desktop-app-data/account-rooms-refresh";
import { createRoomChanges } from "./desktop-app-data/room-changes";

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
  const lists = createAccountRoomLists(options);
  const stream = createFollowedStream();
  const held = createHeldStreamEvents(options);
  // Made before the store, so that its watcher runs before the store's watchers.
  const { refreshSelectedRoomArtifacts } = createArtifactRefresh(
    options, stream, held, (snapshot) => setSelectedSnapshot(snapshot),
  );
  const store = createSelectedSnapshotStore(options);
  const { clearSelectedSnapshotCache, setSelectedSnapshot } = store;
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

  const reconciliation = createStreamReconciliation(options, stream, held, {
    barrier, events, fullReads, lists, reads, repairs, store, refreshAccountRooms: () => refreshAccountRooms(),
  });
  const { readSelectedRoomThroughStream, scheduleRoomStreamReconciliation } = reconciliation;

  const selection = createSelectedRoomRefresh(options, stream, held, { barrier, context, fullReads, reads, repairs, store });
  const { dropSelectedSnapshotRequest, refreshSelectedSnapshot, selectedSnapshotLoading } = selection;

  const { refresh } = createFullLoad(options, stream, held, {
    barrier, context, fullReads, lists, reads, repairs, store, selection,
  });

  const { refreshAccountRooms } = createAccountRoomsRefresh(options, lists, { refresh, refreshSelectedSnapshot });

  const {
    handleContentDeleted, handleMessageSent, handleRefreshRoom, handleRoomRenamed, refreshActiveRoom,
  } = createRoomChanges(options, held, { reconciliation, selection, store });

  function invalidateSession(): void {
    options.sessionGeneration.value += 1;
    dropSelectedSnapshotRequest();
    clearSelectedSnapshotCache();
    clearPendingDeliveryRepairs();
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
    forgetAccountRoom: lists.forgetRoom,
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
