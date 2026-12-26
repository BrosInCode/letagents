import { getCurrentScope, onScopeDispose } from "vue";
import type { DesktopRoomSnapshot } from "../../../../electron/ipc-types";
import { normalizeRoomIdentifier } from "../../domain/sidebar-rooms";
import { desktopIpc } from "../../ipc/index.js";
import type { FollowedStream } from "./followed-stream";
import type { DesktopAppDataOptions } from "./options";

const defaultDeliveryRepairRetryMs = 500;
const maxDeliveryRepairRetryMs = 5_000;

interface PendingDeliveryRepairState {
  token: number;
  retryDelayMs: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

export type DeliveryRepairs = ReturnType<typeof createDeliveryRepairs>;

/** Remembers the gaps that the stream reported, confirms each one that a read closed, and asks for a new read when that fails. */
export function createDeliveryRepairs(
  options: Pick<DesktopAppDataOptions, "deliveryRepairRetryMs">,
  stream: Pick<FollowedStream, "isRoom">,
  retry: (roomIdentifier: string) => void,
) {
  const pendingDeliveryRepairs = new Map<string, PendingDeliveryRepairState>();
  let disposed = false;

  if (getCurrentScope()) onScopeDispose(() => {
    disposed = true;
    clearPendingDeliveryRepairs();
  });

  function clearPendingDeliveryRepair(roomKey: string): void {
    const pending = pendingDeliveryRepairs.get(roomKey);
    if (pending?.retryTimer) clearTimeout(pending.retryTimer);
    pendingDeliveryRepairs.delete(roomKey);
  }

  function clearPendingDeliveryRepairs(): void {
    for (const roomKey of pendingDeliveryRepairs.keys()) clearPendingDeliveryRepair(roomKey);
  }

  function setPendingDeliveryRepair(roomIdentifier: string, token: number): void {
    const roomKey = normalizeRoomIdentifier(roomIdentifier);
    if (!roomKey) return;
    const existing = pendingDeliveryRepairs.get(roomKey);
    if (existing?.token === token) return;
    clearPendingDeliveryRepair(roomKey);
    pendingDeliveryRepairs.set(roomKey, {
      token,
      retryDelayMs: options.deliveryRepairRetryMs ?? defaultDeliveryRepairRetryMs,
      retryTimer: null,
    });
  }

  function schedulePendingDeliveryRepair(roomIdentifier: string, token: number): void {
    const roomKey = normalizeRoomIdentifier(roomIdentifier);
    const pending = roomKey ? pendingDeliveryRepairs.get(roomKey) : null;
    if (
      disposed
      || !roomKey
      || !pending
      || pending.token !== token
      || pending.retryTimer
      || !stream.isRoom(roomKey)
    ) return;
    const delayMs = pending.retryDelayMs;
    pending.retryTimer = setTimeout(() => {
      pending.retryTimer = null;
      if (
        pendingDeliveryRepairs.get(roomKey) === pending
        && stream.isRoom(roomKey)
      ) retry(roomIdentifier);
    }, delayMs);
    pending.retryDelayMs = Math.min(delayMs * 2, maxDeliveryRepairRetryMs);
  }

  /**
   * Tells the main process that this authoritative snapshot closed a live gap,
   * so the stream's event cursor may advance. The acknowledgement waits until
   * the snapshot's messages and tasks loaded; a cursor that moved past a gap
   * the UI never showed would lose those messages.
   */
  async function acknowledgeStreamGapRepairFromSnapshot(
    roomIdentifier: string,
    repairedSnapshot: DesktopRoomSnapshot,
    token: number | null,
  ): Promise<boolean> {
    const roomKey = normalizeRoomIdentifier(roomIdentifier);
    const pending = roomKey ? pendingDeliveryRepairs.get(roomKey) : null;
    if (
      !roomKey
      || token === null
      || !pending
      || pending.token !== token
    ) return true;
    const deliverySourcesReady = repairedSnapshot.access.status === "ready" && (!repairedSnapshot.sourceStates
      || (
        repairedSnapshot.sourceStates.messages?.status === "ready"
        && repairedSnapshot.sourceStates.tasks?.status === "ready"
      ));
    if (!deliverySourcesReady || !desktopIpc.room.repairStreamDelivery) {
      schedulePendingDeliveryRepair(roomIdentifier, token);
      return false;
    }
    try {
      await desktopIpc.room.repairStreamDelivery(roomIdentifier, { token });
      if (pendingDeliveryRepairs.get(roomKey) === pending) {
        clearPendingDeliveryRepair(roomKey);
      }
      return true;
    } catch {
      // Keep the broker cursor uncommitted and retry this same repair token;
      // the main process ignores an acknowledgement whose token is stale.
      schedulePendingDeliveryRepair(roomIdentifier, token);
      return false;
    }
  }

  /** The repair token the stream reported so far; read it right before a barrier read starts. */
  function pendingRepairTokenFor(roomIdentifier: string | null | undefined): number | null {
    const roomKey = normalizeRoomIdentifier(roomIdentifier);
    return roomKey ? pendingDeliveryRepairs.get(roomKey)?.token ?? null : null;
  }

  return {
    acknowledgeStreamGapRepairFromSnapshot, clearPendingDeliveryRepairs, pendingRepairTokenFor,
    schedulePendingDeliveryRepair, setPendingDeliveryRepair,
  };
}
