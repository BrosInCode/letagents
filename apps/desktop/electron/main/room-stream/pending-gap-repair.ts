/**
 * The repair that a gap still owes: its messages and one room read by the
 * renderer. Until both are done the newest event cursor waits here, so a
 * reconnect starts from before the gap.
 */
import type { DesktopRoomDeliveryRepair } from "../../ipc-types.js";
import { activeRoomStream, isCurrentRoomStream, type RoomStream } from "./active-stream.js";
import { clearRoomEventCursor, rememberRoomEventCursor } from "./event-cursors.js";

/** Replaces any repair still owed, and returns the token that closes the new one. */
export function beginGapRepair(
  stream: RoomStream,
  { cursorPresent, cursor, messagesRepaired }: { cursorPresent: boolean; cursor: string | null; messagesRepaired: boolean },
): number {
  const token = ++stream.gapRepairGeneration;
  stream.pendingGapRepair = { token, cursorPresent, cursor, messagesRepaired, snapshotRepaired: false };
  return token;
}

export function stageOrApplyRoomEventCursor(
  roomIdentifier: string,
  cursorPresent: boolean,
  cursor: string | null,
): void {
  if (!cursorPresent) return;
  const stream = activeRoomStream;
  if (stream?.roomIdentifier === roomIdentifier && stream.pendingGapRepair) {
    // Keep advancing the staged boundary while the authoritative message and
    // task repair runs. Committing any later live cursor first would make a
    // reconnect skip the still-unrepaired broker gap.
    stream.pendingGapRepair.cursorPresent = true;
    stream.pendingGapRepair.cursor = cursor;
    return;
  }
  if (cursor) rememberRoomEventCursor(roomIdentifier, cursor);
  else clearRoomEventCursor(roomIdentifier);
}

/** The durable messages are up to date: whatever repair is owed needs only its room read. */
export function markGapMessagesRepaired(stream: RoomStream): void {
  if (!stream.pendingGapRepair) return;
  stream.pendingGapRepair.messagesRepaired = true;
  commitCompletedGapRepair(stream);
}

/**
 * Acknowledges the renderer's authoritative gap snapshot. The renderer owns UI
 * reconciliation and the daemon owns agent delivery, so the only work left
 * here is to let the stream's event cursor advance once the snapshot landed.
 */
export function acknowledgeDesktopRoomStreamGapRepair(
  roomIdentifier: string,
  repair: DesktopRoomDeliveryRepair,
): void {
  const stream = activeRoomStream;
  if (!stream || !isCurrentRoomStream(stream) || stream.roomIdentifier !== roomIdentifier.trim()) return;
  if (stream.pendingGapRepair?.token === repair.token) {
    stream.pendingGapRepair.snapshotRepaired = true;
    commitCompletedGapRepair(stream);
  }
}

function commitCompletedGapRepair(stream: RoomStream): void {
  const repair = stream.pendingGapRepair;
  if (!repair?.messagesRepaired || !repair.snapshotRepaired) return;
  if (repair.cursorPresent) {
    if (repair.cursor) rememberRoomEventCursor(stream.roomIdentifier, repair.cursor);
    else clearRoomEventCursor(stream.roomIdentifier);
  }
  if (stream.pendingGapRepair === repair) stream.pendingGapRepair = null;
}
