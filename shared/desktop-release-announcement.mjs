// The current desktop release, announced on a signed-in person's
// /account/activity/stream. The server sends it when the stream opens and
// again when a newer release is published, so a desktop app that is behind
// reads its own update feed at once instead of waiting for its next timed check.

/** The SSE event name on /account/activity/stream. */
export const DESKTOP_RELEASE_EVENT = 'desktop_release';

const VERSION_PATTERN = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

/**
 * Parses a `desktop_release` SSE payload: `{ version }`, a numeric x.y.z.
 * Returns null for malformed payloads.
 */
export function parseDesktopReleaseAnnouncement(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const version = typeof value.version === 'string' ? value.version.trim() : '';
  return VERSION_PATTERN.test(version) ? { version } : null;
}
