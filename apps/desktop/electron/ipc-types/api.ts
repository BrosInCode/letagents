import type { RoomGif, RoomExpressionsSetting } from "../../../../shared/room-expressions.mjs";
export interface DesktopRoomDeletionPreview {
  children: Array<{ roomIdentifier: string; displayName: string }>;
  counts: { messages: number; threads: number; tasks: number; files: number } | null;
  localOnly?: boolean;
}
export interface DesktopConversationRoutingSettings { enabled: boolean; available: boolean; can_manage: boolean; }
/** "Answer in turns": enabled is the room's sequential reply order; off (parallel) by default. */
export interface DesktopReplyOrderSettings { enabled: boolean; can_manage: boolean; }
/** Reactions of the messages in a requested range, in the shape the shared reaction store reads. */
export interface DesktopMessageReactionsRange {
  /** Only reacted messages appear. */
  reactions: Record<string, MessageReaction[]>;
  /** The emoji the signed-in person reacted with, per message. */
  viewer_reactions?: Record<string, string[]>;
  /** Null when the whole range was read; otherwise the message to continue from. */
  next_first_message_id: string | null;
}
/** The message's reactions after the viewer added or removed one. */
export interface DesktopMessageReactionChange { changed: boolean; reactions: MessageReaction[]; }
/** One page of a room history search, newest first; the shape the shared search controller reads. */
export interface DesktopRoomMessageSearchPage { terms: string[]; messages: DesktopRoomMessage[]; has_more: boolean; next_before: string | null; }
import type { ConversationApi } from "../../../../shared/conversation-contracts.mjs";
import type { DesktopAccountActivityState } from "./account-activity.js";
import type { DesktopAgentAsk, DesktopAgentAskLink, DesktopAgentAskModel, DesktopAgentAskProposal, DesktopAgentAskWorkspace, DesktopAskResult, DesktopCreateAgentAskInput, DesktopGiveAgentInput } from "./asks.js";
import type { GitHubRoomChatEventFilter, GitHubRoomChatEventKind, RoomAgentGuidelines } from "../../../../shared/room-settings.mjs";
import type { RoomNotificationPreferenceChange, RoomNotificationPreferenceEntry, RoomNotificationPreferenceList } from "../../../../shared/room-notification-preferences.mjs";
import type { WakeRule, WakeRulePage, WakeRuleTestResult, WakeWebhookAgent, WakeWebhookFormInput } from "../../../../shared/wake-rules.mjs";
import type { MessageReaction } from "../../../../shared/message-reactions.mjs";
import type { KnowledgeInput, KnowledgePage, KnowledgeRecord, KnowledgeRevisionInput, KnowledgeType } from "../../../../shared/room-knowledge.mjs";
import type { DesktopAttentionRoom, DesktopNeedsYou } from "./knowledge.js";
import type { DesktopAuthPollResult, DesktopAuthStartResult, DesktopAuthStatus } from "./auth.js";
import type { DesktopNotificationStatus, DesktopNotificationTarget } from "./notifications.js";
import type {
  DesktopProvisionSupervisorGrantInput,
  DesktopSecureStorageStatus,
  DesktopSupervisorGrantMetadata,
} from "./supervisor-grant.js";
import type {
  DesktopAppInfo,
  DesktopGitHubPullRequestStats,
  DesktopRepoWorktreeResult,
  DiagnosticsSnapshot,
  RepoStatus,
  WorkerSnapshot,
} from "./core.js";
import type {
  DesktopAppAgentActionMetadata,
  DesktopAppAgentRunInput,
  DesktopAppAgentRunResult,
  DesktopAppAgentSaveSettingsInput,
  DesktopAppAgentSettingsStatus,
} from "./app-agent.js";
import type {
  DesktopAgentProvider,
  DesktopAgentProviderId,
  DesktopAgentProviderModelsResult,
  DesktopAgentProviderPreflight,
  DesktopAgentProviderPreflightInput,
  DesktopAgentProviderSetupInput,
  DesktopAgentProviderSetupResult,
  DesktopProviderSignInUpdate,
  DesktopSupervisorAttemptDetail,
  DesktopSupervisorAgentConfiguration,
  DesktopSupervisorAgentConfigurationApplyInput,
  DesktopSupervisorAgentConfigurationApplyResult,
  DesktopSupervisorAgentConfigurationUpdateInput,
  DesktopSupervisorAgentConfigurationUpdateResult,
  DesktopSupervisorRoomMove,
  DesktopSupervisorCurrentRoomMoveInput,
  DesktopSupervisorRoomMoveOperationInput,
  DesktopSupervisorRoomMovePrepareInput,
  DesktopSupervisorCreateInput,
  DesktopSupervisorDaemonStatus,
  DesktopSupervisorDesiredState,
  DesktopSupervisorManifestEntry,
  DesktopSupervisorTurnControlInput,
  DesktopSupervisorTurnControlResolutionInput,
  DesktopSupervisorTurnControlResult,
  DesktopOpenModelSaveSettingsInput,
  DesktopOpenModelSettingsStatus,
  DesktopAgentCommitIdentitySettings,
} from "./agents.js";
import type { DesktopRentalApi } from "./rental.js";
import type { DesktopOrganizationApi } from "./organizations.js";
import type {
  DesktopAccountRoomActionResult,
  DesktopAccountRoomEntry,
  DesktopAccountRoomListOptions,
  DesktopDroppedAttachmentContent,
  DesktopFocusRoomConclusionDetails,
  DesktopDeleteOutgoingMessageOptions,
  DesktopPersistedOutgoingMessage,
  DesktopSaveOutgoingMessageInput,
  DesktopUpdateOutgoingMessageInput,
  DesktopFocusRoomMutationResult,
  DesktopFocusRoomSettingsPatch,
  DesktopGitHubEventsPage,
  DesktopGitHubEventsQuery,
  DesktopGitHubIntegrationActionResult,
  DesktopGitHubIntegrationStatus,
  DesktopChatStorageSettings,
  DesktopLocalRoomMutationResult,
  DesktopLocalChatSyncResult,
  DesktopRoomStorageOverrideMode,
  DesktopRoomStorageState,
  DesktopInviteRoomCreation,
  DesktopInviteRoomOptions,
  DesktopLegacyProjectBindingCandidate,
  DesktopProjectBinding,
  DesktopProjectBindingContext,
  DesktopProjectBindingMigrationResult,
  DesktopProjectConnectionResult,
  DesktopRepoRoomSelection,
  DesktopRoomInfo,
  DesktopRoomLatestMessage,
  DesktopMessageInfo,
  DesktopMessageReceipt,
  DesktopRoomMessage,
  DesktopRoomMessagesPage,
  DesktopRoomThreadInboxFilter,
  DesktopRoomThreadInboxPage,
  DesktopRoomThreadPage,
  DesktopRoomThreadReadResult,
  DesktopRoomLiveMetadata,
  DesktopRoomLiveMetadataOptions,
  DesktopRoomSnapshotOptions,
  DesktopRoomAgentWorkPollResult,
  DesktopRoomDeliveryRepair,
  DesktopRoomSharedArtifact,
  DesktopRoomSnapshot,
  DesktopRoomStreamEvent,
  DesktopInlineHtmlDemoEvent,
  DesktopInlineHtmlDemoLease,
  DesktopDemoMark,
  DesktopDemoMarkInput,
  DesktopLiveDemoAnchor,
  DesktopDemoSettings,
  DesktopLiveDemoClientFrame,
  DesktopLiveDemoEvent,
  DesktopWindowRect,
  DesktopAccountRoomJoinRequest,
  DesktopRoomJoinRequestDecision,
  DesktopRoomMemberList,
  DesktopRoomMembershipResult,
  RoomJoinRequest,
  RoomJoinRequestSummary,
  RoomMember,
  RoomMemberRole,
  DesktopSendRoomMessageResult,
  DesktopStagedAttachment,
  DesktopChosenAttachment,
} from "./room.js";
import type { DesktopMcpInstallManyResult, DesktopMcpInstallResult, DesktopMcpInstallState, DesktopMcpInstallTargetId } from "./setup.js";
import type {
  DesktopReasoningSessionDetail,
} from "./activity.js";
import type { DesktopUpdateStatus } from "./updates.js";
import type {
  DesktopTaskCreateInput,
  DesktopTaskLeaseActionInput,
  DesktopTaskMention,
  DesktopTaskTicket,
  DesktopMyWorkQuery,
  DesktopTrackerFilterInput,
  DesktopTaskMutationResult,
  DesktopTaskReviewLeaseActionInput,
  DesktopTaskReviewWorkerActionInput,
  DesktopTaskWorkerActionInput,
} from "./tasks.js";
import type {
  DesktopBoardGovernanceAssignManagerInput,
  DesktopBoardGovernanceMutationResult,
  DesktopBoardGovernanceReleaseManagerInput,
  DesktopBoardGovernanceSetModeInput,
  DesktopBoardGovernanceSnapshot,
  DesktopBoardIntentDecisionInput,
} from "./board-governance.js";

export type DesktopContentDeletion = { kind: "message" | "thread" | "task"; id: string } | { kind: "attachment"; id: string; attachmentId: string };

export interface DesktopApi {
  conversations: ConversationApi;
  organizations: DesktopOrganizationApi;
  ui: {
    onOpenSettings: (callback: () => void) => () => void;
    onOpenUpdates?: (callback: () => void) => () => void;
  };
  demos?: {
    getSettings: () => Promise<DesktopDemoSettings>;
    setCdnLibraries: (enabled: boolean) => Promise<DesktopDemoSettings>;
  };
  notifications: {
    activate?: (target: DesktopNotificationTarget) => Promise<boolean>;
    getStatus: () => Promise<DesktopNotificationStatus>;
    setBadgeCount?: (count: number) => Promise<void>;
    onReceived?: (callback: (target: DesktopNotificationTarget) => void) => () => void;
    setEnabled: (enabled: boolean) => Promise<DesktopNotificationStatus>;
    takePendingActivation: () => Promise<DesktopNotificationTarget | null>;
    onActivated: (callback: (target: DesktopNotificationTarget) => void) => () => void;
    onStatusChanged: (callback: (status: DesktopNotificationStatus) => void) => () => void;
  };
  app: {
    readWorkspaceReviewPage?: (input: import("../main/workspace-review.js").WorkspaceReviewPageRequest) => Promise<import("../../../../shared/workspace-diff.mjs").WorkspaceDiffPage>;
    closeWorkspaceReview?: (input: { requestId: string }) => Promise<void>;
    readWorkspaceReview?: (input: import("../main/workspace-review.js").WorkspaceReviewRequest) => Promise<import("../main/workspace-review.js").WorkspaceReviewResult>;
    resolveWorkspaceFiles?: (input: { roomId: string; agentKey: string; sourceMessageId: string; paths: string[] }) => Promise<Array<{ path: string; kind: "local" | "github"; url?: string }>>;
    openWorkspaceFile?: (input: { roomId: string; agentKey: string; sourceMessageId: string; paths: string[] }) => Promise<void>;
    getInfo: () => Promise<DesktopAppInfo>;
    openGitHubUrl: (url: string) => Promise<void>;
    openExternalUrl: (url: string) => Promise<void>;
    openCredentialStorage: () => Promise<void>;
    getGitHubPullRequestStats: (url: string) => Promise<DesktopGitHubPullRequestStats | null>;
  };
  maintenance?: {
    getStatus(): Promise<{ held: boolean; ready: boolean }>;
    restart(resume: boolean): Promise<void>;
  };
  updates?: {
    getStatus: () => Promise<DesktopUpdateStatus>;
    check: () => Promise<DesktopUpdateStatus>;
    install: () => Promise<DesktopUpdateStatus>;
    /** Cancel a restart that has stalled; the update stays ready. */
    cancelInstall?: () => Promise<DesktopUpdateStatus>;
    onStatusChanged: (callback: (status: DesktopUpdateStatus) => void) => () => void;
  };
  appAgent: {
    getSettingsStatus: () => Promise<DesktopAppAgentSettingsStatus>;
    saveSettings: (input: DesktopAppAgentSaveSettingsInput) => Promise<DesktopAppAgentSettingsStatus>;
    listActions: () => Promise<DesktopAppAgentActionMetadata[]>;
    run: (input: DesktopAppAgentRunInput) => Promise<DesktopAppAgentRunResult>;
  };
  openModel: {
    getSettingsStatus: () => Promise<DesktopOpenModelSettingsStatus>;
    saveSettings: (input: DesktopOpenModelSaveSettingsInput) => Promise<DesktopOpenModelSettingsStatus>;
  };
  agentCommitIdentity?: {
    getSettings: () => Promise<DesktopAgentCommitIdentitySettings>;
    setUseHostGitIdentity: (useHostGitIdentity: boolean) => Promise<DesktopAgentCommitIdentitySettings>;
  };
  room: {
    getNeedsYou?: (includeUpdates?: boolean) => Promise<DesktopNeedsYou>;
    /** One room's requests and, when asked, its pending board intents. */
    getNeedsYouRoom?: (room: string, includeBoardIntents: boolean) => Promise<Pick<DesktopAttentionRoom, "records" | "truncated" | "tasks" | "boardIntents">>;
    getKnowledge?: (room: string, type: KnowledgeType) => Promise<KnowledgePage>;
    createKnowledge?: (room: string, type: KnowledgeType, input: KnowledgeInput & { client_id: string }) => Promise<KnowledgeRecord>;
    reviseKnowledge?: (room: string, type: KnowledgeType, id: string, input: KnowledgeRevisionInput) => Promise<KnowledgeRecord>;
    getMemoryHistory?: (room: string, id: string) => Promise<KnowledgePage>;
    deleteContent: (roomIdentifier: string, input: DesktopContentDeletion) => Promise<void>;
    listAccountRooms: (options?: DesktopAccountRoomListOptions) => Promise<DesktopAccountRoomEntry[]>;
    updateAccountRoom: (
      roomIdentifier: string,
      updates: { pinned?: boolean; archived?: boolean }
    ) => Promise<DesktopAccountRoomActionResult>;
    leaveAccountRoom: (roomIdentifier: string) => Promise<DesktopAccountRoomActionResult>;
    getRoomDeletionPreview: (roomIdentifier: string) => Promise<DesktopRoomDeletionPreview>;
    deleteAccountRoom: (roomIdentifier: string, confirmation: string) => Promise<DesktopAccountRoomActionResult>;
    getSnapshot: (roomIdentifier?: string | null, options?: DesktopRoomSnapshotOptions) => Promise<DesktopRoomSnapshot>;
    /**
     * Optional: absent on a stale live bridge (renderer updated before the
     * preload was reloaded). Callers must skip gracefully when missing.
     */
    getLiveMetadata?: (
      roomIdentifier: string,
      options?: DesktopRoomLiveMetadataOptions,
    ) => Promise<DesktopRoomLiveMetadata>;
    /** Optional until the preload carrying retained room-work history reloads. */
    pollAgentWork?: (
      roomIdentifier: string,
      afterCursor?: string | null,
    ) => Promise<DesktopRoomAgentWorkPollResult>;
    getLatestMessages: (roomIdentifiers: string[]) => Promise<DesktopRoomLatestMessage[]>;
    getMessage: (roomIdentifier: string, messageId: string) => Promise<DesktopRoomMessage | null>;
    getMessageInfo: (roomIdentifier: string, messageId: string) => Promise<DesktopMessageInfo | null>;
    /** Receipts for the signed-in person's own messages among `messageIds`; other messages are left out. */
    getMessageReceipts?: (roomIdentifier: string, messageIds: string[]) => Promise<DesktopMessageReceipt[]>;
    /** The reply an agent suggested for this person's composer, or null. */
    getSuggestedReply?: (roomIdentifier: string) => Promise<{ messageId: string; agentKey: string; from: string; text: string } | null>;
    getMessagesAfter?: (roomIdentifier: string, afterMessageId: string | null) => Promise<{ messages: DesktopRoomMessage[]; hasMore: boolean }>;
    /** The account's server-side read points and unread counts; null from a server without them. */
    getAccountUnread?: () => Promise<import("./unread.js").DesktopAccountUnread | null>;
    /** Records that this account read a cloud room from one message (or only the last) up to a message, as the web does. */
    reportRoomRead?: (roomIdentifier: string, messageId: string, fromMessageId?: string | null) => Promise<void>;
    getMessagesBefore: (roomIdentifier: string, beforeMessageId: string, limit?: number) => Promise<DesktopRoomMessagesPage>;
    getThreads: (roomIdentifier: string, filter?: DesktopRoomThreadInboxFilter, beforeMessageId?: string | null, limit?: number) => Promise<DesktopRoomThreadInboxPage>;
    getThread: (roomIdentifier: string, threadRootId: string, beforeMessageId?: string | null, limit?: number) => Promise<DesktopRoomThreadPage>;
    markThreadRead: (roomIdentifier: string, threadRootId: string, messageId?: string | null) => Promise<DesktopRoomThreadReadResult>;
    getReasoningSession: (roomIdentifier: string, sessionId: string) => Promise<DesktopReasoningSessionDetail>;
    /** Open the file picker. Returns up to `limit` chosen files without uploading them. */
    readAttachmentText?: (href: string) => Promise<{ text: string } | { error: string }>;
    downloadAttachment?: (href: string) => Promise<void>;
    chooseAttachments: (limit: number) => Promise<DesktopChosenAttachment[]>;
    stageChosenAttachments: (roomIdentifier: string, tokens: string[]) => Promise<DesktopStagedAttachment[]>;
    stageDroppedAttachmentContents?: (
      roomIdentifier: string,
      files: DesktopDroppedAttachmentContent[]
    ) => Promise<DesktopStagedAttachment[]>;
    /** Open an HTML attachment in the locked demo window. */
    openHtmlDemo?: (href: string, fileName: string, senderLabel?: string | null) => Promise<void>;
    /** Prepare an HTML attachment to run inside its message, in the locked demo session. */
    prepareInlineHtmlDemo?: (href: string) => Promise<DesktopInlineHtmlDemoLease>;
    /** Release a prepared inline demo the chat no longer shows. Safe to call more than once. */
    releaseInlineHtmlDemo?: (url: string) => Promise<void>;
    onInlineHtmlDemoEvent?: (callback: (event: DesktopInlineHtmlDemoEvent) => void) => () => void;
    /**
     * Take part in a demo's live session. Main opens the room's live channel if
     * needed, joins the demo, and sends this app's cursor while the pointer is
     * over the demo's webview (`leaseUrl`). Joins survive reconnects until left.
     */
    liveDemoJoin?: (roomIdentifier: string, demoKey: string, leaseUrl: string | null) => Promise<void>;
    liveDemoLeave?: (roomIdentifier: string, demoKey: string) => Promise<void>;
    /** Send a `cur` or `ink` frame the chat owns (the pointer in draw mode). Other frame types are refused. */
    liveDemoSend?: (roomIdentifier: string, frame: DesktopLiveDemoClientFrame) => Promise<void>;
    onLiveDemoEvent?: (callback: (event: DesktopLiveDemoEvent) => void) => () => void;
    listDemoMarks?: (roomIdentifier: string, demoKey: string) => Promise<DesktopDemoMark[]>;
    addDemoMark?: (roomIdentifier: string, input: DesktopDemoMarkInput) => Promise<DesktopDemoMark>;
    removeDemoMark?: (roomIdentifier: string, markId: string) => Promise<void>;
    /** Lay a running inline demo out at LIVE_DEMO.width CSS px, scaled to `frameWidth`. Returns the scale. */
    setInlineDemoWidth?: (leaseUrl: string, frameWidth: number) => Promise<number>;
    /** The element under a point of a running live demo (demo space), for a new pin; null when there is none to name. */
    inlineDemoAnchorAt?: (leaseUrl: string, x: number, y: number) => Promise<DesktopLiveDemoAnchor | null>;
    /** Capture `rect` of the app window (demo and marks) and stage it as an image for a thread reply. */
    captureDemoMarkup?: (roomIdentifier: string, rect: DesktopWindowRect, fileName: string) => Promise<DesktopStagedAttachment>;
    discardAttachment: (roomIdentifier: string, uploadId: string) => Promise<void>;
    startStream: (roomIdentifier: string, afterMessageId?: string | null) => Promise<void>;
    repairStreamDelivery?: (
      roomIdentifier: string,
      repair: DesktopRoomDeliveryRepair,
    ) => Promise<void>;
    stopStream: (roomIdentifier?: string | null) => Promise<void>;
    onStreamEvent: (callback: (event: DesktopRoomStreamEvent) => void) => () => void;
    sendMessage: (
      roomIdentifier: string,
      text: string,
      replyTo?: string | null,
      attachments?: Array<{ upload_id: string }>,
      threadRootId?: string | null,
      clientMessageId?: string | null,
      messageNamespace?: string | null,
      gif?: RoomGif | null
    ) => Promise<DesktopSendRoomMessageResult>;
    saveOutgoingMessage?: (input: DesktopSaveOutgoingMessageInput) => Promise<DesktopPersistedOutgoingMessage>;
    updateOutgoingMessage?: (clientMessageId: string, input: DesktopUpdateOutgoingMessageInput) => Promise<void>;
    deleteOutgoingMessage?: (clientMessageId: string, options?: DesktopDeleteOutgoingMessageOptions) => Promise<void>;
    listOutgoingMessages?: () => Promise<DesktopPersistedOutgoingMessage[]>;
    addTask: (roomIdentifier: string, input: DesktopTaskCreateInput) => Promise<DesktopTaskMutationResult>;
    updateTask: (
      roomIdentifier: string,
      taskId: string,
      updates: { title?: string; description?: string; expected_content?: { title?: string; description?: string }; status?: string; assignee?: string | null; pr_url?: string | null; external_ref?: string | null }
    ) => Promise<DesktopTaskMutationResult>;
    getTaskMentions: (roomIdentifier: string, taskId: string) => Promise<DesktopTaskMention[]>;
    getTaskTicket: (roomIdentifier: string, taskId: string) => Promise<DesktopTaskTicket | null>;
    /** Cards that are the account's work across its rooms. Optional so a newer renderer degrades on an older main process. */
    getMyWork?: (query?: DesktopMyWorkQuery) => Promise<import("../../../../shared/ticket-connectors.mjs").MyWorkPage>;
    /** PR6: Jev reads who a My work card waits on. Optional so a newer renderer degrades on an older main process. */
    askMyWorkNeedsMe?: (roomId: string, taskId: string) => Promise<import("../../../../shared/ticket-connectors.mjs").MyWorkJevNeedsMe>;
    /** My work: Claude Code sessions and Codex threads on this computer, in bound project folders. Read on this computer only. */
    getMyWorkLocalSessions?: () => Promise<import("../../../../shared/ticket-connectors.mjs").MyWorkLocalSession[]>;
    /** Opens one of those sessions in Claude Code or Codex. */
    openMyWorkLocalSession?: (provider: import("../../../../shared/ticket-connectors.mjs").MyWorkSessionProvider, id: string) => Promise<void>;
    /** PR6: accept or reject a Jev suggestion on a card (a room admin). */
    decideTaskJevLink?: (roomIdentifier: string, taskId: string, prUrl: string, decision: "accept" | "reject") => Promise<void>;
    /** Room ticket filters (ticket connectors). Local rooms have none. */
    listTrackerFilters: (roomIdentifier: string) => Promise<import("../../../../shared/ticket-connectors.mjs").RoomTrackerFilterList>;
    saveTrackerFilter: (roomIdentifier: string, input: DesktopTrackerFilterInput) => Promise<import("../../../../shared/ticket-connectors.mjs").RoomTrackerFilterList>;
    setTrackerFilterEnabled: (roomIdentifier: string, id: string, enabled: boolean) => Promise<import("../../../../shared/ticket-connectors.mjs").RoomTrackerFilterList>;
    removeTrackerFilter: (roomIdentifier: string, id: string) => Promise<import("../../../../shared/ticket-connectors.mjs").RoomTrackerFilterList>;
    testTrackerFilter: (roomIdentifier: string, input: DesktopTrackerFilterInput) => Promise<import("../../../../shared/ticket-connectors.mjs").RoomTrackerFilterTestResult>;
    updateTaskLease: (
      roomIdentifier: string,
      taskId: string,
      input: DesktopTaskLeaseActionInput
    ) => Promise<DesktopTaskMutationResult>;
    updateTaskReviewLease: (
      roomIdentifier: string,
      taskId: string,
      input: DesktopTaskReviewLeaseActionInput
    ) => Promise<DesktopTaskMutationResult>;
    runTaskWorkerAction: (
      roomIdentifier: string,
      taskId: string,
      input: DesktopTaskWorkerActionInput
    ) => Promise<DesktopTaskMutationResult>;
    runTaskReviewWorkerAction: (
      roomIdentifier: string,
      taskId: string,
      input: DesktopTaskReviewWorkerActionInput
    ) => Promise<DesktopTaskMutationResult>;
    /** Native board planning; optional for a renderer talking to an older desktop bridge. */
    getBoardPlanning?: (roomIdentifier: string) => Promise<import("../../../../shared/board-planning.mjs").BoardPlanningSnapshot>;
    updateBoardPlanning?: (roomIdentifier: string, input: import("../../../../shared/board-planning.mjs").BoardPlanningUpdate) => Promise<import("../../../../shared/board-planning.mjs").BoardPlanningSnapshot>;
    getBoardGovernance: (roomIdentifier: string) => Promise<DesktopBoardGovernanceSnapshot>;
    assignBoardManager: (
      roomIdentifier: string,
      input: DesktopBoardGovernanceAssignManagerInput
    ) => Promise<DesktopBoardGovernanceMutationResult>;
    releaseBoardManager: (
      roomIdentifier: string,
      input?: DesktopBoardGovernanceReleaseManagerInput
    ) => Promise<DesktopBoardGovernanceMutationResult>;
    setBoardManagerMode: (
      roomIdentifier: string,
      input: DesktopBoardGovernanceSetModeInput
    ) => Promise<DesktopBoardGovernanceMutationResult>;
    decideBoardIntent: (
      roomIdentifier: string,
      intentId: string,
      input: DesktopBoardIntentDecisionInput
    ) => Promise<DesktopBoardGovernanceMutationResult>;
    createTaskFocusRoom: (
      roomIdentifier: string,
      taskId: string
    ) => Promise<DesktopFocusRoomMutationResult>;
    createAdHocFocusRoom: (
      roomIdentifier: string,
      title: string
    ) => Promise<DesktopFocusRoomMutationResult>;
    getConversationRouting: (roomIdentifier: string) => Promise<DesktopConversationRoutingSettings>;
    /** Who is working in each of the account's rooms, and each room's latest message. */
    getAccountActivity?: () => Promise<DesktopAccountActivityState>;
    /** Opens the account's activity stream, or reopens it to watch a changed set of rooms. */
    restartAccountActivity?: () => Promise<void>;
    stopAccountActivity?: () => Promise<void>;
    onAccountActivity?: (callback: (state: DesktopAccountActivityState) => void) => () => void;
    setConversationRouting: (roomIdentifier: string, enabled: boolean) => Promise<DesktopConversationRoutingSettings>;
    getExpressions: (roomIdentifier: string) => Promise<RoomExpressionsSetting>;
    setExpressions: (roomIdentifier: string, enabled: boolean) => Promise<RoomExpressionsSetting>;
    getHistorySummarySetting: (roomIdentifier: string) => Promise<import("../../../../shared/room-history-summary.mjs").RoomHistorySummarySetting>;
    setHistorySummarySetting: (roomIdentifier: string, enabled: boolean) => Promise<import("../../../../shared/room-history-summary.mjs").RoomHistorySummarySetting>;
    searchGifs: (roomIdentifier: string, query: string, offset?: number) => Promise<import("../../../../shared/giphy-client.mjs").GiphyResult>;
    resolveGif: (roomIdentifier: string, id: string) => Promise<import("../../../../shared/giphy-client.mjs").GiphyResult>;
    getReplyOrder: (roomIdentifier: string) => Promise<DesktopReplyOrderSettings>;
    setReplyOrder: (roomIdentifier: string, enabled: boolean) => Promise<DesktopReplyOrderSettings>;
    /** Cloud rooms only. Optional so a renderer newer than its main process degrades to no reactions. */
    getMessageLinkPreviews?: (roomIdentifier: string, references: import("../../../../shared/message-link-previews.mjs").LinkPreviewReference[]) => Promise<import("../../../../shared/message-link-previews.mjs").MessageLinkPreviewsResponse>;
    getMessagePins?: (roomIdentifier: string) => Promise<import("../../../../shared/message-pins.mjs").MessagePinsResponse>;
    createMessageReminder?: (room: string, message: string, dueAt: string) => Promise<{ reminder: import("./reminders.js").DesktopMessageReminder }>;
    getMessageReminders?: (offset?: number) => Promise<import("./reminders.js").DesktopMessageRemindersPage>;
    deleteMessageReminder?: (id: string) => Promise<{ ok: boolean }>;
    setMessagePin?: (roomIdentifier: string, messageId: string, pinned: boolean) => Promise<import("../../../../shared/message-pins.mjs").MessagePinMutationResponse>;
    reportTyping?: (roomIdentifier: string, input: import("../../../../shared/room-typing.mjs").TypingReport) => Promise<void>;
    getMessageReactions?: (roomIdentifier: string, firstMessageId: string, lastMessageId: string) => Promise<DesktopMessageReactionsRange>;
    setMessageReaction?: (roomIdentifier: string, messageId: string, emoji: string, reacted: boolean) => Promise<DesktopMessageReactionChange>;
    /** Cloud rooms only. Optional so a renderer newer than its main process keeps its in-place find. */
    searchMessages?: (roomIdentifier: string, query: string, beforeMessageId?: string | null) => Promise<DesktopRoomMessageSearchPage>;
    getGitHubEventFilter: (roomIdentifier: string) => Promise<GitHubRoomChatEventFilter>;
    setGitHubEventFilter: (roomIdentifier: string, enabledKinds: GitHubRoomChatEventKind[]) => Promise<GitHubRoomChatEventFilter>;
    getAgentGuidelines: (roomIdentifier: string) => Promise<RoomAgentGuidelines>;
    listNotificationPreferences: () => Promise<RoomNotificationPreferenceList>;
    getNotificationPreference: (identifier: string) => Promise<RoomNotificationPreferenceEntry>;
    setNotificationPreference: (identifier: string, change: RoomNotificationPreferenceChange) => Promise<RoomNotificationPreferenceEntry>;
    setAgentGuidelines: (roomIdentifier: string, guidelines: string) => Promise<RoomAgentGuidelines>;
    getWakeRules: (roomIdentifier: string) => Promise<WakeRulePage>;
    cancelWakeRule: (roomIdentifier: string, ruleId: string) => Promise<WakeRule>;
    restoreWakeRule: (roomIdentifier: string, ruleId: string) => Promise<WakeRule>;
    /** The webhook wake-up form in Room settings. Optional so a renderer newer than its main process keeps the rest of the panel. */
    listWakeWebhookAgents?: (roomIdentifier: string) => Promise<WakeWebhookAgent[]>;
    addWakeWebhookRule?: (roomIdentifier: string, agentKey: string, input: WakeWebhookFormInput) => Promise<{ rule: WakeRule; created: boolean }>;
    testWakeRule?: (roomIdentifier: string, ruleId: string) => Promise<WakeRuleTestResult>;
    updateFocusRoomSettings: (
      roomIdentifier: string,
      focusKey: string,
      settings: DesktopFocusRoomSettingsPatch
    ) => Promise<DesktopFocusRoomMutationResult>;
    concludeFocusRoom: (
      roomIdentifier: string,
      focusKey: string,
      summary: string,
      details: DesktopFocusRoomConclusionDetails | null,
      quickClose: boolean,
    ) => Promise<DesktopFocusRoomMutationResult>;
    archiveFocusRoom: (
      roomIdentifier: string,
      focusKey: string
    ) => Promise<DesktopFocusRoomMutationResult>;
    archiveAgents?: (roomIdentifier: string, participantKeys: string[]) => Promise<{ archivedParticipantKeys: string[]; skippedParticipantKeys: string[] }>;
    rename: (roomIdentifier: string, displayName: string) => Promise<DesktopRoomInfo>;
    createInviteRoom: (options?: DesktopInviteRoomOptions) => Promise<DesktopInviteRoomCreation>;
    getPullRequestDiff?: (roomIdentifier: string, number: number) => Promise<import("./room.js").DesktopPullRequestDiffResult>;
    getGitHubEvents: (
      roomIdentifier: string,
      query?: DesktopGitHubEventsQuery,
    ) => Promise<DesktopGitHubEventsPage>;
    getArtifacts?: (roomIdentifier: string) => Promise<DesktopRoomSharedArtifact[]>;
    getGitHubIntegrationStatus: (roomIdentifier: string) => Promise<DesktopGitHubIntegrationStatus>;
    openGitHubInstall: (roomIdentifier: string) => Promise<DesktopGitHubIntegrationActionResult>;
  };
  chatStorage: {
    getSettings: () => Promise<DesktopChatStorageSettings>;
    setMode: (mode: DesktopChatStorageSettings["mode"]) => Promise<DesktopChatStorageSettings>;
    getRoomStorage: (roomIdentifier: string) => Promise<DesktopRoomStorageState>;
    setRoomMode: (
      roomIdentifier: string,
      mode: DesktopRoomStorageOverrideMode
    ) => Promise<DesktopRoomStorageState>;
    createLocalRoom: (input?: { displayName?: string | null }) => Promise<DesktopLocalRoomMutationResult>;
    forkRoomToLocal: (roomIdentifier: string) => Promise<DesktopLocalRoomMutationResult>;
    publishLocalRoom: (roomIdentifier: string) => Promise<DesktopLocalChatSyncResult>;
    syncLocalRoom: (roomIdentifier: string) => Promise<DesktopLocalChatSyncResult>;
  };
  rental?: DesktopRentalApi;
  /** `letagents://in/<room>` links: the app opens that room (see shared/room-app-links.mjs). Absent on an older bridge. */
  links?: {
    takePendingRoom: () => Promise<import("../../../../shared/room-app-links.mjs").DesktopRoomLink | null>;
    onOpenRoom: (callback: (target: import("../../../../shared/room-app-links.mjs").DesktopRoomLink) => void) => () => void;
  };
  asks?: {
    listModels: () => Promise<DesktopAskResult<DesktopAgentAskModel[]>>;
    create: (input: DesktopCreateAgentAskInput) => Promise<DesktopAskResult<{ ask: DesktopAgentAsk; link: string }>>;
    listRoom: (roomId: string) => Promise<DesktopAskResult<DesktopAgentAsk[]>>;
    listMine: () => Promise<DesktopAskResult<DesktopAgentAsk[]>>;
    act: (askId: string, action: "cancel" | "accept" | "decline" | "remove") => Promise<DesktopAskResult<DesktopAgentAsk>>;
    preview: (token: string) => Promise<DesktopAskResult<DesktopAgentAskLink>>;
    workspace: (askId: string) => Promise<DesktopAskResult<DesktopAgentAskWorkspace>>;
    decide: (askId: string, proposalId: string, approve: boolean) => Promise<DesktopAskResult<DesktopAgentAskProposal>>;
    canGive: (providerId: string) => Promise<boolean>;
    give: (input: DesktopGiveAgentInput) => Promise<DesktopAskResult<DesktopAgentAsk>>;
    cantHelp: (token: string) => Promise<DesktopAskResult<void>>;
    takePendingLink: () => Promise<string | null>;
    onOpenLink: (callback: (token: string) => void) => () => void;
  };
  auth: {
    getStatus: () => Promise<DesktopAuthStatus>;
    startDeviceFlow: (roomIdentifier?: string | null) => Promise<DesktopAuthStartResult>;
    pollDeviceFlow: (requestId?: string | null) => Promise<DesktopAuthPollResult>;
    cancelDeviceFlow: () => Promise<DesktopAuthStatus>;
    openVerification: (url: string) => Promise<void>;
    signOut: () => Promise<DesktopAuthStatus>;
  };
  /**
   * Who may open a room. A room tied to a repository has no member list (its
   * GitHub roles decide), and a focus room uses the members of its parent.
   */
  roomMembers: {
    list: (roomIdentifier: string) => Promise<DesktopRoomMembershipResult<DesktopRoomMemberList>>;
    /** Removes a member (admins), or leaves the room when the account is your own. */
    remove: (roomIdentifier: string, accountId: string) => Promise<DesktopRoomMembershipResult<{ accountId: string }>>;
    setRole: (roomIdentifier: string, accountId: string, role: RoomMemberRole) => Promise<DesktopRoomMembershipResult<{ member: RoomMember }>>;
    /** Asks a room admin to let the signed-in account in. */
    requestJoin: (roomIdentifier: string) => Promise<DesktopRoomMembershipResult<{ joinRequest: RoomJoinRequestSummary }>>;
    /** Pending requests for one room (admins). */
    listJoinRequests: (roomIdentifier: string) => Promise<DesktopRoomMembershipResult<{ joinRequests: RoomJoinRequest[] }>>;
    /** Approve or decline (admins), or cancel your own request. */
    decideJoinRequest: (roomIdentifier: string, requestId: string, decision: DesktopRoomJoinRequestDecision) => Promise<DesktopRoomMembershipResult<{ joinRequest: RoomJoinRequestSummary }>>;
    /** Pending requests in every room where the signed-in account is an admin. */
    listAccountJoinRequests: () => Promise<DesktopRoomMembershipResult<{ joinRequests: DesktopAccountRoomJoinRequest[] }>>;
  };
  /**
   * "Invite a bot": one-use invite codes for members-only rooms. An admin's
   * invite lets the bot in; a member's asks the admins. Git Rooms take none.
   */
  roomInvites: {
    create: (roomIdentifier: string, platform: import("../../../../shared/room-invites.mjs").RoomInvitePlatform, originRoomIdentifier?: string | null) =>
      Promise<import("./room.js").DesktopBotInviteResult<import("./room.js").DesktopBotInviteCreation>>;
    /** This account's open invites for the room, or made from it for another room. */
    list: (roomIdentifier: string) => Promise<import("./room.js").DesktopBotInviteResult<{ invites: import("../../../../shared/room-invites.mjs").RoomInvite[] }>>;
    cancel: (roomIdentifier: string, inviteId: string) => Promise<import("./room.js").DesktopBotInviteResult<{ invite: import("../../../../shared/room-invites.mjs").RoomInvite }>>;
    /** The members-only rooms this account may invite a bot into. */
    listRooms: () => Promise<import("./room.js").DesktopBotInviteResult<{ rooms: import("./room.js").DesktopBotInviteRoom[] }>>;
  };
  /** Connectors: this account's tracker connections (Jira, Linear, GitHub Issues). */
  connectors: {
    /** `not_configured` when the server has no connector key; the app then shows that instead of an error. */
    list: () => Promise<import("../main/connectors.js").DesktopTrackerConnectionList>;
    /** Opens the tracker's consent page in the browser and resolves once the app finished connecting. */
    connectOAuth: (provider: import("../../../../shared/ticket-connectors.mjs").TrackerProvider) => Promise<import("../../../../shared/ticket-connectors.mjs").TrackerConnectionView>;
    cancelOAuth: () => Promise<void>;
    saveApiToken: (input: import("../../../../shared/ticket-connectors.mjs").TrackerApiTokenInput) => Promise<import("../../../../shared/ticket-connectors.mjs").TrackerConnectionView>;
    /** GitHub Issues: the LetAgents GitHub App installation that holds `owner/repo`. */
    connectGitHub: (repository: string) => Promise<import("../../../../shared/ticket-connectors.mjs").TrackerConnectionView>;
    test: (id: string) => Promise<import("../../../../shared/ticket-connectors.mjs").TrackerConnectionTestResult>;
    update: (id: string, patch: import("../../../../shared/ticket-connectors.mjs").TrackerConnectionPatch) => Promise<import("../../../../shared/ticket-connectors.mjs").TrackerConnectionView>;
    remove: (id: string) => Promise<void>;
    /** The webhook URL and signing secret to paste into the tracker. */
    webhook: (id: string) => Promise<import("../../../../shared/ticket-connectors.mjs").TrackerWebhookSetup>;
    /** Rules: a repo event that matches moves or comments on the ticket. */
    rules: {
      list: (id: string) => Promise<import("../../../../shared/ticket-connectors.mjs").TrackerRuleList>;
      create: (id: string, input: import("../../../../shared/ticket-connectors.mjs").TrackerRuleInput) => Promise<import("../../../../shared/ticket-connectors.mjs").TrackerRuleView>;
      /** Saves a new version. */
      update: (id: string, ruleId: string, input: import("../../../../shared/ticket-connectors.mjs").TrackerRuleInput) => Promise<import("../../../../shared/ticket-connectors.mjs").TrackerRuleView>;
      setEnabled: (id: string, ruleId: string, enabled: boolean) => Promise<import("../../../../shared/ticket-connectors.mjs").TrackerRuleView>;
      versions: (id: string, ruleId: string) => Promise<import("../../../../shared/ticket-connectors.mjs").TrackerRuleVersionView[]>;
      /** Saves an earlier version's content as the newest version. */
      rollback: (id: string, ruleId: string, version: number) => Promise<import("../../../../shared/ticket-connectors.mjs").TrackerRuleView>;
      remove: (id: string, ruleId: string) => Promise<void>;
      /** PR6: Jev turns a sentence into a rule for the editor; nothing is saved. */
      draft?: (id: string, sentence: string) => Promise<import("../../../../shared/ticket-connectors.mjs").TrackerRuleDraftResult>;
    };
    /** PR6: count, outcome and latency of Jev questions for the account's connections. */
    jevMetrics?: () => Promise<import("../../../../shared/ticket-connectors.mjs").TrackerJevMetrics>;
  };
  /** Pages pinned in a room's tab bar, each in its own sandboxed webview. */
  pages?: {
    /** The room's pinned pages in tab order; empty for a room with none. */
    list: (roomId: string) => Promise<import("./pages.js").DesktopRoomPage[]>;
    /** Load a page for one `<webview>`; the lease admits that webview once. */
    prepare: (roomId: string, pageId: string) => Promise<import("./pages.js").DesktopRoomPageLease>;
    release: (url: string) => Promise<void>;
    /** The page is in the room's active tab in a visible window; only that page may open, copy or ask. */
    setVisible: (url: string, visible: boolean) => Promise<void>;
    /** The app's light or dark mode, which pages follow. */
    setTheme: (mode: import("./pages.js").DesktopPageThemeMode) => Promise<void>;
    onEvent: (callback: (event: import("./pages.js").DesktopRoomPageEvent) => void) => () => void;
    /** Confirm sheets main asks the app to draw for a page, and sheets it takes back. */
    onConfirm: (callback: (message: import("./pages.js").DesktopPageConfirmMessage) => void) => () => void;
    answerConfirm: (id: string, answer: import("./pages.js").DesktopPageConfirmAnswer, remember: boolean) => Promise<void>;
    /** One page's registry detail and who made its live version. */
    info?: (roomId: string, pageId: string) => Promise<import("./pages.js").DesktopRoomPageInfo>;
    /** Room admins: make a page from an HTML attachment of a message in this room. */
    createFromAttachment?: (roomId: string, messageId: string, attachmentId: string) => Promise<import("./pages.js").DesktopRoomPageDetail>;
    /** Room admins: grant a version the capabilities chosen in the grant sheet; a waiting version goes live. */
    approve?: (roomId: string, pageId: string, version: number, capabilities: string[]) => Promise<import("./pages.js").DesktopRoomPageDetail>;
    /** Room admins: pin a live page as a room tab. */
    pin?: (roomId: string, pageId: string) => Promise<import("./pages.js").DesktopRoomPageDetail>;
    /** Room admins: make an earlier live version current again (Undo after an update). */
    setCurrent?: (roomId: string, pageId: string, version: number) => Promise<import("./pages.js").DesktopRoomPageDetail>;
  };
  /** Apps signed in to the remote MCP endpoint (https://letagents.chat/mcp) with OAuth. */
  mcpConnections: {
    list: () => Promise<{ connections: import("../main/mcp-connections.js").RemoteMcpConnectionView[] }>;
    /** Revokes the app's tokens and ends its remote MCP sessions. */
    disconnect: (id: string) => Promise<void>;
  };
  supervisorGrant: {
    get: () => Promise<DesktopSupervisorGrantMetadata | null>;
    getStorageStatus: () => Promise<DesktopSecureStorageStatus>;
    provision: (input: DesktopProvisionSupervisorGrantInput) => Promise<DesktopSupervisorGrantMetadata>;
    revoke: () => Promise<void>;
  };
  setup: {
    getMcpInstallState: () => Promise<DesktopMcpInstallState>;
    installMcpServer: (targetId: DesktopMcpInstallTargetId) => Promise<DesktopMcpInstallResult>;
    installMcpServers: (targetIds: DesktopMcpInstallTargetId[]) => Promise<DesktopMcpInstallManyResult>;
    completeMcpOnboarding: () => Promise<DesktopMcpInstallState>;
  };
  repos: {
    getStatus: (rootPath?: string | null) => Promise<RepoStatus>;
    startStatusWatch: (rootPath: string) => Promise<RepoStatus>;
    stopStatusWatch: () => Promise<void>;
    onStatusChanged: (callback: (status: RepoStatus) => void) => () => void;
    /** `newProjectRoom` is the creation flow: it refuses the home folder and the disk root. */
    openRoom: (rootPath: string, options?: { newProjectRoom?: boolean }) => Promise<DesktopRepoRoomSelection>;
    pickRoom: () => Promise<DesktopRepoRoomSelection>;
    pickProjectParent: () => Promise<string | null>;
    createProject: (parentPath: string, name: string) => Promise<DesktopRepoRoomSelection>;
    disconnectProject: (id: string) => Promise<void>;
    listProjectBindings: () => Promise<DesktopProjectBinding[]>;
    migrateProjectBindings: (
      candidates: DesktopLegacyProjectBindingCandidate[],
    ) => Promise<DesktopProjectBindingMigrationResult>;
    connectProject: (
      context: DesktopProjectBindingContext,
    ) => Promise<DesktopProjectConnectionResult>;
    createWorktree: (repoRoot: string, branch: string) => Promise<DesktopRepoWorktreeResult>;
    /** Share a local project room: read, then Git, GitHub repository, origin. Publish is chatStorage's. */
    getShareContext?: (roomIdentifier: string) => Promise<import("./room.js").DesktopShareProjectContext>;
    prepareShareGit?: (roomIdentifier: string) => Promise<{ initialized: boolean }>;
    createShareRepository?: (
      input: import("./room.js").DesktopShareRepositoryInput,
    ) => Promise<import("./room.js").DesktopShareRepositoryResult>;
    connectShareOrigin?: (roomIdentifier: string, repository: string) => Promise<{ added: boolean; fullName: string }>;
    undoShareOrigin?: (roomIdentifier: string, repository: string) => Promise<void>;
  };
  workers: {
    list: () => Promise<WorkerSnapshot[]>;
    listAgentProviders: () => Promise<DesktopAgentProvider[]>;
    listAgentProviderModels: (
      providerId: DesktopAgentProviderId,
      input?: DesktopAgentProviderPreflightInput
    ) => Promise<DesktopAgentProviderModelsResult>;
    runAgentProviderPreflight: (
      providerId: DesktopAgentProviderId,
      input?: DesktopAgentProviderPreflightInput
    ) => Promise<DesktopAgentProviderPreflight>;
    runAgentProviderSetup: (
      providerId: DesktopAgentProviderId,
      input: DesktopAgentProviderSetupInput
    ) => Promise<DesktopAgentProviderSetupResult>;
    /** Runs the provider's own sign-in; progress arrives through onProviderSignInUpdate. */
    startProviderSignIn: (providerId: DesktopAgentProviderId) => Promise<DesktopProviderSignInUpdate>;
    /** Gives the provider a code the user pasted from the browser. */
    submitProviderSignInCode: (providerId: DesktopAgentProviderId, code: string) => Promise<DesktopProviderSignInUpdate | null>;
    cancelProviderSignIn: (providerId: DesktopAgentProviderId) => Promise<void>;
    onProviderSignInUpdate: (callback: (update: DesktopProviderSignInUpdate) => void) => () => void;
  };
  supervisor: {
    listHostToolRules?: (agentId: string) => Promise<import("../../shared/host-tool-rules.js").HostToolRule[]>;
    revokeHostToolRule?: (input: { agentId: string; ruleId: string; revision: number }) => Promise<void>;
    listHostApprovals?: (roomIdentifier: string) => Promise<import("../../shared/host-approvals.js").DesktopHostApprovalSnapshot>;
    decideHostApproval?: (input: { id: string; decision: import("../../shared/host-approvals.js").HostApprovalSelection }) => Promise<import("../../shared/host-approvals.js").HostApprovalStatus>;
    getStatus: () => Promise<DesktopSupervisorDaemonStatus>;
    getServiceSnapshot?: () => Promise<import("./agents.js").DesktopSupervisorServiceSnapshot>;
    listAgents: (roomIdentifier?: string | null) => Promise<DesktopSupervisorManifestEntry[]>;
    createAgent: (input: DesktopSupervisorCreateInput) => Promise<DesktopSupervisorManifestEntry>;
    setDesiredState: (id: string, desiredState: DesktopSupervisorDesiredState) => Promise<DesktopSupervisorManifestEntry>;
    reconnectAgent: (input: import("./agents.js").DesktopSupervisorReconnectInput) => Promise<DesktopSupervisorManifestEntry>;
    recoverAgentRuntime: (input: import("./agents.js").DesktopSupervisorRuntimeRecoveryInput) => Promise<DesktopSupervisorManifestEntry>;
    retryRoomDelivery: (input: import("./agents.js").DesktopSupervisorRoomDeliveryRetryInput) => Promise<void>;
    restoreAgentConversation: (input: import("./agents.js").DesktopSupervisorConversationRestoreInput) => Promise<void>;
    skipRoomDelivery: (input: import("./agents.js").DesktopSupervisorRoomDeliverySkipInput) => Promise<void>;
    controlTurn: (input: DesktopSupervisorTurnControlInput) => Promise<DesktopSupervisorTurnControlResult>;
    resolveTurnControl: (input: DesktopSupervisorTurnControlResolutionInput) => Promise<DesktopSupervisorManifestEntry>;
    readAttempt: (id: string) => Promise<DesktopSupervisorAttemptDetail>;
    getAgentInspectorDetail: (input: import("./agents.js").DesktopSupervisorAgentInspectorDetailInput) => Promise<import("./agents.js").DesktopSupervisorAgentInspectorDetail>;
    getAgentConfiguration: (input: { entryId: string; daemonGeneration: number }) => Promise<DesktopSupervisorAgentConfiguration>;
    updateAgentConfiguration: (input: DesktopSupervisorAgentConfigurationUpdateInput) => Promise<DesktopSupervisorAgentConfigurationUpdateResult>;
    setAgentHomeHarness?: (input: import("./agents.js").DesktopSupervisorAgentHomeHarnessInput) => Promise<import("./agents.js").DesktopSupervisorAgentHomeHarnessResult>;
    setAgentLiveSharing?: (input: import("./agents.js").DesktopSupervisorAgentLiveSharingInput) => Promise<import("./agents.js").DesktopSupervisorAgentConfigurationUpdateResult>;
    /** Stop a command that an agent runs in the background (signed by the app). */
    stopBackgroundCommand?: (input: import("./agents.js").DesktopStopBackgroundCommandInput) => Promise<import("./agents.js").DesktopStopBackgroundCommandResult>;
    /** The newest values of one agent's background commands after a version; waits for a change. */
    watchBackgroundCommands?: (input: { entryId: string; afterVersion: number }) => Promise<import("./agents.js").DesktopBackgroundCommandsBatch>;
    applyAgentConfiguration: (input: DesktopSupervisorAgentConfigurationApplyInput) => Promise<DesktopSupervisorAgentConfigurationApplyResult>;
    prepareRoomMove: (input: DesktopSupervisorRoomMovePrepareInput) => Promise<DesktopSupervisorRoomMove>;
    commitRoomMove: (input: DesktopSupervisorRoomMoveOperationInput) => Promise<DesktopSupervisorRoomMove>;
    getRoomMove: (input: DesktopSupervisorRoomMoveOperationInput) => Promise<DesktopSupervisorRoomMove>;
    getCurrentRoomMove: (input: DesktopSupervisorCurrentRoomMoveInput) => Promise<DesktopSupervisorRoomMove | null>;
    retireAgent: (input: import("./agents.js").DesktopSupervisorRetirementInput) => Promise<import("./agents.js").DesktopSupervisorRetirementReceipt>;
    getRetirementStatus?: (input: { entryId: string; daemonGeneration: number }) => Promise<import("./agents.js").DesktopSupervisorRetirementStatus>;
    purgeAgent: (input: { entryId: string; daemonGeneration: number }) => Promise<{ outcome: "purged" | "invalid"; error?: string }>;
    onActivity: (callback: (event: { entryId: string; event: import("./agents.js").DesktopSupervisorActivityEvent }) => void) => () => void;
    /** Optional exact-room projection is applied before crossing contextBridge. */
    onState: (callback: (snapshot: import("./agents.js").DesktopSupervisorStateSnapshot) => void, roomIdentifier?: string) => () => void;
    /** Each supervisor state push as Needs you reads agents: not retired, without activity history. */
    onLiveAgents?: (callback: (entries: import("./agents.js").DesktopSupervisorManifestEntry[]) => void) => () => void;
    onRetirement?: (callback: (event: import("./agents.js").DesktopSupervisorRetirementEvent) => void) => () => void;
    /** Subscribe to ordered launch facts (task_84). Fold idempotently by `sequence`. */
    onLaunchEvent: (callback: (event: import("./launch-events.js").DesktopLaunchEvent) => void) => () => void;
    /** Replay a launch's facts after `afterSequence` (for modal reopen/restore). */
    getLaunchEvents: (launchId: string, afterSequence?: number | null) => Promise<import("./launch-events.js").DesktopLaunchEvent[]>;
    /** Subscribe to the focused agent's ephemeral live feed (reasoning/text/tool events). */
    onAgentStream: (callback: (batch: import("./agents.js").DesktopAgentStreamBatch) => void) => () => void;
    /** Focus the live feed on one agent, or clear it (null) when the inspector closes. */
    watchAgentStream: (entryId: string | null) => Promise<void>;
  };
  diagnostics: {
    getSnapshot: () => Promise<DiagnosticsSnapshot>;
  };
}
