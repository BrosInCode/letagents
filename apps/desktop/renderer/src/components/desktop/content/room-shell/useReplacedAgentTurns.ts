import { shallowRef, watch } from "vue";
import type { DesktopSupervisorManifestEntry } from "../../../../../../electron/ipc-types";
import { replacedTurnsToStop, type ReplacedAgentTurn, type StoppableAgentTurn } from "../../../../domain/replaced-agent-turns";

/** What the room knows of an agent's turn control. */
interface TurnControlProjection {
  entryId: string;
  resourceFreshness: string;
  turnControl?: { canStop: boolean } | null;
}

export interface ReplacedAgentTurnsOptions {
  roomIdentifier: () => string;
  /** The agents this app runs, in any room. */
  supervisorEntries: () => readonly DesktopSupervisorManifestEntry[];
  /** Read on use: the room fills this list after the composable starts. */
  projections: () => readonly TurnControlProjection[];
  stopTurn: (entryId: string, roomId: string) => void;
}

/**
 * "Ask instead" gave a message to another agent. The server took it from the
 * replaced agents; the ones this app runs are stopped here, now or when they
 * start on it. Agents that run elsewhere are not this app's to stop.
 */
export function useReplacedAgentTurns(options: ReplacedAgentTurnsOptions) {
  /**
   * Replaced agents this app runs whose turn on the message has not been
   * stopped yet. Each watch names its room: message ids repeat across rooms,
   * so a watch must never match an agent of the room the person opens next.
   */
  const replacedTurns = shallowRef<Array<ReplacedAgentTurn & { roomId: string }>>([]);

  function roomAgents(): StoppableAgentTurn[] {
    const roomId = options.roomIdentifier();
    const projections = new Map(options.projections().map((projection) => [projection.entryId, projection]));
    return options.supervisorEntries().filter((entry) => entry.roomId === roomId).map((entry) => ({
      entryId: entry.id,
      agentKey: entry.agentKey ?? null,
      sourceMessageId: entry.roomAgentState?.turn.sourceMessageId ?? null,
      canStop: projections.get(entry.id)?.resourceFreshness === "fresh" && projections.get(entry.id)?.turnControl?.canStop === true,
    }));
  }

  function stopReplacedTurns(): void {
    if (replacedTurns.value.length === 0) return;
    const roomId = options.roomIdentifier();
    // Leaving the room ends its watches: the app no longer follows that room's agents.
    const inRoom = replacedTurns.value.filter((turn) => turn.roomId === roomId);
    const { stopEntryIds, remaining } = replacedTurnsToStop(inRoom, roomAgents(), Date.now());
    if (remaining.length !== replacedTurns.value.length) replacedTurns.value = remaining;
    for (const entryId of stopEntryIds) options.stopTurn(entryId, roomId);
  }

  function stopReplacedAgents(messageId: string, agentKeys: readonly string[]): void {
    const at = Date.now();
    const roomId = options.roomIdentifier();
    const mine = new Set(roomAgents().map((agent) => agent.agentKey));
    replacedTurns.value = [
      ...replacedTurns.value.filter((turn) => turn.roomId !== roomId || turn.messageId !== messageId || !agentKeys.includes(turn.agentKey)),
      ...agentKeys.filter((agentKey) => mine.has(agentKey)).map((agentKey) => ({ roomId, messageId, agentKey, at })),
    ];
    stopReplacedTurns();
  }

  // While an agent is watched: every change of the room, of a turn, or of what can be stopped, asks again.
  watch(
    () => replacedTurns.value.length === 0 ? "" : `${options.roomIdentifier()}|${roomAgents()
      .map((agent) => `${agent.entryId}:${agent.sourceMessageId ?? ""}:${agent.canStop}`).join("|")}`,
    stopReplacedTurns,
  );

  return { stopReplacedAgents };
}
