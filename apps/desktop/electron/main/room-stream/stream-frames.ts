/** What each frame of the event stream becomes: an event for the renderer, a pointer for main, or a repair when it is damaged. */
import { ROOM_JOIN_REQUEST_EVENT, parseRoomJoinRequestEvent } from "../../../../../shared/room-join-requests.mjs";
import { ROOM_TYPING, parseTypingSignal } from "../../../../../shared/room-typing.mjs";
import type { DesktopRentalActivityEvent, DesktopTaskSummary } from "../../ipc-types.js";
import { mapApiActivityEvent } from "../../rental/api-mapper.js";
import { publishRoomStreamPointer } from "../room-stream-pointers.js";
import {
  mapCloudRoomMessagePayload,
  mapDesktopReasoningSessionPayload,
  mapDesktopTaskSummaryPayload,
  mapGitHubRoomEventPayload,
  mapRoomMessagePayload,
} from "../rooms.js";
import { mapRoomArtifactPayload } from "../rooms/snapshot/mappers.js";
import { activeRoomStream } from "./active-stream.js";
import { emitRoomStreamEvent } from "./events.js";
import { repairMalformedRoomStreamFrame } from "./gap-repair.js";
import { handleRoomSyncFrame } from "./handshake.js";
import { stageOrApplyRoomEventCursor } from "./pending-gap-repair.js";
import { isValidStreamRoomIdentifier, pointerRoomIds } from "./room-ids.js";

export const MAX_NATIVE_SSE_FRAME_BYTES = 1024 * 1024;

type ExecutionDelegationInvalidationHandler = (roomId: string) => void | Promise<void>;
let executionDelegationInvalidationHandler: ExecutionDelegationInvalidationHandler = () => undefined;

/** Main-process-only wake; pointer payloads never become renderer authority. */
export function setExecutionDelegationInvalidationHandler(
  handler: ExecutionDelegationInvalidationHandler | null,
): void {
  executionDelegationInvalidationHandler = handler ?? (() => undefined);
}

function mapRoomStreamTaskPayload(task: {
  id?: string;
  title?: string;
  description?: string | null;
  status?: string;
  assignee?: string | null;
  assignee_agent_key?: string | null;
  created_by?: string | null;
  pr_url?: string | null;
  workflow_artifacts?: Parameters<
    typeof mapDesktopTaskSummaryPayload
  >[0]["workflow_artifacts"];
  workflow_refs?: Parameters<
    typeof mapDesktopTaskSummaryPayload
  >[0]["workflow_refs"];
  active_leases?: Parameters<
    typeof mapDesktopTaskSummaryPayload
  >[0]["active_leases"];
  active_locks?: Parameters<
    typeof mapDesktopTaskSummaryPayload
  >[0]["active_locks"];
  stale_prompt_state?: Parameters<
    typeof mapDesktopTaskSummaryPayload
  >[0]["stale_prompt_state"];
  created_at?: string | null;
  updated_at?: string;
  updatedAt?: string;
}): DesktopTaskSummary | null {
  if (!task.id) return null;
  return mapDesktopTaskSummaryPayload({ ...task, id: task.id });
}

function readStreamActivity(
  payload: Record<string, unknown>,
): DesktopRentalActivityEvent | null {
  const rawActivity = payload.activity;
  return mapApiActivityEvent(rawActivity ?? payload);
}

function readPatchIdFromActivityPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return null;
  const obj = payload as Record<string, unknown>;
  return typeof obj.patch_id === "string"
    ? obj.patch_id
    : typeof obj.patchId === "string"
      ? obj.patchId
      : null;
}

export function handleRoomStreamFrame(
  roomIdentifier: string,
  eventName: string,
  data: string,
  eventCursor: string | null,
): void {
  if (eventName === ROOM_TYPING) {
    try {
      const signal = parseTypingSignal(JSON.parse(data));
      if (signal && signal.room_id === (activeRoomStream?.canonicalRoomIdentifier ?? roomIdentifier)) {
        emitRoomStreamEvent({ type: "typing", roomIdentifier, signal });
      }
    } catch { /* Malformed ephemeral hints are ignored, without cursor or gap changes. */ }
    return;
  }
  if (!data.trim()) {
    repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
    return;
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(data) as Record<string, unknown>;
  } catch {
    repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
    return;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
    return;
  }

  const eventRoomIdentifier =
    typeof payload.room_id === "string" ? payload.room_id : roomIdentifier;
  if (eventName === "task_update") {
    const task = mapRoomStreamTaskPayload(payload);
    if (task) {
      stageOrApplyRoomEventCursor(roomIdentifier, eventCursor !== null, eventCursor);
      emitRoomStreamEvent({
        type: "task_update",
        roomIdentifier: eventRoomIdentifier,
        task,
      });
      publishRoomStreamPointer({ roomIds: pointerRoomIds(roomIdentifier, eventRoomIdentifier), resource: "tasks" });
    } else repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
    return;
  }

  // A card left the board: a tracker duplicate merged into a person's card.
  if (eventName === "task_remove") {
    if (typeof payload.task_id === "string" && payload.task_id) {
      stageOrApplyRoomEventCursor(roomIdentifier, eventCursor !== null, eventCursor);
      emitRoomStreamEvent({ type: "task_remove", roomIdentifier: eventRoomIdentifier, taskId: payload.task_id });
      publishRoomStreamPointer({ roomIds: pointerRoomIds(roomIdentifier, eventRoomIdentifier), resource: "tasks" });
    } else repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
    return;
  }

  if (eventName === "room_sync") {
    handleRoomSyncFrame(roomIdentifier, eventRoomIdentifier, payload, eventCursor);
    return;
  }

  if (eventName === "github_event") {
    const event = mapGitHubRoomEventPayload(payload);
    if (event) {
      stageOrApplyRoomEventCursor(roomIdentifier, eventCursor !== null, eventCursor);
      emitRoomStreamEvent({
        type: "github_event",
        roomIdentifier: eventRoomIdentifier,
        event,
      });
    } else repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
    return;
  }

  if (eventName === "artifact_update") {
    const artifact = mapRoomArtifactPayload(
      payload.artifact && typeof payload.artifact === "object"
        ? payload.artifact as Parameters<typeof mapRoomArtifactPayload>[0]
        : null,
    );
    const artifactIdentityKey = typeof payload.artifact_identity_key === "string"
      ? payload.artifact_identity_key
      : artifact?.identityKey ?? null;
    if (!artifact && !artifactIdentityKey) {
      repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
      return;
    }
    stageOrApplyRoomEventCursor(roomIdentifier, eventCursor !== null, eventCursor);
    emitRoomStreamEvent({
      type: "artifact_update",
      roomIdentifier: eventRoomIdentifier,
      artifactIdentityKey,
      artifact,
    });
    return;
  }

  if (eventName === "reasoning_update") {
    const session = payload.session;
    if (
      session &&
      typeof session === "object" &&
      typeof (session as { id?: unknown }).id === "string"
    ) {
      stageOrApplyRoomEventCursor(roomIdentifier, eventCursor !== null, eventCursor);
      emitRoomStreamEvent({
        type: "reasoning_update",
        roomIdentifier: eventRoomIdentifier,
        session: mapDesktopReasoningSessionPayload(
          session as Parameters<typeof mapDesktopReasoningSessionPayload>[0],
        ),
      });
    } else repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
    return;
  }

  if (eventName === "reasoning_remove") {
    const sessionId =
      typeof payload.session_id === "string"
        ? payload.session_id
        : typeof payload.id === "string"
          ? payload.id
          : null;
    if (sessionId) {
      stageOrApplyRoomEventCursor(roomIdentifier, eventCursor !== null, eventCursor);
      emitRoomStreamEvent({
        type: "reasoning_remove",
        roomIdentifier: eventRoomIdentifier,
        sessionId,
      });
    } else repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
    return;
  }

  if (eventName === "live_activity_update" || eventName === "live_activity_remove") {
    const session = eventName === "live_activity_update" && payload.session && typeof payload.session === "object"
      ? mapDesktopReasoningSessionPayload(payload.session as Parameters<typeof mapDesktopReasoningSessionPayload>[0])
      : null;
    const sessionId = typeof payload.session_id === "string" ? payload.session_id : null;
    if (session?.id && session.kind === "live") {
      stageOrApplyRoomEventCursor(roomIdentifier, eventCursor !== null, eventCursor);
      emitRoomStreamEvent({ type: "live_activity_update", roomIdentifier: eventRoomIdentifier, session });
    } else if (eventName === "live_activity_remove" && sessionId) {
      stageOrApplyRoomEventCursor(roomIdentifier, eventCursor !== null, eventCursor);
      emitRoomStreamEvent({ type: "live_activity_remove", roomIdentifier: eventRoomIdentifier, sessionId });
    } else repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
    return;
  }

  if (eventName === "rental_activity") {
    const activity = readStreamActivity(payload);
    if (activity) {
      stageOrApplyRoomEventCursor(roomIdentifier, eventCursor !== null, eventCursor);
      emitRoomStreamEvent({
        type: "rental_activity",
        roomIdentifier: eventRoomIdentifier,
        activity,
      });
    } else repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
    return;
  }

  if (eventName === "rental_patch") {
    const activity = readStreamActivity(payload);
    if (!activity) {
      repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
      return;
    }
    stageOrApplyRoomEventCursor(roomIdentifier, eventCursor !== null, eventCursor);
    emitRoomStreamEvent({
      type: "rental_patch",
      roomIdentifier: eventRoomIdentifier,
      activity,
      patchId: readPatchIdFromActivityPayload(activity?.payload ?? null),
    });
    return;
  }

  if (eventName === "rental_usage") {
    const activity = readStreamActivity(payload);
    if (!activity) {
      repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
      return;
    }
    stageOrApplyRoomEventCursor(roomIdentifier, eventCursor !== null, eventCursor);
    emitRoomStreamEvent({
      type: "rental_usage",
      roomIdentifier: eventRoomIdentifier,
      activity,
      sessionId: activity?.sessionId || null,
    });
    return;
  }

  if (eventName === "session_disconnect") {
    stageOrApplyRoomEventCursor(roomIdentifier, eventCursor !== null, eventCursor);
    emitRoomStreamEvent({
      type: "session_disconnect",
      roomIdentifier: eventRoomIdentifier,
      message: "Room stream disconnected.",
    });
    return;
  }

  if (eventName === "message_info_updated") {
    if (
      payload.message_ids !== null && (
        !Array.isArray(payload.message_ids)
        || payload.message_ids.some((messageId) => typeof messageId !== "string" || !messageId)
      )
    ) {
      repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
      return;
    }
    // Null is the server's concealment-safe room invalidation; arrays keep
    // their existing compatibility. Both advance the broker cursor and tell the
    // renderer to re-read the receipts it shows, never a full room repair.
    // Malformed typed frames still fail closed.
    stageOrApplyRoomEventCursor(roomIdentifier, eventCursor !== null, eventCursor);
    emitRoomStreamEvent({ type: "resource_invalidation", roomIdentifier: eventRoomIdentifier, resource: "message_info" });
    return;
  }

  if (eventName === "resource_invalidation_v1") {
    const keys = Object.keys(payload).sort();
    const payloadRoomIdentifier = payload.room_id;
    const resource = payload.resource;
    if (
      keys.length !== 2
      || keys[0] !== "resource"
      || keys[1] !== "room_id"
      || !isValidStreamRoomIdentifier(payloadRoomIdentifier)
      || typeof resource !== "string"
      || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(resource)
      || payloadRoomIdentifier !== (
        activeRoomStream?.roomIdentifier === roomIdentifier
          ? activeRoomStream.canonicalRoomIdentifier ?? roomIdentifier
          : roomIdentifier
      )
    ) {
      repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
      return;
    }
    stageOrApplyRoomEventCursor(roomIdentifier, eventCursor !== null, eventCursor);
    publishRoomStreamPointer({ roomIds: pointerRoomIds(roomIdentifier, payloadRoomIdentifier), resource });
    if (resource === "agent_work" || resource === "wake_rules" || resource === "message_reactions" || resource === "message_pins" || resource === "pages") {
      emitRoomStreamEvent({
        type: "resource_invalidation",
        roomIdentifier: payloadRoomIdentifier,
        resource,
      });
    } else if (resource === "execution_delegation") {
      void Promise.resolve(executionDelegationInvalidationHandler(payloadRoomIdentifier)).catch((error) => {
        console.warn(`Execution delegation invalidation failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return;
  }

  if (eventName === ROOM_JOIN_REQUEST_EVENT) {
    // The server sends this to room admins only; it carries the request itself.
    const parsed = parseRoomJoinRequestEvent(payload);
    const canonical = activeRoomStream?.roomIdentifier === roomIdentifier
      ? activeRoomStream.canonicalRoomIdentifier ?? roomIdentifier
      : roomIdentifier;
    if (!parsed || parsed.room_id !== canonical) {
      repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
      return;
    }
    stageOrApplyRoomEventCursor(roomIdentifier, eventCursor !== null, eventCursor);
    emitRoomStreamEvent({ type: "join_request", roomIdentifier: eventRoomIdentifier, event: parsed });
    return;
  }

  if (eventName === "message") {
    const messageId = typeof payload.id === "string" ? payload.id : null;
    if (!messageId) {
      repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
      return;
    }
    stageOrApplyRoomEventCursor(roomIdentifier, eventCursor !== null, eventCursor);
    if (
      activeRoomStream?.roomIdentifier === roomIdentifier &&
      messageId
    ) {
      activeRoomStream.lastMessageId = messageId;
    }
    emitRoomStreamEvent({
      type: "message",
      live: true,
      roomIdentifier: eventRoomIdentifier,
      message: mapCloudRoomMessagePayload(
        payload as Parameters<typeof mapRoomMessagePayload>[0],
      ),
    });
    return;
  }
  // Newer servers may publish event types this client does not render. A
  // bounded, well-formed unknown event is a no-op, not evidence of a gap.
  const bytes = Buffer.byteLength(eventName) + Buffer.byteLength(data)
    + (eventCursor ? Buffer.byteLength(eventCursor) : 0);
  if (bytes > MAX_NATIVE_SSE_FRAME_BYTES) {
    repairMalformedRoomStreamFrame(roomIdentifier, eventCursor);
    return;
  }
  stageOrApplyRoomEventCursor(roomIdentifier, eventCursor !== null, eventCursor);
}
