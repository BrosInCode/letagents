/**
 * The one room stream the desktop runs: which stream is open, and what a stop
 * gives back. Only this module replaces `activeRoomStream`; the others import
 * it and always read the current value.
 */
import {
  createManagedMessageDeliveryTracker,
  type ManagedMessageDeliveryTracker,
} from "../room-stream-dedupe.js";

export interface RoomStream {
  roomIdentifier: string;
  canonicalRoomIdentifier: string | null;
  abortController: AbortController;
  reconnectTimer: NodeJS.Timeout | null;
  pollAbortController: AbortController | null;
  retryMs: number;
  /** The wait the server asked for (Retry-After) before the next connect, or 0. */
  retryLaterMs: number;
  lastMessageId: string | null;
  lastEventCursor: string | null;
  localRoomIdentifier: string | null;
  localUiMessageTracker: ManagedMessageDeliveryTracker;
  messageRepairRequestedGeneration: number;
  messageRepairCompletedGeneration: number;
  messageRepairPromise: Promise<void> | null;
  // Large catch-up suppresses intermediate renderer pages and finishes with
  // one authoritative latest window. Keep this durable for the stream
  // generation so a failed final window cannot be forgotten after the
  // stream cursor has already advanced.
  rendererWindowRefreshNeeded: boolean;
  gapRepairGeneration: number;
  pendingGapRepair: {
    token: number;
    cursorPresent: boolean;
    cursor: string | null;
    messagesRepaired: boolean;
    snapshotRepaired: boolean;
  } | null;
  stopped: boolean;
  // Cloud rooms deliver live messages over SSE. The HTTP long-poll is a
  // *fallback* transport that only runs while SSE is disconnected; `pollActive`
  // is the single flag that keeps that loop alive and lets the SSE-open path
  // retire it. See `openDesktopRoomStream` for the full lifecycle.
  pollActive: boolean;
  // One-shot timer that re-runs a failed SSE-open catch-up while SSE is healthy
  // but the fallback poll is still up, so a single failed catch-up cannot pin
  // the duplicated-transport state for the rest of the room session.
  catchUpRetryTimer: NodeJS.Timeout | null;
  handshakeTimer: NodeJS.Timeout | null;
  handshakeReceived: boolean;
  readyPromise: Promise<void>;
  resolveReady: (() => void) | null;
  readyTimer: NodeJS.Timeout | null;
  deferSseFrames: boolean;
  bufferedSseFrames: Array<{
    eventName: string;
    data: string;
    eventCursor: string | null;
    bytes: number;
  }>;
  bufferedSseFrameBytes: number;
  bufferedSseFrameOverflow: boolean;
  /** The next check of the open room's join (see `checkOpenRoomJoin`). */
  roomJoinTimer: NodeJS.Timeout | null;
  /** Whether a connection of this stream delivered its handshake before. */
  syncedOnce: boolean;
  /**
   * A connection opened that could not continue from this stream's own event
   * cursor, and no handshake has come since. See `repairUnprovenConnectionStart`.
   */
  connectGapPending: boolean;
  /** The durable message catch-up of the current connection ended without an error. */
  connectCatchUpDone: boolean;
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

export function stopActiveRoomStream(roomIdentifier?: string | null): void {
  if (!activeRoomStream) return;
  if (
    roomIdentifier &&
    activeRoomStream.roomIdentifier !== roomIdentifier.trim()
  )
    return;

  activeRoomStream.stopped = true;
  activeRoomStream.resolveReady?.();
  activeRoomStream.resolveReady = null;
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
