/** Starts a repair when the stream may have missed something: one room read by the renderer, and the messages again. */
import { activeRoomStream, isCurrentRoomStream, type RoomStream } from "./active-stream.js";
import { clearRoomEventCursor } from "./event-cursors.js";
import { emitRoomStreamEvent } from "./events.js";
import { repairDurableMessagesAfterBrokerGap } from "./message-catch-up.js";
import { beginGapRepair } from "./pending-gap-repair.js";

export function repairMalformedRoomStreamFrame(
  roomIdentifier: string,
  eventCursor: string | null,
): void {
  // The frame identified by eventCursor was not applied. Repair from the
  // last known-good cursor; never bless the malformed frame as a boundary.
  void eventCursor;
  startRoomStreamGapRepair(roomIdentifier);
}

/**
 * Ask the renderer for one authoritative room read and repair the durable
 * messages, without a new cursor boundary of its own. A repair that is
 * already pending is kept: its token still waits for that read.
 *
 * `messagesRepaired`: the caller knows that the durable messages are current
 * (the catch-up of this connection just ended well, or the read is about the
 * room itself and no event was missed), so only the room read is owed and no
 * message request is sent.
 *
 * `supersede`: the cause is newer than a read that may already be on its way
 * for the pending repair (a new connection, a changed room answer). That
 * read cannot close it. The pending repair is replaced by one with a new
 * token, which the renderer can close only with a read that begins now. The
 * new repair keeps the cursor boundary the old one had reached.
 */
export function startRoomStreamGapRepair(
  roomIdentifier: string,
  { messagesRepaired = false, supersede = false }: { messagesRepaired?: boolean; supersede?: boolean } = {},
): void {
  const stream = activeRoomStream;
  if (!stream || !isCurrentRoomStream(stream) || stream.roomIdentifier !== roomIdentifier) return;
  const owed = stream.pendingGapRepair;
  if (owed && !supersede) {
    if (!messagesRepaired) repairDurableMessagesAfterBrokerGap(stream, owed.token);
    return;
  }
  const gapRepairToken = beginGapRepair(stream, {
    cursorPresent: owed?.cursorPresent ?? false,
    cursor: owed?.cursor ?? null,
    messagesRepaired,
  });
  emitRoomStreamEvent({
    type: "open",
    roomIdentifier,
    checkpoint: stream.lastMessageId,
    gap: true,
    verified: true,
    deliveryRepairToken: gapRepairToken,
  });
  if (!messagesRepaired) repairDurableMessagesAfterBrokerGap(stream, gapRepairToken);
}

/**
 * Treat an unterminated oversized frame exactly like a broker gap. Do not
 * reconnect with a cursor that may have skipped its hidden event.
 */
export function repairOversizedRoomStreamFrame(stream: RoomStream): void {
  stream.lastEventCursor = null;
  clearRoomEventCursor(stream.roomIdentifier);
  const gapRepairToken = beginGapRepair(stream, { cursorPresent: false, cursor: null, messagesRepaired: false });
  emitRoomStreamEvent({
    type: "open",
    roomIdentifier: stream.roomIdentifier,
    checkpoint: stream.lastMessageId,
    gap: true,
    verified: true,
    deliveryRepairToken: gapRepairToken,
  });
  repairDurableMessagesAfterBrokerGap(stream, gapRepairToken);
}
