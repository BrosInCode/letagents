import type { DesktopRoomStreamEvent, DesktopTaskSummary } from "../../../../electron/ipc-types";
import { activityUnread } from "../../../../../../shared/ui/activity/unread";
import {
  appendSnapshotMessage,
  mergeDesktopRoomMessages,
  messageReferencesMissingThreadContext,
  removeSnapshotLiveActivitySession,
  removeSnapshotReasoningSession,
  snapshotHasRoomId,
  snapshotMatchesRoom,
  upsertSnapshotGitHubEvent,
  upsertSnapshotLiveActivitySession,
  upsertSnapshotReasoningSession,
  upsertSnapshotRoomArtifact,
  upsertSnapshotTask,
} from "../../domain/desktop-room-snapshots";
import { normalizeRoomIdentifier } from "../../domain/sidebar-rooms";
import type { DeliveryRepairs } from "./delivery-repairs";
import type { FollowedStream } from "./followed-stream";
import type { HeldStreamEvents } from "./held-stream-events";
import type { DesktopAppDataOptions } from "./options";
import type { SelectedSnapshotStore } from "./selected-snapshot-store";

interface StreamEventActions {
  setPendingDeliveryRepair: DeliveryRepairs["setPendingDeliveryRepair"];
  setSelectedSnapshot: SelectedSnapshotStore["setSelectedSnapshot"];
  refreshSelectedRoomArtifacts: (roomIdentifier: string) => Promise<void>;
  /** Reads the room again, because the stream may have missed something. */
  reconcile: (roomIdentifier: string) => void;
}

/** What each event of the room's stream does: hold it, apply it to the room on screen, or ask for a read. */
export function createStreamEvents(
  options: Pick<DesktopAppDataOptions, "scheduleLiveMetadataRefresh" | "selectedSnapshot">,
  stream: FollowedStream,
  held: HeldStreamEvents,
  { setPendingDeliveryRepair, setSelectedSnapshot, refreshSelectedRoomArtifacts, reconcile }: StreamEventActions,
) {
  function upsertSelectedTask(task: DesktopTaskSummary): void {
    setSelectedSnapshot(upsertSnapshotTask(options.selectedSnapshot.value, task));
  }

  function handleRoomStreamEvent(event: DesktopRoomStreamEvent): void {
    // Count canonical deliveries before buffering: a bootstrap snapshot may already
    // contain this event by the time the buffer is replayed.
    if (event.type === "github_event" && stream.activityScope === activityUnread.scope
      && stream.isRoom(event.roomIdentifier)) {
      const snapshot = options.selectedSnapshot.value;
      const identifier = snapshotMatchesRoom(snapshot, event.roomIdentifier)
        ? snapshot?.room?.identifier || snapshot?.roomIdentifier : stream.room;
      activityUnread.receive(normalizeRoomIdentifier(identifier) || "", [event.event.id]);
    }
    if (held.room && event.type !== "open") {
      // The room may be open under another name (its code) than the server
      // uses in its events. The room on screen knows both names.
      const shown = options.selectedSnapshot.value;
      if (
        held.holdsRoom(event.roomIdentifier)
        || (snapshotMatchesRoom(shown, held.room) && snapshotHasRoomId(shown, event.roomIdentifier))
      ) held.bufferStreamEvent(event);
      return;
    }

    if (event.type === "open") {
      // A transport open is not a consistency boundary. A verified handshake
      // (or the bounded legacy timeout, represented as gap=true) starts one
      // authoritative snapshot while subsequent typed events are buffered and
      // replayed over it. This covers every snapshot resource, not only chat.
      const roomKey = normalizeRoomIdentifier(event.roomIdentifier);
      if (!roomKey || !stream.isRoom(roomKey)) return;
      if (event.gap && event.verified && typeof event.deliveryRepairToken === "number") {
        setPendingDeliveryRepair(event.roomIdentifier, event.deliveryRepairToken);
      }
      if (event.gap && held.holdsRoom(roomKey)) {
        stream.noteDegraded(roomKey);
        return;
      }
      if (
        event.verified
        && roomKey
        && stream.isRoom(roomKey)
        && stream.isDegraded(roomKey)
        && held.holdsRoom(roomKey)
      ) {
        // While the barrier still awaits its stream, its read has not started:
        // that read comes after this verified boundary and already covers it.
        // Main sends a verified gap and then a verified gap:false boundary in
        // one handshake; queueing a recovery here read the room twice.
        // The skipped recovery is kept: if that read then fails, it is the
        // only retry (queueSkippedRecoveryAfterFailedRead).
        if (!held.awaitsStream()) {
          stream.queueRecovery(roomKey);
        } else {
          stream.skipRecovery(roomKey);
        }
        return;
      }
      if (event.verified && held.holdsRoom(roomKey)) return;
      if (
        event.verified
        && roomKey
        && stream.isRoom(roomKey)
        && stream.isDegraded(roomKey)
        && snapshotMatchesRoom(options.selectedSnapshot.value, event.roomIdentifier)
      ) {
        reconcile(event.roomIdentifier);
        return;
      }
      if (event.gap && !held.room) {
        reconcile(event.roomIdentifier);
      }
      return;
    }

    if (!snapshotMatchesRoom(options.selectedSnapshot.value, event.roomIdentifier)) return;

    if (event.type === "message") {
      const priorMessages = options.selectedSnapshot.value?.messages ?? [];
      setSelectedSnapshot(appendSnapshotMessage(options.selectedSnapshot.value, event.message, event.live === true));
      if (messageReferencesMissingThreadContext(event.message, priorMessages)) {
        options.scheduleLiveMetadataRefresh();
      }
      return;
    }

    if (event.type === "message_window") {
      const snapshot = options.selectedSnapshot.value;
      if (snapshot) setSelectedSnapshot({ ...snapshot, messages: event.messages });
      return;
    }

    if (event.type === "message_batch") {
      const snapshot = options.selectedSnapshot.value;
      if (snapshot) setSelectedSnapshot({
        ...snapshot,
        messages: mergeDesktopRoomMessages(snapshot.messages, event.messages),
      });
      return;
    }

    if (event.type === "task_update") {
      upsertSelectedTask(event.task);
      return;
    }

    if (event.type === "task_remove") {
      const snapshot = options.selectedSnapshot.value;
      if (snapshot) setSelectedSnapshot({
        ...snapshot, tasks: snapshot.tasks.filter(task => task.id !== event.taskId),
      });
      return;
    }

    if (event.type === "github_event") {
      setSelectedSnapshot(upsertSnapshotGitHubEvent(options.selectedSnapshot.value, event.event));
      return;
    }

    if (event.type === "artifact_update") {
      if (event.artifact) {
        setSelectedSnapshot(upsertSnapshotRoomArtifact(options.selectedSnapshot.value, event.artifact));
      }
      void refreshSelectedRoomArtifacts(event.roomIdentifier);
      return;
    }

    if (event.type === "reasoning_update") {
      setSelectedSnapshot(upsertSnapshotReasoningSession(options.selectedSnapshot.value, event.session));
      return;
    }

    if (event.type === "reasoning_remove") {
      setSelectedSnapshot(removeSnapshotReasoningSession(options.selectedSnapshot.value, event.sessionId));
      return;
    }

    if (event.type === "live_activity_update") {
      setSelectedSnapshot(upsertSnapshotLiveActivitySession(options.selectedSnapshot.value, event.session));
      return;
    }

    if (event.type === "live_activity_remove") {
      setSelectedSnapshot(removeSnapshotLiveActivitySession(options.selectedSnapshot.value, event.sessionId));
      return;
    }

    if (
      event.type === "rental_activity" ||
      event.type === "rental_patch" ||
      event.type === "rental_usage"
    ) {
      options.scheduleLiveMetadataRefresh(0);
      return;
    }

    if (event.type === "rental_quota_exhausted") {
      options.scheduleLiveMetadataRefresh(0);
    }
  }

  return { handleRoomStreamEvent, upsertSelectedTask };
}
