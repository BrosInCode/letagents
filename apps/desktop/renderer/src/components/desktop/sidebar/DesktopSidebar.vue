<template>
  <aside
    ref="sidebarElement"
    class="app-sidebar"
    :data-zen="zenMode"
    :data-selection-active="selectionActive"
    data-testid="desktop-sidebar"
    @keydown.esc="handleSidebarEscape"
    @wheel.passive="endStartupReveal"
    @pointerdown="endStartupReveal"
    @keydown="endStartupReveal"
    @dragover="clearSidebarDropTarget"
    @drop.prevent="cancelSidebarDrag"
  >
    <p id="sidebar-room-reorder-instructions" class="sr-only">
      Drag rooms to reorder them. Press {{ reorderModifierLabel }} plus Up or Down Arrow to move the focused room.
    </p>
    <p class="sr-only" role="status" aria-live="polite">{{ reorderAnnouncement }}</p>
    <div class="sidebar-topbar">
      <span class="sidebar-wordmark">letagents.</span>
      <div class="sidebar-topbar-actions">
        <HistoryArrows />
        <button class="sidebar-search-button" type="button" aria-label="Find a room" aria-haspopup="dialog"
          :aria-expanded="switcherOpen" :title="`Find a room (${switchShortcutLabel})`"
          :aria-keyshortcuts="switchAriaKeyShortcuts" data-testid="sidebar-search-button" @click="openRoomSwitcher">
          <Search aria-hidden="true" />
        </button>
        <button class="sidebar-topbar-action sidebar-inbox-button" type="button" data-testid="sidebar-inbox"
          :data-active="activeEntry.type === 'inbox'" :aria-label="inboxUnreadCount ? `Inbox, ${inboxUnreadCount} unread items` : 'Inbox'"
          title="Inbox" @click="$emit('open-needs-you')">
          <Inbox aria-hidden="true" />
          <span v-if="inboxUnreadCount" class="sidebar-inbox-count">{{ inboxUnreadCount > 99 ? '99+' : inboxUnreadCount }}</span>
        </button>
        <button class="sidebar-collapse-button" type="button" aria-label="Hide sidebar" title="Hide sidebar"
          data-testid="sidebar-cycle-button" @click="$emit('cycle-sidebar')"><PanelLeftClose aria-hidden="true" /></button>
      </div>
    </div>

    <div class="sidebar-navigation" @contextmenu.prevent="openBackgroundContextMenu">
      <div class="sidebar-actions">
        <button
          class="sidebar-cta"
          type="button"
          data-testid="sidebar-new-room"
          @click="$emit('new-room')"
        >
          <span class="cta-plus" aria-hidden="true">
            <Plus />
          </span>
          <span>New room</span>
        </button>
        <button class="sidebar-cta sidebar-nav-link" type="button" :data-active="activeEntry.type === 'my-work'" data-testid="sidebar-my-work" @click="$emit('open-my-work')">
          <span class="cta-plus" aria-hidden="true"><ListTodo /></span><span>My work</span>
        </button>
        <button class="sidebar-cta sidebar-nav-link" type="button" :data-active="activeEntry.type === 'messages'" data-testid="sidebar-messages" @click="$emit('open-messages')">
          <span class="cta-plus" aria-hidden="true"><MessageSquare /></span><span>Messages</span><span v-if="messagesUnread" class="sidebar-nav-count" :aria-label="`${messagesUnread} unread messages`">{{ messagesUnread > 99 ? '99+' : messagesUnread }}</span>
        </button>
      </div>

      <div class="sidebar-room-sections" ref="roomSectionsElement" :data-dock-edge="activeRoomDock.edge.value ?? undefined">
      <section v-if="pinnedProjectEntries.length" class="sidebar-pinned-section" data-testid="sidebar-section-pinned">
        <button
          class="sidebar-section-header pinned-section-header"
          type="button"
          :aria-expanded="!pinnedCollapsed"
          aria-controls="sidebar-pinned-rooms"
          :data-collapsed="pinnedCollapsed"
          data-testid="sidebar-pinned-heading"
          @click="$emit('toggle-pinned-collapsed')"
        >
          <span class="sidebar-heading">Pinned</span>
          <span class="sidebar-section-meta">
            <span class="sidebar-section-arrow" :data-collapsed="pinnedCollapsed" aria-hidden="true">
              <ChevronRight />
            </span>
          </span>
        </button>
        <Transition name="sidebar-pinned-reveal">
          <SidebarRoomOrderList
            v-if="!pinnedCollapsed"
            id="sidebar-pinned-rooms"
            name="sidebar-room-order"
            tag="div"
            class="pinned-list"
            :row-layout="projectRowLayout"
          >
          <article
            v-for="project in pinnedProjectEntries"
            :key="project.id"
            class="project-group pinned-project-group"
            :data-dragging="isParentDragging(project.id)"
            :data-drop-position="parentDropPosition(project.id)"
            :data-testid="`pinned-room-group-${project.id}`"
          >
            <div class="sidebar-project-row-shell">
              <button
                class="pinned-room"
                :aria-current="isSelectableRoom(project.parent) && activeEntry.id === project.parent.id ? 'page' : undefined"
                :data-active="isSelectableRoom(project.parent) && activeEntry.id === project.parent.id"
                :data-holds-active="activeProject?.id === project.id"
                :data-unread="project.parent.hasUnread"
                :data-selected="isEntrySelected(project.parent)"
                :data-sidebar-entry-id="project.parent.id"
                :aria-pressed="selectionActive && isSidebarRoomSelectable(project.parent) ? isEntrySelected(project.parent) : undefined"
                :aria-describedby="parentReorderEnabled ? 'sidebar-room-reorder-instructions' : undefined"
                :aria-keyshortcuts="parentReorderEnabled ? 'Alt+ArrowUp Alt+ArrowDown' : undefined"
                :draggable="parentReorderEnabled"
                type="button"
                :data-testid="`pinned-room-${project.parent.id}`"
                :title="sidebarProjectDetails(project)"
                @click="handleProjectActivation($event, project)"
                @contextmenu.prevent.stop="openRoomContextMenu($event, project.parent, project.id)"
                @dragstart="startParentDrag($event, project)"
                @dragover.stop="handleParentDragOver($event, project)"
                @drop.stop="dropParentRoom($event, project)"
                @dragend="finishSidebarDrag"
                @keydown="handleParentReorderKeydown($event, project)"
              >
                <span
                  v-if="selectionActive && isSidebarRoomSelectable(project.parent)"
                  class="sidebar-selection-indicator"
                  :data-selected="isEntrySelected(project.parent)"
                  aria-hidden="true"
                >
                  <Check v-if="isEntrySelected(project.parent)" />
                </span>
                <span v-else class="pin-mark" aria-hidden="true">
                  <FolderOpen v-if="activeProject?.id === project.id" /><Folder v-else />
                </span>
                <span class="pinned-main">
                  <span class="room-title-line">
                    <span class="pinned-title">{{ project.roomName }}</span>
                    <RoomMutedIcon :room-identifier="project.parent.roomIdentifier" />
                    <SidebarRoomActivity :activity="sidebarGroupActivity(project, projectIsCollapsed(project.id))" />
                    <RoomUnreadBadge v-bind="projectUnreadBadge(project)" />
                  </span>
                </span>
              </button>
              <button
                v-if="projectChildRooms(project).length"
                class="project-toggle"
                :data-collapsed="projectIsCollapsed(project.id)"
                type="button"
                :aria-label="`${projectIsCollapsed(project.id) ? 'Expand' : 'Collapse'} ${project.roomName}`"
                :aria-controls="projectChildListId(project.id)"
                :aria-expanded="!projectIsCollapsed(project.id)"
                :data-testid="`pinned-room-group-toggle-${project.id}`"
                @click="toggleProject(project.id)"
                @contextmenu.prevent.stop="openRoomContextMenu($event, project.parent, project.id)"
              >
                <ChevronRight aria-hidden="true" />
              </button>
            </div>

            <Transition name="sidebar-reveal">
              <SidebarRoomOrderList
                v-if="!projectIsCollapsed(project.id) && (projectChildRooms(project).length || focusRoomDraftFor(project))"
                :id="projectChildListId(project.id)"
                name="sidebar-room-order"
                tag="div"
                class="project-room-list"
                :instant-leave="Boolean(focusRoomDraftFor(project))"
                :fade-enter="focusRoomDraft.closedProjectId.value === project.id"
              >
                <SidebarFocusRoomDraft
                  v-if="focusRoomDraftFor(project)"
                  :key="`focus-room-draft:${project.id}:${focusRoomDraftFor(project)!.sequence}`"
                  :draft="focusRoomDraftFor(project)!"
                  :parent-title="project.roomName"
                  data-instant-leave="true"
                  @update:name="focusRoomDraft.setName"
                  @submit="focusRoomDraft.submit"
                  @cancel="focusRoomDraft.cancel"
                  @escape="escapeFocusRoomDraft"
                />
                <SidebarChildRoom
                  v-for="childRoom in visibleProjectChildRooms(project)"
                  :key="childRoom.id"
                  :entry="childRoom"
                  :active="activeEntry.id === childRoom.id"
                  :selected="isEntrySelected(childRoom)"
                  :selectable="selectionActive && isSidebarRoomSelectable(childRoom)"
                  :reorder-enabled="roomReorderEnabled"
                  :data-dragging="isChildDragging(project.id, childRoom.id)"
                  :data-drop-position="childDropPosition(project.id, childRoom.id)"
                  :data-testid="`pinned-child-room-${childRoom.id}`"
                  @click="handleEntryActivation($event, childRoom)"
                  @contextmenu.prevent.stop="openRoomContextMenu($event, childRoom)"
                  @dragstart="startChildDrag($event, project, childRoom)"
                  @dragover.stop="handleChildDragOver($event, project, childRoom)"
                  @drop.stop="dropChildRoom($event, project, childRoom)"
                  @dragend="finishSidebarDrag"
                  @keydown="handleChildReorderKeydown($event, project, childRoom)"
                />
                <button
                  v-if="hasProjectRoomOverflow(project)"
                  :key="`overflow:${project.id}`"
                  class="project-room-overflow-toggle"
                  :data-expanded="projectRoomListExpanded(project.id)"
                  :aria-expanded="projectRoomListExpanded(project.id)"
                  :aria-controls="projectChildListId(project.id)"
                  type="button"
                  @click="toggleProjectRoomOverflow(project.id)"
                >
                  <ChevronRight aria-hidden="true" />
                  <span>{{ projectRoomOverflowLabel(project) }}</span>
                  <RoomUnreadBadge v-bind="projectOverflowUnreadBadge(project)" />
                </button>
              </SidebarRoomOrderList>
            </Transition>
          </article>
          </SidebarRoomOrderList>
        </Transition>
      </section>

        <section
          class="sidebar-section"
          :data-empty="!roomProjectEntries.length"
          data-testid="sidebar-section-rooms"
        >
      <div v-if="zenMode" class="sidebar-zen-heading"><span>This project</span></div>
      <div v-else-if="companyMenuShown && company" class="sidebar-company-header" data-testid="sidebar-rooms-heading">
        <button
          class="sidebar-company-collapse"
          type="button"
          :aria-expanded="!roomsCollapsed"
          :aria-label="roomsCollapsed ? 'Show rooms' : 'Hide rooms'"
          :title="roomsCollapsed ? 'Show rooms' : 'Hide rooms'"
          :data-collapsed="roomsCollapsed"
          data-testid="sidebar-rooms-collapse"
          @click="$emit('toggle-rooms-collapsed')"
        >
          <span class="sidebar-section-arrow" :data-collapsed="roomsCollapsed" aria-hidden="true">
            <ChevronRight />
          </span>
        </button>
        <CompanyScopeMenu
          :state="company"
          :room-count="totalRoomCount"
          @choose="$emit('choose-company', $event)"
          @refresh="$emit('refresh-companies')"
          @open-github="$emit('open-company-github', $event)"
          @copy-link="$emit('copy-company-link')"
        />
      </div>
      <button
        v-else
        class="sidebar-section-header"
        type="button"
        :aria-expanded="!roomsCollapsed"
        :data-collapsed="roomsCollapsed"
        data-testid="sidebar-rooms-heading"
        @click="$emit('toggle-rooms-collapsed')"
      >
        <span class="sidebar-heading">Rooms</span>
        <span class="sidebar-section-meta">
          <span class="sidebar-section-arrow" :data-collapsed="roomsCollapsed" aria-hidden="true">
            <ChevronRight />
          </span>
        </span>
      </button>
      <Transition name="sidebar-reveal">
        <SidebarRoomOrderList
          v-if="zenMode || !roomsCollapsed"
          name="sidebar-room-order"
          tag="div"
          class="project-list"
          :row-layout="projectRowLayout"
        >
          <article
            v-for="project in roomProjectEntries"
            :key="project.id"
            class="project-group"
            :data-dragging="isParentDragging(project.id)"
            :data-drop-position="parentDropPosition(project.id)"
            :data-testid="`room-group-${project.id}`"
          >
            <div class="sidebar-project-row-shell">
              <button
                class="project-row"
                :aria-current="isSelectableRoom(project.parent) && activeEntry.id === project.parent.id ? 'page' : undefined"
                :data-active="isSelectableRoom(project.parent) && activeEntry.id === project.parent.id"
                :data-holds-active="activeProject?.id === project.id"
                :data-unread="project.parent.hasUnread"
                :data-selected="isEntrySelected(project.parent)"
                :data-sidebar-entry-id="project.parent.id"
                :aria-pressed="selectionActive && isSidebarRoomSelectable(project.parent) ? isEntrySelected(project.parent) : undefined"
                :aria-describedby="parentReorderEnabled ? 'sidebar-room-reorder-instructions' : undefined"
                :aria-keyshortcuts="parentReorderEnabled ? 'Alt+ArrowUp Alt+ArrowDown' : undefined"
                :draggable="parentReorderEnabled"
                type="button"
                :data-testid="`room-parent-${project.parent.id}`"
                :title="sidebarProjectDetails(project)"
                @click="handleProjectActivation($event, project)"
                @contextmenu.prevent.stop="openRoomContextMenu($event, project.parent, project.id)"
                @dragstart="startParentDrag($event, project)"
                @dragover.stop="handleParentDragOver($event, project)"
                @drop.stop="dropParentRoom($event, project)"
                @dragend="finishSidebarDrag"
                @keydown="handleParentReorderKeydown($event, project)"
              >
                <span class="project-row-main">
                  <span
                    v-if="selectionActive && isSidebarRoomSelectable(project.parent)"
                    class="sidebar-selection-indicator"
                    :data-selected="isEntrySelected(project.parent)"
                    aria-hidden="true"
                  >
                    <Check v-if="isEntrySelected(project.parent)" />
                  </span>
                  <span v-else class="project-icon" aria-hidden="true">
                    <FolderOpen v-if="activeProject?.id === project.id" /><Folder v-else />
                  </span>
                  <span class="project-copy">
                    <span class="room-title-line">
                      <span class="project-name">{{ project.roomName }}</span>
                      <RoomMutedIcon :room-identifier="project.parent.roomIdentifier" />
                      <SidebarRoomActivity :activity="sidebarGroupActivity(project, projectIsCollapsed(project.id))" />
                      <RoomUnreadBadge v-bind="projectUnreadBadge(project)" />
                    </span>
                  </span>
                </span>
              </button>
              <button
                v-if="projectChildRooms(project).length"
                class="project-toggle"
                :data-collapsed="projectIsCollapsed(project.id)"
                type="button"
                :aria-label="`${projectIsCollapsed(project.id) ? 'Expand' : 'Collapse'} ${project.roomName}`"
                :aria-controls="projectChildListId(project.id)"
                :aria-expanded="!projectIsCollapsed(project.id)"
                :data-testid="`room-group-toggle-${project.id}`"
                @click="toggleProject(project.id)"
                @contextmenu.prevent.stop="openRoomContextMenu($event, project.parent, project.id)"
              >
                <ChevronRight aria-hidden="true" />
              </button>
            </div>

            <Transition name="sidebar-reveal">
              <SidebarRoomOrderList
                v-if="!projectIsCollapsed(project.id) && (projectChildRooms(project).length || focusRoomDraftFor(project))"
                :id="projectChildListId(project.id)"
                name="sidebar-room-order"
                tag="div"
                class="project-room-list"
                :instant-leave="Boolean(focusRoomDraftFor(project))"
                :fade-enter="focusRoomDraft.closedProjectId.value === project.id"
              >
                <SidebarFocusRoomDraft
                  v-if="focusRoomDraftFor(project)"
                  :key="`focus-room-draft:${project.id}:${focusRoomDraftFor(project)!.sequence}`"
                  :draft="focusRoomDraftFor(project)!"
                  :parent-title="project.roomName"
                  data-instant-leave="true"
                  @update:name="focusRoomDraft.setName"
                  @submit="focusRoomDraft.submit"
                  @cancel="focusRoomDraft.cancel"
                  @escape="escapeFocusRoomDraft"
                />
                <SidebarChildRoom
                  v-for="childRoom in visibleProjectChildRooms(project)"
                  :key="childRoom.id"
                  :entry="childRoom"
                  :active="activeEntry.id === childRoom.id"
                  :selected="isEntrySelected(childRoom)"
                  :selectable="selectionActive && isSidebarRoomSelectable(childRoom)"
                  :reorder-enabled="roomReorderEnabled"
                  :data-dragging="isChildDragging(project.id, childRoom.id)"
                  :data-drop-position="childDropPosition(project.id, childRoom.id)"
                  :data-testid="`child-room-${childRoom.id}`"
                  @click="handleEntryActivation($event, childRoom)"
                  @contextmenu.prevent.stop="openRoomContextMenu($event, childRoom)"
                  @dragstart="startChildDrag($event, project, childRoom)"
                  @dragover.stop="handleChildDragOver($event, project, childRoom)"
                  @drop.stop="dropChildRoom($event, project, childRoom)"
                  @dragend="finishSidebarDrag"
                  @keydown="handleChildReorderKeydown($event, project, childRoom)"
                />
                <button
                  v-if="hasProjectRoomOverflow(project)"
                  :key="`overflow:${project.id}`"
                  class="project-room-overflow-toggle"
                  :data-expanded="projectRoomListExpanded(project.id)"
                  :aria-expanded="projectRoomListExpanded(project.id)"
                  :aria-controls="projectChildListId(project.id)"
                  type="button"
                  @click="toggleProjectRoomOverflow(project.id)"
                >
                  <ChevronRight aria-hidden="true" />
                  <span>{{ projectRoomOverflowLabel(project) }}</span>
                  <RoomUnreadBadge v-bind="projectOverflowUnreadBadge(project)" />
                </button>
              </SidebarRoomOrderList>
            </Transition>
          </article>
          <p v-if="!roomProjectEntries.length" class="room-empty">No other rooms</p>
        </SidebarRoomOrderList>
      </Transition>
        </section>
        <button v-if="!selectionActive" class="sidebar-browse" type="button" @click="openRoomSwitcher">
          Browse all rooms <ChevronRight aria-hidden="true" />
        </button>
      </div>
      <SidebarActiveRoomDock
        :edge="activeRoomDock.edge.value"
        :top="activeRoomDock.listTop.value"
        :title="activeRoomDockTitle.title"
        :parent-title="activeRoomDockTitle.parentTitle"
        :kind="activeRoomDockTitle.kind"
        @reveal="activeRoomDock.reveal"
      />
    </div>

    <div v-if="selectionActive" class="sidebar-footer sidebar-selection-footer">
      <div class="sidebar-selection-heading">
        <div class="sidebar-selection-summary" aria-live="polite">
          <ListChecks aria-hidden="true" />
          <strong>{{ selectedEntryIds.length }}</strong>
          <span>selected</span>
        </div>
        <button
          class="sidebar-topbar-action"
          type="button"
          aria-label="Finish selecting rooms"
          title="Finish selecting rooms"
          data-testid="sidebar-selection-close"
          :disabled="Boolean(batchActionBusy)"
          @click="$emit('cancel-selection')"
        >
          <X aria-hidden="true" />
        </button>
      </div>
      <button
        class="sidebar-selection-scope"
        type="button"
        :disabled="!visibleSelectableEntries.length || Boolean(batchActionBusy)"
        data-testid="sidebar-select-visible"
        @click="toggleVisibleSelection"
      >
        <span class="sidebar-selection-scope-icon" :data-selected="allVisibleSelected" aria-hidden="true">
          <Check v-if="allVisibleSelected" />
        </span>
        <span>{{ allVisibleSelected ? "Clear visible" : "Select visible" }}</span>
        <small>{{ visibleSelectableEntries.length }}</small>
      </button>
      <div class="sidebar-selection-toolbar" role="toolbar" aria-label="Selected room actions">
        <button
          type="button"
          :disabled="Boolean(batchActionBusy) || !readResolution.targets.length"
          :aria-label="batchActionLabel(readResolution.label, readResolution.targets.length)"
          data-testid="sidebar-batch-mark-read"
          @click="$emit('batch-action', 'mark-read')"
        >
          <Check aria-hidden="true" />
          <span>{{ readResolution.label }}</span>
          <small>{{ readResolution.targets.length }}</small>
        </button>
        <button
          type="button"
          :disabled="Boolean(batchActionBusy) || !pinResolution.targets.length"
          :aria-label="batchActionLabel(pinResolution.label, pinResolution.targets.length)"
          data-testid="sidebar-batch-pin"
          @click="$emit('batch-action', 'pin')"
        >
          <PinOff v-if="pinResolution.pinned === false" aria-hidden="true" />
          <Pin v-else aria-hidden="true" />
          <span>{{ pinResolution.label }}</span>
          <small>{{ pinResolution.targets.length }}</small>
        </button>
        <button
          type="button"
          :disabled="Boolean(batchActionBusy) || !concludeResolution.targets.length"
          :aria-label="batchActionLabel(concludeResolution.label, concludeResolution.targets.length)"
          data-testid="sidebar-batch-conclude"
          @click="$emit('batch-action', 'conclude')"
        >
          <CheckCircle2 aria-hidden="true" />
          <span>{{ concludeResolution.label }}</span>
          <small>{{ concludeResolution.targets.length }}</small>
        </button>
        <button
          type="button"
          :disabled="Boolean(batchActionBusy) || !hideResolution.targets.length"
          :aria-label="batchActionLabel(hideResolution.label, hideResolution.targets.length)"
          data-testid="sidebar-batch-hide"
          @click="$emit('batch-action', 'hide')"
        >
          <Archive aria-hidden="true" />
          <span>{{ hideResolution.label }}</span>
          <small>{{ hideResolution.targets.length }}</small>
        </button>
      </div>
    </div>
    <div v-else class="sidebar-footer">
      <div class="sidebar-footer-controls">
        <button class="sidebar-zen-toggle" type="button" :aria-pressed="zenMode" :disabled="!zenMode && !activeProject"
          data-testid="sidebar-zen-toggle" @click="toggleZenMode">
          <Focus aria-hidden="true" /><span>Focus this project</span><span class="sidebar-focus-switch" aria-hidden="true" />
        </button>
        <button class="sidebar-topbar-action" type="button" aria-label="Select rooms" title="Select rooms"
          data-testid="sidebar-select-rooms-button" @click="startSelection()"><ListChecks aria-hidden="true" /></button>
      </div>
      <SidebarUpdateRow
        v-if="updatePresentation.active"
        :status="updateStatus"
        @open="handleSettingsRowClick"
        @install="$emit('install-update')"
      />
      <div v-else-if="whatsNew" :key="whatsNew.version" class="sidebar-whats-new" data-testid="sidebar-whats-new">
        <button
          class="sidebar-row sidebar-settings-row sidebar-whats-new-row"
          type="button"
          @click="$emit('open-whats-new')"
        >
          <span class="system-icon" aria-hidden="true"><WhatsNewMark /></span>
          <span class="system-copy">
            <span>What's new</span>
            <small>{{ whatsNew.headline }}</small>
          </span>
        </button>
        <button
          class="sidebar-whats-new-dismiss"
          type="button"
          aria-label="Dismiss What's new"
          title="Dismiss"
          @click="$emit('dismiss-whats-new')"
        ><X aria-hidden="true" /></button>
      </div>
      <SidebarAccountMenu
        :auth-status="authStatus"
        :busy="authBusy"
        @open-settings="$emit('open-settings')"
        @connect="$emit('connect-account')"
        @sign-out="$emit('sign-out')"
      />
    </div>

    <DesktopContextMenu
      v-if="roomContextMenu"
      :item-groups="roomContextMenuItemGroups"
      :position="roomContextMenu"
      :title="roomContextMenu.entry.title"
      testid="sidebar-room-context-menu"
      @select="handleRoomContextMenuSelect"
      @close="closeRoomContextMenu"
    />
    <DesktopContextMenu
      v-if="backgroundContextMenu"
      :item-groups="backgroundContextMenuItemGroups"
      :position="backgroundContextMenu"
      testid="sidebar-background-context-menu"
      @select="handleBackgroundContextMenuSelect"
      @close="closeBackgroundContextMenu"
    />
  </aside>
    <SidebarRoomSwitcher
      :open="switcherOpen"
      :projects="projectEntries"
      :active-project-id="zenMode ? zenProject?.id || null : null"
      :active-entry-id="activeEntry.id"
      :zen-mode="zenMode"
      @close="switcherOpen = false"
      @select="selectSwitchedRoom"
    />
</template>

<script setup lang="ts">
import HistoryArrows from "../controls/HistoryArrows.vue";
import RoomUnreadBadge from "./RoomUnreadBadge.vue";
import {
  Archive,
  Focus,
  Folder,
  FolderOpen,
  GitBranch,
  PanelLeftClose,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  Dot,
  ExternalLink,
  Inbox,
  House,
  ListChecks,
  ListTodo,
  MessageSquare,
  MessageSquarePlus,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Trash2,
  X,
} from "@lucide/vue";
import {
  computed, defineComponent, getCurrentInstance, getTransitionRawChildren, h, nextTick, onMounted, onBeforeUnmount, onUpdated, ref,
  resolveTransitionHooks, setTransitionHooks, useTransitionState, watch, type BaseTransitionProps, type Component, type PropType, type VNode,
} from "vue";
import { copyTextToClipboard } from "../../../../../../../shared/ui/clipboard";
import { normalizeRoomIdentifier, sidebarRoomIsLocalOnly } from "../../../domain/sidebar-rooms";
import { isMacPlatform } from "../../../domain/room-switcher-shortcut";
import { desktopUpdateSidebarPresentation } from "../../../domain/desktop-update-status";
import { buildLetAgentsFocusRoomUrl, buildLetAgentsRoomCopyValue } from "../../../domain/room-urls";
import {
  sidebarProjectRoomSlots,
  previewSidebarProjectRooms,
} from "../../../domain/sidebar-project-room-preview";
import {
  isSidebarRoomReorderEnabled,
  orderedSidebarChildRooms,
  resolveSidebarKeyboardRoomReorder,
  type SidebarChildRoomReorder,
  type SidebarParentRoomReorder,
  type SidebarRoomDropPlacement,
} from "../../../domain/sidebar-room-order";
import {
  isSidebarRoomSelectable,
  resolveSidebarRoomBatchAction,
  type SidebarRoomBatchActionId,
} from "../../../domain/sidebar-room-selection";
import {
  buildGitRoomWebUrl,
  buildSidebarBackgroundMenuItems,
  buildSidebarRoomContextMenuItems,
  type SidebarBackgroundMenuActionId,
  type SidebarRoomMenuActionId,
} from "../../../domain/sidebar-context-menu";
import DesktopContextMenu, { type DesktopContextMenuItem } from "../controls/DesktopContextMenu.vue";
import RoomMutedIcon from "./RoomMutedIcon.vue";
import { roomNotificationPreferences, roomNotificationState, roomNotificationsMuted } from "../../../composables/useRoomNotificationPreferences";
import { roomNotificationMenuItems, roomNotificationMenuChange } from "../../../domain/room-notification-menu";
import { sidebarProjectForEntry } from "../../../domain/sidebar-zen-mode";
import {
  canOpenRoomSwitcher,
  getRoomSwitcherAriaKeyShortcuts,
  getRoomSwitcherShortcutLabel,
} from "../../../domain/room-switcher-shortcut";
import {
  coordinateRoomSwitcherFocus,
  focusSwitchedRoomOnceRendered,
} from "../../../domain/room-switcher-focus";
import SidebarRoomSwitcher from "./SidebarRoomSwitcher.vue";
import SidebarChildRoom from "./SidebarChildRoom.vue";
import SidebarFocusRoomDraft from "./SidebarFocusRoomDraft.vue";
import {
  useSidebarFocusRoomDraft,
  type SidebarFocusRoomCreated,
  type SidebarFocusRoomDraft as SidebarFocusRoomDraftState,
} from "../../../composables/useSidebarFocusRoomDraft";
import { useDesktopActionToasts } from "../../../composables/useDesktopActionToasts";
import SidebarRoomActivity from "./SidebarRoomActivity.vue";
import SidebarActiveRoomDock from "./SidebarActiveRoomDock.vue";
import { useSidebarActiveRoomDock } from "../../../composables/useSidebarActiveRoomDock";
import { sidebarRowFullyVisible } from "../../../domain/sidebar-active-dock";
import { describeSidebarUnreadTotal, sidebarGroupActivity, sidebarGroupUnread, sidebarProjectDetails, sidebarRoomTitle, sidebarUnreadTotal, type SidebarUnreadTotal } from "../../../domain/sidebar-room-display";
import CompanyScopeMenu from "./CompanyScopeMenu.vue";
import type { DesktopOrganizationGitHubPage } from "../../../../../electron/ipc-types/organizations.js";
import type { FirstRunCompanyStepState } from "../setup/types";
import SidebarAccountMenu from "./SidebarAccountMenu.vue";
import WhatsNewMark from "../whats-new/WhatsNewMark.vue";
import SidebarUpdateRow from "./SidebarUpdateRow.vue";
import "../whats-new/whats-new.css";
import type { ProjectGroup, SidebarEntry, SystemEntry, RoomEntry } from "../types";
import { desktopIpc } from "../../../ipc/index.js";
import type { DesktopAuthStatus, DesktopUpdateStatus } from "../../../../../electron/ipc-types";

/*
 * A room list with TransitionGroup's move transition, without its cost on
 * every update. TransitionGroup reads the position of every row
 * (getBoundingClientRect) in each render and again after it, and it renders
 * on every room switch and unread change: that forced layout once per list,
 * in the middle of the update. This list reads positions only in an update
 * in which its row keys, or a row's `rowLayout` (which child rooms a project
 * shows), changed, and then plays the same `<name>-move` transition. A
 * removed row stays two frames, as it does in TransitionGroup without leave
 * styles, so the rows below it do not slide.
 */
const roomOrderMoveDone = new WeakMap<HTMLElement, () => void>();
const SidebarRoomOrderList = defineComponent({
  name: "SidebarRoomOrderList",
  props: {
    name: { type: String, required: true },
    tag: { type: String, default: "div" },
    rowLayout: { type: Function as PropType<(key: string) => string>, default: null },
    /** A row that leaves goes at once: the list's name field took its place. */
    instantLeave: { type: Boolean, default: false },
    /** A row that comes back fades in: the name field that held its place just closed. */
    fadeEnter: { type: Boolean, default: false },
  },
  setup(listProps, { slots }) {
    const instance = getCurrentInstance()!;
    const state = useTransitionState();
    const hooks: BaseTransitionProps<Element> = {
      // The typed focus-room row fades itself out, or the real row takes its place in the same render.
      onLeave: (element, done) => listProps.instantLeave || (element as HTMLElement).dataset?.instantLeave
        ? done()
        : requestAnimationFrame(() => requestAnimationFrame(done)),
      onEnter: (element, done) => {
        if (!listProps.fadeEnter || typeof element.animate !== "function"
          || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
          done();
          return;
        }
        element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" })
          .finished.then(done, done);
      },
    };
    let children: VNode[] = [];
    let order: string | null = null;
    let positions: Map<HTMLElement, DOMRect> | null = null;
    onUpdated(() => {
      const before = positions;
      positions = null;
      if (before) playRoomOrderMove(before, `${listProps.name}-move`);
    });
    return () => {
      const next = getTransitionRawChildren(slots.default?.() ?? []);
      for (const child of next) {
        if (child.key != null) setTransitionHooks(child, resolveTransitionHooks(child, hooks, state, instance));
      }
      const nextOrder = next.map((child) => `${String(child.key)}:${listProps.rowLayout?.(String(child.key)) ?? ""}`).join("\n");
      if (order !== null && nextOrder !== order) {
        positions = new Map();
        for (const child of children) {
          const element = child.el as HTMLElement | null;
          if (element && typeof element.getBoundingClientRect === "function") positions.set(element, element.getBoundingClientRect());
        }
      }
      order = nextOrder;
      children = next;
      return h(listProps.tag, null, next);
    };
  },
});

/** True when `moveClass` gives the row a transition of its transform (Vue's hasCSSTransform, on a hidden copy). */
function hasMoveTransition(element: HTMLElement, moveClass: string): boolean {
  const container = element.parentNode;
  if (!container) return false;
  const copy = element.cloneNode() as HTMLElement;
  copy.classList.remove(moveClass);
  copy.classList.add(moveClass);
  copy.style.display = "none";
  container.appendChild(copy);
  // A computed style is live: read it while the copy is attached (a detached copy reads "").
  const style = window.getComputedStyle(copy);
  const properties = (style.transitionProperty || "").split(", ");
  const durations = (style.transitionDuration || "").split(", ");
  const delays = (style.transitionDelay || "").split(", ");
  container.removeChild(copy);
  const seconds = (value: string | undefined) => Number.parseFloat(value || "0") * (value?.trim().endsWith("ms") ? 0.001 : 1) || 0;
  return properties.some((property, index) => /^(transform|all)$/.test(property.trim())
    && seconds(durations[index % durations.length]) + seconds(delays[index % delays.length]) > 0);
}

/** Slides each row that moved from its old place to its new one (TransitionGroup's move). */
function playRoomOrderMove(before: Map<HTMLElement, DOMRect>, moveClass: string): void {
  for (const element of before.keys()) roomOrderMoveDone.get(element)?.();
  // As TransitionGroup does: no move without a CSS transform transition (reduced motion has `transition: none`).
  const first = [...before.keys()].find((element) => element.isConnected);
  if (!first || !hasMoveTransition(first, moveClass)) return;
  const moved: HTMLElement[] = [];
  for (const [element, old] of before) {
    if (!element.isConnected) continue;
    const rect = element.getBoundingClientRect();
    const dx = old.left - rect.left;
    const dy = old.top - rect.top;
    if (!dx && !dy) continue;
    let scaleX = element.offsetWidth ? rect.width / element.offsetWidth : 1;
    let scaleY = element.offsetHeight ? rect.height / element.offsetHeight : 1;
    if (!Number.isFinite(scaleX) || !scaleX || Math.abs(scaleX - 1) < 0.01) scaleX = 1;
    if (!Number.isFinite(scaleY) || !scaleY || Math.abs(scaleY - 1) < 0.01) scaleY = 1;
    element.style.transform = `translate(${dx / scaleX}px,${dy / scaleY}px)`;
    element.style.transitionDuration = "0s";
    moved.push(element);
  }
  if (!moved.length) return;
  void document.body.offsetHeight;
  for (const element of moved) {
    element.classList.add(moveClass);
    element.style.transform = element.style.transitionDuration = "";
    const done = (event?: TransitionEvent) => {
      if (event && (event.target !== element || !event.propertyName.endsWith("transform"))) return;
      element.removeEventListener("transitionend", done);
      roomOrderMoveDone.delete(element);
      element.classList.remove(moveClass);
    };
    roomOrderMoveDone.set(element, done);
    element.addEventListener("transitionend", done);
  }
}

const props = defineProps<{
  /** The person's companies; the Rooms heading becomes a company filter when there is one to show. */
  company?: FirstRunCompanyStepState | null;
  activeEntry: SidebarEntry;
  primaryRoom: RoomEntry;
  projectEntries: ProjectGroup[];
  revealRequest?: { entryId: string; sequence: number } | null;
  settingsEntry: SystemEntry;
  pinnedCollapsed: boolean;
  roomsCollapsed: boolean;
  collapsedProjects: Record<string, boolean>;
  selectionActive: boolean;
  selectedEntryIds: string[];
  batchActionBusy: SidebarRoomBatchActionId | null;
  rentalRequestCount?: number;
  inboxUnreadCount?: number;
  messagesUnread?: number;
  updateStatus: DesktopUpdateStatus | null;
  authStatus: DesktopAuthStatus | null;
  authBusy: boolean;
  /** After an update: the version this app now runs and its headline, until opened or dismissed. */
  whatsNew?: { version: string; headline: string } | null;
}>();

const emit = defineEmits<{
  "choose-company": [id: string | null];
  "refresh-companies": [];
  "open-company-github": [page: DesktopOrganizationGitHubPage];
  "copy-company-link": [];
  "cycle-sidebar": [];
  "new-room": [];
  "open-rent": [];
  "open-needs-you": [];
  "open-messages": [];
  "open-my-work": [];
  "open-updates": [];
  "open-whats-new": [];
  "install-update": [];
  "dismiss-whats-new": [];
  "open-settings": [];
  "connect-account": [];
  "sign-out": [];
  "archive-room": [entry: RoomEntry];
  "delete-room": [entry: RoomEntry];
  "archive-focus-room": [entry: RoomEntry];
  "conclude-focus-room": [entry: RoomEntry];
  /** A focus room was made from the sidebar: list it first under its main room, and open it unless `open` is false. */
  "focus-room-created": [created: SidebarFocusRoomCreated];
  "mark-room-read": [entry: RoomEntry];
  "mark-room-unread": [entry: RoomEntry];
  "pin-room": [entry: RoomEntry];
  "rename-room": [entry: RoomEntry];
  "start-selection": [entry?: RoomEntry];
  "cancel-selection": [];
  "toggle-entry-selection": [entryId: string];
  "set-entry-selection": [entryIds: string[], selected: boolean];
  "batch-action": [action: SidebarRoomBatchActionId];
  "select-entry": [entry: SidebarEntry];
  "set-projects-collapsed": [collapsed: boolean];
  "reorder-parent-room": [input: SidebarParentRoomReorder];
  "reorder-child-room": [input: SidebarChildRoomReorder];
  "toggle-project": [projectId: string];
  "toggle-pinned-collapsed": [];
  "toggle-rooms-collapsed": [];
}>();

type RoomContextMenu = {
  entry: RoomEntry;
  projectId: string | null;
  x: number;
  y: number;
};

type SidebarDragState =
  | { kind: "parent"; projectId: string; pinned: boolean }
  | { kind: "child"; projectId: string; entryId: string };

type SidebarDropTarget =
  | { kind: "parent"; projectId: string; placement: SidebarRoomDropPlacement }
  | { kind: "child"; projectId: string; entryId: string; placement: SidebarRoomDropPlacement };

const reorderModifierLabel = isMacPlatform() ? "Option" : "Alt";
const roomContextMenu = ref<RoomContextMenu | null>(null);
const backgroundContextMenu = ref<{ x: number; y: number } | null>(null);
const sidebarElement = ref<HTMLElement | null>(null);
/** The scrolled list of pinned rooms and rooms. */
const roomSectionsElement = ref<HTMLElement | null>(null);
const zenMode = ref(false);
const zenProjectId = ref<string | null>(null);
const zenCollapsedProjects = ref<Record<string, boolean>>({});
const switcherOpen = ref(false);
const activeProject = computed(() => sidebarProjectForEntry(props.projectEntries, props.activeEntry.id));
const zenProject = computed(() => activeProject.value
  || props.projectEntries.find((project) => project.id === zenProjectId.value)
  || null);
const displayedProjects = computed(() => zenMode.value
  ? zenProject.value ? [zenProject.value] : []
  : props.projectEntries);
const switchShortcutLabel = getRoomSwitcherShortcutLabel();
const switchAriaKeyShortcuts = getRoomSwitcherAriaKeyShortcuts();

watch(activeProject, (project, previous) => {
  if (!project || project.id === previous?.id) return;
  zenProjectId.value = project.id;
  if (zenMode.value) {
    zenCollapsedProjects.value[project.id] = false;
    if (props.selectionActive && !props.batchActionBusy) emit("cancel-selection");
  }
});
watch(zenProject, (project) => {
  if (zenMode.value && !project) {
    zenMode.value = false;
    switcherOpen.value = false;
  }
});

function projectIsCollapsed(projectId: string): boolean {
  return Boolean(zenMode.value ? zenCollapsedProjects.value[projectId] : props.collapsedProjects[projectId]);
}

/** Collapsed, the parent row totals the group; expanded, it shows only its own room. */
function projectUnreadBadge(project: ProjectGroup): UnreadBadgeProps {
  return unreadBadgeProps(sidebarGroupUnread(project, projectIsCollapsed(project.id), roomNotificationsMuted));
}

/** Rooms behind "Show N more" keep their unread messages visible on that button. */
function projectOverflowUnreadBadge(project: ProjectGroup): UnreadBadgeProps {
  const visible = new Set(visibleProjectChildRooms(project).map((room) => room.id));
  const hidden = projectChildRooms(project).filter((room) => !visible.has(room.id));
  return unreadBadgeProps(sidebarUnreadTotal(hidden, { isMuted: roomNotificationsMuted }));
}

type UnreadBadgeProps = { count: number; mentionCount: number; markedUnread: boolean; label: string | undefined };

function unreadBadgeProps(unread: SidebarUnreadTotal): UnreadBadgeProps {
  return { count: unread.count, mentionCount: unread.mentionCount, markedUnread: unread.markedUnread, label: describeSidebarUnreadTotal(unread) || undefined };
}
function toggleProject(projectId: string): void {
  if (zenMode.value) zenCollapsedProjects.value[projectId] = !projectIsCollapsed(projectId);
  else emit("toggle-project", projectId);
}
function toggleZenMode(): void {
  if (props.batchActionBusy || props.selectionActive) return;
  if (!zenMode.value && !activeProject.value) return;
  cancelSidebarDrag();
  closeRoomContextMenu();
  closeBackgroundContextMenu();
  zenMode.value = !zenMode.value;
  if (zenMode.value) {
    zenProjectId.value = activeProject.value!.id;
    zenCollapsedProjects.value = {};
  } else if (props.activeEntry.type === "room") {
    revealSearchResult(props.activeEntry);
  }
}
function openRoomSwitcher(): void {
  if (props.batchActionBusy) return;
  if (props.selectionActive) emit("cancel-selection");
  cancelPendingSwitcherFocus?.();
  cancelPendingSwitcherFocus = null;
  closeRoomContextMenu();
  closeBackgroundContextMenu();
  switcherOpen.value = true;
}
let cancelPendingSwitcherFocus: (() => void) | null = null;

function selectSwitchedRoom(entry: RoomEntry): void {
  switcherOpen.value = false;
  cancelPendingSwitcherFocus?.();
  emit("select-entry", entry);
  cancelPendingSwitcherFocus = coordinateRoomSwitcherFocus({
    currentRoomId: () => props.activeEntry.id,
    chosenRoomId: entry.id,
    startFocus: (isCurrent, onComplete) => focusSwitchedRoomOnceRendered({ isCurrent, onComplete }),
    watchRoomId: (onChange) => watch(
      () => props.activeEntry.id,
      (newId) => { onChange(newId); },
      { flush: "sync" },
    ),
    nextTick,
  });
}
function handleRoomSwitcherShortcut(event: KeyboardEvent): void {
  if (!canOpenRoomSwitcher({
    event,
    hasOpenModal: () => Boolean(document.querySelector('[role="dialog"][aria-modal="true"]')),
    isSwitcherOpen: switcherOpen.value,
  })) return;
  event.preventDefault();
  openRoomSwitcher();
}
let navigationHeightQuery: MediaQueryList | null = null;
let navigationFocusFrame = 0;
function revealFocusedNavigationItem(): void {
  cancelAnimationFrame(navigationFocusFrame);
  navigationFocusFrame = requestAnimationFrame(() => {
    navigationFocusFrame = 0;
    const sidebar = sidebarElement.value;
    const focused = document.activeElement;
    if (!sidebar || sidebar.closest("[inert]") || !(focused instanceof HTMLElement)
      || !sidebar.contains(focused) || !focused.closest(".sidebar-navigation")
      || !focused.getClientRects().length) return;
    // Switching scrolling ancestors must not leave keyboard focus offscreen.
    focused.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  });
}
onMounted(() => {
  window.addEventListener("keydown", handleRoomSwitcherShortcut);
  requestActiveEntryReveal(props.activeEntry.id);
  navigationHeightQuery = window.matchMedia("(max-height: 640px)");
  navigationHeightQuery.addEventListener("change", revealFocusedNavigationItem);
});
onBeforeUnmount(() => {
  window.removeEventListener("keydown", handleRoomSwitcherShortcut);
  navigationHeightQuery?.removeEventListener("change", revealFocusedNavigationItem);
  cancelAnimationFrame(navigationFocusFrame);
  cancelPendingSwitcherFocus?.();
});

const expandedProjectRoomLists = ref<Record<string, boolean>>({});
const lastSelectionAnchorId = ref<string | null>(null);
const dragState = ref<SidebarDragState | null>(null);
const dropTarget = ref<SidebarDropTarget | null>(null);
const reorderAnnouncement = ref("");
const suppressedActivationEntryId = ref<string | null>(null);
const updatePresentation = computed(() => desktopUpdateSidebarPresentation(props.updateStatus));

function handleSettingsRowClick(): void {
  emit("open-updates");
}

const roomReorderEnabled = computed(() => isSidebarRoomReorderEnabled(
  props.selectionActive,
  Boolean(props.batchActionBusy),
));
const parentReorderEnabled = computed(() => roomReorderEnabled.value && !zenMode.value);
const pinnedProjectEntries = computed(() => zenMode.value ? [] : props.projectEntries.filter((project) => project.parent.pinned));
const roomProjectEntries = computed(() => zenMode.value ? displayedProjects.value : props.projectEntries.filter((project) => !project.parent.pinned));
const selectedEntryIdSet = computed(() => new Set(props.selectedEntryIds));
const selectedEntries = computed(() => displayedProjects.value
  .flatMap((project) => [project.parent, ...projectChildRooms(project)])
  .filter((entry, index, entries) =>
    selectedEntryIdSet.value.has(entry.id)
    && entries.findIndex((candidate) => candidate.id === entry.id) === index
  ));
const visibleSelectableEntries = computed(() => {
  const visible: RoomEntry[] = [];
  if (!props.pinnedCollapsed) {
    for (const project of pinnedProjectEntries.value) {
      visible.push(project.parent);
      if (!projectIsCollapsed(project.id)) visible.push(...visibleProjectChildRooms(project));
    }
  }
  if (zenMode.value || !props.roomsCollapsed) {
    for (const project of roomProjectEntries.value) {
      visible.push(project.parent);
      if (!projectIsCollapsed(project.id)) visible.push(...visibleProjectChildRooms(project));
    }
  }
  const seen = new Set<string>();
  return visible.filter((entry) => {
    if (!isSidebarRoomSelectable(entry) || seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });
});
const allVisibleSelected = computed(() =>
  Boolean(visibleSelectableEntries.value.length)
  && visibleSelectableEntries.value.every((entry) => selectedEntryIdSet.value.has(entry.id))
);
const readResolution = computed(() => batchResolution("mark-read"));
const pinResolution = computed(() => batchResolution("pin"));
const concludeResolution = computed(() => batchResolution("conclude"));
const hideResolution = computed(() => batchResolution("hide"));

watch(() => props.selectionActive, (selectionActive) => {
  if (selectionActive) {
    cancelSidebarDrag();
    if (focusRoomDraft.draft.value?.status === "editing") focusRoomDraft.discard();
  }
  else lastSelectionAnchorId.value = null;
});

/** People with a company, an invitation, a blocked organization, or a missing GitHub permission get the company filter. */
const companyMenuShown = computed(() => Boolean(props.company && (
  props.company.organizations.length
  || props.company.invitations.length
  || props.company.ssoRequired.length
  || props.company.status === "github_access_required"
)));

const totalRoomCount = computed(() =>
  roomProjectEntries.value.reduce((total, project) => total + 1 + projectChildRooms(project).length, 0)
);

const roomMenuIcons: Record<SidebarRoomMenuActionId, Component> = {
  "open-room": House,
  "new-focus-room": MessageSquarePlus,
  "select-room": ListChecks,
  "mark-room-read": Check,
  "mark-room-unread": Dot,
  "pin-room": Pin,
  "rename-room": Pencil,
  "copy-room-url": Copy,
  "copy-branch-name": GitBranch,
  "open-on-github": ExternalLink,
  "toggle-project": ChevronRight,
  "conclude-focus-room": CheckCircle2,
  "archive-focus-room": Archive,
  "archive-room": Archive,
  "delete-room": Trash2,
};

function roomMenuGroupsFor(entry: RoomEntry, projectId: string | null): DesktopContextMenuItem[][] {
  const notificationState = roomNotificationState(entry.roomIdentifier || "");
  const localOnly = sidebarRoomIsLocalOnly(entry);
  const unavailable = localOnly ? "Notification settings require a cloud room." : !props.authStatus?.authenticated ? "Sign in to manage your notifications." : "";
  const project = projectId
    ? props.projectEntries.find((candidate) => candidate.id === projectId && projectChildRooms(candidate).length)
    : null;
  return buildSidebarRoomContextMenuItems({
    entry,
    isPrimaryRoom: entry.id === props.primaryRoom.id,
    hasProjectChildren: Boolean(project),
    projectCollapsed: Boolean(project && projectIsCollapsed(project.id)),
    canManageRooms: props.authStatus?.authenticated === true,
    notificationItems: [
      ...(unavailable ? [{ id: "notification-unavailable", label: unavailable, disabled: true }] : []),
      ...roomNotificationMenuItems(notificationState.preference, Boolean(unavailable) || notificationState.busy || notificationState.loading),
      ...(notificationState.error && !unavailable ? [{ id: "notification-retry", label: "Could not load or save. Retry" }] : []),
    ],
  }).map((group) => group.map((item) => ({
    ...item,
    icon: item.id === "pin-room" && entry.pinned ? PinOff : item.id === "notifications" ? undefined : roomMenuIcons[item.id],
    children: item.children?.map((child) => ({ ...child, icon: child.checked ? Check : undefined })),
  })));
}

const roomContextMenuItemGroups = computed<DesktopContextMenuItem[][]>(() => {
  const menu = roomContextMenu.value;
  return menu ? roomMenuGroupsFor(menu.entry, menu.projectId) : [];
});

const backgroundMenuIcons: Record<SidebarBackgroundMenuActionId, Component> = {
  "new-room": Plus,
  "select-rooms": ListChecks,
  "set-projects-collapsed": ChevronRight,
};

const allProjectsCollapsed = computed(() =>
  displayedProjects.value.every((project) =>
    !projectChildRooms(project).length || projectIsCollapsed(project.id)
  )
);

const backgroundContextMenuItemGroups = computed<DesktopContextMenuItem[][]>(() =>
  buildSidebarBackgroundMenuItems({
    hasProjects: displayedProjects.value.some((project) => projectChildRooms(project).length > 0),
    allProjectsCollapsed: allProjectsCollapsed.value,
  }).map((group) => group.map((item) => ({ ...item, icon: backgroundMenuIcons[item.id] })))
);

function openRoomContextMenu(event: MouseEvent, entry: RoomEntry, projectId: string | null = null): void {
  // Right-click does not reliably focus a row. Keep it as the return target
  // when the menu opens a confirmation dialog and the person cancels.
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus({ preventScroll: true });
  if (entry.roomIdentifier) void roomNotificationPreferences.refresh(entry.roomIdentifier);
  backgroundContextMenu.value = null;
  roomContextMenu.value = roomMenuGroupsFor(entry, projectId).length
    ? { entry, projectId, x: event.clientX, y: event.clientY }
    : null;
}

function closeRoomContextMenu(): void {
  roomContextMenu.value = null;
}

function roomCopyValue(entry: RoomEntry): string {
  return entry.kind === "focus"
    ? buildLetAgentsFocusRoomUrl({
        roomIdentifier: entry.roomIdentifier,
        parentRoomId: entry.parentRoomIdentifier,
        focusKey: entry.focusKey,
        sourceTaskId: entry.sourceTaskId,
      })
    : buildLetAgentsRoomCopyValue(entry.roomIdentifier);
}

function openBackgroundContextMenu(event: MouseEvent): void {
  roomContextMenu.value = null;
  backgroundContextMenu.value = { x: event.clientX, y: event.clientY };
}

function closeBackgroundContextMenu(): void {
  backgroundContextMenu.value = null;
}

function handleRoomContextMenuSelect(item: DesktopContextMenuItem): void {
  const menu = roomContextMenu.value;
  if (!menu) return;
  if (item.id === "notification-retry" && menu.entry.roomIdentifier) {
    void roomNotificationPreferences.refresh(menu.entry.roomIdentifier);
    return;
  }
  const preferenceChange = roomNotificationMenuChange(item.id);
  if (preferenceChange && menu.entry.roomIdentifier) {
    void roomNotificationPreferences.update(menu.entry.roomIdentifier, preferenceChange);
    return;
  }
  const actions: Record<SidebarRoomMenuActionId, () => void> = {
    "open-room": () => emit("select-entry", menu.entry),
    "new-focus-room": () => startFocusRoomDraft(menu.entry, menu.projectId),
    "select-room": () => startSelection(menu.entry),
    "mark-room-read": () => emit("mark-room-read", menu.entry),
    "mark-room-unread": () => emit("mark-room-unread", menu.entry),
    "pin-room": () => emit("pin-room", menu.entry),
    "rename-room": () => emit("rename-room", menu.entry),
    "copy-room-url": () =>
      void copyText(roomCopyValue(menu.entry)),
    "copy-branch-name": () => void copyText(menu.entry.gitRoom?.ref.name ?? null),
    "open-on-github": () => {
      const url = buildGitRoomWebUrl(menu.entry.gitRoom ?? null);
      if (url) void desktopIpc.app.openGitHubUrl(url);
    },
    "toggle-project": () => {
      if (menu.projectId) toggleProject(menu.projectId);
    },
    "conclude-focus-room": () => emit("conclude-focus-room", menu.entry),
    "archive-focus-room": () => emit("archive-focus-room", menu.entry),
    "archive-room": () => emit("archive-room", menu.entry),
    "delete-room": () => emit("delete-room", menu.entry),
  };
  actions[item.id as SidebarRoomMenuActionId]?.();
}

function handleBackgroundContextMenuSelect(item: DesktopContextMenuItem): void {
  if (item.id === "new-room") {
    emit("new-room");
    return;
  }
  if (item.id === "select-rooms") {
    startSelection();
    return;
  }
  if (item.id === "set-projects-collapsed") {
    if (zenMode.value && zenProject.value) {
      zenCollapsedProjects.value[zenProject.value.id] = !allProjectsCollapsed.value;
    } else emit("set-projects-collapsed", !allProjectsCollapsed.value);
  }
}

async function copyText(value: string | null): Promise<void> {
  if (!value) return;
  await copyTextToClipboard(value);
}

function projectChildRooms(project: ProjectGroup | null | undefined): RoomEntry[] {
  return orderedSidebarChildRooms(project);
}

function visibleProjectChildRooms(project: ProjectGroup): RoomEntry[] {
  return previewSidebarProjectRooms({
    rooms: projectChildRooms(project),
    activeEntryId: props.activeEntry.id,
    expanded: projectRoomListExpanded(project.id),
    // The name field holds the place its room will take, so the swap moves no row.
    limit: projectRoomSlots(project).limit,
  });
}

const projectGroupsById = computed(() => new Map([...pinnedProjectEntries.value, ...roomProjectEntries.value].map((project) => [project.id, project])));

/** What sets a project row's height: its shown child rooms. A change moves the rows below it. */
function projectRowLayout(projectId: string): string {
  const project = projectGroupsById.value.get(projectId);
  if (!project || projectIsCollapsed(projectId)) return "";
  return `${visibleProjectChildRooms(project).length}${hasProjectRoomOverflow(project) ? "+" : ""}${focusRoomDraftFor(project) ? "d" : ""}`;
}

function projectRoomSlots(project: ProjectGroup): { limit: number; overflow: boolean } {
  return sidebarProjectRoomSlots(projectChildRooms(project).length, focusRoomDraftFor(project) ? 1 : 0);
}

function hasProjectRoomOverflow(project: ProjectGroup): boolean {
  return projectRoomSlots(project).overflow;
}

function projectRoomListExpanded(projectId: string): boolean {
  return Boolean(expandedProjectRoomLists.value[projectId]);
}

function toggleProjectRoomOverflow(projectId: string): void {
  expandedProjectRoomLists.value = {
    ...expandedProjectRoomLists.value,
    [projectId]: !expandedProjectRoomLists.value[projectId],
  };
}

function projectRoomOverflowLabel(project: ProjectGroup): string {
  if (projectRoomListExpanded(project.id)) return "Show fewer rooms";
  const hiddenCount = projectChildRooms(project).length - visibleProjectChildRooms(project).length;
  return `Show ${hiddenCount} more`;
}

function projectChildListId(projectId: string): string {
  return `sidebar-project-children-${encodeURIComponent(projectId)}`;
}

// "New focus room" opens a name field as the main room's first child row.
const { pushActionToast } = useDesktopActionToasts();
const focusRoomDraft = useSidebarFocusRoomDraft({
  create: (parentRoomIdentifier, name) => desktopIpc.room.createAdHocFocusRoom(parentRoomIdentifier, name),
  onCreated: (created) => emit("focus-room-created", created),
  onLostFailure: (name, detail) => pushActionToast(`Focus room “${name}” was not created. ${detail}`, "error"),
  reducedMotion: () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false,
});

function startFocusRoomDraft(entry: RoomEntry, projectId: string | null): void {
  if (!projectId || !entry.roomIdentifier || props.selectionActive) return;
  revealSearchResult(entry);
  focusRoomDraft.start(projectId, entry);
}

function projectListsRoom(project: ProjectGroup, roomIdentifier: string): boolean {
  const identifier = normalizeRoomIdentifier(roomIdentifier);
  return projectChildRooms(project).some((room) => normalizeRoomIdentifier(room.roomIdentifier) === identifier);
}

/** The project's name field, until the room list holds the room it made. */
function focusRoomDraftFor(project: ProjectGroup): SidebarFocusRoomDraftState | null {
  const draft = focusRoomDraft.draft.value;
  if (!draft || draft.projectId !== project.id) return null;
  return draft.createdRoomIdentifier && projectListsRoom(project, draft.createdRoomIdentifier) ? null : draft;
}

watch(() => {
  const draft = focusRoomDraft.draft.value;
  if (!draft) return null;
  const project = props.projectEntries.find((candidate) => candidate.id === draft.projectId);
  if (!project) return "gone";
  return draft.createdRoomIdentifier && projectListsRoom(project, draft.createdRoomIdentifier) ? "listed" : null;
}, (state) => {
  if (state === "listed") finishListedFocusRoomDraft();
  else if (state === "gone") focusRoomDraft.discard();
});
watch(() => props.authStatus?.authenticated, (authenticated) => {
  if (!authenticated) focusRoomDraft.discard();
});

// The real row takes the field's place. If the field still had the caret, the
// new room's row takes it, so keyboard and screen reader users land on the room.
function finishListedFocusRoomDraft(): void {
  const draft = focusRoomDraft.draft.value;
  const field = sidebarElement.value?.querySelector('[data-testid="sidebar-focus-room-draft"]');
  const fieldHadFocus = Boolean(field && document.activeElement && field.contains(document.activeElement));
  focusRoomDraft.finish();
  const identifier = draft?.createdRoomIdentifier;
  if (!fieldHadFocus || !identifier) return;
  void nextTick(() => {
    const project = props.projectEntries.find((candidate) => candidate.id === draft.projectId);
    const normalized = normalizeRoomIdentifier(identifier);
    const room = project && projectChildRooms(project).find((candidate) => normalizeRoomIdentifier(candidate.roomIdentifier) === normalized);
    if (room) sidebarRow(room.id)?.focus({ preventScroll: true });
  });
}

// The field went another way (the room list never brought the room, the room
// left the sidebar) while it had the caret: its main room's row takes it, so
// focus does not fall to the page. Paths that already moved focus are left alone.
watch(() => focusRoomDraft.draft.value, (next, previous) => {
  if (!previous || next) return;
  const field = sidebarElement.value?.querySelector('[data-testid="sidebar-focus-room-draft"]');
  if (!field || !document.activeElement || !field.contains(document.activeElement)) return;
  const parentId = previous.parent.id;
  void nextTick(() => {
    // A main room with no other rooms closes its child list with a short leave
    // animation, so the old field can still hold focus here: that counts as free.
    const active = document.activeElement;
    if (active && active !== document.body && !field.contains(active)) return;
    sidebarRow(parentId)?.focus({ preventScroll: true });
  });
});

// Escape: the field closes and its main room's row takes focus back. The field
// may already be gone (reduced motion), so the row comes from cancel itself.
function escapeFocusRoomDraft(): void {
  const parent = focusRoomDraft.cancel();
  if (parent) sidebarRow(parent.id)?.focus({ preventScroll: true });
}

function startParentDrag(event: DragEvent, project: ProjectGroup): void {
  if (!parentReorderEnabled.value) {
    event.preventDefault();
    return;
  }
  closeRoomContextMenu();
  closeBackgroundContextMenu();
  dragState.value = { kind: "parent", projectId: project.id, pinned: project.parent.pinned };
  setDragTransfer(event, "parent");
}

function startChildDrag(event: DragEvent, project: ProjectGroup, entry: RoomEntry): void {
  if (!roomReorderEnabled.value) {
    event.preventDefault();
    return;
  }
  closeRoomContextMenu();
  closeBackgroundContextMenu();
  dragState.value = { kind: "child", projectId: project.id, entryId: entry.id };
  setDragTransfer(event, "child");
}

function setDragTransfer(event: DragEvent, kind: SidebarDragState["kind"]): void {
  if (!event.dataTransfer) return;
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("application/x-letagents-sidebar-room", kind);
}

function handleParentDragOver(event: DragEvent, project: ProjectGroup): void {
  const drag = dragState.value;
  if (
    !drag
    || drag.kind !== "parent"
    || drag.projectId === project.id
    || drag.pinned !== project.parent.pinned
  ) {
    dropTarget.value = null;
    return;
  }
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  dropTarget.value = {
    kind: "parent",
    projectId: project.id,
    placement: placementFromPointer(event),
  };
}

function handleChildDragOver(event: DragEvent, project: ProjectGroup, entry: RoomEntry): void {
  const drag = dragState.value;
  if (
    !drag
    || drag.kind !== "child"
    || drag.projectId !== project.id
    || drag.entryId === entry.id
  ) {
    dropTarget.value = null;
    return;
  }
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  dropTarget.value = {
    kind: "child",
    projectId: project.id,
    entryId: entry.id,
    placement: placementFromPointer(event),
  };
}

function dropParentRoom(event: DragEvent, targetProject: ProjectGroup): void {
  const drag = dragState.value;
  const target = dropTarget.value;
  if (
    !drag
    || drag.kind !== "parent"
    || drag.pinned !== targetProject.parent.pinned
    || !target
    || target.kind !== "parent"
    || target.projectId !== targetProject.id
  ) {
    cancelSidebarDrag();
    return;
  }
  event.preventDefault();
  const sourceProject = props.projectEntries.find((project) => project.id === drag.projectId);
  if (!sourceProject) {
    cancelSidebarDrag();
    return;
  }
  emit("reorder-parent-room", {
    sourceProjectId: drag.projectId,
    targetProjectId: targetProject.id,
    placement: target.placement,
  });
  suppressActivation(sourceProject.parent.id);
  announceReorder(sourceProject.roomName, targetProject.roomName, target.placement);
  cancelSidebarDrag();
}

function dropChildRoom(
  event: DragEvent,
  project: ProjectGroup,
  targetEntry: RoomEntry,
): void {
  const drag = dragState.value;
  const target = dropTarget.value;
  if (
    !drag
    || drag.kind !== "child"
    || drag.projectId !== project.id
    || !target
    || target.kind !== "child"
    || target.projectId !== project.id
    || target.entryId !== targetEntry.id
  ) {
    cancelSidebarDrag();
    return;
  }
  event.preventDefault();
  const sourceEntry = projectChildRooms(project).find((entry) => entry.id === drag.entryId);
  if (!sourceEntry) {
    cancelSidebarDrag();
    return;
  }
  emit("reorder-child-room", {
    projectId: project.id,
    sourceEntryId: drag.entryId,
    targetEntryId: targetEntry.id,
    placement: target.placement,
  });
  suppressActivation(sourceEntry.id);
  announceReorder(sourceEntry.title, targetEntry.title, target.placement);
  cancelSidebarDrag();
}

function handleParentReorderKeydown(event: KeyboardEvent, project: ProjectGroup): void {
  if (!parentReorderEnabled.value) return;
  const direction = keyboardReorderDirection(event);
  if (!direction) return;
  event.preventDefault();
  event.stopPropagation();
  const siblings = project.parent.pinned ? pinnedProjectEntries.value : roomProjectEntries.value;
  const reorder = resolveSidebarKeyboardRoomReorder(siblings, project.id, direction);
  if (!reorder) {
    announceReorderBoundary(project.roomName, direction);
    return;
  }
  emit("reorder-parent-room", {
    sourceProjectId: project.id,
    targetProjectId: reorder.target.id,
    placement: reorder.placement,
  });
  announceReorder(project.roomName, reorder.target.roomName, reorder.placement);
}

function handleChildReorderKeydown(
  event: KeyboardEvent,
  project: ProjectGroup,
  entry: RoomEntry,
): void {
  const direction = keyboardReorderDirection(event);
  if (!direction) return;
  event.preventDefault();
  event.stopPropagation();
  const visibleSiblings = visibleProjectChildRooms(project);
  const reorder = resolveSidebarKeyboardRoomReorder(visibleSiblings, entry.id, direction);
  if (!reorder) {
    announceReorderBoundary(entry.title, direction);
    return;
  }
  emit("reorder-child-room", {
    projectId: project.id,
    sourceEntryId: entry.id,
    targetEntryId: reorder.target.id,
    placement: reorder.placement,
  });
  announceReorder(entry.title, reorder.target.title, reorder.placement);
}

function keyboardReorderDirection(event: KeyboardEvent): -1 | 1 | null {
  if (
    !roomReorderEnabled.value
    || !event.altKey
    || event.ctrlKey
    || event.metaKey
    || event.shiftKey
  ) return null;
  if (event.key === "ArrowUp") return -1;
  if (event.key === "ArrowDown") return 1;
  return null;
}

function placementFromPointer(event: DragEvent): SidebarRoomDropPlacement {
  const target = event.currentTarget;
  if (!(target instanceof HTMLElement)) return "after";
  const bounds = target.getBoundingClientRect();
  return event.clientY < bounds.top + bounds.height / 2 ? "before" : "after";
}

function parentDropPosition(projectId: string): SidebarRoomDropPlacement | undefined {
  const target = dropTarget.value;
  return target?.kind === "parent" && target.projectId === projectId ? target.placement : undefined;
}

function childDropPosition(
  projectId: string,
  entryId: string,
): SidebarRoomDropPlacement | undefined {
  const target = dropTarget.value;
  return target?.kind === "child"
    && target.projectId === projectId
    && target.entryId === entryId
    ? target.placement
    : undefined;
}

function isParentDragging(projectId: string): boolean {
  return dragState.value?.kind === "parent" && dragState.value.projectId === projectId;
}

function isChildDragging(projectId: string, entryId: string): boolean {
  return dragState.value?.kind === "child"
    && dragState.value.projectId === projectId
    && dragState.value.entryId === entryId;
}

function clearSidebarDropTarget(): void {
  if (dragState.value) dropTarget.value = null;
}

function finishSidebarDrag(): void {
  dragState.value = null;
  dropTarget.value = null;
}

function cancelSidebarDrag(): void {
  finishSidebarDrag();
}

function announceReorder(
  sourceLabel: string,
  targetLabel: string,
  placement: SidebarRoomDropPlacement,
): void {
  announceReorderStatus(`${sourceLabel} moved ${placement} ${targetLabel}.`);
}

function announceReorderBoundary(label: string, direction: -1 | 1): void {
  announceReorderStatus(`${label} is already ${direction < 0 ? "first" : "last"} in this group.`);
}

function announceReorderStatus(message: string): void {
  reorderAnnouncement.value = "";
  void nextTick(() => {
    reorderAnnouncement.value = message;
  });
}

function suppressActivation(entryId: string): void {
  suppressedActivationEntryId.value = entryId;
  window.setTimeout(() => {
    if (suppressedActivationEntryId.value === entryId) suppressedActivationEntryId.value = null;
  }, 0);
}

function consumeSuppressedActivation(entryId: string): boolean {
  if (suppressedActivationEntryId.value !== entryId) return false;
  suppressedActivationEntryId.value = null;
  return true;
}

function isSelectableRoom(entry: RoomEntry): boolean {
  return Boolean(entry.roomIdentifier);
}

function selectOrToggleProject(project: ProjectGroup): void {
  if (isSelectableRoom(project.parent)) {
    emit("select-entry", project.parent);
    return;
  }
  if (projectChildRooms(project).length) {
    toggleProject(project.id);
  }
}

function batchResolution(action: SidebarRoomBatchActionId) {
  const resolution = resolveSidebarRoomBatchAction({
    action,
    entries: selectedEntries.value,
    primaryRoomId: props.primaryRoom.id,
  });
  if (!props.authStatus?.authenticated && action !== "mark-read") {
    return { ...resolution, targets: [] };
  }
  return resolution;
}

function batchActionLabel(label: string, targetCount: number): string {
  const selectedCount = props.selectedEntryIds.length;
  if (!targetCount) return `${label}: unavailable for the selected rooms`;
  return `${label} ${targetCount} of ${selectedCount} selected ${selectedCount === 1 ? "room" : "rooms"}`;
}

function startSelection(entry?: RoomEntry): void {
  if (entry && !isSidebarRoomSelectable(entry)) return;
  lastSelectionAnchorId.value = entry?.id || null;
  emit("start-selection", entry);
}

function isEntrySelected(entry: RoomEntry): boolean {
  return selectedEntryIdSet.value.has(entry.id);
}

function handleProjectActivation(event: MouseEvent, project: ProjectGroup): void {
  if (consumeSuppressedActivation(project.parent.id)) return;
  if (handleSelectionActivation(event, project.parent)) return;
  selectOrToggleProject(project);
}

function handleEntryActivation(event: MouseEvent, entry: RoomEntry): void {
  if (consumeSuppressedActivation(entry.id)) return;
  if (handleSelectionActivation(event, entry)) return;
  emit("select-entry", entry);
}

function handleSelectionActivation(event: MouseEvent, entry: RoomEntry): boolean {
  const selectionGesture = props.selectionActive || event.metaKey || event.ctrlKey;
  if (!selectionGesture) return false;
  if (!isSidebarRoomSelectable(entry)) return false;

  if (!props.selectionActive) {
    startSelection(entry);
    return true;
  }

  if (event.shiftKey && lastSelectionAnchorId.value) {
    const anchorIndex = visibleSelectableEntries.value.findIndex(
      (candidate) => candidate.id === lastSelectionAnchorId.value,
    );
    const entryIndex = visibleSelectableEntries.value.findIndex((candidate) => candidate.id === entry.id);
    if (anchorIndex >= 0 && entryIndex >= 0) {
      const start = Math.min(anchorIndex, entryIndex);
      const end = Math.max(anchorIndex, entryIndex);
      emit(
        "set-entry-selection",
        visibleSelectableEntries.value.slice(start, end + 1).map((candidate) => candidate.id),
        true,
      );
      return true;
    }
  }

  emit("toggle-entry-selection", entry.id);
  lastSelectionAnchorId.value = entry.id;
  return true;
}

function toggleVisibleSelection(): void {
  emit(
    "set-entry-selection",
    visibleSelectableEntries.value.map((entry) => entry.id),
    !allVisibleSelected.value,
  );
}

function handleSidebarEscape(): void {
  if (props.selectionActive && !props.batchActionBusy) emit("cancel-selection");
}

function revealSearchResult(entry: RoomEntry): void {
  const project = props.projectEntries.find((candidate) =>
    candidate.parent.id === entry.id
    || projectChildRooms(candidate).some((room) => room.id === entry.id)
  );
  if (!project) return;
  if (zenMode.value) {
    zenCollapsedProjects.value[project.id] = false;
    return;
  }
  if (project.parent.pinned && props.pinnedCollapsed) emit("toggle-pinned-collapsed");
  if (!project.parent.pinned && props.roomsCollapsed) emit("toggle-rooms-collapsed");
  if (projectIsCollapsed(project.id)) emit("toggle-project", project.id);
}

// Opening a room from anywhere (the switcher, Inbox, a mention, a
// notification) brings its row into view, opening its collapsed group if the
// row is inside one. A row already on screen, such as one just clicked, does
// not move the list, and a background refresh keeps the same id, so it does
// nothing either.
let pendingActiveReveal: string | null = null;
function sidebarRow(entryId: string): HTMLElement | null {
  return Array.from(sidebarElement.value?.querySelectorAll<HTMLElement>("[data-sidebar-entry-id]") || [])
    .find((element) => element.dataset.sidebarEntryId === entryId && element.getClientRects().length > 0) ?? null;
}
function requestActiveEntryReveal(entryId: string | null | undefined): void {
  pendingActiveReveal = props.activeEntry.type === "room" && entryId ? entryId : null;
  void revealActiveEntry();
}
async function revealActiveEntry(): Promise<void> {
  const entryId = pendingActiveReveal;
  if (!entryId || !sidebarElement.value) return;
  let row = sidebarRow(entryId);
  if (!row) {
    const entry = props.projectEntries.flatMap((project) => [project.parent, ...projectChildRooms(project)])
      .find((candidate) => candidate.id === entryId);
    // The room list may not have it yet; the next list change tries again.
    if (!entry) return;
    revealSearchResult(entry);
    await nextTick();
    if (pendingActiveReveal !== entryId) return;
    row = sidebarRow(entryId);
    if (!row) return;
  }
  pendingActiveReveal = null;
  revealRow(row);
}
/** A row already fully on screen stays put; a hidden one comes to the middle of the list. */
function revealRow(row: HTMLElement): void {
  const list = roomSectionsElement.value;
  if (list && sidebarRowFullyVisible(row.getBoundingClientRect(), list.getBoundingClientRect())) return;
  row.scrollIntoView({ block: list ? "center" : "nearest", inline: "nearest", behavior: "instant" });
}
watch(() => props.activeEntry.id, (entryId) => requestActiveEntryReveal(entryId), { flush: "post" });
watch(() => props.projectEntries, () => {
  if (pendingActiveReveal) void revealActiveEntry();
  else if (Date.now() < startupRevealUntil) requestActiveEntryReveal(props.activeEntry.id);
}, { flush: "post" });
// At start the room list arrives in steps (the open room first, the rest
// later), so the first reveal can find the open room on screen and then lose
// it under the rooms that arrive after it. Until the person touches the
// sidebar, each new list brings the open room back into view; a row already
// on screen stays put.
let startupRevealUntil = Date.now() + 15_000;
function endStartupReveal(): void {
  startupRevealUntil = 0;
}

// New room navigation reveals the promoted project.
watch(() => props.revealRequest, async (request, _previous, onCleanup) => {
  if (!request) return;
  let cancelled = false;
  onCleanup(() => { cancelled = true; });
  const entry = props.projectEntries.flatMap((project) => [project.parent, ...projectChildRooms(project)])
    .find((candidate) => candidate.id === request.entryId);
  if (!entry) return;
  revealSearchResult(entry);
  await nextTick();
  if (cancelled || props.activeEntry.id !== request.entryId) return;
  const row = Array.from(sidebarElement.value?.querySelectorAll<HTMLElement>("[data-sidebar-entry-id]") || [])
    .find((element) => element.dataset.sidebarEntryId === request.entryId);
  if (row) revealRow(row);
}, { flush: "post" });

// "You are here" dock: while the open room's row is scrolled out of the list,
// a copy of it waits at the edge it left by. A child room hidden in a
// collapsed group is stood in for by its project's row.
const activeRoomDock = useSidebarActiveRoomDock({
  list: roomSectionsElement,
  activeRow: () => {
    if (props.activeEntry.type !== "room") return null;
    // A row inside a closing group or section is about to go: its project's
    // row stands in, unless that row is closing too.
    const row = sidebarRow(props.activeEntry.id);
    if (row && !isClosingSidebarRow(row)) return row;
    const projectRow = activeProject.value ? sidebarRow(activeProject.value.parent.id) : null;
    return projectRow && !isClosingSidebarRow(projectRow) ? projectRow : null;
  },
  // A drag scrolls the list near its edges, where the dock would sit.
  enabled: () => props.activeEntry.type === "room" && !props.selectionActive && !dragState.value,
  sources: [
    () => props.activeEntry.id, () => props.projectEntries, () => props.pinnedCollapsed, () => props.roomsCollapsed,
    () => props.collapsedProjects, () => props.selectionActive, zenMode, expandedProjectRoomLists,
    () => Boolean(activeProject.value && projectIsCollapsed(activeProject.value.id)), () => Boolean(dragState.value),
  ],
});
function isClosingSidebarRow(row: HTMLElement): boolean {
  return Boolean(row.closest(".sidebar-reveal-leave-active, .sidebar-pinned-reveal-leave-active"));
}
const activeRoomDockTitle = computed<{ title: string; parentTitle: string | null; kind: RoomEntry["kind"] }>(() => {
  const entry = props.activeEntry;
  if (entry.type !== "room") return { title: "", parentTitle: null, kind: "parent" };
  const project = activeProject.value;
  if (!project || project.parent.id === entry.id) return { title: project?.roomName ?? entry.title, parentTitle: null, kind: "parent" };
  return { title: sidebarRoomTitle(entry), parentTitle: project.roomName, kind: entry.kind };
});

</script>
