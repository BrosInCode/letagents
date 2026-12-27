import { nextTick, watch, type Ref } from "vue";
import type { DesktopAuthStatus } from "../../../electron/ipc-types";
import type { ProjectGroup, RoomEntry } from "../components/desktop/types";
import { orderedSidebarChildRooms as projectChildRooms } from "../domain/sidebar-room-order";
import { normalizeRoomIdentifier } from "../domain/sidebar-rooms";
import { desktopIpc } from "../ipc/index.js";
import { useDesktopActionToasts } from "./useDesktopActionToasts";
import {
  useSidebarFocusRoomDraft,
  type SidebarFocusRoomCreated,
  type SidebarFocusRoomDraft as SidebarFocusRoomDraftState,
} from "./useSidebarFocusRoomDraft";

/**
 * The name field for a new focus room as a row of the sidebar's list: which
 * project shows it, when the made room's own row takes its place, and which
 * row takes keyboard focus when the field goes.
 */
export function useSidebarFocusRoomDraftRow(
  props: Readonly<{
    projectEntries: ProjectGroup[];
    selectionActive: boolean;
    authStatus: DesktopAuthStatus | null;
  }>,
  emit: (event: "focus-room-created", created: SidebarFocusRoomCreated) => void,
  options: {
    sidebarElement: Ref<HTMLElement | null>;
    sidebarRow: (entryId: string) => HTMLElement | null;
    /** Opens the section and the project that hide a room's row. */
    revealSearchResult: (entry: RoomEntry) => void;
  },
) {
  const { sidebarElement, sidebarRow, revealSearchResult } = options;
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

  return { focusRoomDraft, focusRoomDraftFor, startFocusRoomDraft, escapeFocusRoomDraft };
}
