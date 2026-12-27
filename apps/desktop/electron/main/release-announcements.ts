type ReleaseListener = (version: string) => void;

const listeners = new Set<ReleaseListener>();

/**
 * The server named its current desktop release on the account stream. The
 * updater listens; this module only passes the version on, so the stream
 * does not depend on the updater.
 */
export function announceDesktopRelease(version: string): void {
  for (const listener of listeners) {
    try {
      listener(version);
    } catch (error) {
      console.warn("[desktop release]", error instanceof Error ? error.message : error);
    }
  }
}

export function onDesktopReleaseAnnounced(listener: ReleaseListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
