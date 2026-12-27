import type { DesktopRoomSnapshot } from "../../../../electron/ipc-types";
import { SERVER_LIST_PENDING_MESSAGE } from "../../../../../../shared/local-room-identity.mjs";
import type { AccountRoomLists } from "./account-room-lists";
import { sessionIsCurrent, type DesktopAppDataOptions } from "./options";
import type { SelectedRoomRefresh } from "./selected-room-refresh";

interface AccountRoomsRefreshActions extends Pick<SelectedRoomRefresh, "refreshSelectedSnapshot"> {
  /** The full load. */
  refresh: () => Promise<void>;
}

/** Reads the account's room list again, and then a room that waited for that list. */
export function createAccountRoomsRefresh(
  options: Pick<DesktopAppDataOptions, "rootRoomSnapshot" | "selectedSnapshot" | "sessionGeneration">,
  lists: Pick<AccountRoomLists, "account" | "applyRooms" | "readRooms">,
  { refresh, refreshSelectedSnapshot }: AccountRoomsRefreshActions,
) {
  async function refreshAccountRooms(): Promise<void> {
    const sessionGeneration = options.sessionGeneration.value;
    const account = lists.account();
    const answer = await lists.readRooms();
    if (!sessionIsCurrent(options, sessionGeneration) || lists.account() !== account) return;
    lists.applyRooms(answer);
    // A room read while the list was unknown shows "waiting for your room list".
    // A server list is here, so read that room once more (once per list answer).
    // Offline, the answer holds only this device's rooms (`source: "local"`): the server list is still unknown.
    if (!answer.rooms?.some((room) => room.source !== "local")) return;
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
