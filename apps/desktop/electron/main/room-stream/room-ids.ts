/** The names a room goes by in its stream: the one it was opened by, and the server's canonical one. */
import { activeRoomStream } from "./active-stream.js";

/** The ids a pointer from this stream may name its room by: the stream's own and the server's canonical one. */
export function pointerRoomIds(...roomIds: string[]): string[] {
  const ids = new Set(roomIds);
  const stream = activeRoomStream;
  if (stream && (ids.has(stream.roomIdentifier) || (stream.canonicalRoomIdentifier && ids.has(stream.canonicalRoomIdentifier)))) {
    ids.add(stream.roomIdentifier);
    if (stream.canonicalRoomIdentifier) ids.add(stream.canonicalRoomIdentifier);
  }
  return [...ids];
}

export function isValidStreamRoomIdentifier(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 512
    && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value);
}
