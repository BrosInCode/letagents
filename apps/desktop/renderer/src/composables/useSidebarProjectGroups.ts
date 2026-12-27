import { computed, ref, watch } from "vue";
import type { ProjectGroup, RoomEntry, SidebarEntry } from "../components/desktop/types";
import { orderedSidebarChildRooms as projectChildRooms } from "../domain/sidebar-room-order";
import { sidebarProjectForEntry } from "../domain/sidebar-zen-mode";

/**
 * Which projects the sidebar lists, and which of them are open. "Focus this
 * project" (zen mode) lists only the open room's project and keeps its own
 * open and closed state, so leaving it brings the person's list back as it was.
 */
export function useSidebarProjectGroups(
  props: Readonly<{
    activeEntry: SidebarEntry;
    projectEntries: ProjectGroup[];
    pinnedCollapsed: boolean;
    roomsCollapsed: boolean;
    collapsedProjects: Record<string, boolean>;
    selectionActive: boolean;
    batchActionBusy: string | null;
  }>,
  emit: {
    (event: "cancel-selection"): void;
    (event: "toggle-pinned-collapsed"): void;
    (event: "toggle-rooms-collapsed"): void;
    (event: "toggle-project", projectId: string): void;
    (event: "set-projects-collapsed", collapsed: boolean): void;
  },
  options: {
    /** Zen mode is about to change: close what belongs to the current list. */
    beforeZenToggle: () => void;
    /** The focused project left the sidebar, which ended zen mode. */
    onZenProjectGone: () => void;
  },
) {
  const zenMode = ref(false);
  const zenProjectId = ref<string | null>(null);
  const zenCollapsedProjects = ref<Record<string, boolean>>({});
  const activeProject = computed(() => sidebarProjectForEntry(props.projectEntries, props.activeEntry.id));
  const zenProject = computed(() => activeProject.value
    || props.projectEntries.find((project) => project.id === zenProjectId.value)
    || null);
  const displayedProjects = computed(() => zenMode.value
    ? zenProject.value ? [zenProject.value] : []
    : props.projectEntries);
  const pinnedProjectEntries = computed(() => zenMode.value ? [] : props.projectEntries.filter((project) => project.parent.pinned));
  const roomProjectEntries = computed(() => zenMode.value ? displayedProjects.value : props.projectEntries.filter((project) => !project.parent.pinned));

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
      options.onZenProjectGone();
    }
  });

  function projectIsCollapsed(projectId: string): boolean {
    return Boolean(zenMode.value ? zenCollapsedProjects.value[projectId] : props.collapsedProjects[projectId]);
  }

  function toggleProject(projectId: string): void {
    if (zenMode.value) zenCollapsedProjects.value[projectId] = !projectIsCollapsed(projectId);
    else emit("toggle-project", projectId);
  }
  function toggleZenMode(): void {
    if (props.batchActionBusy || props.selectionActive) return;
    if (!zenMode.value && !activeProject.value) return;
    options.beforeZenToggle();
    zenMode.value = !zenMode.value;
    if (zenMode.value) {
      zenProjectId.value = activeProject.value!.id;
      zenCollapsedProjects.value = {};
    } else if (props.activeEntry.type === "room") {
      revealSearchResult(props.activeEntry);
    }
  }

  const allProjectsCollapsed = computed(() =>
    displayedProjects.value.every((project) =>
      !projectChildRooms(project).length || projectIsCollapsed(project.id)
    )
  );

  function toggleAllProjects(): void {
    if (zenMode.value && zenProject.value) {
      zenCollapsedProjects.value[zenProject.value.id] = !allProjectsCollapsed.value;
    } else emit("set-projects-collapsed", !allProjectsCollapsed.value);
  }

  /** Opens the section and the project that hide a room's row. */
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

  return {
    zenMode, activeProject, zenProject, displayedProjects, pinnedProjectEntries, roomProjectEntries,
    projectIsCollapsed, toggleProject, toggleZenMode, allProjectsCollapsed, toggleAllProjects, revealSearchResult,
  };
}

export type SidebarProjectGroups = ReturnType<typeof useSidebarProjectGroups>;
