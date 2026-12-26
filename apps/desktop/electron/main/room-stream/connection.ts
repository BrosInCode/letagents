/** One connection to a room's event stream after another: connect, catch up, read until it drops, wait, again. */
import { apiUrl } from "#provider-runtime/paths.js";
import { ROOM_TYPING } from "../../../../../shared/room-typing.mjs";
import { readStoredAuth } from "../auth.js";
import { DESKTOP_USER_AGENT } from "../client-identity.js";
import {
  readRoomStreamRefusal,
  refuseRoomStream,
  RoomStreamAccessRefusedError,
  RoomStreamRetryLaterError,
} from "./access-refusal.js";
import { clearCatchUpRetry, isCurrentRoomStream, markRoomStreamReady, type RoomStream } from "./active-stream.js";
import { deferSseFrames, finishDeferredSseFrames } from "./deferred-frames.js";
import { emitRoomStreamEvent } from "./events.js";
import { startFallbackPoll, stopFallbackPoll } from "./fallback-poll.js";
import { beginRoomStreamHandshake } from "./handshake.js";
import { requestDurableMessageRepair, scheduleCatchUpRetry } from "./message-catch-up.js";
import { markGapMessagesRepaired } from "./pending-gap-repair.js";
import { readDesktopRoomStreamBody } from "./stream-body.js";

/** The wait before an SSE reconnect: the usual backoff (at most 30 s), or the server's Retry-After when longer. */
export function roomStreamReconnectDelayMs(backoffMs: number, retryLaterMs: number): number {
  return Math.max(Math.min(backoffMs, 30_000), retryLaterMs);
}

export async function openDesktopRoomStream(
  stream: RoomStream,
): Promise<void> {
  const storedAuth = await readStoredAuth();
  const requestHeaders = new Headers({
    Accept: "text/event-stream",
    "User-Agent": DESKTOP_USER_AGENT,
  });
  if (storedAuth.token) {
    requestHeaders.set("Authorization", `Bearer ${storedAuth.token}`);
  }
  if (stream.lastEventCursor) {
    requestHeaders.set("Last-Event-ID", stream.lastEventCursor);
  }
  // Only a reconnect of this stream continues from a cursor the room on
  // screen has followed. The first connection may carry a cursor remembered
  // from an earlier visit; the room shown now can be older than that cursor.
  const continuesFromOwnCursor = stream.syncedOnce && Boolean(stream.lastEventCursor);

  try {
    const streamParams = new URLSearchParams();
    if (stream.lastMessageId) streamParams.set("after", stream.lastMessageId);
    streamParams.append("stream_capability", "resource_invalidation_v1");
    streamParams.append("stream_capability", ROOM_TYPING);
    const response = await fetch(
      `${apiUrl}/rooms/${encodeURIComponent(stream.roomIdentifier)}/messages/stream?${streamParams.toString()}`,
      {
        headers: requestHeaders,
        signal: stream.abortController.signal,
      },
    );

    if (!response.ok || !response.body) {
      throw (!response.ok ? await readRoomStreamRefusal(response) : null)
        ?? new Error(`Room stream failed with HTTP ${response.status}.`);
    }

    stream.retryMs = 1000;
    beginRoomStreamHandshake(stream, continuesFromOwnCursor);

    // Begin draining the socket immediately. Durable catch-up may span
    // multiple pages, so leaving the body unread can overflow transport/server
    // buffers. Frames are held in a bounded local queue until catch-up closes
    // the older history gap, then replayed in wire order.
    deferSseFrames(stream);
    const readerOutcome = readDesktopRoomStreamBody(stream, response.body).then(
      () => null,
      (error: unknown) => error,
    );

    // --- SSE just (re)connected: close the gap, then retire the fallback. ---
    // Ordering is what keeps this lossless and (near) duplicate-free across the
    // hand-off from the fallback long-poll back to SSE:
    //   1. The body reader is already draining the socket, but every parsed
    //      frame stays in the bounded deferred queue above. No SSE `message`
    //      frame can be emitted into application state during the catch-up.
    //   2. The catch-up fetches `after={lastMessageId}`, so it delivers exactly
    //      the messages the server holds beyond our cursor (the SSE-replay gap),
    //      advancing `lastMessageId` as it goes.
    //   3. Only after the catch-up succeeds do we stop the fallback poll. A
    //      fallback request may still be in flight; aborting it here cannot drop
    //      anything, because whatever it would have returned is at/after our
    //      cursor and was either just delivered by the catch-up or will arrive
    //      on the SSE reader we start next. Any id delivered by both channels in
    //      the overlap window is collapsed by the existing by-id dedupe
    //      (message id in the renderer), so overlap is at worst a redundant
    //      emit, never a loss.
    //   4. If the catch-up itself fails, we deliberately leave the fallback poll
    //      running as the gap-filler and still start the SSE reader; a bounded
    //      retry (scheduleCatchUpRetry) keeps re-running the catch-up until one
    //      succeeds and retires the poll — otherwise a single failed catch-up
    //      would pin the duplicated-transport state until the next SSE drop.
    try {
      await requestDurableMessageRepair(stream);
      if (!isCurrentRoomStream(stream)) return;
      stream.connectCatchUpDone = true;
      markGapMessagesRepaired(stream);
      stopFallbackPoll(stream);
    } catch (error) {
      if (!isCurrentRoomStream(stream) || stream.abortController.signal.aborted)
        return;
      if (error instanceof RoomStreamAccessRefusedError) {
        refuseRoomStream(stream, error);
        return;
      }
      // A first-connect catch-up may fail before any fallback exists. Bring the
      // durable lane up in both initial and reconnect cases, then keep retrying
      // until the message cursor *and* any pending renderer window are repaired.
      startFallbackPoll(stream);
      scheduleCatchUpRetry(stream);
    }

    finishDeferredSseFrames(stream);
    const readerError = await readerOutcome;
    if (readerError) throw readerError;
  } catch (error) {
    if (!isCurrentRoomStream(stream) || stream.abortController.signal.aborted)
      return;
    if (error instanceof RoomStreamAccessRefusedError) {
      refuseRoomStream(stream, error);
      return;
    }
    if (error instanceof RoomStreamRetryLaterError) stream.retryLaterMs = error.retryMs;
    emitRoomStreamEvent({
      type: "error",
      roomIdentifier: stream.roomIdentifier,
      message:
        error instanceof Error ? error.message : "Room stream disconnected.",
    });
  }

  if (isCurrentRoomStream(stream)) {
    // SSE is down (connect failed or the read loop dropped). Any pending
    // catch-up retry belonged to the connection that just died; drop it — the
    // reconnect below runs its own catch-up on open. Then bring up the fallback
    // long-poll so messages keep flowing via `after={lastMessageId}` while the
    // SSE reader reconnects on its existing exponential backoff.
    clearCatchUpRetry(stream);
    // The wait for a handshake ends with its connection too: the next one has its own.
    if (stream.handshakeTimer) clearTimeout(stream.handshakeTimer);
    stream.handshakeTimer = null;
    startFallbackPoll(stream);
    // A failed SSE transport cannot provide room_sync. Unblock the initial
    // snapshot only after the durable long-poll fallback has been started.
    if (stream.resolveReady) {
      emitRoomStreamEvent({
        type: "open",
        roomIdentifier: stream.roomIdentifier,
        checkpoint: stream.lastMessageId,
        gap: true,
        verified: false,
      });
    }
    markRoomStreamReady(stream);
    const retryMs = roomStreamReconnectDelayMs(stream.retryMs, stream.retryLaterMs);
    stream.retryLaterMs = 0;
    stream.retryMs = Math.min(stream.retryMs * 2, 30_000);
    stream.reconnectTimer = setTimeout(() => {
      stream.reconnectTimer = null;
      void openDesktopRoomStream(stream);
    }, retryMs);
  }
}
