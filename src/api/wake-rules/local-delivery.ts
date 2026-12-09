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
  /** The rule's status now: a watcher stops when it is no longer active. */
  rule_status: WakeRuleStatus;
  rule_expires_at: string | null;
  /** The newest matching message of each claimed delivery, and how many matches folded into it. */
  deliveries: { message_id: string; match_count: number }[];
}

/**
 * Claim the queued deliveries of one local rule, for the account that owns
 * its agent. Claiming marks them delivered: the caller wakes its chat, and
 * retries on its side. A rule of another account, of another room or of
 * another kind is not found.
 */
export async function claimLocalWakeDeliveries(input: {
  roomId: string;
  ruleId: string;
  accountId: string;
  now?: Date;
}): Promise<LocalWakeDeliveryClaim> {
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    const [rule] = (await tx.execute<{ id: string; status: WakeRuleStatus; expires_at: string | null }>(sql`
      SELECT id, status, expires_at FROM agent_wake_rules
       WHERE id = ${input.ruleId} AND room_id = ${input.roomId}
         AND delivery_kind = 'local' AND owner_account_id = ${input.accountId}
       FOR UPDATE
    `)).rows;
    if (!rule) throw new WakeRuleError("No local wake rule with that id for this account in this room.", 404);
    const claimed = (await tx.execute<{ message_number: number; match_count: number }>(sql`
      UPDATE wake_webhook_deliveries
         SET state = 'delivered', attempt_count = attempt_count + 1, delivered_at = ${nowIso}, updated_at = ${nowIso}
       WHERE rule_id = ${rule.id} AND kind = 'local' AND purpose = 'message' AND state = 'queued'
      RETURNING message_number, match_count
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
    return {
      rule_id: rule.id,
      rule_status: rule.status,
      rule_expires_at: rule.expires_at ? new Date(rule.expires_at).toISOString() : null,
      deliveries: claimed
        .sort((left, right) => left.message_number - right.message_number)
        .map((row) => ({ message_id: `msg_${row.message_number}`, match_count: Number(row.match_count) })),
    };
  });
}
