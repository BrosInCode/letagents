<template>
  <!--
    Start-up: one ink scene from the first frame, over the splash and the first room
    load, until the room (or its answer: sign-in, onboarding, an error) is ready.
  -->
  <Transition
    name="room-arrival"
    @before-leave="roomLoaderHandOff.beforeLeave"
    @after-leave="roomLoaderHandOff.afterLeave"
  >
    <FirstLoadVeil v-if="firstLoadVeil" :label="selectedRoomInfo.displayName || selectedRoomInfo.name || 'LetAgents'" />
  </Transition>
  <FirstRunSplashView v-if="showFirstRunSplash" />

  <main
    v-if="!showFirstRunSplash && (showFirstRunGate || (roomArrival && !showSignedOutGate))"
    class="desktop-onboarding-shell"
    :data-cinematic="showFirstRunGate"
    :data-room-arrival="showFirstRunGate ? null : roomArrival"
    :inert="!showFirstRunGate"
    :style="[roomTheme.css.value, { '--arrival-sidebar-edge': arrivalSidebarEdge }]"
    data-testid="desktop-first-run-onboarding"
  >
    <!-- First run: the welcome signs in; owners make their company theirs; the first agent and room are set up. -->
    <OnboardingFlow
      :auth-status="authStatus"
      :auth-busy="authBusy || loading"
      :auth-feedback="firstRunFeedback"
      :organizations="company.organizations.value"
      :organizations-status="company.status.value"
      :organizations-error="company.error.value"
      :organizations-access="company.status.value === 'github_access_required' ? (company.accessReason.value ?? 'scope') : null"
      :open-organization-access="() => company.openOnGitHub({ kind: 'allow' })"
      :refresh-organizations="company.refresh"
      :selected-company-id="company.activeId.value"
      :invited-company-id="pendingCompanyInvite"
      :choose-company="chooseCompanyForOnboarding"
      :save-company-theme="company.changeTheme"
      @start-auth="startAuthFlow"
      @cancel-auth="cancelAuthFlow"
      @open-verification="openVerification"
      :open-room="openOnboardingRoom"
      :finish="finishOnboardingWithoutRoom"
    />
  </main>

  <main
    v-if="!showFirstRunSplash && !showFirstRunGate && (showSignedOutGate || signedOutHold)"
    class="desktop-onboarding-shell desktop-signed-out-shell"
    data-testid="desktop-signed-out-gate"
  >
    <DesktopSignedOutView
      :auth-status="authStatus"
      :busy="authBusy || loading"
      :feedback="authFeedback"
      :closing="signedOutHold"
      @start-auth="startSignedOutAuthFlow"
      @cancel-auth="cancelAuthFlow"
      @open-verification="openVerification"
      @continue="releaseSignedOutGate"
    />
  </main>

  <main
    v-else-if="!showFirstRunSplash && !showFirstRunGate"
    class="desktop-shell"
    :data-sidebar-mode="isSettingsSurface ? 'hidden' : sidebarMode"
    :data-picker-arrival="firstRunFinished && usedRoomFlight || null"
    :data-sidebar-resizing="isSidebarResizing"
    :style="[desktopShellStyle, roomTheme.css.value]"
    :data-room-theme="roomTheme.effective.value"
    :inert="roomArrival === 'waiting' || firstLoadVeil"
    data-testid="desktop-shell"
    data-app-texture
  >
    <Transition name="desktop-sidebar">
      <div
        v-show="!isSettingsSurface && sidebarMode !== 'hidden'"
        class="desktop-sidebar-frame"
        :aria-hidden="isSettingsSurface || sidebarMode === 'hidden'"
        :inert="isSettingsSurface || sidebarMode === 'hidden'"
      >
        <DesktopSidebar
          :company="companyStep"
          @choose-company="chooseSidebarCompany"
          @refresh-companies="company.refresh"
          @open-company-github="company.openOnGitHub"
          @copy-company-link="copyCompanyLink"
          :active-entry="activeEntry"
          :primary-room="currentParentRoom"
          :project-entries="sidebarProjectEntries"
          :reveal-request="sidebarRevealRequest"
          :settings-entry="settingsEntry"
          :rental-request-count="rentalRequestCount"
          :inbox-unread-count="inboxUnreadCount"
          :messages-unread="messagesUnread"
          :pinned-collapsed="pinnedCollapsed"
          :rooms-collapsed="roomsCollapsed"
          :collapsed-projects="collapsedProjects"
          :selection-active="sidebarSelectionActive"
          :selected-entry-ids="sidebarSelectedEntryIds"
          :batch-action-busy="sidebarBatchActionBusy"
          :update-status="updateStatus"
          :auth-status="authStatus"
          :auth-busy="authBusy || loading"
          @cycle-sidebar="cycleSidebar"
          @new-room="selectNewRoomEntry"
          @open-rent="openRentMarketplace"
          @open-needs-you="openNeedsYou"
          @open-messages="openMessages"
          @open-my-work="openMyWork"
          @open-updates="openUpdatesSurface"
          :whats-new="whatsNew.offer.value"
          @open-whats-new="whatsNew.openOffer"
          @dismiss-whats-new="whatsNew.dismiss"
          @install-update="installDesktopUpdate"
          @open-settings="openSettingsSurface"
          @connect-account="openAccountAuthFlow"
          @sign-out="signOut"
          @archive-room="archiveSidebarRoom"
          @delete-room="entry => entry.roomIdentifier && deleteAccountRoom({ roomIdentifier: entry.roomIdentifier, displayName: entry.title })"
          @archive-focus-room="archiveSidebarFocusRoom"
          @conclude-focus-room="openSidebarFocusRoomConclusion"
          @focus-room-created="handleSidebarFocusRoomCreated"
          @mark-room-read="entry => markRoomEntryRead(entry, true)"
          @mark-room-unread="entry => roomUnread.mark(entry.roomIdentifier, latestMessageIdForEntry(entry) || '')"
          @pin-room="togglePinSidebarRoom"
          @rename-room="renameSidebarRoom"
          @start-selection="startSidebarRoomSelection"
          @cancel-selection="cancelSidebarRoomSelection"
          @toggle-entry-selection="toggleSidebarRoomSelection"
          @set-entry-selection="setSidebarRoomSelection"
          @batch-action="handleSidebarBatchAction"
          @select-entry="handleSidebarEntrySelected"
          @set-projects-collapsed="setAllProjectsCollapsed"
          @reorder-parent-room="handleSidebarParentRoomReorder"
          @reorder-child-room="handleSidebarChildRoomReorder"
          @toggle-project="toggleProject"
          @toggle-pinned-collapsed="togglePinnedCollapsed"
          @toggle-rooms-collapsed="toggleRoomsCollapsed"
        />
      </div>
    </Transition>
    <div
      v-if="showSidebarResizeHandle"
      class="sidebar-resize-handle"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      :aria-valuemin="sidebarMinWidth"
      :aria-valuemax="sidebarMaxWidth"
      :aria-valuenow="sidebarWidth"
      tabindex="0"
      data-testid="sidebar-resize-handle"
      @pointerdown="startSidebarResize"
      @keydown="handleSidebarResizeKeydown"
    ></div>
    <section class="app-main" :data-room-entry="activeEntry.type === 'room'" :data-messages-entry="activeEntry.type === 'messages'" :data-my-work-entry="activeEntry.type === 'my-work'" :data-legacy-reset-banner="Boolean(legacyStateResetMessage) || null" data-testid="desktop-main">
      <div
        v-if="legacyStateResetMessage"
        class="desktop-legacy-reset-banner"
        role="status"
        data-testid="desktop-legacy-reset-banner"
      >
        <p class="desktop-legacy-reset-banner-text">{{ legacyStateResetMessage }}</p>
        <button
          type="button"
          class="desktop-legacy-reset-banner-dismiss"
          aria-label="Dismiss background service upgrade notice"
          @click="dismissLegacyStateResetNotice"
        >
          Dismiss
        </button>
      </div>
      <DesktopTopbar
        v-if="activeEntry.type !== 'room' && activeEntry.type !== 'marketplace' && activeEntry.type !== 'messages' && activeEntry.type !== 'my-work' && (activeEntry.type !== 'inbox' || sidebarMode === 'hidden') && !isSettingsSurface"
        :active-entry="activeEntry"
        :sidebar-mode="sidebarMode"
        :loading="loading"
        @cycle-sidebar="cycleSidebar"
        @show-system="openSettingsSurface"
        @refresh="refresh"
      />

      <PrivateMessages v-if="authStatus?.authenticated && authStatus.account" v-show="!showCompanyHome && activeEntry.type === 'messages'" :key="authStatus.account.id" :api="desktopIpc.conversations" :account-id="authStatus.account.id" :active="!showCompanyHome && activeEntry.type === 'messages'" :open-conversation-id="openConversationId" :open-conversation-nonce="openConversationNonce" @unread="messagesUnread = $event" @incoming="alertForIncomingConversation">
        <template v-if="activeEntry.type === 'messages' && sidebarMode === 'hidden'" #navigation>
          <button class="ghost-button sidebar-reveal-button" type="button" aria-label="Show sidebar" title="Show sidebar" data-testid="sidebar-reveal-button" @click="cycleSidebar">
            <svg class="sidebar-toggle-icon" viewBox="0 0 20 20" aria-hidden="true">
              <path d="M4.5 3.5h11a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1Z" />
              <path d="M12.5 3.5v13" />
              <path d="m7.5 7.5 2.5 2.5-2.5 2.5" />
            </svg>
          </button>
          <HistoryArrows />
        </template>
      </PrivateMessages>
      <CompanyHome
        v-if="showCompanyHome && company.selected.value"
        :name="company.selected.value.login"
        :avatar-url="company.selected.value.avatar_url"
        :state="companyHomeState"
        :rooms="company.rooms.value"
        @open-room="openCompanyRoom"
        :access-reason="company.accessReason.value"
        @new-room="selectNewRoomEntry()"
        @show-all="chooseSidebarCompany(null)"
        @retry="company.refresh"
        @open-github="company.openOnGitHub"
      />
      <!-- The room arriving: this screen fades out over it (room-loader-handoff.ts). -->
      <Transition
        :name="roomShellShown ? 'room-arrival' : 'room-depart'"
        @before-leave="roomLoaderHandOff.beforeLeave"
        @after-leave="roomLoaderHandOff.afterLeave"
      >
        <AuthOnboardingView
          v-if="!showCompanyHome && activeEntry.type === 'room' && selectedNeedsAccess"
          :sidebar-mode="sidebarMode"
          :access="selectedAccess"
          :auth-status="authStatus"
          :busy="authBusy || loading"
          :feedback="authFeedback"
          :snapshot-pending="authSnapshotPending"
          :ink-loader="!firstLoadVeil"
          :room-label="selectedRoomInfo.displayName || selectedRoomInfo.name"
          @start-auth="startAuthFlow"
          @open-verification="openVerification"
          @poll-auth="pollAuthFlow"
          @refresh-room="refresh"
          @sign-out="signOut"
          @cycle-sidebar="cycleSidebar"
        />
      </Transition>

      <!-- KeepAlive keeps the open room while Settings, Inbox or company home hide it.
           It is keyed by the last shown room: with only the inner key, a switch after a same-room
           re-render made Vue 3.5 deactivate the old room and never unmount it. -->
      <KeepAlive :key="roomShellKeepAliveKey" :max="1">
        <DesktopRoomShell
          :viewer-login="authStatus?.authenticated ? authStatus.account?.login : null"
          :viewer-name="authStatus?.account?.displayName?.trim().split(/\s+/)[0] || authStatus?.account?.login"
          :offer-tour="firstRunFinished && Boolean(selectedSnapshot?.messages.length)"
          :api-url="appInfo?.apiUrl ?? null"
          v-if="roomShellShown"
          :key="selectedRoomRenderKey"
          :sidebar-mode="sidebarMode"
          :room-loading="selectedSnapshotLoading"
          :room="selectedRoomWithProjectContext"
          :storage="selectedRoomStorage"
          :focus-rooms="selectedFocusRooms"
          :tasks="selectedSnapshot?.tasks || []"
          :participants="selectedSnapshot?.participants || []"
          :participant-hidden-count="selectedSnapshot?.participantHiddenCount || 0"
          :presence="selectedSnapshot?.presence || []"
          :reasoning-sessions="selectedSnapshot?.reasoningSessions || []"
          :live-activity-sessions="selectedSnapshot?.liveActivitySessions || []"
          :recent-activity="selectedSnapshot?.recentActivity || []"
          :room-artifacts="selectedSnapshot?.roomArtifacts || []"
          :room-agent-work="roomAgentWork"
          :room-agent-work-status="roomAgentWorkStatus"
          :room-agent-work-truncated="roomAgentWorkTruncated"
          :board-settings="selectedSnapshot?.boardSettings || null"
          :messages="selectedSnapshot?.messages || []"
          :github-events="selectedSnapshot?.githubEvents || null"
          :source-states="selectedSnapshot?.sourceStates || null"
          :repo-status="repoStatusValue"
          :git-room-matches-active-repo="selectedGitRoomMatchesActiveRepo"
          :durable-project-root-path="selectedRoomProjectRootPath"
          :project-room="selectedRoomIsProject"
          :workers="workers"
          :open-add-agent-requested="openAddAgentAfterRepoPick"
          :notification-reveal-message-id="notificationRevealMessageId"
          :notification-reveal-nonce="notificationRevealNonce"
          :settings-section-request="roomSettingsSectionRequestFor(selectedRoomInfo.identifier)"
          @settings-section-opened="roomSettingsSectionRequest = null"
          :attention-intent="attentionIntent"
          @attention-opened="attentionIntent = null"
          :initial-chat-scroll-position="chatScrollPositionForRoom(selectedRoomInfo.identifier)"
          :on-focus-room-concluded="handleRoomDetailsFocusRoomConcluded"
          @chat-scroll-position="rememberChatScrollPosition"
          @message-sent="handleOwnMessageSent"
          @room-renamed="handleRoomRenamed"
          @task-updated="upsertSelectedTask"
          @refresh-room="handleRoomShellRefresh"
          @activity-history-visible="setRoomActivityHistoryVisible"
          @content-deleted="handleContentDeleted"
          @open-ask-agent="askAgentOpen = true"
          @message-reveal-unavailable="handleRoomMessageRevealUnavailable"
          :attention="roomAttention"
          @open-inbox="openNeedsYou(selectedRoomInfo.identifier)"
          @open-messages-with="openMessagesWithPerson"
          @open-focus-room="openFocusRoomFromRoomsTab"
          @open-room="(roomIdentifier: string) => openRoomFromAppAgent(roomIdentifier, { create: false })"
          @request-focus-room-conclusion="openRoomDetailsFocusRoomConclusion"
          @cycle-sidebar="cycleSidebar"
          @connect-project="connectActiveRoomProject"
          @choose-worktree="openWorktreeForAgent"
          @open-repo-root="openWorkspaceGitRoom"
          @add-agent-open-request-consumed="openAddAgentAfterRepoPick = false"
        />
      </KeepAlive>

      <SettingsView
        :project-bindings="projectBindings"
        @disconnect-project="disconnectProject"
        v-if="!showCompanyHome && activeEntry.type === 'system'"
        :account-rooms="settingsAccountRooms"
        :app-info="appInfo"
        :app-agent-actions="appAgentActions"
        :app-agent-busy="appAgentBusy"
        :app-agent-feedback="appAgentFeedback"
        :app-agent-settings="appAgentSettingsStatus"
        :auth-status="authStatus"
        :busy="loading || authBusy"
        :chat-storage-busy="chatStorageBusy"
        :chat-storage-feedback="chatStorageFeedback"
        :chat-storage-settings="chatStorageSettings"
        :chat-storage-available="chatStorageAvailable"
        :feedback="settingsFeedback"
        :initial-pane="settingsPaneForActiveEntry"
        :mcp-install-busy="mcpInstallBusy || loading"
        :mcp-install-feedback="mcpInstallFeedback"
        :mcp-install-state="visibleMcpInstallState"
        :mcp-wizard-step="mcpWizardStep"
        :repo-status="repoStatusValue"
        :room-action-busy-key="settingsRoomActionBusyKey"
        :selected-mcp-target-ids="selectedMcpTargetIds"
        :selected-room-identifier="selectedRoomIdentifier"
        :save-company-theme="canSetCompanyTheme ? company.changeTheme : undefined"
        :setup-api-available="setupApiAvailable"
        :workers="workers"
        :update-status="updateStatus"
        @back-mcp="goBackMcpOnboarding"
        @back-to-app="returnFromSettings"
        @clear-mcp-target-selection="clearMcpTargetSelection"
        @continue-mcp="continueMcpOnboarding"
        @delete-room="deleteAccountRoom"
        @finish-mcp="completeMcpOnboarding"
        @install-mcp-targets="installSelectedMcpTargets"
        @check-update="checkDesktopUpdate"
        @install-update="installDesktopUpdate"
        @cancel-install-update="cancelDesktopUpdateInstall"
        @whats-new-action="followWhatsNewAction"
        :upcoming-release="upcomingRelease"
        :releases="bundledReleases"
        @leave-room="leaveAccountRoom"
        @open-room="openAccountRoomFromSettings"
        @open-agent="openServiceAgent"
        @restore-room="restoreAccountRoom"
        @select-all-mcp-targets="selectAllMcpTargets"
        @select-mcp-target="selectMcpTarget"
        @save-app-agent-settings="saveAppAgentSettings"
        @set-chat-storage-mode="setChatStorageMode"
        @sync-local-chat="syncLocalChat"
        @toggle-pin-room="toggleAccountRoomPin"
        @refresh="refreshSettingsSurface"
        @sign-out="signOut"
        @start-auth="openAccountAuthFlow"
      />

      <InboxView v-else-if="!showCompanyHome && activeEntry.type === 'inbox'" :key="authStatus?.account?.id ?? 'local'" :rooms="inboxRooms" @update:rooms="chooseInboxRooms" v-model:section="inboxSection" :storage-key="inboxStorageKey" :data="needsYouData" :attention="agentAttentionItems" :loading="needsYouLoading" :error="needsYouError" :rentals="inboxRentals" :rental-error="inboxRentalError" :join-requests="inboxJoinRequests" @refresh="refreshInbox" @open-room="openNeedsYouRoom" @open-rental="openRentalRequestInbox" @threads-loaded="mergeInboxThreads" />

      <MyWorkView
        v-else-if="!showCompanyHome && activeEntry.type === 'my-work'"
        :key="authStatus?.account?.id ?? 'local'"
        :tasks-changed-at="accountActivity.tasksChangedAt.value"
        :connected="accountActivity.connected.value"
        @open-card="openMyWorkCard"
        @open-thread="openMyWorkThread"
      >
        <template v-if="sidebarMode === 'hidden'" #navigation>
          <button class="ghost-button sidebar-reveal-button" type="button" aria-label="Show sidebar" title="Show sidebar" data-testid="sidebar-reveal-button" @click="cycleSidebar">
            <svg class="sidebar-toggle-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M4.5 3.5h11a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1Z" /><path d="M12.5 3.5v13" /><path d="m7.5 7.5 2.5 2.5-2.5 2.5" /></svg>
          </button>
          <HistoryArrows />
        </template>
      </MyWorkView>

      <RentMarketplaceView
        v-else-if="!showCompanyHome && activeEntry.type === 'marketplace'"
        :rooms="settingsAccountRooms"
        :initial-role="rentMarketplaceRole"
      />

    </section>

    <DesktopAppAgent
      v-if="appAgentSettingsStatus?.enabled === true && activeEntry.type !== 'messages'"
      :active-room-display-name="selectedRoomInfo.displayName || activeEntry.title"
      :active-room-identifier="selectedRoomIdentifier || selectedRootRoomIdentifier"
      :active-room-pinned="activeEntry.type === 'room' && activeEntry.pinned"
      :active-room-git-room="selectedRoomInfo.gitRoom"
      :busy="appAgentBusy"
      :result="appAgentResult"
      :settings-status="appAgentSettingsStatus"
      @clear-result="appAgentResult = null"
      @open-settings="openAppAgentSettings"
      @run="runAppAgent"
    />

    <AskAgentDialog
      :open="askAgentOpen"
      :room-identifier="selectedRoomWithProjectContext?.identifier ?? null"
      :room-label="selectedRoomInfo.displayName || activeEntry.title"
      :rooms="settingsAccountRooms"
      @close="askAgentOpen = false"
      @created="void app.refreshAccountRooms?.()"
    />
    <GiveAgentDialog :token="giveAgentToken" @close="giveAgentToken = null" />
    <CompanyInviteDialog
      :view="showFirstRunGate ? null : companyInvite"
      :busy="Boolean(company.joiningId.value)"
      :error="company.error.value"
      :viewer-login="authStatus?.account?.login ?? null"
      :viewer-avatar-url="authStatus?.account?.avatarUrl ?? null"
      @action="runCompanyInviteAction"
    />

    <SidebarFocusRoomConclusionDialog
      :open="Boolean(sidebarFocusRoomConclusionTarget)"
      :entry="sidebarFocusRoomConclusionTarget"
      :busy="sidebarFocusRoomConclusionBusy"
      :error="sidebarFocusRoomConclusionError"
      :fallback-focus-entry-id="sidebarFocusRoomConclusionReturnFocusId"
      @close="closeSidebarFocusRoomConclusion"
      @submit="submitSidebarFocusRoomConclusion"
      @after-leave="handleSidebarFocusRoomConclusionAfterLeave"
    />

    <SidebarRoomBatchActionDialog
      :open="Boolean(sidebarBatchDialogAction)"
      :action="sidebarBatchDialogAction"
      :entries="sidebarBatchDialogTargets"
      :busy="Boolean(sidebarBatchActionBusy)"
      :error="sidebarBatchDialogError"
      @close="closeSidebarBatchDialog"
      @confirm="confirmSidebarBatchAction"
      @after-leave="handleSidebarBatchDialogAfterLeave"
    />

    <RoomDeletionDialog :room="pendingRoomDeletion" :busy="Boolean(settingsRoomActionBusyKey)" :error="settingsFeedback?.state === 'error' ? settingsFeedback.message : null" @close="pendingRoomDeletion = null" @confirm="confirmRoomDeletion" @archived="finishRoomArchive" @restored="app.refreshAccountRooms()" />
    <DesktopDeviceAuthDialog
      :open="authDialogOpen"
      :auth-status="authStatus"
      :busy="authBusy"
      :feedback="authFeedback"
      @close="authDialogOpen = false"
      @start-auth="startAuthFlow"
      @open-verification="openVerification"
      @poll-auth="pollAuthFlow"
    />

    <div
      class="desktop-action-toasts"
      role="status"
      :aria-live="actionToasts.some((toast) => toast.state === 'error') ? 'assertive' : 'polite'"
      data-testid="desktop-action-toasts"
    >
      <button
        v-for="toast in actionToasts"
        :key="toast.id"
        type="button"
        class="desktop-action-toast"
        :data-state="toast.state"
        @click="dismissActionToast(toast.id)"
      >
        {{ toast.message }}
      </button>
    </div>
  </main>

  <Transition name="new-room-modal">
    <DesktopNewRoomModal
      v-if="newRoomModalOpen"
      :style="roomTheme.css.value"
      v-model:join-code="newRoomJoinCode"
      v-model:room-name="newRoomName"
      v-model:storage="newRoomStorage"
      v-model:company="newRoomCompany"
      :companies="newRoomCompanies"
      :step="newRoomStep"
      :busy="newRoomBusy"
      :can-dismiss="newRoomCanDismiss"
      :active-action="newRoomActiveAction"
      :feedback="newRoomFeedback"
      :feedback-state="newRoomFeedbackState"
      v-model:project-path="newRoomProjectPath"
      v-model:project-name="newRoomProjectName"
      v-model:project-parent="newRoomProjectParent"
      :project-creation-error="newRoomProjectCreationError"
      :project-selection="newRoomProjectSelection"
      :project-path-error="newRoomProjectPathError"
      :recent-project-folders="newRoomRecentProjectFolders"
      :status-message="newRoomStatusMessage"
      :join-error="newRoomJoinError"
      :can-submit-join="canSubmitJoin"
      :can-submit-standalone="canSubmitStandalone"
      @back="backFromSubstep"
      @choose-join="chooseJoinIntent"
      @choose-project="chooseProjectIntent"
      @choose-new-project="chooseNewProjectIntent"
      @remove-project="removeProject"
      @close="closeNewRoomModal"
      @confirm-project="confirmProjectRoomFromModal"
      @create-standalone="createStandaloneRoom"
      @create-project="createProjectRoomFromModal"
      @pick-project-parent="pickNewProjectParent"
      @open-project="openProjectRoomFromModal"
      @open-project-path="openProjectRoomFromPath"
      @join="joinRoomCodeFromModal"
      @retry="retryLastAction"
    />
  </Transition>

  <WhatsNewSheet
    :open="whatsNew.sheetOpen.value"
    :releases="whatsNew.sheetReleases.value"
    :previous-version="whatsNew.sheetFrom.value"
    @close="whatsNew.close"
    @action="followWhatsNewAction"
    @open-release-notes="openReleaseNotes"
  />
</template>

<script setup lang="ts">
import { roomUnread } from "./composables/roomUnread";
import PrivateMessages from "../../../../shared/ui/PrivateMessages.vue";
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch, watchEffect } from "vue";
import { roomThemeId, type RoomCompanyAppearance } from "../../../../shared/room-themes.mjs";
import { provideRoomTheme } from "../../../../shared/ui/room-theme";
import { useKeyWhileShown } from "./composables/useKeyWhileShown";
import { prepareFirstRoomFlight } from "./composables/first-run-room-motion";
import DesktopSidebar from "./components/desktop/sidebar/DesktopSidebar.vue";
import SidebarFocusRoomConclusionDialog from "./components/desktop/sidebar/SidebarFocusRoomConclusionDialog.vue";
import SidebarRoomBatchActionDialog from "./components/desktop/sidebar/SidebarRoomBatchActionDialog.vue";
import DesktopTopbar from "./components/desktop/content/DesktopTopbar.vue";
import DesktopRoomShell from "./components/desktop/content/DesktopRoomShell.vue";
import DesktopNewRoomModal from "./components/desktop/content/DesktopNewRoomModal.vue";
import CompanyHome from "./components/desktop/content/CompanyHome.vue";
import AskAgentDialog from "./components/desktop/content/asks/AskAgentDialog.vue";
import GiveAgentDialog from "./components/desktop/content/asks/GiveAgentDialog.vue";
import { useAppAgentAsks } from "./composables/app/useAppAgentAsks";
import { useAppLegacyResetNotice } from "./composables/app/useAppLegacyResetNotice";
import { supervisedAgentsSupported } from "./domain/supervised-agents-support";
import RoomDeletionDialog from "./components/desktop/content/RoomDeletionDialog.vue";
import DesktopDeviceAuthDialog from "./components/desktop/content/DesktopDeviceAuthDialog.vue";
import DesktopAppAgent from "./components/desktop/app-agent/DesktopAppAgent.vue";
import AuthOnboardingView from "./components/desktop/content/AuthOnboardingView.vue";
import FirstLoadVeil from "./components/desktop/content/FirstLoadVeil.vue";
import HistoryArrows from "./components/desktop/controls/HistoryArrows.vue";
import { provideRoomLoaderHandOff } from "./components/desktop/content/room-loader-handoff";
import { isMembershipRefusal } from "./components/desktop/content/auth-onboarding";
import DesktopSignedOutView from "./components/desktop/content/DesktopSignedOutView.vue";
import SettingsView from "./components/desktop/content/SettingsView.vue";
import CompanyInviteDialog from "./components/desktop/company/CompanyInviteDialog.vue";
import OnboardingFlow from "./components/desktop/onboarding/OnboardingFlow.vue";
import { useFilmGrainBehind } from "./components/desktop/onboarding/useFilmGrain";
import { useAppAppearance } from "./composables/useAppAppearance";
import { useRootStyle } from "./composables/useRootStyle";
import { useEntryHistory } from "./composables/useEntryHistory";
import { flattenSidebarRoomEntries } from "./domain/sidebar-room-selection";
import FirstRunSplashView from "./components/desktop/setup/FirstRunSplashView.vue";
import { settingsEntry } from "./domain/desktop-navigation";
import InboxView from "./components/desktop/content/InboxView.vue";
import MyWorkView from "./components/desktop/content/MyWorkView.vue";
import { desktopIpc } from "./ipc/index.js";
import type { AppContext } from "./composables/app/context";
import { useAppState } from "./composables/app/useAppState";
import { useAppInboxActions, useAppInboxState, useAppRoomAttention } from "./composables/app/useAppInbox";
import { useAppRentalActions, useAppRentalEvents } from "./composables/app/useAppRentals";
import { useAppSettingsPaneWatcher, useAppSidebarLayout } from "./composables/app/useAppSidebarLayout";
import { useAppProjectRepo, useAppProjectRepoWatchers } from "./composables/app/useAppProjectRepo";
import { useAppSidebarMessages, useAppAccountActivityFeed, useAppReadMarkers, useAppHistoryWatchers } from "./composables/app/useAppSidebarMessages";
import { useAppSidebarSelection, useAppSidebarEntries } from "./composables/app/useAppSidebarSelection";
import { useAppFocusRoomConclusion } from "./composables/app/useAppFocusRoomConclusion";
import { useAppSessionActions, useAppAccountScope, useAppAuthFlow, useAppAccountSwitch, useAppAuthWatchers } from "./composables/app/useAppSession";
import { useAppSettingsActions, useAppSetupOnboarding } from "./composables/app/useAppSettings";
import { useAppArchivedRooms, useAppArchivedRoomWatcher } from "./composables/app/useAppArchivedRooms";
import { useAppRoomShellActions, useAppChatScrollWatchers } from "./composables/app/useAppRoomShell";
import { useAppNavigation, useAppRoomContext, useAppSelectionWatchers } from "./composables/app/useAppNavigation";
import { useAppRoomData, useAppRoomManagement, useAppRoomStreamWatchers } from "./composables/app/useAppRoomData";
import { useAppLifecycle } from "./composables/app/useAppLifecycle";
import { useAppJoinRequestAlerts } from "./composables/app/useAppJoinRequestAlerts";
import { useAppConversationAlerts } from "./composables/app/useAppConversationAlerts";
import { useAppMessageNotifications } from "./composables/app/useAppMessageNotifications";
import { useAppCompany, useAppCompanyNavigation } from "./composables/app/useAppCompany";
import { bundledReleases, useWhatsNew } from "./composables/app/useWhatsNew";
import WhatsNewSheet from "./components/desktop/whats-new/WhatsNewSheet.vue";
import { parseFeedReleaseNotes, type WhatsNewTarget } from "./domain/whats-new";
import { normalizeRoomIdentifier } from "./domain/sidebar-rooms";
import { markFirstRoomTour } from "./domain/first-room-tour";

const RentMarketplaceView = defineAsyncComponent(
  () => import("./components/desktop/content/RentMarketplaceView.vue"),
);

// App.vue holds the template and this wiring. The context fills in the original
// order: state, then the function composables (only function definitions, like
// the hoisted declarations they came from), then each watcher and composable
// slice exactly where its code used to run.
const app = {} as AppContext;
const {
  projectBindings, loading, appInfo, updateStatus, workers, rootRoomSnapshot, selectedSnapshot, authStatus,
  authDialogOpen, sidebarMinWidth, sidebarMaxWidth, selectedRootRoomIdentifier,
  newRoomRecentProjectFolders, sidebarWidth, sidebarRevealRequest, isSidebarResizing,
  accountRooms, settingsAccountRooms, rentalRequestCount, inboxRentals, inboxRentalError, messagesUnread,
  openConversationId, openConversationNonce, inboxSection, attentionIntent, rentMarketplaceRole,
  openAddAgentAfterRepoPick, notificationRevealMessageId, notificationRevealNonce, roomSettingsSectionRequest,
  chatStorageSettings, chatStorageAvailable, chatStorageBusy, chatStorageFeedback,
  appAgentSettingsStatus, appAgentActions, appAgentBusy, appAgentResult, appAgentFeedback,
  selectedMcpTargetIds, mcpInstallBusy, mcpInstallFeedback, mcpWizardStep, firstRunStage,
  sidebarFocusRoomConclusionTarget, sidebarFocusRoomConclusionReturnFocusId,
  sidebarFocusRoomConclusionError, sidebarSelectionActive, sidebarSelectedEntryIds,
  sidebarBatchActionBusy, sidebarBatchDialogAction, sidebarBatchDialogTargets,
  sidebarBatchDialogError,
} = Object.assign(app, useAppState());
const {
  company, companyStep, companyInvite, pendingCompanyInvite, chooseOnboardingCompany, completeCompanyInvite, copyCompanyLink,
} = Object.assign(app, useAppCompany(app));
const {
  openMessages, openMessagesWithPerson, openNeedsYouRoom, openNeedsYou, refreshInbox,
  openMyWork, openMyWorkCard, openMyWorkThread,
} = Object.assign(app, useAppInboxActions(app));
const {
  openRentMarketplace, openRentalRequestInbox,
} = Object.assign(app, useAppRentalActions(app));
const {
  isSettingsSurface, showSidebarResizeHandle, desktopShellStyle, cycleSidebar,
  settingsPaneForActiveEntry, openSettingsSurface, openUpdatesSurface, openStylingSurface, startSidebarResize,
  handleSidebarResizeKeydown, setAllProjectsCollapsed, handleSidebarParentRoomReorder,
  handleSidebarChildRoomReorder, handleSidebarFocusRoomCreated,
} = Object.assign(app, useAppSidebarLayout(app));
const {
  openWorkspaceGitRoom, connectActiveRoomProject, disconnectProject, openWorktreeForAgent,
} = Object.assign(app, useAppProjectRepo(app));
const {
  latestMessageIdForEntry, markRoomEntryRead,
} = Object.assign(app, useAppSidebarMessages(app));
const {
  handleSidebarEntrySelected, startSidebarRoomSelection, cancelSidebarRoomSelection,
  toggleSidebarRoomSelection, setSidebarRoomSelection, openFocusRoomFromRoomsTab,
  handleSidebarBatchAction, closeSidebarBatchDialog, confirmSidebarBatchAction,
  handleSidebarBatchDialogAfterLeave,
} = Object.assign(app, useAppSidebarSelection(app));
const {
  handleRoomDetailsFocusRoomConcluded, sidebarFocusRoomConclusionBusy,
  openSidebarFocusRoomConclusion, openRoomDetailsFocusRoomConclusion,
  closeSidebarFocusRoomConclusion, submitSidebarFocusRoomConclusion,
  handleSidebarFocusRoomConclusionAfterLeave,
} = Object.assign(app, useAppFocusRoomConclusion(app));
const {
  startSignedOutAuthFlow, openAccountAuthFlow, startFirstRunRoomAuth,
} = Object.assign(app, useAppSessionActions(app));
const {
  saveAppAgentSettings, refreshSettingsSurface, checkDesktopUpdate, installDesktopUpdate, cancelDesktopUpdateInstall,
  openAppAgentSettings, runAppAgent, setChatStorageMode, syncLocalChat,
} = Object.assign(app, useAppSettingsActions(app));

// What's new after an update, the notes of a downloaded update, and where
// the notes' links lead.
const whatsNew = useWhatsNew(updateStatus);
const upcomingRelease = computed(() =>
  parseFeedReleaseNotes(updateStatus.value?.releaseNotes, updateStatus.value?.availableVersion));
function followWhatsNewAction(target: WhatsNewTarget): void {
  whatsNew.close();
  if (target === "my-work") openMyWork();
  else if (target === "settings:updates") openUpdatesSurface();
  else if (target === "settings:styling") openStylingSurface();
}
function openReleaseNotes(version: string): void {
  if (!version) return;
  void desktopIpc.app.openExternalUrl(`https://github.com/BrosInCode/letagents/releases/tag/desktop-v${version}`);
}
const {
  openServiceAgent, openRoomFromAppAgent,
} = Object.assign(app, useAppArchivedRooms(app));
const {
  handleOwnMessageSent, handleRoomShellRefresh, handleRoomMessageRevealUnavailable,
  rememberChatScrollPosition, chatScrollPositionForRoom,
} = Object.assign(app, useAppRoomShellActions(app));

Object.assign(app, useAppAccountScope(app));

const { accountActivity } = Object.assign(app, useAppAccountActivityFeed(app));

const {
  needsYouData, needsYouLoading, needsYouError, mergeInboxThreads, agentAttentionItems,
  inboxJoinRequests, inboxStorageKey, inboxRooms, chooseInboxRooms,
} = Object.assign(app, useAppInboxState(app));

const {
  activeEntry, collapsedProjects, currentParentRoom, pinnedCollapsed, roomsCollapsed,
  returnFromSettings, selectedAccess, selectedFocusRooms, selectedNeedsAccess,
  selectedRoomIdentifier, selectedRoomInfo, sidebarMode, toggleProject, togglePinnedCollapsed,
  toggleRoomsCollapsed,
} = Object.assign(app, useAppNavigation(app));

const {
  roomAttention, inboxUnreadCount,
} = Object.assign(app, useAppRoomAttention(app));

Object.assign(app, useAppJoinRequestAlerts(app));
const { alertForIncomingConversation } = Object.assign(app, useAppConversationAlerts(app));
Object.assign(app, useAppMessageNotifications(app));
// The settings-section request belongs to one room; another room ignores it.
function roomSettingsSectionRequestFor(roomIdentifier: string) {
  const request = roomSettingsSectionRequest.value;
  return request && normalizeRoomIdentifier(request.roomIdentifier) === normalizeRoomIdentifier(roomIdentifier) ? request : null;
}

const {
  actionToasts, dismissActionToast, selectedRoomWithProjectContext,
  selectedGitRoomMatchesActiveRepo, selectedRoomProjectRootPath, selectedRoomIsProject,
} = Object.assign(app, useAppRoomContext(app));

Object.assign(app, useAppReadMarkers(app));

const {
  sidebarProjectEntries, selectedRoomRenderKey, selectedRoomStorage,
} = Object.assign(app, useAppSidebarEntries(app));

const {
  showCompanyHome, companyHomeState, chooseSidebarCompany, openCompanyRoom, runCompanyInviteAction,
} = Object.assign(app, useAppCompanyNavigation(app));

Object.assign(app, useAppRentalEvents(app));

Object.assign(app, useAppHistoryWatchers(app));

const {
  roomAgentWork, roomAgentWorkStatus, roomAgentWorkTruncated, handleRoomRenamed, refresh,
  repoStatusValue, selectedSnapshotLoading, upsertSelectedTask, authSnapshotPending,
  handleContentDeleted, setRoomActivityHistoryVisible,
} = Object.assign(app, useAppRoomData(app));

const {
  authBusy, authFeedback, cancelAuthFlow, openVerification, pollAuthFlow, signOut, startAuthFlow,
} = Object.assign(app, useAppAuthFlow(app));

const {
  showSignedOutGate,
} = Object.assign(app, useAppAccountSwitch(app));

const {
  backFromSubstep, canSubmitJoin, canSubmitStandalone, chooseJoinIntent, chooseProjectIntent,
  chooseNewProjectIntent, closeNewRoomModal, confirmProjectRoomFromModal,
  createStandaloneRoom, createProjectRoomFromModal,
  joinRoomCodeFromModal, newRoomActiveAction, newRoomBusy, newRoomCanDismiss, newRoomFeedback,
  newRoomFeedbackState, newRoomJoinCode, newRoomJoinError, newRoomModalOpen, newRoomName,
  newRoomProjectPath, newRoomProjectName, newRoomProjectParent, newRoomProjectCreationError,
  newRoomProjectPathError, newRoomProjectSelection, newRoomStatusMessage, newRoomStep,
  newRoomStorage, newRoomCompany, newRoomCompanies, removeProject, openProjectRoomFromModal, openProjectRoomFromPath,
  pickNewProjectParent, retryLastAction, selectNewRoomEntry,
  archiveSidebarFocusRoom, archiveSidebarRoom, deleteAccountRoom, pendingRoomDeletion, confirmRoomDeletion, finishRoomArchive, leaveAccountRoom,
  openAccountRoomFromSettings, renameSidebarRoom, restoreAccountRoom, settingsFeedback,
  settingsRoomActionBusyKey, toggleAccountRoomPin, togglePinSidebarRoom,
} = Object.assign(app, useAppRoomManagement(app));

const {
  clearMcpTargetSelection, completeMcpOnboarding, continueMcpOnboarding,
  continueToRoomConfirmation, finishFirstRunOnboarding, firstRunFinished,
  firstRunRoomSelected, firstRunFeedback, goBackFirstRun, goBackMcpOnboarding,
  installSelectedMcpTargets, joinRoomCode, selectAllMcpTargets, selectMcpTarget,
  setupApiAvailable, showFirstRunGate, showFirstRunSplash, visibleMcpInstallState,
  startFirstRunSetup,
} = Object.assign(app, useAppSetupOnboarding(app));

Object.assign(app, useAppChatScrollWatchers(app));

Object.assign(app, useAppSelectionWatchers(app));

useAppSettingsPaneWatcher(app);

Object.assign(app, useAppProjectRepoWatchers(app));

Object.assign(app, useAppArchivedRoomWatcher(app));

Object.assign(app, useAppRoomStreamWatchers(app));

Object.assign(app, useAppAuthWatchers(app));

Object.assign(app, useAppLifecycle(app));

// Signed in from the signed-out screen: it keeps the window until its ink lets go
// (it says when with `continue`), and never longer than 3 s.
const signedOutHold = ref(false);
let signedOutHoldLimit = 0;
function releaseSignedOutGate() {
  window.clearTimeout(signedOutHoldLimit);
  signedOutHold.value = false;
}
watch(showSignedOutGate, (gate, was) => {
  if (gate) { releaseSignedOutGate(); return; }
  if (!was || showFirstRunSplash.value || showFirstRunGate.value) return;
  signedOutHold.value = true;
  window.clearTimeout(signedOutHoldLimit);
  signedOutHoldLimit = window.setTimeout(releaseSignedOutGate, 3_000);
}, { flush: "sync" });

const { askAgentOpen, giveAgentToken } = useAppAgentAsks();
const { legacyStateResetMessage, dismissLegacyStateResetNotice } = useAppLegacyResetNotice(
  computed(() => !showFirstRunSplash.value && !showFirstRunGate.value && !showSignedOutGate.value && supervisedAgentsSupported.value),
);

const themeAccountKey = computed(() => authStatus.value?.authenticated && authStatus.value.account
  ? `${authStatus.value.apiUrl}:${authStatus.value.account.id}` : null);
const selectedRoomAppearance = computed(() => selectedSnapshot.value?.room?.companyAppearance);
watch(selectedRoomAppearance, company.rememberRoomAppearance);
const roomCompany = computed<RoomCompanyAppearance | null>(() => {
  if (!themeAccountKey.value) return null;
  const selectedCompany = company.activeId.value ? company.selected.value : null;
  const selectedCompanyAppearance = selectedCompany ? company.resolveRoomAppearance({
    id: selectedCompany.github_org_id,
    name: selectedCompany.login,
    theme: roomThemeId(selectedCompany.theme_id),
    themeRevision: selectedCompany.theme_revision,
  }) : null;
  const roomAppearance = selectedRoomAppearance.value;
  if (showFirstRunGate.value || activeEntry.value.type !== "room" || showCompanyHome.value) {
    if (selectedCompanyAppearance) return selectedCompanyAppearance;
    if (showFirstRunGate.value) return null;
  }
  if (!roomAppearance) {
    const identifier = normalizeRoomIdentifier(selectedSnapshot.value?.room?.identifier);
    const listed = identifier && company.rooms.value.some(room => normalizeRoomIdentifier(room.room_id) === identifier);
    return listed ? selectedCompanyAppearance : null;
  }
  return company.resolveRoomAppearance(roomAppearance);
});
const roomTheme = provideRoomTheme(themeAccountKey, roomCompany);
// Menus and dialogs moved to <body> follow the theme too.
useRootStyle(() => roomTheme.css.value);
// Demo: the onboarding film grain as the app background.
const appGrain = useFilmGrainBehind();
useAppAppearance(appGrain);
// An older API does not return a revision or expose the company theme write route.
const canSetCompanyTheme = computed(() => company.organizations.value.some(org =>
  org.github_org_id === roomCompany.value?.id && org.setup && org.role === "owner"
  && typeof org.theme_revision === "number" && Number.isSafeInteger(org.theme_revision) && org.theme_revision >= 0));

const firstRunRoomChoices = computed(() => company.activeId.value ? company.rooms.value : accountRooms.value.map(room => ({
  room_id: room.roomIdentifier,
  display_name: room.displayName,
  kind: room.gitRoom ? "repo" as const : "room" as const,
  full_name: room.gitRoom?.repository.fullName ?? null,
  local: room.source === "local",
  visibility: null,
})));

/** The new onboarding's company choice: join (or set up) the company, and finish a company link. */
async function chooseCompanyForOnboarding(id: string): Promise<boolean> {
  const invite = pendingCompanyInvite.value;
  if (!(await company.choose(id))) return false;
  if (invite === id) await completeCompanyInvite(invite);
  return true;
}

function openOnboardingCompanyStep() {
  firstRunStage.value = "organization";
  void app.refreshAccountRooms();
}

const roomArrival = ref<"waiting" | "moving" | null>(null);

const usedRoomFlight = ref(false);
const arrivalSidebarEdge = ref("0px");

/** Why setup could not close, in the words setup left, else a plain fallback. */
const onboardingExitError = (fallback: string) => firstRunFeedback.value || fallback;

/** Skip: close setup without a first room. Null once it closed, else why not. */
async function finishOnboardingWithoutRoom(): Promise<string | null> {
  await finishFirstRunOnboarding();
  return !showFirstRunGate.value ? null : onboardingExitError("Couldn’t close setup. Try again.");
}

/** Open the room setup made and close onboarding. Null once it opened, else why not. */
async function openOnboardingRoom(id: string, icon?: HTMLElement): Promise<string | null> {
  const flight = prepareFirstRoomFlight(icon, edge => {
    arrivalSidebarEdge.value = `${edge}px`;
    roomArrival.value = "moving";
  });
  const clearArrival = () => {
    roomArrival.value = null;
    flight?.dispose();
  };
  usedRoomFlight.value = Boolean(flight);
  if (flight) roomArrival.value = "waiting";
  try {
    const snapshot = await joinRoomCode(id);
    if (!snapshot || (snapshot.access.status !== "ready" && !isMembershipRefusal(snapshot.access.status))) {
      return onboardingExitError("Couldn’t open your Welcome room. Try again.");
    }
    // Only a room that opened gets the tour; the room shell mounts after setup closes below.
    markFirstRoomTour(id);
    const openedEntryId = activeEntry.value.id;
    const openedRoomId = normalizeRoomIdentifier(snapshot.roomIdentifier);
    await finishFirstRunOnboarding(snapshot, flight && {
      animateArrival: () => flight.fly(() => {
        const entry = activeEntry.value;
        if (entry.type !== "room") return null;
        return entry.id === openedEntryId || normalizeRoomIdentifier(entry.roomIdentifier) === openedRoomId
          ? entry.id : null;
      }).finally(clearArrival),
    });
    return !showFirstRunGate.value ? null : onboardingExitError("Couldn’t close setup. Try again.");
  } finally {
    clearArrival();
  }
}

function openOnboardingNewRoom(mode: "create" | "join" | "project") {
  selectNewRoomEntry();
  if (mode === "join") chooseJoinIntent();
  if (mode === "project") chooseProjectIntent();
}

const roomShellShown = computed(() =>
  !showCompanyHome.value && activeEntry.value.type === "room" && !selectedNeedsAccess.value);
const roomShellKeepAliveKey = useKeyWhileShown(roomShellShown, selectedRoomRenderKey);
const roomLoaderHandOff = provideRoomLoaderHandOff(() => roomShellShown.value);
// Back and forward through the places opened in this window (the sidebar's ‹ ›, ⌘[ and ⌘]).
useEntryHistory({
  activeEntry,
  // The restored room replaces a placeholder at start-up; that is no step back.
  recording: () => firstLoadDone.value,
  open: handleSidebarEntrySelected,
  // A room that was left or deleted is skipped; other places always exist.
  resolve: (entry) => entry.type !== "room" ? entry
    : flattenSidebarRoomEntries(app.projectEntries.value).find((room) => room.id === entry.id)
      ?? (entry.id === currentParentRoom.value.id ? currentParentRoom.value : null),
});
// The first load shows only the ink (FirstLoadVeil) until the room arrives, or
// until it is answered otherwise (an error, a sign-in step, another page).
const firstLoadDone = ref(false);
// Not during the onboarding's flight into the first room: it shows its own arrival.
const firstLoadVeil = computed(() => !firstLoadDone.value && !roomArrival.value);
// Sign-in and onboarding are answers too: the veil gives way to their screens.
watchEffect(() => {
  if (!firstLoadDone.value && !showFirstRunSplash.value && (showFirstRunGate.value || showSignedOutGate.value)) firstLoadDone.value = true;
});
// A very slow start (a cold Git read outside every timeout) must not keep the
// whole window covered: after 8 s the app shows with its own room loader.
// The limit starts when the splash ends, so a slow splash never shows its plain mark.
let firstLoadVeilLimit = 0;
watch(showFirstRunSplash, (splash) => {
  if (splash || firstLoadDone.value || firstLoadVeilLimit) return;
  firstLoadVeilLimit = window.setTimeout(() => { firstLoadDone.value = true; }, 8_000);
}, { immediate: true });
watch(firstLoadDone, (done) => { if (done) window.clearTimeout(firstLoadVeilLimit); });
onBeforeUnmount(() => window.clearTimeout(firstLoadVeilLimit));
// App's setup runs before the startup load begins: "nothing loading" counts as
// done only once a load has been seen.
let firstLoadSeen = false;
watchEffect(() => {
  if (firstLoadDone.value) return;
  const busy = loading.value || authSnapshotPending.value;
  if (busy) firstLoadSeen = true;
  if (roomShellShown.value || (firstLoadSeen && !busy)) firstLoadDone.value = true;
});
</script>
