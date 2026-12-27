import { computed, ref, watch } from "vue";
import type { ProjectGroup, RoomEntry } from "../components/desktop/types";
import { orderedSidebarChildRooms as projectChildRooms } from "../domain/sidebar-room-order";
import { isSidebarRoomSelectable } from "../domain/sidebar-room-selection";
import type { SidebarProjectGroups } from "./useSidebarProjectGroups";

/**
 * Selecting several rooms: which rooms are selected and which are on screen to
 * select, and what a click on a row does to the selection. The app owns the
 * selected ids; this only asks it to change them.
 */
export function useSidebarRoomSelection(
  props: Readonly<{
    selectionActive: boolean;
    selectedEntryIds: string[];
    pinnedCollapsed: boolean;
    roomsCollapsed: boolean;
  }>,
  emit: {
    (event: "start-selection", entry?: RoomEntry): void;
    (event: "toggle-entry-selection", entryId: string): void;
    (event: "set-entry-selection", entryIds: string[], selected: boolean): void;
  },
  options: {
    groups: Pick<SidebarProjectGroups, "zenMode" | "displayedProjects" | "pinnedProjectEntries" | "roomProjectEntries" | "projectIsCollapsed">;
    visibleProjectChildRooms: (project: ProjectGroup) => RoomEntry[];
  },
) {
  const { zenMode, displayedProjects, pinnedProjectEntries, roomProjectEntries, projectIsCollapsed } = options.groups;
  const { visibleProjectChildRooms } = options;
  /** The last room clicked, where a Shift-click range starts. */
  const lastSelectionAnchorId = ref<string | null>(null);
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

  watch(() => props.selectionActive, (selectionActive) => {
    if (!selectionActive) lastSelectionAnchorId.value = null;
  });

  function startSelection(entry?: RoomEntry): void {
    if (entry && !isSidebarRoomSelectable(entry)) return;
    lastSelectionAnchorId.value = entry?.id || null;
    emit("start-selection", entry);
  }

  function isEntrySelected(entry: RoomEntry): boolean {
    return selectedEntryIdSet.value.has(entry.id);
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

  return {
    selectedEntries, visibleSelectableEntries, allVisibleSelected,
    startSelection, isEntrySelected, handleSelectionActivation, toggleVisibleSelection,
  };
}
