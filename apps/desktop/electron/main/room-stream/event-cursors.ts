/**
 * The place in the server's event order that each room has followed. A new
 * connection sends it as `Last-Event-ID`. The rooms used last are remembered,
 * so a return to a room continues from its cursor.
 */
import { activeRoomStream } from "./active-stream.js";

const roomEventCursors = new Map<string, string>();
const MAX_REMEMBERED_ROOM_EVENT_CURSORS = 32;

export function rememberedRoomEventCursor(roomIdentifier: string): string | null {
  return roomEventCursors.get(roomIdentifier) ?? null;
}

export function rememberRoomEventCursor(roomIdentifier: string, cursor: string | null): void {
  if (!cursor) return;
  roomEventCursors.delete(roomIdentifier);
  roomEventCursors.set(roomIdentifier, cursor);
  while (roomEventCursors.size > MAX_REMEMBERED_ROOM_EVENT_CURSORS) {
    const oldest = roomEventCursors.keys().next().value as string | undefined;
    if (!oldest) break;
    roomEventCursors.delete(oldest);
  }
  if (activeRoomStream?.roomIdentifier === roomIdentifier) {
    activeRoomStream.lastEventCursor = cursor;
  }
}

export function clearRoomEventCursor(roomIdentifier: string): void {
  roomEventCursors.delete(roomIdentifier);
  if (activeRoomStream?.roomIdentifier === roomIdentifier) {
    activeRoomStream.lastEventCursor = null;
  }
}
