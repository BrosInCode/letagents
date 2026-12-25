import type { DesktopRoomSnapshot, DesktopRoomSnapshotOptions } from "../../../../electron/ipc-types";
import { desktopIpc } from "../../ipc/index.js";
import type { DesktopAppDataOptions } from "./options";

const defaultRoomSnapshotTimeoutMs = 15_000;

export type SnapshotReads = ReturnType<typeof createSnapshotReads>;

/** Reads a room from the main process, and gives up on a read that takes too long. */
export function createSnapshotReads(options: Pick<DesktopAppDataOptions, "snapshotTimeoutMs">) {
  function getRoomSnapshot(
    roomIdentifier: string | null,
    snapshotOptions?: DesktopRoomSnapshotOptions,
  ): Promise<DesktopRoomSnapshot> {
    return withSnapshotTimeout(
      snapshotOptions ? desktopIpc.room.getSnapshot(roomIdentifier, snapshotOptions) : desktopIpc.room.getSnapshot(roomIdentifier),
      roomIdentifier || "workspace room",
    );
  }

  function withSnapshotTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
    const timeoutMs = options.snapshotTimeoutMs ?? defaultRoomSnapshotTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`${label} snapshot timed out`)), timeoutMs);
      promise.then(
        (value) => {
          clearTimeout(timeout);
          resolve(value);
        },
        (error) => {
          clearTimeout(timeout);
          reject(error);
        },
      );
    });
  }

  return { getRoomSnapshot, withSnapshotTimeout };
}
