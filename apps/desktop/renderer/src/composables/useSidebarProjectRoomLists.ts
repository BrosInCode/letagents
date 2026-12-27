import { computed, ref } from "vue";
import type { ProjectGroup, RoomEntry, SidebarEntry } from "../components/desktop/types";
import { previewSidebarProjectRooms, sidebarProjectRoomSlots } from "../domain/sidebar-project-room-preview";
import { describeSidebarUnreadTotal, sidebarGroupUnread, sidebarUnreadTotal, type SidebarUnreadTotal } from "../domain/sidebar-room-display";
import { orderedSidebarChildRooms as projectChildRooms } from "../domain/sidebar-room-order";
import { roomNotificationsMuted } from "./useRoomNotificationPreferences";
import type { SidebarProjectGroups } from "./useSidebarProjectGroups";

type UnreadBadgeProps = { count: number; mentionCount: number; markedUnread: boolean; label: string | undefined };

/**
 * What each project's group shows: its child rooms, how many of them wait
 * behind "Show N more", and the unread totals on its row and on that button.
 */
export function useSidebarProjectRoomLists(
  props: Readonly<{ activeEntry: SidebarEntry }>,
  options: {
    groups: Pick<SidebarProjectGroups, "pinnedProjectEntries" | "roomProjectEntries" | "projectIsCollapsed">;
    /** The project's open name field for a new focus room, which takes one row. */
    focusRoomDraftFor: (project: ProjectGroup) => object | null;
  },
) {
  const { pinnedProjectEntries, roomProjectEntries, projectIsCollapsed } = options.groups;
  const { focusRoomDraftFor } = options;
  const expandedProjectRoomLists = ref<Record<string, boolean>>({});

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

  function unreadBadgeProps(unread: SidebarUnreadTotal): UnreadBadgeProps {
    return { count: unread.count, mentionCount: unread.mentionCount, markedUnread: unread.markedUnread, label: describeSidebarUnreadTotal(unread) || undefined };
  }

  return {
    expandedProjectRoomLists, visibleProjectChildRooms, projectRowLayout,
    hasProjectRoomOverflow, projectRoomListExpanded, toggleProjectRoomOverflow, projectRoomOverflowLabel,
    projectUnreadBadge, projectOverflowUnreadBadge,
  };
}
