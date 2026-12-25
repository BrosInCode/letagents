import { activityUnread } from "../../../../../../shared/ui/activity/unread";
import { normalizeRoomIdentifier } from "../../domain/sidebar-rooms";

export type FollowedStream = ReturnType<typeof createFollowedStream>;

/**
 * Which room's stream the app follows, and which recovery reads that stream
 * still owes. The token names one time of following: what was noted under an
 * older token no longer counts.
 *
 * `room`, `token` and `activityScope` are getters: read them from the object
 * each time.
 */
export function createFollowedStream() {
  let activeStreamRoom: string | null = null;
  let activeActivityScope: string | null = null;
  let activeStreamToken = 0;
  const degradedStreamRooms = new Map<string, number>();
  const pendingVerifiedRecoveries = new Map<string, number>();
  // Recoveries not queued because the barrier read had not started yet.
  const skippedVerifiedRecoveries = new Map<string, number>();

  return {
    get room() { return activeStreamRoom; },
    get token() { return activeStreamToken; },
    /** The account the badge counted for when the app turned to this stream. */
    get activityScope() { return activeActivityScope; },
    follow(roomIdentifier: string, token: number): void {
      activeStreamRoom = roomIdentifier;
      activeActivityScope = activityUnread.scope;
      activeStreamToken = token;
    },
    stop(): void {
      activeStreamRoom = null;
      activeStreamToken = 0;
    },
    isRoom: (roomIdentifier: string | null | undefined) =>
      normalizeRoomIdentifier(activeStreamRoom) === normalizeRoomIdentifier(roomIdentifier),

    noteDegraded(roomKey: string): void { degradedStreamRooms.set(roomKey, activeStreamToken); },
    isDegraded: (roomKey: string) => degradedStreamRooms.get(roomKey) === activeStreamToken,
    queueRecovery(roomKey: string): void { pendingVerifiedRecoveries.set(roomKey, activeStreamToken); },
    recoveryIsQueued: (roomKey: string) => pendingVerifiedRecoveries.get(roomKey) === activeStreamToken,
    skipRecovery(roomKey: string): void { skippedVerifiedRecoveries.set(roomKey, activeStreamToken); },
    recoveryWasSkipped: (roomKey: string) => skippedVerifiedRecoveries.get(roomKey) === activeStreamToken,
    forgetSkippedRecovery(roomKey: string): void { skippedVerifiedRecoveries.delete(roomKey); },
    /** A read of the room closed everything it owed. */
    settleRecoveries(roomKey: string): void {
      degradedStreamRooms.delete(roomKey);
      pendingVerifiedRecoveries.delete(roomKey);
      skippedVerifiedRecoveries.delete(roomKey);
    },
    clearRecoveries(): void {
      degradedStreamRooms.clear();
      pendingVerifiedRecoveries.clear();
      skippedVerifiedRecoveries.clear();
    },
  };
}
