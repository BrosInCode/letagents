<template>
  <section class="settings-panel update-page" data-testid="settings-updates-panel">
    <header class="update-status" :data-state="hero.ring" data-testid="settings-update-card">
      <UpdateRing class="update-status-ring" :state="hero.ring" :progress="hero.progress" />
      <div class="update-status-copy">
        <!-- Only the title is announced: the detail line carries download
             progress, which would repeat on every tick in a live region. -->
        <div class="update-status-title" role="status" aria-live="polite" aria-atomic="true">
          <Transition name="update-swap" mode="out-in">
            <h2 :key="hero.title">{{ hero.title }}</h2>
          </Transition>
        </div>
        <Transition name="update-swap" mode="out-in">
          <p :key="hero.detailKey" :data-alert="hero.alert || null">{{ hero.detail }}</p>
        </Transition>
        <p
          v-if="confirmingInstall"
          class="update-status-confirm"
          role="alert"
          data-testid="install-desktop-update-agents-warning"
        >Running agents on this computer will stop. Restart anyway?</p>
        <div v-if="hero.raw || hero.manual" class="update-error-tools">
          <button
            v-if="hero.raw"
            class="update-text-button"
            type="button"
            :aria-expanded="detailsOpen"
            aria-controls="update-error-details"
            @click="detailsOpen = !detailsOpen"
          >{{ detailsOpen ? "Hide details" : "Show details" }}</button>
          <button
            v-if="hero.manual"
            class="update-text-button"
            type="button"
            @click="openManualDownload"
          >Download from letagents.chat <ArrowUpRight aria-hidden="true" /></button>
        </div>
        <div v-if="hero.raw" class="update-error-details" :data-open="detailsOpen">
          <div id="update-error-details" :inert="!detailsOpen">
            <code>{{ hero.raw }}</code>
            <button class="update-text-button" type="button" @click="copyDetails(hero.raw)">{{ copied ? "Copied" : "Copy" }}</button>
          </div>
        </div>
      </div>
      <div v-if="heroAction || confirmingInstall" class="update-status-actions">
        <button
          v-if="confirmingInstall"
          class="update-button"
          data-variant="quiet"
          type="button"
          data-testid="cancel-desktop-update"
          @click="confirmingInstall = false"
        >Cancel</button>
        <button
          v-if="heroAction"
          class="update-button"
          :data-variant="heroAction.primary ? 'primary' : 'quiet'"
          type="button"
          :disabled="heroAction.disabled"
          :data-testid="heroAction.testId"
          @click="heroAction.run()"
        >{{ heroAction.label }}</button>
      </div>
    </header>

    <section
      v-if="desktopIpc.maintenance && (serviceFailed || maintenanceHeld)"
      class="update-service"
      data-testid="service-recovery"
      :data-ready="maintenanceReady"
    >
      <div class="update-service-copy">
        <p class="update-service-label">Background service</p>
        <h3>{{ maintenanceReady
          ? "Agent supervision is paused"
          : maintenanceHeld ? "Waiting for the background service" : "Still stuck?" }}</h3>
        <p>{{ maintenanceReady
          ? "Your work is saved. Install the update now, or resume supervision. Agents started outside LetAgents may still be running."
          : maintenanceHeld ? "It is restarting. Check again in a moment. Your work is saved."
          : "Force a restart of LetAgents with agent supervision paused. Your work is saved." }}</p>
        <p v-if="maintenanceError" role="alert" data-alert>{{ maintenanceError }}</p>
      </div>
      <div class="update-status-actions">
        <button v-if="maintenanceHeld && !maintenanceReady" type="button" class="update-button" data-variant="quiet"
          :disabled="maintenanceBusy" data-testid="refresh-service-status" @click="refreshMaintenance">Check again</button>
        <button v-if="maintenanceReady" type="button" class="update-button" data-variant="primary"
          :disabled="maintenanceBusy" data-testid="resume-supervision" @click="restartService(true)">Resume supervision</button>
        <button v-if="!maintenanceReady" type="button" class="update-button" data-variant="quiet" :disabled="maintenanceBusy"
          data-testid="force-restart-service" @click="restartService(false)">{{ maintenanceBusy ? "One moment…" : "Force restart" }}</button>
      </div>
    </section>

    <section v-if="lead" class="update-notes" aria-labelledby="update-notes-title" data-testid="settings-whats-new">
      <div class="update-notes-head">
        <h3 id="update-notes-title">{{ lead.heading }}</h3>
        <span>{{ formatReleaseDate(lead.release.date) }}</span>
      </div>
      <ReleaseNotes :release="lead.release" here="settings:updates" @action="(target) => $emit('action', target)" />
    </section>

    <section v-if="earlier.length" class="update-history" aria-label="Earlier versions">
      <h3 class="update-history-title">Earlier versions</h3>
      <div
        v-for="release in earlier"
        :key="release.version"
        class="whats-new-release update-history-release"
        :data-open="opened[release.version] === true"
      >
        <button
          class="update-history-row"
          type="button"
          :aria-expanded="opened[release.version] === true"
          :aria-controls="`update-history-${release.version}`"
          @click="opened[release.version] = !opened[release.version]"
        >
          <span class="update-history-version">{{ release.version }}</span>
          <span class="update-history-headline">
            {{ release.headline }}
            <span v-if="release.version === installedVersion && lead?.release.version !== installedVersion" class="update-history-installed">· Installed</span>
          </span>
          <span class="update-history-date">{{ formatReleaseDate(release.date) }}</span>
          <ChevronDown class="update-history-chevron" aria-hidden="true" />
        </button>
        <div class="whats-new-items-frame">
          <div :id="`update-history-${release.version}`" class="update-history-notes" :inert="opened[release.version] !== true">
            <ReleaseNotes :release="release" here="settings:updates" @action="(target) => $emit('action', target)" />
          </div>
        </div>
      </div>
    </section>
  </section>
</template>

<script setup lang="ts">
import { ArrowUpRight, ChevronDown } from "@lucide/vue";
import { computed, onMounted, reactive, ref, watch } from "vue";
import { desktopIpc } from "../../../../ipc/index.js";
import type { DesktopAppInfo, DesktopUpdateStatus } from "../../../../../../electron/ipc-types";
import UpdateRing, { type UpdateRingState } from "../UpdateRing.vue";
import ReleaseNotes from "../../whats-new/ReleaseNotes.vue";
import { safeUserVisibleErrorDetail } from "../../../../domain/user-visible-error";
import { compareVersions, formatReleaseDate, type WhatsNewRelease, type WhatsNewTarget } from "../../../../domain/whats-new";
import { classifyInstallFailure, describeUpdateError, MANUAL_DOWNLOAD_URL } from "../../../../domain/update-errors";
import "./settings-updates.css";

const props = defineProps<{
  appInfo: DesktopAppInfo | null;
  updateStatus: DesktopUpdateStatus | null;
  /** The notes of the update that downloads or waits for a restart, when its feed carries them. */
  upcomingRelease?: WhatsNewRelease | null;
  /** Every release the app ships notes for, newest first. */
  releases?: WhatsNewRelease[];
}>();

const emit = defineEmits<{
  check: [];
  install: [];
  "cancel-install": [];
  action: [target: WhatsNewTarget];
}>();

// Where an update stops running agents (Windows), the first click says so
// and asks again before the app restarts.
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

type HeroAction = { label: string; primary: boolean; disabled?: boolean; testId: string; run: () => void };
type Hero = {
  ring: UpdateRingState;
  progress: number | null;
  title: string;
  detail: string;
  /** Changes with the words, not with every progress tick. */
  detailKey: string;
  /** An error: the detail reads as a problem, not a status. */
  alert?: boolean;
  /** The updater's own words, behind "Show details". */
  raw?: string | null;
  /** The website installer gets around this failure. */
  manual?: boolean;
  action: HeroAction | null;
};

function megabytes(bytes: number): string {
  const value = bytes / 1_000_000;
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} MB`;
}

const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const lastChecked = computed(() => {
  const at = props.updateStatus?.lastCheckedAt ? Date.parse(props.updateStatus.lastCheckedAt) : NaN;
  if (!Number.isFinite(at)) return null;
  const minutes = Math.round((at - Date.now()) / 60_000);
  if (Math.abs(minutes) < 1) return "just now";
  if (Math.abs(minutes) < 60) return relativeTime.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return relativeTime.format(hours, "hour");
  return relativeTime.format(Math.round(hours / 24), "day");
});

// The raw error, for support: folded, with Copy.
const detailsOpen = ref(false);
const copied = ref(false);
watch(() => props.updateStatus?.error, () => { detailsOpen.value = false; copied.value = false; });
async function copyDetails(text: string | null | undefined): Promise<void> {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    copied.value = true;
    window.setTimeout(() => { copied.value = false; }, 1600);
  } catch {
    copied.value = false;
  }
}
function openManualDownload(): void {
  void desktopIpc.app?.openExternalUrl?.(MANUAL_DOWNLOAD_URL);
}

const check = (label: string, primary = false): HeroAction => ({
  label, primary, testId: "check-desktop-update", run: () => emit("check"),
});

// The card says where things stand and offers the one action that moves them on.
const hero = computed<Hero>(() => {
  const status = props.updateStatus;
  const version = status?.availableVersion;
  const current = status?.currentVersion || props.appInfo?.appVersion || "";
  if (!status) {
    return { ring: "checking", progress: null, title: "Reading update status", detail: "One moment.", detailKey: "loading", action: null };
  }
  if (status.phase === "unsupported") {
    return { ring: "off", progress: null, title: "Updates are off in this build", detail: status.unsupportedReason || "This build does not update itself.", detailKey: "off", action: null };
  }
  if (status.phase === "checking") {
    return { ring: "checking", progress: null, title: "Checking for updates", detail: `LetAgents ${current}`, detailKey: "checking", action: { ...check("Checking…"), disabled: true } };
  }
  if (status.phase === "downloading") {
    const progress = status.downloadProgress;
    const share = progress?.percent ? progress.percent / 100 : 0;
    if (status.error && status.downloadAttempt && status.downloadAttemptLimit) {
      return { ring: "downloading", progress: share, title: "Reconnecting the download", detail: `Attempt ${status.downloadAttempt} of ${status.downloadAttemptLimit}. You can keep working.`, detailKey: "retry", action: null };
    }
    const detail = progress?.total
      ? `${megabytes(progress.transferred)} of ${megabytes(progress.total)}${progress.bytesPerSecond ? ` · ${megabytes(progress.bytesPerSecond)}/s` : ""}`
      : "Starting the download.";
    return { ring: "downloading", progress: share, title: version ? `Downloading ${version}` : "Downloading the update", detail, detailKey: "transfer", action: null };
  }
  // A restart that did not happen: why decides what the page says.
  if (status.phase === "ready" && status.failureStage === "install" && status.error) {
    const failure = classifyInstallFailure(status.error, status.installFailure);
    const restart: HeroAction = { label: "Restart to update", primary: true, testId: "install-desktop-update", run: requestInstall };
    if (failure.kind === "deferred" || failure.kind === "maintenance") {
      // The service kept the agents before the app quit: nothing failed, the update waits.
      return { ring: "ready", progress: null, title: `${version ?? "The update"} is ready`, detail: failure.detail, detailKey: "deferred", raw: status.error, action: restart };
    }
    if (failure.kind === "service") {
      return {
        ring: "error",
        progress: null,
        title: "The restart didn't finish",
        detail: `${failure.detail} You're still on ${current}.`,
        detailKey: "service-error",
        alert: true,
        raw: status.error,
        action: { ...restart, label: "Try again" },
      };
    }
    return {
      ring: "error",
      progress: null,
      title: `${version ?? "The update"} didn't install`,
      detail: `${failure.detail} Your agents are running on ${current}.`,
      detailKey: "installer-error",
      alert: true,
      raw: status.error,
      manual: failure.manualDownload,
      action: { ...restart, label: "Try again" },
    };
  }
  // The app came back on the old version: the system installer did not swap it.
  if (status.phase === "ready" && version && status.failedInstallVersion === version) {
    return {
      ring: "error",
      progress: null,
      title: `${version} didn't install`,
      detail: `LetAgents restarted, but the install did not go through, so you're still on ${current}.`,
      detailKey: "relaunch-error",
      alert: true,
      manual: true,
      action: { label: "Try again", primary: true, testId: "install-desktop-update", run: requestInstall },
    };
  }
  if (status.phase === "ready") {
    const agents = status.agentsSurviveInstall === false ? "Running agents stop for the restart." : "Your agents keep running.";
    return {
      ring: "ready",
      progress: null,
      title: version ? `${version} is ready` : "The update is ready",
      detail: `Restart to finish. ${agents}`,
      detailKey: "ready",
      action: { label: "Restart to update", primary: true, testId: "install-desktop-update", run: requestInstall },
    };
  }
  if (status.phase === "installing" && status.installStalled) {
    return {
      ring: "installing",
      progress: null,
      title: "The restart is taking longer than usual",
      detail: `Agent changes are on hold until it finishes. Cancel to keep working on ${current}.`,
      detailKey: "stalled",
      action: { label: "Cancel restart", primary: false, testId: "cancel-desktop-restart", run: () => emit("cancel-install") },
    };
  }
  if (status.phase === "installing") {
    return { ring: "installing", progress: null, title: "Restarting", detail: status.agentsSurviveInstall === false ? "Stopping running agents." : "Handing your agents to the new version.", detailKey: "installing", action: null };
  }
  if (status.phase === "error") {
    const download = status.failureStage === "download";
    const described = describeUpdateError(status.error, download ? "download" : "check");
    return {
      ring: "error",
      progress: null,
      title: download ? `${version ?? "The update"} didn't download` : "Couldn't check for updates",
      detail: download ? described.detail : `${described.detail} You're on ${current}.`,
      detailKey: download ? "download-error" : "check-error",
      alert: true,
      raw: status.error,
      manual: download && described.manualDownload,
      action: check(download ? "Retry download" : "Try again", true),
    };
  }
  return {
    ring: "current",
    progress: null,
    title: "You're up to date",
    detail: `LetAgents ${current}${lastChecked.value ? ` · checked ${lastChecked.value}` : ""}`,
    detailKey: `current-${lastChecked.value}`,
    action: check("Check for updates"),
  };
});


const installedVersion = computed(() => props.updateStatus?.currentVersion || props.appInfo?.appVersion || "");

// Every action that restarts asks again where the restart stops running
// agents (Windows), whatever state the page is in.
const heroAction = computed<HeroAction | null>(() => {
  const action = hero.value.action;
  if (!action || action.run !== requestInstall || !confirmingInstall.value) return action;
  return { ...action, label: "Stop agents & restart" };
});

// The notes that matter now: the update on its way, or the version you run.
const lead = computed(() => {
  const phase = props.updateStatus?.phase;
  const downloadFailed = phase === "error" && props.updateStatus?.failureStage === "download";
  if ((phase === "ready" || phase === "downloading" || downloadFailed) && props.upcomingRelease) {
    return { heading: `What's in ${props.upcomingRelease.version}`, release: props.upcomingRelease };
  }
  const installed = props.releases?.find((release) => release.version === installedVersion.value);
  return installed ? { heading: `New in ${installed.version}`, release: installed } : null;
});

// Every earlier release this app knows, folded; each opens in place.
const earlier = computed(() => (props.releases ?? []).filter((release) =>
  release.version !== lead.value?.release.version
  && (!installedVersion.value || compareVersions(release.version, installedVersion.value) <= 0)));
const opened = reactive<Record<string, boolean>>({});

// Force restart is offered only when the service itself failed: a busy agent
// that kept the restart from starting must not be interrupted by it.
const serviceFailed = computed(() => props.updateStatus?.failureStage === "install"
  && Boolean(props.updateStatus.error)
  && classifyInstallFailure(props.updateStatus.error, props.updateStatus.installFailure).kind === "service");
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
</script>
