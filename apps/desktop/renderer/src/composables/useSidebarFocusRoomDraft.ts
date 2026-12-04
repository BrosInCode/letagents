import { ref } from "vue";
import type { DesktopFocusRoomInfo, DesktopFocusRoomMutationResult } from "../../../electron/ipc-types";
import type { RoomEntry } from "../components/desktop/types";
import { safeUserVisibleErrorDetail } from "../domain/user-visible-error";

/** The server keeps 64 characters of "Focus: <name>". */
export const SIDEBAR_FOCUS_ROOM_NAME_MAX_LENGTH = 57;

/** How long a made room keeps its typed row while the room list catches up. */
const LISTING_WAIT_MS = 10_000;
/** The typed row fades out before the rows below close the gap. */
const CLOSE_MS = 120;

export type SidebarFocusRoomDraftStatus = "editing" | "creating" | "created" | "closing";

export type SidebarFocusRoomDraft = {
  /** Changes for each new draft, so a late answer for an earlier one is told apart. */
  sequence: number;
  projectId: string;
  parent: RoomEntry;
  name: string;
  status: SidebarFocusRoomDraftStatus;
  error: string | null;
  createdRoomIdentifier: string | null;
};

export type SidebarFocusRoomCreated = {
  projectId: string;
  parent: RoomEntry;
  focusRoom: DesktopFocusRoomInfo;
  /** False when the person has already moved on to another draft: the room is made but not opened. */
  open: boolean;
};

/**
 * The row in which a person names a new focus room under a main room in the
 * sidebar. Enter makes the room on the server; the row then waits in place
 * until the room list holds the new room, so the real row takes its place
 * without a jump.
 */
export function useSidebarFocusRoomDraft(options: {
  create: (parentRoomIdentifier: string, name: string) => Promise<DesktopFocusRoomMutationResult>;
  onCreated: (created: SidebarFocusRoomCreated) => void;
  reducedMotion?: () => boolean;
}) {
  const draft = ref<SidebarFocusRoomDraft | null>(null);
  /** For a moment after Escape: the project whose hidden room comes back into the field's place. */
  const closedProjectId = ref<string | null>(null);
  let sequence = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closedTimer: ReturnType<typeof setTimeout> | null = null;

  function clearTimer(): void {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function start(projectId: string, parent: RoomEntry): void {
    if (!parent.roomIdentifier) return;
    const current = draft.value;
    // A second "New focus room" on the same room keeps what was typed.
    if (current && current.projectId === projectId && current.status === "editing") return;
    clearTimer();
    clearClosed();
    sequence += 1;
    draft.value = {
      sequence,
      projectId,
      parent,
      name: "",
      status: "editing",
      error: null,
      createdRoomIdentifier: null,
    };
  }

  function setName(name: string): void {
    if (draft.value?.status !== "editing") return;
    draft.value = { ...draft.value, name, error: null };
  }

  async function submit(): Promise<void> {
    const current = draft.value;
    if (!current || current.status !== "editing") return;
    const name = current.name.trim().replace(/\s+/g, " ");
    const parentRoomIdentifier = current.parent.roomIdentifier;
    if (!name || !parentRoomIdentifier) return;
    draft.value = { ...current, name, status: "creating", error: null };
    try {
      const result = await options.create(parentRoomIdentifier, name);
      const open = draft.value?.sequence === current.sequence;
      if (open) {
        draft.value = { ...draft.value!, status: "created", createdRoomIdentifier: result.focusRoom.identifier };
        clearTimer();
        timer = setTimeout(() => finish(current.sequence), LISTING_WAIT_MS);
      }
      options.onCreated({ projectId: current.projectId, parent: current.parent, focusRoom: result.focusRoom, open });
    } catch (error) {
      if (draft.value?.sequence !== current.sequence) return;
      draft.value = {
        ...draft.value,
        status: "editing",
        error: safeUserVisibleErrorDetail(error, "Could not create the focus room. Try again."),
      };
    }
  }

  /** Escape, or leaving the field empty. Nothing is sent. */
  function cancel(): void {
    const current = draft.value;
    if (!current || current.status !== "editing") return;
    if (options.reducedMotion?.()) {
      draft.value = null;
      return;
    }
    draft.value = { ...current, status: "closing" };
    clearTimer();
    timer = setTimeout(() => {
      if (draft.value?.sequence !== current.sequence) return;
      clearClosed();
      closedProjectId.value = current.projectId;
      closedTimer = setTimeout(clearClosed, CLOSE_MS * 3);
      finish(current.sequence);
    }, CLOSE_MS);
  }

  function clearClosed(): void {
    if (closedTimer) clearTimeout(closedTimer);
    closedTimer = null;
    closedProjectId.value = null;
  }

  /** The room list now holds the new room (or it took too long): the typed row goes. */
  function finish(draftSequence = draft.value?.sequence): void {
    if (!draft.value || draft.value.sequence !== draftSequence) return;
    clearTimer();
    draft.value = null;
  }

  /** The room's project left the sidebar, or the person signed out. */
  function discard(): void {
    clearTimer();
    draft.value = null;
  }

  return { draft, closedProjectId, start, setName, submit, cancel, finish, discard };
}
