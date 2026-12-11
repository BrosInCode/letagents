import { and, eq, sql } from "drizzle-orm";

import {
  createGlobalAgentAddressResolver,
  isTaskOwnerFollowUpMessageText,
  type ActivationIdentity,
} from "../../../shared/activation-routing.js";
import { db } from "../client.js";
import {
  jev_routing_jobs,
  message_agent_receipts,
  message_reroutes,
  messages,
  room_agent_sessions,
  task_leases,
} from "../schema.js";
import type { MessageAccountAgentRouting, MessageRow } from "../types.js";
import { MessageRoutingPendingError, RequestValidationError } from "../../validation-error.js";
import { parseScopedId } from "../utils.js";
import { getGlobalMessageThreadRoutingMembers } from "./thread-routing-membership.js";

type AccountAgentRoutingExecutor = Pick<typeof db, "execute" | "select">;
export type AccountRoutingMessageRow = Pick<
  MessageRow,
  | "number"
  | "thread_root_number"
  | "routing_snapshot_version"
  | "publisher_account_id"
  | "publisher_agent_key"
  | "reply_to_number"
  | "sender"
  | "source"
  | "text"
>;

type ActiveRoutingSession = Omit<ActivationIdentity, "agent_session_id"> & {
  agent_session_id: string;
  owner_account_id: string;
  created_at: string;
};

export type LegacyTarget = {
  agent_key: string;
  agent_session_id: string;
  owner_account_id: string;
  activation_reason: string;
};

export type GlobalLegacyRoutingPlan = ReadonlyMap<number, readonly LegacyTarget[]>;

export type BoundedActiveWorkLeaseOwner = {
  kind: "work";
  status: "active";
  actor_label: string;
  agent_key: string;
  agent_instance_id: string | null;
  agent_session_id: string | null;
};

// The account×message pair budget is the real public batch bound. PostgreSQL
// receives the account set as one array parameter so global legacy authority is
// resolved once rather than once per arbitrary 1,000-account transport chunk.
export const MAX_ACCOUNT_ROUTING_ACCOUNTS = 100_000;
export const MAX_ACCOUNT_ROUTING_PAIRS = 100_000;
export const MAX_ACCOUNT_ROUTING_TARGETS = 100_000;
export const MAX_ACCOUNT_ROUTING_TARGET_BYTES = 8 * 1024 * 1024;
export const MAX_ACCOUNT_ROUTING_ENVELOPE_BYTES = 8 * 1024 * 1024;
export const MAX_ACCOUNT_ROUTING_ACCOUNT_ID_BYTES = 8 * 1024 * 1024;
export const MAX_ACCOUNT_ROUTING_MESSAGE_ROWS = 1_000;

/** Fetch the lightweight persisted fields needed to derive account overlays. */
export async function getMessageAccountRoutingRows(
  executor: AccountAgentRoutingExecutor,
  roomId: string,
  messageNumbersInput: readonly number[],
): Promise<AccountRoutingMessageRow[]> {
  const messageNumbers = [...new Set(messageNumbersInput.filter((value) =>
    Number.isSafeInteger(value) && value > 0))];
  if (messageNumbers.length === 0) return [];
  if (messageNumbers.length > MAX_ACCOUNT_ROUTING_MESSAGE_ROWS) {
    throw new RequestValidationError(
      `Account routing row request exceeds ${MAX_ACCOUNT_ROUTING_MESSAGE_ROWS} messages.`,
    );
  }
  return executor
    .select({
      number: messages.number,
      thread_root_number: messages.thread_root_number,
      routing_snapshot_version: messages.routing_snapshot_version,
      publisher_account_id: messages.publisher_account_id,
      publisher_agent_key: messages.publisher_agent_key,
      reply_to_number: messages.reply_to_number,
      sender: messages.sender,
      source: messages.source,
      text: messages.text,
    })
    .from(messages)
    .where(and(
      eq(messages.room_id, roomId),
      sql`${messages.number} IN (
        SELECT value::integer
          FROM jsonb_array_elements_text(${JSON.stringify(messageNumbers)}::jsonb)
      )`,
    ));
}

export function createAccountRoutingTargetBudget(): (target: unknown) => void {
  let targetCount = 0;
  let targetBytes = 0;
  return (target: unknown) => {
    targetCount += 1;
    targetBytes += Buffer.byteLength(JSON.stringify(target), "utf8");
    if (
      targetCount > MAX_ACCOUNT_ROUTING_TARGETS
      || targetBytes > MAX_ACCOUNT_ROUTING_TARGET_BYTES
    ) {
      throw new RequestValidationError(
        "Account message-routing overlay exceeds its bounded target contract; split the broker batch.",
      );
    }
  };
}

/** Return no more than the two distinct effective owners needed for uniqueness. */
export async function getBoundedActiveWorkLeaseOwners(
  executor: Pick<AccountAgentRoutingExecutor, "execute">,
  roomId: string,
): Promise<BoundedActiveWorkLeaseOwner[]> {
  const result = await executor.execute<BoundedActiveWorkLeaseOwner>(sql`
    WITH candidate AS (
      SELECT lease.actor_label,
             lease.agent_key,
             lease.agent_instance_id,
             lease.agent_session_id,
             COALESCE(NULLIF(lease.agent_session_id, ''),
                      NULLIF(lease.agent_key, ''),
                      NULLIF(lease.agent_instance_id, ''),
                      NULLIF(lease.actor_label, '')) AS owner_key,
             lease.created_at,
             lease.id
        FROM ${task_leases} AS lease
       WHERE lease.room_id = ${roomId}
         AND lease.kind = 'work'
         AND lease.status = 'active'
         AND (lease.expires_at IS NULL OR lease.expires_at > NOW())
    ), distinct_owner AS (
      SELECT DISTINCT ON (owner_key)
             actor_label, agent_key, agent_instance_id, agent_session_id, owner_key
        FROM candidate
       WHERE owner_key IS NOT NULL
       ORDER BY owner_key, created_at, id
    )
    SELECT 'work'::text AS kind,
           'active'::text AS status,
           actor_label,
           agent_key,
           agent_instance_id,
           agent_session_id
      FROM distinct_owner
     ORDER BY owner_key
     LIMIT 2
  `);
  return result.rows;
}

/**
 * A human can move an answered top-level question into its first thread.
 * Only its captured recipients may follow; names and today's room population
 * cannot expand that audience. Check the persisted follow-up too, including
 * visibility set by a transactional creation hook. This does not change
 * thread membership.
 */
export async function getHumanThreadRootRecipientOwners(
  executor: Pick<AccountAgentRoutingExecutor, "execute">,
  roomId: string,
  rootNumber: number,
  followUpNumber: number,
  currentAgentKeys: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  if (!currentAgentKeys.length) return new Map();
  if (currentAgentKeys.length > MAX_ACCOUNT_ROUTING_TARGETS) {
    throw new RequestValidationError("Thread recipient lookup exceeds the routing bound.");
  }
  const result = await executor.execute<{
    agent_key: string | null; owner_account_id: string | null; routing_pending: boolean | null;
  }>(sql`
    SELECT receipt.agent_key, captured.owner_account_id,
           (job.state <> 'completed' AND job.plan->>'mode' = 'active') AS routing_pending
      FROM ${messages} AS root
      JOIN ${messages} AS follow_up
        ON follow_up.room_id = root.room_id AND follow_up.number = ${followUpNumber}
          AND follow_up.visibility IS NULL AND follow_up.rental_session_id IS NULL
      LEFT JOIN ${jev_routing_jobs} AS job
        ON job.room_id = root.room_id AND job.message_number = root.number
      LEFT JOIN ${message_agent_receipts} AS receipt
        ON receipt.message_room_id = root.room_id AND receipt.message_number = root.number
          AND receipt.room_id = root.room_id
          -- The sender gave the message to another agent. The reroute record
          -- decides, not the receipt state: a replaced agent that answers all
          -- the same has a receipt that reads 'replied'.
          AND receipt.receipt_state <> 'replaced'
          AND NOT EXISTS (
            SELECT 1 FROM ${message_reroutes} AS reroute
             WHERE reroute.room_id = receipt.message_room_id
               AND reroute.message_number = receipt.message_number
               AND reroute.replaced_agent_keys @> to_jsonb(receipt.agent_key)
          )
          AND receipt.agent_key IN (
            SELECT value FROM jsonb_array_elements_text(${JSON.stringify(currentAgentKeys)}::jsonb)
          )
      LEFT JOIN ${room_agent_sessions} AS captured
        ON captured.session_id = receipt.agent_session_id
          AND captured.room_id = receipt.room_id AND captured.agent_key = receipt.agent_key
          AND captured.session_kind = 'worker'
     WHERE root.room_id = ${roomId} AND root.number = ${rootNumber}
       AND root.source = 'browser' AND root.publisher_account_id IS NOT NULL
       AND root.publisher_agent_key IS NULL AND root.thread_root_number IS NULL
       AND (root.agent_prompt_kind IS DISTINCT FROM 'auto' OR BTRIM(root.text) <> '')
       AND root.visibility IS NULL AND root.rental_session_id IS NULL
     LIMIT ${currentAgentKeys.length + 1}
  `);
  if (result.rows.some(row => row.routing_pending)) throw new MessageRoutingPendingError();
  const owners = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const row of result.rows) {
    if (!row.agent_key || !row.owner_account_id || ambiguous.has(row.agent_key)) continue;
    if (owners.has(row.agent_key) && owners.get(row.agent_key) !== row.owner_account_id) {
      owners.delete(row.agent_key);
      ambiguous.add(row.agent_key);
    } else owners.set(row.agent_key, row.owner_account_id);
  }
  return owners;
}

/** Bounded send-time conversation focus, derived solely from captured receipts. */
export async function getRecentHumanConversationRecipient(
  executor: Pick<AccountAgentRoutingExecutor, "execute">,
  roomId: string,
  message: { number: number; timestamp: string; publisher_account_id: string },
): Promise<{ agentKey: string; ownerAccountId: string } | null> {
  const result = await executor.execute<{
    recipient_count: number; agent_key: string | null; owner_account_id: string | null;
    answer_count: number; answer_agent_key: string | null; answer_owner_account_id: string | null;
  }>(sql`
    WITH bounded AS MATERIALIZED (
      SELECT number, source, publisher_agent_key, publisher_account_id, thread_root_number, timestamp
        FROM ${messages}
       WHERE room_id = ${roomId} AND number < ${message.number}
       ORDER BY number DESC LIMIT 50
    ), recent AS (
      SELECT * FROM bounded
       WHERE timestamp >= ${message.timestamp}::timestamptz - INTERVAL '30 minutes'
    ), previous_human AS (
      SELECT number FROM recent
       WHERE source = 'browser' AND publisher_agent_key IS NULL
         AND publisher_account_id = ${message.publisher_account_id}
         AND thread_root_number IS NULL
       ORDER BY number DESC LIMIT 1
    ), recipient AS (
      SELECT receipt.agent_key, captured.owner_account_id,
             (answer.source = 'agent' AND answer.publisher_agent_key = receipt.agent_key
               AND answer.publisher_account_id = captured.owner_account_id) AS answered
        FROM ${message_agent_receipts} AS receipt
        JOIN previous_human ON previous_human.number = receipt.message_number
        JOIN ${room_agent_sessions} AS captured ON captured.session_id = receipt.agent_session_id
          AND captured.room_id = receipt.room_id AND captured.agent_key = receipt.agent_key
          AND captured.session_kind = 'worker'
        LEFT JOIN recent AS answer ON answer.number = receipt.reply_message_number
       WHERE receipt.message_room_id = ${roomId}
         -- The sender gave that message to another agent: the conversation
         -- continues with the agent they chose, not the one routing chose.
         -- The reroute record decides, not the receipt state: a replaced
         -- agent that answers all the same has a receipt that reads 'replied'.
         AND receipt.receipt_state <> 'replaced'
         AND NOT EXISTS (
           SELECT 1 FROM ${message_reroutes} AS reroute
            WHERE reroute.room_id = receipt.message_room_id
              AND reroute.message_number = receipt.message_number
              AND reroute.replaced_agent_keys @> to_jsonb(receipt.agent_key)
         )
    )
    SELECT COUNT(*)::integer AS recipient_count,
           MIN(agent_key) AS agent_key, MIN(owner_account_id) AS owner_account_id,
           COUNT(*) FILTER (WHERE answered)::integer AS answer_count,
           MIN(agent_key) FILTER (WHERE answered) AS answer_agent_key,
           MIN(owner_account_id) FILTER (WHERE answered) AS answer_owner_account_id
      FROM recipient
  `);
  const row = result.rows[0];
  if (row?.recipient_count === 1 && row.agent_key && row.owner_account_id) {
    return { agentKey: row.agent_key, ownerAccountId: row.owner_account_id };
  }
  if (row?.answer_count === 1 && row.answer_agent_key && row.answer_owner_account_id) {
    return { agentKey: row.answer_agent_key, ownerAccountId: row.answer_owner_account_id };
  }
  return null;
}

export async function getMessageAccountAgentRoutingById(
  roomId: string,
  messageId: string,
  accountId: string,
  executor: AccountAgentRoutingExecutor = db,
): Promise<MessageAccountAgentRouting | null> {
  const messageNumber = parseScopedId(messageId, "msg");
  if (!messageNumber) return null;
  const [row] = await executor
    .select({
      number: messages.number,
      thread_root_number: messages.thread_root_number,
      routing_snapshot_version: messages.routing_snapshot_version,
      publisher_account_id: messages.publisher_account_id,
      publisher_agent_key: messages.publisher_agent_key,
      reply_to_number: messages.reply_to_number,
      sender: messages.sender,
      source: messages.source,
      text: messages.text,
    })
    .from(messages)
    .where(and(eq(messages.room_id, roomId), eq(messages.number, messageNumber)))
    .limit(1);
  if (!row) return null;
  return (await getMessageAccountAgentRouting(executor, roomId, accountId, [row])).get(messageNumber) ?? null;
}

/** Single-account compatibility wrapper around the broker-safe batch API. */
export async function getMessageAccountAgentRouting(
  executor: AccountAgentRoutingExecutor,
  roomId: string,
  accountId: string,
  messageRows: readonly AccountRoutingMessageRow[],
): Promise<Map<number, MessageAccountAgentRouting>> {
  return (await getMessageAccountAgentRoutings(
    executor,
    roomId,
    [accountId],
    messageRows,
  )).get(accountId) ?? new Map();
}

/**
 * Build account-specific desktop dispatch overlays for a bounded subscriber
 * batch. Receipt ownership, global legacy ambiguity, thread membership, and
 * active-session selection are each resolved once before slicing by account.
 */
export async function getMessageAccountAgentRoutings(
  executor: AccountAgentRoutingExecutor,
  roomId: string,
  accountIdsInput: readonly string[],
  messageRows: readonly AccountRoutingMessageRow[],
  options: { legacyRoutingPlan?: GlobalLegacyRoutingPlan } = {},
): Promise<Map<string, Map<number, MessageAccountAgentRouting>>> {
  const accountIds = [...new Set(accountIdsInput.map((value) => value.trim()).filter(Boolean))];
  const uniqueRows = new Map(messageRows.map((row) => [row.number, row]));
  if (accountIds.length === 0 || uniqueRows.size === 0) return new Map();
  if (
    accountIds.length > MAX_ACCOUNT_ROUTING_ACCOUNTS
    || accountIds.length * uniqueRows.size > MAX_ACCOUNT_ROUTING_PAIRS
  ) {
    throw new RequestValidationError(
      "Account message-routing overlay batch exceeds its bounded account/message contract; split the broker batch.",
    );
  }
  if (Buffer.byteLength(JSON.stringify(accountIds), "utf8") > MAX_ACCOUNT_ROUTING_ACCOUNT_ID_BYTES) {
    throw new RequestValidationError(
      "Account message-routing overlay batch exceeds its bounded account-id contract.",
    );
  }
  const consumeTargetBudget = createAccountRoutingTargetBudget();

  const accountSet = new Set(accountIds);
  const result = new Map<string, Map<number, MessageAccountAgentRouting>>();
  for (const accountId of accountIds) {
    const byMessage = new Map<number, MessageAccountAgentRouting>();
    for (const row of uniqueRows.values()) {
      const control_authorized = row.publisher_account_id === accountId
        && row.source === "browser"
        && !row.publisher_agent_key;
      const routing: MessageAccountAgentRouting = row.routing_snapshot_version !== null
        ? {
            version: 1,
            authority: "receipts",
            recipient_agent_keys: [],
            recipient_agent_sessions: [],
            control_authorized,
          }
        : {
            version: 1,
            authority: "legacy",
            recipient_agent_keys: [],
            recipient_agent_sessions: [],
            control_authorized,
          };
      byMessage.set(row.number, routing);
    }
    result.set(accountId, byMessage);
  }

  const snapshotNumbers = [...uniqueRows.values()]
    .filter((row) => row.routing_snapshot_version !== null)
    .map((row) => row.number);
  if (snapshotNumbers.length > 0) {
    // No step of this read depends on the planner's row estimates. When they
    // were too low (a new room, a large broadcast, tables without statistics),
    // joins in the earlier forms ran as nested loops that read a room's
    // sessions once per receipt.
    //  - The page's receipts come from one pass over the message index.
    //  - Each receipt finds its session by primary key. OFFSET 0 keeps the
    //    other session conditions out of that lookup, so no wider index can
    //    take the key's place.
    //  - The message and account lists are array parameters, which PostgreSQL
    //    searches by index or by hash. The hash needs the list as a constant
    //    at planning time, which an unnamed statement gives (db.execute). A
    //    named prepared statement can lose it and search value by value.
    //  - Live successors and prior speakers are lookup tables. Each is built
    //    in one pass, and only when a row asks for it.
    const receipts = await executor.execute<{
      account_id: string;
      message_number: number;
      agent_key: string;
      agent_session_id: string;
      activation_reason: string;
      successor_agent_session_id: string | null;
      turn_position: number | null;
      turn_count: number | null;
      prior_speakers: string[] | null;
      hold_release_reason: string | null;
    }>(sql`
      WITH live_successor AS (
        -- agent key -> owner account -> session, for each agent key with
        -- exactly one live worker session in the room. A receipt whose
        -- session ended may pass to that session, if the same account owns it.
        SELECT jsonb_object_agg(
                 one.agent_key,
                 jsonb_build_object(one.owner_account_id, one.session_id)
               ) AS by_agent_key
          FROM (
            -- Byte order, so a sorted grouping does not pay for the locale.
            SELECT active.agent_key COLLATE "C" AS agent_key,
                   MIN(active.owner_account_id) AS owner_account_id,
                   MIN(active.session_id) AS session_id
              FROM ${room_agent_sessions} AS active
             WHERE active.room_id = ${roomId}
               AND active.session_kind = 'worker'
               AND active.ended_at IS NULL
             GROUP BY active.agent_key COLLATE "C"
            HAVING COUNT(*) = 1
          ) AS one
      ), prior_speaker AS (
        -- 'message:position' -> the agents that already answered before that
        -- position, in turn order. This reads the page's receipts once more
        -- and keeps the sequenced ones (at most MAX_SEQUENTIAL_REPLY_AGENTS
        -- for each plan of a message).
        SELECT jsonb_object_agg(
                 turn.message_number || ':' || turn.turn_position,
                 turn.speakers
               ) AS by_turn
          FROM (
            SELECT sequenced.message_number,
                   sequenced.turn_position,
                   COALESCE(
                     jsonb_agg(sequenced.actor_label)
                       FILTER (WHERE sequenced.receipt_state = 'replied')
                       OVER (
                         PARTITION BY sequenced.message_number
                         ORDER BY sequenced.turn_position
                         RANGE BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                       ),
                     '[]'::jsonb
                   ) AS speakers
              FROM ${message_agent_receipts} AS sequenced
             WHERE sequenced.message_room_id = ${roomId}
               AND sequenced.message_number = ANY(${sql.param(snapshotNumbers)}::int[])
               AND sequenced.turn_position IS NOT NULL
          ) AS turn
      )
      SELECT captured.owner_account_id AS account_id,
             receipt.message_number,
             receipt.agent_key,
             receipt.agent_session_id,
             receipt.activation_reason,
             CASE WHEN captured.ended_at IS NOT NULL
                    THEN (SELECT by_agent_key FROM live_successor)
                           -> receipt.agent_key ->> captured.owner_account_id
                  END AS successor_agent_session_id,
             receipt.turn_position,
             receipt.turn_count,
             -- A hold past its deadline is released by the frontier even
             -- before a sweep records it.
             CASE WHEN receipt.hold_released_at IS NULL AND receipt.hold_release_after <= now()
                    THEN 'deadline' ELSE receipt.hold_release_reason END AS hold_release_reason,
             CASE WHEN receipt.turn_position >= 2
                    THEN (SELECT by_turn FROM prior_speaker)
                           -> (receipt.message_number || ':' || receipt.turn_position)
                  END AS prior_speakers
        FROM ${message_agent_receipts} AS receipt
       CROSS JOIN LATERAL (
         -- The account test is a column here, not a condition outside: as a
         -- condition PostgreSQL would estimate it once per listed account.
         SELECT session.room_id,
                session.agent_key,
                session.session_kind,
                session.owner_account_id,
                session.ended_at,
                session.owner_account_id = ANY(${sql.param(accountIds)}::text[]) AS requested
           FROM ${room_agent_sessions} AS session
          WHERE session.session_id = receipt.agent_session_id
         OFFSET 0
       ) AS captured
       WHERE receipt.message_room_id = ${roomId}
         AND receipt.message_number = ANY(${sql.param(snapshotNumbers)}::int[])
         AND receipt.receipt_state <> 'replaced'
         AND captured.room_id = receipt.room_id
         AND captured.agent_key = receipt.agent_key
         AND captured.session_kind = 'worker'
         AND captured.requested
       LIMIT ${MAX_ACCOUNT_ROUTING_TARGETS + 1}
    `);
    if (receipts.rows.length > MAX_ACCOUNT_ROUTING_TARGETS) {
      throw new RequestValidationError(
        "Account message-routing overlay exceeds its bounded receipt contract; split the broker batch.",
      );
    }
    for (const receipt of receipts.rows) {
      const routing = result.get(receipt.account_id)?.get(Number(receipt.message_number));
      if (routing?.authority !== "receipts") continue;
      const target = {
        agent_key: receipt.agent_key,
        agent_session_id: receipt.agent_session_id,
        activation_reason: receipt.activation_reason,
        ...(receipt.successor_agent_session_id
          ? { successor_agent_session_id: receipt.successor_agent_session_id }
          : {}),
        ...(receipt.turn_position !== null && receipt.turn_count !== null
          ? {
              turn_position: Number(receipt.turn_position),
              turn_count: Number(receipt.turn_count),
              ...(receipt.prior_speakers ? { prior_speakers: receipt.prior_speakers } : {}),
              ...(receipt.hold_release_reason ? { hold_release_reason: receipt.hold_release_reason } : {}),
            }
          : {}),
      };
      consumeTargetBudget(target);
      routing.recipient_agent_keys.push(receipt.agent_key);
      routing.recipient_agent_sessions?.push(target);
    }
  }

  const legacyRows = [...uniqueRows.values()].filter((row) => row.routing_snapshot_version === null);
  if (legacyRows.length > 0) {
    const legacyTargets = options.legacyRoutingPlan
      ?? await resolveGlobalLegacyTargets(executor, roomId, legacyRows, {
        ownerAccountIds: accountIds,
      });
    for (const [messageNumber, targets] of legacyTargets) {
      for (const target of targets) {
        if (!accountSet.has(target.owner_account_id)) continue;
        const routing = result.get(target.owner_account_id)?.get(messageNumber);
        if (routing?.authority !== "legacy") continue;
        const sessionTarget = {
          agent_key: target.agent_key,
          agent_session_id: target.agent_session_id,
          activation_reason: target.activation_reason,
        };
        consumeTargetBudget(sessionTarget);
        routing.recipient_agent_keys.push(target.agent_key);
        routing.recipient_agent_sessions.push(sessionTarget);
      }
    }
  }

  for (const byMessage of result.values()) {
    for (const routing of byMessage.values()) {
      routing.recipient_agent_keys.sort();
      routing.recipient_agent_sessions?.sort((left, right) =>
        left.agent_key.localeCompare(right.agent_key)
        || left.agent_session_id.localeCompare(right.agent_session_id));
    }
  }
  // The result is an in-process lookup, not one serialized wire envelope: each
  // subscriber receives only its own tiny overlay. Aggregate memory is bounded
  // independently by account×message pairs, account-id bytes, target count,
  // and target bytes; applying the single-message wire limit here made legal
  // large subscriber sets impossible to hydrate.
  return result;
}

export async function resolveGlobalLegacyTargets(
  executor: AccountAgentRoutingExecutor,
  roomId: string,
  legacyRows: readonly AccountRoutingMessageRow[],
  options: {
    includeTaskOwnerLeases?: boolean;
    ownerAccountIds?: readonly string[];
  } = {},
): Promise<Map<number, LegacyTarget[]>> {
  const requestedOwnerAccounts = options.ownerAccountIds === undefined
    ? null
    : new Set(options.ownerAccountIds.map((value) => value.trim()).filter(Boolean));
  const activeSessionRows = await executor.execute<ActiveRoutingSession>(sql`
    SELECT session.actor_label,
           session.agent_key,
           session.agent_instance_id,
           session.session_id AS agent_session_id,
           session.display_name,
           session.session_kind,
           session.owner_account_id,
           session.created_at::text AS created_at
      FROM ${room_agent_sessions} AS session
     WHERE session.room_id = ${roomId}
       AND session.session_kind = 'worker'
       AND session.ended_at IS NULL
     ORDER BY session.created_at, session.session_id
     LIMIT ${MAX_ACCOUNT_ROUTING_TARGETS + 1}
  `);
  if (activeSessionRows.rows.length > MAX_ACCOUNT_ROUTING_TARGETS) {
    throw new RequestValidationError(
      "Legacy message-routing authority exceeds its bounded active-worker contract.",
    );
  }
  const activeSessions = activeSessionRows.rows;
  const sessionsByKey = new Map<string, ActiveRoutingSession[]>();
  for (const session of activeSessions) {
    const group = sessionsByKey.get(session.agent_key) ?? [];
    group.push(session);
    sessionsByKey.set(session.agent_key, group);
  }
  const representativeByKey = new Map<string, ActiveRoutingSession>();
  for (const [agentKey, sessions] of sessionsByKey) {
    if (new Set(sessions.map((session) => session.owner_account_id)).size === 1) {
      representativeByKey.set(agentKey, sessions[0]!);
    }
  }

  // Alias ambiguity is deliberately computed before excluding multi-owner
  // durable keys. Filtering first could manufacture a false unique match.
  const resolveGlobalAddress = createGlobalAgentAddressResolver(activeSessions);
  const threadRoots = [...new Set(legacyRows
    .map((row) => row.thread_root_number)
    .filter((value): value is number => Number.isInteger(value) && Number(value) > 0))];
  const membersByRoot = threadRoots.length > 0
    ? await getGlobalMessageThreadRoutingMembers(executor, roomId, threadRoots, {
        ownerAccountIds: options.ownerAccountIds,
        activeIdentities: activeSessions,
      })
    : new Map();

  const replyNumbers = [...new Set(legacyRows
    .map((row) => row.reply_to_number)
    .filter((value): value is number => Number.isInteger(value) && Number(value) > 0))];
  const replyByNumber = new Map<number, {
    sender: string;
    source: string | null;
    publisher_agent_key: string | null;
    publisher_agent_session_id: string | null;
    publisher_account_id: string | null;
  }>();
  if (replyNumbers.length > 0) {
    const replies = await executor.execute<{
      number: number;
      sender: string;
      source: string | null;
      publisher_agent_key: string | null;
      publisher_agent_session_id: string | null;
      publisher_account_id: string | null;
    }>(sql`
      SELECT reply.number, reply.sender, reply.source,
             reply.publisher_agent_key, reply.publisher_agent_session_id,
             reply.publisher_account_id
        FROM ${messages} AS reply
       WHERE reply.room_id = ${roomId}
         AND reply.number = ANY(${sql.param(replyNumbers)}::int[])
    `);
    for (const reply of replies.rows) replyByNumber.set(Number(reply.number), reply);
  }

  const needsTaskLeases = options.includeTaskOwnerLeases !== false
    && legacyRows.some((row) => isTaskOwnerFollowUpMessageText(row.text));
  const activeWorkLeases = needsTaskLeases
    ? await getBoundedActiveWorkLeaseOwners(executor, roomId)
    : [];
  const taskOwners = new Map<string, (typeof activeWorkLeases)[number]>();
  for (const lease of activeWorkLeases) {
    const ownerKey = lease.agent_session_id || lease.agent_key || lease.actor_label;
    if (ownerKey) taskOwners.set(ownerKey, lease);
  }
  const uniqueTaskOwner = taskOwners.size === 1 ? [...taskOwners.values()][0] : undefined;

  const targetsByMessage = new Map<number, LegacyTarget[]>();
  const consumeTargetBudget = createAccountRoutingTargetBudget();
  for (const row of legacyRows) {
    const reply = row.reply_to_number === null ? null : replyByNumber.get(row.reply_to_number) ?? null;
    const addressed = resolveGlobalAddress({
      sender: row.sender,
      text: row.text,
      reply_to: reply,
    });
    let exactReplySession: ActiveRoutingSession | undefined;
    if (reply?.publisher_agent_key && reply.publisher_account_id) {
      addressed.replyTargetKeys.clear();
      const representative = representativeByKey.get(reply.publisher_agent_key);
      if (representative?.owner_account_id === reply.publisher_account_id) {
        addressed.replyTargetKeys.add(reply.publisher_agent_key);
        exactReplySession = reply.publisher_agent_session_id
          ? activeSessions.find((session) =>
              session.agent_key === reply.publisher_agent_key
              && session.agent_session_id === reply.publisher_agent_session_id)
          : undefined;
      }
    }
    const selfKeys = new Set<string>(row.source === "agent"
      ? row.publisher_agent_key
        ? [row.publisher_agent_key]
        : addressed.senderKeys
      : []);
    let reason = "unaddressed";
    let targetKeys = new Set<string>();
    let exactTaskSession: ActiveRoutingSession | undefined;

    if (row.source === "managed_agent_failure") {
      reason = "system_event";
    } else if (addressed.broadcast) {
      reason = "broadcast";
      targetKeys = new Set(representativeByKey.keys());
    } else if (addressed.hasMention) {
      reason = addressed.explicitMentionKeys.size > 0 ? "explicit_mention" : "explicit_other_mention";
      targetKeys = addressed.explicitMentionKeys;
    } else if (row.thread_root_number !== null) {
      reason = "thread_participant";
      targetKeys = new Set((membersByRoot.get(row.thread_root_number) ?? [])
        .map((member: { agent_key: string }) => member.agent_key));
    } else if (addressed.replyTargetKeys.size > 0) {
      reason = "reply_target";
      targetKeys = addressed.replyTargetKeys;
    } else if (reply?.source === "agent") {
      reason = "other_reply_target";
    } else if (uniqueTaskOwner && isTaskOwnerFollowUpMessageText(row.text)) {
      reason = "task_owner";
      if (uniqueTaskOwner.agent_session_id) {
        const matches = activeSessions.filter((session) =>
          session.agent_session_id === uniqueTaskOwner.agent_session_id
          && (!uniqueTaskOwner.agent_key || session.agent_key === uniqueTaskOwner.agent_key));
        if (matches.length === 1) exactTaskSession = matches[0];
      } else if (uniqueTaskOwner.agent_key) {
        const representative = representativeByKey.get(uniqueTaskOwner.agent_key);
        if (representative) targetKeys.add(uniqueTaskOwner.agent_key);
      } else {
        const ownerAddress = resolveGlobalAddress({
          text: "",
          reply_to: { sender: uniqueTaskOwner.actor_label, source: "agent" },
        });
        targetKeys = ownerAddress.replyTargetKeys;
      }
    }

    const targets: LegacyTarget[] = [];
    if (exactTaskSession && !selfKeys.has(exactTaskSession.agent_key)) {
      const target = { ...exactTaskSession, activation_reason: reason };
      if (requestedOwnerAccounts === null || requestedOwnerAccounts.has(target.owner_account_id)) {
        consumeTargetBudget(target);
        targets.push(target);
      }
    }
    for (const agentKey of targetKeys) {
      if (selfKeys.has(agentKey)) continue;
      const representative = reason === "reply_target"
        && exactReplySession?.agent_key === agentKey
        ? exactReplySession
        : representativeByKey.get(agentKey);
      if (!representative) continue;
      const target = { ...representative, activation_reason: reason };
      if (requestedOwnerAccounts !== null && !requestedOwnerAccounts.has(target.owner_account_id)) continue;
      consumeTargetBudget(target);
      targets.push(target);
    }
    targetsByMessage.set(row.number, targets);
  }
  return targetsByMessage;
}
