import { closeSync, existsSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";

/**
 * What a restart was about to install, written just before the app quits for
 * the installer. The next launch reads it: on the new version the update
 * worked; on an older one the installer did not swap the app (Squirrel.Mac's
 * ShipIt or the NSIS installer failed after the app had already quit).
 */
export interface InstallAttempt {
  version: string;
  fromVersion: string;
  at: string;
}

export type InstallAttemptOutcome =
  | { kind: "none" }
  | { kind: "installed"; fromVersion: string }
  | { kind: "not-applied"; version: string }
  | { kind: "stale" };

const VERSION = /^\d+\.\d+\.\d+$/;
/** An attempt this old no longer explains anything the person remembers. */
const STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
/** Enough of the end of the update log to hold its last few events. */
const LOG_TAIL_BYTES = 16 * 1024;

export function compareReleaseVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) - (b[index] ?? 0);
  }
  return 0;
}

export function readInstallAttempt(path: string): InstallAttempt | null {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<InstallAttempt>;
    if (typeof value.version !== "string" || !VERSION.test(value.version)) return null;
    if (typeof value.fromVersion !== "string" || !VERSION.test(value.fromVersion)) return null;
    if (typeof value.at !== "string" || Number.isNaN(Date.parse(value.at))) return null;
    return { version: value.version, fromVersion: value.fromVersion, at: value.at };
  } catch {
    return null;
  }
}

/** Written whole or not at all: the app quits right after. */
export function writeInstallAttempt(path: string, attempt: InstallAttempt): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(attempt)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

export function clearInstallAttempt(path: string): void {
  rmSync(path, { force: true });
}

export function resolveInstallAttempt(
  attempt: InstallAttempt | null,
  currentVersion: string,
  nowMs: number,
): InstallAttemptOutcome {
  if (!attempt || !VERSION.test(currentVersion)) return { kind: "none" };
  if (compareReleaseVersions(currentVersion, attempt.version) >= 0) {
    return { kind: "installed", fromVersion: attempt.fromVersion };
  }
  if (nowMs - Date.parse(attempt.at) > STALE_AFTER_MS) return { kind: "stale" };
  // Still on the version the restart was meant to replace (or an older one).
  return { kind: "not-applied", version: attempt.version };
}

/**
 * The version the app ran at its last logged update event, read before this
 * launch writes its own. Every event line carries `current_version`, so the
 * log names the version that ran before an update even when that version
 * predates the install record.
 */
export function previousLaunchVersion(logPaths: readonly string[]): string | null {
  for (const path of logPaths) {
    const text = readTail(path);
    if (!text) continue;
    const lines = text.trimEnd().split("\n");
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        const version = (JSON.parse(lines[index]!) as { current_version?: unknown }).current_version;
        if (typeof version === "string" && VERSION.test(version)) return version;
      } catch {
        // The first line of a tail can be cut in half; read the line before it.
      }
    }
  }
  return null;
}

function readTail(path: string): string | null {
  if (!existsSync(path)) return null;
  let descriptor: number | null = null;
  try {
    const size = statSync(path).size;
    if (size === 0) return null;
    const length = Math.min(size, LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    descriptor = openSync(path, "r");
    readSync(descriptor, buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } catch {
    return null;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}
