/** Reads the bytes of the event stream and cuts them into frames. */
import { isCurrentRoomStream, type RoomStream } from "./active-stream.js";
import { queueOrHandleRoomStreamFrame } from "./deferred-frames.js";
import { repairOversizedRoomStreamFrame } from "./gap-repair.js";
import { MAX_NATIVE_SSE_FRAME_BYTES } from "./stream-frames.js";

function parseRoomStreamChunk(
  stream: RoomStream,
  chunk: string,
): string {
  const frames = chunk.split(/\n\n/);
  const remainder = frames.pop() || "";

  for (const frame of frames) {
    const lines = frame.split(/\r?\n/);
    let eventName = "message";
    let eventCursor: string | null = null;
    const dataLines: string[] = [];
    let hasField = false;
    for (const line of lines) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        hasField = true;
        eventName = line.slice("event:".length).trim() || "message";
        continue;
      }
      if (line.startsWith("id:")) {
        hasField = true;
        eventCursor = line.slice("id:".length).trim() || null;
        continue;
      }
      if (line.startsWith("data:")) {
        hasField = true;
        dataLines.push(line.slice("data:".length).trimStart());
      }
    }
    // The server keeps the stream open with a comment (": connected" at the
    // start, ": heartbeat" every 15 s). A frame of comments names no event, no
    // cursor and no data: it is not an event and never a damaged one. Read as
    // an empty event, each one started a gap repair and a full room reload.
    // The repair a new connection needs is started on purpose, at its first
    // handshake (`repairUnprovenConnectionStart`).
    if (!hasField) continue;
    queueOrHandleRoomStreamFrame(stream, eventName, dataLines.join("\n"), eventCursor);
  }

  return remainder;
}

export async function readDesktopRoomStreamBody(
  stream: RoomStream,
  body: ReadableStream<Uint8Array>,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let bufferBytes = 0;
  while (isCurrentRoomStream(stream)) {
    const { done, value } = await reader.read();
    if (!isCurrentRoomStream(stream) || done) break;
    const decoded = decoder.decode(value, { stream: true });
    const combined = buffer + decoded;
    bufferBytes += value.byteLength;
    buffer = parseRoomStreamChunk(
      stream,
      combined,
    );
    if (buffer.length < combined.length) bufferBytes = Buffer.byteLength(buffer, "utf8");
    if (bufferBytes > MAX_NATIVE_SSE_FRAME_BYTES) {
      repairOversizedRoomStreamFrame(stream);
      await reader.cancel("SSE frame exceeded bounded size").catch(() => undefined);
      throw new Error("Room stream frame exceeded bounded size.");
    }
  }
}
