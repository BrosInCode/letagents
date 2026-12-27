import type {
  DesktopAccountRoomEntry,
  DesktopRepoRoomSelection,
  DesktopRoomSnapshot,
  RepoStatus,
} from "../../../../electron/ipc-types";
import { isFolderDerivedLocalRoomId } from "../../../../../../shared/local-room-identity.mjs";
import { normalizeRoomIdentifier, resolveAccountRoomAliasIdentifier } from "../../domain/sidebar-rooms";
import { desktopIpc } from "../../ipc/index.js";
import { sessionIsCurrent, type DesktopAppDataOptions } from "./options";
import type { SnapshotReads } from "./snapshot-reads";

/** How long a room that has arrived waits for its folder's Git status before it shows without it. */
const repoStatusGraceMs = 1_500;

/** The promise's value if it settles within `ms`, else undefined (the promise keeps running). */
function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(undefined); });
  });
}

export type RootRoomContext = ReturnType<typeof createRootRoomContext>;

/** Reads a main room together with its folder: which folder it has, its Git status, and what replaces a room that is gone. */
export function createRootRoomContext(
  options: Pick<DesktopAppDataOptions,
    "recentRootRooms" | "repoStatus" | "rootRoomSnapshot" | "selectedRootRoomIdentifier" | "sessionGeneration">,
  { getRoomSnapshot }: Pick<SnapshotReads, "getRoomSnapshot">,
) {
  const pendingRepoStatusReads = new Map<string, Promise<RepoStatus | null>>();

  async function recoverRootRoomSnapshot(
    requestedRoomIdentifier: string | null,
    snapshot: DesktopRoomSnapshot,
    accountRooms: readonly DesktopAccountRoomEntry[],
  ): Promise<DesktopRoomSnapshot> {
    // A folder-derived id read before the account's room list answered comes
    // back unavailable (no local record is made). The list has answered by
    // now, so read it once more.
    if (requestedRoomIdentifier && isFolderDerivedLocalRoomId(requestedRoomIdentifier)
      && snapshot.access.status === "unavailable" && !snapshot.access.httpStatus) {
      const reread = await getRoomSnapshot(requestedRoomIdentifier);
      if (reread.access.status !== "unavailable") return reread;
    }
    if (!shouldRecoverRootRoomSnapshot(requestedRoomIdentifier, snapshot)) {
      return snapshot;
    }

    const accountRoomIdentifier = resolveAccountRoomAliasIdentifier(requestedRoomIdentifier, accountRooms);
    if (accountRoomIdentifier) {
      const recoveredSnapshot = await getRoomSnapshot(accountRoomIdentifier);
      if (recoveredSnapshot.access.status === "ready") return recoveredSnapshot;
    }

    const workspaceSnapshot = await getRoomSnapshot(null);
    return workspaceSnapshot.access.status === "ready"
      ? workspaceSnapshot
      : snapshot;
  }

  async function loadRootRoomContext(input: {
    roomIdentifier: string | null;
    rootPath: string | null;
    repoStatus?: RepoStatus | null;
  }): Promise<{
    snapshot: DesktopRoomSnapshot;
    /** Null while the folder's Git status is still being read (see below). */
    repoStatus: RepoStatus | null;
    openedRoom: DesktopRepoRoomSelection | null;
  }> {
    if (input.rootPath && desktopIpc.repos.openRoom) {
      try {
        const openedRoom = await desktopIpc.repos.openRoom(input.rootPath);
        if (!openedRoom.error && openedRoom.snapshot) {
          return {
            snapshot: openedRoom.snapshot,
            repoStatus: openedRoom.repoStatus || await desktopIpc.repos.getStatus(openedRoom.repoPath || input.rootPath),
            openedRoom,
          };
        }
      } catch {
        // Fall back to the previous room id when path-based reopening is unavailable.
      }
    }

    // The folder's Git status only adds project details to the room. A cold
    // Git read can take far longer than the room (a repository with hundreds
    // of worktrees took over 15 s), and waiting for it here timed the whole
    // first load out as "This room didn't load" although the room had arrived
    // in a second. So the room does not wait for it: it gets a short grace,
    // and a later answer is applied when it comes. A failed read is no room failure.
    // One read per folder at a time: a second caller (the selected room right
    // after the root) shares it, and does not wait again for one already slow.
    const statusKey = input.rootPath ?? "";
    const pendingStatus = input.repoStatus ? undefined : pendingRepoStatusReads.get(statusKey);
    let statusRequest: Promise<RepoStatus | null>;
    if (input.repoStatus) statusRequest = Promise.resolve(input.repoStatus);
    else if (pendingStatus) statusRequest = pendingStatus;
    else {
      statusRequest = desktopIpc.repos.getStatus(input.rootPath).catch(() => null);
      pendingRepoStatusReads.set(statusKey, statusRequest);
      void statusRequest.finally(() => {
        if (pendingRepoStatusReads.get(statusKey) === statusRequest) pendingRepoStatusReads.delete(statusKey);
      });
    }
    const snapshot = await getRoomSnapshot(input.roomIdentifier);
    const generation = options.sessionGeneration.value;
    const repoStatus = await settleWithin(statusRequest, pendingStatus ? 0 : repoStatusGraceMs);
    if (repoStatus === undefined) {
      void statusRequest.then((late) => {
        if (!late || !sessionIsCurrent(options, generation)) return;
        const rootRoom = normalizeRoomIdentifier(options.selectedRootRoomIdentifier.value);
        if (rootRoom && rootRoom === normalizeRoomIdentifier(snapshot.roomIdentifier)) options.repoStatus.value = late;
      });
    }
    // While a read is still running, the status on screen stays if it is for
    // this folder: clearing it hid the project and branch until the answer came.
    const shownStatus = options.repoStatus.value;
    const keptStatus = shownStatus && input.rootPath && shownStatus.rootPath === input.rootPath ? shownStatus : null;
    return {
      snapshot,
      repoStatus: repoStatus ?? keptStatus,
      openedRoom: null,
    };
  }

  function selectedRootPath(): string | null {
    const identifier = normalizeRoomIdentifier(
      options.selectedRootRoomIdentifier.value || options.rootRoomSnapshot.value?.roomIdentifier
    );
    if (!identifier) return null;
    return options.recentRootRooms.value.find(
      (room) => normalizeRoomIdentifier(room.identifier) === identifier
    )?.rootPath || null;
  }

  function rootPathForRoomIdentifier(roomIdentifier: string | null | undefined): string | null {
    const identifier = normalizeRoomIdentifier(roomIdentifier);
    if (!identifier) return null;
    return options.recentRootRooms.value.find(
      (room) => normalizeRoomIdentifier(room.identifier) === identifier
    )?.rootPath || null;
  }

  return { loadRootRoomContext, recoverRootRoomSnapshot, rootPathForRoomIdentifier, selectedRootPath };
}

function shouldRecoverRootRoomSnapshot(
  requestedRoomIdentifier: string | null,
  snapshot: DesktopRoomSnapshot,
): boolean {
  return Boolean(
    requestedRoomIdentifier
    && snapshot.access.status === "unavailable"
    && snapshot.access.httpStatus === 404
  );
}

/** The name the room was asked for by, when it answered under another one. */
export function recoveredRootRoomAlias(
  requestedRoomIdentifier: string | null,
  snapshot: DesktopRoomSnapshot,
): string | null {
  const requestedIdentifier = normalizeRoomIdentifier(requestedRoomIdentifier);
  const recoveredIdentifier = normalizeRoomIdentifier(snapshot.roomIdentifier);
  if (!requestedIdentifier || !recoveredIdentifier) return null;
  return requestedIdentifier === recoveredIdentifier ? null : requestedRoomIdentifier;
}
