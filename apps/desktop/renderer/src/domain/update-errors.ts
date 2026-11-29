export type UpdateFailureStage = "check" | "download" | "install";

export interface UpdateErrorDescription {
  /** What went wrong and what to do, in the person's words. */
  detail: string;
  /** Whether downloading the installer from the website gets around it. */
  manualDownload: boolean;
}

type Rule = { test: RegExp; detail: string; manualDownload: boolean };

// The updater's own messages, from electron-updater, Squirrel.Mac, NSIS and
// the supervisor handoff, mapped to what happened and what helps. The raw
// text stays available behind "Show details".
const RULES: Rule[] = [
  {
    test: /ENOSPC|no space left|disk (?:is )?full/i,
    detail: "Your disk is full. Free some space, then try again.",
    manualDownload: false,
  },
  {
    test: /sha512|sha-512|checksum|integrity|corrupt/i,
    detail: "The download failed its integrity check, so LetAgents threw it away. Trying again fetches a clean copy.",
    manualDownload: true,
  },
  {
    test: /code ?sign|signature|not pass validation|Authenticode|publisherName/i,
    detail: "The update's signature could not be verified, so it was not installed.",
    manualDownload: true,
  },
  {
    test: /read-only|translocat|Volumes\/|EROFS|EACCES|EPERM|permission denied/i,
    detail: "LetAgents cannot replace itself where it is now. Move it to Applications, then try again.",
    manualDownload: false,
  },
  {
    test: /net::ERR_|ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|socket hang up|network|timed out|offline|status (?:5\d\d|429)|HTTP_ERROR_5/i,
    detail: "LetAgents could not reach the update server. Check your connection, then try again.",
    manualDownload: false,
  },
];

export function describeUpdateError(raw: string | null | undefined, stage: UpdateFailureStage): UpdateErrorDescription {
  const text = raw?.trim() ?? "";
  const rule = RULES.find(({ test }) => test.test(text));
  if (rule) return { detail: rule.detail, manualDownload: rule.manualDownload };
  return {
    detail: stage === "check"
      ? "The check did not finish. Try again in a moment."
      : stage === "download"
        ? "The download did not finish. Try again in a moment."
        : "The update did not install.",
    manualDownload: stage !== "check",
  };
}

/** Where a person can download the current installer by hand. */
export const MANUAL_DOWNLOAD_URL = "https://letagents.chat";

/**
 * Why a restart did not happen. "deferred" and "maintenance": the background
 * service kept the agents before the app quit, so nothing failed and the
 * update stays ready. "service": the service did not answer, or did not come
 * back after a failed install. "installer": the system installer (Squirrel,
 * NSIS) refused the update after the handoff.
 *
 * The controller knows which side of the handoff failed; until it reports
 * that, this reads the messages the daemon and the installers actually send.
 */
export type InstallFailureKind = "deferred" | "maintenance" | "service" | "installer";

export interface InstallFailure extends UpdateErrorDescription {
  kind: InstallFailureKind;
}

function deferredAgent(text: string): string | null {
  const match = /^Update deferred: ([A-Z][\w-]+)(?: \(|'s\b| has\b| still\b)/.exec(text);
  return match?.[1] ?? null;
}

export function classifyInstallFailure(
  raw: string | null | undefined,
  /** Which side of the agent handoff the restart failed on, when the updater reports it. */
  side?: "before-handoff" | "after-handoff" | null,
): InstallFailure {
  const text = raw?.trim() ?? "";
  const service: InstallFailure = { kind: "service", detail: "The background service did not respond. Your saved work is safe.", manualDownload: false };
  if (/paused for service maintenance/i.test(text)) {
    return { kind: "maintenance", detail: "Agent supervision is paused for maintenance. Resume it, then restart.", manualDownload: false };
  }
  if (/Supervisor recovery also failed/i.test(text)) return service;
  // After the handoff only the system installer can have refused the update.
  if (side === "after-handoff") return { kind: "installer", ...describeUpdateError(text, "install") };
  // Only the service's own "Update deferred" means an agent asked to wait.
  if (/^Update deferred:/.test(text)) {
    const agent = deferredAgent(text);
    const who = agent ?? "An agent";
    let detail = "An agent is not ready for a restart yet. Try again in a moment.";
    if (/still finishing work/i.test(text)) detail = "Your agents are still finishing their turns. Restart again when they are done.";
    else if (/no confirmed completion/i.test(text)) detail = `${who} has a turn that has not finished. Resolve it, then restart.`;
    else if (/connection could not be confirmed/i.test(text)) detail = `LetAgents could not confirm ${agent ? `${agent}'s` : "an agent's"} connection, so it kept it running. Try again in a moment.`;
    else if (/active native control operation/i.test(text)) detail = `${who} is in the middle of an action. Try again in a moment.`;
    else if (/cannot survive/i.test(text)) detail = `${who} has work that would not survive a restart. Try again when it finishes.`;
    else if (/evidence|still stopping/i.test(text)) detail = "LetAgents is still saving agent records. Try again in a moment.";
    return { kind: "deferred", detail, manualDownload: false };
  }
  // Anything else before the handoff is the background service failing to
  // hand over (an unverifiable daemon, a socket it kept, a timeout).
  if (side === "before-handoff") return service;
  if (/supervisor|daemon|still owns its socket|did not retire|database preparation|released its socket|control socket/i.test(text)) return service;
  return { kind: "installer", ...describeUpdateError(text, "install") };
}
