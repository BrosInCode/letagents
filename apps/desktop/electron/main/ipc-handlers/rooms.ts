import { isDesktopAttachmentHref } from "../../../../../shared/message-attachments.mjs";
import { readDesktopAttachmentText } from "../attachments/text-preview.js";
import { getDesktopBoardPlanning, updateDesktopBoardPlanning } from "../rooms/board-planning.js";
import type { BoardPlanningUpdate } from "../../../../../shared/board-planning.mjs";
import type { RoomGif, RoomExpressionsSetting } from "../../../../../shared/room-expressions.mjs";
import { createDesktopMessageReminder, getDesktopMessageReminders, deleteDesktopMessageReminder } from "../rooms/reminders.js";
import { getDesktopConversationRouting, setDesktopConversationRouting } from "../rooms/conversation-routing.js";
import { getDesktopExpressions, setDesktopExpressions, desktopGiphy } from "../rooms/expressions.js";
import { getDesktopHistorySummarySetting, setDesktopHistorySummarySetting } from "../rooms/history-summary.js";
import { getDesktopReplyOrder, setDesktopReplyOrder } from "../rooms/reply-order.js";
import { getDesktopMessageLinkPreviews } from "../rooms/link-previews.js";
import { getDesktopMessagePins, setDesktopMessagePin } from "../rooms/pins.js";
import { reportDesktopRoomTyping } from "../rooms/typing.js";
import { addDesktopDemoMark, listDesktopDemoMarks, removeDesktopDemoMark } from "../rooms/demo-marks.js";
import { joinLiveDemo, leaveLiveDemo, sendLiveDemoFrame, watchLiveDemoOwner } from "../rooms/live-demo.js";
import { getDesktopPullRequestDiff } from "../rooms/pull-request-diff.js";
import { getDesktopMessageReactions, setDesktopMessageReaction } from "../rooms/reactions.js";
import { searchDesktopRoomMessages } from "../rooms/search.js";
import {
  decideDesktopRoomJoinRequest,
  listDesktopAccountRoomJoinRequests,
  listDesktopRoomJoinRequests,
  listDesktopRoomMembers,
  removeDesktopRoomMember,
  requestDesktopRoomJoin,
  setDesktopRoomMemberRole,
} from "../rooms/members.js";
import {
  cancelDesktopRoomInvite,
  createDesktopRoomInvite,
  listDesktopBotInviteRooms,
  listDesktopRoomInvites,
} from "../rooms/invites.js";
import { getAccountActivityState, restartAccountActivityStream, stopAccountActivityStream } from "../account-activity-stream.js";
import { takePendingRoomLink } from "../ask-link-inbox.js";
import { getDesktopGitHubEventFilter, getDesktopRoomAgentGuidelines, setDesktopGitHubEventFilter, setDesktopRoomAgentGuidelines } from "../rooms/room-settings.js";
import { getDesktopRoomNotificationPreference, listDesktopRoomNotificationPreferences, setDesktopRoomNotificationPreference } from "../rooms/notification-preferences.js";
import type { RoomNotificationPreferenceChange } from "../../../../../shared/room-notification-preferences.mjs";
import {
  addDesktopRoomWakeWebhookRule,
  cancelDesktopRoomWakeRule,
  getDesktopRoomWakeRules,
  listDesktopRoomWakeWebhookAgents,
  restoreDesktopRoomWakeRule,
  testDesktopRoomWakeRule,
} from "../rooms/wake-rules.js";
import { getDesktopNeedsYou, getDesktopNeedsYouRoom, getDesktopKnowledge, createDesktopKnowledge, reviseDesktopKnowledge, getDesktopMemoryHistory } from "../rooms/knowledge.js";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import { getDesktopRoomDeletionPreview } from "../rooms/account-rooms.js";
import { deleteDesktopRoomContent } from "../rooms/content-deletion.js";
import type { DesktopContentDeletion } from "../../ipc-types/api.js";

import type {
  DesktopAccountRoomActionResult,
  DesktopAccountRoomEntry,
  DesktopAccountRoomListOptions,
  DesktopChatStorageSettings,
  DesktopDroppedAttachmentContent,
  DesktopFocusRoomConclusionDetails,
  DesktopPersistedOutgoingMessage,
  DesktopSaveOutgoingMessageInput,
  DesktopUpdateOutgoingMessageInput,
  DesktopFocusRoomMutationResult,
  DesktopFocusRoomSettingsPatch,
  DesktopGitHubEventsPage,
  DesktopGitHubEventsQuery,
  DesktopGitHubIntegrationActionResult,
  DesktopGitHubIntegrationStatus,
  DesktopInlineHtmlDemoLease,
  DesktopInviteRoomCreation,
  DesktopInviteRoomOptions,
  DesktopLocalChatSyncResult,
  DesktopLocalRoomMutationResult,
  DesktopReasoningSessionDetail,
  DesktopRoomInfo,
  DesktopRoomLatestMessage,
  DesktopRoomLiveMetadata,
  DesktopRoomLiveMetadataOptions,
  DesktopRoomAgentWorkPollResult,
  DesktopRoomDeliveryRepair,
  DesktopRoomMessage,
  DesktopRoomMessagesPage,
  DesktopRoomSharedArtifact,
  DesktopRoomSnapshot,
  DesktopRoomSnapshotOptions,
  DesktopRoomStorageOverrideMode,
  DesktopRoomStorageState,
  DesktopRoomThreadInboxFilter,
  DesktopRoomThreadInboxPage,
  DesktopRoomThreadPage,
  DesktopRoomThreadReadResult,
  DesktopSendRoomMessageResult,
  DesktopChosenAttachment,
  DesktopDemoMark,
  DesktopStagedAttachment,
  DesktopTaskCreateInput,
  DesktopTaskLeaseActionInput,
  DesktopTaskMention,
  DesktopTaskMutationResult,
  DesktopTaskReviewLeaseActionInput,
  DesktopTaskReviewWorkerActionInput,
  DesktopTaskWorkerActionInput,
} from "../../ipc-types.js";
import type {
  DesktopBoardGovernanceAssignManagerInput,
  DesktopBoardGovernanceReleaseManagerInput,
  DesktopBoardGovernanceSetModeInput,
  DesktopBoardIntentDecisionInput,
} from "../../ipc-types/board-governance.js";
import {
  discardDesktopAttachment,
  chooseDesktopAttachmentFiles,
  stageChosenDesktopAttachments,
  stageDroppedDesktopAttachmentContents,
} from "../attachments.js";
import { captureDesktopDemoMarkup } from "../attachments/demo-markup.js";
import { inlineHtmlDemoAnchorAt, prepareInlineHtmlDemo, releaseInlineHtmlDemo, setInlineHtmlDemoWidth } from "../attachments/html-demo-inline.js";
import { openHtmlDemo } from "../attachments/html-demo-window.js";
import { getMainWindow } from "../window.js";
import {
  acknowledgeDesktopRoomStreamGapRepair,
  startDesktopRoomStream,
  stopDesktopRoomStream,
} from "../room-stream.js";
import {
  addDesktopRoomTask,
  archiveDesktopFocusRoom,
  archiveDesktopRoomAgents,
  assignDesktopBoardManager,
  concludeDesktopFocusRoom,
  createDesktopAdHocFocusRoom,
  createDesktopInviteRoom,
  createDesktopLocalRoom,
  createDesktopTaskFocusRoom,
  decideDesktopBoardIntent,
  deleteDesktopAccountRoom,
  fetchRoomLiveMetadata,
  fetchRoomSnapshot,
  forkDesktopRoomToLocal,
  getDesktopBoardGovernance,
  getDesktopGitHubEvents,
  getDesktopGitHubIntegrationStatus,
  getDesktopReasoningSession,
  pollDesktopRoomAgentWork,
  getDesktopRoomArtifacts,
  getDesktopRoomLatestMessages,
  getDesktopRoomMessage,
  getDesktopRoomMessageInfo,
  getDesktopRoomMessageReceipts,
  rerouteDesktopRoomMessage,
  getDesktopRoomSuggestedReply,
  getDesktopRoomMessagesBefore,
  getDesktopRoomMessagesAfter,
  getDesktopRoomStorage,
  getDesktopRoomThread,
  getDesktopRoomThreads,
  leaveDesktopAccountRoom,
  listDesktopAccountRooms,
  markDesktopRoomThreadRead,
  openDesktopGitHubInstall,
  publishDesktopLocalRoom,
  readChatStorageSettings,
  releaseDesktopBoardManager,
  renameDesktopRoom,
  runDesktopRoomTaskReviewWorkerAction,
  runDesktopRoomTaskWorkerAction,
  sendDesktopRoomMessage,
  setChatStorageMode,
  setDesktopBoardManagerMode,
  setDesktopRoomStorageMode,
  syncDesktopLocalChatRoom,
  updateDesktopAccountRoom,
  updateDesktopFocusRoomSettings,
  updateDesktopRoomTask,
  getDesktopRoomTaskMentions,
  updateDesktopRoomTaskLease,
  updateDesktopRoomTaskReviewLease,
} from "../rooms.js";
import { desktopSmokeBoardGovernance, isDesktopSmokeCheck } from "../smoke.js";
import { liveSupervisorStateEntries } from "../supervisor-daemon.js";
import {
  deleteDesktopOutgoingMessage,
  listDesktopOutgoingMessages,
  saveDesktopOutgoingMessage,
  updateDesktopOutgoingMessage,
} from "../rooms/outbox-store.js";
import { getDesktopAccountUnread, reportDesktopRoomRead } from "../rooms/account-unread.js";

/**
 * The snapshot options a renderer may set. Only these known values cross the
 * bridge; anything else it sends is ignored.
 */
export function roomSnapshotOptionsFromRenderer(options: unknown): DesktopRoomSnapshotOptions | undefined {
  if (!options || typeof options !== "object") return undefined;
  const sent = options as { create?: unknown; sources?: unknown };
  const accepted: DesktopRoomSnapshotOptions = {
    ...(sent.create === false ? { create: false as const } : {}),
    ...(sent.sources === "stream_fed" ? { sources: "stream_fed" as const } : {}),
  };
  return Object.keys(accepted).length ? accepted : undefined;
}

export function registerDesktopRoomIpcHandlers(targetIpcMain: IpcMain): void {
  targetIpcMain.handle("desktop:room:needs-you", async (_event, includeUpdates) => {
    const needsYou = await getDesktopNeedsYou(includeUpdates === true);
    const agents = liveSupervisorStateEntries();
    return agents ? { ...needsYou, agents } : needsYou;
  });
  targetIpcMain.handle("desktop:room:needs-you-room", (_event, room, includeBoardIntents) =>
    getDesktopNeedsYouRoom(room, includeBoardIntents === true));
  targetIpcMain.handle("desktop:room:account-unread", () => getDesktopAccountUnread());
  targetIpcMain.handle("desktop:room:report-read", (_event, room: string, messageId: string, fromMessageId?: string | null) =>
    reportDesktopRoomRead(String(room ?? ""), String(messageId ?? ""), typeof fromMessageId === "string" ? fromMessageId : null));
  targetIpcMain.handle("desktop:room:knowledge", (_event, room, type) => getDesktopKnowledge(room, type));
  targetIpcMain.handle("desktop:room:knowledge-create", (_event, room, type, input) => createDesktopKnowledge(room, type, input));
  targetIpcMain.handle("desktop:room:knowledge-revise", (_event, room, type, id, input) => reviseDesktopKnowledge(room, type, id, input));
  targetIpcMain.handle("desktop:room:memory-history", (_event, room, id) => getDesktopMemoryHistory(room, id));
  targetIpcMain.handle("desktop:room:deletion-preview", (_event, room: string) => getDesktopRoomDeletionPreview(String(room ?? "")));
  targetIpcMain.handle("desktop:room:delete-content", async (_event, roomIdentifier: string, input: DesktopContentDeletion) => deleteDesktopRoomContent(roomIdentifier, input));
  targetIpcMain.handle(
    "desktop:room:list-account-rooms",
    async (
      _event,
      options?: DesktopAccountRoomListOptions,
    ): Promise<DesktopAccountRoomEntry[]> => listDesktopAccountRooms(options),
  );
  targetIpcMain.handle(
    "desktop:room:update-account-room",
    async (
      _event,
      roomIdentifier: string,
      updates: { pinned?: boolean; archived?: boolean },
    ): Promise<DesktopAccountRoomActionResult> =>
      updateDesktopAccountRoom(roomIdentifier, updates),
  );
  targetIpcMain.handle(
    "desktop:room:leave-account-room",
    async (
      _event,
      roomIdentifier: string,
    ): Promise<DesktopAccountRoomActionResult> =>
      leaveDesktopAccountRoom(roomIdentifier),
  );
  targetIpcMain.handle(
    "desktop:room:delete-account-room",
    async (
      _event,
      roomIdentifier: string,
      confirmation: string,
    ): Promise<DesktopAccountRoomActionResult> =>
      deleteDesktopAccountRoom(roomIdentifier, confirmation),
  );
  targetIpcMain.handle(
    "desktop:room:get-snapshot",
    async (
      _event,
      roomIdentifier?: string | null,
      options?: DesktopRoomSnapshotOptions | null,
    ): Promise<DesktopRoomSnapshot> => fetchRoomSnapshot(roomIdentifier, roomSnapshotOptionsFromRenderer(options)),
  );
  targetIpcMain.handle(
    "desktop:room:get-live-metadata",
    async (
      _event,
      roomIdentifier: string,
      options?: DesktopRoomLiveMetadataOptions | null,
    ): Promise<DesktopRoomLiveMetadata> => fetchRoomLiveMetadata(roomIdentifier, options ?? undefined),
  );
  targetIpcMain.handle(
    "desktop:room:poll-agent-work",
    async (
      _event,
      roomIdentifier: string,
      afterCursor?: string | null,
    ): Promise<DesktopRoomAgentWorkPollResult> =>
      pollDesktopRoomAgentWork(roomIdentifier, afterCursor),
  );
  targetIpcMain.handle(
    "desktop:room:get-messages-after",
    async (_event, roomIdentifier: string, afterMessageId: string | null) =>
      getDesktopRoomMessagesAfter(roomIdentifier, afterMessageId),
  );
  targetIpcMain.handle(
    "desktop:room:get-latest-messages",
    async (
      _event,
      roomIdentifiers: string[],
    ): Promise<DesktopRoomLatestMessage[]> =>
      getDesktopRoomLatestMessages(Array.isArray(roomIdentifiers) ? roomIdentifiers : []),
  );
  targetIpcMain.handle(
    "desktop:room:get-message-info",
    async (
      _event,
      roomIdentifier: string,
      messageId: string,
    ): Promise<import("../../ipc-types.js").DesktopMessageInfo | null> =>
      getDesktopRoomMessageInfo(roomIdentifier, messageId),
  );
  targetIpcMain.handle(
    "desktop:room:get-message-receipts",
    async (
      _event,
      roomIdentifier: string,
      messageIds: unknown,
    ): Promise<import("../../ipc-types.js").DesktopMessageReceipt[]> =>
      getDesktopRoomMessageReceipts(roomIdentifier, Array.isArray(messageIds) ? messageIds : []),
  );
  targetIpcMain.handle(
    "desktop:room:reroute-message",
    async (
      _event,
      roomIdentifier: string,
      messageId: string,
      agentKey: string,
      replaces: unknown,
    ): Promise<import("../../ipc-types.js").DesktopMessageRerouteResult> =>
      rerouteDesktopRoomMessage({ roomIdentifier, messageId, agentKey, replaces: Array.isArray(replaces) ? replaces : [] }),
  );
  targetIpcMain.handle(
    "desktop:room:get-suggested-reply",
    async (_event, roomIdentifier: string) =>
      getDesktopRoomSuggestedReply(typeof roomIdentifier === "string" ? roomIdentifier : ""),
  );
  targetIpcMain.handle(
    "desktop:room:get-message",
    async (
      _event,
      roomIdentifier: string,
      messageId: string,
    ): Promise<DesktopRoomMessage | null> =>
      getDesktopRoomMessage(roomIdentifier, messageId),
  );
  targetIpcMain.handle(
    "desktop:room:get-messages-before",
    async (
      _event,
      roomIdentifier: string,
      beforeMessageId: string,
      limit?: number,
    ): Promise<DesktopRoomMessagesPage> =>
      getDesktopRoomMessagesBefore(roomIdentifier, beforeMessageId, limit),
  );
  targetIpcMain.handle(
    "desktop:room:get-threads",
    async (
      _event,
      roomIdentifier: string,
      filter?: DesktopRoomThreadInboxFilter,
      beforeMessageId?: string | null,
      limit?: number,
    ): Promise<DesktopRoomThreadInboxPage> =>
      getDesktopRoomThreads(roomIdentifier, filter, beforeMessageId, limit),
  );
  targetIpcMain.handle(
    "desktop:room:get-thread",
    async (
      _event,
      roomIdentifier: string,
      threadRootId: string,
      beforeMessageId?: string | null,
      limit?: number,
    ): Promise<DesktopRoomThreadPage> =>
      getDesktopRoomThread(roomIdentifier, threadRootId, beforeMessageId, limit),
  );
  targetIpcMain.handle(
    "desktop:room:mark-thread-read",
    async (
      _event,
      roomIdentifier: string,
      threadRootId: string,
      messageId?: string | null,
    ): Promise<DesktopRoomThreadReadResult> =>
      markDesktopRoomThreadRead(roomIdentifier, threadRootId, messageId),
  );
  targetIpcMain.handle(
    "desktop:room:get-reasoning-session",
    async (
      _event,
      roomIdentifier: string,
      sessionId: string,
    ): Promise<DesktopReasoningSessionDetail> =>
      getDesktopReasoningSession(roomIdentifier, sessionId),
  );
  targetIpcMain.handle("desktop:room:read-attachment-text", (_event, href: unknown) => readDesktopAttachmentText(href));
  targetIpcMain.handle("desktop:room:download-attachment", (event, href: unknown) => {
    if (!isDesktopAttachmentHref(href)) throw new Error("This attachment is unavailable.");
    event.sender.downloadURL(href);
  });
  targetIpcMain.handle(
    "desktop:room:choose-attachments",
    async (_event, limit: unknown): Promise<DesktopChosenAttachment[]> =>
      chooseDesktopAttachmentFiles(typeof limit === "number" ? limit : undefined),
  );
  targetIpcMain.handle(
    "desktop:room:stage-chosen-attachments",
    async (
      _event,
      roomIdentifier: string,
      tokens: string[],
    ): Promise<DesktopStagedAttachment[]> =>
      stageChosenDesktopAttachments(roomIdentifier, Array.isArray(tokens) ? tokens.filter((token) => typeof token === "string") : []),
  );
  targetIpcMain.handle(
    "desktop:room:stage-dropped-attachment-contents",
    async (
      _event,
      roomIdentifier: string,
      files: DesktopDroppedAttachmentContent[],
    ): Promise<DesktopStagedAttachment[]> =>
      stageDroppedDesktopAttachmentContents(roomIdentifier, files),
  );
  targetIpcMain.handle(
    "desktop:room:open-html-demo",
    async (event, href: unknown, fileName: unknown, senderLabel: unknown): Promise<void> => {
      assertHtmlDemoSender(event);
      await openHtmlDemo({ href, fileName, senderLabel });
    },
  );
  targetIpcMain.handle(
    "desktop:room:prepare-inline-html-demo",
    async (event, href: unknown): Promise<DesktopInlineHtmlDemoLease> => {
      assertHtmlDemoSender(event);
      return prepareInlineHtmlDemo(href);
    },
  );
  targetIpcMain.handle(
    "desktop:room:release-inline-html-demo",
    async (event, url: unknown): Promise<void> => {
      assertHtmlDemoSender(event);
      releaseInlineHtmlDemo(url);
    },
  );
  targetIpcMain.handle(
    "desktop:room:set-inline-demo-width",
    async (event, url: unknown, frameWidth: unknown): Promise<number> => {
      assertHtmlDemoSender(event);
      return setInlineHtmlDemoWidth(url, frameWidth);
    },
  );
  targetIpcMain.handle(
    "desktop:room:inline-demo-anchor-at",
    async (event, url: unknown, x: unknown, y: unknown) => {
      assertHtmlDemoSender(event);
      return inlineHtmlDemoAnchorAt(url, x, y);
    },
  );
  targetIpcMain.handle(
    "desktop:room:live-demo-join",
    async (event, roomIdentifier: unknown, demoKey: unknown, leaseUrl: unknown): Promise<void> => {
      assertHtmlDemoSender(event);
      watchLiveDemoOwner(event.sender);
      joinLiveDemo(roomIdentifier, demoKey, leaseUrl);
    },
  );
  targetIpcMain.handle(
    "desktop:room:live-demo-leave",
    async (event, roomIdentifier: unknown, demoKey: unknown): Promise<void> => {
      assertHtmlDemoSender(event);
      leaveLiveDemo(roomIdentifier, demoKey);
    },
  );
  targetIpcMain.handle(
    "desktop:room:live-demo-send",
    async (event, roomIdentifier: unknown, frame: unknown): Promise<void> => {
      assertHtmlDemoSender(event);
      sendLiveDemoFrame(roomIdentifier, frame);
    },
  );
  targetIpcMain.handle(
    "desktop:room:list-demo-marks",
    async (event, roomIdentifier: unknown, demoKey: unknown): Promise<DesktopDemoMark[]> => {
      assertHtmlDemoSender(event);
      return listDesktopDemoMarks(roomIdentifier, demoKey);
    },
  );
  targetIpcMain.handle(
    "desktop:room:add-demo-mark",
    async (event, roomIdentifier: unknown, input: unknown): Promise<DesktopDemoMark> => {
      assertHtmlDemoSender(event);
      return addDesktopDemoMark(roomIdentifier, input);
    },
  );
  targetIpcMain.handle(
    "desktop:room:remove-demo-mark",
    async (event, roomIdentifier: unknown, markId: unknown): Promise<void> => {
      assertHtmlDemoSender(event);
      await removeDesktopDemoMark(roomIdentifier, markId);
    },
  );
  targetIpcMain.handle(
    "desktop:room:capture-demo-markup",
    async (event, roomIdentifier: unknown, rect: unknown, fileName: unknown): Promise<DesktopStagedAttachment> => {
      const mainWindow = assertHtmlDemoSender(event);
      return captureDesktopDemoMarkup(mainWindow, roomIdentifier, rect, fileName);
    },
  );
  targetIpcMain.handle(
    "desktop:room:discard-attachment",
    async (_event, roomIdentifier: string, uploadId: string): Promise<void> =>
      discardDesktopAttachment(roomIdentifier, uploadId),
  );
  targetIpcMain.handle(
    "desktop:room:start-stream",
    async (
      _event,
      roomIdentifier: string,
      afterMessageId?: string | null,
    ): Promise<void> => startDesktopRoomStream(roomIdentifier, afterMessageId),
  );
  targetIpcMain.handle(
    "desktop:room:repair-stream-delivery",
    async (
      _event,
      roomIdentifier: string,
      repair: DesktopRoomDeliveryRepair,
    ): Promise<void> => acknowledgeDesktopRoomStreamGapRepair(roomIdentifier, repair),
  );
  targetIpcMain.handle(
    "desktop:room:stop-stream",
    async (_event, roomIdentifier?: string | null): Promise<void> =>
      stopDesktopRoomStream(roomIdentifier),
  );
  targetIpcMain.handle(
    "desktop:room:send-message",
    async (
      _event,
      roomIdentifier: string,
      text: string,
      replyTo?: string | null,
      attachments?: Array<{ upload_id: string }>,
      threadRootId?: string | null,
      clientMessageId?: string | null,
      messageNamespace?: string | null,
      gif?: RoomGif | null,
    ): Promise<DesktopSendRoomMessageResult> =>
      sendDesktopRoomMessage(roomIdentifier, text, replyTo, attachments ?? [], threadRootId, clientMessageId, messageNamespace, gif),
  );
  targetIpcMain.handle(
    "desktop:room:save-outgoing-message",
    async (_event, input: DesktopSaveOutgoingMessageInput): Promise<DesktopPersistedOutgoingMessage> =>
      saveDesktopOutgoingMessage(input),
  );
  targetIpcMain.handle(
    "desktop:room:update-outgoing-message",
    async (_event, clientMessageId: string, input: DesktopUpdateOutgoingMessageInput): Promise<void> =>
      updateDesktopOutgoingMessage(clientMessageId, input),
  );
  targetIpcMain.handle(
    "desktop:room:delete-outgoing-message",
    async (_event, clientMessageId: string, options?: { discardAttachments?: boolean }): Promise<void> =>
      deleteDesktopOutgoingMessage(clientMessageId, options),
  );
  targetIpcMain.handle(
    "desktop:room:list-outgoing-messages",
    async (): Promise<DesktopPersistedOutgoingMessage[]> =>
      listDesktopOutgoingMessages(),
  );
  targetIpcMain.handle(
    "desktop:room:add-task",
    async (
      _event,
      roomIdentifier: string,
      input: DesktopTaskCreateInput,
    ): Promise<DesktopTaskMutationResult> =>
      addDesktopRoomTask(roomIdentifier, input),
  );
  targetIpcMain.handle(
    "desktop:room:update-task",
    async (
      _event,
      roomIdentifier: string,
      taskId: string,
      updates: {
        title?: string;
        description?: string;
        expected_content?: { title?: string; description?: string };
        status?: string;
        assignee?: string | null;
        pr_url?: string | null;
        external_ref?: string | null;
      },
    ): Promise<DesktopTaskMutationResult> =>
      updateDesktopRoomTask(roomIdentifier, taskId, updates),
  );
  targetIpcMain.handle(
    "desktop:room:get-task-mentions",
    async (_event, roomIdentifier: string, taskId: string): Promise<DesktopTaskMention[]> =>
      getDesktopRoomTaskMentions(roomIdentifier, taskId),
  );
  targetIpcMain.handle(
    "desktop:room:update-task-lease",
    async (
      _event,
      roomIdentifier: string,
      taskId: string,
      input: DesktopTaskLeaseActionInput,
    ): Promise<DesktopTaskMutationResult> =>
      updateDesktopRoomTaskLease(roomIdentifier, taskId, input),
  );
  targetIpcMain.handle(
    "desktop:room:update-task-review-lease",
    async (
      _event,
      roomIdentifier: string,
      taskId: string,
      input: DesktopTaskReviewLeaseActionInput,
    ): Promise<DesktopTaskMutationResult> =>
      updateDesktopRoomTaskReviewLease(roomIdentifier, taskId, input),
  );
  targetIpcMain.handle(
    "desktop:room:run-task-worker-action",
    async (
      _event,
      roomIdentifier: string,
      taskId: string,
      input: DesktopTaskWorkerActionInput,
    ): Promise<DesktopTaskMutationResult> =>
      runDesktopRoomTaskWorkerAction(roomIdentifier, taskId, input),
  );
  targetIpcMain.handle(
    "desktop:room:run-task-review-worker-action",
    async (
      _event,
      roomIdentifier: string,
      taskId: string,
      input: DesktopTaskReviewWorkerActionInput,
    ): Promise<DesktopTaskMutationResult> =>
      runDesktopRoomTaskReviewWorkerAction(roomIdentifier, taskId, input),
  );
  targetIpcMain.handle("desktop:room:get-board-planning", async (_event, roomIdentifier: string) =>
    getDesktopBoardPlanning(roomIdentifier));
  targetIpcMain.handle("desktop:room:update-board-planning", async (_event, roomIdentifier: string, input: BoardPlanningUpdate) =>
    updateDesktopBoardPlanning(roomIdentifier, input));
  targetIpcMain.handle(
    "desktop:room:get-board-governance",
    async (_event, roomIdentifier: string) => isDesktopSmokeCheck()
      ? desktopSmokeBoardGovernance()
      : getDesktopBoardGovernance(roomIdentifier),
  );
  targetIpcMain.handle(
    "desktop:room:assign-board-manager",
    async (_event, roomIdentifier: string, input: DesktopBoardGovernanceAssignManagerInput) =>
      assignDesktopBoardManager(roomIdentifier, input),
  );
  targetIpcMain.handle(
    "desktop:room:release-board-manager",
    async (_event, roomIdentifier: string, input?: DesktopBoardGovernanceReleaseManagerInput) =>
      releaseDesktopBoardManager(roomIdentifier, input ?? {}),
  );
  targetIpcMain.handle(
    "desktop:room:set-board-manager-mode",
    async (_event, roomIdentifier: string, input: DesktopBoardGovernanceSetModeInput) =>
      setDesktopBoardManagerMode(roomIdentifier, input),
  );
  targetIpcMain.handle(
    "desktop:room:decide-board-intent",
    async (
      _event,
      roomIdentifier: string,
      intentId: string,
      input: DesktopBoardIntentDecisionInput,
    ) => decideDesktopBoardIntent(roomIdentifier, intentId, input),
  );
  targetIpcMain.handle(
    "desktop:room:create-task-focus-room",
    async (
      _event,
      roomIdentifier: string,
      taskId: string,
    ): Promise<DesktopFocusRoomMutationResult> =>
      createDesktopTaskFocusRoom(roomIdentifier, taskId),
  );
  targetIpcMain.handle(
    "desktop:room:create-ad-hoc-focus-room",
    async (
      _event,
      roomIdentifier: string,
      title: string,
    ): Promise<DesktopFocusRoomMutationResult> =>
      createDesktopAdHocFocusRoom(roomIdentifier, title),
  );
  targetIpcMain.handle("desktop:room:get-conversation-routing", (_event, roomIdentifier: string) => getDesktopConversationRouting(roomIdentifier));
  targetIpcMain.handle("desktop:room:set-conversation-routing", (_event, roomIdentifier: string, enabled: boolean) => setDesktopConversationRouting(roomIdentifier, enabled));
  targetIpcMain.handle("desktop:room:get-expressions", (_event, room: string) => getDesktopExpressions(room));
  targetIpcMain.handle("desktop:room:set-expressions", (_event, room: string, enabled: boolean) => setDesktopExpressions(room, enabled));
  targetIpcMain.handle("desktop:room:get-history-summary-setting", (_event, room: string) => getDesktopHistorySummarySetting(room));
  targetIpcMain.handle("desktop:room:set-history-summary-setting", (_event, room: string, enabled: boolean) => setDesktopHistorySummarySetting(room, enabled));
  targetIpcMain.handle("desktop:room:search-gifs", (_event, room: string, query: string, offset?: number) => desktopGiphy(room, { query, offset }));
  targetIpcMain.handle("desktop:room:resolve-gif", (_event, room: string, id: string) => desktopGiphy(room, { id }));
  targetIpcMain.handle("desktop:room:get-reply-order", (_event, roomIdentifier: string) => getDesktopReplyOrder(roomIdentifier));
  targetIpcMain.handle("desktop:room:set-reply-order", (_event, roomIdentifier: string, enabled: boolean) => setDesktopReplyOrder(roomIdentifier, enabled));
  targetIpcMain.handle("desktop:room:get-message-link-previews", (_event, roomIdentifier: string, references) => getDesktopMessageLinkPreviews(roomIdentifier, references));
  targetIpcMain.handle("desktop:room:get-message-pins", (_event, roomIdentifier: string) => getDesktopMessagePins(roomIdentifier));
  targetIpcMain.handle("desktop:room:archive-agents", (_event, room: string, participantKeys: string[]) => archiveDesktopRoomAgents(room, participantKeys));
  targetIpcMain.handle("desktop:room:create-message-reminder", (_event, room: string, message: string, dueAt: string) => createDesktopMessageReminder(room, message, dueAt));
  targetIpcMain.handle("desktop:room:get-message-reminders", (_event, offset?: number) => getDesktopMessageReminders(offset));
  targetIpcMain.handle("desktop:room:delete-message-reminder", (_event, id: string) => deleteDesktopMessageReminder(id));
  targetIpcMain.handle("desktop:room:set-message-pin", (_event, roomIdentifier: string, messageId: string, pinned: boolean) => setDesktopMessagePin(roomIdentifier, messageId, pinned));
  targetIpcMain.handle("desktop:room:report-typing", (_event, room: string, input: unknown) => reportDesktopRoomTyping(room, input));
  targetIpcMain.handle("desktop:room:get-message-reactions", (_event, roomIdentifier: string, firstMessageId: string, lastMessageId: string) =>
    getDesktopMessageReactions(roomIdentifier, firstMessageId, lastMessageId));
  targetIpcMain.handle("desktop:room:set-message-reaction", (_event, roomIdentifier: string, messageId: string, emoji: string, reacted: boolean) =>
    setDesktopMessageReaction(roomIdentifier, messageId, emoji, reacted));
  targetIpcMain.handle("desktop:room:search-messages", (_event, roomIdentifier: string, query: string, beforeMessageId?: string | null) =>
    searchDesktopRoomMessages(roomIdentifier, query, beforeMessageId));
  targetIpcMain.handle("desktop:room-members:list", (_event, roomIdentifier: string) => listDesktopRoomMembers(roomIdentifier));
  targetIpcMain.handle("desktop:room-members:remove", (_event, roomIdentifier: string, accountId: string) => removeDesktopRoomMember(roomIdentifier, accountId));
  targetIpcMain.handle("desktop:room-members:set-role", (_event, roomIdentifier: string, accountId: string, role) => setDesktopRoomMemberRole(roomIdentifier, accountId, role));
  targetIpcMain.handle("desktop:room-members:request-join", (_event, roomIdentifier: string) => requestDesktopRoomJoin(roomIdentifier));
  targetIpcMain.handle("desktop:room-members:list-join-requests", (_event, roomIdentifier: string) => listDesktopRoomJoinRequests(roomIdentifier));
  targetIpcMain.handle("desktop:room-members:decide-join-request", (_event, roomIdentifier: string, requestId: string, decision) =>
    decideDesktopRoomJoinRequest(roomIdentifier, requestId, decision));
  targetIpcMain.handle("desktop:room-members:list-account-join-requests", () => listDesktopAccountRoomJoinRequests());
  targetIpcMain.handle("desktop:room-invites:create", (_event, roomIdentifier: string, platform: unknown, originRoomIdentifier: unknown) =>
    createDesktopRoomInvite(roomIdentifier, platform, typeof originRoomIdentifier === "string" ? originRoomIdentifier : null));
  targetIpcMain.handle("desktop:room-invites:list", (_event, roomIdentifier: string) => listDesktopRoomInvites(roomIdentifier));
  targetIpcMain.handle("desktop:room-invites:cancel", (_event, roomIdentifier: string, inviteId: string) => cancelDesktopRoomInvite(roomIdentifier, inviteId));
  targetIpcMain.handle("desktop:room-invites:list-rooms", () => listDesktopBotInviteRooms());
  // A `letagents://in/<room>` link that arrived before this window's renderer loaded.
  targetIpcMain.handle("desktop:room:take-pending-link", () => takePendingRoomLink());
  targetIpcMain.handle("desktop:room:get-account-activity", () => getAccountActivityState());
  targetIpcMain.handle("desktop:room:restart-account-activity", () => restartAccountActivityStream());
  targetIpcMain.handle("desktop:room:stop-account-activity", () => stopAccountActivityStream());
  targetIpcMain.handle("desktop:room:get-github-event-filter", (_event, roomIdentifier: string) => getDesktopGitHubEventFilter(roomIdentifier));
  targetIpcMain.handle("desktop:room:set-github-event-filter", (_event, roomIdentifier: string, enabledKinds: unknown) => setDesktopGitHubEventFilter(roomIdentifier, enabledKinds));
  targetIpcMain.handle("desktop:room:get-agent-guidelines", (_event, roomIdentifier: string) => getDesktopRoomAgentGuidelines(roomIdentifier));
  targetIpcMain.handle("desktop:room:list-notification-preferences", () => listDesktopRoomNotificationPreferences());
  targetIpcMain.handle("desktop:room:get-notification-preference", (_event, identifier: string) => getDesktopRoomNotificationPreference(identifier));
  targetIpcMain.handle("desktop:room:set-notification-preference", (_event, identifier: string, change: RoomNotificationPreferenceChange) => setDesktopRoomNotificationPreference(identifier, change));
  targetIpcMain.handle("desktop:room:set-agent-guidelines", (_event, roomIdentifier: string, guidelines: unknown) => setDesktopRoomAgentGuidelines(roomIdentifier, guidelines));
  targetIpcMain.handle("desktop:room:get-wake-rules", (_event, roomIdentifier: string) => getDesktopRoomWakeRules(roomIdentifier));
  targetIpcMain.handle("desktop:room:cancel-wake-rule", (_event, roomIdentifier: string, ruleId: string) => cancelDesktopRoomWakeRule(roomIdentifier, ruleId));
  targetIpcMain.handle("desktop:room:restore-wake-rule", (_event, roomIdentifier: string, ruleId: string) => restoreDesktopRoomWakeRule(roomIdentifier, ruleId));
  targetIpcMain.handle("desktop:room:list-wake-webhook-agents", (_event, roomIdentifier: string) => listDesktopRoomWakeWebhookAgents(roomIdentifier));
  targetIpcMain.handle("desktop:room:add-wake-webhook-rule", (_event, roomIdentifier: string, agentKey: string, input: import("../../../../../shared/wake-rules.mjs").WakeWebhookFormInput) =>
    addDesktopRoomWakeWebhookRule(roomIdentifier, agentKey, input));
  targetIpcMain.handle("desktop:room:test-wake-rule", (_event, roomIdentifier: string, ruleId: string) => testDesktopRoomWakeRule(roomIdentifier, ruleId));
  targetIpcMain.handle(
    "desktop:room:update-focus-room-settings",
    async (
      _event,
      roomIdentifier: string,
      focusKey: string,
      settings: DesktopFocusRoomSettingsPatch,
    ): Promise<DesktopFocusRoomMutationResult> =>
      updateDesktopFocusRoomSettings(roomIdentifier, focusKey, settings),
  );
  targetIpcMain.handle(
    "desktop:room:conclude-focus-room",
    async (
      _event,
      roomIdentifier: string,
      focusKey: string,
      summary: string,
      details: DesktopFocusRoomConclusionDetails | null,
      quickClose: boolean,
    ): Promise<DesktopFocusRoomMutationResult> =>
      concludeDesktopFocusRoom(roomIdentifier, focusKey, summary, details, quickClose),
  );
  targetIpcMain.handle(
    "desktop:room:archive-focus-room",
    async (
      _event,
      roomIdentifier: string,
      focusKey: string,
    ): Promise<DesktopFocusRoomMutationResult> =>
      archiveDesktopFocusRoom(roomIdentifier, focusKey),
  );
  targetIpcMain.handle(
    "desktop:room:rename",
    async (
      _event,
      roomIdentifier: string,
      displayName: string,
    ): Promise<DesktopRoomInfo> =>
      renameDesktopRoom(roomIdentifier, displayName),
  );
  targetIpcMain.handle(
    "desktop:room:create-invite-room",
    async (_event, options?: DesktopInviteRoomOptions): Promise<DesktopInviteRoomCreation> => createDesktopInviteRoom(options),
  );
  targetIpcMain.handle(
    "desktop:room:get-pull-request-diff",
    (_event, roomIdentifier: string, number: number) => getDesktopPullRequestDiff(roomIdentifier, number),
  );
  targetIpcMain.handle(
    "desktop:room:get-github-events",
    async (
      _event,
      roomIdentifier: string,
      query?: DesktopGitHubEventsQuery,
    ): Promise<DesktopGitHubEventsPage> =>
      getDesktopGitHubEvents(roomIdentifier, query),
  );
  targetIpcMain.handle(
    "desktop:room:get-artifacts",
    async (
      _event,
      roomIdentifier: string,
    ): Promise<DesktopRoomSharedArtifact[]> =>
      getDesktopRoomArtifacts(roomIdentifier),
  );
  targetIpcMain.handle(
    "desktop:room:get-github-integration-status",
    async (
      _event,
      roomIdentifier: string,
    ): Promise<DesktopGitHubIntegrationStatus> =>
      getDesktopGitHubIntegrationStatus(roomIdentifier),
  );
  targetIpcMain.handle(
    "desktop:room:open-github-install",
    async (
      _event,
      roomIdentifier: string,
    ): Promise<DesktopGitHubIntegrationActionResult> =>
      openDesktopGitHubInstall(roomIdentifier),
  );
  targetIpcMain.handle(
    "desktop:chat-storage:get-settings",
    async (): Promise<DesktopChatStorageSettings> => readChatStorageSettings(),
  );
  targetIpcMain.handle(
    "desktop:chat-storage:set-mode",
    async (
      _event,
      mode: DesktopChatStorageSettings["mode"],
    ): Promise<DesktopChatStorageSettings> => setChatStorageMode(mode),
  );
  targetIpcMain.handle(
    "desktop:chat-storage:get-room-storage",
    async (
      _event,
      roomIdentifier: string,
    ): Promise<DesktopRoomStorageState> =>
      getDesktopRoomStorage(roomIdentifier),
  );
  targetIpcMain.handle(
    "desktop:chat-storage:set-room-mode",
    async (
      _event,
      roomIdentifier: string,
      mode: DesktopRoomStorageOverrideMode,
    ): Promise<DesktopRoomStorageState> =>
      setDesktopRoomStorageMode(roomIdentifier, mode),
  );
  targetIpcMain.handle(
    "desktop:chat-storage:create-local-room",
    async (
      _event,
      input?: { displayName?: string | null },
    ): Promise<DesktopLocalRoomMutationResult> =>
      createDesktopLocalRoom(input ?? {}),
  );
  targetIpcMain.handle(
    "desktop:chat-storage:fork-room-to-local",
    async (
      _event,
      roomIdentifier: string,
    ): Promise<DesktopLocalRoomMutationResult> =>
      forkDesktopRoomToLocal(roomIdentifier),
  );
  targetIpcMain.handle(
    "desktop:chat-storage:publish-local-room",
    async (
      _event,
      roomIdentifier: string,
    ): Promise<DesktopLocalChatSyncResult> =>
      publishDesktopLocalRoom(roomIdentifier),
  );
  targetIpcMain.handle(
    "desktop:chat-storage:sync-local-room",
    async (
      _event,
      roomIdentifier: string,
    ): Promise<DesktopLocalChatSyncResult> =>
      syncDesktopLocalChatRoom(roomIdentifier),
  );
}

/** Demos, live demos and their marks run only for the app's own window, never for a demo page or another window. */
function assertHtmlDemoSender(event: IpcMainInvokeEvent): NonNullable<ReturnType<typeof getMainWindow>> {
  const mainWindow = getMainWindow();
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Demos open only from the main window.");
  return mainWindow;
}
