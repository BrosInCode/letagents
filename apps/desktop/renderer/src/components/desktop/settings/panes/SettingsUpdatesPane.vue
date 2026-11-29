<template>
  <section class="settings-panel settings-updates-panel" data-testid="settings-updates-panel">
    <article
      class="settings-update-card"
      :data-tone="presentation.tone"
    >
      <div class="settings-update-icon" aria-hidden="true">
        <Download v-if="updateStatus?.phase === 'downloading'" />
        <RefreshCw v-else-if="updateStatus?.phase === 'checking'" />
        <CircleCheck v-else-if="updateStatus?.phase === 'ready' || updateStatus?.phase === 'up-to-date'" />
        <TriangleAlert v-else-if="updateStatus?.phase === 'error'" />
        <Sparkles v-else />
      </div>
      <div class="settings-update-copy">
        <p>Desktop updates</p>
        <h2 role="status" aria-live="polite" aria-atomic="true">{{ presentation.title }}</h2>
        <span>{{ presentation.detail }}</span>
        <span
          v-if="confirmingInstall && updateStatus?.canInstall"
          role="alert"
          data-testid="install-desktop-update-agents-warning"
        >{{ agentsNotice }}</span>
        <div
          v-if="updateStatus?.phase === 'downloading'"
          class="settings-update-progress"
          role="progressbar"
          aria-label="Update download progress"
          aria-valuemin="0"
          aria-valuemax="100"
          :aria-valuenow="updateStatus.downloadProgress?.percent"
        >
          <span :style="{ width: `${updateStatus.downloadProgress?.percent ?? 14}%` }"></span>
        </div>
      </div>
      <div class="settings-update-actions">
        <button
          v-if="updateStatus?.canInstall"
          class="primary-button settings-action-button"
          type="button"
          data-testid="install-desktop-update"
          @click="requestInstall"
        >
          {{ confirmingInstall ? "Stop agents & update" : "Restart & update" }}
        </button>
        <button
          v-if="confirmingInstall && updateStatus?.canInstall"
          class="ghost-button settings-action-button"
          type="button"
          data-testid="cancel-desktop-update"
          @click="confirmingInstall = false"
        >
          Cancel
        </button>
        <button
          v-if="updateStatus && updateStatus.phase !== 'unsupported'"
          class="ghost-button settings-action-button"
          type="button"
          :disabled="!updateStatus?.canCheck"
          data-testid="check-desktop-update"
          @click="$emit('check')"
        >
          {{ updateStatus?.phase === "checking"
            ? "Checking..."
            : updateStatus?.failureStage === "download"
              ? "Retry download"
              : "Check now" }}
        </button>
      </div>
    </article>

    <article v-if="desktopIpc.maintenance && (restartFailed || maintenanceHeld)" class="settings-update-card" data-testid="service-recovery" data-tone="warning">
      <div class="settings-update-copy">
        <p>Background service</p>
        <h2>{{ maintenanceReady ? 'Supervision paused for maintenance' : maintenanceHeld ? 'Service maintenance requested' : 'Service recovery' }}</h2>
        <span>{{ maintenanceReady
          ? 'Saved work is preserved. You can install an update now, or resume supervision. Detached provider processes may still be running.'
          : maintenanceHeld ? 'Waiting for the restarted service. Refresh its status to check whether supervision can resume. Saved work is preserved.'
          : 'The normal restart failed. You can force restart LetAgents with supervision paused.' }}</span>
        <span v-if="maintenanceError" role="alert">{{ maintenanceError }}</span>
      </div>
      <div class="settings-update-actions">
        <button v-if="maintenanceHeld && !maintenanceReady" type="button" class="ghost-button settings-action-button"
          :disabled="maintenanceBusy" data-testid="refresh-service-status" @click="refreshMaintenance">Refresh service status</button>
        <button v-if="maintenanceReady" type="button" class="primary-button settings-action-button"
          :disabled="maintenanceBusy" data-testid="resume-supervision" @click="restartService(true)">Resume supervision</button>
        <button v-if="!maintenanceReady" type="button" class="ghost-button settings-action-button" :disabled="maintenanceBusy"
          data-testid="force-restart-service" @click="restartService(false)">{{ maintenanceBusy ? 'Please wait…' : 'Force restart service' }}</button>
      </div>
    </article>

    <div class="settings-control-list">
      <SettingsRow
        title="Installed version"
        :description="`LetAgents ${updateStatus?.currentVersion || appInfo?.appVersion || 'version unavailable'}`"
      >
        <template #action>
          <span
            class="state-pill"
            :data-state="updateStatus?.phase === 'unsupported' ? 'away' : 'connected'"
          >
            {{ updateStatus?.phase === "unsupported"
              ? "development build"
              : updateStatus?.releaseSigned ? "signed releases" : "unsigned releases" }}
          </span>
        </template>
      </SettingsRow>
      <SettingsRow
        title="Background checks"
        description="Checks at startup and every six hours. Updates download without interrupting your work."
      />
      <SettingsRow
        :title="updateStatus?.agentsSurviveInstall === false ? 'Running agents' : 'Keep agents running'"
        :description="agentsNotice"
      />
    </div>

    <p v-if="lastCheckedLabel" class="settings-privacy-note">
      Last checked {{ lastCheckedLabel }}.
    </p>
  </section>
</template>

<script setup lang="ts">
import { CircleCheck, Download, RefreshCw, Sparkles, TriangleAlert } from "@lucide/vue";
import { computed, onMounted, ref, watch } from "vue";
import { desktopIpc } from "../../../../ipc/index.js";
import type { DesktopAppInfo, DesktopUpdateStatus } from "../../../../../../electron/ipc-types";
import { desktopUpdateAgentsNotice, desktopUpdatePresentation } from "../../../../domain/desktop-update-status";
import SettingsRow from "../SettingsRow.vue";
import { safeUserVisibleErrorDetail } from "../../../../domain/user-visible-error";

const props = defineProps<{
  appInfo: DesktopAppInfo | null;
  updateStatus: DesktopUpdateStatus | null;
}>();

const emit = defineEmits<{
  check: [];
  install: [];
}>();

const presentation = computed(() => desktopUpdatePresentation(props.updateStatus));
const agentsNotice = computed(() => desktopUpdateAgentsNotice(props.updateStatus));
// Where an update stops running agents (Windows), the first Restart click
// says so and asks again before the app restarts.
const confirmingInstall = ref(false);
watch(() => props.updateStatus?.canInstall, (canInstall) => {
  if (!canInstall) confirmingInstall.value = false;
});
function requestInstall(): void {
  if (props.updateStatus?.agentsSurviveInstall === false && !confirmingInstall.value) {
    confirmingInstall.value = true;
    return;
  }
  confirmingInstall.value = false;
  emit("install");
}
const restartFailed = computed(() => props.updateStatus?.failureStage === 'install' && Boolean(props.updateStatus.error));
const maintenanceHeld = ref(false);
const maintenanceReady = ref(false);
const maintenanceBusy = ref(false);
const maintenanceError = ref<string | null>(null);
async function refreshMaintenance(): Promise<void> {
  try {
    const status = await desktopIpc.maintenance?.getStatus();
    maintenanceHeld.value = status?.held ?? false; maintenanceReady.value = status?.ready ?? false;
  }
  catch { maintenanceError.value = 'Could not read service maintenance status. Saved work has not been changed.'; }
}
async function restartService(resume: boolean): Promise<void> {
  if (maintenanceBusy.value) return;
  maintenanceBusy.value = true;
  maintenanceError.value = null;
  try {
    if (!desktopIpc.maintenance) throw new Error('Restart LetAgents Desktop to load service recovery controls.');
    await desktopIpc.maintenance.restart(resume);
  } catch (error) { maintenanceError.value = safeUserVisibleErrorDetail(error, 'Could not restart the service.'); }
  finally { maintenanceBusy.value = false; await refreshMaintenance(); }
}
onMounted(refreshMaintenance);
const lastCheckedLabel = computed(() => {
  if (!props.updateStatus?.lastCheckedAt) return null;
  const checkedAt = new Date(props.updateStatus.lastCheckedAt);
  if (Number.isNaN(checkedAt.valueOf())) return null;
  return checkedAt.toLocaleString();
});
</script>
