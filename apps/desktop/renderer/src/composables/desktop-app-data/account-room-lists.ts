import { toRaw, watch } from "vue";
import type { DesktopAccountRoomEntry } from "../../../../electron/ipc-types";
import { isDesktopIpcError } from "../../../../electron/ipc-error";
import { withoutAccountRoom } from "../../domain/account-rooms";
import { reuseUnchanged } from "../../domain/reuse-unchanged";
import { desktopIpc } from "../../ipc/index.js";
import type { DesktopAppDataOptions } from "./options";

/** One answer: `rooms` is null when the list could not be read. */
interface AccountRoomsAnswer {
  request: number;
  rooms: DesktopAccountRoomEntry[] | null;
}

export type AccountRoomLists = ReturnType<typeof createAccountRoomLists>;

/**
 * The account's rooms on screen: the sidebar's list and the full list for
 * Settings. A list that could not be read changes nothing, so the rooms of
 * the last good read stay. A sign-out, another account, a refusal and a good
 * read without the room remove rooms at once.
 */
export function createAccountRoomLists(
  options: Pick<DesktopAppDataOptions, "accountRooms" | "authStatus" | "settingsAccountRooms">,
) {
  // Polls and full loads can overlap: every request gets a number, and an
  // answer older than the list on screen is ignored.
  let newestRequest = 0;
  let newestShown = 0;

  /** Who the lists belong to. */
  const account = (): string => JSON.stringify([
    options.authStatus.value?.authenticated ? options.authStatus.value.account?.id ?? null : null,
    options.authStatus.value?.apiUrl ?? null,
  ]);

  // Another account or server never sees this account's rooms, also when its own list cannot be read.
  watch(account, () => {
    if (options.settingsAccountRooms.value.length || options.accountRooms.value.length) show([]);
  }, { flush: "sync" });

  /** Asks for the list. A refused account has no rooms. */
  async function readRooms(): Promise<AccountRoomsAnswer> {
    const request = ++newestRequest;
    try {
      // A single `include_archived=true` fetch covers both consumers: the sidebar
      // uses the non-archived subset while Settings needs the full list.
      return { request, rooms: await desktopIpc.room.listAccountRooms?.({ includeArchived: true, limit: 100 }) ?? null };
    } catch (error) {
      const refused = isDesktopIpcError(error) && (error.status === 401 || error.status === 403);
      return { request, rooms: refused ? [] : null };
    }
  }

  function applyRooms({ request, rooms: answered }: AccountRoomsAnswer): void {
    if (!answered || request <= newestShown) return;
    // The sign-in can expire after the list was read: without an account only this device's rooms are shown.
    const signedOut = options.authStatus.value?.authenticated === false;
    const rooms = signedOut ? answered.filter((room) => room.source === "local") : answered;
    if (rooms.some((room) => room.serverListFailed)) {
      // Not counted as shown: an older answer may still bring the server's rooms.
      show(withKeptRooms(rooms));
      return;
    }
    newestShown = request;
    show(withKnownDetails(rooms));
  }

  /** A room whose access has no answer comes without its details: what this device already shows of it stays. */
  function withKnownDetails(rooms: DesktopAccountRoomEntry[]): DesktopAccountRoomEntry[] {
    if (!rooms.some((room) => room.accessUnconfirmed)) return rooms;
    const shown = new Map(toRaw(options.settingsAccountRooms.value).map((room) => [room.roomIdentifier, room]));
    return rooms.map((room) => {
      const known = room.accessUnconfirmed ? shown.get(room.roomIdentifier) : undefined;
      if (!known) return room;
      const { focusRooms, latestMessageAt, latestMessageId } = known;
      return { ...room, focusRooms, latestMessageAt, latestMessageId };
    });
  }

  /** The server's list could not be read and only this device's rooms came: they are updated, every other room stays. */
  function withKeptRooms(deviceRooms: DesktopAccountRoomEntry[]): DesktopAccountRoomEntry[] {
    const shown = toRaw(options.settingsAccountRooms.value);
    const onServer = new Set(shown.filter((room) => room.source !== "local").map((room) => room.roomIdentifier));
    const updated = deviceRooms
      .filter((room) => !onServer.has(room.roomIdentifier))
      .map(({ serverListFailed: _, ...room }) => room);
    const updatedIds = new Set(updated.map((room) => room.roomIdentifier));
    return [...updated, ...shown.filter((room) => !updatedIds.has(room.roomIdentifier))];
  }

  function show(rooms: DesktopAccountRoomEntry[]): void {
    // The two lists are separate arrays; their room objects are shared only
    // when unchanged. Never mutate a room entry in place.
    // An unchanged poll keeps the previous references, so the sidebar and
    // Settings do not recompute when the room list did not change.
    options.accountRooms.value = reuseUnchanged(
      toRaw(options.accountRooms.value),
      rooms.filter((room) => !room.archived),
    );
    options.settingsAccountRooms.value = reuseUnchanged(toRaw(options.settingsAccountRooms.value), rooms);
  }

  /** This room is gone (deleted, or the person left it): it leaves the lists without waiting for the next one. */
  function forgetRoom(roomIdentifier: string): void {
    // A list asked for before now may still hold the room.
    newestShown = newestRequest;
    show(withoutAccountRoom(toRaw(options.settingsAccountRooms.value), roomIdentifier));
  }

  return { account, applyRooms, forgetRoom, readRooms };
}
