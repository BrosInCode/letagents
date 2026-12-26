/** The live updates of a room that is kept on this computer: its messages, its board and its artifacts. */
import { roomMessageHistoryPageSize } from "#provider-runtime/paths.js";
import { mapRoomMessagePayload } from "../rooms.js";
import { subscribeLocalTasks } from "../rooms/local-task-subscription.js";
import { getLocalChatChangeStamp, getLocalChatMessages } from "../rooms/messages/local-store.js";
import { resolveLocalThreadReaderKey } from "../rooms/messages/thread-reader.js";
import { mapRoomArtifactPayload } from "../rooms/snapshot/mappers.js";
import { activeRoomStream, isCurrentRoomStream, type RoomStream } from "./active-stream.js";
import { emitRoomStreamEvent } from "./events.js";

const localPollFallbackQueryMs = 10_000;

export async function pollLocalDesktopRoomMessages(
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

/** Sends the cards that changed since the last board, and the ones that left it. */
export function followLocalRoomTasks(stream: RoomStream, localRoomIdentifier: string): void {
  let previousTasks = new Map<string, string>();
  const reportTaskError = (error: unknown): void => {
    if (!isCurrentRoomStream(stream)) return;
    emitRoomStreamEvent({ type: "error", roomIdentifier: stream.roomIdentifier,
      message: error instanceof Error ? error.message : "Local board updates disconnected." });
  };
  void subscribeLocalTasks(localRoomIdentifier, stream.abortController.signal,
    tasks => {
      if (!isCurrentRoomStream(stream)) return;
      const nextTasks = new Map(tasks.map(task => [task.id, JSON.stringify(task)]));
      for (const task of tasks) {
        if (previousTasks.get(task.id) === nextTasks.get(task.id)) continue;
        emitRoomStreamEvent({ type: "task_update", roomIdentifier: stream.roomIdentifier, task });
      }
      for (const taskId of previousTasks.keys()) {
        if (!nextTasks.has(taskId)) {
          emitRoomStreamEvent({ type: "task_remove", roomIdentifier: stream.roomIdentifier, taskId });
        }
      }
      previousTasks = nextTasks;
    }, reportTaskError).catch(reportTaskError);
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
