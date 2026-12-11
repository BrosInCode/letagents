import { publishLocalBoardPlanning } from "./board-planning.js";
import type { RoomGif, RoomExpressionsSetting } from "../../../../../shared/room-expressions.mjs";
import type {
  DesktopLocalChatSyncResult,
  DesktopMessageInfo,
  DesktopMessageNoWake,
  DesktopMessageReceipt,
  DesktopMessageRerouteResult,
  DesktopRoomMessage,
  DesktopTaskSummary,
  DesktopRoomLatestMessage,
  DesktopRoomMessagesPage,
  DesktopRoomThreadInboxFilter,
  DesktopRoomThreadInboxPage,
  DesktopRoomThreadPage,
  DesktopRoomThreadReadResult,
  DesktopSendRoomMessageResult,
} from "../../ipc-types.js";
import { parsePositivePgIntegerScopedId } from "../../../../../shared/message-contracts.mjs";
import { agentApiFetch, apiFetch, DesktopApiError, readStoredAuth } from "../auth.js";
import {
  loadLocalStagedAttachments,
  releaseLocalStagedAttachments,
  publishLocalAttachmentPayload,
} from "../attachments.js";
import {
  consumeUnsavedCloudFallbackScope,
  resolveCloudSafeRoomStorageMode,
  resolveOutboxScopeForSend,
} from "./outbox-store.js";
import {
  addLocalChatMessage,
  getLocalChatMessageByClientId,
  claimUnsyncedLocalChatMessages,
  getLatestLocalChatMessages,
  getLocalChatMessages,
  getLocalChatMessagesBefore,
  getLocalChatMessagesAround,
  getLocalMessageThread,
  getLocalMessageThreads,
  getSyncedCloudMessageId,
  markLocalMessageThreadRead,
  markLocalChatMessageSynced,
} from "./messages/local-store.js";
import {
  readChatStorageSettings,
  setChatStorageMode,
  setRoomStorageMode,
} from "../chat-storage/settings.js";
import {
  assertLocalRoomPublishable,
  claimLocalTasksForPublish,
  cloudRoomIdentifierForStorage,
  getLocalRoom,
  getLocalRoomByCloudRoom,
  getLocalTaskCloudId,
  localRoomIdentifierForStorage,
  linkLocalRoomToCloud,
  markLocalTaskSynced,
  rememberLocalTaskCloudId,
  releaseLocalTaskPublishClaim,
  resolveLocalAwareRoomStorageMode,
} from "./local-store.js";
import { roomMessageHistoryPageSize } from "#provider-runtime/paths.js";
import { desktopSmokeRoomSnapshot, isDesktopSmokeCheck } from "../smoke.js";
import {
  mapCloudRoomMessagePayload,
  mapRoomMessagePayload,
  mapRoomMessageThreadSummary,
  type RoomMessagePayload,
} from "./messages/mappers.js";
import { resolveLocalThreadReaderKey } from "./messages/thread-reader.js";
import {
  getStoredAgentSession,
  type StoredAgentSessionState,
} from "../agents/state.js";
import { activeGitHubRoomIdentifier, resolveRoomIdentifierFromPath } from "../../repo-status.js";
import { canonicalProjectRoomIdentifier, findProjectBinding } from "../../project-bindings.js";
import { bindProjectRoot, listProjectBindings } from "../project-bindings-store.js";
import { getJoinedRoomInfo, mapDesktopRoomInfoPayload, roomInfoCacheKey } from "./room-info.js";

export { mapCloudRoomMessagePayload, mapRoomMessagePayload, type RoomMessagePayload };



type RoomThreadInboxPayload = {
  threads: Array<{
    root: RoomMessagePayload;
    summary: NonNullable<RoomMessagePayload["thread"]>;
  }>;
  has_more: boolean;
  unread_thread_count: number;
};

export const DESKTOP_SEND_REFUSAL_PREFIX = "precommit_refusal:";

function preCommitRefusalError(message: string): Error {
  return new Error(`${DESKTOP_SEND_REFUSAL_PREFIX} ${message}`);
}

function isDefiniteCloudRefusal(error: unknown): error is DesktopApiError {
  return (
    error instanceof DesktopApiError
    && error.status >= 400
    && error.status < 500
    && error.status !== 408
    && error.status !== 429
  );
}

export async function sendDesktopRoomMessage(
  roomIdentifier: string,
  text: string,
  replyTo?: string | null,
  attachments: Array<{ upload_id: string }> = [],
  threadRootId?: string | null,
  clientMessageId?: string | null,
  messageNamespace?: string | null,
  gif?: RoomGif | null,
): Promise<DesktopSendRoomMessageResult> {
  const trimmedRoomIdentifier = roomIdentifier.trim();
  const trimmedText = text.trim();
  const clientId = clientMessageId?.trim() || null;
  if (clientId && !/^desktop-send:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientId)) {
    throw preCommitRefusalError("Invalid outgoing message identity.");
  }
  if (!trimmedRoomIdentifier) {
    throw preCommitRefusalError("Choose a room before sending a message.");
  }
  if (!trimmedText && !gif && attachments.length === 0) {
    throw preCommitRefusalError("Write a message before sending.");
  }

  const storedAuth = await readStoredAuth();
  const sender =
    storedAuth.account?.displayName || storedAuth.account?.login || "Desktop";
  const storage = await resolveCloudSafeRoomStorageMode(trimmedRoomIdentifier);
  if (messageNamespace && messageNamespace !== [trimmedRoomIdentifier, storage.effectiveMode, storage.localRoom?.roomIdentifier || "cloud"].join(":")) {
    throw preCommitRefusalError("This message belongs to a different room storage mode. Switch back to its original mode before retrying.");
  }
  const normalizedAttachments = attachments.map((attachment) => ({ upload_id: attachment.upload_id }));
  const readerKey = await resolveLocalThreadReaderKey(storedAuth);
  if (clientId) {
    const persisted = await resolveOutboxScopeForSend(clientId);
    if (persisted) {
      if (persisted.accountScope !== readerKey) {
        throw preCommitRefusalError("This message belongs to a different account. Switch back to its original account before retrying.");
      }
      if (persisted.roomIdentifier !== trimmedRoomIdentifier) {
        throw preCommitRefusalError("This message belongs to a different room.");
      }
      if (persisted.storageMode !== storage.effectiveMode) {
        throw preCommitRefusalError("This message belongs to a different room storage mode. Switch back to its original mode before retrying.");
      }
      if ((persisted.threadRootId || null) !== (threadRootId || null) || (persisted.replyTo || null) !== (replyTo || null)) {
        throw preCommitRefusalError("This message belongs to a different thread.");
      }
    }
  }
  if (storage.effectiveMode === "local") {
    if (gif) throw preCommitRefusalError("GIFs require a cloud room.");
    const localRoomIdentifier = localRoomIdentifierForStorage(
      storage,
      trimmedRoomIdentifier,
    );
    const existing = clientId ? await getLocalChatMessageByClientId(localRoomIdentifier, clientId, { readerKey }) : null;
    if (existing) {
      if (existing.sender !== sender || existing.source !== "browser" || existing.text !== trimmedText || (existing.thread_reply_to_id || null) !== (replyTo || null)
        || (threadRootId ? existing.thread_root_id !== threadRootId : existing.thread_root_id !== existing.id)
        || existing.attachments?.map(item => item.id).sort().join("|") !== normalizedAttachments.map(item => item.upload_id).sort().join("|")) {
        throw preCommitRefusalError("Outgoing message identity was reused with different content.");
      }
      await releaseLocalStagedAttachments(localRoomIdentifier, normalizedAttachments);
      return { message: mapRoomMessagePayload(existing) };
    }
    let localAttachments;
    try {
      localAttachments = await loadLocalStagedAttachments(
        localRoomIdentifier,
        normalizedAttachments,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : "One or more local attachments are no longer available.";
      if (msg.includes("no longer available")) {
        throw preCommitRefusalError(msg);
      }
      throw error;
    }
    const message = await addLocalChatMessage(localRoomIdentifier, {
      sender,
      text: trimmedText,
      reply_to: replyTo || null,
      thread_root_id: threadRootId || null,
      source: "browser",
      sender_profile: storedAuth.account?.login ? { login: storedAuth.account.login, avatar_url: storedAuth.account.avatarUrl || null } : null,
      attachments: localAttachments,
      readerKey,
      idempotency_key: clientId,
    });
    await releaseLocalStagedAttachments(localRoomIdentifier, normalizedAttachments);
    return {
      message: mapRoomMessagePayload(message),
    };
  }

  const cloudRoomIdentifier = cloudRoomIdentifierForStorage(
    storage,
    trimmedRoomIdentifier,
  );
  let message: RoomMessagePayload;
  try {
    message = await apiFetch<RoomMessagePayload>(
      `/rooms/${encodeURIComponent(cloudRoomIdentifier)}/messages`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sender,
          text: trimmedText,
          ...(gif ? { gif } : {}),
          reply_to: replyTo || null,
          thread_root_id: threadRootId || null,
          attachments: normalizedAttachments,
          ...(clientId ? { client_message_id: clientId } : {}),
        }),
      },
    );
  } catch (error) {
    if (isDefiniteCloudRefusal(error)) {
      const codePrefix = error.payload?.code ? `${error.payload.code}: ` : "";
      const detail = error.message.startsWith(codePrefix) ? error.message : `${codePrefix}${error.message}`;
      throw preCommitRefusalError(detail);
    }
    throw error;
  }

  consumeUnsavedCloudFallbackScope(clientId);
  return {
    message: mapCloudRoomMessagePayload(message),
  };
}

export async function getDesktopRoomThread(
  roomIdentifier: string,
  threadRootId: string,
  beforeMessageId?: string | null,
  limit = roomMessageHistoryPageSize,
): Promise<DesktopRoomThreadPage> {
  const trimmedRoomIdentifier = roomIdentifier.trim();
  const trimmedThreadRootId = threadRootId.trim();
  const trimmedBeforeMessageId = beforeMessageId?.trim() || null;
  if (!trimmedRoomIdentifier || !trimmedThreadRootId) {
    throw new Error("Choose a thread before opening it.");
  }

  const storage = await resolveLocalAwareRoomStorageMode(trimmedRoomIdentifier);
  if (storage.effectiveMode === "local") {
    const localRoomIdentifier = localRoomIdentifierForStorage(
      storage,
      trimmedRoomIdentifier,
    );
    const page = await getLocalMessageThread(localRoomIdentifier, trimmedThreadRootId, {
      before: trimmedBeforeMessageId,
      limit,
      readerKey: await resolveLocalThreadReaderKey(),
    });
    if (!page) {
      throw new Error("Thread not found.");
    }
    return {
      root: mapRoomMessagePayload(page.root),
      replies: page.replies.map(mapRoomMessagePayload),
      summary: mapRoomMessageThreadSummary(page.summary),
      hasOlder: page.has_older,
    };
  }

  const cloudRoomIdentifier = cloudRoomIdentifierForStorage(
    storage,
    trimmedRoomIdentifier,
  );
  const params = new URLSearchParams({ limit: String(limit) });
  if (trimmedBeforeMessageId) params.set("before", trimmedBeforeMessageId);
  const page = await apiFetch<{
    root: RoomMessagePayload;
    replies?: RoomMessagePayload[];
    summary?: RoomMessagePayload["thread"];
    has_older?: boolean;
  }>(
    `/rooms/${encodeURIComponent(cloudRoomIdentifier)}/messages/${encodeURIComponent(trimmedThreadRootId)}/thread?${params.toString()}`,
  ).catch(error => {
    if (error instanceof DesktopApiError && error.status === 404) throw new Error("Thread not found.");
    throw error;
  });
  const summary = mapRoomMessageThreadSummary(
    page.summary ?? page.root.thread ?? null,
  );
  if (!summary) {
    throw new Error("Thread not found.");
  }
  const root = mapRoomMessagePayload(page.root);
  return {
    root,
    replies: (page.replies || []).map(mapRoomMessagePayload),
    summary,
    hasOlder: Boolean(page.has_older),
  };
}

export async function getDesktopRoomThreads(
  roomIdentifier: string,
  filter: DesktopRoomThreadInboxFilter = "all",
  beforeMessageId?: string | null,
  limit = roomMessageHistoryPageSize,
): Promise<DesktopRoomThreadInboxPage> {
  const trimmedRoomIdentifier = typeof roomIdentifier === "string" ? roomIdentifier.trim() : "";
  const trimmedBeforeMessageId = typeof beforeMessageId === "string" ? beforeMessageId.trim() || null : null;
  if (!trimmedRoomIdentifier) {
    throw new Error("Choose a room before opening the inbox.");
  }
  if (beforeMessageId !== undefined && beforeMessageId !== null && typeof beforeMessageId !== "string") {
    throw new Error("Thread inbox cursor must be a message id.");
  }
  if (trimmedBeforeMessageId && !parsePositivePgIntegerScopedId(trimmedBeforeMessageId, "msg")) {
    throw new Error("Thread inbox cursor must be a message id.");
  }
  if (filter !== "all" && filter !== "unread") {
    throw new Error("Thread inbox filter must be all or unread.");
  }
  const normalizedLimit = normalizeThreadInboxLimit(limit);

  const storage = await resolveLocalAwareRoomStorageMode(trimmedRoomIdentifier);
  if (storage.effectiveMode === "local") {
    const localRoomIdentifier = localRoomIdentifierForStorage(
      storage,
      trimmedRoomIdentifier,
    );
    const page = await getLocalMessageThreads(localRoomIdentifier, {
      filter,
      before: trimmedBeforeMessageId,
      limit: normalizedLimit,
      readerKey: await resolveLocalThreadReaderKey(),
    });
    return {
      threads: page.threads.map((item) => ({
        root: mapRoomMessagePayload(item.root),
        summary: mapRoomMessageThreadSummary(item.summary),
      })),
      hasMore: page.has_more,
      unreadThreadCount: page.unread_thread_count,
    };
  }

  const cloudRoomIdentifier = cloudRoomIdentifierForStorage(
    storage,
    trimmedRoomIdentifier,
  );
  const params = new URLSearchParams({
    filter,
    limit: String(normalizedLimit),
  });
  if (trimmedBeforeMessageId) params.set("before", trimmedBeforeMessageId);
  try {
    const page = await apiFetch<RoomThreadInboxPayload>(
      `/rooms/${encodeURIComponent(cloudRoomIdentifier)}/messages/threads?${params.toString()}`,
      );
    return mapThreadInboxPayload(page);
  } catch (error) {
    if (isMissingThreadRouteError(error)) {
      return emptyThreadInboxPage();
    }
    throw error;
  }
}

/**
 * A bare 404 (no machine-readable `code`) means an older server that does not
 * expose the thread-inbox route yet — treat that as "no thread inbox" and
 * render an empty inbox. A 404 that carries a code (e.g. ROOM_NOT_FOUND) is a
 * real error about a specific room and must surface rather than be masked as an
 * empty inbox, along with every non-404 error (auth, 5xx, malformed).
 */
export function isMissingThreadRouteError(error: unknown): boolean {
  return (
    error instanceof DesktopApiError &&
    error.status === 404 &&
    !error.payload?.code
  );
}

function emptyThreadInboxPage(): DesktopRoomThreadInboxPage {
  return { threads: [], hasMore: false, unreadThreadCount: 0 };
}

function normalizeThreadInboxLimit(limit: unknown): number {
  if (limit === null || limit === undefined) return roomMessageHistoryPageSize;
  const parsed = Number(limit);
  if (!Number.isFinite(parsed)) return roomMessageHistoryPageSize;
  return Math.max(1, Math.min(500, Math.floor(parsed)));
}

function mapThreadInboxPayload(page: RoomThreadInboxPayload): DesktopRoomThreadInboxPage {
  if (!Array.isArray(page.threads)) {
    throw new Error("Thread inbox response is missing threads.");
  }
  const unreadThreadCount = Number(page.unread_thread_count);
  if (!Number.isFinite(unreadThreadCount)) {
    throw new Error("Thread inbox response is missing unread count.");
  }
  return {
    threads: page.threads.map((item) => {
      if (!item?.root || !item.summary) {
        throw new Error("Thread inbox response included an incomplete thread.");
      }
      return {
        root: mapRoomMessagePayload(item.root),
        summary: mapRoomMessageThreadSummary(item.summary),
      };
    }),
    hasMore: Boolean(page.has_more),
    unreadThreadCount,
  };
}

export async function markDesktopRoomThreadRead(
  roomIdentifier: string,
  threadRootId: string,
  messageId?: string | null,
): Promise<DesktopRoomThreadReadResult> {
  const trimmedRoomIdentifier = roomIdentifier.trim();
  const trimmedThreadRootId = threadRootId.trim();
  const trimmedMessageId = messageId?.trim() || null;
  if (!trimmedRoomIdentifier || !trimmedThreadRootId) {
    throw new Error("Choose a thread before marking it read.");
  }

  const storage = await resolveLocalAwareRoomStorageMode(trimmedRoomIdentifier);
  if (storage.effectiveMode === "local") {
    const localRoomIdentifier = localRoomIdentifierForStorage(
      storage,
      trimmedRoomIdentifier,
    );
    const summary = await markLocalMessageThreadRead(
      localRoomIdentifier,
      trimmedThreadRootId,
      trimmedMessageId,
      { readerKey: await resolveLocalThreadReaderKey() },
    );
    if (!summary) {
      throw new Error("Thread not found.");
    }
    return {
      thread: mapRoomMessageThreadSummary(summary),
    };
  }

  const cloudRoomIdentifier = cloudRoomIdentifierForStorage(
    storage,
    trimmedRoomIdentifier,
  );
  const result = await apiFetch<{
    thread?: RoomMessagePayload["thread"];
  }>(
    `/rooms/${encodeURIComponent(cloudRoomIdentifier)}/messages/${encodeURIComponent(trimmedThreadRootId)}/thread/read`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",

      },
      body: JSON.stringify({ message_id: trimmedMessageId }),
    },
  );
  const mapped = mapRoomMessageThreadSummary(result.thread);
  if (!mapped) {
    throw new Error("Thread read state could not be updated.");
  }
  return { thread: mapped };
}

/** Forward pagination for unread counting, including threaded replies. */
export async function getDesktopRoomMessagesAfter(
  roomIdentifier: string,
  afterMessageId: string | null,
): Promise<{ messages: DesktopRoomMessage[]; hasMore: boolean }> {
  if (!roomIdentifier.trim() || (afterMessageId && !parsePositivePgIntegerScopedId(afterMessageId, "msg"))) {
    throw new Error("Invalid unread message cursor.");
  }
  if (isDesktopSmokeCheck()) return { messages: [], hasMore: false };
  const storage = await resolveLocalAwareRoomStorageMode(roomIdentifier);
  const page = storage.effectiveMode === "local"
    ? await getLocalChatMessages(localRoomIdentifierForStorage(storage, roomIdentifier), {
        after: afterMessageId || undefined,
        limit: 100,
        readerKey: await resolveLocalThreadReaderKey(),
      })
    : await apiFetch<{ messages: RoomMessagePayload[]; has_more: boolean }>(
        `/rooms/${encodeURIComponent(cloudRoomIdentifierForStorage(storage, roomIdentifier))}/messages?limit=100${afterMessageId ? `&after=${encodeURIComponent(afterMessageId)}` : ""}`,
      );
  return { messages: page.messages.map(mapRoomMessagePayload), hasMore: page.has_more };
}

export async function getDesktopRoomMessagesBefore(
  roomIdentifier: string,
  beforeMessageId: string,
  limit = roomMessageHistoryPageSize,
): Promise<DesktopRoomMessagesPage> {
  const trimmedRoomIdentifier = roomIdentifier.trim();
  const trimmedBeforeMessageId = beforeMessageId.trim();
  if (!trimmedRoomIdentifier || !trimmedBeforeMessageId) {
    return { messages: [], hasOlder: false };
  }

  if (isDesktopSmokeCheck()) {
    return { messages: [], hasOlder: false };
  }

  const storage = await resolveLocalAwareRoomStorageMode(trimmedRoomIdentifier);
  if (storage.effectiveMode === "local") {
    const localRoomIdentifier = localRoomIdentifierForStorage(
      storage,
      trimmedRoomIdentifier,
    );
    const page = await getLocalChatMessagesBefore(
      localRoomIdentifier,
      trimmedBeforeMessageId,
      { limit, readerKey: await resolveLocalThreadReaderKey() },
    );
    return {
      messages: page.messages.map(mapRoomMessagePayload),
      hasOlder: page.has_more,
    };
  }

  const cloudRoomIdentifier = cloudRoomIdentifierForStorage(
    storage,
    trimmedRoomIdentifier,
  );
  const page = await apiFetch<{
    messages?: RoomMessagePayload[];
    has_older?: boolean;
    has_more?: boolean;
  }>(
    `/rooms/${encodeURIComponent(cloudRoomIdentifier)}/messages?limit=${encodeURIComponent(String(limit))}&before=${encodeURIComponent(trimmedBeforeMessageId)}`,
  );

  return {
    messages: [...(page.messages || [])]
      .sort(
        (left, right) =>
          Date.parse(left.timestamp || "") - Date.parse(right.timestamp || ""),
      )
      .map(mapRoomMessagePayload),
    hasOlder: Boolean(page.has_older ?? page.has_more),
  };
}

export async function getDesktopRoomMessage(
  roomIdentifier: string,
  messageId: string,
): Promise<DesktopRoomMessage | null> {
  const trimmedRoomIdentifier = roomIdentifier.trim();
  const trimmedMessageId = messageId.trim();
  if (!trimmedRoomIdentifier || !parsePositivePgIntegerScopedId(trimmedMessageId, "msg")) return null;
  if (isDesktopSmokeCheck()) return null;

  const storage = await resolveLocalAwareRoomStorageMode(trimmedRoomIdentifier);
  if (storage.effectiveMode === "local") {
    const localRoomIdentifier = localRoomIdentifierForStorage(
      storage,
      trimmedRoomIdentifier,
    );
    const page = await getLocalChatMessagesAround(
      localRoomIdentifier,
      trimmedMessageId,
      { before: 0, after: 0 },
    );
    const message = page.messages.find((candidate) => candidate.id === trimmedMessageId);
    return message ? mapRoomMessagePayload(message) : null;
  }

  const cloudRoomIdentifier = cloudRoomIdentifierForStorage(
    storage,
    trimmedRoomIdentifier,
  );
  try {
    const response = await apiFetch<{ message?: RoomMessagePayload | null }>(
      `/rooms/${encodeURIComponent(cloudRoomIdentifier)}/messages/${encodeURIComponent(trimmedMessageId)}`,
    );
    return response.message ? mapRoomMessagePayload(response.message) : null;
  } catch (error) {
    if (error instanceof DesktopApiError && error.status === 404) {
      return null;
    }
    throw error;
  }
}

export async function getDesktopRoomLatestMessages(
  roomIdentifiers: string[],
): Promise<DesktopRoomLatestMessage[]> {
  if (isDesktopSmokeCheck()) {
    const snapshot = desktopSmokeRoomSnapshot();
    const latest = snapshot.messages.at(-1) || null;
    return roomIdentifiers.filter(Boolean).map((roomIdentifier) => ({
      roomIdentifier,
      latestMessageId: latest?.id || null,
      latestMessageAt: latest?.timestamp || null,
    }));
  }

  const identifiers = [
    ...new Set(
      roomIdentifiers
        .map((roomIdentifier) => roomIdentifier.trim())
        .filter(Boolean),
    ),
  ].slice(0, 100);
  if (!identifiers.length) return [];

  const results = await Promise.all(
    identifiers.map(async (roomIdentifier): Promise<DesktopRoomLatestMessage | null> => {
      try {
        const storage = await resolveLocalAwareRoomStorageMode(roomIdentifier);
        const localRoomIdentifier = localRoomIdentifierForStorage(
          storage,
          roomIdentifier,
        );
        const cloudRoomIdentifier = cloudRoomIdentifierForStorage(
          storage,
          roomIdentifier,
        );
        const page = storage.effectiveMode === "local"
          ? await getLatestLocalChatMessages(localRoomIdentifier, {
              limit: 1,
              readerKey: await resolveLocalThreadReaderKey(),
            })
          : await apiFetch<{
              messages?: RoomMessagePayload[];
            }>(
              `/rooms/${encodeURIComponent(cloudRoomIdentifier)}/messages?limit=1&before=latest`,
            );
        const latest = page.messages?.at(-1) || null;
        return {
          roomIdentifier,
          storageMode: storage.effectiveMode,
          latestMessageId: latest?.id || null,
          latestMessageAt: latest?.timestamp || null,
        };
      } catch {
        return null;
      }
    }),
  );

  return results.filter((result): result is DesktopRoomLatestMessage => Boolean(result));
}

export { readChatStorageSettings, setChatStorageMode, setRoomStorageMode };

export function resolveLocalCloudPublishAuthority(input: {
  source: string | null | undefined;
  publisherAgentKey: string | null;
  publisherSessionId: string | null;
  localControlAuthorized: boolean | null | undefined;
  cloudRoomIdentifier: string;
  publisherSession: {
    session_id: string;
    session_token?: string;
    agent_key?: string | null;
    room_id: string;
  } | null;
}): "worker" | "human" | null {
  if (
    input.source === "agent"
    && input.publisherSessionId
    && input.publisherAgentKey
    && input.publisherSession?.session_id === input.publisherSessionId
    && Boolean(input.publisherSession.session_token)
    && input.publisherSession.agent_key === input.publisherAgentKey
    && input.publisherSession.room_id === input.cloudRoomIdentifier
  ) {
    return "worker";
  }
  if (
    input.source === "browser"
    && input.localControlAuthorized === true
    && !input.publisherAgentKey
    && !input.publisherSessionId
  ) {
    return "human";
  }
  return null;
}

type CloudSyncWorkerSession = Pick<
  StoredAgentSessionState,
  "session_id" | "session_token" | "agent_key" | "room_id"
>;

async function registerLocalPublisherForCloudSync(
  cloudRoomIdentifier: string,
  localSession: StoredAgentSessionState,
  publisherAgentKey: string,
): Promise<CloudSyncWorkerSession> {
  if (
    localSession.session_kind !== "worker"
    || localSession.ended_at
    || localSession.agent_key !== publisherAgentKey
  ) {
    throw new Error("Local publisher session is no longer authoritative.");
  }
  const created = await agentApiFetch<{
    session_id?: string;
    session_token?: string;
    agent_key?: string | null;
    room_id?: string;
  }>(`/rooms/${encodeURIComponent(cloudRoomIdentifier)}/agent-sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      actor_key: publisherAgentKey,
      actor_label: localSession.actor_label || publisherAgentKey,
      display_name: localSession.display_name || localSession.actor_label || publisherAgentKey,
      ide_label: localSession.ide_label || "Agent",
      session_kind: "worker",
      runtime: localSession.runtime || "local-sync",
      repo_branch: localSession.repo_branch || null,
    }),
  });
  const sessionId = created.session_id?.trim() || "";
  const sessionToken = created.session_token?.trim() || "";
  if (
    !sessionId
    || !sessionToken
    || created.agent_key !== publisherAgentKey
    || created.room_id !== cloudRoomIdentifier
  ) {
    throw new Error("Cloud publisher registration returned mismatched authority.");
  }
  return {
    session_id: sessionId,
    session_token: sessionToken,
    agent_key: publisherAgentKey,
    room_id: cloudRoomIdentifier,
  };
}

async function disconnectCloudSyncWorkerSession(
  cloudRoomIdentifier: string,
  session: CloudSyncWorkerSession,
): Promise<void> {
  await agentApiFetch(
    `/rooms/${encodeURIComponent(cloudRoomIdentifier)}/agent-sessions/${encodeURIComponent(session.session_id)}/disconnect`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agent_session_id: session.session_id,
        agent_session_token: session.session_token,
      }),
    },
  );
}

export async function syncDesktopLocalChatRoom(
  roomIdentifier: string,
): Promise<DesktopLocalChatSyncResult> {
  const trimmedRoomIdentifier = roomIdentifier.trim();
  if (!trimmedRoomIdentifier) {
    throw new Error("Choose a room before syncing local chat.");
  }
  const localRoom = await getLocalRoom(trimmedRoomIdentifier)
    || await getLocalRoomByCloudRoom(trimmedRoomIdentifier);
  if (!localRoom) {
    throw new Error("Only local rooms can be published.");
  }
  const localRoomIdentifier = localRoom.roomIdentifier;
  const cloudRoomIdentifier = await ensureLocalRoomPublishTarget(
    localRoomIdentifier,
  );

  const localMessages = await claimUnsyncedLocalChatMessages(localRoomIdentifier);
  const cloudIdsByLocalId = new Map<string, string>();
  const cloudPublisherByLocalSessionId = new Map<string, CloudSyncWorkerSession>();
  let syncedCount = 0;
  let skippedCount = 0;

  try {
  for (const localMessage of localMessages) {
    const publisherSessionId = localMessage.agent_identity?.agent_session_id?.trim() || null;
    const publisherAgentKey = localMessage.agent_identity?.agent_key?.trim() || null;
    const publisherSession = publisherSessionId
      ? getStoredAgentSession(publisherSessionId)
      : null;
    let effectivePublisherSessionId = publisherSessionId;
    let effectivePublisherSession: CloudSyncWorkerSession | StoredAgentSessionState | null =
      publisherSession;
    if (
      localMessage.source === "agent"
      && publisherSessionId
      && publisherAgentKey
      && publisherSession?.room_id === localRoomIdentifier
      && publisherSession.agent_key === publisherAgentKey
      && publisherSession.session_kind === "worker"
      && !publisherSession.ended_at
    ) {
      let cloudPublisher = cloudPublisherByLocalSessionId.get(publisherSessionId);
      if (!cloudPublisher) {
        try {
          cloudPublisher = await registerLocalPublisherForCloudSync(
            cloudRoomIdentifier,
            publisherSession,
            publisherAgentKey,
          );
          cloudPublisherByLocalSessionId.set(publisherSessionId, cloudPublisher);
        } catch {
          skippedCount += 1;
          continue;
        }
      }
      effectivePublisherSession = cloudPublisher;
      effectivePublisherSessionId = cloudPublisher.session_id;
    }
    const publishAuthority = resolveLocalCloudPublishAuthority({
      source: localMessage.source,
      publisherAgentKey,
      publisherSessionId: effectivePublisherSessionId,
      localControlAuthorized: localMessage.local_control_authorized,
      cloudRoomIdentifier,
      publisherSession: effectivePublisherSession,
    });
    const publishAsWorker = publishAuthority === "worker";
    const publishAsHuman = publishAuthority === "human";
    if (!publishAsWorker && !publishAsHuman) {
      // Never promote agent/imported/ambiguous provenance into an owner-human
      // cloud write. The durable claim expires and can be retried if the exact
      // worker session becomes available again.
      skippedCount += 1;
      continue;
    }
    const replyToCloudId = localMessage.reply_to?.id
      ? cloudIdsByLocalId.get(localMessage.reply_to.id) ||
        await getSyncedCloudMessageId({
          roomId: localRoomIdentifier,
          localMessageId: localMessage.reply_to.id,
        })
      : null;
    if (localMessage.reply_to?.id && !replyToCloudId) {
      skippedCount += 1;
      continue;
    }
    const localThreadRootId = localMessage.thread_root_id || null;
    const threadRootCloudId =
      localThreadRootId && localThreadRootId !== localMessage.id
        ? cloudIdsByLocalId.get(localThreadRootId) ??
          (await getSyncedCloudMessageId({
            roomId: localRoomIdentifier,
            localMessageId: localThreadRootId,
          }))
        : null;
    if (localThreadRootId && localThreadRootId !== localMessage.id && !threadRootCloudId) {
      skippedCount += 1;
      continue;
    }
    let attachments: Array<{ upload_id: string }> = [];
    try {
      attachments = await Promise.all(
        (localMessage.attachments || []).map((attachment) =>
          publishLocalAttachmentPayload(cloudRoomIdentifier, attachment),
        ),
      );
    } catch {
      skippedCount += 1;
      continue;
    }

    const cloudMessage = await (publishAsWorker ? agentApiFetch : apiFetch)<RoomMessagePayload>(
      `/rooms/${encodeURIComponent(cloudRoomIdentifier)}/messages`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sender: localMessage.sender,
          text: localMessage.text,
          reply_to: replyToCloudId,
          thread_root_id: threadRootCloudId,
          attachments,
          // Local publication re-stages attachments after an uncertain upload.
          // Keep its established key-only replay contract separate from the
          // renderer's immutable direct-send payload identity.
          client_message_id: localMessage.sync_key.startsWith("desktop-send:")
            ? `local-chat:${localMessage.sync_key}` : localMessage.sync_key,
          ...(publishAsWorker && effectivePublisherSession ? {
            agent_session_id: effectivePublisherSession.session_id,
            agent_session_token: effectivePublisherSession.session_token,
          } : {}),
        }),
      },
    );

    if (cloudMessage.id) {
      cloudIdsByLocalId.set(localMessage.id, cloudMessage.id);
      await markLocalChatMessageSynced({
        roomId: localRoomIdentifier,
        localMessageId: localMessage.id,
        cloudMessageId: cloudMessage.id,
      });
      syncedCount += 1;
    } else {
      skippedCount += 1;
    }
  }
  } finally {
    await Promise.allSettled([...cloudPublisherByLocalSessionId.values()].map((session) =>
      disconnectCloudSyncWorkerSession(cloudRoomIdentifier, session)));
  }

  const taskResult = await syncLocalRoomTasks({
    localRoomIdentifier,
    cloudRoomIdentifier,
  });

  return {
    roomIdentifier: trimmedRoomIdentifier,
    cloudRoomIdentifier,
    syncedCount,
    skippedCount,
    syncedTaskCount: taskResult.syncedTaskCount,
    skippedTaskCount: taskResult.skippedTaskCount,
    planningNote: await publishLocalBoardPlanning(localRoomIdentifier, cloudRoomIdentifier),
  };
}

async function ensureLocalRoomPublishTarget(
  roomIdentifier: string,
): Promise<string> {
  const localRoom = await getLocalRoom(roomIdentifier);
  if (localRoom?.cloudRoomIdentifier) {
    return localRoom.cloudRoomIdentifier;
  }
  if (!localRoom) {
    throw new Error("Only local rooms can be published.");
  }
  if (localRoom.gitRoom?.accessMode === "local" || /^local-[a-z0-9-]+-[a-f0-9]{10}$/.test(localRoom.roomIdentifier)) {
    // Adding origin or reconnecting a folder never uploads local history. Only
    // this explicit Publish action may attach its existing SQLite history to
    // the authenticated provider room.
    const context = { roomIdentifier: localRoom.roomIdentifier, gitRoom: localRoom.gitRoom };
    const binding = findProjectBinding(await listProjectBindings(), context);
    if (!binding) throw new Error("Connect this room to its project folder before publishing.");
    const resolved = await resolveRoomIdentifierFromPath(binding.rootPath, { ignoreConfiguredRoom: true });
    const repositoryRoom = canonicalProjectRoomIdentifier(resolved.roomIdentifier);
    if (resolved.source !== "git_remote" || !/^github\.com\/[^/]+\/[^/]+$/.test(repositoryRoom || "")) {
      throw new Error("Add this project's GitHub origin remote, then publish again. Your history is still local.");
    }
    const repository = mapDesktopRoomInfoPayload(repositoryRoom!, await getJoinedRoomInfo(repositoryRoom!));
    if (!repository.authenticated || repository.gitRoom?.host !== "github.com" || !repository.gitRoom.repository.id
      || roomInfoCacheKey(repository.identifier) !== roomInfoCacheKey(repositoryRoom)) {
      throw new Error("Sign in with access to this project's GitHub room before publishing.");
    }
    // A first push may not have created origin/HEAD. Use GitHub's default
    // branch, and the original room's ref rather than today's checkout.
    const defaultBranch = repository.gitRoom.ref.defaultBranch || repository.gitRoom.ref.name;
    if (localRoom.gitRoom?.ref.name && !defaultBranch) throw new Error("The repository's default branch could not be confirmed. Your history is still local.");
    const target = activeGitHubRoomIdentifier({
      repoRoom: repositoryRoom,
      currentBranch: localRoom.gitRoom?.ref.name ?? null,
      defaultBranch,
    })!;
    const hosted = target === repositoryRoom ? repository : mapDesktopRoomInfoPayload(target, await getJoinedRoomInfo(target));
    if (!hosted.authenticated || hosted.gitRoom?.host !== "github.com" || hosted.gitRoom.repository.id !== repository.gitRoom.repository.id
      || roomInfoCacheKey(hosted.identifier) !== roomInfoCacheKey(target)) {
      throw new Error("Sign in with access to this project's GitHub room before publishing.");
    }
    // Do not attach history if the folder or its origin changed during join.
    const currentBinding = findProjectBinding(await listProjectBindings(), context);
    const current = currentBinding && await resolveRoomIdentifierFromPath(currentBinding.rootPath, { ignoreConfiguredRoom: true });
    if (!currentBinding || currentBinding.id !== binding.id || currentBinding.rootPath !== binding.rootPath
      || current?.source !== "git_remote" || canonicalProjectRoomIdentifier(current.roomIdentifier) !== repositoryRoom) {
      throw new Error("The project changed while publishing. Reconnect the project and try again.");
    }
    await bindProjectRoot({ context: { roomIdentifier: hosted.identifier, gitRoom: hosted.gitRoom }, rootPath: currentBinding.rootPath, source: "git_remote" });
    await linkLocalRoomToCloud({ roomIdentifier, cloudRoomIdentifier: hosted.identifier, gitRoom: hosted.gitRoom });
    return hosted.identifier;
  }
  assertLocalRoomPublishable(localRoom);

  const createdRoom = await apiFetch<{ id?: string; room_id?: string }>(
    "/projects",
    { method: "POST" },
  );
  const cloudRoomIdentifier = createdRoom.room_id || createdRoom.id;
  if (!cloudRoomIdentifier) {
    throw new Error("Cloud room could not be created for publishing.");
  }
  await linkLocalRoomToCloud({
    roomIdentifier,
    cloudRoomIdentifier,
  });
  return cloudRoomIdentifier;
}

const taskStatusTransitions: Record<string, string[]> = {
  proposed: ["accepted", "cancelled"],
  accepted: ["assigned", "cancelled"],
  assigned: ["in_progress", "in_review", "cancelled"],
  in_progress: ["blocked", "in_review", "done", "cancelled"],
  blocked: ["in_progress", "in_review", "cancelled"],
  in_review: ["merged", "in_progress", "blocked", "done", "cancelled"],
  merged: ["done", "accepted"],
  done: ["accepted"],
  cancelled: ["accepted"],
};

function taskStatusPath(fromStatus: string, toStatus: string): string[] {
  if (!toStatus || fromStatus === toStatus) return [];
  const queue: Array<{ status: string; path: string[] }> = [
    { status: fromStatus || "proposed", path: [] },
  ];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || seen.has(current.status)) continue;
    seen.add(current.status);
    for (const next of taskStatusTransitions[current.status] || []) {
      const path = [...current.path, next];
      if (next === toStatus) return path;
      queue.push({ status: next, path });
    }
  }
  return [];
}

function buildTaskPublishPatches(
  task: DesktopTaskSummary,
  cloudStatus: string,
): Record<string, unknown>[] {
  const patches: Record<string, unknown>[] = [];
  const targetStatus = task.status || "proposed";
  const assignee = task.assignee || task.createdBy || "human";
  const statusPath = taskStatusPath(cloudStatus || "proposed", targetStatus);

  for (const nextStatus of statusPath) {
    const patch: Record<string, unknown> = { status: nextStatus };
    if (nextStatus === "assigned") {
      patch.assignee = assignee;
      patch.assignee_agent_key = task.assigneeAgentKey || null;
    }
    patches.push(patch);
  }

  const finalPatch: Record<string, unknown> = {};
  if (task.assignee) finalPatch.assignee = task.assignee;
  if (task.assigneeAgentKey) finalPatch.assignee_agent_key = task.assigneeAgentKey;
  if (task.prUrl) finalPatch.pr_url = task.prUrl;
  if (task.workflowArtifacts?.length) {
    finalPatch.workflow_artifacts = task.workflowArtifacts;
  }
  if (Object.keys(finalPatch).length > 0) {
    patches.push(finalPatch);
  }
  return patches;
}

function extractCloudTask(
  response: { task?: { id?: string; status?: string }; id?: string; status?: string },
): { id: string | null; status: string | null } {
  return {
    id: response.task?.id || response.id || null,
    status: response.task?.status || response.status || null,
  };
}

async function fetchCloudTaskStatus(
  cloudRoomIdentifier: string,
  cloudTaskId: string,
): Promise<string | null> {
  const response = await apiFetch<{
    task?: { status?: string };
    status?: string;
  }>(
    `/rooms/${encodeURIComponent(cloudRoomIdentifier)}/tasks/${encodeURIComponent(cloudTaskId)}`,
  );
  return response.task?.status || response.status || null;
}

async function patchCloudTask(
  cloudRoomIdentifier: string,
  cloudTaskId: string,
  patch: Record<string, unknown>,
): Promise<{ id: string | null; status: string | null }> {
  const response = await apiFetch<{
    task?: { id?: string; status?: string };
    id?: string;
    status?: string;
  }>(
    `/rooms/${encodeURIComponent(cloudRoomIdentifier)}/tasks/${encodeURIComponent(cloudTaskId)}`,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",

      },
      body: JSON.stringify({
        ...patch,

      }),
    },
  );
  return extractCloudTask(response);
}

async function syncLocalRoomTasks(input: {
  localRoomIdentifier: string;
  cloudRoomIdentifier: string;
}): Promise<{ syncedTaskCount: number; skippedTaskCount: number }> {
  const localTasks = await claimLocalTasksForPublish(input.localRoomIdentifier);
  let syncedTaskCount = 0;
  let skippedTaskCount = 0;

  for (const task of localTasks) {
    try {
      const cloudTaskId = await getLocalTaskCloudId({
        roomId: input.localRoomIdentifier,
        taskId: task.id,
      });
      const clientTaskId = `local-task:${input.localRoomIdentifier}:${task.id}`;
      const createBody = {
        title: task.title,
        description: task.description,
        created_by: task.createdBy || "human",
        source_message_id: clientTaskId,

        client_task_id: clientTaskId,
      };
      let syncedCloudTaskId = cloudTaskId;
      let cloudStatus: string | null = null;
      if (!syncedCloudTaskId) {
        const response = await apiFetch<{
          task?: { id?: string; status?: string };
          id?: string;
          status?: string;
        }>(
          `/rooms/${encodeURIComponent(input.cloudRoomIdentifier)}/tasks`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",

            },
            body: JSON.stringify(createBody),
          },
        );
        const cloudTask = extractCloudTask(response);
        syncedCloudTaskId = cloudTask.id;
        cloudStatus = cloudTask.status || "proposed";
        if (syncedCloudTaskId) {
          await rememberLocalTaskCloudId({
            roomId: input.localRoomIdentifier,
            taskId: task.id,
            cloudTaskId: syncedCloudTaskId,
          });
        }
      } else {
        cloudStatus = await fetchCloudTaskStatus(
          input.cloudRoomIdentifier,
          syncedCloudTaskId,
        );
      }
      if (!syncedCloudTaskId) {
        skippedTaskCount += 1;
        await releaseLocalTaskPublishClaim({
          roomId: input.localRoomIdentifier,
          taskId: task.id,
        });
        continue;
      }
      let latestCloudStatus = cloudStatus || "proposed";
      for (const patch of buildTaskPublishPatches(task, latestCloudStatus)) {
        const patched = await patchCloudTask(
          input.cloudRoomIdentifier,
          syncedCloudTaskId,
          patch,
        );
        latestCloudStatus = patched.status || latestCloudStatus;
      }
      await markLocalTaskSynced({
        roomId: input.localRoomIdentifier,
        taskId: task.id,
        cloudTaskId: syncedCloudTaskId,
      });
      syncedTaskCount += 1;
    } catch {
      skippedTaskCount += 1;
      await releaseLocalTaskPublishClaim({
        roomId: input.localRoomIdentifier,
        taskId: task.id,
      });
    }
  }

  return { syncedTaskCount, skippedTaskCount };
}

type MessageInfoPayload = {
  message?: {
    id?: string; sender?: string; text_preview?: string; timestamp?: string;
    thread_root_id?: string; reply_to_id?: string | null;
  };
  seen_by_people?: Array<{ name?: string; avatar_url?: string | null; seen_at?: string }>;
  agents_asked?: Array<{
    receipt_id?: string; agent_key?: string; actor_label?: string;
    activation_reason_label?: string; receipt_state?: string; observed?: boolean;
    reply_message_id?: string | null;
  }>;
  also_observed?: Array<{ agent_key?: string; display_name?: string }>;
  summary_counts?: { seen_count?: number; asked_count?: number; reply_count?: number; observed_count?: number };
};

export function mapDesktopMessageInfoPayload(payload: MessageInfoPayload): DesktopMessageInfo | null {
  const message = payload.message;
  if (!message?.id || !message.sender || !message.timestamp) return null;
  return {
    message: {
      id: message.id,
      sender: message.sender,
      textPreview: message.text_preview ?? "",
      timestamp: message.timestamp,
      threadRootId: message.thread_root_id ?? message.id,
      replyToId: message.reply_to_id ?? null,
    },
    seenByPeople: (payload.seen_by_people ?? []).flatMap((person) =>
      person.name && person.seen_at
        ? [{ name: person.name, avatarUrl: person.avatar_url ?? null, seenAt: person.seen_at }]
        : []),
    agentsAsked: (payload.agents_asked ?? []).flatMap((agent) =>
      agent.receipt_id && agent.agent_key && agent.receipt_state
        ? [{
          receiptId: agent.receipt_id,
          agentKey: agent.agent_key,
          actorLabel: agent.actor_label || agent.agent_key,
          activationReasonLabel: agent.activation_reason_label || "",
          receiptState: agent.receipt_state,
          observed: agent.observed === true,
          replyMessageId: agent.reply_message_id ?? null,
        }]
        : []),
    alsoObserved: (payload.also_observed ?? []).flatMap((agent) =>
      agent.agent_key
        ? [{ agentKey: agent.agent_key, displayName: agent.display_name || agent.agent_key }]
        : []),
    summaryCounts: {
      seenCount: payload.summary_counts?.seen_count ?? 0,
      askedCount: payload.summary_counts?.asked_count ?? 0,
      replyCount: payload.summary_counts?.reply_count ?? 0,
      observedCount: payload.summary_counts?.observed_count ?? 0,
    },
  };
}

/**
 * Message info is cloud truth. Local-only rooms return null and the surface
 * shows its local-room copy instead of fabricating receipts.
 */
export async function getDesktopRoomMessageInfo(
  roomIdentifier: string,
  messageId: string,
): Promise<DesktopMessageInfo | null> {
  const trimmedRoomIdentifier = roomIdentifier.trim();
  const trimmedMessageId = messageId.trim();
  if (!trimmedRoomIdentifier || !parsePositivePgIntegerScopedId(trimmedMessageId, "msg")) return null;
  if (isDesktopSmokeCheck()) return null;

  const storage = await resolveLocalAwareRoomStorageMode(trimmedRoomIdentifier);
  if (storage.effectiveMode === "local") return null;

  const cloudRoomIdentifier = cloudRoomIdentifierForStorage(storage, trimmedRoomIdentifier);
  const payload = await apiFetch<MessageInfoPayload>(
    `/rooms/${encodeURIComponent(cloudRoomIdentifier)}/messages/${encodeURIComponent(trimmedMessageId)}/info`,
  );
  return mapDesktopMessageInfoPayload(payload);
}

type MessageReceiptsPayload = {
  receipts?: Array<{
    message_id?: string; sent_at?: string;
    agents?: Array<{
      agent_key?: string; display_name?: string; provider?: string | null; owner_name?: string | null; mine?: boolean;
      state?: string; activation_reason?: string; activation_reason_label?: string; reply_message_id?: string | null;
      asked_at?: string; finished_at?: string | null;
    }>;
    readers?: Array<{ name?: string; avatar_url?: string | null; read_at?: string }>;
    not_read?: Array<{ name?: string; avatar_url?: string | null }> | null;
    no_wake?: Record<string, unknown> | null;
    routing?: { candidate_agent_keys?: unknown } | null;
  }>;
};

/** At most this many ids go in one request; the server refuses more. */
export const MESSAGE_RECEIPTS_BATCH_LIMIT = 100;

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/** An unknown or malformed reason still says that nobody was woken, without a reason. */
export function mapDesktopMessageNoWake(value: Record<string, unknown> | null | undefined): DesktopMessageNoWake | null {
  if (!value || typeof value !== "object") return null;
  switch (value.reason) {
    case "no_agents": return { reason: "no_agents" };
    case "thread_no_agents": return { reason: "thread_no_agents" };
    case "ambiguous_mention": return {
      reason: "ambiguous_mention",
      handles: Array.isArray(value.handles) ? value.handles.filter((handle): handle is string => typeof handle === "string" && !!handle) : [],
    };
    case "no_mention_large_room": return { reason: "no_mention_large_room", agentCount: count(value.agent_count) };
    case "routing_chose_none": return { reason: "routing_chose_none", agentCount: count(value.agent_count) };
    case "recent_agent_left":
      return typeof value.recent_agent === "string" && value.recent_agent
        ? { reason: "recent_agent_left", agentCount: count(value.agent_count), recentAgent: value.recent_agent }
        : { reason: "no_mention_large_room", agentCount: count(value.agent_count) };
    default: return { reason: "unknown" };
  }
}

export function mapDesktopMessageReceiptsPayload(payload: MessageReceiptsPayload): DesktopMessageReceipt[] {
  return (payload.receipts ?? []).flatMap((receipt) => {
    if (!receipt.message_id || !receipt.sent_at) return [];
    return [{
      messageId: receipt.message_id,
      sentAt: receipt.sent_at,
      agents: (receipt.agents ?? []).flatMap((agent) => agent.agent_key && agent.state && agent.asked_at ? [{
        agentKey: agent.agent_key,
        displayName: agent.display_name || agent.agent_key,
        provider: agent.provider || null,
        ownerName: agent.owner_name || null,
        mine: agent.mine === true,
        state: agent.state,
        activationReason: agent.activation_reason || "",
        activationReasonLabel: agent.activation_reason_label || "",
        replyMessageId: agent.reply_message_id ?? null,
        askedAt: agent.asked_at,
        finishedAt: agent.finished_at ?? null,
      }] : []),
      readers: (receipt.readers ?? []).flatMap((reader) => reader.name && reader.read_at
        ? [{ name: reader.name, avatarUrl: reader.avatar_url ?? null, readAt: reader.read_at }] : []),
      notRead: Array.isArray(receipt.not_read)
        ? receipt.not_read.flatMap((person) => person.name ? [{ name: person.name, avatarUrl: person.avatar_url ?? null }] : [])
        : null,
      noWake: mapDesktopMessageNoWake(receipt.no_wake),
      // Present only when conversation routing judged the message. A server
      // that sends it also takes a reroute of the message.
      ...(receipt.routing && typeof receipt.routing === "object" ? {
        routing: {
          candidateAgentKeys: Array.isArray(receipt.routing.candidate_agent_keys)
            ? receipt.routing.candidate_agent_keys.filter((key): key is string => typeof key === "string" && Boolean(key))
            : [],
        },
      } : {}),
    }];
  });
}

/** What the person reads when a message could not be given to another agent. */
function messageRerouteRefusal(code: string | null): string {
  switch (code) {
    case "already_asked": return "That agent already has this message.";
    case "agent_unavailable": return "That agent is not running in this room now.";
    case "not_routed": return "This message cannot be given to another agent.";
    case "not_found": return "That message is no longer available.";
    default: return "The message could not be given to that agent. Try again.";
  }
}

/**
 * Give one of the person's own messages to another agent, without sending it
 * again. `replaces` are the agents conversation routing chose that the person
 * no longer wants an answer from. Cloud rooms only: the server owns routing.
 */
export async function rerouteDesktopRoomMessage(input: {
  roomIdentifier: string;
  messageId: string;
  agentKey: string;
  replaces: readonly unknown[];
}): Promise<DesktopMessageRerouteResult> {
  const roomIdentifier = typeof input.roomIdentifier === "string" ? input.roomIdentifier.trim() : "";
  const messageId = typeof input.messageId === "string" ? input.messageId.trim() : "";
  const agentKey = typeof input.agentKey === "string" ? input.agentKey.trim() : "";
  const refused = (code: string | null): DesktopMessageRerouteResult => ({ ok: false, code, message: messageRerouteRefusal(code) });
  if (!roomIdentifier || !agentKey || !parsePositivePgIntegerScopedId(messageId, "msg")) return refused("not_found");
  const storage = await resolveLocalAwareRoomStorageMode(roomIdentifier);
  if (storage.effectiveMode === "local") return refused("not_routed");
  const cloudRoomIdentifier = cloudRoomIdentifierForStorage(storage, roomIdentifier);
  try {
    const payload = await apiFetch<{ replaced_agent_keys?: unknown }>(
      `/rooms/${encodeURIComponent(cloudRoomIdentifier)}/messages/${encodeURIComponent(messageId)}/reroute`,
      {
        method: "POST",
        body: JSON.stringify({
          agent_key: agentKey,
          replaces: [...new Set(input.replaces.filter((key): key is string => typeof key === "string" && Boolean(key.trim())))],
        }),
      },
    );
    return {
      ok: true,
      replacedAgentKeys: Array.isArray(payload?.replaced_agent_keys)
        ? payload.replaced_agent_keys.filter((key): key is string => typeof key === "string")
        : [],
    };
  } catch (error) {
    if (error instanceof DesktopApiError) {
      const code = error.payload && typeof error.payload === "object" && typeof (error.payload as { code?: unknown }).code === "string"
        ? (error.payload as { code: string }).code
        : null;
      // An older server has no such route.
      return refused(error.status === 404 && code === null ? "not_routed" : code);
    }
    return refused(null);
  }
}

export interface DesktopRoomSuggestedReply {
  messageId: string;
  agentKey: string;
  from: string;
  text: string;
}

/** Reads one suggestion payload; anything malformed is no suggestion. */
export function mapDesktopRoomSuggestedReply(payload: unknown): DesktopRoomSuggestedReply | null {
  const suggestion = payload && typeof payload === "object" ? (payload as { suggestion?: unknown }).suggestion : null;
  if (!suggestion || typeof suggestion !== "object") return null;
  const { message_id, agent_key, from, text } = suggestion as Record<string, unknown>;
  if (typeof message_id !== "string" || !parsePositivePgIntegerScopedId(message_id, "msg")) return null;
  if (typeof text !== "string" || !text.trim()) return null;
  return {
    messageId: message_id,
    agentKey: typeof agent_key === "string" ? agent_key : "",
    from: typeof from === "string" && from.trim() ? from.trim() : "An agent",
    text: text.trim(),
  };
}

/**
 * The reply an agent suggested for this person's composer. Cloud rooms only:
 * the server keeps the suggestions and picks one.
 */
export async function getDesktopRoomSuggestedReply(roomIdentifier: string): Promise<DesktopRoomSuggestedReply | null> {
  const trimmedRoomIdentifier = roomIdentifier.trim();
  if (!trimmedRoomIdentifier || isDesktopSmokeCheck()) return null;
  const storage = await resolveLocalAwareRoomStorageMode(trimmedRoomIdentifier);
  if (storage.effectiveMode === "local") return null;
  const cloudRoomIdentifier = cloudRoomIdentifierForStorage(storage, trimmedRoomIdentifier);
  const payload = await apiFetch<unknown>(`/rooms/${encodeURIComponent(cloudRoomIdentifier)}/messages/suggested-reply`);
  return mapDesktopRoomSuggestedReply(payload);
}

/**
 * The sender's own receipts are cloud truth. A room kept on this computer has
 * none, and the server leaves out every message this account did not send.
 */
export async function getDesktopRoomMessageReceipts(
  roomIdentifier: string,
  messageIds: readonly unknown[],
): Promise<DesktopMessageReceipt[]> {
  const trimmedRoomIdentifier = roomIdentifier.trim();
  const ids = [...new Set(messageIds.flatMap((id) =>
    typeof id === "string" && parsePositivePgIntegerScopedId(id.trim(), "msg") ? [id.trim()] : []))]
    .slice(0, MESSAGE_RECEIPTS_BATCH_LIMIT);
  if (!trimmedRoomIdentifier || ids.length === 0) return [];
  if (isDesktopSmokeCheck()) return [];

  const storage = await resolveLocalAwareRoomStorageMode(trimmedRoomIdentifier);
  if (storage.effectiveMode === "local") return [];

  const cloudRoomIdentifier = cloudRoomIdentifierForStorage(storage, trimmedRoomIdentifier);
  const payload = await apiFetch<MessageReceiptsPayload>(
    `/rooms/${encodeURIComponent(cloudRoomIdentifier)}/messages/receipts?ids=${encodeURIComponent(ids.join(","))}`,
  );
  return mapDesktopMessageReceiptsPayload(payload);
}
