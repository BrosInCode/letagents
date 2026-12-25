/** What it means when the server refuses a room: which answers end the stream, and how it ends. */
import { roomAccessRefusal } from "../../../../../shared/room-membership.mjs";
import { forgetJoinedRoomInfo } from "../rooms/room-info.js";
import { isCurrentRoomStream, stopActiveRoomStream, type RoomStream } from "./active-stream.js";
import { emitRoomStreamEvent } from "./events.js";

/**
 * A 403 that a retry cannot fix: the account is not a member, has no role on
 * the repository, or the room is on a host that is not GitHub. Only these
 * codes stop the stream; any other failure keeps the usual reconnect.
 */
export class RoomStreamAccessRefusedError extends Error {
  constructor(readonly httpStatus: number, readonly code: string) {
    super(`Room stream refused with HTTP ${httpStatus} (${code}).`);
    this.name = "RoomStreamAccessRefusedError";
  }
}

/**
 * A 503 because GitHub gave no answer to the repository role check. It is not
 * a refusal: the stream keeps trying, but waits as long as the server asks.
 */
export class RoomStreamRetryLaterError extends Error {
  constructor(readonly retryMs: number) {
    super("GitHub did not answer the repository access check.");
    this.name = "RoomStreamRetryLaterError";
  }
}

const REPO_ACCESS_RETRY_DEFAULT_MS = 30_000;

function retryAfterMs(response: Response): number {
  const seconds = Number(response.headers.get("retry-after"));
  if (!Number.isFinite(seconds) || seconds <= 0) return REPO_ACCESS_RETRY_DEFAULT_MS;
  return Math.min(Math.max(seconds * 1000, 5_000), 5 * 60_000);
}

export async function readRoomStreamRefusal(
  response: Response,
): Promise<RoomStreamAccessRefusedError | RoomStreamRetryLaterError | null> {
  if (![403, 404, 410, 503].includes(response.status)) return null;
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    return null;
  }
  const code = body && typeof body === "object" ? (body as { code?: unknown }).code : null;
  if (code === "ROOM_DELETED" || code === "ROOM_NOT_FOUND") return new RoomStreamAccessRefusedError(response.status, code);
  if (response.status === 503) {
    return code === "REPO_ACCESS_UNAVAILABLE" ? new RoomStreamRetryLaterError(retryAfterMs(response)) : null;
  }
  const refusal = roomAccessRefusal(body);
  if (refusal === "membership_required") return new RoomStreamAccessRefusedError(403, "ROOM_MEMBERSHIP_REQUIRED");
  if (refusal === "repo_collaborator_required") return new RoomStreamAccessRefusedError(403, "REPO_COLLABORATOR_REQUIRED");
  if (code === "UNSUPPORTED_REPO_PROVIDER") return new RoomStreamAccessRefusedError(403, code);
  return null;
}

/** Stop for good and tell the app, which checks the room again; it starts a new stream when access returns. */
export function refuseRoomStream(
  stream: RoomStream,
  refusal: RoomStreamAccessRefusedError,
): void {
  if (!isCurrentRoomStream(stream)) return;
  stopActiveRoomStream(stream.roomIdentifier);
  // The app checks the room next; a remembered join must not answer for the server.
  forgetJoinedRoomInfo(stream.roomIdentifier);
  forgetJoinedRoomInfo(stream.canonicalRoomIdentifier);
  emitRoomStreamEvent({
    type: "access_refused",
    roomIdentifier: stream.roomIdentifier,
    code: refusal.code,
    httpStatus: refusal.httpStatus,
  });
}
