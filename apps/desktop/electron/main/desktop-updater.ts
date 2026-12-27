import type { DesktopUpdateProgress, DesktopUpdateStatus } from "../ipc-types.js";

const supportedDesktopUpdateArchitectures = new Set(["arm64", "x64"]);
const supportedWindowsUpdateArchitectures = new Set(["x64"]);
const DEFAULT_DOWNLOAD_ATTEMPT_LIMIT = 3;
/**
 * A restart normally ends within a minute (the handoff, then Squirrel staging
 * the update, then the quit). Past this, the installer is taken to be stuck:
 * the restart can be cancelled and the agents taken back.
 */
const DEFAULT_INSTALL_STALL_MS = 90_000;
/**
 * Checks that a release announcement asks for start at most this often, so a
 * stream that reconnects again and again cannot loop on the update feed.
 */
const ANNOUNCED_CHECK_SPACING_MS = 60_000;
/**
 * The server announces a new release to every open app at once. Each app
 * waits a random part of this before it reads the feed, so the reads spread out.
 */
const ANNOUNCED_CHECK_MAX_JITTER_MS = 30_000;

/**
 * macOS feeds are named by architecture (`feeds/arm64`, `feeds/x64`); the
 * Windows feed names the platform too (`feeds/win32-x64`), so the two x64
 * feeds never share a folder. Matches createDesktopUpdaterConfig in
 * electron/scripts/release-metadata.mjs.
 */
export function desktopUpdateFeedBaseUrl(arch: string, platform: string = "darwin"): string | null {
  if (platform === "win32") {
    if (!supportedWindowsUpdateArchitectures.has(arch)) return null;
    return `https://downloads.letagents.chat/desktop/feeds/win32-${arch}`;
  }
  if (platform !== "darwin") return null;
  if (!supportedDesktopUpdateArchitectures.has(arch)) return null;
  return `https://downloads.letagents.chat/desktop/feeds/${arch}`;
}

/**
 * Whether a packaged app-update.yml names a publisherName. electron-updater's
 * NsisUpdater checks an installer's Authenticode signature only then, so it
 * is the Windows build's own record of whether its releases are signed.
 * package-artifact.mjs writes the file as JSON, which is also YAML.
 */
export function updaterConfigNamesPublisher(config: string): boolean {
  return /(?:^|[{,])\s*["']?publisherName["']?\s*:/m.test(config);
}

type Listener = (...args: unknown[]) => void;

/** Runs `start` and returns the listeners it added for `event`. */
export function listenersAddedBy(
  emitter: { listeners(event: string): Function[] },
  event: string,
  start: () => void,
): Listener[] {
  const before = new Set(emitter.listeners(event));
  start();
  return emitter.listeners(event).filter((listener) => !before.has(listener)) as Listener[];
}

/**
 * electron-updater 6.8.9 MacUpdater keeps `squirrelDownloadedUpdate` set
 * once Squirrel.Mac has staged an update, and its quitAndInstall then
 * installs that staged bundle without serving the newer file. A new download
 * clears it, so a restart after a cancelled one installs what was just
 * downloaded.
 */
export function forgetSquirrelStagedUpdate(updater: object): void {
  if ("squirrelDownloadedUpdate" in updater) (updater as { squirrelDownloadedUpdate: boolean }).squirrelDownloadedUpdate = false;
}

export interface DesktopDownloadedUpdate {
  releaseName?: string | null;
  releaseNotes?: string | null;
}

export interface DesktopAvailableUpdate extends DesktopDownloadedUpdate {
  version?: string | null;
  total?: number | null;
}

export interface DesktopUpdateCheckResult extends DesktopAvailableUpdate {
  isUpdateAvailable: boolean;
}

export type DesktopUpdateDiagnosticEvent = {
  event:
    | "release_announced"
    | "check_started"
    | "check_retry_scheduled"
    | "check_failed"
    | "update_not_available"
    | "update_available"
    | "download_started"
    | "download_retry_scheduled"
    | "download_failed"
    | "download_completed"
    | "install_started"
    | "install_failed"
    | "install_stalled"
    | "install_cancelled"
    | "install_not_applied";
  stage?: "check" | "download" | "install";
  attempt?: number;
  attemptLimit?: number;
  delayMs?: number;
  version?: string | null;
  detail?: string;
};

export interface DesktopUpdaterControllerOptions {
  currentVersion: string;
  supported: boolean;
  unsupportedReason?: string | null;
  /** The build installs code-signed releases. Defaults to false. */
  releaseSigned?: boolean;
  /** Running agents keep running while an update installs. Defaults to true. */
  agentsSurviveInstall?: boolean;
  checkForUpdates: () => Promise<DesktopUpdateCheckResult | null>;
  downloadUpdate: () => Promise<unknown>;
  prepareForInstall: () => Promise<void>;
  recoverAfterInstallFailure?: () => Promise<void>;
  quitAndInstall: () => void;
  /** Saves the version a restart is about to install, just before the app quits. */
  recordInstallAttempt?: (version: string | null) => void;
  /** Forgets that record: the restart failed in this session, or was cancelled. */
  clearInstallAttempt?: () => void;
  /** Stops a waiting installer from quitting the app later, after a cancelled restart. */
  abandonInstall?: () => void;
  /** How long a restart may run before it counts as stalled. Defaults to 90 s. */
  installStallMs?: number;
  /** Timers for the stall check. Default: setTimeout, unref'd. */
  setTimer?: (run: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  publish?: (status: DesktopUpdateStatus) => void;
  diagnostic?: (event: DesktopUpdateDiagnosticEvent) => void;
  transportAttemptLimit?: number;
  retryDelayMs?: (nextAttempt: number) => number;
  /** The random wait before a check that a release announcement asks for. Defaults to 0–30 s. */
  announcementDelayMs?: () => number;
  sleep?: (delayMs: number) => Promise<void>;
  now?: () => Date;
  /** A clock that only moves forward, in ms, for the spacing of announced checks. Defaults to performance.now(). */
  elapsedMs?: () => number;
}

function defaultSleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timeout = setTimeout(resolve, Math.max(0, delayMs));
    timeout.unref?.();
  });
}

function defaultRetryDelayMs(nextAttempt: number): number {
  return nextAttempt <= 2 ? 1_000 : 4_000;
}

function defaultAnnouncementDelayMs(): number {
  return Math.floor(Math.random() * ANNOUNCED_CHECK_MAX_JITTER_MS);
}

function normalizeProgress(progress: DesktopUpdateProgress): DesktopUpdateProgress {
  const total = Number.isFinite(progress.total) && progress.total > 0 ? Math.floor(progress.total) : 0;
  const transferred = Number.isFinite(progress.transferred) && progress.transferred > 0
    ? Math.min(Math.floor(progress.transferred), total || Number.MAX_SAFE_INTEGER)
    : 0;
  const derivedPercent = total > 0 ? (transferred / total) * 100 : 0;
  const percent = Number.isFinite(progress.percent) ? progress.percent : derivedPercent;
  return {
    percent: Math.max(0, Math.min(100, percent)),
    transferred,
    total,
    bytesPerSecond: Number.isFinite(progress.bytesPerSecond) && progress.bytesPerSecond > 0
      ? Math.floor(progress.bytesPerSecond)
      : 0,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error || "Unknown update error");
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.stack || error.message : errorMessage(error);
}

function retryableHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

function errorStatusCode(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  if (typeof statusCode === "number" && Number.isInteger(statusCode)) return statusCode;
  const code = (error as { code?: unknown }).code;
  if (typeof code !== "string") return null;
  const match = code.match(/^HTTP_ERROR_(\d{3})$/);
  return match ? Number(match[1]) : null;
}

export function isRetryableUpdateTransportError(error: unknown): boolean {
  const statusCode = errorStatusCode(error);
  if (statusCode !== null) return retryableHttpStatus(statusCode);
  const detail = errorDetail(error);
  const messageStatus = detail.match(/(?:HTTP status|status)\s+(\d{3})\b/i);
  if (messageStatus && retryableHttpStatus(Number(messageStatus[1]))) return true;
  return /(?:net::ERR_(?:CONNECTION_(?:CLOSED|RESET|ABORTED|TIMED_OUT)|NETWORK_CHANGED|INTERNET_DISCONNECTED|TIMED_OUT|HTTP2_PROTOCOL_ERROR|QUIC_PROTOCOL_ERROR|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED)|\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENETDOWN|ENETUNREACH|EHOSTUNREACH|UND_ERR_SOCKET|ERR_STREAM_PREMATURE_CLOSE)\b|socket hang up|network error|request timed out|(?:request|response) has been aborted by the server)/i.test(detail);
}

export function versionFromReleaseName(releaseName: string | null | undefined): string | null {
  const match = String(releaseName || "").match(/(?:^|\s|v)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s|$)/);
  return match?.[1] || null;
}

function releaseVersionParts(version: string): number[] | null {
  const match = version.trim().replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  return match ? match.slice(1, 4).map(Number) : null;
}

/**
 * Whether `candidate` is a newer release than `staged`. An unknown staged
 * version counts as older, so the newest release is staged again.
 */
export function isNewerReleaseVersion(candidate: string, staged: string | null | undefined): boolean {
  if (!staged) return true;
  const next = releaseVersionParts(candidate);
  const current = releaseVersionParts(staged);
  if (!next || !current) return candidate.trim() !== staged.trim();
  for (let index = 0; index < 3; index += 1) {
    if (next[index] !== current[index]) return next[index] > current[index];
  }
  return false;
}

export class DesktopUpdaterController {
  private status: DesktopUpdateStatus;
  private readonly options: DesktopUpdaterControllerOptions;
  private checkOperation: Promise<DesktopUpdateStatus> | null = null;
  private installOperation: Promise<DesktopUpdateStatus> | null = null;
  private installRecoveryOperation: Promise<DesktopUpdateStatus> | null = null;
  /** A check of the feed while a downloaded update waits for a restart. */
  private recheckingReady = false;
  /** The newest announced release that waits for its check. */
  private announcedVersion: string | null = null;
  private announcementRun: Promise<void> | null = null;
  private lastAnnouncedCheckAt: number | null = null;
  /** Whether the last failed download failed on the network, so a reconnect may try it again. */
  private downloadFailureRetryable = true;

  constructor(options: DesktopUpdaterControllerOptions) {
    this.options = options;
    this.status = this.withCapabilities({
      phase: options.supported ? "idle" : "unsupported",
      currentVersion: options.currentVersion,
      availableVersion: null,
      releaseName: null,
      releaseNotes: null,
      updateSize: null,
      downloadProgress: null,
      lastCheckedAt: null,
      error: null,
      failureStage: null,
      downloadAttempt: null,
      downloadAttemptLimit: null,
      unsupportedReason: options.supported
        ? null
        : options.unsupportedReason || "Automatic updates are unavailable in this build.",
      releaseSigned: options.supported && options.releaseSigned === true,
      agentsSurviveInstall: options.agentsSurviveInstall !== false,
      canCheck: false,
      canInstall: false,
      installFailure: null,
      installStalled: false,
      failedInstallVersion: null,
      updatedFrom: null,
    });
  }

  /**
   * What this launch learned about the last restart: it installed an update
   * from `updatedFrom`, or it was meant to install `failedInstallVersion` and
   * the app came back on an older version.
   */
  noteLaunch(launch: { updatedFrom?: string | null; failedInstallVersion?: string | null }): void {
    this.update({
      updatedFrom: launch.updatedFrom ?? null,
      failedInstallVersion: launch.failedInstallVersion ?? null,
    });
    if (launch.failedInstallVersion) {
      this.report({ event: "install_not_applied", stage: "install", version: launch.failedInstallVersion });
    }
  }

  /**
   * A stalled restart: stop waiting for the installer, take the agents back
   * and keep the downloaded update ready. Only a restart that has stalled can
   * be cancelled; before that, the handoff and installer are still working.
   */
  cancelInstall(): Promise<DesktopUpdateStatus> {
    if (this.status.phase !== "installing" || !this.status.installStalled) return Promise.resolve(this.getStatus());
    if (this.installRecoveryOperation) return this.installRecoveryOperation;
    this.installRecoveryOperation = this.cancelInstallOnce().finally(() => {
      this.installRecoveryOperation = null;
    });
    return this.installRecoveryOperation;
  }

  getStatus(): DesktopUpdateStatus {
    return {
      ...this.status,
      downloadProgress: this.status.downloadProgress ? { ...this.status.downloadProgress } : null,
    };
  }

  isInstalling(): boolean {
    return this.status.phase === "installing";
  }

  check(): Promise<DesktopUpdateStatus> {
    if (this.checkOperation) return this.checkOperation;
    if (!this.options.supported || ["installing", "downloading"].includes(this.status.phase)) {
      return Promise.resolve(this.getStatus());
    }
    // A downloaded update still checks the feed: a newer release replaces it,
    // so a restart never installs a version that already has a successor.
    const run = this.status.phase === "ready" ? () => this.recheckWhileReady() : () => this.checkOnce();
    // Defer the provider call until after the owning operation is recorded so
    // even a synchronously emitted electron-updater error is classified once.
    this.checkOperation = Promise.resolve().then(run).finally(() => {
      this.checkOperation = null;
    });
    return this.checkOperation;
  }

  /**
   * The server names `version` as its current release. When this app is
   * behind it, and no update of that version or newer is already downloading
   * or downloaded, check the feed soon. Announcements that arrive while a
   * check waits join it. The timed check stays for apps that hear none.
   */
  announceRelease(version: string): void {
    if (!this.options.supported) return;
    const announced = version.trim();
    if (!releaseVersionParts(announced) || !this.announcementNeedsCheck(announced)) return;
    if (this.announcedVersion && !isNewerReleaseVersion(announced, this.announcedVersion)) return;
    this.announcedVersion = announced;
    this.report({ event: "release_announced", stage: "check", version: announced });
    this.startAnnouncedChecks();
  }

  private startAnnouncedChecks(): void {
    if (this.announcementRun) return;
    const run: Promise<void> = this.checkAnnouncedReleases().then(() => true, () => {
      // A step that throws would throw again at once: forget the waiting
      // announcement instead of starting over, so the next one starts fresh.
      this.announcedVersion = null;
      return false;
    }).then((completed) => {
      if (this.announcementRun === run) this.announcementRun = null;
      // An announcement that came after the loop's last look, but before
      // this point, found the run still recorded and started none.
      if (completed && this.announcedVersion) this.startAnnouncedChecks();
    });
    this.announcementRun = run;
  }

  install(): Promise<DesktopUpdateStatus> {
    if (this.installOperation) return this.installOperation;
    if (this.status.phase !== "ready") return Promise.resolve(this.getStatus());
    this.installOperation = this.installOnce().finally(() => {
      this.installOperation = null;
    });
    return this.installOperation;
  }

  markChecking(): void {
    if (!this.options.supported || this.status.phase === "installing") return;
    this.update({ phase: "checking", error: null, failureStage: null });
  }

  markAvailable(update: DesktopAvailableUpdate = {}): void {
    if (!this.options.supported || this.status.phase === "installing") return;
    const version = update.version?.trim() || null;
    const releaseName = update.releaseName?.trim() || (version ? `LetAgents ${version}` : null);
    const total = Number.isFinite(update.total) && Number(update.total) > 0 ? Math.floor(Number(update.total)) : 0;
    this.update({
      phase: "downloading",
      availableVersion: version || versionFromReleaseName(releaseName),
      releaseName,
      releaseNotes: update.releaseNotes?.trim() || null,
      updateSize: total || null,
      // The signed manifest size describes the complete archive. Differential
      // network bytes are unknown until electron-updater reports real progress.
      downloadProgress: null,
      lastCheckedAt: this.now(),
      error: null,
      failureStage: null,
    });
  }

  markDownloadProgress(progress: DesktopUpdateProgress): void {
    if (!this.options.supported || this.status.phase === "installing") return;
    this.update({
      phase: "downloading",
      downloadProgress: normalizeProgress(progress),
      error: null,
      failureStage: null,
    });
  }

  markUpToDate(): void {
    if (!this.options.supported || this.status.phase === "installing") return;
    this.update({
      phase: "up-to-date",
      availableVersion: null,
      releaseName: null,
      releaseNotes: null,
      updateSize: null,
      downloadProgress: null,
      lastCheckedAt: this.now(),
      error: null,
      failureStage: null,
      downloadAttempt: null,
      downloadAttemptLimit: null,
    });
  }

  markDownloaded(update: DesktopDownloadedUpdate): void {
    if (!this.options.supported || this.status.phase === "installing") return;
    const releaseName = update.releaseName?.trim() || this.status.releaseName;
    const downloadProgress = this.status.downloadProgress?.total
      ? {
          ...this.status.downloadProgress,
          percent: 100,
          transferred: this.status.downloadProgress.total,
        }
      : this.status.downloadProgress;
    this.update({
      phase: "ready",
      availableVersion: versionFromReleaseName(releaseName) || this.status.availableVersion,
      releaseName,
      releaseNotes: update.releaseNotes?.trim() || this.status.releaseNotes,
      downloadProgress,
      lastCheckedAt: this.now(),
      error: null,
      failureStage: null,
      downloadAttempt: null,
      downloadAttemptLimit: null,
    });
  }

  fail(error: unknown): Promise<DesktopUpdateStatus> {
    if (!this.options.supported) return Promise.resolve(this.getStatus());
    if (this.status.phase === "installing") return this.recoverFromInstallFailure(error);
    // electron-updater emits an error event before rejecting the exact check or
    // download promise. The owning operation classifies that rejection once.
    if (this.checkOperation) return Promise.resolve(this.getStatus());
    if (this.status.phase === "ready") {
      // A late installer error, after the app took its agents back.
      this.update({
        error: this.status.error || errorMessage(error),
        failureStage: "install",
        installFailure: this.status.installFailure ?? "after-handoff",
        lastCheckedAt: this.now(),
      });
      return Promise.resolve(this.getStatus());
    }
    return Promise.resolve(this.failOperation(this.status.phase === "downloading" ? "download" : "check", error));
  }

  private async checkOnce(): Promise<DesktopUpdateStatus> {
    this.update({
      phase: "checking",
      availableVersion: null,
      releaseName: null,
      releaseNotes: null,
      updateSize: null,
      error: null,
      failureStage: null,
      downloadProgress: null,
      downloadAttempt: null,
      downloadAttemptLimit: null,
    });
    this.report({ event: "check_started", stage: "check" });
    const checked = await this.checkFeedWithRetries();
    if (!checked.ok) {
      return this.failOperation("check", checked.error, checked.attempt, checked.attemptLimit);
    }
    const result = checked.result;
    if (!result?.isUpdateAvailable) {
      this.markUpToDate();
      this.report({ event: "update_not_available", stage: "check" });
      return this.getStatus();
    }
    this.markAvailable(result);
    this.report({
      event: "update_available",
      stage: "check",
      version: result.version || versionFromReleaseName(result.releaseName),
    });
    return this.downloadAvailableUpdate();
  }

  /**
   * Check the feed while a downloaded update waits. The downloaded update
   * stays installable during the check and after a failed or empty one. Only
   * a release newer than the downloaded one starts a new download.
   */
  private async recheckWhileReady(): Promise<DesktopUpdateStatus> {
    const stagedVersion = this.status.availableVersion;
    this.recheckingReady = true;
    this.update({});
    this.report({ event: "check_started", stage: "check", version: stagedVersion });
    let checked: Awaited<ReturnType<DesktopUpdaterController["checkFeedWithRetries"]>>;
    try {
      checked = await this.checkFeedWithRetries();
    } finally {
      this.recheckingReady = false;
    }
    // The person chose Restart while the feed was read: install what is ready.
    if (this.status.phase !== "ready") {
      this.update({});
      return this.getStatus();
    }
    if (!checked.ok) {
      this.update({ lastCheckedAt: this.now() });
      this.report({
        event: "check_failed",
        stage: "check",
        attempt: checked.attempt,
        attemptLimit: checked.attemptLimit,
        version: stagedVersion,
        detail: errorDetail(checked.error),
      });
      return this.getStatus();
    }
    const result = checked.result;
    const version = result?.isUpdateAvailable
      ? result.version?.trim() || versionFromReleaseName(result.releaseName)
      : null;
    if (!result || !version || !isNewerReleaseVersion(version, stagedVersion)) {
      this.update({ lastCheckedAt: this.now() });
      this.report({ event: "update_not_available", stage: "check", version: stagedVersion });
      return this.getStatus();
    }
    this.markAvailable(result);
    this.report({ event: "update_available", stage: "check", version });
    return this.downloadAvailableUpdate();
  }

  /**
   * Runs the checks that announcements ask for: each after a random wait, so
   * apps that hear the same announcement do not all read the feed at once,
   * and at least ANNOUNCED_CHECK_SPACING_MS after the last one.
   */
  private async checkAnnouncedReleases(): Promise<void> {
    const sleep = this.options.sleep ?? defaultSleep;
    const announcementDelayMs = this.options.announcementDelayMs ?? defaultAnnouncementDelayMs;
    while (this.announcedVersion) {
      const sinceLastCheck = this.lastAnnouncedCheckAt === null
        ? Number.POSITIVE_INFINITY
        : this.elapsedMs() - this.lastAnnouncedCheckAt;
      const spacingMs = Math.min(ANNOUNCED_CHECK_SPACING_MS, ANNOUNCED_CHECK_SPACING_MS - sinceLastCheck);
      await sleep(Math.max(0, announcementDelayMs(), spacingMs));
      // A check that is already running may have read the feed before the release.
      await this.checkOperation?.catch(() => undefined);
      const version = this.announcedVersion;
      this.announcedVersion = null;
      if (!version || !this.announcementNeedsCheck(version)) continue;
      this.lastAnnouncedCheckAt = this.elapsedMs();
      await this.check().catch(() => undefined);
    }
  }

  /** Whether a check could still find `version`: this app and any update it holds are older, and nothing installs. */
  private announcementNeedsCheck(version: string): boolean {
    if (!isNewerReleaseVersion(version, this.options.currentVersion)) return false;
    const { phase, availableVersion } = this.status;
    if (phase === "installing" || phase === "unsupported") return false;
    if ((phase === "downloading" || phase === "ready") && availableVersion) {
      return isNewerReleaseVersion(version, availableVersion);
    }
    // A download that failed for a reason other than the network (a full
    // disk, a bad checksum) would fail again on each reconnect: only a newer
    // release, the timed check or a manual check tries that version again.
    if (phase === "error" && this.status.failureStage === "download" && !this.downloadFailureRetryable && availableVersion) {
      return isNewerReleaseVersion(version, availableVersion);
    }
    return true;
  }

  private async checkFeedWithRetries(): Promise<
    | { ok: true; result: DesktopUpdateCheckResult | null }
    | { ok: false; error: unknown; attempt: number; attemptLimit: number }
  > {
    const attemptLimit = this.transportAttemptLimit();
    const sleep = this.options.sleep ?? defaultSleep;
    const retryDelayMs = this.options.retryDelayMs ?? defaultRetryDelayMs;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return { ok: true, result: await this.options.checkForUpdates() };
      } catch (error) {
        if (attempt >= attemptLimit || !isRetryableUpdateTransportError(error)) {
          return { ok: false, error, attempt, attemptLimit };
        }
        const nextAttempt = attempt + 1;
        const delayMs = Math.max(0, retryDelayMs(nextAttempt));
        this.report({
          event: "check_retry_scheduled",
          stage: "check",
          attempt: nextAttempt,
          attemptLimit,
          delayMs,
          detail: errorDetail(error),
        });
        await sleep(delayMs);
      }
    }
  }

  private async downloadAvailableUpdate(): Promise<DesktopUpdateStatus> {
    const attemptLimit = this.transportAttemptLimit();
    const sleep = this.options.sleep ?? defaultSleep;
    const retryDelayMs = this.options.retryDelayMs ?? defaultRetryDelayMs;
    for (let attempt = 1; attempt <= attemptLimit; attempt += 1) {
      this.update({
        phase: "downloading",
        downloadAttempt: attempt,
        downloadAttemptLimit: attemptLimit,
        error: attempt === 1 ? null : this.status.error,
        failureStage: null,
      });
      this.report({
        event: "download_started",
        stage: "download",
        attempt,
        attemptLimit,
        version: this.status.availableVersion,
      });
      try {
        await this.options.downloadUpdate();
        if (this.status.phase !== "ready") this.markDownloaded({});
        this.report({
          event: "download_completed",
          stage: "download",
          attempt,
          attemptLimit,
          version: this.status.availableVersion,
        });
        return this.getStatus();
      } catch (error) {
        if (attempt >= attemptLimit || !isRetryableUpdateTransportError(error)) {
          return this.failOperation("download", error, attempt, attemptLimit);
        }
        const nextAttempt = attempt + 1;
        const delayMs = Math.max(0, retryDelayMs(nextAttempt));
        this.update({
          phase: "downloading",
          error: errorMessage(error),
          failureStage: null,
          downloadProgress: null,
          downloadAttempt: nextAttempt,
          downloadAttemptLimit: attemptLimit,
        });
        this.report({
          event: "download_retry_scheduled",
          stage: "download",
          attempt: nextAttempt,
          attemptLimit,
          delayMs,
          version: this.status.availableVersion,
          detail: errorDetail(error),
        });
        await sleep(delayMs);
      }
    }
    return this.getStatus();
  }

  private failOperation(
    stage: "check" | "download",
    error: unknown,
    attempt?: number,
    attemptLimit?: number,
  ): DesktopUpdateStatus {
    if (stage === "download") this.downloadFailureRetryable = isRetryableUpdateTransportError(error);
    this.update({
      phase: "error",
      error: errorMessage(error),
      failureStage: stage,
      lastCheckedAt: this.now(),
      downloadAttempt: stage === "download" ? attempt ?? this.status.downloadAttempt : null,
      downloadAttemptLimit: stage === "download" ? attemptLimit ?? this.status.downloadAttemptLimit : null,
    });
    this.report({
      event: stage === "download" ? "download_failed" : "check_failed",
      stage,
      attempt,
      attemptLimit,
      version: this.status.availableVersion,
      detail: errorDetail(error),
    });
    return this.getStatus();
  }

  private async installOnce(): Promise<DesktopUpdateStatus> {
    this.update({
      phase: "installing",
      error: null,
      failureStage: null,
      installFailure: null,
      installStalled: false,
      failedInstallVersion: null,
    });
    this.report({ event: "install_started", stage: "install", version: this.status.availableVersion });
    let handoffCompleted = false;
    try {
      await this.options.prepareForInstall();
      handoffCompleted = true;
      // The next launch compares this with its own version: a launch on an
      // older one means the installer did not swap the app.
      try {
        this.options.recordInstallAttempt?.(this.status.availableVersion);
      } catch {
        // The record only explains a failure later; it must not stop the restart.
      }
      this.startStallTimer();
      this.options.quitAndInstall();
    } catch (error) {
      if (handoffCompleted) {
        return this.recoverFromInstallFailure(error);
      }
      // The service kept its agents and the app never quit.
      this.update({ phase: "ready", error: errorMessage(error), failureStage: "install", installFailure: "before-handoff" });
      this.report({
        event: "install_failed",
        stage: "install",
        version: this.status.availableVersion,
        detail: errorDetail(error),
      });
    }
    return this.getStatus();
  }

  private recoverFromInstallFailure(error: unknown): Promise<DesktopUpdateStatus> {
    if (this.installRecoveryOperation) return this.installRecoveryOperation;
    this.installRecoveryOperation = this.recoverFromInstallFailureOnce(error).finally(() => {
      this.installRecoveryOperation = null;
    });
    return this.installRecoveryOperation;
  }

  private async recoverFromInstallFailureOnce(error: unknown): Promise<DesktopUpdateStatus> {
    this.clearStallTimer();
    this.abandonWaitingInstaller();
    this.forgetInstallAttempt();
    let detail = errorMessage(error);
    if (this.options.recoverAfterInstallFailure) {
      try {
        await this.options.recoverAfterInstallFailure();
      } catch (recoveryError) {
        detail = `${detail} Supervisor recovery also failed: ${errorMessage(recoveryError)}`;
      }
    }
    this.update({ phase: "ready", error: detail, failureStage: "install", installFailure: "after-handoff", installStalled: false });
    this.report({ event: "install_failed", stage: "install", version: this.status.availableVersion, detail });
    return this.getStatus();
  }

  private async cancelInstallOnce(): Promise<DesktopUpdateStatus> {
    this.clearStallTimer();
    this.abandonWaitingInstaller();
    this.forgetInstallAttempt();
    let recoveryError: string | null = null;
    if (this.options.recoverAfterInstallFailure) {
      try {
        await this.options.recoverAfterInstallFailure();
      } catch (error) {
        recoveryError = `The restart was cancelled. Supervisor recovery also failed: ${errorMessage(error)}`;
      }
    }
    this.update({
      phase: "ready",
      error: recoveryError,
      failureStage: recoveryError ? "install" : null,
      installFailure: recoveryError ? "after-handoff" : null,
      installStalled: false,
    });
    this.report({
      event: "install_cancelled",
      stage: "install",
      version: this.status.availableVersion,
      ...(recoveryError ? { detail: recoveryError } : {}),
    });
    return this.getStatus();
  }

  private stallTimer: unknown = null;

  private startStallTimer(): void {
    this.clearStallTimer();
    const setTimer = this.options.setTimer ?? ((run: () => void, delayMs: number) => {
      const timer = setTimeout(run, delayMs);
      timer.unref?.();
      return timer;
    });
    this.stallTimer = setTimer(() => {
      this.stallTimer = null;
      if (this.status.phase !== "installing") return;
      this.update({ installStalled: true });
      this.report({ event: "install_stalled", stage: "install", version: this.status.availableVersion });
    }, this.options.installStallMs ?? DEFAULT_INSTALL_STALL_MS);
  }

  private clearStallTimer(): void {
    if (this.stallTimer === null) return;
    (this.options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>)))(this.stallTimer);
    this.stallTimer = null;
  }

  /** The restart is over: its installer must not quit the app later. */
  private abandonWaitingInstaller(): void {
    try {
      this.options.abandonInstall?.();
    } catch {
      // A late installer answer then installs at the next quit, as a manual install would.
    }
  }

  private forgetInstallAttempt(): void {
    try {
      this.options.clearInstallAttempt?.();
    } catch {
      // A stale record is resolved, and removed, at the next launch.
    }
  }

  private now(): string {
    return this.options.now?.().toISOString() || new Date().toISOString();
  }

  /** A clock that only moves forward, for waits: a change of the system time does not move it. */
  private elapsedMs(): number {
    return this.options.elapsedMs?.() ?? performance.now();
  }

  private transportAttemptLimit(): number {
    const configured = this.options.transportAttemptLimit ?? DEFAULT_DOWNLOAD_ATTEMPT_LIMIT;
    return Number.isFinite(configured)
      ? Math.max(1, Math.floor(configured))
      : DEFAULT_DOWNLOAD_ATTEMPT_LIMIT;
  }

  private report(event: DesktopUpdateDiagnosticEvent): void {
    try {
      this.options.diagnostic?.(event);
    } catch {
      // Diagnostics must never affect updater state or delivery.
    }
  }

  private update(patch: Partial<DesktopUpdateStatus>): void {
    this.status = this.withCapabilities({ ...this.status, ...patch });
    this.options.publish?.(this.getStatus());
  }

  private withCapabilities(status: DesktopUpdateStatus): DesktopUpdateStatus {
    return {
      ...status,
      canCheck: this.options.supported
        && !this.recheckingReady
        && !["checking", "downloading", "installing"].includes(status.phase),
      canInstall: status.phase === "ready",
    };
  }
}
