export type WhatsNewKind = "new" | "improved" | "fixed";

export type WhatsNewTarget = "my-work" | "settings:updates" | "settings:styling";

export interface WhatsNewItem {
  kind: WhatsNewKind;
  title: string;
  body: string;
  action?: { label: string; target: WhatsNewTarget };
}

export interface WhatsNewRelease {
  version: string;
  date: string;
  headline: string;
  items: WhatsNewItem[];
}

const KINDS = new Set<WhatsNewKind>(["new", "improved", "fixed"]);
const TARGETS = new Set<WhatsNewTarget>(["my-work", "settings:updates", "settings:styling"]);
const VERSION = /^\d+\.\d+\.\d+$/;

/** The version this app last showed, or dismissed, What's new for. */
export const WHATS_NEW_SEEN_KEY = "letagents-desktop:whats-new-seen";
/** An update this app has not shown What's new for yet: `{ from, to }`. */
export const WHATS_NEW_PENDING_KEY = "letagents-desktop:whats-new-pending";

function versionParts(version: string): number[] | null {
  return VERSION.test(version) ? version.split(".").map(Number) : null;
}

export function compareVersions(left: string, right: string): number {
  const a = versionParts(left) ?? [0, 0, 0];
  const b = versionParts(right) ?? [0, 0, 0];
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index]! - b[index]!;
  }
  return 0;
}

function parseItem(value: unknown): WhatsNewItem | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (!KINDS.has(item.kind as WhatsNewKind)) return null;
  if (typeof item.title !== "string" || !item.title.trim() || typeof item.body !== "string") return null;
  const action = item.action as { label?: unknown; target?: unknown } | undefined;
  return {
    kind: item.kind as WhatsNewKind,
    title: item.title.trim(),
    body: item.body.trim(),
    ...(action && typeof action.label === "string" && TARGETS.has(action.target as WhatsNewTarget)
      ? { action: { label: action.label, target: action.target as WhatsNewTarget } }
      : {}),
  };
}

/** The releases of a notes file, newest first. Malformed releases and items are left out. */
export function parseWhatsNewReleases(value: unknown): WhatsNewRelease[] {
  const releases = (value as { releases?: unknown } | null)?.releases;
  if (!Array.isArray(releases)) return [];
  return releases.flatMap((entry): WhatsNewRelease[] => {
    const release = entry as Record<string, unknown> | null;
    if (!release || typeof release.version !== "string" || !versionParts(release.version)) return [];
    const items = Array.isArray(release.items) ? release.items.map(parseItem).filter((item): item is WhatsNewItem => Boolean(item)) : [];
    if (!items.length) return [];
    return [{
      version: release.version,
      date: typeof release.date === "string" ? release.date : "",
      headline: typeof release.headline === "string" && release.headline.trim() ? release.headline.trim() : items[0]!.title,
      items,
    }];
  }).sort((left, right) => compareVersions(right.version, left.version));
}

/** The releases after `seen`, up to and including `current`, newest first. */
export function releasesSince(releases: WhatsNewRelease[], seen: string | null, current: string): WhatsNewRelease[] {
  return releases.filter((release) =>
    compareVersions(release.version, current) <= 0 && (!seen || compareVersions(release.version, seen) > 0));
}

export const WHATS_NEW_KIND_LABEL: Record<WhatsNewKind, string> = {
  new: "New",
  improved: "Improved",
  fixed: "Fixed",
};

/** "29 November" in the person's language. */
export function formatReleaseDate(date: string): string {
  const parsed = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(parsed.valueOf())) return "";
  return parsed.toLocaleDateString(undefined, { day: "numeric", month: "long" });
}

/**
 * The notes of a downloaded update, from its feed. The release workflow
 * writes the release's entry of release-notes.json there as JSON; older
 * feeds carry plain text, which gives no notes.
 */
export function parseFeedReleaseNotes(text: string | null | undefined, version: string | null | undefined): WhatsNewRelease | null {
  if (!text || !version) return null;
  try {
    const [release] = parseWhatsNewReleases({ releases: [JSON.parse(text)] });
    return release && release.version === version ? release : null;
  } catch {
    return null;
  }
}

export interface PendingWhatsNew {
  from: string;
  to: string;
}

export function parsePendingWhatsNew(text: string | null): PendingWhatsNew | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text) as Partial<PendingWhatsNew>;
    return typeof value.from === "string" && typeof value.to === "string" && VERSION.test(value.from) && VERSION.test(value.to)
      ? { from: value.from, to: value.to }
      : null;
  } catch {
    return null;
  }
}

/**
 * The update to offer after this launch. An earlier update the person never
 * opened (its row hides while another update downloads) keeps its lower
 * bound, so its notes are offered together with the new ones.
 */
export function nextPendingWhatsNew(pending: PendingWhatsNew | null, updatedFrom: string, current: string): PendingWhatsNew {
  const from = pending && compareVersions(pending.from, updatedFrom) < 0 ? pending.from : updatedFrom;
  return { from, to: current };
}

/**
 * What the sidebar offers after an update: the releases after `pending.from`
 * up to this version, until the person opens or dismisses them. Nothing when
 * the update was seen already or the app ships no notes for it.
 */
export function whatsNewOffer(
  releases: WhatsNewRelease[],
  pending: PendingWhatsNew | null,
  seen: string | null,
  current: string,
): { version: string; headline: string; from: string; releases: WhatsNewRelease[] } | null {
  if (!pending || pending.to !== current) return null;
  if (seen && compareVersions(seen, current) >= 0) return null;
  const offered = releasesSince(releases, pending.from, current);
  if (!offered.length) return null;
  return { version: offered[0]!.version, headline: offered[0]!.headline, from: pending.from, releases: offered };
}
