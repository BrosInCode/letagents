import { ROOM_TYPING } from "../../../../shared/room-typing.mjs";
import { apiUrl, roomMessageHistoryPageSize } from "#provider-runtime/paths.js";
import { DesktopApiError, readStoredAuth } from "./auth.js";
import { DESKTOP_USER_AGENT } from "./client-identity.js";
import { isDesktopSmokeCheck } from "./smoke.js";
import {
  localRoomIdentifierForStorage,
  resolveLocalAwareRoomStorageMode,
} from "./rooms/local-store.js";
import { getLocalChatChangeStamp, getLocalChatMessages } from "./rooms/messages/local-store.js";
import { resolveLocalThreadReaderKey } from "./rooms/messages/thread-reader.js";
import { subscribeLocalTasks } from "./rooms/local-task-subscription.js";
import { mapRoomMessagePayload } from "./rooms.js";
import { mapRoomArtifactPayload } from "./rooms/snapshot/mappers.js";
import {
  getJoinedRoomInfo,
  joinedRoomInfoRemainingMs,
  onJoinedRoomInfoChange,
  roomInfoCacheKey,
} from "./rooms/room-info.js";
import {
  activeRoomStream,
  clearCatchUpRetry,
  getActiveRoomIdentifier,
  isCurrentRoomStream,
  replaceActiveRoomStream,
  stopActiveRoomStream,
  type RoomStream,
} from "./room-stream/active-stream.js";
import { emitRoomStreamEvent } from "./room-stream/events.js";
import {
  readRoomStreamRefusal,
  refuseRoomStream,
  RoomStreamAccessRefusedError,
  RoomStreamRetryLaterError,
} from "./room-stream/access-refusal.js";
import { startFallbackPoll, stopFallbackPoll } from "./room-stream/fallback-poll.js";
import { rememberedRoomEventCursor } from "./room-stream/event-cursors.js";
import {
  acknowledgeDesktopRoomStreamGapRepair,
  markGapMessagesRepaired,
} from "./room-stream/pending-gap-repair.js";
import {
  requestDurableMessageRepair,
  scheduleCatchUpRetry,
} from "./room-stream/message-catch-up.js";
import {
  repairOversizedRoomStreamFrame,
  startRoomStreamGapRepair,
} from "./room-stream/gap-repair.js";
import {
  beginRoomStreamHandshake,
  roomSyncHandshakeTimeoutMs,
} from "./room-stream/handshake.js";
import {
  handleRoomStreamFrame,
  MAX_NATIVE_SSE_FRAME_BYTES,
  setExecutionDelegationInvalidationHandler,
} from "./room-stream/stream-frames.js";

export {
  acknowledgeDesktopRoomStreamGapRepair,
  emitRoomStreamEvent,
  getActiveRoomIdentifier,
  setExecutionDelegationInvalidationHandler,
};

const MAX_DEFERRED_SSE_FRAMES = 256;
const MAX_DEFERRED_SSE_FRAME_BYTES = 1024 * 1024;

/** The wait before an SSE reconnect: the usual backoff (at most 30 s), or the server's Retry-After when longer. */
export function roomStreamReconnectDelayMs(backoffMs: number, retryLaterMs: number): number {
  return Math.max(Math.min(backoffMs, 30_000), retryLaterMs);
}

export function emitPersistedLocalRoomArtifactUpdate(
  localRoomIdentifier: string,
  artifactPayload: Parameters<typeof mapRoomArtifactPayload>[0],
): void {
  const stream = activeRoomStream;
  const localIdentifier = localRoomIdentifier.trim();
  if (
    !stream ||
    !localIdentifier ||
    stream.localRoomIdentifier !== localIdentifier ||
    stream.stopped
  ) {
    return;
  }

  const artifact = mapRoomArtifactPayload(artifactPayload);
  if (!artifact) return;
  emitRoomStreamEvent({
    type: "artifact_update",
    roomIdentifier: stream.roomIdentifier,
    artifactIdentityKey: artifact.identityKey,
    artifact,
  });
}

function queueOrHandleRoomStreamFrame(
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

function finishDeferredSseFrames(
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

const localPollFallbackQueryMs = 10_000;

async function pollLocalDesktopRoomMessages(
  stream: RoomStream,
  localRoomIdentifier: string,
): Promise<void> {
  emitRoomStreamEvent({
    type: "open",
    roomIdentifier: stream.roomIdentifier,
  });

  // Skip the message query while the database shows no change since the last
  // query (no write here, no commit by another process). A slow fallback
  // still queries every `localPollFallbackQueryMs`, in case a change is missed.
  let lastQueryKey: string | null = null;
  let lastQueryAt = 0;
  while (isCurrentRoomStream(stream)) {
    try {
      const queryKey = `${await getLocalChatChangeStamp()}|${localRoomIdentifier}|${stream.lastMessageId ?? ""}`;
      if (
        lastQueryKey === queryKey &&
        Date.now() - lastQueryAt < localPollFallbackQueryMs
      ) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        continue;
      }
      lastQueryAt = Date.now();
      lastQueryKey = null;
      const page = await getLocalChatMessages(localRoomIdentifier, {
        after: stream.lastMessageId,
        limit: roomMessageHistoryPageSize,
        readerKey: await resolveLocalThreadReaderKey(),
      });
      if (!isCurrentRoomStream(stream)) return;
      for (const message of page.messages.map(mapRoomMessagePayload)) {
        if (!isCurrentRoomStream(stream)) return;
        const shouldEmitToRenderer = stream.localUiMessageTracker.remember(
          stream.roomIdentifier,
          message.id,
        );
        if (shouldEmitToRenderer) {
          emitRoomStreamEvent({
            type: "message",
            roomIdentifier: stream.roomIdentifier,
            message,
          });
        }
        stream.lastMessageId = message.id;
      }
      // Remember the key from BEFORE the query. A write that landed during the
      // query changes the next key, so it cannot be missed.
      lastQueryKey = page.has_more ? null : queryKey;
      await new Promise((resolve) => setTimeout(resolve, page.messages.length ? 250 : 1500));
    } catch (error) {
      if (!isCurrentRoomStream(stream)) return;
      emitRoomStreamEvent({
        type: "error",
        roomIdentifier: stream.roomIdentifier,
        message:
          error instanceof Error
            ? error.message
            : "Local room polling disconnected.",
      });
      await new Promise((resolve) => setTimeout(resolve, 2500));
    }
  }
}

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

async function readDesktopRoomStreamBody(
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

async function openDesktopRoomStream(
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
    stream.deferSseFrames = true;
    stream.bufferedSseFrames = [];
    stream.bufferedSseFrameBytes = 0;
    stream.bufferedSseFrameOverflow = false;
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
    stream.resolveReady?.();
    stream.resolveReady = null;
    const retryMs = roomStreamReconnectDelayMs(stream.retryMs, stream.retryLaterMs);
    stream.retryLaterMs = 0;
    stream.retryMs = Math.min(stream.retryMs * 2, 30_000);
    stream.reconnectTimer = setTimeout(() => {
      stream.reconnectTimer = null;
      void openDesktopRoomStream(stream);
    }, retryMs);
  }
}

// The room open joins the room itself; the first check waits for that join.
const OPEN_ROOM_JOIN_FIRST_CHECK_MS =
  Number(process.env.LETAGENTS_OPEN_ROOM_JOIN_FIRST_CHECK_MS) > 0
    ? Number(process.env.LETAGENTS_OPEN_ROOM_JOIN_FIRST_CHECK_MS)
    : 30_000;
const OPEN_ROOM_JOIN_CHECK_SLACK_MS = 1_000;
const OPEN_ROOM_JOIN_RETRY_MS =
  Number(process.env.LETAGENTS_OPEN_ROOM_JOIN_RETRY_MS) > 0
    ? Number(process.env.LETAGENTS_OPEN_ROOM_JOIN_RETRY_MS)
    : 60_000;

function scheduleOpenRoomJoinCheck(
  stream: RoomStream,
  delayMs: number,
): void {
  if (!isCurrentRoomStream(stream) || stream.roomJoinTimer) return;
  stream.roomJoinTimer = setTimeout(() => {
    stream.roomJoinTimer = null;
    void checkOpenRoomJoin(stream);
  }, delayMs);
}

/**
 * Repeat the join of the room that is open when the remembered answer ends
 * (five minutes, see `getJoinedRoomInfo`).
 *
 * The join is the only thing that tells the server the person still has the
 * room open (the room's member list shows when each person was last there),
 * and the only place a new room name, role or focus state comes from: no
 * stream event carries them. A changed answer asks for one room read through
 * `onJoinedRoomInfoChange`; a refusal asks for one here, and that read shows
 * why the room is closed.
 *
 * Until 2026-11 a full room reload every 15 seconds did both by accident
 * (see `repairUnprovenConnectionStart`), also while the window was hidden.
 * This check runs in the main process for the same reason.
 */
async function checkOpenRoomJoin(stream: RoomStream): Promise<void> {
  if (!isCurrentRoomStream(stream)) return;
  let nextCheckMs = OPEN_ROOM_JOIN_RETRY_MS;
  try {
    await getJoinedRoomInfo(stream.roomIdentifier, { create: false });
    nextCheckMs = joinedRoomInfoRemainingMs(stream.roomIdentifier) + OPEN_ROOM_JOIN_CHECK_SLACK_MS;
  } catch (error) {
    // No answer or a server fault: the room stays as it is, and the check comes again.
    if (
      isCurrentRoomStream(stream)
      && error instanceof DesktopApiError
      && [401, 403, 404, 410].includes(error.status)
    ) startRoomStreamGapRepair(stream.roomIdentifier, { messagesRepaired: true });
  }
  scheduleOpenRoomJoinCheck(stream, nextCheckMs);
}

// The server now describes the open room in another way: read the room once.
onJoinedRoomInfoChange((roomIdentifiers) => {
  const stream = activeRoomStream;
  if (!stream || !isCurrentRoomStream(stream) || stream.localRoomIdentifier) return;
  const open = new Set([stream.roomIdentifier, stream.canonicalRoomIdentifier].map(roomInfoCacheKey).filter(Boolean));
  if (roomIdentifiers.some((identifier) => open.has(roomInfoCacheKey(identifier)))) {
    // No event was missed: only the room read is owed, and what a pending
    // repair still owes for its messages stays owed. A read on its way may
    // have used the earlier answer, so it cannot close this.
    startRoomStreamGapRepair(stream.roomIdentifier, {
      messagesRepaired: stream.pendingGapRepair ? stream.pendingGapRepair.messagesRepaired : true,
      supersede: true,
    });
  }
});

export async function startDesktopRoomStream(
  roomIdentifier: string,
  afterMessageId?: string | null,
): Promise<void> {
  const trimmedRoomIdentifier = roomIdentifier.trim();
  if (!trimmedRoomIdentifier) {
    throw new Error("Choose a room before opening the live stream.");
  }

  if (
    activeRoomStream?.roomIdentifier === trimmedRoomIdentifier &&
    !activeRoomStream.stopped
  ) {
    if (afterMessageId) {
      activeRoomStream.lastMessageId = afterMessageId;
    }
    await activeRoomStream.readyPromise;
    return;
  }

  const startingStream = replaceActiveRoomStream(
    trimmedRoomIdentifier,
    afterMessageId || null,
    rememberedRoomEventCursor(trimmedRoomIdentifier),
  );
  startingStream.readyTimer = setTimeout(() => {
    startingStream.readyTimer = null;
    if (!isCurrentRoomStream(startingStream) || !startingStream.resolveReady) return;
    startingStream.resolveReady();
    startingStream.resolveReady = null;
    emitRoomStreamEvent({
      type: "open",
      roomIdentifier: startingStream.roomIdentifier,
      checkpoint: startingStream.lastMessageId,
      gap: true,
      verified: false,
    });
  }, roomSyncHandshakeTimeoutMs);
  if (isDesktopSmokeCheck()) {
    emitRoomStreamEvent({
      type: "open",
      roomIdentifier: trimmedRoomIdentifier,
    });
    startingStream.resolveReady?.();
    startingStream.resolveReady = null;
    return;
  }
  let storage;
  try {
    storage = await resolveLocalAwareRoomStorageMode(trimmedRoomIdentifier);
  } catch (error) {
    if (!isCurrentRoomStream(startingStream)) return;
    stopActiveRoomStream();
    throw error;
  }
  if (!isCurrentRoomStream(startingStream)) return;
  if (storage.effectiveMode === "local") {
    startingStream.localRoomIdentifier = localRoomIdentifierForStorage(
      storage,
      trimmedRoomIdentifier,
    );
    let previousTasks = new Map<string, string>();
    const reportTaskError = (error: unknown): void => {
      if (!isCurrentRoomStream(startingStream)) return;
      emitRoomStreamEvent({ type: "error", roomIdentifier: trimmedRoomIdentifier,
        message: error instanceof Error ? error.message : "Local board updates disconnected." });
    };
    void subscribeLocalTasks(startingStream.localRoomIdentifier, startingStream.abortController.signal,
      tasks => {
        if (!isCurrentRoomStream(startingStream)) return;
        const nextTasks = new Map(tasks.map(task => [task.id, JSON.stringify(task)]));
        for (const task of tasks) {
          if (previousTasks.get(task.id) === nextTasks.get(task.id)) continue;
          emitRoomStreamEvent({ type: "task_update", roomIdentifier: trimmedRoomIdentifier, task });
        }
        for (const taskId of previousTasks.keys()) {
          if (!nextTasks.has(taskId)) {
            emitRoomStreamEvent({ type: "task_remove", roomIdentifier: trimmedRoomIdentifier, taskId });
          }
        }
        previousTasks = nextTasks;
      }, reportTaskError).catch(reportTaskError);
    void pollLocalDesktopRoomMessages(
      startingStream,
      startingStream.localRoomIdentifier,
    );
    startingStream.resolveReady?.();
    startingStream.resolveReady = null;
    return;
  }
  // Cloud rooms start with SSE only. The long-poll is now a fallback that
  // `openDesktopRoomStream` brings up if/when SSE drops, and retires again on
  // reconnect — instead of running a second permanent transport per room.
  void openDesktopRoomStream(startingStream);
  scheduleOpenRoomJoinCheck(startingStream, OPEN_ROOM_JOIN_FIRST_CHECK_MS);
  await startingStream.readyPromise;
}

export async function stopDesktopRoomStream(
  roomIdentifier?: string | null,
): Promise<void> {
  stopActiveRoomStream(roomIdentifier);
}

