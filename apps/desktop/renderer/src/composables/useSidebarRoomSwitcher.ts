import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { RoomEntry, SidebarEntry } from "../components/desktop/types";
import { coordinateRoomSwitcherFocus, focusSwitchedRoomOnceRendered } from "../domain/room-switcher-focus";
import {
  canOpenRoomSwitcher,
  getRoomSwitcherAriaKeyShortcuts,
  getRoomSwitcherShortcutLabel,
} from "../domain/room-switcher-shortcut";

/**
 * "Find a room": opens the switcher from its button or its shortcut, and moves
 * focus into the chosen room once that room is on screen.
 */
export function useSidebarRoomSwitcher(
  props: Readonly<{
    activeEntry: SidebarEntry;
    selectionActive: boolean;
    batchActionBusy: string | null;
  }>,
  emit: {
    (event: "cancel-selection"): void;
    (event: "select-entry", entry: RoomEntry): void;
  },
  options: { closeRoomContextMenu: () => void; closeBackgroundContextMenu: () => void },
) {
  const { closeRoomContextMenu, closeBackgroundContextMenu } = options;
  const switcherOpen = ref(false);
  const switchShortcutLabel = getRoomSwitcherShortcutLabel();
  const switchAriaKeyShortcuts = getRoomSwitcherAriaKeyShortcuts();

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

  onMounted(() => {
    window.addEventListener("keydown", handleRoomSwitcherShortcut);
  });
  onBeforeUnmount(() => {
    window.removeEventListener("keydown", handleRoomSwitcherShortcut);
    cancelPendingSwitcherFocus?.();
  });

  return { switcherOpen, switchShortcutLabel, switchAriaKeyShortcuts, openRoomSwitcher, selectSwitchedRoom };
}
