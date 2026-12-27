/** The requests that read a room's messages from the server and send them to the renderer. */
import { apiUrl, roomMessageHistoryPageSize } from "#provider-runtime/paths.js";
import type { DesktopRoomMessage } from "../../ipc-types.js";
import { readStoredAuth } from "../auth.js";
import { DESKTOP_USER_AGENT } from "../client-identity.js";
import { mapCloudRoomMessagePayload, mapRoomMessagePayload } from "../rooms.js";
import { readRoomStreamRefusal } from "./access-refusal.js";
import { isCurrentRoomStream, type RoomStream } from "./active-stream.js";
import { emitRoomStreamEvent } from "./events.js";

export const MAX_CATCH_UP_BYTES_PER_PASS = 2 * 1024 * 1024;

// Perform a single `GET /messages/poll` request and emit whatever messages it
// returns, advancing the cursor. Shared by the fallback long-poll loop
// (`timeoutMs = 25_000`, one request per iteration) and the SSE-open catch-up
// (`timeoutMs = 0`, a single non-blocking gap-fill). Cursor advancement and the
// dedupe decision are identical in both callers so the two transports stay
// interchangeable.
export async function fetchRoomMessagePollPage(
  stream: RoomStream,
  after: string | null,
  timeoutMs: number,
  signal: AbortSignal,
  options: { emitToRenderer?: boolean; batchRenderer?: boolean } = {},
): Promise<{
  hasMore: boolean;
  lastMessageId: string | null;
  messageCount: number;
  serializedBytes: number;
}> {
  const storedAuth = await readStoredAuth();
  const requestHeaders = new Headers({
    Accept: "application/json",
    "User-Agent": DESKTOP_USER_AGENT,
  });
  if (storedAuth.token) {
    requestHeaders.set("Authorization", `Bearer ${storedAuth.token}`);
  }
  const params = new URLSearchParams({
    limit: String(roomMessageHistoryPageSize),
    timeout: String(timeoutMs),
  });
  if (after) params.set("after", after);
  const response = await fetch(
    `${apiUrl}/rooms/${encodeURIComponent(stream.roomIdentifier)}/messages/poll?${params.toString()}`,
    { headers: requestHeaders, signal },
  );
  if (!response.ok) {
    throw await readRoomStreamRefusal(response)
      ?? new Error(`Room poll failed with HTTP ${response.status}.`);
  }
  const page = (await response.json()) as {
    room_id?: string;
    messages?: Parameters<typeof mapRoomMessagePayload>[0][];
    has_more?: boolean;
  };
  if (!isCurrentRoomStream(stream)) {
    return {
      hasMore: false,
      lastMessageId: stream.lastMessageId,
      messageCount: 0,
      serializedBytes: 0,
    };
  }
  let messageCount = 0;
  let serializedBytes = 0;
  const rendererMessages: DesktopRoomMessage[] = [];
  for (const rawMessage of page.messages || []) {
    if (!isCurrentRoomStream(stream)) {
      return { hasMore: false, lastMessageId: stream.lastMessageId, messageCount, serializedBytes };
    }
    if (typeof rawMessage.id === "string") {
      stream.lastMessageId = rawMessage.id;
    }
    const roomIdentifier = page.room_id || stream.roomIdentifier;
    const message = mapCloudRoomMessagePayload(rawMessage);
    messageCount += 1;
    try {
      serializedBytes += Buffer.byteLength(JSON.stringify(rawMessage));
    } catch {
      serializedBytes = MAX_CATCH_UP_BYTES_PER_PASS + 1;
    }
    if (options.emitToRenderer === false) continue;
    if (options.batchRenderer) {
      rendererMessages.push(message);
      continue;
    }
    emitRoomStreamEvent({
      type: "message",
      roomIdentifier,
      message,
    });
  }
  if (rendererMessages.length > 0) {
    emitRoomStreamEvent({
      type: "message_batch",
      roomIdentifier: page.room_id || stream.roomIdentifier,
      messages: rendererMessages,
    });
  }
  return {
    hasMore: page.has_more === true,
    lastMessageId: stream.lastMessageId,
    messageCount,
    serializedBytes,
  };
}

export async function fetchLatestRoomMessagePage(
  stream: RoomStream,
  signal: AbortSignal,
): Promise<void> {
  const storedAuth = await readStoredAuth();
  const headers = new Headers({ Accept: "application/json", "User-Agent": DESKTOP_USER_AGENT });
  if (storedAuth.token) headers.set("Authorization", `Bearer ${storedAuth.token}`);
  const response = await fetch(
    `${apiUrl}/rooms/${encodeURIComponent(stream.roomIdentifier)}/messages?limit=${roomMessageHistoryPageSize}&before=latest`,
    { headers, signal },
  );
  if (!response.ok) {
    throw await readRoomStreamRefusal(response)
      ?? new Error(`Room latest-page fetch failed with HTTP ${response.status}.`);
  }
  const page = await response.json() as { room_id?: string; messages?: Parameters<typeof mapRoomMessagePayload>[0][] };
  for (const rawMessage of page.messages || []) {
    if (!isCurrentRoomStream(stream)) return;
    if (typeof rawMessage.id === "string") stream.lastMessageId = rawMessage.id;
    const roomIdentifier = page.room_id || stream.roomIdentifier;
    emitRoomStreamEvent({ type: "message", roomIdentifier, message: mapCloudRoomMessagePayload(rawMessage) });
  }
}

export async function emitLatestRoomMessageWindow(
  stream: RoomStream,
): Promise<void> {
  const storedAuth = await readStoredAuth();
  const headers = new Headers({ Accept: "application/json", "User-Agent": DESKTOP_USER_AGENT });
  if (storedAuth.token) headers.set("Authorization", `Bearer ${storedAuth.token}`);
  const response = await fetch(
    `${apiUrl}/rooms/${encodeURIComponent(stream.roomIdentifier)}/messages?limit=${roomMessageHistoryPageSize}&before=latest`,
    { headers, signal: stream.abortController.signal },
  );
  if (!response.ok) {
    throw await readRoomStreamRefusal(response)
      ?? new Error(`Room latest-window fetch failed with HTTP ${response.status}.`);
  }
  const page = await response.json() as {
    room_id?: string;
    messages?: Parameters<typeof mapRoomMessagePayload>[0][];
  };
  if (!isCurrentRoomStream(stream)) return;
  emitRoomStreamEvent({
    type: "message_window",
    roomIdentifier: page.room_id || stream.roomIdentifier,
    messages: (page.messages || []).map(mapRoomMessagePayload),
  });
}
