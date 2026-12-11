import { getCurrentScope, onScopeDispose, shallowRef, watch } from "vue";
import type { DesktopSupervisorManifestEntry } from "../../../../../../electron/ipc-types";
import type { AgentInspectorProjection } from "../../../../domain/agent-inspector";
import {
  REPLACED_TURN_MAX_STOPS,
  REPLACED_TURN_STOP_RETRY_MS,
  replacedTurnsToStop,
  type ReplacedAgentTurn,
  type StoppableAgentTurn,
} from "../../../../domain/replaced-agent-turns";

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
  /** Stops the turn the agent runs on that message. False when the stop did not reach the supervisor. */
  stopTurn: (entryId: string, roomId: string, messageId: string) => Promise<boolean>;
}

/** What the stop of a replaced turn reads from the room shell. Read on use: the shell fills these in later. */
export interface ReplacedTurnStopContext {
  props: { room: { identifier: string } };
  agentInspectorActionState: { value: { status: string; entryId: string } | null };
  agentInspectorProjections: { value: readonly AgentInspectorProjection[] };
  refreshSupervisorStatus: () => Promise<{ generation: number } | null | undefined>;
  refreshSupervisorEntries: () => Promise<unknown>;
  /** The room's durable turn control. It sends nothing, and answers null, when the turn is no longer the same. */
  dispatchExactTurnControl: (
    projection: AgentInspectorProjection, daemonGeneration: number, correction: string | null, isCurrent: () => boolean,
  ) => Promise<unknown>;
}

/**
 * Stops the turn an agent runs on one message. The Inspector's stop needs its
 * agent open and shows its progress there; it sends nothing otherwise. This
 * one runs with no Inspector, because the person is in the message's receipt,
 * and it names the message: a later turn of the agent is never stopped. The
 * answer is true when the stop reached the supervisor.
 */
export function replacedTurnStop(shell: ReplacedTurnStopContext) {
  const sending = new Set<string>();
  return async (entryId: string, roomId: string, sourceMessageId: string): Promise<boolean> => {
    const current = () => shell.agentInspectorProjections.value.find((candidate) => candidate.entryId === entryId);
    const onMessage = (projection: AgentInspectorProjection | undefined): projection is AgentInspectorProjection =>
      projection?.entry.roomId === roomId && projection.resourceFreshness === "fresh" && projection.turnControl?.canStop === true
      && projection.entry.roomAgentState?.turn.sourceMessageId === sourceMessageId;
    const projection = current();
    if (shell.props.room.identifier !== roomId || !onMessage(projection)) return false;
    // One turn action for an agent at a time: an action the person runs in the Inspector keeps its place.
    const inspector = shell.agentInspectorActionState.value;
    if (sending.has(entryId) || (inspector?.status === "running" && inspector.entryId === entryId)) return false;
    sending.add(entryId);
    try {
      const status = await shell.refreshSupervisorStatus();
      if (!status) return false;
      return Boolean(await shell.dispatchExactTurnControl(projection, status.generation, null,
        () => shell.props.room.identifier === roomId && onMessage(current())));
    } catch {
      return false;
    } finally {
      sending.delete(entryId);
      void shell.refreshSupervisorEntries().catch(() => undefined);
    }
  };
}

/** A little after the wait, so the look that follows finds the stop due. */
const RECHECK_MS = REPLACED_TURN_STOP_RETRY_MS + 250;

/**
 * "Ask instead" gave a message to another agent. The server took it from the
 * replaced agents; the ones this app runs are stopped here, now or when they
 * start on it. Agents that run elsewhere are not this app's to stop.
 */
export function useReplacedAgentTurns(options: ReplacedAgentTurnsOptions) {
  /**
   * Replaced agents this app runs whose turn on the message is not over yet.
   * Each watch names its room: message ids repeat across rooms, so a watch
   * must never match an agent of the room the person opens next.
   */
  const replacedTurns = shallowRef<Array<ReplacedAgentTurn & { roomId: string }>>([]);
  let recheck: ReturnType<typeof setTimeout> | null = null;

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
    if (recheck) clearTimeout(recheck);
    recheck = null;
    if (replacedTurns.value.length === 0) return;
    const roomId = options.roomIdentifier();
    // Leaving the room ends its watches: the app no longer follows that room's agents.
    const inRoom = replacedTurns.value.filter((turn) => turn.roomId === roomId);
    const { stops, remaining } = replacedTurnsToStop(inRoom, roomAgents(), Date.now());
    if (remaining.length !== replacedTurns.value.length || remaining.some((turn, index) => turn !== replacedTurns.value[index])) {
      replacedTurns.value = remaining;
    }
    for (const stop of stops) void options.stopTurn(stop.entryId, roomId, stop.messageId).catch(() => false);
    // A turn that is still on its message is looked at again: a stop can fail, or be refused. Not after the last stop.
    if (remaining.some((turn) => turn.seen && (turn.stops ?? 0) < REPLACED_TURN_MAX_STOPS)) recheck = setTimeout(stopReplacedTurns, RECHECK_MS);
  }

  /** Safe to call again for the same message and agent: a watch that exists is kept as it is. */
  function stopReplacedAgents(messageId: string, agentKeys: readonly string[]): void {
    const at = Date.now();
    const roomId = options.roomIdentifier();
    const mine = new Set(roomAgents().map((agent) => agent.agentKey));
    const watched = new Set(replacedTurns.value
      .filter((turn) => turn.roomId === roomId && turn.messageId === messageId).map((turn) => turn.agentKey));
    const added = [...new Set(agentKeys)].filter((agentKey) => mine.has(agentKey) && !watched.has(agentKey))
      .map((agentKey) => ({ roomId, messageId, agentKey, at }));
    if (added.length === 0) return;
    replacedTurns.value = [...replacedTurns.value, ...added];
    stopReplacedTurns();
  }

  // While an agent is watched: every change of the room, of a turn, or of what can be stopped, asks again.
  watch(
    () => replacedTurns.value.length === 0 ? "" : `${options.roomIdentifier()}|${roomAgents()
      .map((agent) => `${agent.entryId}:${agent.sourceMessageId ?? ""}:${agent.canStop}`).join("|")}`,
    stopReplacedTurns,
  );
  if (getCurrentScope()) onScopeDispose(() => { if (recheck) clearTimeout(recheck); });

  return { stopReplacedAgents };
}
