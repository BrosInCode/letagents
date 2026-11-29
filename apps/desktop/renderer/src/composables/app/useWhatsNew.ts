import { computed, ref, watch, type Ref } from "vue";
import type { DesktopUpdateStatus } from "../../../../electron/ipc-types";
import notes from "../../../../release-notes.json";
import {
  parsePendingWhatsNew,
  parseWhatsNewReleases,
  releasesSince,
  WHATS_NEW_PENDING_KEY,
  WHATS_NEW_SEEN_KEY,
  whatsNewOffer,
  type PendingWhatsNew,
  type WhatsNewRelease,
} from "../../domain/whats-new";

/** Every release this build ships notes for, newest first. */
export const bundledReleases: WhatsNewRelease[] = parseWhatsNewReleases(notes);

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Storage is a convenience: without it the offer shows for this session only.
  }
}

/**
 * What's new after an update. The main process says when this launch is the
 * first after an update (`updatedFrom`); that is kept until the person opens
 * or dismisses the offer, so a quick relaunch does not lose it. A fresh
 * install has no previous version and offers nothing.
 */
export function useWhatsNew(updateStatus: Ref<DesktopUpdateStatus | null>) {
  const seen = ref(read(WHATS_NEW_SEEN_KEY));
  const pending = ref<PendingWhatsNew | null>(parsePendingWhatsNew(read(WHATS_NEW_PENDING_KEY)));

  watch(() => [updateStatus.value?.updatedFrom, updateStatus.value?.currentVersion] as const, ([from, current]) => {
    if (!from || !current || pending.value?.to === current) return;
    pending.value = { from, to: current };
    write(WHATS_NEW_PENDING_KEY, JSON.stringify(pending.value));
  }, { immediate: true });

  const currentVersion = computed(() => updateStatus.value?.currentVersion ?? "");
  const offer = computed(() => whatsNewOffer(bundledReleases, pending.value, seen.value, currentVersion.value));

  const sheetOpen = ref(false);
  const sheetReleases = ref<WhatsNewRelease[]>([]);
  const sheetFrom = ref<string | null>(null);

  function markSeen(): void {
    if (!currentVersion.value) return;
    seen.value = currentVersion.value;
    pending.value = null;
    write(WHATS_NEW_SEEN_KEY, currentVersion.value);
    write(WHATS_NEW_PENDING_KEY, null);
  }

  /** Open what changed since the update; opening it counts as seen. */
  function openOffer(): void {
    const current = offer.value;
    if (!current) return;
    sheetReleases.value = current.releases;
    sheetFrom.value = current.from;
    sheetOpen.value = true;
    markSeen();
  }

  /** Open one version's notes (from Settings → Updates). */
  function openVersion(version: string): void {
    const release = releasesSince(bundledReleases, null, version).find((entry) => entry.version === version);
    if (!release) return;
    sheetReleases.value = [release];
    sheetFrom.value = null;
    sheetOpen.value = true;
  }

  return {
    offer: computed(() => offer.value ? { version: offer.value.version, headline: offer.value.headline } : null),
    sheetOpen,
    sheetReleases,
    sheetFrom,
    openOffer,
    openVersion,
    dismiss: markSeen,
    close: () => { sheetOpen.value = false; },
  };
}
