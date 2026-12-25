/** Repeats the join of the open room, and asks for a room read when its answer changed. */
import { DesktopApiError } from "../auth.js";
import {
  getJoinedRoomInfo,
  joinedRoomInfoRemainingMs,
  onJoinedRoomInfoChange,
  roomInfoCacheKey,
} from "../rooms/room-info.js";
import { activeRoomStream, isCurrentRoomStream, type RoomStream } from "./active-stream.js";
import { startRoomStreamGapRepair } from "./gap-repair.js";

// The room open joins the room itself; the first check waits for that join.
export const OPEN_ROOM_JOIN_FIRST_CHECK_MS =
  Number(process.env.LETAGENTS_OPEN_ROOM_JOIN_FIRST_CHECK_MS) > 0
    ? Number(process.env.LETAGENTS_OPEN_ROOM_JOIN_FIRST_CHECK_MS)
    : 30_000;
const OPEN_ROOM_JOIN_CHECK_SLACK_MS = 1_000;
const OPEN_ROOM_JOIN_RETRY_MS =
  Number(process.env.LETAGENTS_OPEN_ROOM_JOIN_RETRY_MS) > 0
    ? Number(process.env.LETAGENTS_OPEN_ROOM_JOIN_RETRY_MS)
    : 60_000;

export function scheduleOpenRoomJoinCheck(
  stream: RoomStream,
  delayMs: number,
): void {
  if (!isCurrentRoomStream(stream) || stream.roomJoinTimer) return;
  stream.roomJoinTimer = setTimeout(() => {
    stream.roomJoinTimer = null;
    void checkOpenRoomJoin(stream);
  }, delayMs);
}

/**
 * Repeat the join of the room that is open when the remembered answer ends
 * (five minutes, see `getJoinedRoomInfo`).
 *
 * The join is the only thing that tells the server the person still has the
 * room open (the room's member list shows when each person was last there),
 * and the only place a new room name, role or focus state comes from: no
 * stream event carries them. A changed answer asks for one room read through
 * `onJoinedRoomInfoChange`; a refusal asks for one here, and that read shows
 * why the room is closed.
 *
 * Until 2026-11 a full room reload every 15 seconds did both by accident
 * (see `repairUnprovenConnectionStart`), also while the window was hidden.
 * This check runs in the main process for the same reason.
 */
async function checkOpenRoomJoin(stream: RoomStream): Promise<void> {
  if (!isCurrentRoomStream(stream)) return;
  let nextCheckMs = OPEN_ROOM_JOIN_RETRY_MS;
  try {
    await getJoinedRoomInfo(stream.roomIdentifier, { create: false });
    nextCheckMs = joinedRoomInfoRemainingMs(stream.roomIdentifier) + OPEN_ROOM_JOIN_CHECK_SLACK_MS;
  } catch (error) {
    // No answer or a server fault: the room stays as it is, and the check comes again.
    if (
      isCurrentRoomStream(stream)
      && error instanceof DesktopApiError
      && [401, 403, 404, 410].includes(error.status)
    ) startRoomStreamGapRepair(stream.roomIdentifier, { messagesRepaired: true });
  }
  scheduleOpenRoomJoinCheck(stream, nextCheckMs);
}

// The server now describes the open room in another way: read the room once.
onJoinedRoomInfoChange((roomIdentifiers) => {
  const stream = activeRoomStream;
  if (!stream || !isCurrentRoomStream(stream) || stream.localRoomIdentifier) return;
  const open = new Set([stream.roomIdentifier, stream.canonicalRoomIdentifier].map(roomInfoCacheKey).filter(Boolean));
  if (roomIdentifiers.some((identifier) => open.has(roomInfoCacheKey(identifier)))) {
    // No event was missed: only the room read is owed, and what a pending
    // repair still owes for its messages stays owed. A read on its way may
    // have used the earlier answer, so it cannot close this.
    startRoomStreamGapRepair(stream.roomIdentifier, {
      messagesRepaired: stream.pendingGapRepair ? stream.pendingGapRepair.messagesRepaired : true,
      supersede: true,
    });
  }
});
