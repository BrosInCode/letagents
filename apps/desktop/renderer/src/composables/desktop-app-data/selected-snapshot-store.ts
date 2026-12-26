import { watch } from "vue";
import type { DesktopAccountRoomEntry, DesktopRoomSnapshot } from "../../../../electron/ipc-types";
import { activityUnread } from "../../../../../../shared/ui/activity/unread";
import {
  isCompleteRoomSnapshot,
  mergeRoomSnapshotMessages,
  roomSnapshotsMatch,
  snapshotMatchesRoom,
} from "../../domain/desktop-room-snapshots";
import { normalizeRoomIdentifier } from "../../domain/sidebar-rooms";
import {
  SelectedRoomSnapshotCache,
  clearCachedPaint,
  isTransientSnapshotFailure,
  showCachedPaint,
  withoutCachedPaint,
} from "../selected-room-snapshot-cache";
import type { DesktopAppDataOptions } from "./options";

// One snapshot is about 90-190 KB; 8 rooms stay under about 1.5 MB and cover
// the set of rooms a person moves between in one session.
const selectedSnapshotCacheLimit = 8;
// A snapshot read returns the newest 150 messages plus thread ancestors, and
// live messages are appended to it. Keep only the newest page of a room.
const selectedSnapshotCacheMaxMessages = 200;

export type SelectedSnapshotStore = ReturnType<typeof createSelectedSnapshotStore>;

/**
 * Puts a snapshot on screen. Owns the kept copies of rooms shown earlier, and
 * the kept copy that is painted while a fresh read runs.
 */
export function createSelectedSnapshotStore(
  options: Pick<DesktopAppDataOptions, "accountRooms" | "authStatus" | "selectedSnapshot">,
) {
  const cachedSelectedSnapshots = new SelectedRoomSnapshotCache(
    selectedSnapshotCacheLimit,
    selectedSnapshotCacheMaxMessages,
  );
  /**
   * The cached snapshot painted for the selected room while its fresh read
   * runs, and the placeholder the uncached path shows instead. The first
   * fresh snapshot of the room replaces what came from the cache (see
   * mergeFreshSelectedSnapshot); changes made after the paint (stream
   * events, own sends) are kept exactly as without the cache.
   */
  let cachedPaint: {
    roomIdentifier: string;
    snapshot: DesktopRoomSnapshot;
    placeholder: DesktopRoomSnapshot;
  } | null = null;
  let nextSelectedSnapshotCacheAlias: string | null | undefined;
  let skipNextSelectedSnapshotCache = false;

  // Another account or server never sees this account's cached rooms.
  watch([
    () => options.authStatus.value?.authenticated ? options.authStatus.value.account?.id ?? null : null,
    () => options.authStatus.value?.apiUrl ?? null,
  ], () => clearSelectedSnapshotCache(), { flush: "sync" });

  // A room that left the account's room list (left, removed, archived or
  // deleted) is not painted from the cache again.
  watch(() => accountRoomKeys(options.accountRooms.value), (next, previous) => {
    if (!previous) return;
    const kept = new Set(next);
    // Kept out until a fresh ready read: a queued stream update cannot store it again.
    cachedSelectedSnapshots.drop(previous.filter((key) => !kept.has(key)));
  }, { flush: "sync" });

  watch(options.selectedSnapshot, (snapshot) => {
    if (skipNextSelectedSnapshotCache) {
      skipNextSelectedSnapshotCache = false;
      nextSelectedSnapshotCacheAlias = undefined;
      return;
    }
    rememberCachedSelectedSnapshot(snapshot, nextSelectedSnapshotCacheAlias);
    nextSelectedSnapshotCacheAlias = undefined;
  }, { flush: "sync" });

  function setSelectedSnapshot(
    snapshot: DesktopRoomSnapshot | null,
    input: { cache?: boolean; cacheAlias?: string | null; activitySnapshot?: boolean } = {},
  ): void {
    if (input.activitySnapshot && snapshot?.roomIdentifier && snapshot.githubEvents && snapshot.sourceStates?.githubEvents?.status !== "error") {
      activityUnread.observeLatest(normalizeRoomIdentifier(snapshot.room?.identifier || snapshot.roomIdentifier) || "", snapshot.githubEvents.events.map(event => event.id));
    }
    const previousSnapshot = options.selectedSnapshot.value;
    if (cachedPaint && !snapshotMatchesRoom(snapshot, cachedPaint.roomIdentifier)) {
      cachedPaint = null;
      clearCachedPaint();
    }
    if (input.cache === false) {
      skipNextSelectedSnapshotCache = true;
      nextSelectedSnapshotCacheAlias = undefined;
    } else {
      nextSelectedSnapshotCacheAlias = input.cacheAlias;
    }
    options.selectedSnapshot.value = snapshot;
    if (previousSnapshot !== snapshot) return;
    if (skipNextSelectedSnapshotCache) {
      skipNextSelectedSnapshotCache = false;
      return;
    }
    rememberCachedSelectedSnapshot(snapshot, nextSelectedSnapshotCacheAlias);
    nextSelectedSnapshotCacheAlias = undefined;
  }

  function clearSelectedSnapshotCache(): void {
    cachedSelectedSnapshots.clear();
    cachedPaint = null;
    clearCachedPaint();
  }

  /** Any change to the selected snapshot: updates the room's entry if one exists, never adds one. */
  function rememberCachedSelectedSnapshot(
    snapshot: DesktopRoomSnapshot | null,
    roomIdentifierAlias?: string | null,
  ): void {
    cachedSelectedSnapshots.remember(snapshot, [roomIdentifierAlias]);
  }

  /**
   * After a fresh read of the selected room ended ready and was applied, the
   * room may be added to the cache with what it shows now.
   */
  function rememberFreshSelectedSnapshot(
    fresh: DesktopRoomSnapshot,
    aliases: readonly (string | null | undefined)[],
  ): void {
    const shown = options.selectedSnapshot.value;
    if (fresh.access.status !== "ready" || !shown || !roomSnapshotsMatch(shown, fresh)) return;
    // Only a complete snapshot may be painted from the cache later.
    if (!isCompleteRoomSnapshot(fresh) || !isCompleteRoomSnapshot(shown)) return;
    cachedSelectedSnapshots.remember(shown, aliases, { create: true });
  }

  /**
   * Shows the room's last known snapshot while its fresh read runs. Returns
   * false (and shows nothing) when the room has no usable cache entry.
   */
  function paintCachedSelectedSnapshot(
    roomIdentifier: string,
    placeholder: () => DesktopRoomSnapshot,
    { loading }: { loading: boolean },
  ): boolean {
    const cachedSnapshot = cachedSelectedSnapshots.read(roomIdentifier);
    if (!cachedSnapshot || cachedSnapshot.access.status !== "ready") return false;
    setSelectedSnapshot(cachedSnapshot, { cache: false });
    cachedPaint = {
      roomIdentifier,
      snapshot: cachedSnapshot,
      placeholder: placeholder(),
    };
    // Only a paint shown with the loading state tells the message viewport
    // that its rows are cached; a focus room keeps its earlier path.
    if (loading) {
      showCachedPaint([roomIdentifier, cachedSnapshot.roomIdentifier, cachedSnapshot.room?.identifier]);
    } else {
      clearCachedPaint();
    }
    return true;
  }

  /** Whether the room on screen is a painted copy whose fresh read has not come yet. */
  function showsCachedPaint(): boolean {
    return Boolean(cachedPaint && snapshotMatchesRoom(options.selectedSnapshot.value, cachedPaint.roomIdentifier));
  }

  /** What shows next is no painted copy: a fresh merge has nothing to take out of it. */
  function dropCachedPaint(): void {
    cachedPaint = null;
  }

  /**
   * The selected snapshot as the uncached path would hold it now: the
   * placeholder plus what changed after a cached paint. Unchanged without one.
   */
  function selectedSnapshotWithoutCachedPaint(): DesktopRoomSnapshot | null {
    const current = options.selectedSnapshot.value;
    if (!cachedPaint || !current || !snapshotMatchesRoom(current, cachedPaint.roomIdentifier)) return current;
    return withoutCachedPaint(current, cachedPaint.snapshot, cachedPaint.placeholder);
  }

  /**
   * Applies a fresh snapshot through the usual merge; it replaces a cached
   * paint. A read that failed for a passing reason (no answer, 5xx) keeps the
   * rows on screen, as before the cache; the next fresh read replaces them.
   * An access refusal is not a passing failure: the merge shows the refusal.
   */
  function mergeFreshSelectedSnapshot(fresh: DesktopRoomSnapshot): DesktopRoomSnapshot {
    const replacesPaint = Boolean(cachedPaint && snapshotMatchesRoom(fresh, cachedPaint.roomIdentifier));
    if (replacesPaint && isTransientSnapshotFailure(fresh)) {
      return mergeRoomSnapshotMessages(options.selectedSnapshot.value, fresh);
    }
    const current = selectedSnapshotWithoutCachedPaint();
    if (replacesPaint) cachedPaint = null;
    return mergeRoomSnapshotMessages(current, fresh);
  }

  return {
    cachedSelectedSnapshots,
    clearSelectedSnapshotCache,
    dropCachedPaint,
    mergeFreshSelectedSnapshot,
    paintCachedSelectedSnapshot,
    rememberFreshSelectedSnapshot,
    setSelectedSnapshot,
    showsCachedPaint,
  };
}

function accountRoomKeys(rooms: readonly DesktopAccountRoomEntry[]): string[] {
  return rooms.flatMap((room) => [
    room.roomIdentifier,
    ...(room.focusRooms || []).map((focusRoom) => focusRoom.roomIdentifier),
  ]).map(normalizeRoomIdentifier).filter((key): key is string => Boolean(key));
}
