/** The long-poll that carries a room's messages while its event stream is down or a gap is open. */
import { refuseRoomStream, RoomStreamAccessRefusedError, RoomStreamRetryLaterError } from "./access-refusal.js";
import { isCurrentRoomStream, type RoomStream } from "./active-stream.js";
import { emitRoomStreamEvent } from "./events.js";
import { fetchLatestRoomMessagePage, fetchRoomMessagePollPage } from "./message-pages.js";

function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

// Fallback transport: a 25s server-held long-poll re-issued forever, but ONLY
// while `pollActive` is set (i.e. while SSE is disconnected). SSE recovery
// clears `pollActive` and aborts the in-flight request via `stopFallbackPoll`.
async function pollDesktopRoomMessages(
  stream: RoomStream,
): Promise<void> {
  while (isCurrentRoomStream(stream) && stream.pollActive) {
    const after = stream.lastMessageId;
    const pollAbortController = new AbortController();
    stream.pollAbortController = pollAbortController;
    try {
      if (!after) {
        await fetchLatestRoomMessagePage(stream, pollAbortController.signal);
        await waitUnlessAborted(1500, pollAbortController.signal);
      } else {
        await fetchRoomMessagePollPage(stream, after, 25_000, pollAbortController.signal);
      }
    } catch (error) {
      if (
        !isCurrentRoomStream(stream) ||
        !stream.pollActive ||
        pollAbortController.signal.aborted
      )
        return;
      if (error instanceof RoomStreamAccessRefusedError) {
        refuseRoomStream(stream, error);
        return;
      }
      emitRoomStreamEvent({
        type: "error",
        roomIdentifier: stream.roomIdentifier,
        message:
          error instanceof Error ? error.message : "Room polling disconnected.",
      });
      await waitUnlessAborted(error instanceof RoomStreamRetryLaterError ? error.retryMs : 2500, pollAbortController.signal);
    } finally {
      if (stream.pollAbortController === pollAbortController) {
        stream.pollAbortController = null;
      }
    }
    // A poll that was stopped, also during a wait, ends here, so a restarted
    // poll never runs beside it. `pollActive` cannot tell: it belongs to that one.
    if (pollAbortController.signal.aborted) return;
  }
}

// Bring the fallback long-poll up (idempotent). Called when SSE fails to
// connect or drops, so live messages keep flowing via `after={lastMessageId}`
// while the SSE reader reconnects on its existing backoff.
export function startFallbackPoll(
  stream: RoomStream,
): void {
  if (stream.pollActive || !isCurrentRoomStream(stream)) return;
  stream.pollActive = true;
  void pollDesktopRoomMessages(stream);
}

// Retire the fallback long-poll and abort any in-flight request. Called once
// the SSE catch-up has closed the gap, so the room holds a single transport.
export function stopFallbackPoll(
  stream: RoomStream,
): void {
  stream.pollActive = false;
  stream.pollAbortController?.abort();
  stream.pollAbortController = null;
}
