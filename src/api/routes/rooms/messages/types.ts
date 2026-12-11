import type { RoomGif } from "../../../../../shared/room-expressions.mjs";
import type { Request, Response } from "express";

import type {
  Message,
  Project,
} from "../../../db.js";
import type { AuthenticatedRequest } from "../../../http/helpers.js";
import type {
  MessageAttachmentUploader,
  NormalizedMessageAttachmentReference,
} from "../../../messages/attachments.js";
import type { AgentPromptKind } from "../../../../shared/room-agent-prompts.js";
import type { RoomEventBroker } from "../../../server/room-event-broker.js";
import type { RoomMessageOverlayBatcher } from "../../../server/room-message-overlays.js";
import type { RoomRequestResolver } from "../../../rooms/request-room.js";

export interface RoomMessageRouteDeps {
  roomEventBroker: RoomEventBroker;
  roomMessageOverlayBatcher: RoomMessageOverlayBatcher;
  resolveRequestProjectRepoAccessRoomName?(
    req: AuthenticatedRequest,
    project: Project,
  ): Promise<string>;
  reauthorizeGitRoomParticipant?(
    req: AuthenticatedRequest,
    project: Project,
  ): Promise<boolean>;
  /** Whether the stream's account is an admin of the room (join requests are for admins only). */
  resolveRoomStreamAdmin?(
    req: AuthenticatedRequest,
    project: Project,
  ): Promise<boolean>;
  getMessageStreamCheckpoint?(
    roomId: string,
    options: {
      requestedCursor?: string | null;
      includePromptOnly?: boolean;
      waitForRouting?: boolean;
      holdAgentKey?: string | null;
    },
  ): Promise<{ checkpoint: string | null; cursorExists: boolean }>;
  beginRoomAgentDelivery?: typeof import("../../../rooms/agent-delivery.js").beginRoomAgentDelivery;
  /** Rate-limited log of early stream ends; injectable for tests. */
  logRoomStreamEnd?: import("./stream-end-log.js").RoomStreamEndLog;
  attachReceiptAuthorityActivations?: typeof import("./receipt-activation.js").attachReceiptAuthorityActivations;
  getMessagesAfter?: typeof import("../../../db.js").getMessagesAfter;
  rerouteMessageToAgent?: typeof import("../../../db/messages/reroute.js").rerouteMessageToAgent;
  lateRerouteStore?: import("./history.js").LateRerouteStore;
  getMessageThreads?: typeof import("../../../db.js").getMessageThreads;
  getMessageThread?: typeof import("../../../db.js").getMessageThread;
  resolveMessageActivationIdentity?: typeof import("./activation-identity.js").resolveMessageActivationIdentity;
  messagePinStore?: import("./pins.js").MessagePinStore;
  getMessageLinkPreviews?: typeof import("../../../db/messages/link-previews.js").getMessageLinkPreviews;
  queueMessagePinInvalidation?(roomId: string): void;
  messageReactionStore?: import("./reactions.js").MessageReactionStore;
  queueMessageReactionInvalidation?(roomId: string): void;
  searchRoomMessages?: typeof import("../../../db/messages/search.js").searchRoomMessages;
  resolveCanonicalRoomRequestId(roomId: string): Promise<string>;
  /** Both room resolvers in one statement where it can; see `resolveRoomRequest`. */
  resolveRoomRequestOrReply: RoomRequestResolver;
  resolveRoomOrReply(roomId: string, res: Response): Promise<Project | null>;
  requireParticipant(
    req: AuthenticatedRequest,
    res: Response,
    project: Project
  ): Promise<boolean>;
  parseOptionalAgentPromptKind(value: unknown): AgentPromptKind | null;
  parseOptionalReplyToMessageId(value: unknown): string | null;
  parseOptionalThreadRootMessageId(value: unknown): string | null;
  shouldIncludePromptOnlyMessages(req: Request): boolean;
  emitProjectMessage(
    projectId: string,
    sender: string,
    text: string,
    options?: {
      source?: string;
      agent_prompt_kind?: AgentPromptKind | null;
      reply_to?: string | null;
      thread_root_id?: string | null;
      gif?: RoomGif | null;
      suggested_reply?: string | null;
    attachments?: NormalizedMessageAttachmentReference[];
      attachment_uploader?: MessageAttachmentUploader | null;
      client_message_id?: string | null;
      publisher_agent_key?: string | null;
      publisher_agent_session_id?: string | null;
      account_id?: string | null;
      account_agent_routing?: boolean;
    }
  ): Promise<Message>;
  rememberRoomParticipantFromMessage(input: {
    projectId: string;
    sender: string;
    agentKey?: string | null;
    source?: string | null;
    sessionAccount?: AuthenticatedRequest["sessionAccount"];
    timestamp?: string;
  }): Promise<void>;
  rememberAccountRoom(input: {
    accountId: string;
    roomId: string;
    displayName?: string | null;
    source?: string | null;
  }): Promise<void>;
}

/**
 * What a message handler needs once its room is resolved and the caller is
 * known to be a participant. Room routes and the legacy `/projects/:id`
 * adapters resolve the room in their own way, then share one handler.
 */
export type RoomMessageHandlerDeps = Omit<
  RoomMessageRouteDeps,
  "resolveCanonicalRoomRequestId" | "resolveRoomRequestOrReply" | "resolveRoomOrReply" | "requireParticipant"
>;
