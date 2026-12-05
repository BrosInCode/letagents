import electron from "electron";
import electronUpdaterModule, { type ProgressInfo, type UpdateInfo } from "electron-updater";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { isIsolatedDesktopPreview } from "#provider-runtime/preview-mode.js";
import type { DesktopUpdateStatus } from "../ipc-types.js";
import {
  DesktopUpdaterController,
  desktopUpdateFeedBaseUrl,
  forgetSquirrelStagedUpdate,
  listenersAddedBy,
  updaterConfigNamesPublisher,
} from "./desktop-updater.js";
import { supervisorDaemonClient } from "./supervisor-daemon.js";
import { supervisorGrantCoordinator } from "./supervisor-grant-coordinator.js";
import { DesktopUpdateDiagnosticLog } from "./update-diagnostics.js";
import {
  clearInstallAttempt,
  compareReleaseVersions,
  previousLaunchVersion,
  readInstallAttempt,
  resolveInstallAttempt,
  writeInstallAttempt,
} from "./update-install-record.js";
import { onDesktopReleaseAnnounced } from "./release-announcements.js";
import { emitToMainWindow, focusMainWindow } from "./window.js";

const electronRuntime = electron as Partial<typeof import("electron")>;
const { app, Notification } = electronRuntime;
const updateIntervalMs = 6 * 60 * 60 * 1000;

let initialized = false;
let scheduledUpdateCheck: NodeJS.Timeout | null = null;
let notifiedReleaseName: string | null = null;
let updateDiagnostics: DesktopUpdateDiagnosticLog | null = null;
let stopReleaseAnnouncements: (() => void) | null = null;
/** Where a restart records the version it is about to install (set once the app is ready). */
let installAttemptPath: string | null = null;
let pendingLaunch: { updatedFrom: string | null; failedInstallVersion: string | null } | null = null;
/**
 * The listeners electron-updater added to Squirrel for this restart. A
 * cancelled restart removes them, so a late Squirrel answer does not quit
 * the app. (Squirrel.Mac may then still install a staged update at the next
 * quit, without the agent handoff, the same path as a manual install.)
 */
let pendingInstallListeners: Array<(...args: unknown[]) => void> = [];

function nativeAutoUpdater() {
  return (electron as Partial<typeof import("electron")>).autoUpdater ?? null;
}

function desktopAutoUpdater() {
  return electronUpdaterModule.autoUpdater;
}

function updatesSupported(): boolean {
  return !isIsolatedDesktopPreview() && (process.platform === "darwin" || process.platform === "win32")
    && app?.isPackaged === true
    && Boolean(desktopUpdateFeedBaseUrl(process.arch, process.platform));
}

function unsupportedReason(): string | null {
  if (isIsolatedDesktopPreview()) return "Automatic updates are disabled in this isolated preview.";
  if (process.platform !== "darwin" && process.platform !== "win32") {
    return "Automatic updates currently require macOS or Windows.";
  }
  if (app?.isPackaged !== true) return "Automatic updates run only in signed production builds.";
  if (!desktopUpdateFeedBaseUrl(process.arch, process.platform)) {
    return `Automatic updates do not have a release feed for the ${process.arch} architecture.`;
  }
  return null;
}

/**
 * Whether this build installs code-signed releases, read from the build
 * itself. macOS: Squirrel.Mac installs an update only when its code signature
 * matches the running app's, so a packaged build that can update is signed.
 * Windows: electron-updater checks an installer's Authenticode signature
 * only when the packaged app-update.yml names a publisherName, which
 * createDesktopUpdaterConfig adds once Windows builds are signed.
 */
function releaseSigned(): boolean {
  if (process.platform === "darwin") return true;
  if (process.platform !== "win32" || !process.resourcesPath) return false;
  try {
    return updaterConfigNamesPublisher(readFileSync(join(process.resourcesPath, "app-update.yml"), "utf8"));
  } catch {
    return false;
  }
}

/**
 * Whether running agents keep running while an update installs. On macOS the
 * update retires only the supervisor daemon, and the next version adopts the
 * agents. On Windows the installer stops every program running from the
 * install's resources folder, the process-tree helpers that own agents too.
 */
function agentsSurviveInstall(): boolean {
  return process.platform !== "win32";
}

function publishStatus(status: DesktopUpdateStatus): void {
  emitToMainWindow("desktop:updates:status-changed", status);
  if (status.phase !== "ready") return;
  const releaseKey = status.releaseName || status.availableVersion || "downloaded";
  if (releaseKey === notifiedReleaseName || !Notification?.isSupported()) return;
  notifiedReleaseName = releaseKey;
  const notification = new Notification({
    title: "LetAgents update ready",
    body: `${status.releaseName || "A new version"} is downloaded. Restart when you are ready.`,
  });
  notification.on("click", () => {
    focusMainWindow();
    emitToMainWindow("desktop:ui:open-updates", null);
  });
  notification.show();
}

function updateBaseUrl(): string {
  const configuredBaseUrl = process.env.LETAGENTS_DESKTOP_UPDATE_BASE_URL?.trim();
  const baseUrl = configuredBaseUrl || desktopUpdateFeedBaseUrl(process.arch, process.platform);
  if (!baseUrl) throw new Error(`No desktop update feed is configured for the ${process.arch} architecture.`);
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error("The desktop update feed must be an absolute HTTPS URL.");
  }
  if (parsed.protocol !== "https:") throw new Error("The desktop update feed must use HTTPS.");
  if (!parsed.pathname.endsWith("/")) parsed.pathname += "/";
  return parsed.toString();
}

function releaseNotes(info: UpdateInfo): string | null {
  if (typeof info.releaseNotes === "string") return info.releaseNotes.trim() || null;
  if (Array.isArray(info.releaseNotes)) {
    const notes = info.releaseNotes.map((entry) => entry.note?.trim()).filter(Boolean);
    return notes.length > 0 ? notes.join("\n\n") : null;
  }
  return null;
}

function updateSize(info: UpdateInfo): number | null {
  const zip = info.files.find((file) => file.url.endsWith(".zip")) || info.files[0];
  return Number.isFinite(zip?.size) && Number(zip.size) > 0 ? Number(zip.size) : null;
}

export const desktopUpdater = new DesktopUpdaterController({
  currentVersion: app?.getVersion?.() || process.env.npm_package_version || "0.0.0",
  supported: updatesSupported(),
  unsupportedReason: unsupportedReason(),
  releaseSigned: updatesSupported() && releaseSigned(),
  agentsSurviveInstall: agentsSurviveInstall(),
  checkForUpdates: async () => {
    const result = await desktopAutoUpdater().checkForUpdates();
    if (!result) return null;
    return {
      isUpdateAvailable: result.isUpdateAvailable,
      version: result.updateInfo.version,
      releaseName: result.updateInfo.releaseName || `LetAgents ${result.updateInfo.version}`,
      releaseNotes: releaseNotes(result.updateInfo),
      total: updateSize(result.updateInfo),
    };
  },
  downloadUpdate: () => desktopAutoUpdater().downloadUpdate(),
  prepareForInstall: () => supervisorDaemonClient.prepareForApplicationUpdate(),
  recoverAfterInstallFailure: async () => {
    await supervisorDaemonClient.resumeAfterApplicationUpdateFailure();
    await supervisorGrantCoordinator.reconcileDesiredRunning();
  },
  quitAndInstall: () => {
    const native = nativeAutoUpdater();
    const quit = () => desktopAutoUpdater().quitAndInstall(false, true);
    if (!native) return quit();
    // Kept across restarts: a failed or cancelled restart's listener must
    // never quit the app later.
    pendingInstallListeners.push(...listenersAddedBy(native, "update-downloaded", quit));
  },
  abandonInstall: () => {
    const native = nativeAutoUpdater();
    for (const listener of pendingInstallListeners) native?.removeListener("update-downloaded", listener);
    pendingInstallListeners = [];
  },
  recordInstallAttempt: (version) => {
    if (!installAttemptPath || !version || !app?.getVersion) return;
    writeInstallAttempt(installAttemptPath, { version, fromVersion: app.getVersion(), at: new Date().toISOString() });
  },
  clearInstallAttempt: () => {
    if (installAttemptPath) clearInstallAttempt(installAttemptPath);
  },
  publish: publishStatus,
  diagnostic: (event) => updateDiagnostics?.append(event),
});

export function initializeDesktopUpdates(): void {
  if (initialized) return;
  initialized = true;
  if (!updatesSupported()) return;

  const electronUpdater = desktopAutoUpdater();
  electronUpdater.autoDownload = false;
  electronUpdater.autoInstallOnAppQuit = false;
  electronUpdater.autoRunAppAfterInstall = true;
  electronUpdater.allowDowngrade = false;
  electronUpdater.allowPrerelease = false;
  // Windows releases are one full NSIS installer (with a sidecar blockmap),
  // never a web installer and its separate package.
  if (process.platform === "win32") electronUpdater.disableWebInstaller = true;
  electronUpdater.logger = {
    debug: (...values: unknown[]) => console.debug("[desktop-updater]", ...values),
    info: (...values: unknown[]) => console.info("[desktop-updater]", ...values),
    warn: (...values: unknown[]) => console.warn("[desktop-updater]", ...values),
    error: (...values: unknown[]) => console.error("[desktop-updater]", ...values),
  };

  // What the last restart did, read before this launch logs anything.
  if (app?.getPath && app.getVersion) {
    const userData = app.getPath("userData");
    installAttemptPath = join(userData, "update-install-attempt.json");
    const logPath = join(userData, "logs", "desktop-updater.jsonl");
    const current = app.getVersion();
    const previous = previousLaunchVersion([logPath, `${logPath}.previous`]);
    const outcome = resolveInstallAttempt(readInstallAttempt(installAttemptPath), current, Date.now());
    if (outcome.kind === "installed" || outcome.kind === "stale") {
      try { clearInstallAttempt(installAttemptPath); } catch { /* resolved again next launch */ }
    }
    pendingLaunch = {
      updatedFrom: outcome.kind === "installed"
        ? outcome.fromVersion
        : previous && compareReleaseVersions(current, previous) > 0 ? previous : null,
      failedInstallVersion: outcome.kind === "not-applied" ? outcome.version : null,
    };
  }

  let feedUrl: string;
  try {
    feedUrl = updateBaseUrl();
    if (app?.getPath) {
      updateDiagnostics = new DesktopUpdateDiagnosticLog(
        join(app.getPath("userData"), "logs", "desktop-updater.jsonl"),
        {
          currentVersion: app.getVersion(),
          arch: process.arch,
          feedUrl,
        },
      );
    }
    electronUpdater.setFeedURL({ provider: "generic", url: feedUrl });
    if (pendingLaunch) desktopUpdater.noteLaunch(pendingLaunch);
  } catch (error) {
    void desktopUpdater.fail(error);
    return;
  }

  electronUpdater.on("download-progress", (progress: ProgressInfo) => {
    desktopUpdater.markDownloadProgress({
      percent: progress.percent,
      transferred: progress.transferred,
      total: progress.total,
      bytesPerSecond: progress.bytesPerSecond,
    });
  });
  electronUpdater.on("error", (error) => {
    // MacUpdater performs native Squirrel staging after quitAndInstall returns.
    // A late error must restore daemon supervision after the completed handoff.
    void desktopUpdater.fail(error);
  });
  electronUpdater.on("update-downloaded", (info) => {
    // A cancelled restart can leave Squirrel.Mac to finish staging the older
    // update; MacUpdater then keeps squirrelDownloadedUpdate set and would
    // install that staged bundle at the next restart. A new download clears
    // it, so the restart serves Squirrel the update that was just downloaded.
    forgetSquirrelStagedUpdate(electronUpdater);
    desktopUpdater.markDownloaded({
      releaseName: info.releaseName || `LetAgents ${info.version}`,
      releaseNotes: releaseNotes(info),
    });
  });
  // The server names its current release on the account stream when the
  // stream opens and when a newer one publishes: a newer one is checked for
  // at once. The timed check below stays for a signed-out app.
  stopReleaseAnnouncements = onDesktopReleaseAnnounced((version) => desktopUpdater.announceRelease(version));

  void desktopUpdater.check();
  scheduledUpdateCheck = setInterval(() => {
    void desktopUpdater.check();
  }, updateIntervalMs);
  scheduledUpdateCheck.unref();
}

export function stopDesktopUpdates(): void {
  if (scheduledUpdateCheck) clearInterval(scheduledUpdateCheck);
  scheduledUpdateCheck = null;
  stopReleaseAnnouncements?.();
  stopReleaseAnnouncements = null;
  updateDiagnostics?.close();
  updateDiagnostics = null;
}

export function assertDesktopUpdateMutationAllowed(): void {
  if (desktopUpdater.isInstalling()) {
    throw new Error("LetAgents is preparing a downloaded update. Wait for the app to restart before changing agent state.");
  }
}
