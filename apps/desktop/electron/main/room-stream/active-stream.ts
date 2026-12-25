/**
 * The one room stream the desktop runs: which stream is open, and what a stop
 * gives back. Only this module replaces `activeRoomStream`; the others import
 * it and always read the current value.
 */
import {
  createManagedMessageDeliveryTracker,
  type ManagedMessageDeliveryTracker,
} from "../room-stream-dedupe.js";

/** Each group names the module that writes it. A stop ends all of them, in `stopActiveRoomStream`. */
export interface RoomStream {
  // This module.
  roomIdentifier: string;
  abortController: AbortController;
  stopped: boolean;
  /** Settles when the first room read may start. See `markRoomStreamReady`. */
  readyPromise: Promise<void>;
  resolveReady: (() => void) | null;

  // startDesktopRoomStream. The handshake also ends the timer.
  localRoomIdentifier: string | null;
  readyTimer: NodeJS.Timeout | null;

  // Every path that carries messages: the live frames, the message requests, the local poll and a new start.
  lastMessageId: string | null;

  // event-cursors.ts, and gap-repair.ts when a frame was lost.
  lastEventCursor: string | null;

  // connection.ts
  reconnectTimer: NodeJS.Timeout | null;
  retryMs: number;
  /** The wait the server asked for (Retry-After) before the next connect, or 0. */
  retryLaterMs: number;

  // handshake.ts
  canonicalRoomIdentifier: string | null;
  handshakeTimer: NodeJS.Timeout | null;
  handshakeReceived: boolean;
  /** Whether a connection of this stream delivered its handshake before. */
  syncedOnce: boolean;
  /**
   * A connection opened that could not continue from this stream's own event
   * cursor, and no handshake has come since. See `repairUnprovenConnectionStart`.
   */
  connectGapPending: boolean;
  /** The durable message catch-up of the current connection ended without an error. Set by connection.ts. */
  connectCatchUpDone: boolean;

  // deferred-frames.ts
  deferSseFrames: boolean;
  bufferedSseFrames: Array<{
    eventName: string;
    data: string;
    eventCursor: string | null;
    bytes: number;
  }>;
  bufferedSseFrameBytes: number;
  bufferedSseFrameOverflow: boolean;

  // pending-gap-repair.ts
  gapRepairGeneration: number;
  pendingGapRepair: {
    token: number;
    cursorPresent: boolean;
    cursor: string | null;
    messagesRepaired: boolean;
    snapshotRepaired: boolean;
  } | null;

  // message-catch-up.ts
  messageRepairRequestedGeneration: number;
  messageRepairCompletedGeneration: number;
  messageRepairPromise: Promise<void> | null;
  // Large catch-up suppresses intermediate renderer pages and finishes with
  // one authoritative latest window. Keep this durable for the stream
  // generation so a failed final window cannot be forgotten after the
  // stream cursor has already advanced.
  rendererWindowRefreshNeeded: boolean;
  // One-shot timer that re-runs a failed SSE-open catch-up while SSE is healthy
  // but the fallback poll is still up, so a single failed catch-up cannot pin
  // the duplicated-transport state for the rest of the room session.
  catchUpRetryTimer: NodeJS.Timeout | null;

  // fallback-poll.ts
  // Cloud rooms deliver live messages over SSE. The HTTP long-poll is a
  // *fallback* transport that only runs while SSE is disconnected; `pollActive`
  // is the single flag that keeps that loop alive and lets the SSE-open path
  // retire it. See `openDesktopRoomStream` for the full lifecycle.
  pollActive: boolean;
  pollAbortController: AbortController | null;

  // open-room-join.ts
  /** The next check of the open room's join (see `checkOpenRoomJoin`). */
  roomJoinTimer: NodeJS.Timeout | null;

  // local-room.ts
  localUiMessageTracker: ManagedMessageDeliveryTracker;
}

export let activeRoomStream: RoomStream | null = null;

export function getActiveRoomIdentifier(): string | null {
  return activeRoomStream?.roomIdentifier ?? null;
}

export function isCurrentRoomStream(
  stream: RoomStream,
): boolean {
  return activeRoomStream === stream && !stream.stopped;
}

/** Stop and replace synchronously so another start cannot claim the gap. */
export function replaceActiveRoomStream(
  roomIdentifier: string,
  lastMessageId: string | null,
  lastEventCursor: string | null,
): RoomStream {
  stopActiveRoomStream();
  let resolveReady: (() => void) | null = null;
  const readyPromise = new Promise<void>((resolve) => { resolveReady = resolve; });
  activeRoomStream = {
    roomIdentifier,
    canonicalRoomIdentifier: null,
    abortController: new AbortController(),
    reconnectTimer: null,
    pollAbortController: null,
    retryMs: 1000,
    retryLaterMs: 0,
    lastMessageId,
    lastEventCursor,
    localRoomIdentifier: null,
    localUiMessageTracker: createManagedMessageDeliveryTracker(),
    messageRepairRequestedGeneration: 0,
    messageRepairCompletedGeneration: 0,
    messageRepairPromise: null,
    rendererWindowRefreshNeeded: false,
    gapRepairGeneration: 0,
    pendingGapRepair: null,
    stopped: false,
    pollActive: false,
    catchUpRetryTimer: null,
    handshakeTimer: null,
    handshakeReceived: false,
    readyPromise,
    resolveReady,
    readyTimer: null,
    deferSseFrames: false,
    bufferedSseFrames: [],
    bufferedSseFrameBytes: 0,
    bufferedSseFrameOverflow: false,
    roomJoinTimer: null,
    syncedOnce: false,
    connectGapPending: false,
    connectCatchUpDone: false,
  };
  return activeRoomStream;
}

/** Lets every caller of `startDesktopRoomStream` go on. A later call does nothing. */
export function markRoomStreamReady(stream: RoomStream): void {
  stream.resolveReady?.();
  stream.resolveReady = null;
}

export function stopActiveRoomStream(roomIdentifier?: string | null): void {
  if (!activeRoomStream) return;
  if (
    roomIdentifier &&
    activeRoomStream.roomIdentifier !== roomIdentifier.trim()
  )
    return;

  activeRoomStream.stopped = true;
  markRoomStreamReady(activeRoomStream);
  if (activeRoomStream.readyTimer) {
    clearTimeout(activeRoomStream.readyTimer);
    activeRoomStream.readyTimer = null;
  }
  activeRoomStream.pollActive = false;
  activeRoomStream.abortController.abort();
  if (activeRoomStream.handshakeTimer) {
    clearTimeout(activeRoomStream.handshakeTimer);
    activeRoomStream.handshakeTimer = null;
  }
  activeRoomStream.pollAbortController?.abort();
  if (activeRoomStream.reconnectTimer) {
    clearTimeout(activeRoomStream.reconnectTimer);
  }
  clearCatchUpRetry(activeRoomStream);
  if (activeRoomStream.roomJoinTimer) {
    clearTimeout(activeRoomStream.roomJoinTimer);
    activeRoomStream.roomJoinTimer = null;
  }
  activeRoomStream = null;
}

export function clearCatchUpRetry(
  stream: RoomStream,
): void {
  if (stream.catchUpRetryTimer) {
    clearTimeout(stream.catchUpRetryTimer);
    stream.catchUpRetryTimer = null;
  }
}
