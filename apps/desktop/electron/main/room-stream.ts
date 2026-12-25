import { roomMessageHistoryPageSize } from "#provider-runtime/paths.js";
import { DesktopApiError } from "./auth.js";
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
  getActiveRoomIdentifier,
  isCurrentRoomStream,
  replaceActiveRoomStream,
  stopActiveRoomStream,
  type RoomStream,
} from "./room-stream/active-stream.js";
import { emitRoomStreamEvent } from "./room-stream/events.js";
import { rememberedRoomEventCursor } from "./room-stream/event-cursors.js";
import {
  acknowledgeDesktopRoomStreamGapRepair,
} from "./room-stream/pending-gap-repair.js";
import {
  roomSyncHandshakeTimeoutMs,
} from "./room-stream/handshake.js";
import { startRoomStreamGapRepair } from "./room-stream/gap-repair.js";
import { setExecutionDelegationInvalidationHandler } from "./room-stream/stream-frames.js";
import { openDesktopRoomStream, roomStreamReconnectDelayMs } from "./room-stream/connection.js";

export {
  acknowledgeDesktopRoomStreamGapRepair,
  emitRoomStreamEvent,
  getActiveRoomIdentifier,
  roomStreamReconnectDelayMs,
  setExecutionDelegationInvalidationHandler,
};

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

