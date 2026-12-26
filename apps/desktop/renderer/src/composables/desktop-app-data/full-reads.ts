import type { DesktopRoomSnapshot, DesktopRoomSnapshotOptions } from "../../../../electron/ipc-types";
import {
  isCompleteRoomSnapshot,
  snapshotCoversRoomCopy,
  snapshotMatchesRoom,
} from "../../domain/desktop-room-snapshots";
import type { FollowedStream } from "./followed-stream";
import type { DesktopAppDataOptions } from "./options";
import type { SelectedSnapshotStore } from "./selected-snapshot-store";

export type FullReads = ReturnType<typeof createFullReads>;

/** Knows whether the whole room was read under the stream that runs now, and so what the next read may leave out. */
export function createFullReads(
  options: Pick<DesktopAppDataOptions, "selectedSnapshot">,
  stream: Pick<FollowedStream, "room" | "token">,
  { showsCachedPaint }: Pick<SelectedSnapshotStore, "showsCachedPaint">,
) {
  // The stream token under which a full read of the stream's room last landed
  // on screen. A read after a gap may leave sections out only then.
  let fullReadStreamToken: number | null = null;
  // A full read that was asked for while another read of the room held the
  // stream's events back. That read began earlier, so one more follows it.
  let queuedFullRead: { roomKey: string; streamToken: number } | null = null;

  /**
   * A full read of the stream's room landed on screen under `streamToken`.
   * From now on a read after a gap of this stream may leave the poll-only
   * sections out: they were read with the room and the periodic read keeps
   * them. A token that is no longer the stream's (another room, a newer
   * barrier) notes nothing.
   */
  function noteFullReadOnScreen(read: DesktopRoomSnapshot, streamToken: number | null): void {
    if (streamToken === null || streamToken !== stream.token) return;
    if (!isCompleteRoomSnapshot(read) || !snapshotMatchesRoom(read, stream.room)) return;
    if (!snapshotMatchesRoom(options.selectedSnapshot.value, stream.room)) return;
    fullReadStreamToken = streamToken;
  }

  /**
   * The room on screen, when a full read under the current stream put it
   * there: it is newer than `earlier`, a read of the same room that began
   * before that stream. Null when the screen holds anything else.
   */
  function roomReadUnderCurrentStream(earlier: DesktopRoomSnapshot): DesktopRoomSnapshot | null {
    const shown = options.selectedSnapshot.value;
    if (fullReadStreamToken === null || fullReadStreamToken !== stream.token) return null;
    if (!snapshotCoversRoomCopy(shown, earlier) || !snapshotMatchesRoom(shown, stream.room)) return null;
    if (showsCachedPaint()) return null;
    return shown;
  }

  /** Whether a full read waits for this room under the current stream; a wait for anything else is dropped. */
  function fullReadIsQueued(roomKey: string | null): boolean {
    if (!queuedFullRead) return false;
    if (queuedFullRead.roomKey === roomKey && queuedFullRead.streamToken === stream.token) return true;
    queuedFullRead = null;
    return false;
  }

  /** One full read of the room follows the read that runs now. */
  function queueFullRead(roomKey: string): void {
    queuedFullRead = { roomKey, streamToken: stream.token };
  }

  function dropQueuedFullRead(): void {
    queuedFullRead = null;
  }

  /**
   * What a read after a stream gap asks for. A gap can leave only the
   * stream-fed sections behind (messages, tasks, reasoning, live activity,
   * artifacts, GitHub events); the periodic metadata read keeps the others
   * fresh. So when the room on screen is a complete snapshot of this room,
   * only the stream-fed sources are read and its other sections stay. A
   * placeholder, a cached paint or another room gets the full read.
   *
   * The first read after the stream turned to this room is a full one too.
   * The room may show a copy kept while another room was open, and nothing
   * read the poll-only sections of that copy in the meantime.
   */
  function gapReadOptions(roomIdentifier: string): DesktopRoomSnapshotOptions | undefined {
    const shown = options.selectedSnapshot.value;
    if (!isCompleteRoomSnapshot(shown) || !snapshotMatchesRoom(shown, roomIdentifier)) return undefined;
    if (showsCachedPaint()) return undefined;
    if (fullReadStreamToken !== stream.token) return undefined;
    return { sources: "stream_fed" };
  }

  return {
    dropQueuedFullRead, fullReadIsQueued, gapReadOptions, noteFullReadOnScreen, queueFullRead, roomReadUnderCurrentStream,
  };
}
