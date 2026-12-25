import type { DesktopRoomInfo, DesktopRoomSnapshot } from "../../../../electron/ipc-types";
import type { RoomEntry } from "../../components/desktop/types";
import { ALL_SNAPSHOT_SOURCES } from "../../domain/desktop-room-snapshots";
import { normalizeRoomIdentifier } from "../../domain/sidebar-rooms";

/** The empty room that shows while the first read of a room runs. */
export function createOptimisticSelectedSnapshot(
  entry: RoomEntry,
  roomIdentifier: string,
  baseRootSnapshot: DesktopRoomSnapshot,
): DesktopRoomSnapshot {
  const normalizedRoomIdentifier = normalizeRoomIdentifier(roomIdentifier);
  const focusRoom = baseRootSnapshot.focusRooms.find((room) =>
    normalizeRoomIdentifier(room.identifier) === normalizedRoomIdentifier
    || `room:focus:${room.roomId}` === entry.id
  );
  const displayName = focusRoom?.displayName || entry.title || roomIdentifier;
  const kind: DesktopRoomInfo["kind"] = entry.kind === "focus" ? "focus" : "main";

  return {
    roomIdentifier,
    access: {
      status: "ready",
      title: "",
      message: "",
      roomIdentifier,
      deviceFlowUrl: null,
      code: null,
      httpStatus: null,
    },
    room: {
      identifier: roomIdentifier,
      code: focusRoom?.code || "",
      name: displayName,
      displayName,
      role: entry.meta.toLowerCase() === "admin" ? "admin" : "participant",
      authenticated: true,
      kind,
      parentRoomId: focusRoom?.parentRoomId || baseRootSnapshot.roomIdentifier || null,
      focusKey: focusRoom?.focusKey || null,
      sourceTaskId: focusRoom?.sourceTaskId || null,
      focusStatus: focusRoom?.focusStatus || null,
      focusParentVisibility: focusRoom?.focusParentVisibility || null,
      focusActivityScope: focusRoom?.focusActivityScope || null,
      focusGitHubEventRouting: focusRoom?.focusGitHubEventRouting || null,
      focusSettings: focusRoom?.focusSettings || null,
      focusArchivedAt: focusRoom?.focusArchivedAt || null,
      concludedAt: focusRoom?.concludedAt || null,
      conclusionSummary: focusRoom?.conclusionSummary || null,
      conclusionDetails: focusRoom?.conclusionDetails || null,
      gitRoom: focusRoom?.gitRoom || null,
    },
    storage: baseRootSnapshot.storage,
    focusRooms: [],
    tasks: [],
    participants: [],
    participantHiddenCount: 0,
    presence: [],
    reasoningSessions: [],
    liveActivitySessions: [],
    recentActivity: [],
    roomArtifacts: [],
    boardSettings: baseRootSnapshot.boardSettings,
    messages: [],
    githubEvents: null,
    // Optimistic placeholder while the focus room loads; inherit the root's
    // known source health until the real snapshot replaces it.
    sourceStates: baseRootSnapshot.sourceStates,
    // Nothing of this room was read yet: a partial read cannot build on it.
    unloadedSources: ALL_SNAPSHOT_SOURCES,
  };
}
