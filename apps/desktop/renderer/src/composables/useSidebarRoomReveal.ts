import { nextTick, onMounted, watch, type Ref } from "vue";
import type { ProjectGroup, RoomEntry, SidebarEntry } from "../components/desktop/types";
import { sidebarRowFullyVisible } from "../domain/sidebar-active-dock";
import { orderedSidebarChildRooms as projectChildRooms } from "../domain/sidebar-room-order";

/** Keeps the open room's row in view, and finds a room's row in the sidebar. */
export function useSidebarRoomReveal(
  props: Readonly<{
    activeEntry: SidebarEntry;
    projectEntries: ProjectGroup[];
    revealRequest?: { entryId: string; sequence: number } | null;
  }>,
  options: {
    sidebarElement: Ref<HTMLElement | null>;
    /** The scrolled list of pinned rooms and rooms. */
    roomSectionsElement: Ref<HTMLElement | null>;
    /** Opens the section and the project that hide a room's row. */
    revealSearchResult: (entry: RoomEntry) => void;
  },
) {
  const { sidebarElement, roomSectionsElement, revealSearchResult } = options;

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

  onMounted(() => { requestActiveEntryReveal(props.activeEntry.id); });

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

  return { sidebarRow, endStartupReveal };
}
