<template>
  <div
    class="room-row room-focus sidebar-focus-draft"
    :data-state="draft.status"
    :data-error="draft.error ? 'true' : undefined"
    :aria-busy="busy ? 'true' : 'false'"
    data-testid="sidebar-focus-room-draft"
    @mousedown="focusInputFromRow"
  >
    <span class="sidebar-child-icon sidebar-focus-draft-icon" aria-hidden="true">
      <MessageSquare class="sidebar-focus-draft-glyph" />
      <span class="sidebar-focus-draft-spinner"></span>
    </span>
    <input
      ref="inputElement"
      class="sidebar-focus-draft-input"
      type="text"
      :value="draft.name"
      :readonly="busy"
      :maxlength="SIDEBAR_FOCUS_ROOM_NAME_MAX_LENGTH"
      placeholder="Name the focus room"
      :aria-label="`New focus room in ${parentTitle}`"
      :aria-describedby="draft.error ? errorId : undefined"
      :aria-invalid="draft.error ? 'true' : undefined"
      autocomplete="off"
      spellcheck="false"
      enterkeyhint="done"
      data-testid="sidebar-focus-room-draft-input"
      @input="emit('update:name', ($event.target as HTMLInputElement).value)"
      @keydown="handleKeydown"
      @blur="handleBlur"
    />
    <p
      v-if="draft.error"
      :id="errorId"
      class="sidebar-focus-draft-error"
      role="alert"
      data-testid="sidebar-focus-room-draft-error"
    >
      {{ draft.error }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { MessageSquare } from "@lucide/vue";
import { computed, nextTick, onMounted, ref, watch } from "vue";
import {
  SIDEBAR_FOCUS_ROOM_NAME_MAX_LENGTH,
  focusIsFreeForField,
  sidebarFocusRoomDraftKeyAction,
  type SidebarFocusRoomDraft,
} from "../../../composables/useSidebarFocusRoomDraft";

const props = defineProps<{
  draft: SidebarFocusRoomDraft;
  parentTitle: string;
}>();

const emit = defineEmits<{
  "update:name": [name: string];
  submit: [];
  /** Leaving the field empty. */
  cancel: [];
  /** Escape: the field closes and focus goes back to its main room's row. */
  escape: [];
}>();

const inputElement = ref<HTMLInputElement | null>(null);
const busy = computed(() => props.draft.status === "creating" || props.draft.status === "created");
const errorId = computed(() => `sidebar-focus-room-draft-error-${props.draft.sequence}`);

function focusInput(): void {
  const input = inputElement.value;
  if (!input || props.draft.status !== "editing") return;
  input.focus({ preventScroll: true });
  input.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function focusInputFromRow(event: MouseEvent): void {
  if (event.target === inputElement.value) return;
  event.preventDefault();
  focusInput();
}

function handleKeydown(event: KeyboardEvent): void {
  const action = sidebarFocusRoomDraftKeyAction(event, props.draft.status);
  if (!action) return;
  event.preventDefault();
  event.stopPropagation();
  if (action === "submit") emit("submit");
  else emit("escape");
}

// Leaving an empty field closes it; a typed name stays until Enter or Escape.
// Switching to another app also blurs the field, but the window then no longer
// has focus: keep the field, and the browser gives it focus back on return.
function handleBlur(): void {
  if (typeof document !== "undefined" && !document.hasFocus()) return;
  if (props.draft.status === "editing" && !props.draft.name.trim()) emit("cancel");
}

onMounted(() => void nextTick(focusInput));
// A failed create gives the field back with the name still in it, unless the
// person has gone on to type somewhere else meanwhile.
watch(() => props.draft.error, (error) => {
  if (!error) return;
  void nextTick(() => {
    if (focusIsFreeForField(document.activeElement, document.body, inputElement.value)) focusInput();
  });
});
// "New focus room" again on a room whose field is open puts the caret back in
// it, after the closing menu has given focus back to the room's row.
watch(() => props.draft.focusRequest, () => void nextTick(focusInput));

defineExpose({ focusInput });
</script>
