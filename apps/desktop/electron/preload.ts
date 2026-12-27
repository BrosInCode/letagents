import type { RoomGif, RoomExpressionsSetting } from "../../../shared/room-expressions.mjs";
import { contextBridge, ipcRenderer } from "electron";
import type { DesktopApi, DesktopRoomLiveMetadataOptions, DesktopRoomSnapshotOptions } from "./ipc-types.js";

// Only the macOS main window uses a hidden native title bar. Apply its safe
// area before Vue mounts; Windows and Linux keep their native window chrome.
if (process.platform === "darwin") {
  window.addEventListener("DOMContentLoaded", () => {
    document.documentElement.dataset.windowChrome = "mac";
  }, { once: true });
}

const api: DesktopApi = {
  conversations: {
    list: () => ipcRenderer.invoke("desktop:conversations:list"),
    people: query => ipcRenderer.invoke("desktop:conversations:people", query),
    create: (ids, from) => ipcRenderer.invoke("desktop:conversations:create", ids, from),
    messages: (id, cursor) => ipcRenderer.invoke("desktop:conversations:messages", id, cursor),
    send: (id, text, clientId) => ipcRenderer.invoke("desktop:conversations:send", id, text, clientId),
    update: (id, changes) => ipcRenderer.invoke("desktop:conversations:update", id, changes),
    block: (id, blocked) => ipcRenderer.invoke("desktop:conversations:block", id, blocked),
    changes: after => ipcRenderer.invoke("desktop:conversations:changes", after),
  },
  organizations: {
    pendingInvite: () => ipcRenderer.invoke("desktop:organizations:pending"),
    acknowledgeInvite: (id) => ipcRenderer.invoke("desktop:organizations:acknowledge", id),
    onInvited: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, id: string) => callback(id);
      ipcRenderer.on("desktop:organizations:invited", listener);
      return () => ipcRenderer.off("desktop:organizations:invited", listener);
    },
    list: () => ipcRenderer.invoke("desktop:organizations:list"),
    setTheme: (id, theme) => ipcRenderer.invoke("desktop:organizations:set-theme", id, theme),
    join: (id, setup) => ipcRenderer.invoke("desktop:organizations:join", id, setup),
    rooms: (id) => ipcRenderer.invoke("desktop:organizations:rooms", id),
    openOnGitHub: (page) => ipcRenderer.invoke("desktop:organizations:open-github", page),
  },
  ui: {
    onOpenSettings: (callback) => {
      const listener = () => callback();
      ipcRenderer.on("desktop:ui:open-settings", listener);
      return () => {
        ipcRenderer.off("desktop:ui:open-settings", listener);
      };
    },
    onOpenUpdates: (callback) => {
      const listener = () => callback();
      ipcRenderer.on("desktop:ui:open-updates", listener);
      return () => {
        ipcRenderer.off("desktop:ui:open-updates", listener);
      };
    },
  },
  demos: {
    getSettings: () => ipcRenderer.invoke("desktop:demos:get-settings"),
    setCdnLibraries: (enabled) => ipcRenderer.invoke("desktop:demos:set-cdn-libraries", enabled),
  },
  notifications: {
    activate: (target) => ipcRenderer.invoke("desktop:notifications:activate", target),
    getStatus: () => ipcRenderer.invoke("desktop:notifications:get-status"),
    setBadgeCount: (count) => ipcRenderer.invoke("desktop:notifications:set-badge-count", count),
    onReceived: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, target: Parameters<typeof callback>[0]) => callback(target);
      ipcRenderer.on("desktop:notifications:received", listener);
      return () => ipcRenderer.off("desktop:notifications:received", listener);
    },
    setEnabled: (enabled) => ipcRenderer.invoke("desktop:notifications:set-enabled", enabled),
    takePendingActivation: () => ipcRenderer.invoke("desktop:notifications:take-pending-activation"),
    onActivated: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, target: Parameters<typeof callback>[0]) => callback(target);
      ipcRenderer.on("desktop:notifications:activated", listener);
      return () => ipcRenderer.off("desktop:notifications:activated", listener);
    },
    onStatusChanged: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, status: Parameters<typeof callback>[0]) => callback(status);
      ipcRenderer.on("desktop:notifications:status-changed", listener);
      return () => ipcRenderer.off("desktop:notifications:status-changed", listener);
    },
  },
  app: {
    readWorkspaceReviewPage: input => ipcRenderer.invoke("desktop:app:read-workspace-review-page", input),
    closeWorkspaceReview: input => ipcRenderer.invoke("desktop:app:close-workspace-review", input),
    readWorkspaceReview: input => ipcRenderer.invoke("desktop:app:read-workspace-review", input),
    resolveWorkspaceFiles: input => ipcRenderer.invoke("desktop:app:resolve-workspace-files", input),
    openWorkspaceFile: input => ipcRenderer.invoke("desktop:app:open-workspace-file", input),
    getInfo: () => ipcRenderer.invoke("desktop:app:get-info"),
    openGitHubUrl: (url: string) => ipcRenderer.invoke("desktop:app:open-github-url", url),
    openExternalUrl: (url: string) => ipcRenderer.invoke("desktop:app:open-external-url", url),
    openCredentialStorage: () => ipcRenderer.invoke("desktop:app:open-credential-storage"),
    getGitHubPullRequestStats: (url: string) =>
      ipcRenderer.invoke("desktop:app:get-github-pull-request-stats", url),
  },
  updates: {
    getStatus: () => ipcRenderer.invoke("desktop:updates:get-status"),
    check: () => ipcRenderer.invoke("desktop:updates:check"),
    install: () => ipcRenderer.invoke("desktop:updates:install"),
    cancelInstall: () => ipcRenderer.invoke("desktop:updates:cancel-install"),
    onStatusChanged: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, status: Parameters<typeof callback>[0]) => callback(status);
      ipcRenderer.on("desktop:updates:status-changed", listener);
      return () => {
        ipcRenderer.off("desktop:updates:status-changed", listener);
      };
    },
  },
  appAgent: {
    getSettingsStatus: () =>
      ipcRenderer.invoke("desktop:app-agent:get-settings-status"),
    saveSettings: (input) =>
      ipcRenderer.invoke("desktop:app-agent:save-settings", input),
    listActions: () => ipcRenderer.invoke("desktop:app-agent:list-actions"),
    run: (input) => ipcRenderer.invoke("desktop:app-agent:run", input),
  },
  openModel: {
    getSettingsStatus: () =>
      ipcRenderer.invoke("desktop:open-model:get-settings-status"),
    saveSettings: (input) =>
      ipcRenderer.invoke("desktop:open-model:save-settings", input),
  },
  agentCommitIdentity: {
    getSettings: () => ipcRenderer.invoke("desktop:agent-commit-identity:get-settings"),
    setUseHostGitIdentity: (useHostGitIdentity: boolean) =>
      ipcRenderer.invoke("desktop:agent-commit-identity:set-use-host-git-identity", useHostGitIdentity),
  },
  room: {
    getNeedsYou: (includeUpdates = false) => ipcRenderer.invoke("desktop:room:needs-you", includeUpdates),
    getNeedsYouRoom: (room, includeBoardIntents) => ipcRenderer.invoke("desktop:room:needs-you-room", room, includeBoardIntents),
    getAccountUnread: () => ipcRenderer.invoke("desktop:room:account-unread"),
    reportRoomRead: (room, messageId, fromMessageId) => ipcRenderer.invoke("desktop:room:report-read", room, messageId, fromMessageId ?? null),
    getKnowledge: (room, type) => ipcRenderer.invoke("desktop:room:knowledge", room, type),
    createKnowledge: (room, type, input) => ipcRenderer.invoke("desktop:room:knowledge-create", room, type, input),
    reviseKnowledge: (room, type, id, input) => ipcRenderer.invoke("desktop:room:knowledge-revise", room, type, id, input),
    getMemoryHistory: (room, id) => ipcRenderer.invoke("desktop:room:memory-history", room, id),
    deleteContent: (roomIdentifier, input) => ipcRenderer.invoke("desktop:room:delete-content", roomIdentifier, input),
    listAccountRooms: (options) => ipcRenderer.invoke("desktop:room:list-account-rooms", options ?? {}),
    updateAccountRoom: (roomIdentifier: string, updates) =>
      ipcRenderer.invoke("desktop:room:update-account-room", roomIdentifier, updates),
    leaveAccountRoom: (roomIdentifier: string) =>
      ipcRenderer.invoke("desktop:room:leave-account-room", roomIdentifier),
    getRoomDeletionPreview: (roomIdentifier: string) => ipcRenderer.invoke("desktop:room:deletion-preview", roomIdentifier),
    deleteAccountRoom: (roomIdentifier: string, confirmation: string) =>
      ipcRenderer.invoke("desktop:room:delete-account-room", roomIdentifier, confirmation),
    getSnapshot: (roomIdentifier?: string | null, options?: DesktopRoomSnapshotOptions) =>
      ipcRenderer.invoke("desktop:room:get-snapshot", roomIdentifier ?? null, options ?? null),
    getLiveMetadata: (roomIdentifier: string, options?: DesktopRoomLiveMetadataOptions) =>
      ipcRenderer.invoke("desktop:room:get-live-metadata", roomIdentifier, options ?? null),
    pollAgentWork: (roomIdentifier: string, afterCursor?: string | null) =>
      ipcRenderer.invoke("desktop:room:poll-agent-work", roomIdentifier, afterCursor ?? null),
    getLatestMessages: (roomIdentifiers: string[]) =>
      ipcRenderer.invoke("desktop:room:get-latest-messages", roomIdentifiers),
    getMessage: (roomIdentifier: string, messageId: string) =>
      ipcRenderer.invoke("desktop:room:get-message", roomIdentifier, messageId),
    getMessageInfo: (roomIdentifier: string, messageId: string) =>
      ipcRenderer.invoke("desktop:room:get-message-info", roomIdentifier, messageId),
    getMessageReceipts: (roomIdentifier: string, messageIds: string[]) =>
      ipcRenderer.invoke("desktop:room:get-message-receipts", roomIdentifier, messageIds),
    getSuggestedReply: (roomIdentifier: string) =>
      ipcRenderer.invoke("desktop:room:get-suggested-reply", roomIdentifier),
    getMessagesAfter: (roomIdentifier, afterMessageId) => ipcRenderer.invoke("desktop:room:get-messages-after", roomIdentifier, afterMessageId),
    getMessagesBefore: (roomIdentifier: string, beforeMessageId: string, limit?: number) =>
      ipcRenderer.invoke("desktop:room:get-messages-before", roomIdentifier, beforeMessageId, limit ?? 150),
    getThreads: (roomIdentifier: string, filter = "all", beforeMessageId?: string | null, limit?: number) =>
      ipcRenderer.invoke("desktop:room:get-threads", roomIdentifier, filter, beforeMessageId ?? null, limit ?? 150),
    getThread: (roomIdentifier: string, threadRootId: string, beforeMessageId?: string | null, limit?: number) =>
      ipcRenderer.invoke("desktop:room:get-thread", roomIdentifier, threadRootId, beforeMessageId ?? null, limit ?? 150),
    markThreadRead: (roomIdentifier: string, threadRootId: string, messageId?: string | null) =>
      ipcRenderer.invoke("desktop:room:mark-thread-read", roomIdentifier, threadRootId, messageId ?? null),
    getReasoningSession: (roomIdentifier: string, sessionId: string) =>
      ipcRenderer.invoke("desktop:room:get-reasoning-session", roomIdentifier, sessionId),
    readAttachmentText: (href: string) => ipcRenderer.invoke("desktop:room:read-attachment-text", href),
    downloadAttachment: (href: string) => ipcRenderer.invoke("desktop:room:download-attachment", href),
    chooseAttachments: (limit: number) => ipcRenderer.invoke("desktop:room:choose-attachments", limit),
    stageChosenAttachments: (roomIdentifier: string, tokens: string[]) =>
      ipcRenderer.invoke("desktop:room:stage-chosen-attachments", roomIdentifier, tokens),
    stageDroppedAttachmentContents: (roomIdentifier, files) =>
      ipcRenderer.invoke("desktop:room:stage-dropped-attachment-contents", roomIdentifier, files),
    openHtmlDemo: (href: string, fileName: string, senderLabel?: string | null) =>
      ipcRenderer.invoke("desktop:room:open-html-demo", href, fileName, senderLabel ?? null),
    prepareInlineHtmlDemo: (href: string) => ipcRenderer.invoke("desktop:room:prepare-inline-html-demo", href),
    releaseInlineHtmlDemo: (url: string) => ipcRenderer.invoke("desktop:room:release-inline-html-demo", url),
    onInlineHtmlDemoEvent: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof callback>[0]) => callback(payload);
      ipcRenderer.on("desktop:room:inline-html-demo-event", listener);
      return () => {
        ipcRenderer.off("desktop:room:inline-html-demo-event", listener);
      };
    },
    liveDemoJoin: (roomIdentifier: string, demoKey: string, leaseUrl: string | null) =>
      ipcRenderer.invoke("desktop:room:live-demo-join", roomIdentifier, demoKey, leaseUrl),
    liveDemoLeave: (roomIdentifier: string, demoKey: string) =>
      ipcRenderer.invoke("desktop:room:live-demo-leave", roomIdentifier, demoKey),
    liveDemoSend: (roomIdentifier, frame) => ipcRenderer.invoke("desktop:room:live-demo-send", roomIdentifier, frame),
    onLiveDemoEvent: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof callback>[0]) => callback(payload);
      ipcRenderer.on("desktop:room:live-demo-event", listener);
      return () => {
        ipcRenderer.off("desktop:room:live-demo-event", listener);
      };
    },
    listDemoMarks: (roomIdentifier: string, demoKey: string) =>
      ipcRenderer.invoke("desktop:room:list-demo-marks", roomIdentifier, demoKey),
    addDemoMark: (roomIdentifier, input) => ipcRenderer.invoke("desktop:room:add-demo-mark", roomIdentifier, input),
    removeDemoMark: (roomIdentifier: string, markId: string) =>
      ipcRenderer.invoke("desktop:room:remove-demo-mark", roomIdentifier, markId),
    setInlineDemoWidth: (leaseUrl: string, frameWidth: number) =>
      ipcRenderer.invoke("desktop:room:set-inline-demo-width", leaseUrl, frameWidth),
    inlineDemoAnchorAt: (leaseUrl: string, x: number, y: number) =>
      ipcRenderer.invoke("desktop:room:inline-demo-anchor-at", leaseUrl, x, y),
    captureDemoMarkup: (roomIdentifier, rect, fileName) =>
      ipcRenderer.invoke("desktop:room:capture-demo-markup", roomIdentifier, rect, fileName),
    discardAttachment: (roomIdentifier: string, uploadId: string) =>
      ipcRenderer.invoke("desktop:room:discard-attachment", roomIdentifier, uploadId),
    startStream: (roomIdentifier: string, afterMessageId?: string | null) =>
      ipcRenderer.invoke("desktop:room:start-stream", roomIdentifier, afterMessageId ?? null),
    repairStreamDelivery: (roomIdentifier, repair) =>
      ipcRenderer.invoke("desktop:room:repair-stream-delivery", roomIdentifier, repair),
    stopStream: (roomIdentifier?: string | null) => ipcRenderer.invoke("desktop:room:stop-stream", roomIdentifier ?? null),
    onStreamEvent: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof callback>[0]) => callback(payload);
      ipcRenderer.on("desktop:room:stream-event", listener);
      return () => {
        ipcRenderer.off("desktop:room:stream-event", listener);
      };
    },
    sendMessage: (
      roomIdentifier: string,
      text: string,
      replyTo?: string | null,
      attachments?: Array<{ upload_id: string }>,
      threadRootId?: string | null,
      clientMessageId?: string | null,
      messageNamespace?: string | null,
      gif?: RoomGif | null,
    ) =>
      ipcRenderer.invoke("desktop:room:send-message", roomIdentifier, text, replyTo ?? null, attachments ?? [], threadRootId ?? null, clientMessageId ?? null, messageNamespace ?? null, gif ?? null),
    saveOutgoingMessage: (input) =>
      ipcRenderer.invoke("desktop:room:save-outgoing-message", input),
    updateOutgoingMessage: (clientMessageId, input) =>
      ipcRenderer.invoke("desktop:room:update-outgoing-message", clientMessageId, input),
    deleteOutgoingMessage: (clientMessageId, options) =>
      ipcRenderer.invoke("desktop:room:delete-outgoing-message", clientMessageId, options),
    listOutgoingMessages: () =>
      ipcRenderer.invoke("desktop:room:list-outgoing-messages"),
    addTask: (roomIdentifier: string, input) =>
      ipcRenderer.invoke("desktop:room:add-task", roomIdentifier, input),
    updateTask: (roomIdentifier: string, taskId: string, updates) =>
      ipcRenderer.invoke("desktop:room:update-task", roomIdentifier, taskId, updates),
    getTaskMentions: (roomIdentifier: string, taskId: string) =>
      ipcRenderer.invoke("desktop:room:get-task-mentions", roomIdentifier, taskId),
    getTaskTicket: (roomIdentifier: string, taskId: string) =>
      ipcRenderer.invoke("desktop:room:get-task-ticket", roomIdentifier, taskId),
    getMyWork: (query) => ipcRenderer.invoke("desktop:room:my-work", query ?? {}),
    askMyWorkNeedsMe: (roomId, taskId) => ipcRenderer.invoke("desktop:room:my-work-needs-me", roomId, taskId),
    getMyWorkLocalSessions: () => ipcRenderer.invoke("desktop:my-work:local-sessions"),
    openMyWorkLocalSession: (provider, id) => ipcRenderer.invoke("desktop:my-work:open-session", provider, id),
    decideTaskJevLink: (roomIdentifier, taskId, prUrl, decision) =>
      ipcRenderer.invoke("desktop:room:decide-task-jev-link", roomIdentifier, taskId, prUrl, decision),
    listTrackerFilters: (roomIdentifier: string) =>
      ipcRenderer.invoke("desktop:room:list-tracker-filters", roomIdentifier),
    saveTrackerFilter: (roomIdentifier: string, input) =>
      ipcRenderer.invoke("desktop:room:save-tracker-filter", roomIdentifier, input),
    setTrackerFilterEnabled: (roomIdentifier: string, id: string, enabled: boolean) =>
      ipcRenderer.invoke("desktop:room:set-tracker-filter-enabled", roomIdentifier, id, enabled),
    removeTrackerFilter: (roomIdentifier: string, id: string) =>
      ipcRenderer.invoke("desktop:room:remove-tracker-filter", roomIdentifier, id),
    testTrackerFilter: (roomIdentifier: string, input) =>
      ipcRenderer.invoke("desktop:room:test-tracker-filter", roomIdentifier, input),
    updateTaskLease: (roomIdentifier: string, taskId: string, input) =>
      ipcRenderer.invoke("desktop:room:update-task-lease", roomIdentifier, taskId, input),
    updateTaskReviewLease: (roomIdentifier: string, taskId: string, input) =>
      ipcRenderer.invoke("desktop:room:update-task-review-lease", roomIdentifier, taskId, input),
    runTaskWorkerAction: (roomIdentifier: string, taskId: string, input) =>
      ipcRenderer.invoke("desktop:room:run-task-worker-action", roomIdentifier, taskId, input),
    runTaskReviewWorkerAction: (roomIdentifier: string, taskId: string, input) =>
      ipcRenderer.invoke("desktop:room:run-task-review-worker-action", roomIdentifier, taskId, input),
    getBoardPlanning: (roomIdentifier: string) =>
      ipcRenderer.invoke("desktop:room:get-board-planning", roomIdentifier),
    updateBoardPlanning: (roomIdentifier: string, input) =>
      ipcRenderer.invoke("desktop:room:update-board-planning", roomIdentifier, input),
    getBoardGovernance: (roomIdentifier: string) =>
      ipcRenderer.invoke("desktop:room:get-board-governance", roomIdentifier),
    assignBoardManager: (roomIdentifier: string, input) =>
      ipcRenderer.invoke("desktop:room:assign-board-manager", roomIdentifier, input),
    releaseBoardManager: (roomIdentifier: string, input) =>
      ipcRenderer.invoke("desktop:room:release-board-manager", roomIdentifier, input ?? {}),
    setBoardManagerMode: (roomIdentifier: string, input) =>
      ipcRenderer.invoke("desktop:room:set-board-manager-mode", roomIdentifier, input),
    decideBoardIntent: (roomIdentifier: string, intentId: string, input) =>
      ipcRenderer.invoke("desktop:room:decide-board-intent", roomIdentifier, intentId, input),
    createTaskFocusRoom: (roomIdentifier: string, taskId: string) =>
      ipcRenderer.invoke("desktop:room:create-task-focus-room", roomIdentifier, taskId),
    createAdHocFocusRoom: (roomIdentifier: string, title: string) =>
      ipcRenderer.invoke("desktop:room:create-ad-hoc-focus-room", roomIdentifier, title),
    getConversationRouting: (roomIdentifier: string) => ipcRenderer.invoke("desktop:room:get-conversation-routing", roomIdentifier),
    getAccountActivity: () => ipcRenderer.invoke("desktop:room:get-account-activity"),
    restartAccountActivity: () => ipcRenderer.invoke("desktop:room:restart-account-activity"),
    stopAccountActivity: () => ipcRenderer.invoke("desktop:room:stop-account-activity"),
    onAccountActivity: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof callback>[0]) => callback(payload);
      ipcRenderer.on("desktop:account-activity:changed", listener);
      return () => {
        ipcRenderer.off("desktop:account-activity:changed", listener);
      };
    },
    setConversationRouting: (roomIdentifier: string, enabled: boolean) => ipcRenderer.invoke("desktop:room:set-conversation-routing", roomIdentifier, enabled),
    getExpressions: (roomIdentifier: string) => ipcRenderer.invoke("desktop:room:get-expressions", roomIdentifier),
    setExpressions: (roomIdentifier: string, enabled: boolean) => ipcRenderer.invoke("desktop:room:set-expressions", roomIdentifier, enabled),
    getHistorySummarySetting: (roomIdentifier: string) => ipcRenderer.invoke("desktop:room:get-history-summary-setting", roomIdentifier),
    setHistorySummarySetting: (roomIdentifier: string, enabled: boolean) => ipcRenderer.invoke("desktop:room:set-history-summary-setting", roomIdentifier, enabled),
    searchGifs: (roomIdentifier: string, query: string, offset?: number) => ipcRenderer.invoke("desktop:room:search-gifs", roomIdentifier, query, offset),
    resolveGif: (roomIdentifier: string, id: string) => ipcRenderer.invoke("desktop:room:resolve-gif", roomIdentifier, id),
    getReplyOrder: (roomIdentifier: string) => ipcRenderer.invoke("desktop:room:get-reply-order", roomIdentifier),
    setReplyOrder: (roomIdentifier: string, enabled: boolean) => ipcRenderer.invoke("desktop:room:set-reply-order", roomIdentifier, enabled),
    getMessageLinkPreviews: (roomIdentifier, references) => ipcRenderer.invoke("desktop:room:get-message-link-previews", roomIdentifier, references),
    getMessagePins: (roomIdentifier: string) => ipcRenderer.invoke("desktop:room:get-message-pins", roomIdentifier),
    createMessageReminder: (room: string, message: string, dueAt: string) => ipcRenderer.invoke("desktop:room:create-message-reminder", room, message, dueAt),
    getMessageReminders: (offset?: number) => ipcRenderer.invoke("desktop:room:get-message-reminders", offset),
    deleteMessageReminder: (id: string) => ipcRenderer.invoke("desktop:room:delete-message-reminder", id),
    setMessagePin: (roomIdentifier: string, messageId: string, pinned: boolean) => ipcRenderer.invoke("desktop:room:set-message-pin", roomIdentifier, messageId, pinned),
    reportTyping: (roomIdentifier, input) => ipcRenderer.invoke("desktop:room:report-typing", roomIdentifier, input),
    getMessageReactions: (roomIdentifier: string, firstMessageId: string, lastMessageId: string) =>
      ipcRenderer.invoke("desktop:room:get-message-reactions", roomIdentifier, firstMessageId, lastMessageId),
    setMessageReaction: (roomIdentifier: string, messageId: string, emoji: string, reacted: boolean) =>
      ipcRenderer.invoke("desktop:room:set-message-reaction", roomIdentifier, messageId, emoji, reacted),
    searchMessages: (roomIdentifier: string, query: string, beforeMessageId?: string | null) =>
      ipcRenderer.invoke("desktop:room:search-messages", roomIdentifier, query, beforeMessageId),
    getGitHubEventFilter: (roomIdentifier: string) => ipcRenderer.invoke("desktop:room:get-github-event-filter", roomIdentifier),
    setGitHubEventFilter: (roomIdentifier: string, enabledKinds: string[]) => ipcRenderer.invoke("desktop:room:set-github-event-filter", roomIdentifier, enabledKinds),
    getAgentGuidelines: (roomIdentifier: string) => ipcRenderer.invoke("desktop:room:get-agent-guidelines", roomIdentifier),
    listNotificationPreferences: () => ipcRenderer.invoke("desktop:room:list-notification-preferences"),
    getNotificationPreference: (identifier: string) => ipcRenderer.invoke("desktop:room:get-notification-preference", identifier),
    setNotificationPreference: (identifier: string, change: import("../../../shared/room-notification-preferences.mjs").RoomNotificationPreferenceChange) => ipcRenderer.invoke("desktop:room:set-notification-preference", identifier, change),
    setAgentGuidelines: (roomIdentifier: string, guidelines: string) => ipcRenderer.invoke("desktop:room:set-agent-guidelines", roomIdentifier, guidelines),
    getWakeRules: (roomIdentifier: string) => ipcRenderer.invoke("desktop:room:get-wake-rules", roomIdentifier),
    cancelWakeRule: (roomIdentifier: string, ruleId: string) => ipcRenderer.invoke("desktop:room:cancel-wake-rule", roomIdentifier, ruleId),
    restoreWakeRule: (roomIdentifier: string, ruleId: string) => ipcRenderer.invoke("desktop:room:restore-wake-rule", roomIdentifier, ruleId),
    listWakeWebhookAgents: (roomIdentifier: string) => ipcRenderer.invoke("desktop:room:list-wake-webhook-agents", roomIdentifier),
    addWakeWebhookRule: (roomIdentifier: string, agentKey: string, input: import("../../../shared/wake-rules.mjs").WakeWebhookFormInput) =>
      ipcRenderer.invoke("desktop:room:add-wake-webhook-rule", roomIdentifier, agentKey, input),
    testWakeRule: (roomIdentifier: string, ruleId: string) => ipcRenderer.invoke("desktop:room:test-wake-rule", roomIdentifier, ruleId),
    updateFocusRoomSettings: (roomIdentifier: string, focusKey: string, settings) =>
      ipcRenderer.invoke("desktop:room:update-focus-room-settings", roomIdentifier, focusKey, settings),
    concludeFocusRoom: (roomIdentifier: string, focusKey: string, summary: string, details, quickClose) =>
      ipcRenderer.invoke(
        "desktop:room:conclude-focus-room",
        roomIdentifier,
        focusKey,
        summary,
        details,
        quickClose,
      ),
    archiveFocusRoom: (roomIdentifier: string, focusKey: string) =>
      ipcRenderer.invoke("desktop:room:archive-focus-room", roomIdentifier, focusKey),
    archiveAgents: (roomIdentifier: string, participantKeys: string[]) =>
      ipcRenderer.invoke("desktop:room:archive-agents", roomIdentifier, participantKeys),
    rename: (roomIdentifier: string, displayName: string) =>
      ipcRenderer.invoke("desktop:room:rename", roomIdentifier, displayName),
    createInviteRoom: (options) => ipcRenderer.invoke("desktop:room:create-invite-room", options),
    getPullRequestDiff: (roomIdentifier: string, number: number) =>
      ipcRenderer.invoke("desktop:room:get-pull-request-diff", roomIdentifier, number),
    getGitHubEvents: (roomIdentifier: string, query = {}) =>
      ipcRenderer.invoke("desktop:room:get-github-events", roomIdentifier, query),
    getArtifacts: (roomIdentifier: string) =>
      ipcRenderer.invoke("desktop:room:get-artifacts", roomIdentifier),
    getGitHubIntegrationStatus: (roomIdentifier: string) =>
      ipcRenderer.invoke("desktop:room:get-github-integration-status", roomIdentifier),
    openGitHubInstall: (roomIdentifier: string) =>
      ipcRenderer.invoke("desktop:room:open-github-install", roomIdentifier),
  },
  chatStorage: {
    getSettings: () => ipcRenderer.invoke("desktop:chat-storage:get-settings"),
    setMode: (mode) => ipcRenderer.invoke("desktop:chat-storage:set-mode", mode),
    getRoomStorage: (roomIdentifier: string) =>
      ipcRenderer.invoke("desktop:chat-storage:get-room-storage", roomIdentifier),
    setRoomMode: (roomIdentifier, mode) =>
      ipcRenderer.invoke("desktop:chat-storage:set-room-mode", roomIdentifier, mode),
    createLocalRoom: (input) =>
      ipcRenderer.invoke("desktop:chat-storage:create-local-room", input ?? {}),
    forkRoomToLocal: (roomIdentifier) =>
      ipcRenderer.invoke("desktop:chat-storage:fork-room-to-local", roomIdentifier),
    publishLocalRoom: (roomIdentifier) =>
      ipcRenderer.invoke("desktop:chat-storage:publish-local-room", roomIdentifier),
    syncLocalRoom: (roomIdentifier: string) =>
      ipcRenderer.invoke("desktop:chat-storage:sync-local-room", roomIdentifier),
  },
  links: {
    takePendingRoom: () => ipcRenderer.invoke("desktop:room:take-pending-link"),
    onOpenRoom: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, target: Parameters<typeof callback>[0]) => callback(target);
      ipcRenderer.on("desktop:room:open-link", listener);
      return () => ipcRenderer.off("desktop:room:open-link", listener);
    },
  },
  asks: {
    listModels: () => ipcRenderer.invoke("desktop:asks:list-models"),
    create: (input) => ipcRenderer.invoke("desktop:asks:create", input),
    listRoom: (roomId) => ipcRenderer.invoke("desktop:asks:list-room", roomId),
    listMine: () => ipcRenderer.invoke("desktop:asks:list-mine"),
    act: (askId, action) => ipcRenderer.invoke("desktop:asks:act", askId, action),
    preview: (token) => ipcRenderer.invoke("desktop:asks:preview", token),
    workspace: (askId) => ipcRenderer.invoke("desktop:asks:workspace", askId),
    decide: (askId, proposalId, approve) => ipcRenderer.invoke("desktop:asks:decide", askId, proposalId, approve),
    canGive: (providerId) => ipcRenderer.invoke("desktop:asks:can-give", providerId),
    give: (input) => ipcRenderer.invoke("desktop:asks:give", input),
    cantHelp: (token) => ipcRenderer.invoke("desktop:asks:cant-help", token),
    takePendingLink: () => ipcRenderer.invoke("desktop:asks:take-pending-link"),
    onOpenLink: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, token: string) => callback(token);
      ipcRenderer.on("desktop:asks:open-link", listener);
      return () => ipcRenderer.off("desktop:asks:open-link", listener);
    },
  },
  rental: {
    getMarketplace: () => ipcRenderer.invoke("desktop:rental:get-marketplace"),
    getProviderSettings: () => ipcRenderer.invoke("desktop:rental:get-provider-settings"),
    updateProviderSettings: (input) => ipcRenderer.invoke("desktop:rental:update-provider-settings", input),
    onProviderEvent: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof callback>[0]) => callback(payload);
      ipcRenderer.on("desktop:rental:provider-event", listener);
      return () => ipcRenderer.off("desktop:rental:provider-event", listener);
    },
    listListings: (input) => ipcRenderer.invoke("desktop:rental:list-listings", input ?? {}),
    getProviderDashboard: () => ipcRenderer.invoke("desktop:rental:get-provider-dashboard"),
    createListing: (input) => ipcRenderer.invoke("desktop:rental:create-listing", input),
    updateListing: (id, input) => ipcRenderer.invoke("desktop:rental:update-listing", id, input),
    pauseListing: (id) => ipcRenderer.invoke("desktop:rental:pause-listing", id),
    resumeListing: (id) => ipcRenderer.invoke("desktop:rental:resume-listing", id),
    refreshQuota: (id) => ipcRenderer.invoke("desktop:rental:refresh-quota", id),
    runPreflight: (id?: string) => ipcRenderer.invoke("desktop:rental:run-preflight", id ?? null),
    createSession: (input) => ipcRenderer.invoke("desktop:rental:create-session", input),
    getSession: (id) => ipcRenderer.invoke("desktop:rental:get-session", id),
    cancelSession: (id) => ipcRenderer.invoke("desktop:rental:cancel-session", id),
    listProviderRequests: () => ipcRenderer.invoke("desktop:rental:list-provider-requests"),
    acceptRequest: (id, configuration) => ipcRenderer.invoke("desktop:rental:accept-request", id, configuration ?? null),
    declineRequest: (id, reason?: string) => ipcRenderer.invoke("desktop:rental:decline-request", id, reason ?? null),
    getActivity: (sessionId) => ipcRenderer.invoke("desktop:rental:get-activity", sessionId),
    getExposures: (sessionId) => ipcRenderer.invoke("desktop:rental:get-exposures", sessionId),
    getContextRequests: (sessionId) => ipcRenderer.invoke("desktop:rental:get-context-requests", sessionId),
    getPatches: (sessionId) => ipcRenderer.invoke("desktop:rental:get-patches", sessionId),
    getUsage: (sessionId) => ipcRenderer.invoke("desktop:rental:get-usage", sessionId),
    getOwnQuotaStatus: () => ipcRenderer.invoke("desktop:rental:get-own-quota-status"),
    declareQuotaExhausted: (input) => ipcRenderer.invoke("desktop:rental:declare-quota-exhausted", input ?? {}),
    approvePatch: (sessionId, patchId) => ipcRenderer.invoke("desktop:rental:approve-patch", sessionId, patchId),
    requestPatchChanges: (sessionId, patchId, note) =>
      ipcRenderer.invoke("desktop:rental:request-patch-changes", sessionId, patchId, note),
    approveContextRequest: (sessionId, approvalId) =>
      ipcRenderer.invoke("desktop:rental:approve-context-request", sessionId, approvalId),
    denyContextRequest: (sessionId, approvalId) =>
      ipcRenderer.invoke("desktop:rental:deny-context-request", sessionId, approvalId),
  },
  auth: {
    getStatus: () => ipcRenderer.invoke("desktop:auth:get-status"),
    startDeviceFlow: (roomIdentifier?: string | null) =>
      ipcRenderer.invoke("desktop:auth:start-device-flow", roomIdentifier ?? null),
    pollDeviceFlow: (requestId?: string | null) =>
      ipcRenderer.invoke("desktop:auth:poll-device-flow", requestId ?? null),
    cancelDeviceFlow: () => ipcRenderer.invoke("desktop:auth:cancel-device-flow"),
    openVerification: (url: string) => ipcRenderer.invoke("desktop:auth:open-verification", url),
    signOut: () => ipcRenderer.invoke("desktop:auth:sign-out"),
  },
  roomMembers: {
    list: (roomIdentifier: string) => ipcRenderer.invoke("desktop:room-members:list", roomIdentifier),
    remove: (roomIdentifier: string, accountId: string) => ipcRenderer.invoke("desktop:room-members:remove", roomIdentifier, accountId),
    setRole: (roomIdentifier: string, accountId: string, role) => ipcRenderer.invoke("desktop:room-members:set-role", roomIdentifier, accountId, role),
    requestJoin: (roomIdentifier: string) => ipcRenderer.invoke("desktop:room-members:request-join", roomIdentifier),
    listJoinRequests: (roomIdentifier: string) => ipcRenderer.invoke("desktop:room-members:list-join-requests", roomIdentifier),
    decideJoinRequest: (roomIdentifier: string, requestId: string, decision) =>
      ipcRenderer.invoke("desktop:room-members:decide-join-request", roomIdentifier, requestId, decision),
    listAccountJoinRequests: () => ipcRenderer.invoke("desktop:room-members:list-account-join-requests"),
  },
  roomInvites: {
    create: (roomIdentifier: string, platform, originRoomIdentifier?: string | null) =>
      ipcRenderer.invoke("desktop:room-invites:create", roomIdentifier, platform, originRoomIdentifier ?? null),
    list: (roomIdentifier: string) => ipcRenderer.invoke("desktop:room-invites:list", roomIdentifier),
    cancel: (roomIdentifier: string, inviteId: string) => ipcRenderer.invoke("desktop:room-invites:cancel", roomIdentifier, inviteId),
    listRooms: () => ipcRenderer.invoke("desktop:room-invites:list-rooms"),
  },
  connectors: {
    list: () => ipcRenderer.invoke("desktop:connectors:list"),
    connectOAuth: (provider) => ipcRenderer.invoke("desktop:connectors:connect-oauth", provider),
    cancelOAuth: () => ipcRenderer.invoke("desktop:connectors:cancel-oauth"),
    saveApiToken: (input) => ipcRenderer.invoke("desktop:connectors:save-api-token", input),
    connectGitHub: (repository) => ipcRenderer.invoke("desktop:connectors:connect-github", repository),
    test: (id) => ipcRenderer.invoke("desktop:connectors:test", id),
    update: (id, patch) => ipcRenderer.invoke("desktop:connectors:update", id, patch),
    remove: (id) => ipcRenderer.invoke("desktop:connectors:remove", id),
    webhook: (id) => ipcRenderer.invoke("desktop:connectors:webhook", id),
    rules: {
      list: (id) => ipcRenderer.invoke("desktop:connectors:rules:list", id),
      create: (id, input) => ipcRenderer.invoke("desktop:connectors:rules:create", id, input),
      update: (id, ruleId, input) => ipcRenderer.invoke("desktop:connectors:rules:update", id, ruleId, input),
      setEnabled: (id, ruleId, enabled) => ipcRenderer.invoke("desktop:connectors:rules:set-enabled", id, ruleId, enabled),
      versions: (id, ruleId) => ipcRenderer.invoke("desktop:connectors:rules:versions", id, ruleId),
      rollback: (id, ruleId, version) => ipcRenderer.invoke("desktop:connectors:rules:rollback", id, ruleId, version),
      remove: (id, ruleId) => ipcRenderer.invoke("desktop:connectors:rules:remove", id, ruleId),
      draft: (id, sentence) => ipcRenderer.invoke("desktop:connectors:rules:draft", id, sentence),
    },
    jevMetrics: () => ipcRenderer.invoke("desktop:connectors:jev-metrics"),
  },
  pages: {
    list: (roomId) => ipcRenderer.invoke("desktop:pages:list", roomId),
    prepare: (roomId, pageId) => ipcRenderer.invoke("desktop:pages:prepare", roomId, pageId),
    release: (url) => ipcRenderer.invoke("desktop:pages:release", url),
    setVisible: (url, visible) => ipcRenderer.invoke("desktop:pages:set-visible", url, visible),
    setTheme: (mode) => ipcRenderer.invoke("desktop:pages:set-theme", mode),
    onEvent: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, event: Parameters<typeof callback>[0]) => callback(event);
      ipcRenderer.on("desktop:pages:event", listener);
      return () => ipcRenderer.off("desktop:pages:event", listener);
    },
    onConfirm: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, message: Parameters<typeof callback>[0]) => callback(message);
      ipcRenderer.on("desktop:pages:confirm", listener);
      return () => ipcRenderer.off("desktop:pages:confirm", listener);
    },
    answerConfirm: (id, answer, remember) => ipcRenderer.invoke("desktop:pages:answer-confirm", id, answer, remember),
    info: (roomId, pageId) => ipcRenderer.invoke("desktop:pages:info", roomId, pageId),
    createFromAttachment: (roomId, messageId, attachmentId) => ipcRenderer.invoke("desktop:pages:create-from-attachment", roomId, messageId, attachmentId),
    approve: (roomId, pageId, version, capabilities) => ipcRenderer.invoke("desktop:pages:approve", roomId, pageId, version, capabilities),
    pin: (roomId, pageId) => ipcRenderer.invoke("desktop:pages:pin", roomId, pageId),
    setCurrent: (roomId, pageId, version) => ipcRenderer.invoke("desktop:pages:set-current", roomId, pageId, version),
  },
  mcpConnections: {
    list: () => ipcRenderer.invoke("desktop:mcp-connections:list"),
    disconnect: (id) => ipcRenderer.invoke("desktop:mcp-connections:disconnect", id),
  },
  supervisorGrant: {
    get: () => ipcRenderer.invoke("desktop:supervisor-grant:get"),
    getStorageStatus: () => ipcRenderer.invoke("desktop:supervisor-grant:get-storage-status"),
    provision: (input) => ipcRenderer.invoke("desktop:supervisor-grant:provision", input),
    revoke: () => ipcRenderer.invoke("desktop:supervisor-grant:revoke"),
  },
  setup: {
    getMcpInstallState: () => ipcRenderer.invoke("desktop:setup:get-mcp-install-state"),
    installMcpServer: (targetId) =>
      ipcRenderer.invoke("desktop:setup:install-mcp-server", targetId),
    installMcpServers: (targetIds) =>
      ipcRenderer.invoke("desktop:setup:install-mcp-servers", targetIds),
    completeMcpOnboarding: () => ipcRenderer.invoke("desktop:setup:complete-mcp-onboarding"),
  },
  repos: {
    getStatus: (rootPath) => ipcRenderer.invoke("desktop:repos:get-status", rootPath || null),
    startStatusWatch: (rootPath) => ipcRenderer.invoke("desktop:repos:start-status-watch", rootPath),
    stopStatusWatch: () => ipcRenderer.invoke("desktop:repos:stop-status-watch"),
    onStatusChanged: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof callback>[0]) => callback(payload);
      ipcRenderer.on("desktop:repos:status-changed", listener);
      return () => {
        ipcRenderer.off("desktop:repos:status-changed", listener);
      };
    },
    openRoom: (rootPath, options) => ipcRenderer.invoke("desktop:repos:open-room", rootPath, options ?? null),
    pickRoom: () => ipcRenderer.invoke("desktop:repos:pick-room"),
    pickProjectParent: () => ipcRenderer.invoke("desktop:repos:pick-project-parent"),
    createProject: (parentPath, name) => ipcRenderer.invoke("desktop:repos:create-project", parentPath, name),
    disconnectProject: (id: string) => ipcRenderer.invoke("desktop:repos:disconnect-project", id),
    listProjectBindings: () => ipcRenderer.invoke("desktop:repos:list-project-bindings"),
    migrateProjectBindings: (candidates) =>
      ipcRenderer.invoke("desktop:repos:migrate-project-bindings", candidates),
    connectProject: (context) =>
      ipcRenderer.invoke("desktop:repos:connect-project", context),
    createWorktree: (repoRoot, branch) =>
      ipcRenderer.invoke("desktop:repos:create-worktree", repoRoot, branch),
    getShareContext: (roomIdentifier: string) => ipcRenderer.invoke("desktop:repos:share-context", roomIdentifier),
    prepareShareGit: (roomIdentifier: string) => ipcRenderer.invoke("desktop:repos:share-prepare-git", roomIdentifier),
    createShareRepository: (input) => ipcRenderer.invoke("desktop:repos:share-create-repository", input),
    connectShareOrigin: (roomIdentifier: string, repository: string) =>
      ipcRenderer.invoke("desktop:repos:share-connect-origin", roomIdentifier, repository),
    undoShareOrigin: (roomIdentifier: string, repository: string) =>
      ipcRenderer.invoke("desktop:repos:share-undo-origin", roomIdentifier, repository),
  },
  workers: {
    list: () => ipcRenderer.invoke("desktop:workers:list"),
    listAgentProviders: () => ipcRenderer.invoke("desktop:workers:list-agent-providers"),
    listAgentProviderModels: (providerId, input = {}) =>
      ipcRenderer.invoke("desktop:workers:list-agent-provider-models", providerId, input),
    runAgentProviderPreflight: (providerId, input = {}) =>
      ipcRenderer.invoke("desktop:workers:run-agent-provider-preflight", providerId, input),
    runAgentProviderSetup: (providerId, input) =>
      ipcRenderer.invoke("desktop:workers:run-agent-provider-setup", providerId, input),
    startProviderSignIn: (providerId) =>
      ipcRenderer.invoke("desktop:workers:start-provider-sign-in", providerId),
    submitProviderSignInCode: (providerId, code) =>
      ipcRenderer.invoke("desktop:workers:submit-provider-sign-in-code", providerId, code),
    cancelProviderSignIn: (providerId) =>
      ipcRenderer.invoke("desktop:workers:cancel-provider-sign-in", providerId),
    onProviderSignInUpdate: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof callback>[0]) => callback(payload);
      ipcRenderer.on("desktop:workers:provider-sign-in-update", listener);
      return () => {
        ipcRenderer.off("desktop:workers:provider-sign-in-update", listener);
      };
    },
  },
  maintenance: process.platform === "darwin" || process.platform === "win32" ? {
    getStatus: () => ipcRenderer.invoke("desktop:maintenance:status"),
    restart: resume => ipcRenderer.invoke("desktop:maintenance:restart", resume),
  } : undefined,
  supervisor: {
    listHostToolRules: agentId => ipcRenderer.invoke("desktop:supervisor:list-host-tool-rules", agentId),
    revokeHostToolRule: input => ipcRenderer.invoke("desktop:supervisor:revoke-host-tool-rule", input),
    listHostApprovals: roomIdentifier => ipcRenderer.invoke("desktop:supervisor:list-host-approvals", roomIdentifier),
    decideHostApproval: input => ipcRenderer.invoke("desktop:supervisor:decide-host-approval", input),
    getStatus: () => ipcRenderer.invoke("desktop:supervisor:get-status"),
    getServiceSnapshot: () => ipcRenderer.invoke("desktop:supervisor:get-service-snapshot"),
    listAgents: (roomIdentifier) => ipcRenderer.invoke("desktop:supervisor:list-agents", roomIdentifier ?? null),
    createAgent: (input) => ipcRenderer.invoke("desktop:supervisor:create-agent", input),
    setDesiredState: (id, desiredState) => ipcRenderer.invoke("desktop:supervisor:set-desired-state", id, desiredState),
    reconnectAgent: (input) => ipcRenderer.invoke("desktop:supervisor:reconnect-agent", input),
    recoverAgentRuntime: (input) => ipcRenderer.invoke("desktop:supervisor:recover-agent-runtime", input),
    retryRoomDelivery: (input) => ipcRenderer.invoke("desktop:supervisor:retry-room-delivery", input),
    restoreAgentConversation: (input) => ipcRenderer.invoke("desktop:supervisor:restore-agent-conversation", input),
    skipRoomDelivery: (input) => ipcRenderer.invoke("desktop:supervisor:skip-room-delivery", input),
    controlTurn: (input) => ipcRenderer.invoke("desktop:supervisor:control-turn", input),
    resolveTurnControl: (input) => ipcRenderer.invoke("desktop:supervisor:resolve-turn-control", input),
    readAttempt: (id) => ipcRenderer.invoke("desktop:supervisor:read-attempt", id),
    getAgentInspectorDetail: (input) => ipcRenderer.invoke("desktop:supervisor:get-agent-inspector-detail", input),
    getAgentConfiguration: (input) => ipcRenderer.invoke("desktop:supervisor:get-agent-configuration", input),
    updateAgentConfiguration: (input) => ipcRenderer.invoke("desktop:supervisor:update-agent-configuration", input),
    setAgentHomeHarness: (input) => ipcRenderer.invoke("desktop:supervisor:set-agent-home-harness", input),
    setAgentLiveSharing: (input) => ipcRenderer.invoke("desktop:supervisor:set-agent-live-sharing", input),
    stopBackgroundCommand: (input) => ipcRenderer.invoke("desktop:supervisor:stop-background-command", input),
    watchBackgroundCommands: (input) => ipcRenderer.invoke("desktop:supervisor:watch-background-commands", input),
    applyAgentConfiguration: (input) => ipcRenderer.invoke("desktop:supervisor:apply-agent-configuration", input),
    prepareRoomMove: (input) => ipcRenderer.invoke("desktop:supervisor:prepare-room-move", input),
    commitRoomMove: (input) => ipcRenderer.invoke("desktop:supervisor:commit-room-move", input),
    getRoomMove: (input) => ipcRenderer.invoke("desktop:supervisor:get-room-move", input),
    getCurrentRoomMove: (input) => ipcRenderer.invoke("desktop:supervisor:get-current-room-move", input),
    retireAgent: (input) => ipcRenderer.invoke("desktop:supervisor:retire-agent", input),
    getRetirementStatus: (input) => ipcRenderer.invoke("desktop:supervisor:get-retirement-status", input),
    purgeAgent: (input) => ipcRenderer.invoke("desktop:supervisor:purge-agent", input),
    onActivity: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof callback>[0]) => callback(payload);
      ipcRenderer.on("desktop:supervisor:activity", listener);
      return () => ipcRenderer.off("desktop:supervisor:activity", listener);
    },
    onState: (callback, roomIdentifier) => {
      let active = true;
      const listener = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof callback>[0]) => {
        if (!active) return;
        // Filter before contextBridge copies the callback argument. Empty room
        // snapshots still carry removals and the subscription heartbeat.
        callback(roomIdentifier === undefined ? payload : {
          ...payload,
          entries: payload.entries.filter((entry) => entry.roomId === roomIdentifier),
        });
      };
      ipcRenderer.on("desktop:supervisor:state", listener);
      return () => {
        active = false;
        ipcRenderer.off("desktop:supervisor:state", listener);
      };
    },
    onLiveAgents: (callback) => {
      // Project before contextBridge copies the argument, as Needs you reads
      // agents: no retired agents and no activity history.
      const listener = (_event: Electron.IpcRendererEvent, payload: { entries: Parameters<typeof callback>[0] }) =>
        callback(payload.entries.filter((entry) => entry.desiredState !== "stopped").map((entry) => ({ ...entry, activity: [] })));
      ipcRenderer.on("desktop:supervisor:state", listener);
      return () => ipcRenderer.off("desktop:supervisor:state", listener);
    },
    onRetirement: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof callback>[0]) => callback(payload);
      ipcRenderer.on("desktop:supervisor:retirement", listener);
      return () => ipcRenderer.off("desktop:supervisor:retirement", listener);
    },
    onLaunchEvent: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof callback>[0]) => callback(payload);
      ipcRenderer.on("desktop:supervisor:launch-event", listener);
      return () => ipcRenderer.off("desktop:supervisor:launch-event", listener);
    },
    getLaunchEvents: (launchId, afterSequence) =>
      ipcRenderer.invoke("desktop:supervisor:get-launch-events", launchId, afterSequence ?? null),
    onAgentStream: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof callback>[0]) => callback(payload);
      ipcRenderer.on("desktop:supervisor:agent-stream", listener);
      return () => ipcRenderer.off("desktop:supervisor:agent-stream", listener);
    },
    watchAgentStream: (entryId) => ipcRenderer.invoke("desktop:supervisor:watch-agent-stream", entryId ?? null),
  },
  diagnostics: {
    getSnapshot: () => ipcRenderer.invoke("desktop:diagnostics:get-snapshot"),
  },
};

contextBridge.exposeInMainWorld("letagentsDesktop", api);
