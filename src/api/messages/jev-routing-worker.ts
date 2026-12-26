import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { jev_routing_jobs, message_agent_receipts, messages, type MessageNoWake } from "../db/schema.js";
import { getMessageById } from "../db/messages/history.js";
import {
  applyDeferredJevReceipts,
  logJevConversationRouting,
  resolveJevConversationRoutingHint,
  type DeferredJevRoutingPlan,
  type JevConversationRoutingHint,
} from "../db/messages/jev-routing-hint.js";
import { rankJevCandidates } from "./jev-conversation-routing.js";
import { messageEvents } from "../server/events.js";
import { queueMessageInfoInvalidation } from "../server/message-info-events.js";
import { DUE_IN_MS_SQL, readDueInMs, startJobQueueLoop, wakeJobQueue } from "../server/job-queue-wakes.js";
import { enqueueWakeDeliveriesForDeferredReceiptsTx } from "../wake-rules/webhook-enqueue.js";

const JEV_ROUTING_CLAIM_LIMIT = 8;

export interface ClaimedJevRoutingJob {
  room_id: string;
  message_number: number;
  plan: DeferredJevRoutingPlan;
  claim_token: string;
  attempts: number;
  expires_at: string | Date;
}

/** A bounded lease lets another API process recover abandoned work. */
export async function claimJevRoutingJobs(): Promise<ClaimedJevRoutingJob[]> {
  const result = await db.execute(sql`
    WITH candidates AS (
      SELECT room_id, message_number FROM ${jev_routing_jobs}
       WHERE state <> 'completed' AND available_at <= now()
       ORDER BY available_at LIMIT ${JEV_ROUTING_CLAIM_LIMIT} FOR UPDATE SKIP LOCKED
    )
    UPDATE ${jev_routing_jobs} j
       SET state = 'processing', claim_token = ${randomUUID()},
           available_at = now() + interval '45 seconds', attempts = j.attempts + 1
      FROM candidates c
     WHERE j.room_id = c.room_id AND j.message_number = c.message_number
     RETURNING j.*
  `);
  return result.rows as unknown as ClaimedJevRoutingJob[];
}

export async function completeJevRoutingJob(
  job: ClaimedJevRoutingJob,
  hint: JevConversationRoutingHint | null,
): Promise<void> {
  const plan = job.plan;
  let didComplete = false;
  let wakeRuleDeliveries = 0;
  const targets = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${job.room_id}, 9510))`);
    // Fence a stale worker and commit completion with receipt insertion. A
    // replay can never run a second election after the first committed.
    const completed = await tx.update(jev_routing_jobs).set({
      state: "completed",
      claim_token: null,
      // What the sender is shown as routing's shortlist. Shadow mode decides
      // nothing, so it shows nothing.
      candidates: plan.mode === "active" && hint ? rankJevCandidates(hint) : null,
    })
      .where(and(
        eq(jev_routing_jobs.room_id, job.room_id),
        eq(jev_routing_jobs.message_number, job.message_number),
        eq(jev_routing_jobs.state, "processing"),
        eq(jev_routing_jobs.claim_token, job.claim_token),
      )).returning({ room_id: jev_routing_jobs.room_id });
    if (completed.length === 0) return [];
    didComplete = true;
    const decision = plan.mode !== "active" ? null
      : hint ? { reason: "jev_routed", agentKeys: hint.elected } : plan.heuristic;
    const applied = decision ? await applyDeferredJevReceipts(tx, plan, decision) : [];
    // An agent routed now is woken by its wake rules too, as a send-time receipt would have.
    if (applied.length > 0) {
      wakeRuleDeliveries = await enqueueWakeDeliveriesForDeferredReceiptsTx(tx, {
        roomId: plan.roomId,
        messageNumber: plan.message.number,
        agentKeys: applied.map((target) => target.agent_key),
      });
    }
    if (plan.mode === "active" && applied.length === 0) {
      // The message waited with no receipts and no reason. Record why it
      // woke nobody, unless a receipt exists after all.
      const noWake: MessageNoWake = !hint && plan.no_wake
        ? plan.no_wake
        : plan.agent_count === undefined
          // A plan queued before this field existed cannot say how many agents there were.
          ? { reason: "unknown" }
          : { reason: "routing_chose_none", agent_count: plan.agent_count };
      await tx.update(messages).set({ no_wake: noWake }).where(and(
        eq(messages.room_id, plan.roomId),
        eq(messages.number, plan.message.number),
        sql`${messages.no_wake} IS NULL`,
        sql`NOT EXISTS (SELECT 1 FROM ${message_agent_receipts}
          WHERE ${message_agent_receipts.message_room_id} = ${plan.roomId}
            AND ${message_agent_receipts.message_number} = ${plan.message.number})`,
      ));
    }
    return applied;
  });
  if (!didComplete) return;
  if (wakeRuleDeliveries > 0) wakeJobQueue("wake_delivery");
  if (hint) logJevConversationRouting(hint, {
    roomId: plan.roomId, messageNumber: plan.message.number,
    heuristicReason: plan.heuristic?.reason ?? null,
    heuristicAgentKeys: plan.heuristic?.agentKeys ?? [],
    appliedAgentKeys: targets.map((target) => target.agent_key),
  });
  const message = await getMessageById(plan.roomId, `msg_${plan.message.number}`);
  if (message) messageEvents.emit("message:routed", {
    projectId: plan.roomId, message, recipientAgentTargets: targets,
  });
  // A lost wake is recovered by the next ordered poll. The worker cursor
  // could not pass this message before completion.
  queueMessageInfoInvalidation(plan.roomId, null);
}

export async function processJevRoutingJob(job: ClaimedJevRoutingJob): Promise<void> {
  // The deadline starts at enqueue, not claim: a slow provider must not turn
  // queued messages into an ever-growing series of inference timeouts.
  const expired = new Date(job.expires_at).getTime() <= Date.now();
  const hint = expired || job.attempts > 3 ? null : await resolveJevConversationRoutingHint(job.plan);
  await completeJevRoutingJob(job, hint);
}

/**
 * Milliseconds until the next unfinished job falls due (a retry or an expired
 * lease), or null; zero or less for a job already due that the last claim did
 * not take (it fell due after that claim's statement started).
 */
export async function nextJevRoutingJobDueInMs(): Promise<number | null> {
  const result = await db.execute(sql.raw(`
    SELECT ${DUE_IN_MS_SQL("min(available_at)")} AS due_in_ms
      FROM jev_routing_jobs WHERE state <> 'completed'
  `));
  return readDueInMs(result.rows[0] as { due_in_ms?: unknown } | undefined);
}

/**
 * Claims run when a message that queued a job commits (`wakeJobQueue`), when
 * a lease or retry falls due, and at the latest every fallback interval.
 */
export function startJevRoutingWorker(options: { fallbackMs?: number } = {}): () => Promise<void> {
  const loop = startJobQueueLoop({
    queue: "jev_routing",
    label: "jev routing",
    fallbackMs: options.fallbackMs,
    async run() {
      const jobs = await claimJevRoutingJobs();
      await Promise.all(jobs.map(async (job) => {
        try {
          await processJevRoutingJob(job);
        } catch (error) {
          console.error(`[jev routing] job failed ${job.room_id}/msg_${job.message_number}`, error);
        }
      }));
      if (jobs.length === JEV_ROUTING_CLAIM_LIMIT) return { again: true };
      return { nextDueInMs: await nextJevRoutingJobDueInMs() };
    },
  });
  return loop.stop;
}
