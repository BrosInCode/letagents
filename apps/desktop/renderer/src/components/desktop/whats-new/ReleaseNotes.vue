<template>
  <!-- One release's changes, in short groups by kind under a quiet label.
       Shared by the What's new sheet and Settings → Updates. -->
  <div class="whats-new-items">
    <section
      v-for="group in groups"
      :key="group.kind"
      class="whats-new-group"
      :data-kind="group.kind"
    >
      <h4 class="whats-new-group-label">{{ WHATS_NEW_KIND_LABEL[group.kind] }}</h4>
      <ol>
        <li
          v-for="entry in group.items"
          :key="entry.item.title"
          class="whats-new-item"
          :style="{ '--item-index': entry.index }"
        >
          <h3>{{ entry.item.title }}</h3>
          <p>{{ entry.item.body }}</p>
          <button
            v-if="entry.item.action && entry.item.action.target !== here"
            class="whats-new-action"
            type="button"
            @click="$emit('action', entry.item.action.target)"
            @pointerenter="$emit('action-pointer', $event)"
          >
            <span>{{ entry.item.action.label }}</span>
            <ArrowRight aria-hidden="true" />
          </button>
        </li>
      </ol>
    </section>
  </div>
</template>

<script setup lang="ts">
import { ArrowRight } from "@lucide/vue";
import { computed } from "vue";
import { WHATS_NEW_KIND_LABEL, type WhatsNewKind, type WhatsNewRelease, type WhatsNewTarget } from "../../../domain/whats-new";
import "./whats-new.css";

const props = defineProps<{
  release: WhatsNewRelease;
  /** The page these notes sit on: a link to it is left out. */
  here?: WhatsNewTarget | null;
}>();
defineEmits<{ action: [target: WhatsNewTarget]; "action-pointer": [event: PointerEvent] }>();

// Groups by kind, in the order the notes first use each kind: the notes list
// the change that matters most first.
const groups = computed(() => {
  let index = 0;
  const kinds = [...new Set(props.release.items.map((item) => item.kind))] as WhatsNewKind[];
  return kinds.map((kind) => ({
    kind,
    items: props.release.items.filter((item) => item.kind === kind).map((item) => ({ item, index: index++ })),
  }));
});
</script>
