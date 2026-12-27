import type { RoomEntry } from "../components/desktop/types";

export const SIDEBAR_PROJECT_ROOM_PREVIEW_LIMIT = 3;

type SidebarProjectRoomPreviewOptions = {
  rooms: RoomEntry[];
  activeEntryId: string;
  expanded: boolean;
  limit?: number;
};

export function previewSidebarProjectRooms({
  rooms,
  activeEntryId,
  expanded,
  limit = SIDEBAR_PROJECT_ROOM_PREVIEW_LIMIT,
}: SidebarProjectRoomPreviewOptions): RoomEntry[] {
  if (expanded || rooms.length <= limit) return rooms;
  const preview = rooms.slice(0, limit);
  const activeRoom = rooms.find((room) => room.id === activeEntryId);
  if (!activeRoom || preview.some((room) => room.id === activeRoom.id)) return preview;
  return [...preview.slice(0, Math.max(0, limit - 1)), activeRoom];
}

/**
 * Room slots of a main room's preview list when `reserved` rows (the new
 * focus room's name field) take places in it: how many rooms still show, and
 * whether a "Show N more" row is needed.
 */
export function sidebarProjectRoomSlots(
  roomCount: number,
  reserved: number,
  limit = SIDEBAR_PROJECT_ROOM_PREVIEW_LIMIT,
): { limit: number; overflow: boolean } {
  return { limit: Math.max(0, limit - reserved), overflow: roomCount + reserved > limit };
}
