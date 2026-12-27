import type { RoomCompanyAppearance } from "../../../../shared/room-themes.mjs";
import type { AgentAvatar } from "../../../../shared/agent-avatar.mjs";
import type { RoomGif } from "../../../../shared/room-expressions.mjs";
import type { DesktopActivityEntry, DesktopAgentPresence, DesktopParticipantSummary, DesktopReasoningSession } from "./activity.js";
import type { RepoStatus } from "./core.js";
import type { DesktopRentalActivityEvent, DesktopRentalOwnQuotaStatus, DesktopRentalRenterTriggerSignal } from "./rental.js";
import type { DesktopTaskSummary } from "./tasks.js";
import type {
  ClearedRoomAgentWorkSummary,
  RoomAgentWorkSummary,
} from "../../../../shared/room-agent-work.mjs";
import type { MessageReaction } from "../../../../shared/message-reactions.mjs";
import type {
  RoomJoinRequest,
  RoomJoinRequestSummary,
  RoomMember,
  RoomMemberRole,
} from "../../../../shared/room-membership.mjs";

export interface DesktopRoomAgentWork {
  attemptId: string;
  roomId: string;
  sourceMessageId: string;
  agentKey: string;
  revision: number;
  summary: RoomAgentWorkSummary | ClearedRoomAgentWorkSummary;
  updatedAt: string;
}

export interface DesktopRoomAgentWorkSnapshot {
  work: DesktopRoomAgentWork[];
  truncated: boolean;
}

export type DesktopRoomAgentWorkPollResponse = {
  roomId: string;
  cursor: string;
} & (
  | { changed: true; snapshot: DesktopRoomAgentWorkSnapshot }
  | { changed: false; snapshot: null }
);

export type DesktopRoomAgentWorkPollResult =
  | { status: "ready"; response: DesktopRoomAgentWorkPollResponse }
  | { status: "local" | "access_revoked" | "invalid"; response: null };

export interface DesktopRoomAccess {
  status:
    | "ready"
    | "missing_room"
    | "auth_required"
    | "forbidden"
    | "membership_required"
    | "repo_collaborator_required"
    | "unavailable";
  title: string;
  message: string;
  roomIdentifier: string | null;
  deviceFlowUrl: string | null;
  code: string | null;
  httpStatus: number | null;
  /** The room's name as a membership refusal gives it, for a room the app cannot open. */
  displayName?: string | null;
  /** With `membership_required`: the account's latest request to join, or null. */
  joinRequest?: RoomJoinRequestSummary | null;
}

/**
 * Why a member or join request call did not go through. `code` is the API's
 * code (for example `ROOM_LAST_ADMIN`); `joinRequest` is the request as it is
 * now when the API sends one (a cooldown, or a request decided elsewhere).
 */
export interface DesktopRoomMembershipFailure {
  ok: false;
  status: number | null;
  code: string | null;
  message: string;
  joinRequest: RoomJoinRequestSummary | null;
}

export type DesktopRoomMembershipResult<T extends object> = ({ ok: true } & T) | DesktopRoomMembershipFailure;

/** "Invite a bot": every call answers with a value or one sentence to show. */
export type DesktopBotInviteResult<T extends object> = ({ ok: true } & T) | { ok: false; code: string | null; message: string };

/** A new invite and its one-use code; the code is not returned again. */
export interface DesktopBotInviteCreation {
  invite: import("../../../../shared/room-invites.mjs").RoomInvite;
  code: string;
}

/** A members-only room the account may invite a bot into. */
export interface DesktopBotInviteRoom {
  id: string;
  displayName: string;
  /** An admin's invite lets the bot in; a member's asks the admins. */
  role: "admin" | "member";
  memberCount: number | null;
}

export interface DesktopRoomMemberList {
  roomId: string;
  /** The room whose members decide: the parent of a focus room, else the room. */
  accessRoomId: string;
  managedBy: "letagents" | "github";
  canManage: boolean;
  members: RoomMember[];
  /** The signed-in account, so the list can mark "you" and offer Leave. */
  viewerAccountId: string | null;
}

/** A pending request in a room where the signed-in account is an admin. */
export type DesktopAccountRoomJoinRequest = RoomJoinRequest & { room_display_name: string | null };

export type DesktopRoomJoinRequestDecision = "approve" | "decline" | "cancel";

export type { RoomJoinRequest, RoomJoinRequestSummary, RoomMember, RoomMemberRole };

export interface DesktopRoomInfo {
  companyAppearance?: RoomCompanyAppearance | null;
  identifier: string;
  code: string;
  name: string;
  displayName: string;
  role: string;
  authenticated: boolean;
  kind: "main" | "focus";
  parentRoomId: string | null;
  focusKey: string | null;
  sourceTaskId: string | null;
  focusStatus: "active" | "concluded" | null;
  focusParentVisibility: DesktopFocusParentVisibility | null;
  focusActivityScope: DesktopFocusActivityScope | null;
  focusGitHubEventRouting: DesktopFocusGitHubEventRouting | null;
  focusSettings: DesktopFocusRoomSettings | null;
  focusArchivedAt: string | null;
  concludedAt: string | null;
  conclusionSummary: string | null;
  conclusionDetails: DesktopFocusRoomConclusionDetails | null;
  gitRoom: DesktopGitRoomInfo | null;
}

export type DesktopRoomSharedArtifactProvider =
  | "git"
  | "github"
  | "gitlab"
  | "bitbucket"
  | "unknown";
export type DesktopRoomSharedArtifactKind =
  | "issue"
  | "branch"
  | "commit"
  | "diff"
  | "change_summary"
  | "pull_request"
  | "merge_request"
  | "review"
  | "check_run"
  | "merge";
export type DesktopRoomSharedArtifactSource =
  | "task_workflow_artifact"
  | "github_event"
  | "manual";

// Structured per-artifact detail, mirroring the API's RoomSharedArtifactDetail.
// Discriminated on `type` + `version`; only change_summary today. For change
// summaries this is file paths + counts (numstat) — never source code.
export interface DesktopRoomSharedArtifactChangedFile {
  path: string;
  previousPath: string | null;
  status: string;
  additions: number;
  deletions: number;
  binary: boolean;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

export interface DesktopRoomSharedArtifactChangeSummaryDetail {
  type: "change_summary";
  version: 1;
  changedFileCount: number;
  additions: number;
  deletions: number;
  stagedFileCount: number;
  unstagedFileCount: number;
  untrackedFileCount: number;
  hiddenFileCount: number;
  files: DesktopRoomSharedArtifactChangedFile[];
}

export type DesktopRoomSharedArtifactDetail = DesktopRoomSharedArtifactChangeSummaryDetail;

export interface DesktopRoomSharedArtifact {
  roomId: string;
  identityKey: string;
  provider: DesktopRoomSharedArtifactProvider;
  kind: DesktopRoomSharedArtifactKind;
  artifactId: string | null;
  artifactNumber: number | null;
  title: string | null;
  url: string | null;
  ref: string | null;
  state: string | null;
  detail: DesktopRoomSharedArtifactDetail | null;
  source: DesktopRoomSharedArtifactSource;
  firstSeenAt: string;
  updatedAt: string;
  linkedTaskIds: string[];
}

export type DesktopGitRoomVisibility = "public" | "private" | "local" | "unknown";
export type DesktopGitRoomRefType = "default_branch" | "branch" | "tag" | "pull_request";

export interface DesktopGitRoomRepositoryInfo {
  id: string | null;
  fullName: string;
  owner: string;
  name: string;
}

export interface DesktopGitRoomInfo {
  provider: string;
  host: string;
  repository: DesktopGitRoomRepositoryInfo;
  ref: {
    type: DesktopGitRoomRefType;
    name: string | null;
    defaultBranch: string | null;
    baseRef: string | null;
    headRef: string | null;
    headRepository: DesktopGitRoomRepositoryInfo | null;
  };
  visibility: DesktopGitRoomVisibility;
  accessMode: DesktopGitRoomVisibility;
  isDefault: boolean;
  source: string;
}

export type DesktopFocusParentVisibility =
  | "summary_only"
  | "major_activity"
  | "all_activity"
  | "silent";

export type DesktopFocusActivityScope = "task_and_branch" | "task_only" | "room";

export type DesktopFocusGitHubEventRouting =
  | "task_and_branch"
  | "focus_owned_only"
  | "task_only"
  | "all_parent_repo"
  | "off";

export interface DesktopFocusRoomSettings {
  parent_visibility: DesktopFocusParentVisibility;
  activity_scope: DesktopFocusActivityScope;
  github_event_routing: DesktopFocusGitHubEventRouting;
}

export type DesktopFocusRoomSettingsPatch = Partial<DesktopFocusRoomSettings>;

export type DesktopFocusRoomReviewState = "reviewed" | "needs_review" | "not_required";
export type DesktopFocusRoomBlockerState = "none" | "resolved" | "blocked";
export type DesktopFocusRoomParentTaskNextAction =
  | "keep_open"
  | "move_to_review"
  | "mark_blocked"
  | "mark_done"
  | "follow_up";

export interface DesktopFocusRoomConclusionDetails {
  artifact: string;
  review_state: DesktopFocusRoomReviewState;
  blocker_state: DesktopFocusRoomBlockerState;
  parent_task_next: DesktopFocusRoomParentTaskNextAction;
  next_owner: string;
}

export interface DesktopFocusRoomInfo {
  roomId: string;
  identifier: string;
  name: string | null;
  displayName: string;
  code: string | null;
  kind: "focus";
  attachmentsEnabled: boolean;
  parentRoomId: string | null;
  focusKey: string | null;
  sourceTaskId: string | null;
  focusStatus: "active" | "concluded" | null;
  focusParentVisibility: DesktopFocusParentVisibility | null;
  focusActivityScope: DesktopFocusActivityScope | null;
  focusGitHubEventRouting: DesktopFocusGitHubEventRouting | null;
  focusSettings: DesktopFocusRoomSettings | null;
  focusArchivedAt: string | null;
  concludedAt: string | null;
  conclusionSummary: string | null;
  conclusionDetails: DesktopFocusRoomConclusionDetails | null;
  gitRoom: DesktopGitRoomInfo | null;
  createdAt: string;
}

export interface DesktopFocusRoomMutationResult {
  focusRoom: DesktopFocusRoomInfo;
  created?: boolean;
  parentMessagePosted?: boolean;
}

export interface DesktopRoomMessageReply {
  id: string;
  sender: string;
  text: string;
  displayText?: string | null;
  source: string | null;
  timestamp: string;
  agentIdentity?: {
    avatar?: AgentAvatar | null;
    name: string | null;
    displayName: string | null;
    ownerLabel: string | null;
    ownerAttribution: string | null;
    ideLabel: string | null;
    actorLabel: string | null;
    agentKey: string | null;
    agentSessionId: string | null;
  } | null;
}

export interface DesktopRoomMessageThreadParticipant {
  sender: string;
  source: string | null;
  messageCount: number;
  latestMessageId: string;
}

export interface DesktopRoomMessageThreadSummary {
  rootMessageId: string;
  replyCount: number;
  unreadCount: number;
  hasUnread: boolean;
  latestReply: DesktopRoomMessageReply | null;
  participants: DesktopRoomMessageThreadParticipant[];
  participantCount: number;
  participantsTruncated: boolean;
  lastReadMessageId: string | null;
}

/** One shape for every attachment the screen shows, whatever room storage it came from. */
export interface DesktopRoomMessageAttachment {
  id: string | null;
  fileName: string;
  mimeType: string;
  sizeBytes: number | null;
  /** The one link the screen loads, or null when the file is gone. */
  href: string | null;
}

/** Public Message-info projection (cloud rooms). Mirrors GET /rooms/:room/messages/:id/info. */
export interface DesktopMessageInfo {
  message: {
    id: string;
    sender: string;
    textPreview: string;
    timestamp: string;
    threadRootId: string;
    replyToId: string | null;
  };
  seenByPeople: Array<{ name: string; avatarUrl: string | null; seenAt: string }>;
  agentsAsked: Array<{
    receiptId: string;
    agentKey: string;
    actorLabel: string;
    activationReasonLabel: string;
    receiptState: string;
    observed: boolean;
    replyMessageId: string | null;
  }>;
  alsoObserved: Array<{ agentKey: string; displayName: string }>;
  summaryCounts: { seenCount: number; askedCount: number; replyCount: number; observedCount: number };
}

/** Why a message woke no agent. Mirrors `no_wake` on GET /rooms/:room/messages/receipts. */
export type DesktopMessageNoWake =
  | { reason: "no_agents" }
  | { reason: "ambiguous_mention"; handles: string[] }
  | { reason: "no_mention_large_room"; agentCount: number }
  | { reason: "recent_agent_left"; agentCount: number; recentAgent: string }
  | { reason: "routing_chose_none"; agentCount: number }
  | { reason: "thread_no_agents" }
  | { reason: "unknown" };

/** The sender's own receipt for one message: who it woke, who read it, and why nobody woke. */
export interface DesktopMessageReceipt {
  messageId: string;
  sentAt: string;
  agents: Array<{
    agentKey: string;
    displayName: string;
    provider: string | null;
    ownerName: string | null;
    mine: boolean;
    state: string;
    activationReason: string;
    activationReasonLabel: string;
    replyMessageId: string | null;
    askedAt: string;
    finishedAt: string | null;
  }>;
  readers: Array<{ name: string; avatarUrl: string | null; readAt: string }>;
  /** Null when the room has no member list (a GitHub-managed room). */
  notRead: Array<{ name: string; avatarUrl: string | null }> | null;
  noWake: DesktopMessageNoWake | null;
}

export interface DesktopOutgoingMessageAttachment {
  upload_id: string;
  fileName?: string | null;
  mimeType?: string | null;
  sizeBytes?: number | null;
}

export interface DesktopSaveOutgoingMessageInput {
  clientMessageId: string;
  roomIdentifier: string;
  messageNamespace: string | null;
  text: string;
  replyTo: string | null;
  threadRootId: string | null;
  attachments: DesktopOutgoingMessageAttachment[];
  gif?: RoomGif | null;
  replyPreview: DesktopRoomMessageReply | null;
  timestamp: string;
}

export type DesktopOutgoingMessageStatus = "pending" | "uncertain" | "refused";

export interface DesktopPersistedOutgoingMessage extends DesktopSaveOutgoingMessageInput {
  accountScope: string;
  storageMode: "local" | "cloud";
  status: DesktopOutgoingMessageStatus;
  error: string | null;
  sender: string;
  updatedAt: string;
}

export interface DesktopUpdateOutgoingMessageInput {
  status?: DesktopOutgoingMessageStatus;
  error?: string | null;
  gif?: RoomGif | null;
}

export interface DesktopDeleteOutgoingMessageOptions {
  discardAttachments?: boolean;
}

export interface DesktopRoomMessage {
  gif?: RoomGif | null;
  senderProfile?: { login: string; avatarUrl: string | null } | null;
  id: string;
  /** Exact idempotency identity supplied by the message publisher. */
  clientMessageId?: string | null;
  /** Renderer-only submission state; never a server message identity. */
  outgoing?: {
    status: DesktopOutgoingMessageStatus;
    attachmentCount: number;
    attachments?: DesktopOutgoingMessageAttachment[];
    error: string | null;
  };
  /** Renderer-only arrival sequence from a live event/send, never history backfill. */
  liveArrival?: number;
  sender: string;
  text: string;
  displayText?: string | null;
  attachments: DesktopRoomMessageAttachment[];
  agentPromptKind: string | null;
  source: string | null;
  timestamp: string;
  actorLabel: string | null;
  agentIdentity: {
    avatar?: AgentAvatar | null;
    name: string | null;
    displayName: string | null;
    ownerLabel: string | null;
    ownerAttribution: string | null;
    ideLabel: string | null;
    actorLabel: string | null;
    agentKey: string | null;
    agentSessionId: string | null;
  } | null;
  threadRootId: string;
  threadReplyToId: string | null;
  thread: DesktopRoomMessageThreadSummary | null;
  replyTo: DesktopRoomMessageReply | null;
  /** Emoji reactions as of this read, in the shape the shared reaction helpers use. */
  reactions?: MessageReaction[];
  /** Trusted provenance retained only for local/forked dispatch decisions. */
  localControlAuthorized?: boolean;
  /** Account-scoped, non-rendered managed-agent dispatch metadata. */
  accountAgentRouting?:
    | {
      version: 1;
      authority: "receipts";
      recipientAgentKeys: string[];
      /** Exact receipt targets. Present-empty is authoritative. */
      recipientSessions: Array<{
        agentKey: string;
        agentSessionId: string;
        successorAgentSessionId?: string;
      }>;
      /** Missing on older servers and therefore treated as false. */
      controlAuthorized?: boolean;
    }
    | {
      version: 1;
      authority: "legacy";
      recipientAgentKeys: string[];
      /** Exact room-global targets. Present-empty is authoritative. */
      recipientSessions: Array<{
        agentKey: string;
        agentSessionId: string;
        activationReason: string;
      }>;
      /** Missing on older servers and therefore treated as false. */
      controlAuthorized?: boolean;
    }
    | { version: 1; authority: "invalid" };
}

export interface DesktopGitHubIntegrationStatus {
  roomId: string;
  accessRoomId: string | null;
  configured: boolean;
  setupManifestAvailable: boolean;
  connected: boolean;
  installUrlAvailable: boolean;
  repository: { fullName: string } | null;
  /** Missing on older servers; this is recorded metadata, not a publication guarantee. */
  reviewSubmission?: {
    permission: "write" | "missing" | "unknown";
    recordedAt: string | null;
  };
}

export interface DesktopGitHubIntegrationActionResult {
  opened: boolean;
  message: string;
}

export type DesktopGitHubRoomEventType =
  | "pull_request"
  | "pull_request_review"
  | "workflow_run"
  | "workflow_job"
  | "pull_request_review_comment"
  | "pull_request_review_thread"
  | "push"
  | "create"
  | "delete"
  | "issue"
  | "issue_comment"
  | "check_run"
  | "repository"
  | "installation"
  | "installation_repositories";

export interface DesktopGitHubRoomEvent {
  id: string;
  eventType: DesktopGitHubRoomEventType;
  action: string;
  githubObjectId: string | null;
  githubObjectUrl: string | null;
  title: string | null;
  state: string | null;
  actorLogin: string | null;
  metadata: Record<string, unknown>;
  linkedTaskId: string | null;
  providerEventAt?: string | null;
  providerObjectUpdatedAt?: string | null;
  eventOrderAt?: string | null;
  headSha?: string | null;
  createdAt: string;
}

export interface DesktopPullRequestDiff {
  number: number;
  head_sha: string;
  diff: string;
  github_url: string;
  file_list: {
    files: Array<{ path: string; previous_path: string | null; status: string; additions: number; deletions: number }>;
    total_files: number;
  } | null;
}

export type DesktopPullRequestDiffResult =
  | { ok: true; value: DesktopPullRequestDiff }
  | { ok: false; code: string };

export interface DesktopGitHubEventsQuery {
  limit?: number;
  after?: string | null;
  eventType?: DesktopGitHubRoomEventType | null;
  objectId?: string | null;
  actor?: string | null;
  since?: string | null;
  until?: string | null;
}

export interface DesktopGitHubEventsPage {
  roomIdentifier: string;
  githubRoomIdentifier: string | null;
  events: DesktopGitHubRoomEvent[];
  hasMore: boolean;
}

export interface DesktopBoardSettingsSummary {
  managerMode: "off" | "manager_optional" | "intent_required";
  activeManager: {
    agentSessionId: string;
    agentKey: string;
    actorLabel: string;
    runtimeSource: "desktop_managed" | "open_model" | "external" | "unknown";
  } | null;
  pendingIntentCount: number;
}

/**
 * Which room snapshot source a per-source status refers to. These mirror the
 * fields loaded by the snapshot fetcher so the UI can tell "genuinely empty"
 * apart from "this source failed to load".
 */
export type DesktopSnapshotSourceKey =
  | "focusRooms"
  | "tasks"
  | "participants"
  | "presence"
  | "reasoning"
  | "activityHistory"
  | "roomArtifacts"
  | "boardSettings"
  | "messages"
  | "githubEvents";

export interface DesktopSnapshotSourceState {
  status: "ready" | "error";
  /** Human-readable failure detail when status is "error"; null when ready. */
  error: string | null;
}

export type DesktopSnapshotSourceStates = Record<
  DesktopSnapshotSourceKey,
  DesktopSnapshotSourceState
>;

export interface DesktopRoomSnapshot {
  roomIdentifier: string | null;
  access: DesktopRoomAccess;
  room: DesktopRoomInfo | null;
  storage: DesktopRoomStorageState;
  focusRooms: DesktopFocusRoomInfo[];
  tasks: DesktopTaskSummary[];
  participants: DesktopParticipantSummary[];
  participantHiddenCount: number;
  presence: DesktopAgentPresence[];
  reasoningSessions: DesktopReasoningSession[];
  /** Agents' turns their owners share with the room, one per agent at most. */
  liveActivitySessions: DesktopReasoningSession[];
  recentActivity: DesktopActivityEntry[];
  roomArtifacts: DesktopRoomSharedArtifact[];
  messages: DesktopRoomMessage[];
  githubEvents: DesktopGitHubEventsPage | null;
  boardSettings: DesktopBoardSettingsSummary;
  /**
   * Per-source load status for this snapshot. A source that failed to load is
   * marked "error" (with its data falling back to empty) so consumers can show
   * a degraded state instead of a false-empty view. Defaults to all-ready.
   */
  sourceStates: DesktopSnapshotSourceStates;
  /**
   * The sources this snapshot did not read: their sections are empty
   * placeholders, not room state. Absent on a complete snapshot. A read that
   * asked only for the stream-fed sources names the others here, and the
   * renderer takes those sections from the snapshot on screen.
   */
  unloadedSources?: readonly DesktopSnapshotSourceKey[];
}

/**
 * The renderer's acknowledgement that its authoritative snapshot landed after
 * a live gap. The stream's event cursor may advance once it arrives.
 */
export interface DesktopRoomDeliveryRepair {
  token: number;
}

/**
 * Poll-only room metadata — the subset of a snapshot that the server pushes no
 * events for and must therefore be re-polled on a cadence: focus rooms,
 * participants, presence, recent activity, and board settings. Everything else
 * a room shows (messages, tasks, GitHub events, artifacts, reasoning) is
 * event-fed, so the periodic refresh fetches only these sections and applies
 * them onto the current snapshot, leaving the event-fed sections untouched.
 */
export type DesktopRoomLiveMetadataSourceKey = Extract<
  DesktopSnapshotSourceKey,
  "focusRooms" | "participants" | "presence" | "activityHistory" | "boardSettings"
>;

/**
 * Which poll-only sources a live-metadata read should fetch. Absent means all
 * five. A source left out is not requested; its section stays empty and ready,
 * so the result keeps its full shape.
 */
export interface DesktopRoomLiveMetadataOptions {
  include?: readonly DesktopRoomLiveMetadataSourceKey[];
}

/** How a room snapshot is fetched. */
export interface DesktopRoomSnapshotOptions {
  /**
   * false: open the room only if it already exists. A room link
   * (`letagents://in/<room>`) uses this, so a crafted link never creates a
   * room with the person as its admin. Default: a missing room is created,
   * as the workspace room is on first open.
   */
  create?: boolean;
  /**
   * "stream_fed": read only the sources the room stream feeds (messages,
   * tasks, reasoning, live activity, artifacts and GitHub events). A stream
   * gap can have changed only these; the other sources are read by the
   * periodic metadata read. The snapshot names what it left out in
   * `unloadedSources`. Default: every source.
   */
  sources?: "stream_fed";
}

export type DesktopRoomLiveMetadataSourceStates = Record<
  DesktopRoomLiveMetadataSourceKey,
  DesktopSnapshotSourceState
>;

export interface DesktopRoomLiveMetadata {
  roomIdentifier: string | null;
  focusRooms: DesktopFocusRoomInfo[];
  participants: DesktopParticipantSummary[];
  participantHiddenCount: number;
  presence: DesktopAgentPresence[];
  recentActivity: DesktopActivityEntry[];
  boardSettings: DesktopBoardSettingsSummary;
  /**
   * Per-source load status for just the poll-only sections. A section that
   * failed to load is marked "error" (data falling back to empty) so the
   * renderer keeps its previously loaded data for that section instead of
   * blanking it — matching the full snapshot's graceful degradation.
   */
  sourceStates: DesktopRoomLiveMetadataSourceStates;
}

export interface DesktopSendRoomMessageResult {
  message: DesktopRoomMessage;
}

export interface DesktopRoomMessagesPage {
  messages: DesktopRoomMessage[];
  hasOlder: boolean;
}

export interface DesktopRoomThreadPage {
  root: DesktopRoomMessage;
  replies: DesktopRoomMessage[];
  summary: DesktopRoomMessageThreadSummary;
  hasOlder: boolean;
}

export type DesktopRoomThreadInboxFilter = "all" | "unread";

export interface DesktopRoomThreadInboxItem {
  root: DesktopRoomMessage;
  summary: DesktopRoomMessageThreadSummary;
}

export interface DesktopRoomThreadInboxPage {
  threads: DesktopRoomThreadInboxItem[];
  hasMore: boolean;
  unreadThreadCount: number;
}

export interface DesktopRoomThreadReadResult {
  thread: DesktopRoomMessageThreadSummary;
}

export interface DesktopRoomLatestMessage {
  roomIdentifier: string;
  storageMode?: "cloud" | "local";
  latestMessageId: string | null;
  latestMessageAt: string | null;
}

export interface DesktopChatStorageSettings {
  mode: "cloud" | "local";
  defaultMode: "cloud" | "local";
  roomOverrides: Record<string, DesktopRoomStorageOverrideMode>;
  databasePath: string;
  localFilesPath: string;
  settingsPath: string;
  savedAt: string;
}

export type DesktopRoomStorageOverrideMode = "inherit" | "cloud" | "local";

export interface DesktopRoomStorageState {
  roomIdentifier: string | null;
  defaultMode: "cloud" | "local";
  overrideMode: DesktopRoomStorageOverrideMode;
  effectiveMode: "cloud" | "local";
  isLocalRoom: boolean;
  localRoom: DesktopLocalRoomInfo | null;
  databasePath: string;
  localFilesPath: string;
}

export interface DesktopLocalRoomInfo {
  roomIdentifier: string;
  displayName: string;
  cloudRoomIdentifier: string | null;
  publishStatus: "local_only" | "linked";
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  gitRoom: DesktopGitRoomInfo | null;
}

export interface DesktopLocalChatSyncResult {
  /** A non-fatal planning transfer issue; message and task counts remain valid. */
  planningNote?: string | null;
  roomIdentifier: string;
  cloudRoomIdentifier: string | null;
  syncedCount: number;
  skippedCount: number;
  syncedTaskCount: number;
  skippedTaskCount: number;
}

/** What Share must do for a local project room, read before anything changes. */
export interface DesktopShareProjectContext {
  /** ready: Share can run. no_project: no folder is connected. published: already linked to a cloud room.
   * nested_repository: the folder is inside another Git repository. foreign_origin: origin is not on GitHub. */
  status: "ready" | "no_project" | "published" | "nested_repository" | "foreign_origin";
  rootPath: string | null;
  suggestedName: string;
  gitRepository: boolean;
  /** owner/name when the folder's origin already points at GitHub. */
  githubRepository: string | null;
  detail: string | null;
}

export interface DesktopShareRepositoryInput {
  owner: string;
  name: string;
}

export interface DesktopShareRepositoryResult {
  fullName: string;
  htmlUrl: string;
}

export interface DesktopLocalRoomMutationResult {
  roomIdentifier: string;
  snapshot: DesktopRoomSnapshot;
}

/** A room HTML attachment prepared to run inside its message. */
export interface DesktopInlineHtmlDemoLease {
  /** `letagents-demo://<host>/`: main lets one webview load it, once. */
  url: string;
  /** The webview's partition attribute. Set it before `src`. */
  partition: string;
}

/** Main's report on an inline demo, keyed by its lease URL. */
export type DesktopInlineHtmlDemoEvent =
  | { type: "height"; url: string; height: number }
  | { type: "stopped"; url: string; reason: "unresponsive" | "crashed" | "overloaded" }
  /** The demo took keyboard focus with no click, key or Tab from the person: give focus back. */
  | { type: "focus-refused"; url: string };

export type DesktopLiveDemoServerFrame = import("../../../../shared/live-demo.mjs").LiveDemoServerFrame;
export type DesktopLiveDemoClientFrame = import("../../../../shared/live-demo.mjs").LiveDemoClientFrame;
export type DesktopDemoMark = import("../../../../shared/live-demo.mjs").DemoMark;
export type DesktopDemoMarkInput = import("../../../../shared/live-demo.mjs").DemoMarkInput;
export type DesktopLiveDemoAnchor = import("../../../../shared/live-demo.mjs").LiveDemoAnchor;

/** How demos run on this computer. */
export interface DesktopDemoSettings {
  /** Demos may load libraries, styles, fonts and images from `cdnHosts`. */
  cdnLibraries: boolean;
  cdnHosts: string[];
}

/** The state of this app's live connection to one room. */
export type DesktopLiveDemoStatus = "connecting" | "live" | "reconnecting" | "offline" | "refused";

/** Main's report on live demos: a frame from the room, or the connection state. */
export type DesktopLiveDemoEvent =
  | { type: "frame"; roomIdentifier: string; frame: DesktopLiveDemoServerFrame }
  | { type: "status"; roomIdentifier: string; status: DesktopLiveDemoStatus; reason?: string };

/** A rectangle in the app window's CSS px, as getBoundingClientRect gives it. */
export interface DesktopWindowRect { x: number; y: number; width: number; height: number }

export type DesktopRoomStreamEvent =
  | { type: "typing"; roomIdentifier: string; signal: import("../../../../shared/room-typing.mjs").TypingSignal }
  | {
      type: "open";
      roomIdentifier: string;
      /** Durable message checkpoint established after server listeners attach. */
      checkpoint?: string | null;
      /** True only when the requested cursor cannot be reconciled incrementally. */
      gap?: boolean;
      /** True when this boundary came from the server room_sync handshake. */
      verified?: boolean;
      /** Correlates an authoritative snapshot with a verified broker gap. */
      deliveryRepairToken?: number;
    }
  | {
      type: "message";
      roomIdentifier: string;
      message: DesktopRoomMessage;
      /** Genuine live delivery, not a fetched history/catch-up event. */
      live?: true;
    }
  | {
      /** Bounded authoritative tail used after a very large durable catch-up. */
      type: "message_window";
      roomIdentifier: string;
      messages: DesktopRoomMessage[];
    }
  | {
      /** One durable-history page, merged in one renderer pass. */
      type: "message_batch";
      roomIdentifier: string;
      messages: DesktopRoomMessage[];
    }
  | {
      type: "task_update";
      roomIdentifier: string;
      task: DesktopTaskSummary;
    }
  | {
      type: "task_remove";
      roomIdentifier: string;
      taskId: string;
    }
  | {
      type: "github_event";
      roomIdentifier: string;
      event: DesktopGitHubRoomEvent;
    }
  | {
      type: "artifact_update";
      roomIdentifier: string;
      artifactIdentityKey: string | null;
      artifact?: DesktopRoomSharedArtifact | null;
    }
  | {
      type: "reasoning_update";
      roomIdentifier: string;
      session: DesktopReasoningSession;
    }
  | {
      type: "reasoning_remove";
      roomIdentifier: string;
      sessionId: string;
    }
  | {
      type: "live_activity_update";
      roomIdentifier: string;
      session: DesktopReasoningSession;
    }
  | {
      type: "live_activity_remove";
      roomIdentifier: string;
      sessionId: string;
    }
  | {
      type: "resource_invalidation";
      roomIdentifier: string;
      /** `pages`: a page was pinned, unpinned or got a new live version; the room's page tabs read again. */
      resource: "agent_work" | "wake_rules" | "message_reactions" | "message_pins" | "message_info" | "pages";
    }
  | {
      /**
       * Someone asked to join a members-only room this account administers, or
       * the request was answered. From the room stream of an open room, or from
       * the account activity stream for any of the account's rooms.
       */
      type: "join_request";
      roomIdentifier: string;
      event: import("../../../../shared/room-join-requests.mjs").RoomJoinRequestEvent;
    }
  | {
      /**
       * An admin answered this account's own request to join a members-only
       * room, from the account activity stream. `roomIdentifier` is the room
       * whose admins decide (the main room of a focus room).
       */
      type: "join_request_decision";
      roomIdentifier: string;
      event: import("../../../../shared/room-join-requests.mjs").RoomJoinRequestDecisionEvent;
    }
  | {
      /**
       * An invite this account made was made, cancelled or used, from the
       * account activity stream. `roomIdentifier` is the room the bot joins.
       */
      type: "room_invite";
      roomIdentifier: string;
      event: import("../../../../shared/room-invites.mjs").RoomInviteEvent;
    }
  | {
      /**
       * Someone @mentioned this account in a room (including unopened or
       * archived rooms), delivered on `/account/activity/stream`.
       */
      type: "room_mention";
      roomIdentifier: string;
      event: import("../../../../shared/room-mention-events.mjs").RoomMentionEvent;
    }
  | {
      type: "rental_activity";
      roomIdentifier: string;
      activity: DesktopRentalActivityEvent;
    }
  | {
      type: "rental_patch";
      roomIdentifier: string;
      activity: DesktopRentalActivityEvent | null;
      patchId: string | null;
    }
  | {
      type: "rental_usage";
      roomIdentifier: string;
      activity: DesktopRentalActivityEvent | null;
      sessionId: string | null;
    }
  | {
      type: "rental_quota_exhausted";
      roomIdentifier: string;
      signal: DesktopRentalRenterTriggerSignal;
      status: DesktopRentalOwnQuotaStatus;
    }
  | {
      type: "session_disconnect" | "error";
      roomIdentifier: string;
      message: string | null;
    }
  | {
      /**
       * The server refused this account (not a member, no repository role, or
       * a host that is not GitHub). The stream stopped and does not retry; the
       * app checks the room again, and a new stream starts when access returns.
       */
      type: "access_refused";
      roomIdentifier: string;
      code: string;
      httpStatus: number;
    };

export interface DesktopStagedAttachment {
  uploadId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  previewDataUrl: string | null;
}

/** A file chosen in the picker, shown in the composer while it uploads. */
export interface DesktopChosenAttachment {
  token: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  previewDataUrl: string | null;
}

export interface DesktopDroppedAttachmentContent {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  contentBase64: string;
}

export interface DesktopRepoRoomSelection {
  canceled: boolean;
  repoPath: string | null;
  repoStatus: RepoStatus | null;
  roomIdentifier: string | null;
  source: "configured" | "git_remote" | "local_git" | "local_folder" | null;
  snapshot: DesktopRoomSnapshot | null;
  error: string | null;
  warning: string | null;
  projectBinding: DesktopProjectBinding | null;
}

export type DesktopProjectBindingSource =
  | "configured"
  | "git_remote"
  | "local_git"
  | "local_folder";

/**
 * Device-local context used to resolve a room to its project folder. Branch and
 * focus room identifiers are aliases of the same project, never independent
 * folder selections.
 */
export interface DesktopProjectBindingContext {
  roomIdentifier?: string | null;
  gitRoom?: DesktopGitRoomInfo | null;
}

/** The durable, device-local representation of a project room. */
export interface DesktopProjectBinding {
  id: string;
  /** Immutable room-side identity used to replace, never merge, bindings. */
  identityKey: string;
  /** Filesystem-derived identities that must still match before use. */
  verificationKeys: string[];
  aliases: string[];
  rootPath: string;
  source: DesktopProjectBindingSource;
  createdAt: string;
  updatedAt: string;
}

export interface DesktopLegacyProjectBindingCandidate {
  legacyKey?: string | null;
  context: DesktopProjectBindingContext;
  rootPath: string;
}

export interface DesktopProjectBindingMigrationResult {
  bindings: DesktopProjectBinding[];
  retryLegacyKeys: string[];
}

export interface DesktopProjectConnectionResult {
  canceled: boolean;
  binding: DesktopProjectBinding | null;
  repoStatus: RepoStatus | null;
  error: string | null;
}

/** Options for a new shared room. A company ID creates the room inside that company. */
export interface DesktopInviteRoomOptions {
  organizationId?: string | null;
}

export interface DesktopInviteRoomCreation {
  roomIdentifier: string;
  code: string;
  snapshot: DesktopRoomSnapshot;
}

export interface DesktopAccountFocusRoomEntry {
  archived?: boolean;
  roomIdentifier: string;
  displayName: string;
  name: string;
  kind: "focus";
  parentRoomId: string | null;
  focusKey: string | null;
  sourceTaskId: string | null;
  focusStatus: "active" | "concluded" | null;
  role: "admin" | "participant";
  source: string | null;
  firstOpenedAt: string | null;
  lastOpenedAt: string | null;
  latestMessageId: string | null;
  latestMessageAt: string | null;
  gitRoom: DesktopGitRoomInfo | null;
}

export interface DesktopAccountRoomEntry {
  roomIdentifier: string;
  displayName: string;
  name: string;
  kind: "main";
  parentRoomId: string | null;
  focusKey: string | null;
  sourceTaskId: string | null;
  focusStatus: "active" | "concluded" | null;
  role: "admin" | "participant";
  source: string | null;
  pinned: boolean;
  archived: boolean;
  canLeave: boolean;
  canDelete: boolean;
  deleteReason: string | null;
  firstOpenedAt: string | null;
  lastOpenedAt: string | null;
  latestMessageId: string | null;
  latestMessageAt: string | null;
  gitRoom: DesktopGitRoomInfo | null;
  focusRooms: DesktopAccountFocusRoomEntry[];
  /** The server has no answer yet on who may read this room: null latest fields and no focus rooms say nothing about it. */
  accessUnconfirmed?: boolean;
  /** A server entry whose exact id this device also holds as a local record (archived counts). */
  localRecord?: boolean;
  /** Set on every entry of an answer that lacks the server's rooms, because the server's list could not be read. */
  serverListFailed?: boolean;
}

export interface DesktopAccountRoomActionResult {
  roomIdentifier: string;
  pinned?: boolean;
  archived?: boolean;
  deleted?: boolean;
}

export interface DesktopAccountRoomListOptions {
  includeArchived?: boolean;
  limit?: number;
}
