import type { DesktopAccountRoomEntry } from "../../../electron/ipc-types";
import { normalizeRoomIdentifier } from "./sidebar-rooms";

/** The list without one room, whether it is a main room or a focus room of one. */
export function withoutAccountRoom(
  rooms: readonly DesktopAccountRoomEntry[],
  roomIdentifier: string,
): DesktopAccountRoomEntry[] {
  const gone = normalizeRoomIdentifier(roomIdentifier);
  const isGone = (room: { roomIdentifier: string }) => normalizeRoomIdentifier(room.roomIdentifier) === gone;
  return rooms.filter((room) => !isGone(room)).map((room) => room.focusRooms?.some(isGone)
    ? { ...room, focusRooms: room.focusRooms.filter((focusRoom) => !isGone(focusRoom)) }
    : room);
}
