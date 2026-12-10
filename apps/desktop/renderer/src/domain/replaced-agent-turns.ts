/**
 * "Ask instead" takes a message from the agents conversation routing chose
 * and gives it to another agent. The server marks their receipts replaced,
 * but only the app that runs an agent can stop its turn. An agent that is on
 * the message now stops at once. One that still has it queued behind other
 * work stops when it starts on it.
 */
export interface ReplacedAgentTurn {
  messageId: string;
  agentKey: string;
  /** When the sender replaced the agent, in ms. */
  at: number;
}

/** An agent this app runs, as far as stopping a turn is concerned. */
export interface StoppableAgentTurn {
  entryId: string;
  agentKey: string | null;
  /** The message its current turn answers, or null between turns. */
  sourceMessageId: string | null;
  /** Whether the turn can be stopped now. */
  canStop: boolean;
}

/** A queued turn that has not started after this long is no longer waited for. */
export const REPLACED_TURN_WAIT_MS = 30 * 60 * 1000;

/**
 * The turns to stop now, and the replaced agents still to watch. A turn that
 * cannot be stopped yet stays watched; the next change of the agents asks again.
 */
export function replacedTurnsToStop<Turn extends ReplacedAgentTurn>(
  pending: readonly Turn[],
  agents: readonly StoppableAgentTurn[],
  now: number,
): { stopEntryIds: string[]; remaining: Turn[] } {
  const stopEntryIds: string[] = [];
  const remaining: Turn[] = [];
  for (const turn of pending) {
    if (now - turn.at > REPLACED_TURN_WAIT_MS) continue;
    const running = agents.filter((agent) => agent.agentKey === turn.agentKey && agent.sourceMessageId === turn.messageId);
    const stoppable = running.filter((agent) => agent.canStop);
    for (const agent of stoppable) if (!stopEntryIds.includes(agent.entryId)) stopEntryIds.push(agent.entryId);
    if (stoppable.length === 0) remaining.push(turn);
  }
  return { stopEntryIds, remaining };
}
