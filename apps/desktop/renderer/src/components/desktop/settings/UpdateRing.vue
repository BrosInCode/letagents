<template>
  <!-- One ring for every update state: it fills while downloading, draws a
       check when ready or current, turns while checking or restarting. -->
  <svg
    class="update-ring"
    :data-state="state"
    viewBox="0 0 18 18"
    :role="state === 'downloading' ? 'progressbar' : undefined"
    :aria-hidden="state === 'downloading' ? undefined : 'true'"
    :aria-label="state === 'downloading' ? 'Update download progress' : undefined"
    :aria-valuemin="state === 'downloading' ? 0 : undefined"
    :aria-valuemax="state === 'downloading' ? 100 : undefined"
    :aria-valuenow="state === 'downloading' ? Math.round(arc * 100) : undefined"
  >
    <circle class="update-ring-track" cx="9" cy="9" r="7" pathLength="1" />
    <circle class="update-ring-arc" cx="9" cy="9" r="7" pathLength="1" :style="{ '--progress': arc }" />
    <path class="update-ring-check" d="M6.1 9.2 8.1 11.2 11.9 7" pathLength="1" />
    <path class="update-ring-alert" d="M9 5.7V9.4M9 12.2V12.3" />
  </svg>
</template>

<script setup lang="ts">
import { computed } from "vue";
import "./update-ring.css";

export type UpdateRingState = "checking" | "downloading" | "ready" | "current" | "installing" | "error" | "off";

const props = defineProps<{ state: UpdateRingState; progress?: number | null }>();

const arc = computed(() => {
  if (props.state === "downloading") return Math.min(1, Math.max(0, props.progress ?? 0));
  if (props.state === "checking" || props.state === "installing") return .28;
  if (props.state === "off") return 0;
  return 1;
});
</script>
