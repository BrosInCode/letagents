import { computed, provide, watch } from "vue";
import type { PersonTarget } from "../../domain/person-target";
import { openConversationWithPerson } from "../../domain/open-conversation-with-person";
import { inboxRoomOpenReporter, myWorkEntry, needsYouEntry, openInboxRoom } from "../../domain/desktop-navigation";
import { safeUserVisibleErrorDetail } from "../../domain/user-visible-error";
import { findSidebarRoomEntryByIdentifier } from "../../domain/sidebar-rooms";
import type { AttentionNavigationIntent } from "../../components/desktop/content/room-shell/types";
import { refreshMessageReminders } from "../useMessageReminders";
import { useNeedsYou, useNeedsYouRoomActivity } from "../useNeedsYou";
import { useInboxUnread, useNeedsYouSignal } from "../useNeedsYouSignal";
import { buildUniversalInbox } from "../../components/desktop/content/room-inbox/universal";
import { useAgentAttention } from "../useAgentAttention";
import { useInboxRoomFilter } from "../useInboxRoomFilter";
import { desktopIpc } from "../../ipc/index.js";
import { roomNotificationPreferences } from "../useRoomNotificationPreferences";
import { roomJoinRequests } from "../useRoomJoinRequests";
import type { AppContextOf } from "./context";
import { composerSuggestedReplyKey, roomSuggestedReply } from "../../components/desktop/content/room-chat/composer-suggested-reply";

/** Inbox, Needs you, and private message navigation. */
export function useAppInboxActions(context: unknown) {
  const app = context as AppContextOf<
      "useAppArchivedRooms"
    | "useAppInboxState"
    | "useAppNavigation"
    | "useAppRentalActions"
    | "useAppRoomContext"
    | "useAppState"
  >;
  const {
    attentionIntent, authStatus, inboxSection, notificationRevealMessageId, openConversationId,
    openConversationNonce,
  } = app;
  function openMessages(id?: string) { openConversationId.value = typeof id === 'string' ? id : null; openConversationNonce.value += 1; app.activeEntry.value = { id: 'messages', type: 'messages', title: 'Messages', description: 'Private conversations', sectionLabel: 'LetAgents' }; }
  /** Open the private conversation with a room participant. Create it if it does not exist yet. */
  async function openMessagesWithPerson(target: PersonTarget): Promise<void> {
    const viewerLogin = authStatus.value?.authenticated ? authStatus.value.account?.login ?? null : null;
    const result = await openConversationWithPerson(target, viewerLogin, desktopIpc.conversations);
    if (result.status === "self") {
      app.pushActionToast("That is you.", "info");
      return;
    }
    if (result.status === "not_found") {
      app.pushActionToast(`${target.displayName} is not available for messages.`, "info");
      return;
    }
    if (result.status === "ambiguous") {
      app.pushActionToast("More than one account uses this login. Open Messages and search for the person.", "info");
      return;
    }
    if (result.status === "failed") {
      app.pushActionToast(result.message, "error");
      return;
    }
    openMessages(result.conversationId);
  }
  async function openNeedsYouRoom(intent: AttentionNavigationIntent) {
    attentionIntent.value = null;
    notificationRevealMessageId.value = null;
    try {
      await openInboxRoom(intent.roomIdentifier, {
        findEntry: (room) => findSidebarRoomEntryByIdentifier(app.projectEntries.value, room),
        selectEntry: (entry) => {
          if (app.activeEntry.value.id !== entry.id) app.inboxRoomOpens.opened(entry.id);
          app.selectSidebarEntry(entry);
        },
        openBySnapshot: app.openRoomFromAppAgent,
      });
      attentionIntent.value = intent;
    } catch (error) { app.needsYouError.value = safeUserVisibleErrorDetail(error, "Inbox could not be loaded."); }
  }
  function openMyWork() { app.activeEntry.value = myWorkEntry; }
  /** A My work row opens its card, or a linked thread, in its room as an Inbox item does. */
  function openMyWorkCard(roomIdentifier: string, taskId: string) { void openNeedsYouRoom({ roomIdentifier, taskId }); }
  function openMyWorkThread(roomIdentifier: string, threadRootId: string) { void openNeedsYouRoom({ roomIdentifier, threadRootId }); }
  // Opening the Inbox reads join requests by itself (useAppRoomAttention); only a reopen reads them here.
  function openNeedsYou(room?: string) { const wasOpen = app.activeEntry.value.type === 'inbox'; app.openInboxRooms(room); inboxSection.value = 'needs-you'; app.activeEntry.value = needsYouEntry; void (wasOpen ? refreshInbox() : refreshNeedsYou()); }
  async function refreshNeedsYou() { await Promise.all([app.loadNeedsYou(app.activeEntry.value.type === 'inbox'), app.refreshRentalRequestCount(), app.activeEntry.value.type === 'inbox' ? refreshMessageReminders() : undefined]); await app.refreshAgentApprovals(); }
  // Join requests have no live update and stay off the one-minute Needs you
  // check: they are read when the Inbox opens or refreshes (and on focus).
  async function refreshInbox() { await Promise.all([refreshNeedsYou(), roomJoinRequests.refresh()]); }
  return {
    openMessages, openMessagesWithPerson, openNeedsYouRoom, openNeedsYou, refreshNeedsYou, refreshInbox,
    openMyWork, openMyWorkCard, openMyWorkThread,
  };
}

/** Needs you data, agent attention, and the Inbox room filter. */
export function useAppInboxState(context: unknown) {
  const app = context as AppContextOf<"useAppAccountActivityFeed" | "useAppRoomContext" | "useAppState">;
  const {
    accountActivity, authStatus,
  } = app;
  const { data: needsYouData, loading: needsYouLoading, error: needsYouError, count: humanRequestCount, refresh: loadNeedsYou, refreshRoom: refreshNeedsYouRoom, reset: resetNeedsYou, mergeThreads: mergeInboxThreads } = useNeedsYou();
  Object.assign(app, { needsYouError, loadNeedsYou, resetNeedsYou });
  useNeedsYouRoomActivity(accountActivity.state, refreshNeedsYouRoom, undefined, accountActivity.tasksChangedAt);
  // A room's composer offers the recommendation of its open Needs you request as a suggested reply.
  provide(composerSuggestedReplyKey, (roomIdentifier) => roomSuggestedReply(needsYouData.value, roomIdentifier));
  const { items: agentAttentionItems, refreshApprovals: refreshAgentApprovals, approvalsReady } = useAgentAttention(needsYouData);
  Object.assign(app, { refreshAgentApprovals });
  // Requests to join the rooms you admin wait on you like any other request.
  const inboxJoinRequests = roomJoinRequests.items;
  // A room opened from the Inbox loads in place; if that load fails, say so.
  const inboxRoomOpens = inboxRoomOpenReporter((error) => app.pushActionToast(
    `Couldn't load this room. ${safeUserVisibleErrorDetail(error, "Try again from the sidebar.")}`, "error"));
  Object.assign(app, { inboxRoomOpens });
  const inboxStorageKey = computed(() => String(authStatus.value?.account?.id ?? 'local'));
  const { rooms: inboxRooms, open: openInboxRooms, choose: chooseInboxRooms, reload: reloadInboxRooms, prune: pruneInboxRooms } = useInboxRoomFilter(() => inboxStorageKey.value);
  Object.assign(app, { inboxRooms, openInboxRooms });
  watch(needsYouData, pruneInboxRooms);
  return {
    needsYouData, needsYouLoading, needsYouError, humanRequestCount, loadNeedsYou,
    refreshNeedsYouRoom, resetNeedsYou, mergeInboxThreads, agentAttentionItems,
    refreshAgentApprovals, approvalsReady, inboxJoinRequests, inboxRoomOpens, inboxStorageKey,
    inboxRooms, openInboxRooms, chooseInboxRooms, reloadInboxRooms, pruneInboxRooms,
  };
}

/** Per-room attention signals and room notification preferences. */
export function useAppRoomAttention(context: unknown) {
  const app = context as AppContextOf<"useAppInboxState" | "useAppNavigation" | "useAppState">;
  const {
    activeEntry, agentAttentionItems, approvalsReady, authStatus, inboxRooms, inboxSection,
    inboxStorageKey, needsYouData, selectedNeedsAccess, selectedRoomIdentifier, selectedRoomInfo,
  } = app;
  const roomAttention = useNeedsYouSignal(needsYouData, agentAttentionItems, {
    ready: () => approvalsReady.value,
    account: () => inboxStorageKey.value,
    activeRoom: () => activeEntry.value.type === "room" && !selectedNeedsAccess.value ? selectedRoomInfo.value.identifier : null,
    inboxRooms: () => activeEntry.value.type === "inbox" && inboxSection.value === "needs-you" ? inboxRooms.value : null,
  });
  const inboxUnreadCount = useInboxUnread(computed(() => buildUniversalInbox(
    needsYouData.value, app.inboxRentals.value, agentAttentionItems.value, app.inboxJoinRequests.value,
  ).filter(item => item.section === 'needs-you')), {
    account: () => inboxStorageKey.value,
    inboxRooms: () => activeEntry.value.type === 'inbox' && inboxSection.value === 'needs-you' ? inboxRooms.value : null,
  });

  // Every way into the Inbox (the sidebar, a notification, back from Settings) reads join requests.
  watch(() => activeEntry.value.type === "inbox", (open) => {
    if (open && authStatus.value?.authenticated) void roomJoinRequests.refresh();
  });

  watch(() => authStatus.value?.authenticated ? authStatus.value.account ?? null : null, (account) => {
    roomNotificationPreferences.setViewer(account ? { id: account.id, login: account.login } : null);
    void roomNotificationPreferences.refreshAll();
    if (selectedRoomIdentifier.value) void roomNotificationPreferences.refresh(selectedRoomIdentifier.value);
  }, { immediate: true, flush: "sync" });
  return {
    roomAttention, inboxUnreadCount,
  };
}
