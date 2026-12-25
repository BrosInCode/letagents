import { normalizeRoomIdentifier } from "../../domain/sidebar-rooms";
import type { DeliveryRepairs } from "./delivery-repairs";
import type { FollowedStream } from "./followed-stream";
import type { FullReads } from "./full-reads";
import type { HeldStreamEvents } from "./held-stream-events";
import type { DesktopAppDataOptions } from "./options";
import type { createStreamEvents } from "./stream-events";

interface StreamBarrierActions extends Pick<DeliveryRepairs, "clearPendingDeliveryRepairs" | "pendingRepairTokenFor"> {
  fullReadIsQueued: FullReads["fullReadIsQueued"];
  handleRoomStreamEvent: ReturnType<typeof createStreamEvents>["handleRoomStreamEvent"];
  /** Reads the room again, because the read that ended did not cover everything. */
  reconcile: (roomIdentifier: string) => void;
}

export type StreamBarrier = ReturnType<typeof createStreamBarrier>;

/**
 * Turns the stream to a room, with or without a read of that room. With a
 * read, the stream starts first and its events are held until the read ended.
 */
export function createStreamBarrier(
  options: Pick<DesktopAppDataOptions, "syncRoomStream">,
  stream: FollowedStream,
  held: HeldStreamEvents,
  {
    clearPendingDeliveryRepairs, pendingRepairTokenFor, fullReadIsQueued, handleRoomStreamEvent, reconcile,
  }: StreamBarrierActions,
) {
  async function beginRoomSnapshotBarrier(roomIdentifier: string): Promise<number> {
    const roomKey = normalizeRoomIdentifier(roomIdentifier);
    const preserveDegradedStream = Boolean(
      roomKey
      && stream.isRoom(roomKey)
      && stream.isDegraded(roomKey),
    );
    if (!preserveDegradedStream) {
      stream.clearRecoveries();
      clearPendingDeliveryRepairs();
    }
    const token = held.hold(roomIdentifier);
    stream.follow(roomIdentifier, preserveDegradedStream ? stream.token : token);
    held.awaitStream(token);
    try {
      await options.syncRoomStream(roomIdentifier, null);
      return token;
    } catch (error) {
      releaseRoomSnapshotBarrier(roomIdentifier, token, false);
      throw error;
    } finally {
      held.streamAnswered(token);
    }
  }

  /**
   * A barrier read closes only the gap whose token was pending when the read
   * started. If the stream reported a newer gap while the read ran, ask the
   * barrier release for one more read: it captures the new token first.
   */
  function queueRepairReadIfGapChanged(roomIdentifier: string, tokenAtReadStart: number | null): void {
    const roomKey = normalizeRoomIdentifier(roomIdentifier);
    if (!roomKey || !stream.isRoom(roomKey)) return;
    // This read completed after the boundary whose recovery was skipped.
    stream.forgetSkippedRecovery(roomKey);
    const pendingToken = pendingRepairTokenFor(roomKey);
    if (pendingToken === null || pendingToken === tokenAtReadStart) return;
    stream.queueRecovery(roomKey);
  }

  /**
   * A barrier read that did not complete (error, timeout, or dropped) while
   * its room is still the stream's room: queue the recovery read that was
   * skipped because this read was expected to cover it. Call before the
   * barrier is released; the release then runs exactly one read.
   */
  function queueSkippedRecoveryAfterFailedRead(roomIdentifier: string | null, barrierToken: number | null): void {
    const roomKey = normalizeRoomIdentifier(roomIdentifier);
    if (
      !roomKey
      || barrierToken === null
      || barrierToken !== held.generation
      || !held.holdsRoom(roomKey)
      || !stream.isRoom(roomKey)
      || !stream.recoveryWasSkipped(roomKey)
    ) return;
    stream.forgetSkippedRecovery(roomKey);
    stream.queueRecovery(roomKey);
  }

  async function syncSelectedRoomStream(roomIdentifier: string | null): Promise<void> {
    const roomKey = normalizeRoomIdentifier(roomIdentifier);
    if (!roomKey) {
      held.drop();
      stream.stop();
      stream.clearRecoveries();
      clearPendingDeliveryRepairs();
      await options.syncRoomStream(null);
      return;
    }
    if (roomIdentifier && !stream.isRoom(roomKey)) {
      stream.follow(roomIdentifier, held.drop());
      stream.clearRecoveries();
      clearPendingDeliveryRepairs();
    }
    await options.syncRoomStream(roomIdentifier);
  }

  function finishRoomSnapshotBarrier(roomIdentifier: string, token: number | null): void {
    releaseRoomSnapshotBarrier(roomIdentifier, token, true);
  }

  function releaseRoomSnapshotBarrier(
    roomIdentifier: string,
    token: number | null,
    reconcilePending: boolean,
  ): void {
    if (
      token !== held.generation
      || !held.holdsRoom(roomIdentifier)
    ) return;
    const { pending, overflowed } = held.release();
    for (const buffered of pending) handleRoomStreamEvent(buffered);
    const roomKey = normalizeRoomIdentifier(roomIdentifier);
    if (reconcilePending && (
      roomKey
      && stream.isRoom(roomKey)
      && (stream.recoveryIsQueued(roomKey) || fullReadIsQueued(roomKey))
    )) {
      reconcile(roomIdentifier);
    }
    if (overflowed && stream.isRoom(roomKey)) {
      reconcile(roomIdentifier);
    }
  }

  return {
    beginRoomSnapshotBarrier, finishRoomSnapshotBarrier, queueRepairReadIfGapChanged,
    queueSkippedRecoveryAfterFailedRead, syncSelectedRoomStream,
  };
}
