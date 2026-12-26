import {
  Archive,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  Dot,
  ExternalLink,
  GitBranch,
  House,
  ListChecks,
  MessageSquarePlus,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Trash2,
} from "@lucide/vue";
import { computed, ref, type Component } from "vue";
import { copyTextToClipboard } from "../../../../../shared/ui/clipboard";
import type { DesktopAuthStatus } from "../../../electron/ipc-types";
import type { DesktopContextMenuItem } from "../components/desktop/controls/DesktopContextMenu.vue";
import type { ProjectGroup, RoomEntry } from "../components/desktop/types";
import { roomNotificationMenuChange, roomNotificationMenuItems } from "../domain/room-notification-menu";
import { buildLetAgentsFocusRoomUrl, buildLetAgentsRoomCopyValue } from "../domain/room-urls";
import {
  buildGitRoomWebUrl,
  buildSidebarBackgroundMenuItems,
  buildSidebarRoomContextMenuItems,
  type SidebarBackgroundMenuActionId,
  type SidebarRoomMenuActionId,
} from "../domain/sidebar-context-menu";
import { orderedSidebarChildRooms as projectChildRooms } from "../domain/sidebar-room-order";
import { sidebarRoomIsLocalOnly } from "../domain/sidebar-rooms";
import { desktopIpc } from "../ipc/index.js";
import { roomNotificationPreferences, roomNotificationState } from "./useRoomNotificationPreferences";
import type { SidebarProjectGroups } from "./useSidebarProjectGroups";

type RoomContextMenu = {
  entry: RoomEntry;
  projectId: string | null;
  x: number;
  y: number;
};

/**
 * The sidebar's two right-click menus, one for a room and one for the empty
 * space: where each is open, its items, and what each item does.
 */
export function useSidebarContextMenus(
  props: Readonly<{
    primaryRoom: RoomEntry;
    projectEntries: ProjectGroup[];
    authStatus: DesktopAuthStatus | null;
  }>,
  emit: {
    (event: "new-room"): void;
    (event: "select-entry", entry: RoomEntry): void;
    (event: "mark-room-read", entry: RoomEntry): void;
    (event: "mark-room-unread", entry: RoomEntry): void;
    (event: "pin-room", entry: RoomEntry): void;
    (event: "rename-room", entry: RoomEntry): void;
    (event: "conclude-focus-room", entry: RoomEntry): void;
    (event: "archive-focus-room", entry: RoomEntry): void;
    (event: "archive-room", entry: RoomEntry): void;
    (event: "delete-room", entry: RoomEntry): void;
  },
  options: {
    groups: Pick<SidebarProjectGroups, "displayedProjects" | "projectIsCollapsed" | "toggleProject" | "allProjectsCollapsed" | "toggleAllProjects">;
    startSelection: (entry?: RoomEntry) => void;
    startFocusRoomDraft: (entry: RoomEntry, projectId: string | null) => void;
  },
) {
  const { displayedProjects, projectIsCollapsed, toggleProject, allProjectsCollapsed, toggleAllProjects } = options.groups;
  const { startSelection, startFocusRoomDraft } = options;
  const roomContextMenu = ref<RoomContextMenu | null>(null);
  const backgroundContextMenu = ref<{ x: number; y: number } | null>(null);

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
      toggleAllProjects();
    }
  }

  async function copyText(value: string | null): Promise<void> {
    if (!value) return;
    await copyTextToClipboard(value);
  }

  return {
    roomContextMenu, roomContextMenuItemGroups, openRoomContextMenu, closeRoomContextMenu, handleRoomContextMenuSelect,
    backgroundContextMenu, backgroundContextMenuItemGroups, openBackgroundContextMenu, closeBackgroundContextMenu, handleBackgroundContextMenuSelect,
  };
}
