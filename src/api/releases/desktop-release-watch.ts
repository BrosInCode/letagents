import { EventEmitter } from "node:events";

import { createDesktopReleaseManifestLoader, CURRENT_RELEASE_URL } from "./desktop-download.js";

/**
 * How often each API instance reads the current desktop release manifest.
 * The desktop release workflow uploads the update feeds before it uploads
 * current.json, so once this sees a new version the feeds already have it.
 */
export const DESKTOP_RELEASE_WATCH_INTERVAL_MS = 30_000;

/** The newest desktop release this server knows of, and a way to hear of newer ones. */
export interface DesktopReleaseAnnouncer {
  latest(): string | null;
  subscribe(listener: (version: string) => void): () => void;
}

export interface DesktopReleaseWatchDeps {
  /** The version that current.json names now. */
  loadVersion(): Promise<string>;
  warn?(message: string): void;
}

function versionParts(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function isNewerVersion(candidate: string, current: string | null): boolean {
  const next = versionParts(candidate);
  if (!next) return false;
  const known = current ? versionParts(current) : null;
  if (!known) return true;
  for (let index = 0; index < 3; index += 1) {
    if (next[index] !== known[index]) return next[index]! > known[index]!;
  }
  return false;
}

/**
 * Remembers the newest desktop release and tells subscribers when it moves
 * up. The version only goes up: a manifest that names an older release (a
 * stale cache, a rollback) is not announced. A failed read keeps the last
 * version and is logged once until a read succeeds again.
 */
export function createDesktopReleaseWatch(deps: DesktopReleaseWatchDeps): {
  announcer: DesktopReleaseAnnouncer;
  pollOnce(): Promise<string | null>;
} {
  const events = new EventEmitter();
  // One listener for each open account stream.
  events.setMaxListeners(0);
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  let latest: string | null = null;
  let failing = false;

  return {
    announcer: {
      latest: () => latest,
      subscribe(listener) {
        events.on("release", listener);
        return () => { events.off("release", listener); };
      },
    },
    async pollOnce() {
      try {
        const version = await deps.loadVersion();
        failing = false;
        if (isNewerVersion(version, latest)) {
          latest = version;
          events.emit("release", version);
        }
      } catch (error) {
        if (!failing) {
          failing = true;
          warn(`[desktop release watch] could not read the current release: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return latest;
    },
  };
}

// The announcement is only a hint to check the update feed; each app still
// verifies the feed's update itself. So this reads only the manifest, with no
// installer proof requests and no database high-water write on every read.
const loadManifest = createDesktopReleaseManifestLoader();
const serverWatch = createDesktopReleaseWatch({
  loadVersion: async () => (await loadManifest(CURRENT_RELEASE_URL, 0)).version,
});

/** This server's desktop release announcer. It knows no version until the watch starts. */
export const desktopReleaseAnnouncer: DesktopReleaseAnnouncer = serverWatch.announcer;

let watchTimer: ReturnType<typeof setInterval> | null = null;
let watchPromise: Promise<unknown> | null = null;

/** Start reading the current release now and then every 30 s. Started from the server entry point only. */
export function startDesktopReleaseWatch(): void {
  if (watchTimer) return;
  const tick = () => {
    if (watchPromise) return;
    const pending = serverWatch.pollOnce().finally(() => {
      if (watchPromise === pending) watchPromise = null;
    });
    watchPromise = pending;
  };
  tick();
  watchTimer = setInterval(tick, DESKTOP_RELEASE_WATCH_INTERVAL_MS);
  watchTimer.unref?.();
}

/** Stop the timer; a read in progress finishes. */
export async function stopDesktopReleaseWatch(): Promise<void> {
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = null;
  }
  await watchPromise;
}
