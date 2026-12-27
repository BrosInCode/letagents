<template>
  <div class="sidebar-footer sidebar-selection-footer">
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
      @click="$emit('toggle-visible-selection')"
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
</template>

<script setup lang="ts">
import { Archive, Check, CheckCircle2, ListChecks, Pin, PinOff, X } from "@lucide/vue";
import { computed } from "vue";
import { resolveSidebarRoomBatchAction, type SidebarRoomBatchActionId } from "../../../domain/sidebar-room-selection";
import type { DesktopAuthStatus } from "../../../../../electron/ipc-types";
import type { RoomEntry } from "../types";

const props = defineProps<{
  /** The selected rooms the sidebar still lists; an action works on these. */
  selectedEntries: RoomEntry[];
  /** Every selected id, which the count shows. */
  selectedEntryIds: string[];
  visibleSelectableEntries: RoomEntry[];
  allVisibleSelected: boolean;
  primaryRoom: RoomEntry;
  authStatus: DesktopAuthStatus | null;
  batchActionBusy: SidebarRoomBatchActionId | null;
}>();

defineEmits<{
  "cancel-selection": [];
  "toggle-visible-selection": [];
  "batch-action": [action: SidebarRoomBatchActionId];
}>();

const readResolution = computed(() => batchResolution("mark-read"));
const pinResolution = computed(() => batchResolution("pin"));
const concludeResolution = computed(() => batchResolution("conclude"));
const hideResolution = computed(() => batchResolution("hide"));

function batchResolution(action: SidebarRoomBatchActionId) {
  const resolution = resolveSidebarRoomBatchAction({
    action,
    entries: props.selectedEntries,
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

</script>
