import { toRaw } from "vue";
import type { DesktopRoomSnapshot } from "../../../../electron/ipc-types";
import { SERVER_LIST_PENDING_MESSAGE } from "../../../../../../shared/local-room-identity.mjs";
import { reuseUnchanged } from "../../domain/reuse-unchanged";
import { desktopIpc } from "../../ipc/index.js";
import { sessionIsCurrent, type DesktopAppDataOptions } from "./options";
import type { SelectedRoomRefresh } from "./selected-room-refresh";

interface AccountRoomsRefreshActions extends Pick<SelectedRoomRefresh, "refreshSelectedSnapshot"> {
  /** The full load. */
  refresh: () => Promise<void>;
}

/** Reads the account's room list again, and then a room that waited for that list. */
export function createAccountRoomsRefresh(
  options: Pick<DesktopAppDataOptions,
    "accountRooms" | "rootRoomSnapshot" | "selectedSnapshot" | "sessionGeneration" | "settingsAccountRooms">,
  { refresh, refreshSelectedSnapshot }: AccountRoomsRefreshActions,
) {
  async function refreshAccountRooms(): Promise<void> {
    // A single `include_archived=true` fetch covers both consumers: the sidebar
    // uses the non-archived subset while Settings needs the full list. This
    // replaces the previous pair of `/account/rooms` requests per refresh tick.
    const sessionGeneration = options.sessionGeneration.value;
    const allAccountRooms =
      (await desktopIpc.room.listAccountRooms?.({ includeArchived: true, limit: 100 }).catch(() => [])) || [];
    if (!sessionIsCurrent(options, sessionGeneration)) return;
    // The two lists are separate arrays; their room objects are shared only
    // when unchanged. Never mutate a room entry in place.
    // An unchanged poll keeps the previous references, so the sidebar and
    // Settings do not recompute when the room list did not change.
    options.settingsAccountRooms.value = reuseUnchanged(toRaw(options.settingsAccountRooms.value), allAccountRooms);
    options.accountRooms.value = reuseUnchanged(
      toRaw(options.accountRooms.value),
      allAccountRooms.filter((room) => !room.archived),
    );
    // A room read while the list was unknown shows "waiting for your room list".
    // A server list is here, so read that room once more (once per list answer).
    // Offline, the answer holds only this device's rooms (`source: "local"`): the server list is still unknown.
    if (!allAccountRooms.some((room) => room.source !== "local")) return;
    const waiting = (snapshot: DesktopRoomSnapshot | null) => Boolean(snapshot
      && snapshot.access.status === "unavailable" && !snapshot.access.httpStatus
      && snapshot.access.message === SERVER_LIST_PENDING_MESSAGE);
    if (waiting(options.rootRoomSnapshot.value)) await refresh();
    else if (waiting(options.selectedSnapshot.value)) {
      await refreshSelectedSnapshot(options.rootRoomSnapshot.value, { fresh: true });
    }
  }

  return { refreshAccountRooms };
}
