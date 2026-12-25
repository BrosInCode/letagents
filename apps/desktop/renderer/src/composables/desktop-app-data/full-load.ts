import { defaultMcpTargetSelection } from "../../domain/mcp-install";
import { preserveRoomRepoStatistics } from "../../domain/repo-status";
import { normalizeRoomIdentifier } from "../../domain/sidebar-rooms";
import { applySupervisedAgentsSupport } from "../../domain/supervised-agents-support";
import { desktopIpc } from "../../ipc/index.js";
import type { DeliveryRepairs } from "./delivery-repairs";
import type { FollowedStream } from "./followed-stream";
import type { FullReads } from "./full-reads";
import type { HeldStreamEvents } from "./held-stream-events";
import { sessionIsCurrent, type DesktopAppDataOptions } from "./options";
import { recoveredRootRoomAlias, type RootRoomContext } from "./root-room-context";
import type { SelectedRoomRefresh } from "./selected-room-refresh";
import type { SelectedSnapshotStore } from "./selected-snapshot-store";
import type { SnapshotReads } from "./snapshot-reads";
import type { StreamBarrier } from "./stream-barrier";

interface FullLoadParts {
  barrier: Omit<StreamBarrier, "syncSelectedRoomStream">;
  context: Pick<RootRoomContext, "loadRootRoomContext" | "recoverRootRoomSnapshot" | "selectedRootPath">;
  fullReads: Pick<FullReads, "noteFullReadOnScreen">;
  reads: Pick<SnapshotReads, "withSnapshotTimeout">;
  repairs: Pick<DeliveryRepairs, "acknowledgeStreamGapRepairFromSnapshot" | "pendingRepairTokenFor">;
  store: Pick<SelectedSnapshotStore, "cachedSelectedSnapshots" | "rememberFreshSelectedSnapshot">;
  selection: Pick<SelectedRoomRefresh, "refreshSelectedSnapshot">;
}

/** Loads everything the app shows, at start and after a sign-in: the main room, the account and this device. */
export function createFullLoad(
  options: Pick<DesktopAppDataOptions,
    | "accountRooms" | "appInfo" | "authStatus" | "diagnostics" | "loading" | "mcpInstallState" | "reconcileActiveEntry"
    | "rememberRootRoomSnapshot" | "repoStatus" | "rootRoomSnapshot" | "selectedMcpTargetIds"
    | "selectedRootRoomIdentifier" | "sessionGeneration" | "settingsAccountRooms" | "workers">,
  stream: Pick<FollowedStream, "token">,
  held: Pick<HeldStreamEvents, "room">,
  { barrier, context, fullReads, reads, repairs, store, selection }: FullLoadParts,
) {
  const {
    beginRoomSnapshotBarrier, finishRoomSnapshotBarrier, queueRepairReadIfGapChanged, queueSkippedRecoveryAfterFailedRead,
  } = barrier;
  const { loadRootRoomContext, recoverRootRoomSnapshot, selectedRootPath } = context;
  const { noteFullReadOnScreen } = fullReads;
  const { withSnapshotTimeout } = reads;
  const { acknowledgeStreamGapRepairFromSnapshot, pendingRepairTokenFor } = repairs;
  const { cachedSelectedSnapshots, rememberFreshSelectedSnapshot } = store;
  const { refreshSelectedSnapshot } = selection;

  async function refresh(): Promise<void> {
    if (options.mcpInstallState.value && !options.mcpInstallState.value.completed) {
      return;
    }

    const sessionGeneration = options.sessionGeneration.value;
    options.loading.value = true;
    let rootBarrierToken: number | null = null;
    try {
      const requestedRootRoomIdentifier = options.selectedRootRoomIdentifier.value;
      const requestedRootPath = selectedRootPath();
      const preloadedRepoStatus = requestedRootRoomIdentifier
        ? null
        : await desktopIpc.repos.getStatus(requestedRootPath);
      if (!sessionIsCurrent(options, sessionGeneration)) return;
      const barrierRoomIdentifier = requestedRootRoomIdentifier || preloadedRepoStatus?.roomIdentifier || null;
      if (barrierRoomIdentifier) {
        rootBarrierToken = await beginRoomSnapshotBarrier(barrierRoomIdentifier);
      }
      const rootRepairToken = pendingRepairTokenFor(barrierRoomIdentifier);
      const rootStreamToken = rootBarrierToken === null ? null : stream.token;
      if (!sessionIsCurrent(options, sessionGeneration)) return;
      const [
        nextAppInfo,
        loadedRootRoomContext,
        nextWorkers,
        nextDiagnostics,
        nextAuthStatus,
        nextMcpInstallState,
        nextSettingsAccountRooms,
      ] = await withSnapshotTimeout(Promise.all([
        desktopIpc.app.getInfo(),
        loadRootRoomContext({
          roomIdentifier: requestedRootRoomIdentifier,
          rootPath: requestedRootPath,
          repoStatus: preloadedRepoStatus,
        }),
        desktopIpc.workers.list(),
        desktopIpc.diagnostics.getSnapshot(),
        desktopIpc.auth.getStatus(),
        desktopIpc.setup.getMcpInstallState(),
        // Single `include_archived=true` fetch; the non-archived subset below
        // feeds the sidebar and the full list feeds Settings.
        desktopIpc.room.listAccountRooms?.({ includeArchived: true, limit: 100 }).catch(() => []),
      ]), "root room refresh");
      if (!sessionIsCurrent(options, sessionGeneration)) return;
      const nextAccountRooms = (nextSettingsAccountRooms || []).filter((room) => !room.archived);
      const nextRootRoomSnapshot = await recoverRootRoomSnapshot(
        requestedRootRoomIdentifier,
        loadedRootRoomContext.snapshot,
        nextAccountRooms || nextSettingsAccountRooms || [],
      );
      if (!sessionIsCurrent(options, sessionGeneration)) return;
      const rootReadMatchesBarrier = Boolean(barrierRoomIdentifier)
        && normalizeRoomIdentifier(nextRootRoomSnapshot.roomIdentifier) === normalizeRoomIdentifier(barrierRoomIdentifier);
      await acknowledgeStreamGapRepairFromSnapshot(
        nextRootRoomSnapshot.roomIdentifier || "",
        nextRootRoomSnapshot,
        rootReadMatchesBarrier ? rootRepairToken : null,
      );
      if (!sessionIsCurrent(options, sessionGeneration)) return;
      cachedSelectedSnapshots.noteFreshAccess(nextRootRoomSnapshot);
      const recoveredAlias = recoveredRootRoomAlias(requestedRootRoomIdentifier, nextRootRoomSnapshot);
      options.appInfo.value = nextAppInfo;
      applySupervisedAgentsSupport(nextAppInfo);
      options.repoStatus.value = loadedRootRoomContext.openedRoom?.repoStatus
        ? preserveRoomRepoStatistics(options.repoStatus.value, loadedRootRoomContext.repoStatus)
        : loadedRootRoomContext.repoStatus;
      options.workers.value = nextWorkers;
      options.rootRoomSnapshot.value = nextRootRoomSnapshot;
      options.selectedRootRoomIdentifier.value = nextRootRoomSnapshot.roomIdentifier;
      options.rememberRootRoomSnapshot(nextRootRoomSnapshot, {
        aliasIdentifiers: [
          requestedRootRoomIdentifier,
          loadedRootRoomContext.openedRoom?.roomIdentifier,
          recoveredAlias,
        ],
        rootPath: loadedRootRoomContext.openedRoom?.repoPath || requestedRootPath,
        kind: loadedRootRoomContext.openedRoom ? "project" : null,
        meta: loadedRootRoomContext.openedRoom?.repoStatus?.branch || null,
      });
      options.diagnostics.value = nextDiagnostics;
      options.authStatus.value = nextAuthStatus;
      options.mcpInstallState.value = nextMcpInstallState;
      options.accountRooms.value = nextAccountRooms;
      options.settingsAccountRooms.value = nextSettingsAccountRooms || [];
      options.selectedMcpTargetIds.value = options.selectedMcpTargetIds.value.length
        ? options.selectedMcpTargetIds.value
        : defaultMcpTargetSelection(nextMcpInstallState);
      options.reconcileActiveEntry();
      // The read goes on screen first (this call shows the root room before
      // its first await). The stream events held back while the read ran are
      // then applied over it. Applied before it, they met the room as it was
      // before the read (nothing at a cold start) and were lost.
      const selection = refreshSelectedSnapshot(nextRootRoomSnapshot, { rootRead: true });
      if (nextRootRoomSnapshot.roomIdentifier) {
        if (rootReadMatchesBarrier) queueRepairReadIfGapChanged(nextRootRoomSnapshot.roomIdentifier, rootRepairToken);
        finishRoomSnapshotBarrier(nextRootRoomSnapshot.roomIdentifier, rootBarrierToken);
      }
      await selection;
      // The root read above is fresh; when it is the room shown, it may be kept.
      if (sessionIsCurrent(options, sessionGeneration)) {
        rememberFreshSelectedSnapshot(nextRootRoomSnapshot, [requestedRootRoomIdentifier]);
        noteFullReadOnScreen(nextRootRoomSnapshot, rootReadMatchesBarrier ? rootStreamToken : null);
      }
    } finally {
      queueSkippedRecoveryAfterFailedRead(held.room, rootBarrierToken);
      if (held.room) finishRoomSnapshotBarrier(held.room, rootBarrierToken);
      options.loading.value = false;
    }
  }

  return { refresh };
}
