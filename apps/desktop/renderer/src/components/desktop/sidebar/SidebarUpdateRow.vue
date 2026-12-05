<template>
  <div v-if="view" class="sidebar-update" :data-state="view.state" data-testid="sidebar-update-status">
    <button
      class="sidebar-row sidebar-settings-row sidebar-update-card"
      type="button"
      :data-action="Boolean(view.action)"
      @click="$emit('open')"
    >
      <UpdateRing :state="view.state" :progress="view.progress" />
      <span class="update-copy">
        <Transition name="update-swap" mode="out-in">
          <span :key="view.title" class="update-title">{{ view.title }}</span>
        </Transition>
        <Transition name="update-swap" mode="out-in">
          <span v-if="view.detail" :key="view.detailKey" class="update-detail">{{ view.detail }}</span>
        </Transition>
      </span>
    </button>
    <Transition name="update-action">
      <button
        v-if="view.action"
        class="sidebar-update-action"
        type="button"
        :data-confirming="confirming"
        data-testid="sidebar-update-restart"
        @click="restart"
      >
        <!-- Both labels share one cell, so the button never changes width. -->
        <span :aria-hidden="confirming">Restart</span>
        <span :aria-hidden="!confirming">Confirm</span>
      </button>
    </Transition>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { DesktopUpdateStatus } from "../../../../../electron/ipc-types";
import UpdateRing from "../settings/UpdateRing.vue";
import { classifyInstallFailure } from "../../../domain/update-errors";
import "./sidebar-update-row.css";

const props = defineProps<{ status: DesktopUpdateStatus | null }>();
const emit = defineEmits<{ open: []; install: [] }>();

type View = {
  state: "downloading" | "ready" | "installing" | "error";
  title: string;
  /** Null: the row is one line. */
  detail: string | null;
  /** Changes with the words, not with every progress tick. */
  detailKey: string;
  progress: number;
  action: boolean;
};

function megabytes(bytes: number): string {
  const value = bytes / 1_000_000;
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} MB`;
}

const confirming = ref(false);

const view = computed<View | null>(() => {
  const status = props.status;
  if (!status) return null;
  const version = status.availableVersion;
  const progress = status.downloadProgress;
  if (status.phase === "downloading") {
    const share = progress?.percent ? Math.min(1, Math.max(0, progress.percent / 100)) : 0;
    if (status.error && status.downloadAttempt && status.downloadAttemptLimit) {
      return { state: "downloading", title: "Reconnecting", detail: `Attempt ${status.downloadAttempt} of ${status.downloadAttemptLimit}`, detailKey: "retry", progress: share, action: false };
    }
    const detail = progress?.total
      ? `${megabytes(progress.transferred)} of ${megabytes(progress.total)}${progress.bytesPerSecond ? ` · ${megabytes(progress.bytesPerSecond)}/s` : ""}`
      : "Starting the download";
    return { state: "downloading", title: "Downloading update", detail, detailKey: "transfer", progress: share, action: false };
  }
  // A busy agent kept the restart from starting: still ready, not an error.
  const waiting = status.phase === "ready" && status.failureStage === "install" && Boolean(status.error)
    && ["deferred", "maintenance"].includes(classifyInstallFailure(status.error, status.installFailure).kind);
  if (status.phase === "ready" && (!status.error || waiting)) {
    return {
      state: "ready",
      title: "Update ready",
      // One line: the Restart button says the rest, and the sidebar is too
      // narrow for more without cutting it off.
      detail: confirming.value ? "Running agents will stop" : waiting ? "Waiting for agents" : null,
      detailKey: confirming.value ? "confirm" : waiting ? "waiting" : "ready",
      progress: 1,
      action: true,
    };
  }
  if (status.phase === "installing") {
    return {
      state: "installing",
      title: "Restarting",
      detail: status.agentsSurviveInstall === false ? "Stopping running agents" : "Your agents keep running",
      detailKey: "installing",
      progress: .28,
      action: false,
    };
  }
  if ((status.phase === "ready" && status.error) || (status.phase === "error" && version)) {
    return { state: "error", title: "Update paused", detail: "Open Updates to retry", detailKey: "error", progress: 1, action: false };
  }
  return null;
});

watch(() => view.value?.state, () => { confirming.value = false; });

// Where an update stops running agents (Windows), the first click asks again.
function restart(): void {
  if (props.status?.agentsSurviveInstall === false && !confirming.value) {
    confirming.value = true;
    return;
  }
  confirming.value = false;
  emit("install");
}
</script>
