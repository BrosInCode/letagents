// Runs only when TEST_DB_URL is set (CI's integration-tests job provisions a
// Postgres service). Skips cleanly otherwise — importing the db client without
// DB_URL throws, so all db imports are gated behind the TEST_DB_URL check.

import path from "node:path";
import test from "node:test";

import { migrate } from "drizzle-orm/node-postgres/migrator";

export const testDatabaseUrl = process.env.TEST_DB_URL;
const requiresDatabase = !testDatabaseUrl;
if (testDatabaseUrl) {
  process.env.DB_URL = testDatabaseUrl;
}

const dbClientModule = testDatabaseUrl ? await import("../db/client.js") : null;
export const dbModule = testDatabaseUrl ? await import("../db.js") : null;
const receiptActivationModule = testDatabaseUrl
  ? await import("../routes/rooms/messages/receipt-activation.js")
  : null;
const routingMembershipModule = testDatabaseUrl
  ? await import("../db/messages/thread-routing-membership.js")
  : null;
export const accountAgentRoutingModule = testDatabaseUrl
  ? await import("../db/messages/account-agent-routing.js")
  : null;

export const db = dbClientModule?.db;
export const pool = dbClientModule?.pool;
export const addMessage = dbModule?.addMessage;

export const createProjectWithName = dbModule?.createProjectWithName;
const upsertAccount = dbModule?.upsertAccount;

export const getMessageThread = dbModule?.getMessageThread;
export const getMessageThreads = dbModule?.getMessageThreads;
export const getMessageById = dbModule?.getMessageById;
export const getMessages = dbModule?.getMessages;

export const markMessageThreadRead = dbModule?.markMessageThreadRead;
export const attachReceiptAuthorityActivations = receiptActivationModule?.attachReceiptAuthorityActivations;
export const getGlobalMessageThreadRoutingMembers = routingMembershipModule?.getGlobalMessageThreadRoutingMembers;

export async function drainThreadProjection(batchSize = 500): Promise<number> {
  let processed = 0;
  while (true) {
    const batch = await pool!.query<{ processed: number }>(
      `SELECT reconcile_message_thread_projection($1)::int AS processed`,
      [batchSize],
    );
    const count = Number(batch.rows[0]?.processed) || 0;
    processed += count;
    if (count === 0) return processed;
  }
}

async function resetDatabase(): Promise<void> {
  if (!db || !pool) {
    throw new Error("DB-backed thread-inbox parity tests require TEST_DB_URL");
  }
  await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
  await pool.query("CREATE SCHEMA public");
  await migrate(db, { migrationsFolder: path.resolve(process.cwd(), "drizzle") });
  await drainThreadProjection();
}

test.beforeEach(async () => {
  if (!requiresDatabase) {
    await resetDatabase();
  }
});

if (!requiresDatabase) {
  test.after(async () => {
    await pool?.end();
  });
}

export const runOptions = {
  concurrency: false,
  skip: requiresDatabase ? "set TEST_DB_URL to run the Postgres thread-inbox parity suite" : false,
};

export interface ExplainNode {
  "Relation Name"?: string;
  "Actual Rows"?: number;
  Plans?: ExplainNode[];
}

export function flattenExplainPlan(node: ExplainNode): ExplainNode[] {
  return [node, ...(node.Plans ?? []).flatMap(flattenExplainPlan)];
}

let accountSeq = 0;
export async function newReader(): Promise<string> {
  if (!upsertAccount) throw new Error("requires TEST_DB_URL");
  accountSeq += 1;
  const account = await upsertAccount({
    provider: "test",
    provider_user_id: `parity-reader-${accountSeq}`,
    login: `parity-reader-${accountSeq}`,
  });
  return account.id;
}

/**
 * Mirror of the SQLite spec's seedRoom, creation order fixes ascending numbers:
 *   rootA + replyA1 + replyA2            -> thread A (2 replies)
 *   rootB + replyB1(empty text, visible) -> thread B (1 reply)
 *   promptOnly (auto, empty, no thread)  -> excluded everywhere
 *   loner (no replies)                   -> not a thread
 */
export async function seedRoom(roomId: string) {
  if (!addMessage) throw new Error("requires TEST_DB_URL");
  const rootA = await addMessage(roomId, "Human", "root A", { source: "browser" });
  const replyA1 = await addMessage(roomId, "Agent", "A reply 1", {
    source: "agent", reply_to_message_id: rootA.id, thread_root_message_id: rootA.id,
  });
  const replyA2 = await addMessage(roomId, "Agent", "A reply 2", {
    source: "agent", reply_to_message_id: replyA1.id, thread_root_message_id: rootA.id,
  });
  const rootB = await addMessage(roomId, "Human", "root B", { source: "browser" });
  // Empty text but NOT an auto prompt -> visible (the empty-text-visible case the
  // task_1 P0 fix restored; visible because agent_prompt_kind is null).
  const replyB1 = await addMessage(roomId, "Agent", "", {
    source: "agent", reply_to_message_id: rootB.id, thread_root_message_id: rootB.id,
  });
  const promptOnly = await addMessage(roomId, "Agent", "", {
    source: "agent", agent_prompt_kind: "auto",
  });
  const loner = await addMessage(roomId, "Human", "no replies here", { source: "browser" });
  return { rootA, replyA1, replyA2, rootB, replyB1, promptOnly, loner };
}
