<template>
  <RoomSettingsDialog :open="actionPanelOpen" @close="emit('closeActionPanel')">
    <DesktopRoomActionPanel
      :room="room"
      :storage="storage"
      :room-url="roomUrl"
      :api-url="apiUrl"
      :copied="copied"
      :sound-enabled="soundEnabled"
      :notifications-enabled="notificationsEnabled"
      :notification-permission="notificationPermission"
      :rename-busy="renameBusy"
      :rename-error="renameError"
      :github-status="githubStatus"
      :github-loading="githubLoading"
      :github-busy="githubBusy"
      :github-error="githubError"
      :github-events-available="githubEventsAvailable"
      :github-events-visible="githubEventsVisible"
      :storage-busy="storageBusy"
      :storage-feedback="storageFeedback"
      :initial-section="actionPanelSection"
      @copy-room-link="emit('copyRoomLink')"
      @open-rules="emit('openRules')"
      @toggle-sound="emit('toggleSound')"
      @toggle-notifications="emit('toggleNotifications')"
      @toggle-github-events-visible="emit('toggleGithubEventsVisible')"
      @set-room-storage-mode="emit('setRoomStorageMode', $event)"
      @fork-room-to-local="emit('forkRoomToLocal')"
      @publish-local-room="emit('publishLocalRoom')"
      @shared="emit('shared', $event)"
      @rename-room="emit('renameRoom', $event)"
      @refresh-github="emit('refreshGithub')"
      @install-github="emit('installGithub')"
      @export-chat="emit('exportChat')"
      @close="emit('closeActionPanel')"
    />
  </RoomSettingsDialog>

  <Transition name="desktop-room-tool-rail">
    <div v-if="searchOpen" class="desktop-room-control-rail" data-testid="desktop-room-control-rail">
      <Transition name="desktop-room-tool-surface" mode="out-in">
        <div v-if="searchOpen" key="find" class="desktop-room-search-strip" data-testid="desktop-room-search-strip">
          <label>
            <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="m11 11 3 3M7 12a5 5 0 1 1 0-10 5 5 0 0 1 0 10Z" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
            </svg>
            <input
              ref="searchInputElement"
              v-model="searchQuery"
              type="search"
              placeholder="Search messages"
              data-testid="desktop-room-search-input"
              @keydown.enter.prevent="ticketMatch ? emit('openTicketCard', ticketMatch.taskId) : emit('moveSearch', 1)"
              @keydown.escape.prevent="emit('closeSearch')"
            >
          </label>
          <span>{{ searchSummary }}</span>
          <div>
            <button v-if="ticketMatch" type="button" data-testid="desktop-room-search-open-ticket" @click="emit('openTicketCard', ticketMatch.taskId)">Open {{ ticketMatch.key }}</button>
            <button type="button" :disabled="!searchResultsCount" @click="emit('moveSearch', -1)">Previous</button>
            <button type="button" :disabled="!searchResultsCount" @click="emit('moveSearch', 1)">Next</button>
            <button type="button" @click="emit('closeSearch')">Close</button>
          </div>
        </div>
      </Transition>
      <div v-if="historySearch.state.value.status !== 'idle'" class="desktop-room-search-results" data-testid="desktop-room-search-results">
        <MessageSearchResults
          :status="historySearch.state.value.status"
          :hits="historySearch.hits.value"
          :terms="historySearch.state.value.terms"
          :has-more="historySearch.state.value.hasMore"
          :loading-more="historySearch.state.value.loadingMore"
          :error="historySearch.state.value.error"
          :loaded-match-count="searchResultsCount"
          :format-time="formatTimestamp"
          @show="emit('showSearchResult', $event)"
          @more="historySearch.loadMore()"
        />
      </div>
    </div>
  </Transition>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, toRef, watch } from "vue";
import type {
  DesktopGitHubIntegrationStatus,
  DesktopRoomInfo,
  DesktopRoomStorageState,
} from "../../../../../../electron/ipc-types";
import MessageSearchResults from "../../../../../../../../shared/ui/MessageSearchResults.vue";
import { formatTimestamp } from "../desktop-chat-message/message-rendering";
import DesktopRoomActionPanel from "./DesktopRoomActionPanel.vue";
import RoomSettingsDialog from "./RoomSettingsDialog.vue";
import { useDesktopRoomHistorySearch } from "./useDesktopRoomHistorySearch";

const props = defineProps<{
  actionPanelOpen: boolean;
  /** The settings section to scroll to when the panel opens. */
  actionPanelSection?: string | null;
  searchOpen: boolean;
  room: DesktopRoomInfo;
  storage: DesktopRoomStorageState;
  roomUrl: string;
  /** The API this app talks to; the panel names its `/mcp` connector from it. */
  apiUrl?: string | null;
  copied: boolean;
  soundEnabled: boolean;
  notificationsEnabled: boolean;
  notificationPermission: NotificationPermission | "unsupported";
  renameBusy: boolean;
  renameError: string | null;
  githubStatus: DesktopGitHubIntegrationStatus | null;
  githubLoading: boolean;
  githubBusy: boolean;
  githubError: string | null;
  githubEventsAvailable: boolean;
  githubEventsVisible: boolean;
  storageBusy: boolean;
  storageFeedback?: { message: string; error: boolean } | null;
  searchSummary: string;
  searchResultsCount: number;
  /** The card the search names by its ticket key; Enter opens it. */
  ticketMatch?: { taskId: string; key: string } | null;
}>();

const emit = defineEmits<{
  copyRoomLink: [];
  openRules: [];
  toggleSound: [];
  toggleNotifications: [];
  toggleGithubEventsVisible: [];
  setRoomStorageMode: [mode: DesktopRoomStorageState["overrideMode"]];
  forkRoomToLocal: [];
  publishLocalRoom: [];
  shared: [snapshot: import("../../../../../../electron/ipc-types").DesktopRoomSnapshot | null];
  renameRoom: [displayName: string];
  refreshGithub: [];
  installGithub: [];
  exportChat: [];
  moveSearch: [delta: 1 | -1];
  /** A match from the room's history was chosen: bring it into view. */
  showSearchResult: [messageId: string];
  closeSearch: [];
  openTicketCard: [taskId: string];
  closeActionPanel: [];
}>();

const searchQuery = defineModel<string>("searchQuery", { required: true });
const searchInputElement = ref<HTMLInputElement | null>(null);
const historySearch = useDesktopRoomHistorySearch({
  roomIdentifier: computed(() => props.room.identifier),
  cloudRoom: computed(() => props.storage.effectiveMode !== "local"),
  open: toRef(props, "searchOpen"),
  query: searchQuery,
});

watch(
  () => props.searchOpen,
  async (open) => {
    if (!open) return;
    await nextTick();
    searchInputElement.value?.focus();
  },
);
</script>
