import { getRoomCompanyAppearance } from "../db/organizations.js";
import { registerConversationRoutingRoutes } from "../routes/rooms/conversation-routing.js";
import { registerRoomTrackerFilterRoutes } from "../routes/rooms/tracker-filters.js";
import { updateTaskLinkingTicket } from "../connectors/card-merge.js";
import { getDefaultTrackerSync } from "../connectors/sync.js";
import { registerTrackerWebhookRoutes } from "../routes/connectors/tracker-webhooks.js";
import { registerRoomSettingsRoutes } from "../routes/rooms/settings.js";
import { registerRoomHistorySummaryRoutes } from "../routes/rooms/history-summary.js";
import { registerRoomNotificationPreferenceRoutes } from "../routes/rooms/notification-preferences.js";
import { registerAgentAskRoutes } from "../routes/agent-asks.js";
import { registerRoomKnowledgeRoutes } from "../routes/rooms/knowledge.js";
import { registerWakeRuleRoutes } from "../routes/rooms/wake-rules.js";
import { registerJobAgentRoutes } from "../routes/rooms/jobs.js";
import { registerRoomInviteRoutes } from "../routes/rooms/invites.js";
import { registerRoomMemberRoutes } from "../routes/rooms/members.js";
import { registerDemoMarkRoutes } from "../routes/rooms/demo-marks.js";
import { resolveParticipantRoom } from "../routes/rooms/messages/helpers.js";
import { liveDemoHub } from "../live-demos/service.js";
import { claimRoomAsCreator } from "../db/room-members.js";
import { registerWakeRuleLinkRoutes } from "../routes/wake-rule-links.js";
import { registerContentDeletionRoutes } from "../routes/rooms/content-deletion.js";
import { drainAttachmentDeletions } from "../messages/attachment-deletion.js";
import { registerApiV1Routes } from "../v1/router.js";
import type { Express } from "express";

import { upsertAccountRoomRecent } from "../account-room-membership.js";
import {
  concludeFocusRoom,
  getGitHubAppInstallationById,
  getGitHubAppRepositoryByRoomId,
  getGitHubRoomEvents,
  getGitRoomBindingForRoom,
  getGitRoomBindingsForRooms,
  getFocusRoomByKey,
  getProjectById,
  getActiveTaskLeases,
  getRoomSharedArtifactByIdentityKey,
  getRoomSharedArtifacts,
  getTaskById,
  getTaskOwnershipState,
  linkRoomSharedArtifactToTask,
  publishWorkerArtifactFenced,
  updateProjectDisplayName,
  updateTask,
  upsertRoomSharedArtifact,
} from "../db.js";
import { fetchPullRequestUnifiedDiff } from "../github/pull-request-diff.js";
import { toGitHubWebhookId } from "../github/app-sync.js";
import {
  getProjectAccessRoomId,
  replyRepoRoomAccessDecision,
  replyRoomMembershipDecision,
  resolveRoomMembershipDecision,
  requireGitRoomAdmin as requireAdmin,
  requireGitRoomParticipant as requireParticipant,
  resolveGitHubRoomEntryDecision,
  resolveGitRoomProjectRole as resolveProjectRole,
  resolveRequestProjectRepoAccessRoomName,
  resolveProjectRepoRoomAccessDecision,
  resolveProjectRoomEntryDecision,
  resolveRepoRoomAccessDecision,
} from "../rooms/access.js";
import { isRepoAccessRoom, isRepoRoomLocator } from "../rooms/room-nature.js";
import {
  resolveCanonicalRoomRequestId,
  resolveExistingRoomRequest,
  resolveRoomOrReply,
  resolveRoomRequestOrReply,
} from "../rooms/resolution.js";
import { normalizeOptionalString } from "../tasks/coordination-inputs.js";
import {
  parseOptionalAgentPromptKind,
  parseOptionalReplyToMessageId,
  parseOptionalThreadRootMessageId,
  shouldIncludePromptOnlyMessages,
} from "../messages/inputs.js";
import {
  formatFocusRoomConclusionMessage,
  toRoomResponse,
} from "../rooms/formatting.js";
import { requireWorkerRequestAgentIdentity } from "../request/agent-identity.js";
import { resolveRequestAuth } from "../request/auth.js";
import { registerAccountRoomRoutes } from "../routes/account/rooms.js";
import { registerAccountActivityStreamRoute } from "../routes/account/activity-stream.js";
import { registerAccountUnreadRoutes } from "../routes/account/unread.js";
import { registerMyWorkRoute } from "../routes/account/my-work.js";
import { registerConnectorRoutes } from "../routes/account/connectors/index.js";
import { registerTrackerRuleRoutes } from "../routes/account/connectors/rules.js";
import { registerJevMetricsRoute } from "../routes/account/connectors/jev-metrics.js";
import { AccountActivityHub } from "../account-activity/hub.js";
import { databaseAccountActivityLoaders } from "../account-activity/loaders.js";
import { getAccountRoomsForAccount } from "../account-room-membership/list.js";
import { presenceChangeEvents } from "./presence-change-events.js";
import { registerAppLoginRoutes } from "../routes/auth/app-login.js";
import { registerOrganizationConsentRoutes } from "../routes/auth/organization-consent.js";
import { registerConversationRoutes } from "../routes/conversations.js";
import { registerAccountOrganizationRoutes } from "../routes/account/organizations.js";
import { registerAccountGitHubRepositoryRoutes } from "../routes/account/github-repositories.js";
import { registerOrganizationRoomRoutes } from "../routes/account/organization-rooms.js";
import {
  registerAuthRoutes,
  registerGitHubAppCallbackRoute,
} from "../routes/auth/index.js";
import {
  registerGitHubIntegrationRoutes,
  registerGitHubIntegrationSetupRoute,
} from "../routes/github/integration.js";
import {
  registerGitHubWebhookRoutes,
  type GitHubWebhookRouteDeps,
} from "../routes/github/webhooks.js";
import { registerHealthRoutes } from "../routes/system/health.js";
import { registerDesktopPushRoutes } from "../routes/desktop-push.js";
import { registerDesktopDownloadRoutes } from "../releases/desktop-download.js";
import {
  registerLegacyProjectRoutes,
  type LegacyProjectRouteDeps,
} from "../routes/legacy/projects.js";
import {
  registerLegacyProjectMessageRoutes,
  type LegacyProjectMessageRouteDeps,
} from "../routes/legacy/messages.js";
import {
  registerLegacyProjectTaskRoutes,
  type LegacyProjectTaskRouteDeps,
} from "../routes/legacy/tasks.js";
import { registerRentalInternalRoutes } from "../routes/rental/internal/index.js";
import {
  registerRentalProviderRoutes,
} from "../routes/rental/provider.js";
import { registerRentalProviderHostRoutes } from "../routes/rental/provider-hosts.js";
import {
  buildInMemoryListingsRateLimiter,
  registerRentalRenterRoutes,
} from "../routes/rental/renter/index.js";
import {
  registerRoomArtifactRoutes,
  type RoomArtifactRouteDeps,
} from "../routes/rooms/artifacts.js";
import {
  registerRoomPullRequestDiffRoutes,
  type RoomPullRequestDiffRouteDeps,
} from "../routes/rooms/pull-request-diff.js";
import {
  registerRoomBoardRoutes,
  type RoomBoardRouteDeps,
} from "../routes/rooms/board.js";
import {
  registerRoomEntryRoutes,
  type RoomEntryRouteDeps,
} from "../routes/rooms/entry.js";
import {
  registerRoomEventRoutes,
  type RoomEventRouteDeps,
} from "../routes/rooms/events.js";
import {
  registerRoomFocusRoutes,
  type RoomFocusRouteDeps,
} from "../routes/rooms/focus.js";
import {
  registerRoomJoinRoutes,
  type RoomJoinRouteDeps,
} from "../routes/rooms/join.js";
import {
  registerRoomMessageRoutes,
  type RoomMessageRouteDeps,
} from "../routes/rooms/messages/index.js";
import {
  registerRoomMetadataRoutes,
  type RoomMetadataRouteDeps,
} from "../routes/rooms/metadata.js";
import {
  registerRoomPresenceRoutes,
  type RoomPresenceRouteDeps,
} from "../routes/rooms/presence/index.js";
import {
  registerRoomReasoningRoutes,
  type RoomReasoningRouteDeps,
} from "../routes/rooms/reasoning.js";
import {
  registerRoomTaskRoutes,
  type RoomTaskRouteDeps,
} from "../routes/rooms/tasks/index.js";
import { registerSupervisorHostGrantRoutes } from "../routes/supervisor-host-grants.js";
import { registerExecutionDelegationRoutes } from "../routes/execution-delegations.js";
import { registerExecutionDelegationDecisionRoutes } from "../routes/execution-delegation-decisions.js";
import { registerExecutionApprovalPublicationRoutes } from "../routes/execution-approval-publications.js";
import { registerCommandReviewRoutes } from "../routes/command-reviews.js";
import { registerRoomAgentWorkRoutes } from "../routes/rooms/agent-work.js";
import { registerWebRoutes } from "../routes/web/index.js";
import { registerRemoteMcpRoutes } from "../routes/mcp/remote.js";
import { registerMcpOAuthRoutes } from "../routes/mcp/oauth.js";
import { RemoteMcpSessions } from "../remote-mcp/sessions.js";
import { InProcessDispatcher } from "../remote-mcp/in-process-dispatch.js";
import {
  createListing,
  updateListing,
  pauseListing,
  resumeListing,
  listMyListings,
  publicListings,
} from "../rental/listings.js";
import {
  createSession,
  acceptSession,
  declineSession,
  cancelSession,
  getSessionById,
  listProviderRequests,
  listProviderSessions,
} from "../rental/sessions.js";
import { provisionRentalRoomForProvider } from "../rental/room-projection.js";
import { publicRentalProviders } from "../rental/provider-hosts.js";
import { rentalActivityEvents } from "../rental/activity-emitter.js";
import { handleGitHubWebhookEvent } from "../github/webhook-handler.js";
import { replayStoredPullRequestMergeForTask } from "../github/room-event-projection/stored-merge-replay.js";
import { ensureTaskGitRoomForActiveWorkLease } from "../github/task-git-room.js";
import {
  contentDeletionEvents,
  artifactEvents,
  agentApprovalEvents,
  agentWorkEvents,
  executionDelegationEvents,
  githubRoomEvents,
  messageEvents,
  messageReactionEvents,
  messagePinEvents,
  reasoningEvents,
  roomResourceEvents,
  taskEvents,
  wakeRuleEvents,
  emitProjectMessage,
} from "./events.js";
import {
  roomEventBridgeLossEvents,
  setRoomEventBridgeInterestPredicate,
} from "./event-bridge.js";
import { messageInfoEvents } from "./message-info-events.js";
import { roomJoinRequestEvents } from "../rooms/join-request-events.js";
import { createRoomEventBroker, type RoomEventBroker } from "./room-event-broker.js";
import {
  createRoomMessageOverlayBatcher,
  type RoomMessageOverlayBatcher,
} from "./room-message-overlays.js";
import {
  emitTaskLifecycleStatusMessage,
  enforceFocusParentBoardWriteIsolation,
  enforceTaskAdmissionCoordination,
  enforceTaskAdmissionPreconditions,
  enforceTaskCoordinationMutation,
  isTrustedAgentCreator,
  rememberAgentRoomParticipant,
  rememberHumanRoomParticipant,
  rememberRoomParticipantFromMessage,
  validateOwnerTokenTaskActorKey,
} from "./room-services.js";

let attachmentCleanupTimer: ReturnType<typeof setInterval> | null = null;
let sharedRoomEventBroker: RoomEventBroker | null = null;
let sharedRoomMessageOverlayBatcher: RoomMessageOverlayBatcher | null = null;
let sharedAccountActivityHub: AccountActivityHub | null = null;

function getAccountActivityHub(): AccountActivityHub {
  if (!sharedAccountActivityHub) {
    sharedAccountActivityHub = new AccountActivityHub(databaseAccountActivityLoaders);
    sharedAccountActivityHub.attach({ presence: presenceChangeEvents, messages: messageEvents, tasks: taskEvents, github: githubRoomEvents });
  }
  return sharedAccountActivityHub;
}

function getRoomEventBroker(): RoomEventBroker {
  sharedRoomEventBroker ??= createRoomEventBroker({
    contentDeletionEvents,
    messageEvents,
    taskEvents,
    githubRoomEvents,
    reasoningEvents,
    artifactEvents,
    agentApprovalEvents,
    agentWorkEvents,
    executionDelegationEvents,
    wakeRuleEvents,
    messageReactionEvents,
    messagePinEvents,
    roomResourceEvents,
    joinRequestEvents: roomJoinRequestEvents,
    rentalActivityEvents,
    messageInfoEvents,
    bridgeLossEvents: roomEventBridgeLossEvents,
  });
  // The sidebar's activity stream needs a room's events too, even when no room stream is open on it here.
  setRoomEventBridgeInterestPredicate((roomId) =>
    (sharedRoomEventBroker?.hasInterest(roomId) ?? false) || (sharedAccountActivityHub?.watches(roomId) ?? false));
  return sharedRoomEventBroker;
}

let sharedRemoteMcpSessions: RemoteMcpSessions | null = null;

export function remoteMcpSessionsForTest(): RemoteMcpSessions | null {
  return sharedRemoteMcpSessions;
}

export function closeApiRouteEventBroker(): void {
  sharedRemoteMcpSessions?.close();
  sharedRemoteMcpSessions = null;
  if (attachmentCleanupTimer) clearInterval(attachmentCleanupTimer);
  attachmentCleanupTimer = null;
  sharedRoomEventBroker?.close();
  sharedRoomEventBroker = null;
  sharedRoomMessageOverlayBatcher?.close();
  sharedRoomMessageOverlayBatcher = null;
  sharedAccountActivityHub?.close();
  sharedAccountActivityHub = null;
  setRoomEventBridgeInterestPredicate(null);
}

export function registerApiRoutes(app: Express): void {
  attachmentCleanupTimer ??= setInterval(() => { void drainAttachmentDeletions().catch(() => {}); }, 60_000);
  attachmentCleanupTimer.unref();
  const roomEventBroker = getRoomEventBroker();
  sharedRoomMessageOverlayBatcher ??= createRoomMessageOverlayBatcher();
  const roomMessageOverlayBatcher = sharedRoomMessageOverlayBatcher;
  const roomEntryRouteDeps = {
    getProjectById,
    resolveExistingRoomRequest,
    getGitRoomBindingForRoom,
    isRepoBackedRoomId: isRepoRoomLocator,
    resolveGitHubRoomEntryDecision,
    resolveProjectRoomEntryDecision,
  } satisfies RoomEntryRouteDeps;

  registerWebRoutes(app);
  registerDesktopDownloadRoutes(app);

  registerRoomEntryRoutes(app, roomEntryRouteDeps);

  const githubIntegrationRouteDeps = {
    resolveCanonicalRoomRequestId,
    resolveRoomOrReply,
    resolveRoomRequestOrReply,
    requireAdmin,
    requireParticipant,
    getProjectAccessRoomId,
    resolveProjectRepoRoomAccessDecision,
  };

  const legacyProjectRouteDeps = {
    resolveRequestAuth,
    resolveCanonicalRoomRequestId,
    isRepoBackedRoomId: isRepoRoomLocator,
    isRepoBackedProject: isRepoAccessRoom,
    resolveRepoRoomAccessDecision,
    resolveProjectRepoRoomAccessDecision,
    replyRepoRoomAccessDecision,
    resolveProjectRole,
    requireAdmin,
    rememberHumanRoomParticipant,
    rememberAccountRoom: upsertAccountRoomRecent,
    getGitRoomBindingForRoom,
    resolveRoomMembershipDecision,
    replyRoomMembershipDecision,
  } satisfies LegacyProjectRouteDeps;

  const legacyProjectMessageRouteDeps = {
    roomEventBroker,
    roomMessageOverlayBatcher,
    resolveRequestProjectRepoAccessRoomName,
    resolveCanonicalRoomRequestId,
    requireParticipant,
    parseOptionalAgentPromptKind,
    parseOptionalReplyToMessageId,
    parseOptionalThreadRootMessageId,
    shouldIncludePromptOnlyMessages,
    emitProjectMessage,
    rememberRoomParticipantFromMessage,
    rememberAccountRoom: upsertAccountRoomRecent,
  } satisfies LegacyProjectMessageRouteDeps;

  const legacyProjectTaskRouteDeps = {
    resolveCanonicalRoomRequestId,
    getProjectById,
    requireAdmin,
    requireParticipant,
    normalizeOptionalString,
    enforceTaskAdmissionCoordination,
    isTrustedAgentCreator,
    emitTaskLifecycleStatusMessage,
    validateOwnerTokenTaskActorKey,
    enforceTaskCoordinationMutation,
    enforceFocusParentBoardWriteIsolation: ({ req, targetProject }) =>
      enforceFocusParentBoardWriteIsolation({
        req,
        targetProjectId: targetProject.id,
      }),
    ensureTaskGitRoomForActiveWorkLease,
  } satisfies LegacyProjectTaskRouteDeps;

  const roomMessageRouteDeps = {
    roomEventBroker,
    roomMessageOverlayBatcher,
    resolveRequestProjectRepoAccessRoomName,
    resolveCanonicalRoomRequestId,
    resolveRoomOrReply,
    resolveRoomRequestOrReply,
    requireParticipant,
    parseOptionalAgentPromptKind,
    parseOptionalReplyToMessageId,
    parseOptionalThreadRootMessageId,
    shouldIncludePromptOnlyMessages,
    emitProjectMessage,
    rememberRoomParticipantFromMessage,
    rememberAccountRoom: upsertAccountRoomRecent,
  } satisfies RoomMessageRouteDeps;

  const roomPresenceRouteDeps = {
    resolveCanonicalRoomRequestId,
    resolveRoomOrReply,
    resolveRoomRequestOrReply,
    requireAdmin,
    requireParticipant,
    rememberAgentRoomParticipant,
    emitProjectMessage,
  } satisfies RoomPresenceRouteDeps;

  const roomReasoningRouteDeps = {
    reasoningEvents,
    resolveCanonicalRoomRequestId,
    resolveRoomOrReply,
    resolveRoomRequestOrReply,
    requireParticipant,
  } satisfies RoomReasoningRouteDeps;

  const roomFocusRouteDeps = {
    getFocusRoomByKey,
    getTaskById,
    getTaskOwnershipState,
    concludeFocusRoom,
    resolveCanonicalRoomRequestId,
    resolveRoomOrReply,
    resolveRoomRequestOrReply,
    requireAdmin,
    requireParticipant,
    resolveProjectRole,
    getGitRoomBindingForRoom,
    getGitRoomBindingsForRooms,
    toRoomResponse,
    normalizeOptionalString,
    enforceFocusRoomConclusion: (input) => enforceTaskCoordinationMutation({
      ...input,
      updates: {},
      forcedMutation: { mutation: "focus_room_conclude", leaseKind: "work" },
    }),
    emitProjectMessage,
    formatFocusRoomConclusionMessage,
  } satisfies RoomFocusRouteDeps;

  const roomTaskRouteDeps = {
    taskEvents,
    getTaskById,
    getTaskOwnershipState,
    updateTask,
    updateTaskLinkingTicket,
    refreshLinkedTicket: async (roomId: string, externalRef: string) => {
      await getDefaultTrackerSync()?.refreshLinkedCard(roomId, externalRef);
    },
    resolveCanonicalRoomRequestId,
    resolveRoomOrReply,
    resolveRoomRequestOrReply,
    requireAdmin,
    requireParticipant,
    resolveProjectRole,
    toRoomResponse,
    normalizeOptionalString,
    enforceTaskAdmissionCoordination,
    isTrustedAgentCreator,
    emitTaskLifecycleStatusMessage,
    validateOwnerTokenTaskActorKey,
    enforceTaskCoordinationMutation,
    enforceFocusParentBoardWriteIsolation: ({ req, targetProject }) =>
      enforceFocusParentBoardWriteIsolation({
        req,
        targetProjectId: targetProject.id,
      }),
    getGitRoomBindingForRoom,
    ensureTaskGitRoomForActiveWorkLease,
    emitProjectMessage,
    replayStoredPullRequestMerge: replayStoredPullRequestMergeForTask,
  } satisfies RoomTaskRouteDeps;

  const roomEventRouteDeps = {
    resolveCanonicalRoomRequestId,
    resolveRoomOrReply,
    resolveRoomRequestOrReply,
    requireParticipant,
    getProjectAccessRoomId,
  } satisfies RoomEventRouteDeps;

  const roomArtifactRouteDeps = {
    artifactEvents,
    resolveCanonicalRoomRequestId,
    resolveRoomOrReply,
    resolveRoomRequestOrReply,
    requireParticipant,
    getActiveTaskLeases,
    getRoomSharedArtifactByIdentityKey,
    getRoomSharedArtifacts,
    linkRoomSharedArtifactToTask,
    publishWorkerArtifactFenced,
    requireWorkerRequestAgentIdentity,
    upsertRoomSharedArtifact,
  } satisfies RoomArtifactRouteDeps;

  const roomPullRequestDiffRouteDeps = {
    resolveCanonicalRoomRequestId,
    resolveRoomOrReply,
    requireParticipant,
    getGitHubAppRepositoryByRoomId,
    getGitHubAppInstallationById,
    getGitHubRoomEvents,
    fetchPullRequestUnifiedDiff,
  } satisfies RoomPullRequestDiffRouteDeps;

  const roomBoardRouteDeps = {
    taskEvents,
    ensureTaskGitRoomForActiveWorkLease,
    resolveCanonicalRoomRequestId,
    resolveRoomOrReply,
    resolveRoomRequestOrReply,
    requireAdmin,
    requireParticipant,
    normalizeOptionalString,
    emitProjectMessage,
    enforceFocusParentBoardWriteIsolation: ({ req, targetProject }) =>
      enforceFocusParentBoardWriteIsolation({
        req,
        targetProjectId: targetProject.id,
      }),
    enforceTaskCreateBoardIntentAdmission: enforceTaskAdmissionPreconditions,
  } satisfies RoomBoardRouteDeps;

  const roomMetadataRouteDeps = {
    getRoomCompanyAppearance,
    resolveCanonicalRoomRequestId,
    resolveRoomOrReply,
    resolveRoomRequestOrReply,
    requireAdmin,
    updateProjectDisplayName,
    resolveProjectRole,
    getGitRoomBindingForRoom,
    toRoomResponse,
  } satisfies RoomMetadataRouteDeps;

  const roomJoinRouteDeps = {
    getRoomCompanyAppearance,
    resolveCanonicalRoomRequestId,
    isRepoBackedRoomId: isRepoRoomLocator,
    resolveRepoRoomAccessDecision,
    replyRepoRoomAccessDecision,
    resolveRoomOrReply,
    getProjectAccessRoomId,
    getGitRoomBindingForRoom,
    isRepoBackedProject: isRepoAccessRoom,
    resolveProjectRepoRoomAccessDecision,
    resolveProjectRole,
    rememberHumanRoomParticipant,
    rememberAccountRoom: upsertAccountRoomRecent,
    resolveExistingRoomRequest,
    claimRoomAsCreator: ({ projectId, accountId }) => claimRoomAsCreator(projectId, accountId),
    resolveRoomMembershipDecision,
    replyRoomMembershipDecision,
    toRoomResponse,
  } satisfies RoomJoinRouteDeps;

  const githubWebhookRouteDeps = {
    toGitHubWebhookId,
    handleGitHubWebhookEvent,
  } satisfies GitHubWebhookRouteDeps;

  registerGitHubIntegrationSetupRoute(app, githubIntegrationRouteDeps);

  registerHealthRoutes(app);
  // Remote MCP tool calls run this same app in process (no network, no token).
  sharedRemoteMcpSessions?.close();
  sharedRemoteMcpSessions = new RemoteMcpSessions({ dispatcher: new InProcessDispatcher(app) });
  registerRemoteMcpRoutes(app, { sessions: sharedRemoteMcpSessions });
  registerMcpOAuthRoutes(app);

  registerGitHubAppCallbackRoute(app);

  registerGitHubWebhookRoutes(app, githubWebhookRouteDeps);
  registerTrackerWebhookRoutes(app);

  registerAuthRoutes(app);
  registerAppLoginRoutes(app);
  registerOrganizationConsentRoutes(app);
  registerConversationRoutes(app);
  registerAccountRoomRoutes(app);
  registerAccountUnreadRoutes(app);
  registerAccountActivityStreamRoute(app, { hub: getAccountActivityHub(), getAccountRoomsForAccount });
  registerMyWorkRoute(app);
  registerConnectorRoutes(app);
  registerTrackerRuleRoutes(app);
  registerJevMetricsRoute(app);
  registerAccountOrganizationRoutes(app);
  registerAccountGitHubRepositoryRoutes(app);
  registerOrganizationRoomRoutes(app);
  registerDesktopPushRoutes(app);

  registerGitHubIntegrationRoutes(app, githubIntegrationRouteDeps);

  registerLegacyProjectRoutes(app, legacyProjectRouteDeps);

  registerLegacyProjectMessageRoutes(app, legacyProjectMessageRouteDeps);

  registerLegacyProjectTaskRoutes(app, legacyProjectTaskRouteDeps);

  registerRoomJoinRoutes(app, roomJoinRouteDeps);
  registerRoomMessageRoutes(app, roomMessageRouteDeps);
  registerDemoMarkRoutes(app, {
    resolveProjectRole,
    liveDemoHub,
    participantRoom: (req, res) => resolveParticipantRoom(req, res, roomMessageRouteDeps),
  });
  registerRoomKnowledgeRoutes(app, roomMessageRouteDeps);
  registerWakeRuleRoutes(app, roomMessageRouteDeps);
  registerJobAgentRoutes(app, roomMessageRouteDeps);
  registerWakeRuleLinkRoutes(app);
  registerRoomPresenceRoutes(app, roomPresenceRouteDeps);
  registerSupervisorHostGrantRoutes(app, roomPresenceRouteDeps);
  registerExecutionDelegationRoutes(app, roomPresenceRouteDeps);
  registerExecutionDelegationDecisionRoutes(app, roomPresenceRouteDeps);
  registerExecutionApprovalPublicationRoutes(app, {
    ...roomPresenceRouteDeps,
    getProjectById,
  });
  registerCommandReviewRoutes(app, roomPresenceRouteDeps);
  registerRoomAgentWorkRoutes(app, roomMessageRouteDeps, roomPresenceRouteDeps);
  registerRoomReasoningRoutes(app, roomReasoningRouteDeps);
  registerRoomFocusRoutes(app, roomFocusRouteDeps);
  registerRoomTaskRoutes(app, roomTaskRouteDeps);
  registerRoomBoardRoutes(app, roomBoardRouteDeps);
  registerRoomEventRoutes(app, roomEventRouteDeps);
  registerRoomArtifactRoutes(app, roomArtifactRouteDeps);
  registerRoomPullRequestDiffRoutes(app, roomPullRequestDiffRouteDeps);
  registerConversationRoutingRoutes(app, { ...roomMetadataRouteDeps, requireParticipant });
  registerRoomTrackerFilterRoutes(app, { ...roomMetadataRouteDeps, requireParticipant });
  registerRoomSettingsRoutes(app, { ...roomMetadataRouteDeps, requireParticipant });
  registerRoomHistorySummaryRoutes(app, { ...roomMetadataRouteDeps, requireParticipant });
  registerRoomNotificationPreferenceRoutes(app, roomMessageRouteDeps);
  registerRoomMemberRoutes(app, roomMessageRouteDeps);
  registerRoomInviteRoutes(app, roomMessageRouteDeps);
  registerAgentAskRoutes(app, roomMessageRouteDeps);
  registerRoomMetadataRoutes(app, roomMetadataRouteDeps);
  registerRentalProviderRoutes(app, {
    createListing,
    updateListing,
    pauseListing,
    resumeListing,
    listMyListings,
    acceptSession,
    declineSession,
    provisionSession: provisionRentalRoomForProvider,
    listProviderRequests,
    listProviderSessions,
  });
  registerRentalProviderHostRoutes(app);
  registerRentalInternalRoutes(app);
  registerRentalRenterRoutes(app, {
    publicListings,
    publicProviders: publicRentalProviders,
    shouldAllowListingsQuery: buildInMemoryListingsRateLimiter(),
    createSession,
    getSessionById,
    cancelSession,
    resolveAuthorizedTargetRoom: async (req, res, roomId) => {
      const canonicalRoomId = await resolveCanonicalRoomRequestId(roomId);
      const room = await resolveRoomOrReply(canonicalRoomId, res);
      if (!room || !(await requireParticipant(req, res, room))) return null;
      return room.id;
    },
  });
  registerContentDeletionRoutes(app, { resolveCanonicalRoomRequestId, resolveRoomOrReply, requireParticipant, requireAdmin, resolveProjectRole });
  // The LetAgents API (shared/api contract); its routes are listed in v1/areas.ts.
  registerApiV1Routes(app);
}
