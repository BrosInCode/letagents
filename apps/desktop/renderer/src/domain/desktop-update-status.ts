import type { DesktopUpdateStatus } from "../../../electron/ipc-types";

export interface DesktopUpdateSidebarPresentation {
  active: boolean;
  title: string;
  detail: string;
  percent: number | null;
  state: "settings" | "downloading" | "ready" | "installing" | "error";
}

/** "signed " for a build that installs code-signed releases, else "". */
function signedWord(status: DesktopUpdateStatus): string {
  return status.releaseSigned ? "signed " : "";
}

/** The copy that tells a person what a restart to update does to running agents. */
export function formatUpdateBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const unitIndex = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / (1024 ** unitIndex);
  const digits = unitIndex === 0 || value >= 10 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unitIndex]}`;
}

function transferSizeDetail(status: DesktopUpdateStatus): string | null {
  const progress = status.downloadProgress;
  if (!progress?.total) return status.updateSize ? `${formatUpdateBytes(status.updateSize)} update` : null;
  const transferred = formatUpdateBytes(progress.transferred);
  const transferTotal = formatUpdateBytes(progress.total);
  if (status.updateSize && status.updateSize !== progress.total) {
    return `${transferred} of ${transferTotal} optimized download · ${formatUpdateBytes(status.updateSize)} update`;
  }
  return `${transferred} of ${transferTotal}`;
}

export function desktopUpdateSidebarPresentation(
  status: DesktopUpdateStatus | null,
): DesktopUpdateSidebarPresentation {
  const version = status?.availableVersion || null;
  if (status?.phase === "downloading") {
    if (status.error && status.downloadAttempt && status.downloadAttemptLimit) {
      return {
        active: true,
        title: "Reconnecting update download",
        detail: `Attempt ${status.downloadAttempt} of ${status.downloadAttemptLimit}${status.updateSize ? ` · ${formatUpdateBytes(status.updateSize)} update` : ""}`,
        percent: null,
        state: "downloading",
      };
    }
    const progress = status.downloadProgress;
    const percent = progress ? Math.max(0, Math.min(100, progress.percent)) : null;
    const rate = progress?.bytesPerSecond ? formatUpdateBytes(progress.bytesPerSecond) : null;
    const transfer = transferSizeDetail(status);
    const detail = transfer
      ? `${transfer}${rate ? ` · ${rate}/s` : ""}`
      : `Preparing the ${signedWord(status)}download`;
    return {
      active: true,
      title: version ? `Downloading v${version}` : "Downloading update",
      detail,
      percent,
      state: "downloading",
    };
  }
  if (status?.phase === "ready") {
    return {
      active: true,
      title: status.error ? "Update paused" : "Update ready",
      detail: status.error
        ? "Open Updates to retry"
        : `${version ? `v${version} · ` : ""}Restart to install`,
      percent: 100,
      state: status.error ? "error" : "ready",
    };
  }
  if (status?.phase === "installing") {
    return {
      active: true,
      title: "Restarting to update",
      detail: status.agentsSurviveInstall === false ? "Stopping running agents" : "Handing off running agents safely",
      percent: 100,
      state: "installing",
    };
  }
  if (status?.phase === "error" && version) {
    return {
      active: true,
      title: "Update paused",
      detail: "Open Updates to retry",
      percent: status.downloadProgress?.percent ?? null,
      state: "error",
    };
  }
  return {
    active: false,
    title: "Settings",
    detail: "Account, storage, setup",
    percent: null,
    state: "settings",
  };
}
