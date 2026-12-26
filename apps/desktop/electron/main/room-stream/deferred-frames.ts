/** Holds the frames of a new connection, within bounds, until its catch-up closed the older gap. */
import { ROOM_TYPING } from "../../../../../shared/room-typing.mjs";
import { isCurrentRoomStream, type RoomStream } from "./active-stream.js";
import { keepRoomIdOfDroppedHandshake } from "./handshake.js";
import { handleRoomStreamFrame } from "./stream-frames.js";

const MAX_DEFERRED_SSE_FRAMES = 256;
const MAX_DEFERRED_SSE_FRAME_BYTES = 1024 * 1024;

export function deferSseFrames(stream: RoomStream): void {
  stream.deferSseFrames = true;
  stream.bufferedSseFrames = [];
  stream.bufferedSseFrameBytes = 0;
  stream.bufferedSseFrameOverflow = false;
}

export function queueOrHandleRoomStreamFrame(
  stream: RoomStream,
  eventName: string,
  data: string,
  eventCursor: string | null,
): void {
  if (eventName === ROOM_TYPING || !stream.deferSseFrames) {
    handleRoomStreamFrame(stream.roomIdentifier, eventName, data, eventCursor);
    return;
  }
  if (stream.bufferedSseFrameOverflow) return;
  const bytes = Buffer.byteLength(eventName) + Buffer.byteLength(data)
    + (eventCursor ? Buffer.byteLength(eventCursor) : 0);
  if (
    stream.bufferedSseFrames.length >= MAX_DEFERRED_SSE_FRAMES
    || stream.bufferedSseFrameBytes + bytes > MAX_DEFERRED_SSE_FRAME_BYTES
  ) {
    const handshake = stream.bufferedSseFrames.find((frame) => frame.eventName === "room_sync");
    if (handshake) keepRoomIdOfDroppedHandshake(stream, handshake.data);
    // Release potentially large payload strings immediately. The durable
    // message cursor plus the renderer snapshot are the authoritative repair.
    stream.bufferedSseFrames = [];
    stream.bufferedSseFrameBytes = 0;
    stream.bufferedSseFrameOverflow = true;
    return;
  }
  stream.bufferedSseFrames.push({ eventName, data, eventCursor, bytes });
  stream.bufferedSseFrameBytes += bytes;
}

export function finishDeferredSseFrames(
  stream: RoomStream,
): void {
  stream.deferSseFrames = false;
  const overflowed = stream.bufferedSseFrameOverflow;
  const frames = stream.bufferedSseFrames;
  stream.bufferedSseFrames = [];
  stream.bufferedSseFrameBytes = 0;
  stream.bufferedSseFrameOverflow = false;
  if (!isCurrentRoomStream(stream)) return;
  if (overflowed) {
    handleRoomStreamFrame(
      stream.roomIdentifier,
      "room_sync",
      JSON.stringify({ gap: true, event_cursor: stream.lastEventCursor }),
      stream.lastEventCursor,
    );
    return;
  }
  for (const frame of frames) {
    if (!isCurrentRoomStream(stream)) return;
    handleRoomStreamFrame(
      stream.roomIdentifier,
      frame.eventName,
      frame.data,
      frame.eventCursor,
    );
  }
}
