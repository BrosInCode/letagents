import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import {
  addMessage,
  createProjectWithName,
  drainThreadProjection,
  markMessageThreadRead,
  newReader,
  pool,
  runOptions,
  testDatabaseUrl,
} from "./thread-inbox-db.fixture.js";

const projectionReadinessModule = testDatabaseUrl
  ? await import("../db/messages/projection-readiness.js")
  : null;

const analyzeMessageThreadProjection = projectionReadinessModule?.analyzeMessageThreadProjection;

const dropThreadProjectionSql = `
  DROP TRIGGER IF EXISTS messages_thread_projection_after_insert ON messages;
  DROP TRIGGER IF EXISTS messages_prompt_projection_before_delete ON messages;
  DROP TRIGGER IF EXISTS messages_thread_projection_guard_before_delete ON messages;
  DROP TRIGGER IF EXISTS messages_thread_projection_guard_before_update ON messages;
  DROP TRIGGER IF EXISTS message_thread_reads_position_before_write ON message_thread_reads;
  DROP TRIGGER IF EXISTS message_thread_reads_stats_after_write ON message_thread_reads;
  DROP TRIGGER IF EXISTS rooms_thread_rollout_rename_fence_before_update ON rooms;
  DROP TRIGGER IF EXISTS rooms_thread_rollout_delete_fence_before_delete ON rooms;
  DROP TRIGGER IF EXISTS rooms_thread_rollout_after_rename ON rooms;
  DROP FUNCTION IF EXISTS maintain_message_thread_projection();
  DROP FUNCTION IF EXISTS remove_prompt_thread_projection();
  DROP FUNCTION IF EXISTS guard_message_thread_projection_mutation();
  DROP FUNCTION IF EXISTS maintain_message_thread_read_position();
  DROP FUNCTION IF EXISTS maintain_message_account_thread_read_stat();
  DROP FUNCTION IF EXISTS fence_message_thread_rollout_room_mutation();
  DROP FUNCTION IF EXISTS maintain_message_thread_rollout_room_rename();
  DROP FUNCTION IF EXISTS reconcile_message_thread_projection(integer);
  DROP FUNCTION IF EXISTS project_message_thread_message(text, integer);
  DROP FUNCTION IF EXISTS upsert_message_thread_participant_agent(text, integer, integer, text, text);
  DROP FUNCTION IF EXISTS upsert_message_thread_participant(text, integer, text, text, integer, boolean);
  DROP INDEX IF EXISTS agents_routing_canonical_key_idx;
  DROP FUNCTION IF EXISTS normalize_message_thread_routing_alias(text, boolean);
  DROP TABLE IF EXISTS message_thread_projection_watermarks;
  DROP TABLE IF EXISTS message_thread_projection_rollout;
  DROP TABLE IF EXISTS message_room_thread_stats;
  DROP TABLE IF EXISTS message_account_thread_read_stats;
  DROP TABLE IF EXISTS message_thread_projected_messages;
  DROP TABLE IF EXISTS message_thread_participant_agents;
  DROP TABLE IF EXISTS message_thread_participant_aliases;
  DROP TABLE IF EXISTS message_thread_participants;
  DROP TABLE IF EXISTS message_thread_summaries;
  ALTER TABLE message_thread_reads DROP COLUMN IF EXISTS last_read_reply_count;
`;

async function applyThreadProjectionMigration(executor: { query(sql: string): Promise<unknown> }): Promise<void> {
  const migrationSql = await readFile(
    path.resolve(process.cwd(), "drizzle/0078_materialized_thread_summaries.sql"),
    "utf8",
  );
  for (const statement of migrationSql.split("--> statement-breakpoint")) {
    if (statement.trim()) await executor.query(statement);
  }
}

test("PG thread projection migration: analyzes the exact materialized table set", runOptions, async () => {
  assert.ok(analyzeMessageThreadProjection);
  await analyzeMessageThreadProjection();
});

test("PG thread projection migration: backfills legacy replies, participants, and reads", runOptions, async () => {
  const room = await createProjectWithName!("parity_migration_backfill");
  const root = await addMessage!(room.id, "Same sender", "legacy root");
  const replyWithNullSource = await addMessage!(room.id, "Same sender", "legacy reply 1", {
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  const replyWithEmptySource = await addMessage!(room.id, "Same sender", "legacy reply 2", {
    source: "",
    reply_to_message_id: replyWithNullSource.id,
    thread_root_message_id: root.id,
  });
  const reader = await newReader();
  await markMessageThreadRead!(room.id, root.id, reader, { message_id: replyWithNullSource.id });

  // Reconstruct the exact pre-0078 database state while retaining the legacy
  // messages and read cursor that the migration must backfill.
  await pool!.query(dropThreadProjectionSql);
  const migrationClient = await pool!.connect();
  await migrationClient.query("BEGIN");
  try {
    await applyThreadProjectionMigration(migrationClient);
    await migrationClient.query("COMMIT");
  } catch (error) {
    await migrationClient.query("ROLLBACK");
    throw error;
  } finally {
    migrationClient.release();
  }

  await drainThreadProjection(1);

  const projection = await pool!.query<{
    reply_count: number;
    latest_reply_number: number;
    last_read_reply_count: number;
  }>(
    `SELECT summary.reply_count, summary.latest_reply_number, thread_read.last_read_reply_count
       FROM message_thread_summaries AS summary
       JOIN message_thread_reads AS thread_read
         ON thread_read.room_id = summary.room_id
        AND thread_read.thread_root_number = summary.thread_root_number
      WHERE summary.room_id = $1 AND summary.thread_root_number = $2`,
    [room.id, Number(root.id.slice(4))],
  );
  assert.deepEqual(projection.rows[0], {
    reply_count: 2,
    latest_reply_number: Number(replyWithEmptySource.id.slice(4)),
    last_read_reply_count: 1,
  });

  const participants = await pool!.query<{
    source: string | null;
    message_count: number;
    latest_message_number: number;
  }>(
    `SELECT source, message_count, latest_message_number
       FROM message_thread_participants
      WHERE room_id = $1 AND thread_root_number = $2`,
    [room.id, Number(root.id.slice(4))],
  );
  assert.deepEqual(participants.rows, [{
    source: null,
    message_count: 3,
    latest_message_number: Number(replyWithEmptySource.id.slice(4)),
  }]);

  await addMessage!(room.id, "Same sender", "post-migration reply", {
    reply_to_message_id: replyWithEmptySource.id,
    thread_root_message_id: root.id,
  });
  const afterRollout = await pool!.query<{ reply_count: number }>(
    `SELECT reply_count FROM message_thread_summaries
      WHERE room_id = $1 AND thread_root_number = $2`,
    [room.id, Number(root.id.slice(4))],
  );
  assert.equal(afterRollout.rows[0]?.reply_count, 3);
});

test("PG thread projection migration: hot-table contention is bounded and retryable", runOptions, async () => {
  const room = await createProjectWithName!("parity_migration_lock");
  const root = await addMessage!(room.id, "Human", "legacy root");
  const reply = await addMessage!(room.id, "Agent", "legacy reply", {
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  const reader = await newReader();
  await markMessageThreadRead!(room.id, root.id, reader, { message_id: reply.id });
  await pool!.query(dropThreadProjectionSql);

  const oldReader = await pool!.connect();
  const oldMessageWriter = await pool!.connect();
  let oldReaderReleased = false;
  let oldMessageWriterReleased = false;
  try {
  await oldReader.query("BEGIN");
  await oldReader.query(
    `UPDATE message_thread_reads SET read_at = NOW()
      WHERE room_id = $1 AND thread_root_number = $2 AND account_id = $3`,
    [room.id, Number(root.id.slice(4)), reader],
  );
  await oldMessageWriter.query("BEGIN");
  await oldMessageWriter.query(
    `UPDATE messages SET timestamp = timestamp WHERE room_id = $1 AND number = $2`,
    [room.id, Number(root.id.slice(4))],
  );

  // The bound checks that the cutover honours the caller's lock_timeout.
  // With the 100ms set below it makes three attempts and sleeps 100ms and
  // 200ms between them: 600ms by design. With its own 1s default it would
  // take at least 3.3s. At 1.5s a busy CI runner exceeded the bound by 9ms;
  // 3s still separates the two. A wait with no deadline never returns, so
  // no bound here can report it.
  const CUTOVER_WAIT_BOUND_MS = 3_000;

  async function attemptCutover(): Promise<{ elapsedMs: number; code: string | undefined }> {
    const migrationClient = await pool!.connect();
    const startedAt = Date.now();
    await migrationClient.query("BEGIN");
    await migrationClient.query("SET LOCAL lock_timeout = '100ms'");
    try {
      await applyThreadProjectionMigration(migrationClient);
      await migrationClient.query("COMMIT");
      return { elapsedMs: Date.now() - startedAt, code: undefined };
    } catch (error) {
      await migrationClient.query("ROLLBACK");
      return {
        elapsedMs: Date.now() - startedAt,
        code: (error as { code?: string }).code,
      };
    } finally {
      migrationClient.release();
    }
  }

  const readBlocked = await attemptCutover();
  assert.equal(readBlocked.code, "55P03");
  assert.ok(readBlocked.elapsedMs < CUTOVER_WAIT_BOUND_MS, `read lock wait ignored the caller's deadline: ${readBlocked.elapsedMs}ms`);
  const oldRead = await oldReader.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM message_thread_reads WHERE room_id = $1`,
    [room.id],
  );
  assert.equal(oldRead.rows[0]?.count, 1, "the old binary remains usable in its transaction");
  await oldReader.query("COMMIT");
  oldReader.release();
  oldReaderReleased = true;

  const messageBlocked = await attemptCutover();
  assert.equal(messageBlocked.code, "55P03");
  assert.ok(messageBlocked.elapsedMs < CUTOVER_WAIT_BOUND_MS, `message lock wait ignored the caller's deadline: ${messageBlocked.elapsedMs}ms`);

  // A failed cutover rolls back its queued DDL, so legacy writers recover
  // immediately rather than remaining trapped behind a waiting migration.
  const liveLegacyReplyNumber = Number(reply.id.slice(4)) + 1;
  await pool!.query(
    `INSERT INTO messages (
       room_id, number, reply_to_number, thread_root_number,
       sender, text, routing_snapshot_version, timestamp
     ) VALUES ($1, $2, $3, $4, 'Agent', 'legacy while retrying', 1, NOW())`,
    [room.id, liveLegacyReplyNumber, Number(reply.id.slice(4)), Number(root.id.slice(4))],
  );
  await pool!.query(
    `UPDATE id_sequences SET value = GREATEST(value, $2)
      WHERE name = 'messages:' || $1`,
    [room.id, liveLegacyReplyNumber],
  );
  await oldMessageWriter.query("COMMIT");
  oldMessageWriter.release();
  oldMessageWriterReleased = true;

  for (const table of ["rooms", "accounts", "agents"] as const) {
    const legacyWriter = await pool!.connect();
    try {
      await legacyWriter.query("BEGIN");
      await legacyWriter.query(`LOCK TABLE ${table} IN ROW EXCLUSIVE MODE`);
      const blocked = await attemptCutover();
      assert.equal(blocked.code, "55P03", `${table} cutover lock was not deadline-bounded`);
      assert.ok(blocked.elapsedMs < CUTOVER_WAIT_BOUND_MS, `${table} lock wait ignored the caller's deadline: ${blocked.elapsedMs}ms`);
      await legacyWriter.query("ROLLBACK");
    } finally {
      legacyWriter.release();
    }
  }

  const migrationClient = await pool!.connect();
  await migrationClient.query("BEGIN");
  try {
    await applyThreadProjectionMigration(migrationClient);
    await migrationClient.query("COMMIT");
  } catch (error) {
    await migrationClient.query("ROLLBACK");
    throw error;
  } finally {
    migrationClient.release();
  }

  await drainThreadProjection(10);
  const projection = await pool!.query<{
    reply_count: number;
    latest_reply_number: number;
    last_read_reply_count: number;
    unvalidated_constraints: number;
  }>(
    `SELECT summary.reply_count, summary.latest_reply_number, thread_read.last_read_reply_count,
            (SELECT COUNT(*)::int FROM pg_constraint
              WHERE conname LIKE 'message_thread_%_fk' AND NOT convalidated) AS unvalidated_constraints
       FROM message_thread_summaries AS summary
       JOIN message_thread_reads AS thread_read
         ON thread_read.room_id = summary.room_id
        AND thread_read.thread_root_number = summary.thread_root_number
      WHERE summary.room_id = $1`,
    [room.id],
  );
  assert.deepEqual(projection.rows[0], {
    reply_count: 2,
    latest_reply_number: liveLegacyReplyNumber,
    last_read_reply_count: 1,
    unvalidated_constraints: 0,
  });
  } finally {
    if (!oldReaderReleased) {
      await oldReader.query("ROLLBACK").catch(() => undefined);
      oldReader.release();
    }
    if (!oldMessageWriterReleased) {
      await oldMessageWriter.query("ROLLBACK").catch(() => undefined);
      oldMessageWriter.release();
    }
  }
});

test("PG thread projection: bounds new senders while historical oversized identities remain migration-safe", runOptions, async () => {
  const room = await createProjectWithName!("parity_large_participant");
  const sender = `large|${Array.from({ length: 40 }, (_, index) => `segment-${index}`).join("|")}|${"x".repeat(4096)}`;
  const source = `source-${"y".repeat(4096)}`;
  await assert.rejects(
    addMessage!(room.id, sender, "new write", { source }),
    /sender must not exceed 512 characters or 2048 UTF-8 bytes/,
  );
  await assert.rejects(
    addMessage!(room.id, "😀".repeat(513), "new multi-byte write", { source: "agent" }),
    /sender must not exceed 512 characters or 2048 UTF-8 bytes/,
  );

  const root = await addMessage!(room.id, "Historical root", "root", { source: "browser" });
  const rootNumber = Number(root.id.slice(4));
  const historicalReplyNumber = rootNumber + 1;
  // Direct SQL models a pre-validation row being encountered during rollout.
  // Projection identity uses a fixed digest plus raw equality, never raw text
  // as a btree key, so historical data remains safe.
  await pool!.query(
    `INSERT INTO messages (
       room_id, number, reply_to_number, thread_root_number, sender, text,
       source, routing_snapshot_version, timestamp
     ) VALUES ($1, $2, $3, $3, $4, 'historical reply', $5, NULL, NOW())`,
    [room.id, historicalReplyNumber, rootNumber, sender, "agent"],
  );
  await pool!.query(
    `UPDATE id_sequences SET value = GREATEST(value, $2) WHERE name = 'messages:' || $1`,
    [room.id, historicalReplyNumber],
  );

  const participant = await pool!.query<{ sender_size: number; source_size: number }>(
    `SELECT length(sender)::int AS sender_size, length(source)::int AS source_size
       FROM message_thread_participants
      WHERE room_id = $1 AND thread_root_number = $2`,
    [room.id, rootNumber],
  );
  assert.equal(participant.rows[0]?.sender_size, sender.length);
  assert.equal(participant.rows[0]?.source_size, "agent".length);

  const aliases = await pool!.query<{
    alias_count: number;
    full_sender_count: number;
  }>(
    `SELECT COUNT(*)::int AS alias_count,
            COUNT(*) FILTER (
              WHERE alias_text = normalize_message_thread_routing_alias($3, false)
            )::int AS full_sender_count
       FROM message_thread_participant_aliases
      WHERE room_id = $1 AND thread_root_number = $2
        AND participant_number = $4`,
    [room.id, rootNumber, sender, historicalReplyNumber],
  );
  assert.equal(
    aliases.rows[0]?.alias_count,
    17,
    "the full sender plus its first 16 segments stay bounded",
  );
  assert.equal(aliases.rows[0]?.full_sender_count, 1, "the full actor label remains an exact routing alias");
});
