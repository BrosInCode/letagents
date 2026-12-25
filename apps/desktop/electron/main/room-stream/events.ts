/** The one way an event of the room stream leaves main: to the renderer, and as a gap to main's own listeners. */
import type { DesktopRoomStreamEvent } from "../../ipc-types.js";
import { publishRoomStreamPointer } from "../room-stream-pointers.js";
import { invalidateInFlightRoomReads } from "../rooms/in-flight-reads.js";
import { emitToMainWindow } from "../window.js";
import { pointerRoomIds } from "./room-ids.js";

export function emitRoomStreamEvent(event: DesktopRoomStreamEvent): void {
  invalidateInFlightRoomReads(event);
  emitToMainWindow("desktop:room:stream-event", event);
  // Every way the stream may have missed events (a room_sync gap, a malformed
  // or overflowing frame, a failed transport) ends here: room pages read again.
  if (event.type === "open" && event.gap) publishRoomStreamPointer({ roomIds: pointerRoomIds(event.roomIdentifier), gap: true });
}
