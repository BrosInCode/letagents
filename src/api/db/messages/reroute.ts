/**
 * A sender gives a message that conversation routing already judged to
 * another agent, without sending it again: the same message gets one more
 * receipt. The agents the sender replaces keep their receipt, marked
 * `replaced`, so the history of the message stays whole.
 */
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";

import { db } from "../client.js";
import {
  jev_routing_jobs,
  message_agent_receipt_events,
  message_agent_receipts,
  message_reroutes,
  messages,
  room_agent_sessions,
} from "../schema.js";
import type { MessageRecipientAgentTarget } from "../types.js";
import { enqueueWakeDeliveriesForDeferredReceiptsTx } from "../../wake-rules/webhook-enqueue.js";
import { applyDeferredJevReceipts } from "./jev-routing-hint.js";
import { finishReplyTurnsTx, type ReleasedReplyTurn } from "./reply-turns.js";

/** The activation reason of a receipt the sender added by hand. */
export const SENDER_REROUTE_REASON = "sender_reroute";

/** The terminal state of a receipt whose agent the sender replaced. */
export const REPLACED_RECEIPT_STATE = "replaced";

/** A receipt in one of these states has an agent that may still answer; only such a receipt can be replaced. */
export const REPLACEABLE_RECEIPT_STATES = ["queued", "responding", "retrying", "blocked"] as const;

/** The activation reason of a receipt conversation routing added. Only such a receipt can be replaced. */
export const ROUTED_RECEIPT_REASON = "jev_routed";

/** Routing wakes a few agents for one message, so a longer list is not a real request. */
export const MAX_REROUTE_REPLACES = 20;

export type RerouteMessageResult =
  | {
    status: "rerouted";
    target: MessageRecipientAgentTarget;
    replaced_agent_keys: string[];
    released_reply_turns: ReleasedReplyTurn[];
    wake_rule_deliveries: number;
  }
  /** Not a message this person sent, or not one a person wrote. */
  | { status: "not_found" }
  /** Routing never judged the message, or has not finished. */
  | { status: "not_routed" }
  /** The agent already has this message. */
  | { status: "already_asked" }
  /** The agent has no running session in the room that can take it. */
  | { status: "agent_unavailable" };

export async function rerouteMessageToAgent(input: {
  roomId: string;
  messageNumber: number;
  agentKey: string;
  /** Agents routing chose that the sender no longer wants an answer from. */
  replaces: readonly string[];
  requesterAccountId: string;
}): Promise<RerouteMessageResult> {
  const agentKey = input.agentKey.trim();
  const replaces = [...new Set(input.replaces.map((key) => key.trim()).filter((key) => key && key !== agentKey))]
    .slice(0, MAX_REROUTE_REPLACES);
  return db.transaction(async (tx): Promise<RerouteMessageResult> => {
    // The same fence as a send and a routing pass: deletion of room content
    // takes it exclusively.
    await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${input.roomId}, 9510))`);
    const [message] = await tx
      .select({ number: messages.number, publisher_agent_key: messages.publisher_agent_key })
      .from(messages)
      .where(and(
        eq(messages.room_id, input.roomId),
        eq(messages.number, input.messageNumber),
        eq(messages.publisher_account_id, input.requesterAccountId),
        eq(messages.source, "browser"),
        sql`${messages.publisher_agent_key} IS NULL`,
        sql`${messages.publisher_agent_session_id} IS NULL`,
        sql`${messages.visibility} IS NULL`,
        sql`${messages.rental_session_id} IS NULL`,
      ));
    if (!message) return { status: "not_found" };

    // Only a message routing judged can be given to another agent this way.
    // A message that named its agents already went where its sender said.
    const [job] = await tx
      .select({ state: jev_routing_jobs.state })
      .from(jev_routing_jobs)
      .where(and(
        eq(jev_routing_jobs.room_id, input.roomId),
        eq(jev_routing_jobs.message_number, input.messageNumber),
        sql`${jev_routing_jobs.plan}->>'mode' = 'active'`,
      ));
    if (!job || job.state !== "completed") return { status: "not_routed" };

    const [existing] = await tx
      .select({ id: message_agent_receipts.id })
      .from(message_agent_receipts)
      .where(and(
        eq(message_agent_receipts.message_room_id, input.roomId),
        eq(message_agent_receipts.message_number, input.messageNumber),
        eq(message_agent_receipts.agent_key, agentKey),
      ));
    if (existing) return { status: "already_asked" };

    const applied = await applyDeferredJevReceipts(
      tx,
      { mode: "active", roomId: input.roomId, message: { number: message.number, publisher_agent_key: null }, heuristic: null },
      { reason: SENDER_REROUTE_REASON, agentKeys: [agentKey] },
    );
    const target = applied.find((candidate) => candidate.agent_key === agentKey);
    if (!target) {
      // Two requests for this agent ran at the same time (the desktop app and
      // the web). The other one added the receipt while this one waited.
      const [added] = await tx
        .select({ id: message_agent_receipts.id })
        .from(message_agent_receipts)
        .where(and(
          eq(message_agent_receipts.message_room_id, input.roomId),
          eq(message_agent_receipts.message_number, input.messageNumber),
          eq(message_agent_receipts.agent_key, agentKey),
        ));
      return { status: added ? "already_asked" : "agent_unavailable" };
    }

    // Compare-and-set per receipt, with its history event in the same
    // transaction: an agent that finished meanwhile keeps its real outcome.
    const replaced = replaces.length === 0 ? [] : (await tx.execute<{
      id: string; agent_key: string; from_state: string; turn_position: number | null;
    }>(sql`
      WITH open AS (
        SELECT receipt.id, receipt.receipt_state
          FROM ${message_agent_receipts} AS receipt
         WHERE receipt.message_room_id = ${input.roomId}
           AND receipt.message_number = ${input.messageNumber}
           AND receipt.agent_key IN (SELECT value FROM jsonb_array_elements_text(${JSON.stringify(replaces)}::jsonb))
           AND receipt.receipt_state IN (${sql.join(REPLACEABLE_RECEIPT_STATES.map((state) => sql`${state}`), sql`, `)})
           -- An agent the sender asked by hand, or one a wake rule woke, is not routing's choice.
           AND receipt.activation_reason = ${ROUTED_RECEIPT_REASON}
         FOR UPDATE OF receipt
      )
      UPDATE ${message_agent_receipts} AS receipt
         SET receipt_state = ${REPLACED_RECEIPT_STATE}, updated_at = now()
        FROM open
       WHERE receipt.id = open.id
      RETURNING receipt.id, receipt.agent_key, open.receipt_state AS from_state, receipt.turn_position
    `)).rows;
    if (replaced.length > 0) {
      const timestamp = new Date().toISOString();
      await tx.insert(message_agent_receipt_events).values(replaced.map((receipt) => ({
        id: `rcpt_evt_${randomUUID().replace(/-/g, "")}`,
        receipt_id: receipt.id,
        message_room_id: input.roomId,
        message_number: input.messageNumber,
        from_state: receipt.from_state,
        to_state: REPLACED_RECEIPT_STATE,
        // A person did this, not an agent session.
        actor_session_id: null,
        timestamp,
      })));
    }
    // A replaced agent's reply turn is over: the next position need not wait
    // out its deadline, and its hold no longer stops the agent's own reading.
    const releasedReplyTurns = await finishReplyTurnsTx(tx, input.roomId, replaced
      .filter((receipt) => receipt.turn_position !== null)
      .map((receipt) => ({ message_number: input.messageNumber, agent_key: receipt.agent_key })));

    await tx.insert(message_reroutes).values({
      room_id: input.roomId,
      message_number: input.messageNumber,
      agent_key: agentKey,
      agent_session_id: target.agent_session_id,
      requested_by_account_id: input.requesterAccountId,
      replaced_agent_keys: replaced.map((receipt) => receipt.agent_key),
    });
    // An agent routed now is woken by its wake rules too, as a send-time receipt would have.
    const wakeRuleDeliveries = await enqueueWakeDeliveriesForDeferredReceiptsTx(tx, {
      roomId: input.roomId,
      messageNumber: input.messageNumber,
      agentKeys: [agentKey],
    });
    return {
      status: "rerouted",
      target,
      replaced_agent_keys: replaced.map((receipt) => receipt.agent_key),
      released_reply_turns: releasedReplyTurns,
      wake_rule_deliveries: wakeRuleDeliveries,
    };
  });
}

/**
 * Conversation routing's top agents for one message, best first, the ones it
 * woke included. Null when routing never judged the message: such a message
 * takes no reroute.
 */
export async function getRoutingShortlist(roomId: string, messageNumber: number): Promise<string[] | null> {
  const [job] = await db
    .select({ candidates: jev_routing_jobs.candidates })
    .from(jev_routing_jobs)
    .where(and(
      eq(jev_routing_jobs.room_id, roomId),
      eq(jev_routing_jobs.message_number, messageNumber),
      eq(jev_routing_jobs.state, "completed"),
      sql`${jev_routing_jobs.plan}->>'mode' = 'active'`,
    ))
    .limit(1);
  return job ? job.candidates ?? [] : null;
}

/**
 * Late delivery of a rerouted message.
 *
 * A worker reads forward from its position, and a rerouted message lies
 * behind it. So the poll route hands the message over itself, and the
 * reader's cursor cannot confirm that it arrived. A hand-over is therefore
 * repeated until the row is settled:
 *   - the worker reported an observation span that covers the message, or
 *   - the agent's receipt left `queued` (it started on the message), or
 *   - the attempts ran out.
 * A worker that takes a message twice by its id is not harmed by a repeat.
 * The poll route puts one such message on a page, alone, so no reader's own
 * page limit can cut the page behind it and move the reader back.
 */

/** How often one rerouted message is handed over at most. */
export const LATE_REROUTE_MAX_ATTEMPTS = 3;

/** The wait before a hand-over that was not confirmed is repeated. */
export const LATE_REROUTE_RETRY_MS = 30_000;

export interface LateRerouteClaim {
  /** Rerouted messages to hand over now, oldest first. */
  messageNumbers: number[];
  /** When a hand-over waits for its confirmation: how long until it is due again. Null when nothing waits. */
  retryAfterMs: number | null;
}

/**
 * Take the rerouted messages that are due for this session: at or behind the
 * reader's position, not settled, receipt still `queued`. A message ahead of
 * the reader is left alone; the ordinary read reaches it. Rows whose receipt
 * moved on, or whose attempts ran out, are settled here.
 *
 * A receipt belongs to the session that was live when the person asked. So
 * this session takes a row only when it is that session, or when that session
 * has ended and this one is the agent's only live session, with the same
 * owner (the rule of attachReceiptAuthorityActivations). Another session of
 * the agent leaves the row alone: it neither takes an attempt nor delays the
 * session that may have it.
 *
 * A row another poll holds at this moment is waited for, not skipped: a
 * skipped row would give this poll no time to come back, and the hand-over
 * would wait for the reader's next poll.
 */
export async function claimLateRerouteDeliveries(input: {
  roomId: string;
  agentKey: string;
  agentSessionId: string;
  /** The reader's position. */
  cursorNumber: number;
}): Promise<LateRerouteClaim> {
  const retrySeconds = LATE_REROUTE_RETRY_MS / 1000;
  const result = await db.execute<{ claimed: number[] | string; wait_ms: string | number | null }>(sql`
    WITH pending AS (
      SELECT reroute.message_number, reroute.delivered_at, reroute.delivery_attempts, receipt.receipt_state,
             (reroute.agent_session_id = ${input.agentSessionId} OR EXISTS (
               SELECT 1
                 FROM ${room_agent_sessions} AS captured
                 JOIN ${room_agent_sessions} AS reader
                   ON reader.room_id = captured.room_id
                  AND reader.session_id = ${input.agentSessionId}
                  AND reader.agent_key = captured.agent_key
                  AND reader.session_kind = 'worker'
                  AND reader.ended_at IS NULL
                  AND reader.owner_account_id = captured.owner_account_id
                WHERE captured.room_id = reroute.room_id
                  AND captured.session_id = reroute.agent_session_id
                  AND captured.agent_key = reroute.agent_key
                  AND captured.ended_at IS NOT NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM ${room_agent_sessions} AS other
                     WHERE other.room_id = reroute.room_id
                       AND other.agent_key = reroute.agent_key
                       AND other.session_kind = 'worker'
                       AND other.ended_at IS NULL
                       AND other.session_id <> ${input.agentSessionId})
             )) AS mine
        FROM ${message_reroutes} AS reroute
        LEFT JOIN ${message_agent_receipts} AS receipt
          ON receipt.message_room_id = reroute.room_id
         AND receipt.message_number = reroute.message_number
         AND receipt.agent_key = reroute.agent_key
       WHERE reroute.room_id = ${input.roomId}
         AND reroute.agent_key = ${input.agentKey}
         AND reroute.settled_at IS NULL
         AND reroute.message_number <= ${input.cursorNumber}
       ORDER BY reroute.message_number
         FOR UPDATE OF reroute
    ), settled AS (
      UPDATE ${message_reroutes} AS reroute
         SET settled_at = now()
        FROM pending
       WHERE reroute.room_id = ${input.roomId}
         AND reroute.agent_key = ${input.agentKey}
         AND reroute.message_number = pending.message_number
         AND (pending.receipt_state IS DISTINCT FROM 'queued' OR pending.delivery_attempts >= ${LATE_REROUTE_MAX_ATTEMPTS})
    ), claimed AS (
      UPDATE ${message_reroutes} AS reroute
         SET delivered_at = now(),
             delivered_session_id = ${input.agentSessionId},
             delivery_attempts = reroute.delivery_attempts + 1
        FROM pending
       WHERE reroute.room_id = ${input.roomId}
         AND reroute.agent_key = ${input.agentKey}
         AND reroute.message_number = pending.message_number
         AND pending.mine
         AND pending.receipt_state = 'queued'
         AND pending.delivery_attempts < ${LATE_REROUTE_MAX_ATTEMPTS}
         AND (pending.delivered_at IS NULL OR pending.delivered_at <= now() - make_interval(secs => ${retrySeconds}))
      RETURNING reroute.message_number
    )
    SELECT
      (SELECT coalesce(jsonb_agg(claimed.message_number ORDER BY claimed.message_number), '[]'::jsonb) FROM claimed) AS claimed,
      (SELECT ceil(extract(epoch FROM (min(pending.delivered_at) + make_interval(secs => ${retrySeconds}) - now())) * 1000)
         FROM pending
        WHERE pending.mine
          AND pending.receipt_state = 'queued'
          AND pending.delivery_attempts < ${LATE_REROUTE_MAX_ATTEMPTS}
          AND pending.delivered_at > now() - make_interval(secs => ${retrySeconds})) AS wait_ms
  `);
  const row = result.rows[0];
  const claimed = typeof row?.claimed === "string" ? JSON.parse(row.claimed) as number[] : row?.claimed ?? [];
  const waitMs = row?.wait_ms === null || row?.wait_ms === undefined ? null : Number(row.wait_ms);
  return {
    messageNumbers: claimed.map(Number),
    retryAfterMs: waitMs === null || !Number.isFinite(waitMs) ? null : Math.max(0, waitMs),
  };
}

/**
 * A claimed hand-over did not happen: the page never left the server, the
 * message belongs to another session of the agent, or it waits for a later
 * page. Give the attempt back, so the next poll that may take the message
 * takes it at once.
 */
export async function releaseLateRerouteDeliveries(input: {
  roomId: string;
  agentKey: string;
  messageNumbers: readonly number[];
}): Promise<void> {
  if (input.messageNumbers.length === 0) return;
  await db.execute(sql`
    UPDATE ${message_reroutes} AS reroute
       SET delivery_attempts = GREATEST(reroute.delivery_attempts - 1, 0),
           delivered_session_id = NULL,
           delivered_at = NULL
     WHERE reroute.room_id = ${input.roomId}
       AND reroute.agent_key = ${input.agentKey}
       AND reroute.settled_at IS NULL
       AND reroute.message_number IN (SELECT value::integer FROM jsonb_array_elements_text(${JSON.stringify(input.messageNumbers.map(String))}::jsonb))
  `);
}

/**
 * An ordinary forward read carried a rerouted message with its activation
 * (the person asked before the reader reached the message). That is a
 * hand-over too: it must not be followed at once by a late one.
 */
export async function recordRerouteHandOver(input: {
  roomId: string;
  agentKey: string;
  agentSessionId: string;
  messageNumbers: readonly number[];
}): Promise<void> {
  if (input.messageNumbers.length === 0) return;
  await db.execute(sql`
    UPDATE ${message_reroutes} AS reroute
       SET delivered_at = now(),
           delivered_session_id = ${input.agentSessionId},
           delivery_attempts = reroute.delivery_attempts + 1
     WHERE reroute.room_id = ${input.roomId}
       AND reroute.agent_key = ${input.agentKey}
       AND reroute.settled_at IS NULL
       AND reroute.message_number IN (SELECT value::integer FROM jsonb_array_elements_text(${JSON.stringify(input.messageNumbers.map(String))}::jsonb))
  `);
}

/**
 * The worker reported that it observed these messages. A rerouted message in
 * the span that this same session was handed is settled: it arrived.
 */
export async function settleObservedRerouteDeliveries(input: {
  roomId: string;
  agentKey: string;
  agentSessionId: string;
  firstNumber: number;
  lastNumber: number;
}): Promise<void> {
  await db.execute(sql`
    UPDATE ${message_reroutes} AS reroute
       SET settled_at = now()
     WHERE reroute.room_id = ${input.roomId}
       AND reroute.agent_key = ${input.agentKey}
       AND reroute.settled_at IS NULL
       AND reroute.delivered_session_id = ${input.agentSessionId}
       AND reroute.message_number BETWEEN ${input.firstNumber} AND ${input.lastNumber}
  `);
}
