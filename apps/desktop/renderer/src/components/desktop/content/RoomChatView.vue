<template>
  <section
    class="room-tab-page room-chat-page"
    :data-dragging-attachments="isDraggingAttachment"
    data-testid="room-chat-view"
    @dragenter.prevent="handleAttachmentDragEnter"
    @dragover.prevent="handleAttachmentDragOver"
    @dragleave.prevent="handleAttachmentDragLeave"
    @drop.prevent="handleAttachmentDrop"
  >
    <div
      class="room-chat-layout"
      :data-thread-open="Boolean(activeThreadParent)"
    >
      <div class="room-chat-main">
        <div v-if="isDraggingAttachment" class="room-attachment-drop-overlay" data-testid="room-attachment-drop-overlay">
          <span>Drop files to attach</span>
        </div>

        <PinnedMessages :key="roomIdentifier ?? ''" :pins="messagePins.state.value.pins" :loading="messagePins.state.value.loading"
          :error="messagePins.state.value.error" @refresh="messagePins.refresh" @reveal="jumpToMessage" />
        <RoomMessageViewport
          ref="messageViewport"
          :room-label="roomLabel"
          :viewer-name="viewerName"
          @open-tour="emit('open-tour')"
          v-bind="{ roomAgentWork, roomAgentWorkStatus }" @open-workspace="emit('open-agent-detail', $event)"
          @open-add-agent="emit('open-add-agent')"
          :active-search-message-id="activeTimelineMessageId"
          :active-thread-parent-id="activeThreadParentId"
          :reading-thread-parent-id="readingThreadLatest ? activeThreadParentId : null"
          :has-older-messages="hasOlderMessages"
          :active="active"
          :loading-older-messages="loadingOlderMessages"
          :older-messages-error="olderMessagesError"
          :messages="timelineMessagesWithThreadRoot"
          :thread-messages="threadMessagesWithThreadOverrides"
          :message-namespace="messageNamespace"
          :local-agent-work="localAgentWork"
          :typing-names="typingNames"
          :activity-notice="roomActivity.notice.value"
          :steer-offer="steerOffer"
          :steer-disabled="sending"
          @activity-hold="(held) => held ? roomActivity.pause() : roomActivity.resume()"
          @activity-calm-action="runCalmAction"
          @steer="steerComposerDraft"
          @open-event-preview="openEventPreview"
          :delivery-receipts-by-message="shownDeliveryReceiptsByMessage"
          :delivery-recovery-available="deliveryRecoveryAvailable"
          :continuation-repair-available="continuationRepairAvailable"
          :room-delivery-skip-available="roomDeliverySkipAvailable"
          :delivery-retry-keys="deliveryRetryKeys"
          :continuation-repair-keys="continuationRepairKeys"
          :room-delivery-skip-keys="roomDeliverySkipKeys"
          :participants="participants"
          :presence="presence"
          :supervisor-entries="timelineSupervisorEntries"
          @reveal-message="requestMessageReveal"
          :has-filtered-room-activity="hasFilteredRoomActivity"
          :room-identifier="roomIdentifier"
          :github-activity-available="githubEventsAvailable"
          :room-loading="roomLoading"
          :search-query="searchQuery"
          :task-reference-ids="taskReferenceIds"
          :initial-scroll-position="initialScrollPosition"
          @load-older="emit('load-older')"
          @open-agent="openAgentModal"
          @open-person="(target, position) => emit('open-person', target, position)"
          @post-agent-answer-now="(agentId, sourceMessageId) => emit('post-agent-answer-now', agentId, sourceMessageId)"
          @open-image="openImageViewer"
          @open-thread="toggleThread"
          @reveal-thread="revealThread"
          @quote-reply="quoteReply"
          @quote-selection="quoteSelectedText"
          @open-github-event="emit('open-github-event', $event)"
          @open-task="emit('open-task', $event)"
          @retry-delivery="(agentId, sourceMessageId) => emit('retry-delivery', agentId, sourceMessageId)"
          @restore-conversation="(agentId, sourceMessageId) => emit('restore-conversation', agentId, sourceMessageId)"
          @skip-delivery="(agentId, sourceMessageId) => emit('skip-delivery', agentId, sourceMessageId)"
          @scroll-position="emit('scroll-position', $event)"
        >
          <template #thread>
            <RoomThreadPanel
              v-bind="{ roomAgentWork, roomAgentWorkStatus }"
              v-if="activeThreadPanelParent"
              :parent="activeThreadPanelParent"
              :active="active"
              @read-message="(id) => markThreadRead(activeThreadPanelParent!.id, id)"
              @reading-latest="readingThreadLatest = $event"
              :message-namespace="messageNamespace"
              :initial-thread-summary="activeThreadInitialSummary"
              :initial-scroll-top="threadScrollPositions.get(`${messageNamespace}|${activeThreadPanelParent.id}`)"
              @scroll-position="(id, top, namespace) => threadScrollPositions.set(`${namespace}|${id}`, top)"
              :replies="activeThreadReplies"
              :participants="participants"
              :room-identifier="roomIdentifier"
              :sending="sending"
              :send-error="sendError"
              :attaching="threadAttaching"
              :attachment-drafts="threadAttachmentDrafts"
              :attachment-error="attachmentProblemText(threadAttachmentProblem)"
              :pending-attachment-drafts="threadPendingAttachmentDrafts"
              :has-older-replies="activeThreadHasOlder"
              :loading-older-replies="loadingOlderThreadReplies"
              :loading-replies="loadingThreadId === activeThreadPanelParent.id"
              :reveal-message-id="threadRevealTargetId"
              :search-query="searchQuery"
              :active-search-message-id="activeSearchMessageId"
              :task-reference-ids="taskReferenceIds"
              :delivery-receipts-by-message="shownDeliveryReceiptsByMessage"
              :delivery-recovery-available="deliveryRecoveryAvailable"
              :continuation-repair-available="continuationRepairAvailable"
              :room-delivery-skip-available="roomDeliverySkipAvailable"
              :delivery-retry-keys="deliveryRetryKeys"
              :continuation-repair-keys="continuationRepairKeys"
              :room-delivery-skip-keys="roomDeliverySkipKeys"
              :presence="presence"
              :supervisor-entries="roomSupervisorEntries"
              @retry-delivery="(agentId, sourceMessageId) => emit('retry-delivery', agentId, sourceMessageId)"
              @restore-conversation="(agentId, sourceMessageId) => emit('restore-conversation', agentId, sourceMessageId)"
              @skip-delivery="(agentId, sourceMessageId) => emit('skip-delivery', agentId, sourceMessageId)"
              @close="closeThread"
              @open-image="openImageViewer"
              @open-agent="openAgentModal"
              @open-person="(target, position) => emit('open-person', target, position)"
              @open-github-event="emit('open-github-event', $event)"
              @open-task="emit('open-task', $event)"
              @jump-message="jumpToMessage"
              @load-older-replies="loadOlderThreadReplies"
              @retry-replies="loadThread(activeThreadPanelParent.id)"
              @pick-attachments="pickThreadAttachments"
              @remove-attachment="removeThreadAttachment"
              @stage-dropped-attachments="stageThreadDroppedAttachments"
              @send-thread-message="sendThreadMessage"
            />
          </template>
        </RoomMessageViewport>

        <!-- The room's requests of you, above the composer: a join request, then the agent asks. -->
        <slot name="above-composer" />
        <RoomAskBar v-if="!roomLoading" :room-identifier="roomIdentifier" />

        <div
          v-if="roomLoading"
          class="desktop-composer desktop-composer-skeleton"
          data-testid="desktop-composer-loading"
          aria-label="Loading composer"
        >
          <div class="desktop-composer-skeleton-top" aria-hidden="true">
            <span></span>
            <span></span>
          </div>
          <div class="desktop-composer-skeleton-input" aria-hidden="true"></div>
          <div class="desktop-composer-skeleton-footer" aria-hidden="true">
            <span></span>
            <span></span>
          </div>
        </div>

        <RoomComposer
          v-else
          ref="roomComposer"
          :active="active"
          :attaching="attaching"
          :attachment-drafts="attachmentDrafts"
          :message-namespace="messageNamespace"
          :participants="participants"
          :pending-attachment-drafts="pendingAttachmentDrafts"
          :reply-to="replyTarget"
          :room-identifier="roomIdentifier"
          :room-label="roomLabel"
          :latest-message-id="latestRoomMessageId"
          :room-loading="roomLoading"
          :send-error="sendError"
          :sending="sending"
          :correctable-agents="correctableAgents"
          :invite-bot="inviteBot"
          @clear-reply="clearReplyTarget"
          @open-add-agent="emit('open-add-agent')"
          @open-ask-agent="emit('open-ask-agent')"
          @pick-attachments="pickAttachments"
          @stage-attachments="stageDroppedAttachments"
          @remove-attachment="removeAttachment"
          @stop-agent-turn="(agentId, approvalId) => emit('stop-agent-turn', agentId, approvalId)"
          @approval-notice="roomActivity.calm"
          @send-message="handleComposerSend"
          @steer-turn="(intent, complete) => emit('steer-turn', intent, complete)"
        />

        <ImageViewer
          v-if="activeImageId && roomImages.length"
          :images="roomImages"
          :active-image-id="activeImageId"
          @close="closeImageViewer"
          @next="showNextImage"
          @previous="showPreviousImage"
        />
      </div>


    </div>

    <RoomMessageReceiptPopover
      :room-identifier="roomIdentifier ?? ''"
      :participants="participants"
      :supervisor-entries="roomSupervisorEntries"
      :mention-for="receiptMentionFor"
      :message-link="receiptMessageLink"
      @scroll-to-message="revealMessageFromInfo"
      @inspect-agent="emit('open-agent-detail', $event)"
      @ask="askFromReceipt"
      @reroute="rerouteFromReceipt"
    />
  </section>
</template>

<script setup lang="ts">
import type { RoomGif } from "../../../../../../../shared/room-expressions.mjs";

import type { ChatScrollPosition } from "../../../domain/chat-scroll";
import { provideRoomMessageMotion } from "../../../../../../../shared/ui/useRoomMessageMotion";
import { computed, inject, nextTick, onBeforeUnmount, onDeactivated, provide, ref, shallowReactive, shallowRef, toRef, watch } from "vue";
import { useDesktopActionToasts } from "../../../composables/useDesktopActionToasts";
import { useStableIdSet } from "../../../composables/useStableIdSet";
import PinnedMessages from "../../../../../../../shared/ui/PinnedMessages.vue";
import { provideRoomMessagePins, useRoomMessagePins } from "../../../composables/useRoomMessagePins";
import { provideRoomMessageReactions, useMessageViewer, useRoomMessageReactions } from "../../../composables/useRoomMessageReactions";
import { claudeLimitNotice } from "../../../domain/claude-usage-limit";
import { savedModelLabel } from "../../../domain/claude-model-labels";
import { latestFailedAgentMessage } from "../../../domain/room-message-receipts";
import { replacedTurnsInReceipts, withoutReplacedTurnFailures } from "../../../domain/replaced-agent-turns";
import { agentScheduledRetry } from "../../../domain/scheduled-retry";
import { invalidateRoomMessageReceipts, provideRoomMessageReceipts, useRoomMessageReceipts, type RoomMessageModelRecoveryAction } from "../../../composables/useRoomMessageReceipts";
import { buildLetAgentsMessageUrl, isLocalRoomIdentifier } from "../../../domain/room-urls";
import type {
  DesktopAgentPresence,
  DesktopParticipantSummary,
  DesktopReasoningSession,
  DesktopRoomMessage,
  DesktopRoomSnapshot,
  DesktopRoomAgentDeliveryAttention,
  DesktopRoomAgentWork,
  DesktopRoomMessageThreadSummary,
  DesktopSupervisorManifestEntry,
  DesktopTaskSummary,
} from "../../../../../electron/ipc-types";
import ImageViewer from "../../../../../../../shared/ui/image-viewer/ImageViewer.vue";
import {
  normalizeManagedAgentRoomIdentifier,
  type ManagedAgentWorkIndicator,
} from "../../../domain/managed-agents";
import type { AgentModalTarget } from "./desktop-chat-message/types";
import type { PersonTarget } from "../../../domain/person-target";
import type { PersonMenuPosition } from "../../../domain/person-context-menu";
import type { AgentCorrectionTarget, ComposerSteerIntent } from "../../../domain/agent-inspector";
import {
  isGitHubRoomMessage,
} from "./desktop-chat-message/github-event";
import { useDesktopMessageDraft } from "../../../domain/desktop-message-drafts";
import { useRoomActivity } from "../../../composables/useRoomActivity";
import RoomComposer from "./room-chat/RoomComposer.vue";
import { composerAgentLaunchKey } from "./room-chat/composer-agent-launch";
import RoomAskBar from "./asks/RoomAskBar.vue";
import type { RoomInviteBotContext } from "./room-chat/RoomInviteBotPanel.vue";
import type { ComposerEventPreview } from "./room-chat/composer-event-preview";
import { stableSteerOffer, type ActivitySteerOffer } from "./room-chat/room-activity";
import { supervisorEntriesIgnoringActivity } from "../../../domain/supervisor-entries-resource";
import RoomMessageReceiptPopover from "./room-chat/RoomMessageReceiptPopover.vue";
import RoomMessageViewport from "./room-chat/RoomMessageViewport.vue";
import RoomThreadPanel from "./room-chat/RoomThreadPanel.vue";
import {
  resolveThreadParent,
  threadParentId,
  threadReplies,
} from "./room-chat/thread-utils";
import { useAgentReasoningLauncher } from "./room-chat/useAgentReasoningLauncher";
import { useRoomTypingNames } from "../../../composables/useRoomTyping";
import { useRoomAttachments } from "./room-chat/useRoomAttachments";
import { attachmentProblemNotice, attachmentProblemText } from "./room-chat/attachment-problems";
import type { CalmNoticeActionKey } from "./room-chat/room-activity";
import { useRoomImages } from "./room-chat/useRoomImages";
import { desktopIpc } from "../../../ipc/index.js";
import { roomMessageRevealDestination } from "../../../domain/room-message-reveal";
import { attentionResponseAgentNames, attentionResponseAgentNamesKey } from "../../../domain/attention-response";
import { buildRoomMentionDirectory, roomMentionDirectoryKey } from "../../../domain/room-mention-links";
import { roomThreadOpenKey, roomThreadReplyKey } from "../../../composables/roomThreadReply";
import { desktopMessageOutbox, reconcileDesktopMessageOutbox } from "../../../domain/message-outbox";
import type { DesktopMessageRerouteResult, DesktopOutgoingMessageAttachment } from "../../../../../electron/ipc-types";

import { deleteRoomContentKey } from "./room-chat/content-deletion";
import { safeUserVisibleErrorDetail, errorTextForMatching } from "../../../domain/user-visible-error";

const props = defineProps<{
  active: boolean;
  messages: DesktopRoomMessage[];
  threadMessages: DesktopRoomMessage[];
  messageNamespace: string;
  localAgentWork: ManagedAgentWorkIndicator[];
  deliveryReceiptsByMessage: Record<string, Array<{ agentId: string; agentName: string; state: string; blockedByMessageId: string | null; error: string | null; failureCode: string | null; terminalReason: string | null; attemptCount: number; providerTurnId: string | null; retry?: DesktopRoomAgentDeliveryAttention["retry"] | null }> >;
  deliveryRecoveryAvailable?: boolean;
  continuationRepairAvailable?: boolean;
  roomDeliverySkipAvailable?: boolean;
  deliveryRetryKeys?: ReadonlySet<string>;
  continuationRepairKeys?: ReadonlySet<string>;
  roomDeliverySkipKeys?: ReadonlySet<string>;
  revealedMessageId?: string | null;
  composerEventPreviews: ComposerEventPreview[];
  hasFilteredRoomActivity: boolean;
  roomIdentifier: string | null;
  roomLabel?: string | null;
  viewerName?: string | null;
  githubEventsVisible: boolean;
  githubEventsAvailable: boolean;
  roomLoading: boolean;
  sending: boolean;
  sendError: string | null;
  hasOlderMessages: boolean;
  loadingOlderMessages: boolean;
  olderMessagesError?: string | null;
  participants: DesktopParticipantSummary[];
  presence: DesktopAgentPresence[];
  supervisorEntries?: DesktopSupervisorManifestEntry[];
  correctableAgents?: AgentCorrectionTarget[];
  roomAgentWork?: DesktopRoomAgentWork[];
  roomAgentWorkStatus?: string;
  roomAgentWorkTruncated?: boolean;
  reasoningSessions: DesktopReasoningSession[];
  tasks: DesktopTaskSummary[];
  searchQuery: string;
  activeSearchMessageId: string | null;
  initialScrollPosition?: ChatScrollPosition | null;
  /** "Invite a bot" in the composer's "+" menu; absent for a room kept on this computer. */
  inviteBot?: RoomInviteBotContext | null;
}>();

const { pushActionToast } = useDesktopActionToasts();
const typingNames = useRoomTypingNames(computed(() => props.roomIdentifier ?? ""));
const messagePins = useRoomMessagePins(computed(() => props.roomIdentifier ?? ""),
  (message) => pushActionToast(message, "error", 6_000));
provideRoomMessagePins(messagePins);
const messageReceipts = useRoomMessageReceipts(computed(() => props.roomIdentifier ?? ""), computed(() => props.messageNamespace ?? ""));
provideRoomMessageReceipts({ ...messageReceipts, modelRecoveryFor });
provideRoomMessageReactions(useRoomMessageReactions(
  computed(() => props.roomIdentifier ?? ""),
  (message) => pushActionToast(message, "error", 6_000),
));

/*
 * Keep provider resolution anchored to the room currently being rendered.
 * The manifest is the authoritative local record even when older message and
 * participant snapshots contain only the generic "Supervisor worker" label.
 */
const roomSupervisorEntries = computed<DesktopSupervisorManifestEntry[]>((previous) => {
  const roomIdentifier = normalizeManagedAgentRoomIdentifier(props.roomIdentifier);
  const next = (props.supervisorEntries ?? []).filter((entry) =>
    normalizeManagedAgentRoomIdentifier(entry.roomId) === roomIdentifier
  );
  return previous?.length === next.length && next.every((entry, index) => entry === previous[index]) ? previous : next;
});
// The timeline's copy changes only when something it renders changes.
const timelineSupervisorEntries = computed<DesktopSupervisorManifestEntry[]>((previous) =>
  supervisorEntriesIgnoringActivity(previous, roomSupervisorEntries.value));

const emit = defineEmits<{
  "send-message": [text: string, replyTo: string | null, attachments: DesktopOutgoingMessageAttachment[], threadRootId: string | null, complete: (sent: boolean) => void, gif?: RoomGif | null];
  "load-older": [];
  "content-deleted": [roomIdentifier: string];
  "discard-attachment": [uploadId: string];
  "open-reasoning": [sessionId: string];
  "open-agent-reasoning-fallback": [target: AgentModalTarget];
  "open-agent-detail": [target: AgentModalTarget];
  "open-person": [target: PersonTarget, position: PersonMenuPosition];
  "steer-turn": [intent: ComposerSteerIntent, complete: (error: string | null) => void];
  "open-add-agent": [];
  "open-tour": [];
  "open-ask-agent": [];
  "scroll-position": [scrollTop: ChatScrollPosition];
  "open-github-event": [url: string];
  "open-events": [];
  "open-task": [taskId: string];
  "retry-delivery": [agentId: string, sourceMessageId: string];
  "restore-conversation": [agentId: string, sourceMessageId: string];
  "skip-delivery": [agentId: string, sourceMessageId: string];
  "reveal-message": [messageId: string];
  "message-reveal-unavailable": [messageId: string];
  "dismiss-event-preview": [messageId: string];
  "thread-read": [threadRootId: string, summary: DesktopRoomMessageThreadSummary];
  "stop-agent-turn": [agentId: string, approvalId: string];
  /** The sender gave this message to another agent: these agents no longer answer it. */
  "stop-replaced-agents": [messageId: string, agentKeys: string[]];
  "post-agent-answer-now": [agentId: string, sourceMessageId: string | null];
}>();


const threadLayoutAnimationMs = 260;
const readingThreadLatest = ref(false);
const threadScrollPositions = new Map<string, number>();
const taskReferenceIds = useStableIdSet(() => props.tasks.map((task) => task.id));
const activeThreadParentId = ref<string | null>(null);
const threadRevealTargetId = ref<string | null>(null);
const { quote: replyTarget } = useDesktopMessageDraft(() => props.messageNamespace);
provideRoomMessageMotion(() => props.messageNamespace);

const messageViewport = ref<InstanceType<typeof RoomMessageViewport> | null>(null);
const roomComposer = ref<InstanceType<typeof RoomComposer> | null>(null);
// The line above the composer: joins and leaves, GitHub updates, live work,
// typing, and the Steer offer for a draft that names an agent mid-turn.
const roomActivity = useRoomActivity({
  presence: () => props.presence,
  scope: () => props.roomIdentifier,
  ready: () => !props.roomLoading,
  eventPreviews: () => props.composerEventPreviews,
  drafting: () => roomComposer.value?.drafting ?? false,
});
// The same object while the target is the same, so typing more of the draft
// does not redraw the message list.
const steerOffer = computed<ActivitySteerOffer | null>((previous) =>
  stableSteerOffer(previous, roomComposer.value?.steerActivityTarget));
function steerComposerDraft(): void {
  roomComposer.value?.steer(roomActivity.confirmSteer);
}
const threadReturnFocusElement = ref<HTMLElement | null>(null);
const transientHighlightMessageId = ref<string | null>(null);
const fetchedThreadRootId = ref<string | null>(null);
const fetchedThreadRoot = ref<DesktopRoomMessage | null>(null);
const fetchedThreadReplies = ref<DesktopRoomMessage[]>([]);
const fetchedThreadHasOlder = ref(false);
const loadingOlderThreadReplies = ref(false);
const loadingThreadId = ref<string | null>(null);
let threadRequestRevision = 0;
const threadSummaryOverrides = ref(new Map<string, DesktopRoomMessageThreadSummary>());
const openedThreadSummaries = ref(new Map<string, DesktopRoomMessageThreadSummary>());
const lastMarkedThreadReadKey = ref<string | null>(null);
let transientHighlightTimeout: number | null = null;
// Messages name agents by room display name, never by their routing handle.
provide(attentionResponseAgentNamesKey, computed(() =>
  attentionResponseAgentNames([...props.participants, ...props.presence])
));
// @mentions in messages open the participant they name.
const mentionDirectory = computed(() => buildRoomMentionDirectory(props.participants, props.presence));
provide(roomMentionDirectoryKey, mentionDirectory);
// A demo's "Send to thread" posts through the thread composer's own path.
provide(roomThreadReplyKey, (threadRootId, text, attachments) =>
  new Promise<boolean>((resolve) => sendThreadMessage(text, threadRootId, null, attachments, resolve)));
// Its "Open thread" shows the reply it just sent.
provide(roomThreadOpenKey, (threadRootId) => openThread(threadRootId));
const deletingContent = ref(false);
provide(deleteRoomContentKey, async (input) => {
  if (!props.roomIdentifier || deletingContent.value) return;
  const description = input.kind === "thread" ? "this entire thread, including all replies and attachments" : input.kind === "attachment" ? "this attachment from the sent message" : "this message and its attachments";
  if (!window.confirm(`Permanently delete ${description}? This cannot be undone.`)) return;
  deletingContent.value = true;
  try {
    await desktopIpc.room.deleteContent(props.roomIdentifier, input);
    clearReplyTarget();
    threadSummaryOverrides.value.clear();
    openedThreadSummaries.value.clear();
    if (input.kind === "thread" || input.id === activeThreadParentId.value) closeThread();
    fetchedThreadRoot.value = null;
    fetchedThreadReplies.value = [];
    emit("content-deleted", props.roomIdentifier);
    if (activeThreadParentId.value) await loadThread(activeThreadParentId.value);
  } catch (error) {
    window.alert(safeUserVisibleErrorDetail(error, "Content could not be deleted."));
  } finally { deletingContent.value = false; }
});

const messagesWithThreadOverrides = computed(() => applyThreadSummaryOverrides(props.messages));
// The newest saved message: when it changes the composer asks again for a suggested reply.
const latestRoomMessageId = computed(() => {
  for (let index = props.messages.length - 1; index >= 0; index -= 1) {
    const id = props.messages[index]?.id;
    if (typeof id === "string" && /^msg_\d+$/.test(id)) return id;
  }
  return null;
});
const threadMessagesWithThreadOverrides = computed(() => applyThreadSummaryOverrides(props.threadMessages));
const activeThreadParent = computed(() =>
  fetchedThreadRootId.value === activeThreadParentId.value && fetchedThreadRoot.value
    ? applyThreadSummaryOverride(fetchedThreadRoot.value)
    : resolveThreadParent(threadMessagesWithThreadOverrides.value, activeThreadParentId.value)
);
// Search and pinned-message reveals may fetch a root outside the loaded room page.
const timelineMessagesWithThreadRoot = computed(() => {
  const root = activeThreadParent.value;
  return root && !messagesWithThreadOverrides.value.some(message => message.id === root.id)
    ? mergeThreadMessages(messagesWithThreadOverrides.value, [root])
    : messagesWithThreadOverrides.value;
});
const activeThreadPanelParent = computed(() => activeThreadParent.value);
const activeThreadInitialSummary = computed(() =>
  activeThreadPanelParent.value
    ? openedThreadSummaries.value.get(activeThreadPanelParent.value.id) ?? null
    : null
);
const activeThreadReplies = computed(() => {
  const parentId = activeThreadParent.value?.id || null;
  const liveReplies = threadReplies(threadMessagesWithThreadOverrides.value, parentId);
  if (!parentId || fetchedThreadRootId.value !== parentId) return liveReplies;
  return mergeThreadMessages(fetchedThreadReplies.value.filter(isThreadMessageVisible), liveReplies);
});
const activeThreadHasOlder = computed(() =>
  fetchedThreadHasOlder.value && fetchedThreadRootId.value === activeThreadParentId.value
);
const activeTimelineMessageId = computed(() => props.activeSearchMessageId || transientHighlightMessageId.value);
const threadImageMessages = computed(() => {
  const fetchedMessages = fetchedThreadRootId.value === activeThreadParentId.value
    ? [fetchedThreadRoot.value, ...fetchedThreadReplies.value]
      .filter((message): message is DesktopRoomMessage => Boolean(message))
      .filter(isThreadMessageVisible)
    : [];
  return mergeThreadMessages(threadMessagesWithThreadOverrides.value, fetchedMessages);
});

const {
  activeImageId,
  roomImages,
  openImageViewer,
  closeImageViewer,
  showNextImage,
  showPreviousImage,
} = useRoomImages(threadImageMessages);
// The room view stays alive behind Settings and Inbox; an open viewer would
// keep the page scroll locked there.
onDeactivated(closeImageViewer);

const {
  attaching,
  attachmentDrafts,
  attachmentProblem,
  handleAttachmentDragEnter,
  handleAttachmentDragLeave,
  handleAttachmentDragOver,
  handleAttachmentDrop,
  isDraggingAttachment,
  pendingAttachmentDrafts,
  pickAttachments,
  removeAttachment,
  retryAttachments,
  stageDroppedAttachments,
} = useRoomAttachments({
  roomIdentifier: toRef(props, "roomIdentifier"),
  discardAttachment: (uploadId) => emit("discard-attachment", uploadId),
});

// A file that did not attach gets one calm line above the composer, never raw error text.
watch(attachmentProblem, (problem) => {
  if (problem) roomActivity.calm(attachmentProblemNotice(problem));
});
function runCalmAction(key: CalmNoticeActionKey): void {
  if (key === "choose-attachment") void pickAttachments();
  else if (key === "retry-attachment") void retryAttachments();
}

const {
  attaching: threadAttaching,
  attachmentDrafts: threadAttachmentDrafts,
  attachmentProblem: threadAttachmentProblem,
  clearAttachmentDrafts: clearThreadAttachmentDrafts,
  pendingAttachmentDrafts: threadPendingAttachmentDrafts,
  pickAttachments: pickThreadAttachments,
  removeAttachment: removeThreadAttachment,
  stageDroppedAttachments: stageThreadDroppedAttachments,
} = useRoomAttachments({
  roomIdentifier: toRef(props, "roomIdentifier"),
  discardAttachment: (uploadId) => emit("discard-attachment", uploadId),
});

const { openAgentModal } = useAgentReasoningLauncher({
  presence: () => props.presence,
  reasoningSessions: () => props.reasoningSessions,
  openReasoning: (sessionId) => emit("open-reasoning", sessionId),
  openFallback: (target) => emit("open-agent-reasoning-fallback", target),
  openAgentDetail: (target) => emit("open-agent-detail", target),
});

function toggleThread(messageId: string): void {
  if (activeThreadParentId.value === messageId) closeThread();
  else openThread(messageId);
}

function openThread(messageId: string, refresh = true, revealMessageId: string | null = null): void {
  if (document.activeElement instanceof HTMLElement) {
    threadReturnFocusElement.value = document.activeElement;
  }
  if (activeThreadParentId.value !== messageId) {
    messageViewport.value?.preserveScrollAnchorOnNextLayout(threadLayoutAnimationMs);
    clearThreadAttachmentDrafts();
  }
  forgetOpenedThreadSummary(messageId);
  threadRevealTargetId.value = revealMessageId;
  activeThreadParentId.value = messageId;
  if (refresh) void loadThread(messageId);
}

function quoteReply(messageId: string): void {
  replyTarget.value = threadMessagesWithThreadOverrides.value.find((message) => message.id === messageId) ?? null;
}

function quoteSelectedText(messageId: string, selectedText: string): void {
  const target = threadMessagesWithThreadOverrides.value.find((message) => message.id === messageId) ?? null;
  const text = selectedText.trim();
  replyTarget.value = target && text
    ? {
        ...target,
        id: `selection:${target.id}`,
        text,
        attachments: [],
        threadRootId: `selection:${target.id}`,
        threadReplyToId: null,
        thread: null,
        replyTo: null,
        isSelection: true,
        sourceMessageId: target.id,
      }
    : null;
}

/** View or Details on a GitHub update: open it, and it leaves the line. */
function openEventPreview(event: ComposerEventPreview): void {
  emit("dismiss-event-preview", event.id);
  if (event.url) {
    emit("open-github-event", event.url);
    return;
  }
  emit("open-events");
}

function clearReplyTarget(): void {
  replyTarget.value = null;
}

function closeThread(): void {
  messageViewport.value?.preserveScrollAnchorOnNextLayout(threadLayoutAnimationMs);
  activeThreadParentId.value = null;
  threadRevealTargetId.value = null;
  clearThreadAttachmentDrafts();
  void nextTick(() => {
    threadReturnFocusElement.value?.focus({ preventScroll: true });
    threadReturnFocusElement.value = null;
  });
}

function sendThreadMessage(
  text: string,
  threadRootId: string,
  replyToId: string | null,
  attachments: Array<{ upload_id: string }>,
  complete: (sent: boolean) => void,
  gif?: RoomGif | null,
): void {
  const namespace = props.messageNamespace;
  const outgoingAttachments: DesktopOutgoingMessageAttachment[] = attachments.map((attachment) => {
    const draft = threadAttachmentDrafts.value.find((item) => item.uploadId === attachment.upload_id);
    return draft
      ? {
          upload_id: attachment.upload_id,
          fileName: draft.fileName,
          mimeType: draft.mimeType,
          sizeBytes: draft.sizeBytes,
        }
      : { upload_id: attachment.upload_id };
  });
  emit("send-message", text, replyToId, outgoingAttachments, threadRootId, (sent) => {
    if (namespace !== props.messageNamespace) return;
    if (sent) threadAttachmentDrafts.value = threadAttachmentDrafts.value.filter((draft) => !attachments.some((attachment) => attachment.upload_id === draft.uploadId));
    complete(sent);
  }, gif);
}

async function loadThread(threadRootId: string): Promise<void> {
  const roomIdentifier = props.roomIdentifier;
  const messageNamespace = props.messageNamespace;
  if (!roomIdentifier) return;
  const roomApi = desktopIpc.room;
  if (!roomApi?.getThread) return;
  const revision = ++threadRequestRevision;
  const isCurrent = () => revision === threadRequestRevision
    && isActiveThreadContext(threadRootId, roomIdentifier, messageNamespace);
  loadingThreadId.value = threadRootId;
  try {
    const page = await roomApi.getThread(roomIdentifier, threadRootId);
    if (!isCurrent()) return;
    reconcileDesktopMessageOutbox(roomIdentifier, page.replies, messageNamespace);
    fetchedThreadRootId.value = threadRootId;
    rememberOpenedThreadSummary(threadRootId, page.root.thread ?? page.summary);
    applyThreadSummary(threadRootId, page.summary);
    fetchedThreadRoot.value = applyThreadSummaryOverride(page.root);
    fetchedThreadReplies.value = page.replies;
    fetchedThreadHasOlder.value = page.hasOlder;

  } catch (error) {
    if (/Thread not found/.test(errorTextForMatching(error)) && isCurrent()) {
      fetchedThreadRoot.value = null;
      fetchedThreadReplies.value = [];
      closeThread();
    }
    // Keep the already loaded room messages usable if the thread endpoint is unavailable.
  } finally {
    if (revision === threadRequestRevision) loadingThreadId.value = null;
  }
}

async function loadOlderThreadReplies(): Promise<void> {
  const threadRootId = activeThreadParentId.value;
  const roomIdentifier = props.roomIdentifier;
  const messageNamespace = props.messageNamespace;
  if (!threadRootId || !roomIdentifier || loadingOlderThreadReplies.value || !activeThreadHasOlder.value) return;
  const roomApi = desktopIpc.room;
  if (!roomApi?.getThread) return;
  const beforeMessageId = fetchedThreadReplies.value[0]?.id || null;
  if (!beforeMessageId) return;

  loadingOlderThreadReplies.value = true;
  try {
    const page = await roomApi.getThread(roomIdentifier, threadRootId, beforeMessageId);
    if (!isActiveThreadContext(threadRootId, roomIdentifier, messageNamespace)) return;
    reconcileDesktopMessageOutbox(roomIdentifier, page.replies, messageNamespace);
    applyThreadSummary(threadRootId, page.summary);
    fetchedThreadRootId.value = threadRootId;
    fetchedThreadRoot.value = applyThreadSummaryOverride(page.root);
    fetchedThreadReplies.value = mergeThreadMessages(page.replies, fetchedThreadReplies.value);
    fetchedThreadHasOlder.value = page.hasOlder;
  } catch {
    // Leave the current thread page intact when older replies cannot be fetched.
  } finally {
    if (isActiveThreadContext(threadRootId, roomIdentifier, messageNamespace)) {
      loadingOlderThreadReplies.value = false;
    }
  }
}

async function markThreadRead(
  threadRootId: string,
  messageId: string,
  roomIdentifier = props.roomIdentifier,
  messageNamespace = props.messageNamespace,
): Promise<void> {
  if (!roomIdentifier || !props.active || messageId.startsWith("pending:") || threadRootId.startsWith("pending:")) return;
  const roomApi = desktopIpc.room;
  if (!roomApi?.markThreadRead) return;
  const readKey = `${threadRootId}:${messageId}`;
  if (lastMarkedThreadReadKey.value === readKey) return;
  lastMarkedThreadReadKey.value = readKey;

  try {
    const readResult = await roomApi.markThreadRead(roomIdentifier, threadRootId, messageId);
    if (!props.active || !isActiveThreadContext(threadRootId, roomIdentifier, messageNamespace)) return;
    applyThreadSummary(threadRootId, readResult.thread);
    emit("thread-read", threadRootId, readResult.thread);
  } catch {
    lastMarkedThreadReadKey.value = null;
  }
}

function isThreadMessageVisible(message: DesktopRoomMessage): boolean {
  return props.githubEventsVisible || !isGitHubRoomMessage(message);
}

function isActiveThreadContext(
  threadRootId: string,
  roomIdentifier: string,
  messageNamespace: string,
): boolean {
  return activeThreadParentId.value === threadRootId
    && props.roomIdentifier === roomIdentifier
    && props.messageNamespace === messageNamespace;
}

function rememberOpenedThreadSummary(threadRootId: string, summary: DesktopRoomMessageThreadSummary): void {
  const next = new Map(openedThreadSummaries.value);
  next.set(threadRootId, summary);
  openedThreadSummaries.value = next;
}

function forgetOpenedThreadSummary(threadRootId: string): void {
  if (!openedThreadSummaries.value.has(threadRootId)) return;
  const next = new Map(openedThreadSummaries.value);
  next.delete(threadRootId);
  openedThreadSummaries.value = next;
}

function applyThreadSummary(threadRootId: string, summary: DesktopRoomMessageThreadSummary): void {
  const nextOverrides = new Map(threadSummaryOverrides.value);
  nextOverrides.set(threadRootId, summary);
  threadSummaryOverrides.value = nextOverrides;
  if (fetchedThreadRoot.value?.id === threadRootId) {
    fetchedThreadRoot.value = applyThreadSummaryOverride(fetchedThreadRoot.value);
  }
}

function applyThreadSummaryOverrides(messages: DesktopRoomMessage[]): DesktopRoomMessage[] {
  if (!threadSummaryOverrides.value.size) return messages;
  return messages.map((message) => applyThreadSummaryOverride(message));
}

function applyThreadSummaryOverride(message: DesktopRoomMessage): DesktopRoomMessage {
  const summary = threadSummaryOverrides.value.get(message.id);
  return summary ? { ...message, thread: summary } : message;
}

function mergeThreadMessages(
  left: readonly DesktopRoomMessage[],
  right: readonly DesktopRoomMessage[],
): DesktopRoomMessage[] {
  const byId = new Map<string, DesktopRoomMessage>();
  for (const message of [...left, ...right]) {
    const existing = byId.get(message.id);
    byId.set(message.id, existing ? { ...existing, ...message } : message);
  }
  const canonicalClientIds = new Set([...byId.values()].filter(message => !message.outgoing && message.clientMessageId).map(message => message.clientMessageId));
  return [...byId.values()].filter(message => !message.outgoing || !canonicalClientIds.has(message.clientMessageId)).sort(
    (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp) || a.id.localeCompare(b.id),
  );
}

function jumpToMessage(messageId: string): void {
  const destination = roomMessageRevealDestination(
    messageId,
    messagesWithThreadOverrides.value,
    threadMessagesWithThreadOverrides.value,
  );
  if (destination.kind === "thread") {
    // The source graph already contains this exact reply. Render it directly;
    // a refresh RPC must not be allowed to turn a known link into a no-op.
    openThread(destination.threadRootId, false, messageId);
    void nextTick(() => messageViewport.value?.scrollToMessage(destination.threadRootId));
    return;
  }
  if (destination.kind === "history") {
    emit("reveal-message", messageId);
    return;
  }
  transientHighlightMessageId.value = messageId;
  if (!messageViewport.value?.scrollToMessage(messageId)) {
    emit("reveal-message", messageId);
    return;
  }
  if (transientHighlightTimeout !== null) {
    window.clearTimeout(transientHighlightTimeout);
  }
  transientHighlightTimeout = window.setTimeout(() => {
    transientHighlightMessageId.value = null;
    transientHighlightTimeout = null;
  }, 1800);
}

function requestMessageReveal(messageId: string): void {
  emit("reveal-message", messageId);
}

// Receipts are scoped to the full message-identity namespace, not just the
// room id: a namespace change re-keys message ids even within one room, so an
// open receipt must never outlive either.
watch(() => [props.roomIdentifier, props.messageNamespace] as const, () => {
  messageReceipts.close();
});

/** The exact mention that reaches one agent: its name when only it has that name, else its key. */
function receiptMentionFor(agentKey: string, displayName: string): string {
  const byName = mentionDirectory.value.resolve(displayName);
  const handle = displayName.replace(/\s+/g, "");
  return byName?.kind === "agent" && byName.key === `agent:${agentKey.toLowerCase()}` && /^[\w.-]+$/.test(handle)
    ? `@${handle}`
    : `@agent:${agentKey}`;
}

function receiptMessageLink(messageId: string): string | null {
  return props.roomIdentifier && !isLocalRoomIdentifier(props.roomIdentifier)
    ? buildLetAgentsMessageUrl(props.roomIdentifier, messageId)
    : null;
}

/** Ask is a reply to your own message that mentions one agent: the agent reads your message as the reply's context. */
function askFromReceipt(messageId: string, threadRootId: string | null, target: { mention: string }, done: (sent: boolean) => void): void {
  const namespace = props.messageNamespace;
  emit("send-message", target.mention, messageId, [], threadRootId, (sent) => {
    if (namespace !== props.messageNamespace) return;
    done(sent);
  });
}

/**
 * Ask instead: the same message goes to another agent. Nothing is sent again;
 * the server adds the agent to the message and takes it from `replaces`. The
 * agents this app runs are then stopped here, since the server cannot.
 */
async function rerouteFromReceipt(
  messageId: string,
  target: { agentKey: string; displayName: string },
  replaces: string[],
  done: (sent: boolean) => void,
): Promise<void> {
  const room = props.roomIdentifier;
  const namespace = props.messageNamespace;
  const reroute = desktopIpc.room?.rerouteMessage;
  if (!room || !reroute) return done(false);
  const result = await reroute(room, messageId, target.agentKey, replaces)
    .catch((): DesktopMessageRerouteResult => ({ ok: false, code: null, message: "The message could not be given to that agent. Try again." }));
  if (room !== props.roomIdentifier || namespace !== props.messageNamespace) return;
  if (!result.ok) {
    pushActionToast(result.message, "error", 6_000);
    // The receipt may have changed meanwhile (the agent got the message another way).
    if (result.code === "already_asked") invalidateRoomMessageReceipts(room);
    return done(false);
  }
  invalidateRoomMessageReceipts(room);
  if (result.replacedAgentKeys.length) emit("stop-replaced-agents", messageId, result.replacedAgentKeys);
  done(true);
}
// The receipt decides too, not only that answer: the answer can be lost, and the person can ask from another window.
watch(() => replacedTurnsInReceipts(roomSupervisorEntries.value.map((entry) => ({
  agentKey: entry.agentKey ?? null, sourceMessageId: entry.roomAgentState?.turn.sourceMessageId ?? null,
})), messageReceipts.receiptFor), (turns) => {
  for (const turn of turns) emit("stop-replaced-agents", turn.messageId, [turn.agentKey]);
});
// The turn that "Ask instead" stopped is not shown as a fault under the message: its receipt reads "Replaced".
const shownDeliveryReceiptsByMessage = computed(() => withoutReplacedTurnFailures(props.deliveryReceiptsByMessage,
  (agentId) => roomSupervisorEntries.value.find((entry) => entry.id === agentId)?.agentKey, messageReceipts.receiptFor));

interface ModelRecovery {
  key: string;
  entryId: string;
  agentKey: string;
  agentName: string;
  messageId: string;
  threadRootId: string | null;
  limitFamily: string;
}

type ModelRetry = ModelRecovery & { modelLabel: string; state: "ready" | "sending" | "error" };

const agentLaunchHost = inject(composerAgentLaunchKey, null);
const viewer = useMessageViewer();
const openingModelRecovery = shallowRef<ModelRecovery | null>(null);
const modelRetries = shallowReactive(new Map<string, ModelRetry | "sent">());

function modelRecoveryFor(message: DesktopRoomMessage, agentId: string): RoomMessageModelRecoveryAction | null {
  const login = (viewer.value?.login ?? agentLaunchHost?.context().viewerLogin)?.toLowerCase();
  if (!props.active || !login || message.outgoing || message.agentIdentity || message.source !== "browser"
    || (message.senderProfile?.login ?? message.sender).toLowerCase() !== login) return null;

  const key = JSON.stringify([agentId, message.id]);
  const retry = modelRetries.get(key);
  if (retry === "sent") return null;
  const entry = roomSupervisorEntries.value.find((agent) => agent.id === agentId && agent.desiredState === "running");
  if (retry) {
    return {
      modelLabel: retry.modelLabel,
      retrying: retry.state === "sending",
      retryError: retry.state === "error",
      disabled: props.sending || entry?.agentKey !== retry.agentKey || Boolean(entry.deliveryAttention),
      activate: () => retryOriginalMessage(key),
    };
  }

  const openAgent = agentLaunchHost?.openAgent;
  if (!entry?.agentKey || !openAgent) return null;
  // A continuation that never ran cannot supersede the outcome of the original ask.
  const receipts = entry.deliveryReceipts ?? [];
  const receipt = latestFailedAgentMessage({
    deliveryReceipts: receipts.filter((delivery) =>
      !delivery.sourceMessageId.startsWith("task-continuation:") || Boolean(delivery.providerTurnId)),
  });
  const limitFamily = claudeLimitNotice(receipt?.error, entry.provider)?.modelFamily;
  if (!limitFamily || receipt?.sourceMessageId !== message.id) return null;
  if (entry.deliveryAttention) return { blocked: true, activate: () => openAgent(entry.id, "diagnostics") };
  if (agentScheduledRetry(receipts)) return null;
  const recovery = {
    key, entryId: entry.id, agentKey: entry.agentKey, agentName: entry.displayName,
    messageId: message.id, threadRootId: threadParentId(message), limitFamily,
  };
  return {
    activate() {
      openAgent(entry.id, "settings");
      openingModelRecovery.value = recovery;
    },
  };
}

function cancelModelRecoverySwitch(): void {
  openingModelRecovery.value = null;
}

function finishModelRecovery(entryId: string, provider: string, model: string | null): boolean {
  const recovery = openingModelRecovery.value;
  const family = /^(?:claude-)?(fable|opus|sonnet|haiku)(?:[-\s\[]|$)/i.exec(model?.trim() ?? "")?.[1]?.toLowerCase();
  if (!props.active || recovery?.entryId !== entryId || !model?.trim() || family === recovery.limitFamily) return false;
  modelRetries.set(recovery.key, { ...recovery, modelLabel: savedModelLabel(provider, model), state: "ready" });
  openingModelRecovery.value = null;
  return true;
}

function retryOriginalMessage(key: string): void {
  const retry = modelRetries.get(key);
  if (!retry || retry === "sent" || retry.state === "sending" || !props.active || props.sending) return;
  const available = roomSupervisorEntries.value.some((entry) => entry.id === retry.entryId
    && entry.agentKey === retry.agentKey && entry.desiredState === "running" && !entry.deliveryAttention);
  if (!available) return;
  const sending: ModelRetry = { ...retry, state: "sending" };
  modelRetries.set(key, sending);
  askFromReceipt(retry.messageId, retry.threadRootId, {
    mention: receiptMentionFor(retry.agentKey, retry.agentName),
  }, (sent) => {
    if (modelRetries.get(key) !== sending) return;
    modelRetries.set(key, sent ? "sent" : { ...retry, state: "error" });
  });
}

watch(() => [props.roomIdentifier, props.messageNamespace] as const, () => {
  modelRetries.clear();
  openingModelRecovery.value = null;
});

function revealMessageFromInfo(messageId: string): void {
  messageReceipts.close();
  jumpToMessage(messageId);
  emit("reveal-message", messageId);
}

watch(
  () => props.revealedMessageId,
  (messageId) => {
    if (messageId) void nextTick(() => jumpToMessage(messageId));
  },
);

function handleComposerSend(
  text: string,
  replyToId: string | null,
  attachments: Array<{ upload_id: string }>,
  complete: (sent: boolean) => void,
  gif?: RoomGif | null,
): void {
  const namespace = props.messageNamespace;
  const submittedReply = replyTarget.value;
  const outgoingAttachments: DesktopOutgoingMessageAttachment[] = attachments.map((attachment) => {
    const draft = attachmentDrafts.value.find((item) => item.uploadId === attachment.upload_id);
    return draft
      ? {
          upload_id: attachment.upload_id,
          fileName: draft.fileName,
          mimeType: draft.mimeType,
          sizeBytes: draft.sizeBytes,
        }
      : { upload_id: attachment.upload_id };
  });
  emit("send-message", text, replyToId, outgoingAttachments, null, (sent) => {
    if (namespace !== props.messageNamespace) return;
    if (sent) {
      if (replyTarget.value === submittedReply) clearReplyTarget();
      attachmentDrafts.value = attachmentDrafts.value.filter((draft) => !attachments.some((attachment) => attachment.upload_id === draft.uploadId));
    }
    complete(sent);
  }, gif);
}

watch(toRef(props, "messageNamespace"), () => {
  activeThreadParentId.value = null;
  threadRevealTargetId.value = null;
  fetchedThreadRootId.value = null;
  fetchedThreadRoot.value = null;
  fetchedThreadReplies.value = [];
  fetchedThreadHasOlder.value = false;
  loadingOlderThreadReplies.value = false;
  loadingThreadId.value = null;
  threadRequestRevision++;
  threadSummaryOverrides.value = new Map();
  openedThreadSummaries.value = new Map();
  lastMarkedThreadReadKey.value = null;
  clearThreadAttachmentDrafts();
});

watch(
  () => props.activeSearchMessageId,
  (messageId) => {
    const searchResult = threadMessagesWithThreadOverrides.value.find((message) => message.id === messageId);
    const parentId = searchResult ? threadParentId(searchResult) : null;
    if (parentId) {
      openThread(parentId, true, messageId);
      void nextTick(() => messageViewport.value?.scrollToMessage(parentId));
    }
  },
);

watch(
  [() => fetchedThreadReplies.value, () => desktopMessageOutbox.value.length],
  ([replies]) => {
    if (!props.roomIdentifier || replies.length === 0) return;
    reconcileDesktopMessageOutbox(props.roomIdentifier, replies, props.messageNamespace);
  },
);

watch(
  () => props.threadMessages,
  () => {
    if (activeThreadParentId.value) {
      threadSummaryOverrides.value.clear();
      openedThreadSummaries.value.clear();
      void loadThread(activeThreadParentId.value);
    }
  },
);



function focusComposerWithMention(mentionText: string): void {
  roomComposer.value?.focusWithMention(mentionText);
}

async function revealThread(messageId: string, replyId?: string): Promise<void> {
  const namespace = props.messageNamespace;
  openThread(messageId, false, replyId);
  await nextTick();
  const revealed = messageViewport.value?.scrollToMessage(messageId, replyId ? "instant" : undefined);
  await loadThread(messageId);
  if (!revealed && namespace === props.messageNamespace && activeThreadParentId.value === messageId) {
    await nextTick();
    messageViewport.value?.scrollToMessage(messageId, replyId ? "instant" : undefined);
  }
}

defineExpose({ openThread: revealThread, focusComposerWithMention, cancelModelRecoverySwitch, finishModelRecovery });

onBeforeUnmount(() => {
  if (transientHighlightTimeout !== null) {
    window.clearTimeout(transientHighlightTimeout);
  }
});
</script>
