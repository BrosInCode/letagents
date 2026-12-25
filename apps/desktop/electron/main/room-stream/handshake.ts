/**
 * The start of a connection: the server's `room_sync` says where the stream
 * continues, lets the first room read go, and shows whether events were missed.
 */
import { activeRoomStream, isCurrentRoomStream, markRoomStreamReady, type RoomStream } from "./active-stream.js";
import { emitRoomStreamEvent } from "./events.js";
import { startRoomStreamGapRepair } from "./gap-repair.js";
import { repairDurableMessagesAfterBrokerGap } from "./message-catch-up.js";
import { beginGapRepair, stageOrApplyRoomEventCursor } from "./pending-gap-repair.js";
import { isValidStreamRoomIdentifier } from "./room-ids.js";

export const roomSyncHandshakeTimeoutMs =
  Number(process.env.LETAGENTS_ROOM_SYNC_HANDSHAKE_TIMEOUT_MS) > 0
    ? Number(process.env.LETAGENTS_ROOM_SYNC_HANDSHAKE_TIMEOUT_MS)
    : 4_000;

/** The server accepted a connection: report it, and wait a bounded time for its handshake. */
export function beginRoomStreamHandshake(stream: RoomStream, continuesFromOwnCursor: boolean): void {
  // Kept until a handshake comes: a connection that ended before its
  // handshake leaves the start of the next one unproven too.
  if (!continuesFromOwnCursor) stream.connectGapPending = true;
  stream.connectCatchUpDone = false;
  emitRoomStreamEvent({
    type: "open",
    roomIdentifier: stream.roomIdentifier,
    checkpoint: stream.lastMessageId,
    gap: false,
    verified: false,
  });
  stream.handshakeReceived = false;
  if (stream.handshakeTimer) clearTimeout(stream.handshakeTimer);
  stream.handshakeTimer = setTimeout(() => {
    stream.handshakeTimer = null;
    if (!isCurrentRoomStream(stream) || stream.handshakeReceived) return;
    emitRoomStreamEvent({
      type: "open",
      roomIdentifier: stream.roomIdentifier,
      checkpoint: stream.lastMessageId,
      gap: true,
      verified: false,
    });
    markRoomStreamReady(stream);
  }, roomSyncHandshakeTimeoutMs);
}

/**
 * The first handshake of a connection that could not continue from this
 * stream's own event cursor.
 *
 * Such a connection delivers events from now on. What the room shows was read
 * earlier (a copy kept while another room was open, a read that raced the
 * connect, or nothing after a failed read), and the server holds no proof of
 * what this client saw: it answers `gap: false` to a request without a cursor.
 * So the start of the connection is a gap of its own: one room read after it,
 * with a repair token, so a failed read is tried again until it lands.
 *
 * A reconnect of the same stream that sent its cursor is different: the
 * server replays what came after the cursor, or reports the gap itself.
 *
 * Until 2026-11 the server's ": connected" comment had this effect by
 * accident (it was read as a damaged frame), and the room's first read, its
 * retry and the return to a room all came to depend on it. The 15-second
 * ": heartbeat" had the same effect and must not: see `parseRoomStreamChunk`.
 *
 * The connection's own catch-up has just brought the durable messages up to
 * date (frames wait for it), so only the room read is owed. A catch-up that
 * failed leaves the messages to the usual repair.
 */
function repairUnprovenConnectionStart(
  stream: RoomStream,
  serverReportsGap: boolean,
): void {
  stream.syncedOnce = true;
  if (!stream.connectGapPending) return;
  stream.connectGapPending = false;
  // A gap in this same handshake starts the same repair, with its cursor.
  if (serverReportsGap) return;
  // A room read that is on its way for an earlier repair began before this
  // connection: it cannot say what happened while no connection was up.
  startRoomStreamGapRepair(stream.roomIdentifier, { messagesRepaired: stream.connectCatchUpDone, supersede: true });
}

/**
 * A handshake that is dropped before it was handled (see deferred-frames.ts)
 * still names the room. The gap that takes its place does not, and without the
 * id every later pointer of a room opened by another name looks damaged.
 */
export function keepRoomIdOfDroppedHandshake(stream: RoomStream, data: string): void {
  try {
    const roomId = (JSON.parse(data) as { room_id?: unknown } | null)?.room_id;
    if (isValidStreamRoomIdentifier(roomId)) stream.canonicalRoomIdentifier = roomId;
  } catch { /* A damaged handshake names nothing; the gap repairs the rest. */ }
}

/** A `room_sync` frame: the first of a connection is its handshake, a later one may report a gap. */
export function handleRoomSyncFrame(
  roomIdentifier: string,
  eventRoomIdentifier: string,
  payload: Record<string, unknown>,
  eventCursor: string | null,
): void {
  if (activeRoomStream?.roomIdentifier === roomIdentifier) {
    // The room's canonical id first, so the repair below names both ids.
    if (isValidStreamRoomIdentifier(payload.room_id)) {
      activeRoomStream.canonicalRoomIdentifier = payload.room_id;
    }
    // Before the cursor of this handshake: it then waits for the room read.
    repairUnprovenConnectionStart(activeRoomStream, payload.gap === true);
  }
  const cursorPresent = Object.prototype.hasOwnProperty.call(payload, "event_cursor")
    || eventCursor !== null;
  const syncCursor = typeof payload.event_cursor === "string"
    ? payload.event_cursor
    : payload.event_cursor === null
      ? null
      : eventCursor;
  const gapRepairToken = payload.gap === true && activeRoomStream?.roomIdentifier === roomIdentifier
    ? beginGapRepair(activeRoomStream, { cursorPresent, cursor: syncCursor, messagesRepaired: false })
    : null;
  if (gapRepairToken === null && cursorPresent) {
    stageOrApplyRoomEventCursor(roomIdentifier, true, syncCursor);
  }
  if (activeRoomStream?.roomIdentifier === roomIdentifier) {
    activeRoomStream.handshakeReceived = true;
    if (activeRoomStream.handshakeTimer) clearTimeout(activeRoomStream.handshakeTimer);
    activeRoomStream.handshakeTimer = null;
    markRoomStreamReady(activeRoomStream);
    if (activeRoomStream.readyTimer) clearTimeout(activeRoomStream.readyTimer);
    activeRoomStream.readyTimer = null;
  }
  const gapRepairStream = gapRepairToken !== null
    && activeRoomStream?.roomIdentifier === roomIdentifier
    ? activeRoomStream
    : null;
  const checkpoint = typeof payload.checkpoint === "string" ? payload.checkpoint : null;
  // The server names the room by its canonical id. The renderer repairs a gap,
  // and closes its token, only under the id the stream was opened with. Its pins,
  // reactions and receipts go by the canonical id, so that one is told as well.
  const repairUnderOpenedId = gapRepairToken !== null && eventRoomIdentifier !== roomIdentifier;
  if (repairUnderOpenedId) {
    emitRoomStreamEvent({ type: "open", roomIdentifier, checkpoint, gap: true, verified: true, deliveryRepairToken: gapRepairToken });
  }
  emitRoomStreamEvent({
    type: "open",
    roomIdentifier: eventRoomIdentifier,
    checkpoint,
    gap: payload.gap === true && !repairUnderOpenedId,
    verified: true,
    deliveryRepairToken: repairUnderOpenedId ? undefined : gapRepairToken ?? undefined,
  });
  if (gapRepairStream) {
    repairDurableMessagesAfterBrokerGap(gapRepairStream, gapRepairToken as number);
  }
}
