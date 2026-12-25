import { isDesktopSmokeCheck } from "./smoke.js";
import {
  localRoomIdentifierForStorage,
  resolveLocalAwareRoomStorageMode,
} from "./rooms/local-store.js";
import {
  activeRoomStream,
  getActiveRoomIdentifier,
  isCurrentRoomStream,
  replaceActiveRoomStream,
  stopActiveRoomStream,
} from "./room-stream/active-stream.js";
import { openDesktopRoomStream, roomStreamReconnectDelayMs } from "./room-stream/connection.js";
import { rememberedRoomEventCursor } from "./room-stream/event-cursors.js";
import { emitRoomStreamEvent } from "./room-stream/events.js";
import { roomSyncHandshakeTimeoutMs } from "./room-stream/handshake.js";
import {
  emitPersistedLocalRoomArtifactUpdate,
  followLocalRoomTasks,
  pollLocalDesktopRoomMessages,
} from "./room-stream/local-room.js";
import { OPEN_ROOM_JOIN_FIRST_CHECK_MS, scheduleOpenRoomJoinCheck } from "./room-stream/open-room-join.js";
import { acknowledgeDesktopRoomStreamGapRepair } from "./room-stream/pending-gap-repair.js";
import { setExecutionDelegationInvalidationHandler } from "./room-stream/stream-frames.js";

export {
  acknowledgeDesktopRoomStreamGapRepair,
  emitPersistedLocalRoomArtifactUpdate,
  emitRoomStreamEvent,
  getActiveRoomIdentifier,
  roomStreamReconnectDelayMs,
  setExecutionDelegationInvalidationHandler,
};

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
    followLocalRoomTasks(startingStream, startingStream.localRoomIdentifier);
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

