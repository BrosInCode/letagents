/**
 * Local wake deliveries (docs/plans/local-mcp-wake.md, decision 10): a
 * room.message rule of kind `local` queues its matches like any delivery
 * rule, and the agent's own local MCP server claims them here and wakes the
 * chat it runs in. Nothing is sent from the server.
 */
import { sql } from "drizzle-orm";

import { WakeRuleError, type WakeRuleStatus } from "../../../shared/wake-rules.mjs";
import { db } from "../db/client.js";

export interface LocalWakeDeliveryClaim {
  rule_id: string;
  /** The rule's status now: a watcher stops when it is no longer active (after the undo window of a cancel). */
  rule_status: WakeRuleStatus;
  /** The rule's expiry now: adding the rule again renews it. */
  rule_expires_at: string | null;
  /**
   * Each claimed delivery: its newest matching message, the oldest one folded
   * into it (the wake points just before it), and how many matches it holds.
   */
  deliveries: { message_id: string; first_message_id: string; match_count: number }[];
}

type RuleState = { id: string; status: WakeRuleStatus; expires_at: string | null; queued: boolean };

function ruleStateQuery(input: { roomId: string; ruleId: string; accountId: string }, lock: boolean) {
  return sql`
    SELECT id, status, expires_at,
           EXISTS (SELECT 1 FROM wake_webhook_deliveries
                    WHERE rule_id = agent_wake_rules.id AND kind = 'local' AND purpose = 'message' AND state = 'queued') AS queued
      FROM agent_wake_rules
     WHERE id = ${input.ruleId} AND room_id = ${input.roomId}
       AND delivery_kind = 'local' AND owner_account_id = ${input.accountId}
     ${lock ? sql`FOR UPDATE` : sql``}
  `;
}

function claimAnswer(rule: RuleState, deliveries: LocalWakeDeliveryClaim["deliveries"]): LocalWakeDeliveryClaim {
  return {
    rule_id: rule.id,
    rule_status: rule.status,
    rule_expires_at: rule.expires_at ? new Date(rule.expires_at).toISOString() : null,
    deliveries,
  };
}

/**
 * Claim the queued deliveries of one local rule, for the account that owns
 * its agent. Claiming marks them delivered: the caller wakes its chat, and
 * retries on its side. A rule of another account, of another room or of
 * another kind is not found. The watcher asks after every poll answer, so a
 * claim with nothing queued reads only, without a lock or a write.
 */
export async function claimLocalWakeDeliveries(input: {
  roomId: string;
  ruleId: string;
  accountId: string;
  now?: Date;
}): Promise<LocalWakeDeliveryClaim> {
  const notFound = () => new WakeRuleError("No local wake rule with that id for this account in this room.", 404);
  const [peek] = (await db.execute<RuleState>(ruleStateQuery(input, false))).rows;
  if (!peek) throw notFound();
  if (!peek.queued) return claimAnswer(peek, []);
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    const [rule] = (await tx.execute<RuleState>(ruleStateQuery(input, true))).rows;
    if (!rule) throw notFound();
    const claimed = (await tx.execute<{ message_number: number; first_message_number: number | null; match_count: number }>(sql`
      UPDATE wake_webhook_deliveries
         SET state = 'delivered', attempt_count = attempt_count + 1, delivered_at = ${nowIso}, updated_at = ${nowIso}
       WHERE rule_id = ${rule.id} AND kind = 'local' AND purpose = 'message' AND state = 'queued'
      RETURNING message_number, first_message_number, match_count
    `)).rows;
    if (claimed.length > 0) {
      // As a webhook rule counts what it sent: the owner sees it in the rule's delivery summary.
      await tx.execute(sql`
        UPDATE agent_wake_rules
           SET delivery_delivered_count = delivery_delivered_count + ${claimed.length},
               delivery_last_attempt_at = ${nowIso}, delivery_last_attempt_was_test = false
         WHERE id = ${rule.id}
      `);
    }
    return claimAnswer(rule, claimed
      .sort((left, right) => left.message_number - right.message_number)
      .map((row) => ({
        message_id: `msg_${row.message_number}`,
        first_message_id: `msg_${row.first_message_number ?? row.message_number}`,
        match_count: Number(row.match_count),
      })));
  });
}
