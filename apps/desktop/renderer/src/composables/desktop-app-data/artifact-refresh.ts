import { getCurrentScope, onScopeDispose, watch } from "vue";
import type { DesktopRoomSnapshot } from "../../../../electron/ipc-types";
import { replaceSnapshotRoomArtifacts, snapshotMatchesRoom } from "../../domain/desktop-room-snapshots";
import { normalizeRoomIdentifier } from "../../domain/sidebar-rooms";
import { desktopIpc } from "../../ipc/index.js";
import type { FollowedStream } from "./followed-stream";
import type { HeldStreamEvents } from "./held-stream-events";
import type { DesktopAppDataOptions } from "./options";

/** Reads the room's artifacts again after an event about them, one read at a time. */
export function createArtifactRefresh(
  options: Pick<DesktopAppDataOptions, "activeEntry" | "authStatus" | "selectedSnapshot" | "sessionGeneration">,
  stream: Pick<FollowedStream, "token">,
  held: Pick<HeldStreamEvents, "generation">,
  setSelectedSnapshot: (snapshot: DesktopRoomSnapshot | null) => void,
) {
  let artifactRefreshContext = 0;
  let artifactRefreshDisposed = false;
  let artifactRefresh: {
    context: number;
    roomIdentifier: string;
    streamGeneration: number;
    streamToken: number;
    invalidated: boolean;
  } | null = null;

  function invalidateArtifactRefresh(): void {
    artifactRefreshContext += 1;
    artifactRefresh = null;
  }

  watch([
    () => options.activeEntry.value.id,
    () => options.sessionGeneration.value,
    () => options.authStatus.value?.account?.id,
    () => options.authStatus.value?.apiUrl,
    () => normalizeRoomIdentifier(options.selectedSnapshot.value?.roomIdentifier),
  ], invalidateArtifactRefresh, { flush: "sync" });

  if (getCurrentScope()) onScopeDispose(() => {
    artifactRefreshDisposed = true;
    invalidateArtifactRefresh();
  });

  async function refreshSelectedRoomArtifacts(roomIdentifier: string): Promise<void> {
    const isCurrent = (request: NonNullable<typeof artifactRefresh>): boolean => !artifactRefreshDisposed
      && artifactRefresh === request
      && request.context === artifactRefreshContext
      && request.streamGeneration === held.generation
      && request.streamToken === stream.token
      && snapshotMatchesRoom(options.selectedSnapshot.value, request.roomIdentifier);
    if (artifactRefreshDisposed || !snapshotMatchesRoom(options.selectedSnapshot.value, roomIdentifier)) return;
    if (artifactRefresh && isCurrent(artifactRefresh)) {
      artifactRefresh.invalidated = true;
      return;
    }
    const request = {
      context: artifactRefreshContext, roomIdentifier,
      streamGeneration: held.generation, streamToken: stream.token,
      invalidated: false,
    };
    artifactRefresh = request;
    const baseline = options.selectedSnapshot.value?.roomArtifacts;
    try {
      const artifacts = await desktopIpc.room.getArtifacts?.(roomIdentifier).catch(() => null);
      // A later event requires a trailing read. A newer snapshot or explicit
      // artifact mutation already owns the displayed list and must also win.
      if (!artifacts || !isCurrent(request) || request.invalidated
        || options.selectedSnapshot.value?.access.status !== "ready"
        || options.selectedSnapshot.value?.roomArtifacts !== baseline) return;
      setSelectedSnapshot(replaceSnapshotRoomArtifacts(options.selectedSnapshot.value, artifacts));
    } finally {
      const refreshAgain = isCurrent(request) && request.invalidated;
      if (artifactRefresh === request) artifactRefresh = null;
      if (refreshAgain) void refreshSelectedRoomArtifacts(roomIdentifier);
    }
  }

  return { refreshSelectedRoomArtifacts };
}
