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
  /** The agent was seen on the message. When its turn is no longer on it, the watch ends. */
  seen?: boolean;
  /** How many stops were sent for the turn, and when the last one was, in ms. */
  stops?: number;
  stopSentAt?: number;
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

/** A stop that did not end the turn is sent again after this long. */
export const REPLACED_TURN_STOP_RETRY_MS = 10_000;

/**
 * After this many stops no more are sent: this app cannot stop that turn. The
 * watch stays until the turn is no longer on the message, so nothing that asks
 * again for the same agent and message (the message's receipt does) can start
 * the count anew.
 */
export const REPLACED_TURN_MAX_STOPS = 5;

/**
 * The turns to stop now, and the replaced agents still to watch.
 *
 * A watch does not end when a stop is sent: the stop can fail on its way, or
 * the provider can refuse it. It ends when the agent's turn is no longer on
 * the message. Until then a stop is sent again after a wait, a few times, and
 * after the last one the watch stays and sends nothing. A turn that cannot be
 * stopped yet stays watched; the next change of the agents asks again. An
 * unchanged watch keeps its object, so the caller can tell whether anything
 * moved.
 */
export function replacedTurnsToStop<Turn extends ReplacedAgentTurn>(
  pending: readonly Turn[],
  agents: readonly StoppableAgentTurn[],
  now: number,
): { stops: Array<{ entryId: string; messageId: string }>; remaining: Turn[] } {
  const stops: Array<{ entryId: string; messageId: string }> = [];
  const remaining: Turn[] = [];
  for (const turn of pending) {
    // Only a turn that never started is given up after the wait. One that runs is watched to its end.
    if (!turn.seen && now - turn.at > REPLACED_TURN_WAIT_MS) continue;
    const running = agents.filter((agent) => agent.agentKey === turn.agentKey && agent.sourceMessageId === turn.messageId);
    if (running.length === 0) {
      // Not started yet: wait for it. Seen before: its turn on the message is over.
      if (!turn.seen) remaining.push(turn);
      continue;
    }
    const sent = turn.stops ?? 0;
    if (sent >= REPLACED_TURN_MAX_STOPS) { remaining.push(turn); continue; }
    const due = turn.stopSentAt === undefined || now - turn.stopSentAt >= REPLACED_TURN_STOP_RETRY_MS;
    const stoppable = due ? running.filter((agent) => agent.canStop) : [];
    for (const agent of stoppable) {
      if (!stops.some((stop) => stop.entryId === agent.entryId)) stops.push({ entryId: agent.entryId, messageId: turn.messageId });
    }
    if (stoppable.length > 0) remaining.push({ ...turn, seen: true, stops: sent + 1, stopSentAt: now });
    else remaining.push(turn.seen ? turn : { ...turn, seen: true });
  }
  return { stops, remaining };
}

/** A receipt, as far as a replaced agent is concerned. */
interface ReceiptAgents {
  agents: ReadonlyArray<{ agentKey: string; state: string }>;
}

/**
 * The turns this app runs now on a message whose receipt says that the sender
 * replaced the agent. This is what the room shows, so it also holds when the
 * answer to "Ask instead" never arrived here, or when the person asked from
 * another window.
 */
export function replacedTurnsInReceipts(
  agents: ReadonlyArray<Pick<StoppableAgentTurn, "agentKey" | "sourceMessageId">>,
  receiptFor: (messageId: string) => ReceiptAgents | null | undefined,
): Array<{ messageId: string; agentKey: string }> {
  const turns: Array<{ messageId: string; agentKey: string }> = [];
  for (const { agentKey, sourceMessageId: messageId } of agents) {
    if (!agentKey || !messageId) continue;
    if (receiptFor(messageId)?.agents.some((agent) => agent.agentKey === agentKey && agent.state === "replaced")) {
      turns.push({ messageId, agentKey });
    }
  }
  return turns;
}

/**
 * What the chat shows under a message for the agents this app runs, without
 * the stopped turn of a replaced agent. The stop ends that turn as a failure
 * ("The provider turn was interrupted…"), but the person asked for it, and the
 * message's receipt reads "Replaced". Any other state of the agent stays: a
 * turn that could not be stopped, or that waits for its owner, still needs
 * its owner. The same map comes back when nothing is hidden.
 */
export function withoutReplacedTurnFailures<Outcome extends { agentId: string; state: string }>(
  byMessage: Record<string, Outcome[]>,
  agentKeyOf: (agentId: string) => string | null | undefined,
  receiptFor: (messageId: string) => ReceiptAgents | null | undefined,
): Record<string, Outcome[]> {
  let shown: Record<string, Outcome[]> | null = null;
  for (const [messageId, outcomes] of Object.entries(byMessage)) {
    if (!outcomes.some((outcome) => outcome.state === "acknowledged_failed")) continue;
    const replaced = new Set(receiptFor(messageId)?.agents.filter((agent) => agent.state === "replaced").map((agent) => agent.agentKey));
    if (replaced.size === 0) continue;
    const kept = outcomes.filter((outcome) => outcome.state !== "acknowledged_failed" || !replaced.has(agentKeyOf(outcome.agentId) ?? ""));
    if (kept.length === outcomes.length) continue;
    shown ??= { ...byMessage };
    if (kept.length > 0) shown[messageId] = kept;
    else delete shown[messageId];
  }
  return shown ?? byMessage;
}
