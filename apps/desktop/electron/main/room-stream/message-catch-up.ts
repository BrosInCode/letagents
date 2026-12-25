/**
 * Brings the durable messages up to date after a connect or a gap. One
 * catch-up runs at a time and later requests join it; a failed one is tried
 * again beside the fallback poll until it succeeds.
 */
import { refuseRoomStream, RoomStreamAccessRefusedError } from "./access-refusal.js";
import { isCurrentRoomStream, type RoomStream } from "./active-stream.js";
import { startFallbackPoll, stopFallbackPoll } from "./fallback-poll.js";
import { emitLatestRoomMessageWindow, fetchRoomMessagePollPage, MAX_CATCH_UP_BYTES_PER_PASS } from "./message-pages.js";
import { markGapMessagesRepaired } from "./pending-gap-repair.js";

const MAX_CATCH_UP_PAGES_PER_PASS = 4;
const MAX_CATCH_UP_MESSAGES_PER_PASS = 400;
const MAX_CATCH_UP_WORK_MS_PER_PASS = 100;

// Retry cadence for a failed SSE-open catch-up (see `openDesktopRoomStream`).
// Read once at module evaluation, like `apiUrl`; the env override exists so
// tests can exercise the retry path without waiting out the real cadence.
const catchUpRetryDelayMs =
  Number(process.env.LETAGENTS_ROOM_STREAM_CATCHUP_RETRY_MS) > 0
    ? Number(process.env.LETAGENTS_ROOM_STREAM_CATCHUP_RETRY_MS)
    : 20_000;

// One non-blocking durable-message reconciliation run the instant SSE
// (re)connects. Broker replay covers its bounded in-memory window; this closes
// older gaps and remains the durable fallback for process restarts.
async function catchUpAfterSseOpen(
  stream: RoomStream,
): Promise<void> {
  let after = stream.lastMessageId;
  if (!after) return;
  while (isCurrentRoomStream(stream)) {
    const passStartedAt = Date.now();
    let passPages = 0;
    let passMessages = 0;
    let passBytes = 0;
    let complete = false;
    do {
      const page = await fetchRoomMessagePollPage(
        stream,
        after,
        0,
        stream.abortController.signal,
        { emitToRenderer: !stream.rendererWindowRefreshNeeded, batchRenderer: true },
      );
      passPages += 1;
      passMessages += page.messageCount;
      passBytes += page.serializedBytes;
      if (!isCurrentRoomStream(stream)) return;
      if (!page.hasMore) {
        complete = true;
        break;
      }
      if (!page.lastMessageId || page.lastMessageId === after) {
        throw new Error("Room catch-up did not advance its cursor.");
      }
      after = page.lastMessageId;
    } while (
      passPages < MAX_CATCH_UP_PAGES_PER_PASS
      && passMessages < MAX_CATCH_UP_MESSAGES_PER_PASS
      && passBytes < MAX_CATCH_UP_BYTES_PER_PASS
      && Date.now() - passStartedAt < MAX_CATCH_UP_WORK_MS_PER_PASS
    );

    if (complete) {
      if (stream.rendererWindowRefreshNeeded) {
        await emitLatestRoomMessageWindow(stream);
        stream.rendererWindowRefreshNeeded = false;
      }
      return;
    }
    stream.rendererWindowRefreshNeeded = true;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export function requestDurableMessageRepair(
  stream: RoomStream,
): Promise<void> {
  stream.messageRepairRequestedGeneration += 1;
  if (stream.messageRepairPromise) return stream.messageRepairPromise;
  const drain = async () => {
    while (
      isCurrentRoomStream(stream)
      && stream.messageRepairCompletedGeneration < stream.messageRepairRequestedGeneration
    ) {
      const generation = stream.messageRepairRequestedGeneration;
      await catchUpAfterSseOpen(stream);
      stream.messageRepairCompletedGeneration = generation;
    }
  };
  const pending = drain().finally(() => {
    if (stream.messageRepairPromise === pending) stream.messageRepairPromise = null;
  });
  stream.messageRepairPromise = pending;
  return pending;
}

export function repairDurableMessagesAfterBrokerGap(
  stream: RoomStream,
  gapRepairToken: number,
): void {
  // Keep one durable fallback alive until the bounded catch-up closes the
  // broker gap. Both channels share the by-id dedupe.
  startFallbackPoll(stream);
  void requestDurableMessageRepair(stream).then(() => {
    if (!isCurrentRoomStream(stream)) return;
    if (stream.pendingGapRepair?.token === gapRepairToken) markGapMessagesRepaired(stream);
    stopFallbackPoll(stream);
  }).catch((error: unknown) => {
    if (error instanceof RoomStreamAccessRefusedError) {
      refuseRoomStream(stream, error);
      return;
    }
    if (isCurrentRoomStream(stream) && stream.pollActive) scheduleCatchUpRetry(stream);
  });
}

// A catch-up failed while SSE (re)connected fine, so the fallback poll was left
// up as the gap-filler. Without a retry, that degraded duplicated-transport
// state would persist until the next SSE drop — which may never come. Retry on
// a bounded cadence until one catch-up succeeds and the poll is retired. The
// timer is cleared whenever its SSE connection dies (the reconnect path runs
// its own catch-up) and on stopDesktopRoomStream; the guards below make a stale
// firing a no-op even if clearing raced the timer.
export function scheduleCatchUpRetry(
  stream: RoomStream,
): void {
  if (stream.catchUpRetryTimer || !isCurrentRoomStream(stream)) return;
  stream.catchUpRetryTimer = setTimeout(() => {
    stream.catchUpRetryTimer = null;
    void (async () => {
      if (!isCurrentRoomStream(stream) || !stream.pollActive) return;
      try {
        await requestDurableMessageRepair(stream);
        if (!isCurrentRoomStream(stream)) return;
        markGapMessagesRepaired(stream);
        stopFallbackPoll(stream);
      } catch (error) {
        if (!isCurrentRoomStream(stream) || stream.abortController.signal.aborted)
          return;
        if (error instanceof RoomStreamAccessRefusedError) {
          refuseRoomStream(stream, error);
          return;
        }
        if (stream.pollActive) {
          scheduleCatchUpRetry(stream);
        }
      }
    })();
  }, catchUpRetryDelayMs);
}
