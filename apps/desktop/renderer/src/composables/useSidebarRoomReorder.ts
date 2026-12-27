import { computed, nextTick, ref } from "vue";
import type { ProjectGroup, RoomEntry } from "../components/desktop/types";
import {
  isSidebarRoomReorderEnabled,
  orderedSidebarChildRooms as projectChildRooms,
  resolveSidebarKeyboardRoomReorder,
  type SidebarChildRoomReorder,
  type SidebarParentRoomReorder,
  type SidebarRoomDropPlacement,
} from "../domain/sidebar-room-order";
import type { SidebarProjectGroups } from "./useSidebarProjectGroups";

type SidebarDragState =
  | { kind: "parent"; projectId: string; pinned: boolean }
  | { kind: "child"; projectId: string; entryId: string };

type SidebarDropTarget =
  | { kind: "parent"; projectId: string; placement: SidebarRoomDropPlacement }
  | { kind: "child"; projectId: string; entryId: string; placement: SidebarRoomDropPlacement };

/**
 * Moving rooms in the sidebar, by drag or with Alt and an arrow key: the drag
 * and its drop place, the sentence a screen reader hears, and the click that
 * follows a drop, which must not open the room.
 */
export function useSidebarRoomReorder(
  props: Readonly<{
    projectEntries: ProjectGroup[];
    selectionActive: boolean;
    batchActionBusy: string | null;
  }>,
  emit: {
    (event: "reorder-parent-room", input: SidebarParentRoomReorder): void;
    (event: "reorder-child-room", input: SidebarChildRoomReorder): void;
  },
  options: {
    groups: Pick<SidebarProjectGroups, "zenMode" | "pinnedProjectEntries" | "roomProjectEntries">;
    visibleProjectChildRooms: (project: ProjectGroup) => RoomEntry[];
    onDragStart: () => void;
  },
) {
  const { zenMode, pinnedProjectEntries, roomProjectEntries } = options.groups;
  const { visibleProjectChildRooms } = options;
  const dragState = ref<SidebarDragState | null>(null);
  const dropTarget = ref<SidebarDropTarget | null>(null);
  const reorderAnnouncement = ref("");
  const suppressedActivationEntryId = ref<string | null>(null);

  const roomReorderEnabled = computed(() => isSidebarRoomReorderEnabled(
    props.selectionActive,
    Boolean(props.batchActionBusy),
  ));
  const parentReorderEnabled = computed(() => roomReorderEnabled.value && !zenMode.value);

  function startParentDrag(event: DragEvent, project: ProjectGroup): void {
    if (!parentReorderEnabled.value) {
      event.preventDefault();
      return;
    }
    options.onDragStart();
    dragState.value = { kind: "parent", projectId: project.id, pinned: project.parent.pinned };
    setDragTransfer(event, "parent");
  }

  function startChildDrag(event: DragEvent, project: ProjectGroup, entry: RoomEntry): void {
    if (!roomReorderEnabled.value) {
      event.preventDefault();
      return;
    }
    options.onDragStart();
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

  return {
    dragState, reorderAnnouncement, roomReorderEnabled, parentReorderEnabled,
    startParentDrag, handleParentDragOver, dropParentRoom, handleParentReorderKeydown, isParentDragging, parentDropPosition,
    startChildDrag, handleChildDragOver, dropChildRoom, handleChildReorderKeydown, isChildDragging, childDropPosition,
    clearSidebarDropTarget, finishSidebarDrag, cancelSidebarDrag, consumeSuppressedActivation,
  };
}
