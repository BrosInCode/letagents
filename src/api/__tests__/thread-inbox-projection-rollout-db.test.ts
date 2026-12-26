import assert from "node:assert/strict";
import test from "node:test";

import {
  addMessage,
  createProjectWithName,
  drainThreadProjection,
  type ExplainNode,
  flattenExplainPlan,
  markMessageThreadRead,
  newReader,
  pool,
  runOptions,
  testDatabaseUrl,
} from "./thread-inbox-db.fixture.js";

const projectionRetryModule = testDatabaseUrl
  ? await import("../db/messages/projection-retry.js")
  : null;

const runBoundedProjectionBatch = projectionRetryModule?.runBoundedProjectionBatch;

test("PG thread projection rollout batch has a bounded singleton lock wait", runOptions, async () => {
  assert.ok(runBoundedProjectionBatch);
  await pool!.query(`UPDATE message_thread_projection_rollout SET completed_at = NULL WHERE singleton`);
  const blocker = await pool!.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT 1 FROM message_thread_projection_rollout WHERE singleton FOR UPDATE");
    const startedAt = Date.now();
    await assert.rejects(
      runBoundedProjectionBatch!(pool!, 1),
      (error: unknown) => (error as { code?: string }).code === "55P03",
    );
    assert.ok(Date.now() - startedAt < 2_000, "rollout lock wait exceeded its one-second budget");
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
  }
});

test("PG thread projection rollout: cursor repair serializes with a legacy advance", runOptions, async () => {
  const room = await createProjectWithName!("parity_read_reconcile_race");
  const root = await addMessage!(room.id, "Human", "root");
  const firstReply = await addMessage!(room.id, "Agent", "first", {
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  const secondReply = await addMessage!(room.id, "Agent", "second", {
    reply_to_message_id: firstReply.id,
    thread_root_message_id: root.id,
  });
  const reader = await newReader();
  await markMessageThreadRead!(room.id, root.id, reader, { message_id: firstReply.id });
  const rootNumber = Number(root.id.slice(4));
  const secondReplyNumber = Number(secondReply.id.slice(4));

  await pool!.query(
    `UPDATE message_thread_projection_rollout
        SET watermarks_created = true, completed_at = NULL
      WHERE singleton`,
  );
  await pool!.query(
    `INSERT INTO message_thread_projection_watermarks (
       room_id, through_message_number, message_cursor,
       read_thread_root_cursor, read_account_cursor, reads_completed, completed_at
     ) VALUES ($1, $2, $2, 0, '', false, NULL)
     ON CONFLICT (room_id) DO UPDATE SET
       through_message_number = EXCLUDED.through_message_number,
       message_cursor = EXCLUDED.message_cursor,
       read_thread_root_cursor = 0,
       read_account_cursor = '',
       reads_completed = false,
       completed_at = NULL`,
    [room.id, secondReplyNumber],
  );

  const blocker = await pool!.connect();
  const legacyWriter = await pool!.connect();
  const reconciler = await pool!.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query(
      `SELECT pg_advisory_xact_lock(hashtextextended($1 || ':' || $2::text, 7880078))`,
      [room.id, rootNumber],
    );

    await legacyWriter.query("BEGIN");
    await legacyWriter.query("SET LOCAL application_name = 'thread-read-race-writer'");
    const legacyAdvance = legacyWriter.query(
      `UPDATE message_thread_reads
          SET last_read_message_number = $1, read_at = NOW()
        WHERE room_id = $2 AND thread_root_number = $3 AND account_id = $4`,
      [secondReplyNumber, room.id, rootNumber, reader],
    );

    for (let attempt = 0; attempt < 100; attempt += 1) {
      const waiting = await pool!.query<{ waiting: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM pg_stat_activity
            WHERE application_name = 'thread-read-race-writer'
              AND wait_event_type = 'Lock' AND lower(wait_event) = 'advisory'
         ) AS waiting`,
      );
      if (waiting.rows[0]?.waiting) break;
      if (attempt === 99) assert.fail("legacy writer did not pause in the advisory-lock trigger");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    await reconciler.query("SET application_name = 'thread-read-race-reconciler'");
    const reconcile = reconciler.query("SELECT reconcile_message_thread_projection(10)");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await blocker.query("COMMIT");
    await legacyAdvance;
    await legacyWriter.query("COMMIT");
    await reconcile;
  } finally {
    await blocker.query("ROLLBACK").catch(() => undefined);
    await legacyWriter.query("ROLLBACK").catch(() => undefined);
    await reconciler.query("RESET application_name").catch(() => undefined);
    blocker.release();
    legacyWriter.release();
    reconciler.release();
  }

  const exact = await pool!.query<{
    last_read_message_number: number;
    last_read_reply_count: number;
  }>(
    `SELECT thread_read.last_read_message_number, thread_read.last_read_reply_count
       FROM message_thread_reads AS thread_read
      WHERE thread_read.room_id = $1
        AND thread_read.thread_root_number = $2
        AND thread_read.account_id = $3`,
    [room.id, rootNumber, reader],
  );
  assert.deepEqual(exact.rows[0], {
    last_read_message_number: secondReplyNumber,
    last_read_reply_count: 2,
  });
});

test("PG thread reads: unchanged cursors do not serialize different accounts", runOptions, async () => {
  const room = await createProjectWithName!("parity_unchanged_reader_lock");
  const root = await addMessage!(room.id, "Human", "root");
  const reply = await addMessage!(room.id, "Agent", "reply", {
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  const readers = [await newReader(), await newReader()];
  for (const reader of readers) {
    await markMessageThreadRead!(room.id, root.id, reader, { message_id: reply.id });
  }
  const rootNumber = Number(root.id.slice(4));
  const replyNumber = Number(reply.id.slice(4));
  const first = await pool!.connect();
  const second = await pool!.connect();
  try {
    await first.query("BEGIN");
    await first.query(
      `UPDATE message_thread_reads
          SET last_read_message_number = $1, read_at = NOW()
        WHERE room_id = $2 AND thread_root_number = $3 AND account_id = $4`,
      [replyNumber, room.id, rootNumber, readers[0]],
    );

    await second.query("BEGIN");
    await second.query("SET LOCAL statement_timeout = '300ms'");
    await second.query(
      `UPDATE message_thread_reads
          SET last_read_message_number = $1, read_at = NOW()
        WHERE room_id = $2 AND thread_root_number = $3 AND account_id = $4`,
      [replyNumber, room.id, rootNumber, readers[1]],
    );
    await second.query("COMMIT");
    await first.query("COMMIT");
  } finally {
    await first.query("ROLLBACK").catch(() => undefined);
    await second.query("ROLLBACK").catch(() => undefined);
    first.release();
    second.release();
  }
});

test("PG thread projection rollout: read repair never retains a cross-reader advisory", runOptions, async () => {
  const room = await createProjectWithName!("parity_multi_reader_reconcile_race");
  const root = await addMessage!(room.id, "Human", "root");
  const firstReply = await addMessage!(room.id, "Agent", "first", {
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  const secondReply = await addMessage!(room.id, "Agent", "second", {
    reply_to_message_id: firstReply.id,
    thread_root_message_id: root.id,
  });
  const readers = [await newReader(), await newReader()].sort();
  for (const reader of readers) {
    await markMessageThreadRead!(room.id, root.id, reader, { message_id: firstReply.id });
  }
  const rootNumber = Number(root.id.slice(4));
  const latestNumber = Number(secondReply.id.slice(4));
  await pool!.query(
    `UPDATE message_thread_reads
        SET last_read_reply_count = 0
      WHERE room_id = $1 AND thread_root_number = $2`,
    [room.id, rootNumber],
  );
  await pool!.query(
    `UPDATE message_thread_projection_rollout
        SET watermarks_created = true, completed_at = NULL
      WHERE singleton`,
  );
  await pool!.query(
    `INSERT INTO message_thread_projection_watermarks (
       room_id, through_message_number, message_cursor,
       read_thread_root_cursor, read_account_cursor, reads_completed, completed_at
     ) VALUES ($1, $2, $2, 0, '', false, NULL)
     ON CONFLICT (room_id) DO UPDATE SET
       through_message_number = EXCLUDED.through_message_number,
       message_cursor = EXCLUDED.message_cursor,
       read_thread_root_cursor = 0,
       read_account_cursor = '',
       reads_completed = false,
       completed_at = NULL`,
    [room.id, latestNumber],
  );

  const writer = await pool!.connect();
  const reconciler = await pool!.connect();
  try {
    await writer.query("BEGIN");
    await writer.query(
      `SELECT 1 FROM message_thread_reads
        WHERE room_id = $1 AND thread_root_number = $2 AND account_id = $3
        FOR UPDATE`,
      [room.id, rootNumber, readers[1]],
    );

    await reconciler.query("SET application_name = 'thread-multi-reader-reconciler'");
    const reconcile = reconciler.query("SELECT reconcile_message_thread_projection(10)");
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const waiting = await pool!.query<{ waiting: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM pg_stat_activity
            WHERE application_name = 'thread-multi-reader-reconciler'
              AND wait_event_type = 'Lock'
         ) AS waiting`,
      );
      if (waiting.rows[0]?.waiting) break;
      if (attempt === 99) assert.fail("reconciler did not reach the second reader tuple");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // The writer already owns reader B's tuple. Its BEFORE trigger takes the
    // thread advisory; this must complete while reconcile retains reader A.
    await writer.query(
      `UPDATE message_thread_reads
          SET last_read_message_number = $1, read_at = NOW()
        WHERE room_id = $2 AND thread_root_number = $3 AND account_id = $4`,
      [latestNumber, room.id, rootNumber, readers[1]],
    );
    await writer.query("COMMIT");
    await reconcile;
  } finally {
    await writer.query("ROLLBACK").catch(() => undefined);
    await reconciler.query("RESET application_name").catch(() => undefined);
    writer.release();
    reconciler.release();
  }

  const repaired = await pool!.query<{
    account_id: string;
    last_read_message_number: number;
    last_read_reply_count: number;
  }>(
    `SELECT account_id, last_read_message_number, last_read_reply_count
       FROM message_thread_reads
      WHERE room_id = $1 AND thread_root_number = $2
      ORDER BY account_id`,
    [room.id, rootNumber],
  );
  assert.deepEqual(repaired.rows, [
    {
      account_id: readers[0],
      last_read_message_number: Number(firstReply.id.slice(4)),
      last_read_reply_count: 1,
    },
    {
      account_id: readers[1],
      last_read_message_number: latestNumber,
      last_read_reply_count: 2,
    },
  ]);
});

test("PG thread projection rollout: rename and late live write cannot escape keyset backfill", runOptions, async () => {
  const room = await createProjectWithName!("zz_rollout_room");
  const root = await addMessage!(room.id, "Human", "legacy root");
  let latest = root;
  for (let index = 0; index < 50; index += 1) {
    latest = await addMessage!(room.id, "Agent", `legacy ${index}`, {
      reply_to_message_id: latest.id,
      thread_root_message_id: root.id,
    });
  }

  await pool!.query(`
    DELETE FROM message_thread_projected_messages WHERE room_id = '${room.id}';
    DELETE FROM message_thread_participants WHERE room_id = '${room.id}';
    DELETE FROM message_thread_summaries WHERE room_id = '${room.id}';
    UPDATE message_room_thread_stats SET thread_count = 0 WHERE room_id = '${room.id}';
    DELETE FROM message_thread_projection_watermarks;
    UPDATE message_thread_projection_rollout
       SET room_cursor = 'm', watermarks_created = false, completed_at = NULL
     WHERE singleton;
  `);

  const renamedRoomId = "aa_rollout_room";
  const renameClient = await pool!.connect();
  await renameClient.query("BEGIN");
  try {
    await renameClient.query("UPDATE rooms SET id = $1 WHERE id = $2", [renamedRoomId, room.id]);
    await renameClient.query(
      `UPDATE id_sequences SET name = 'messages:' || $1 WHERE name = 'messages:' || $2`,
      [renamedRoomId, room.id],
    );
    await renameClient.query("COMMIT");
  } catch (error) {
    await renameClient.query("ROLLBACK");
    throw error;
  } finally {
    renameClient.release();
  }

  const renamedWatermark = await pool!.query<{ through_message_number: number }>(
    `SELECT through_message_number FROM message_thread_projection_watermarks WHERE room_id = $1`,
    [renamedRoomId],
  );
  assert.equal(renamedWatermark.rows[0]?.through_message_number, 51);

  // Finish room enumeration (the renamed id is behind cursor) and consume one
  // bounded message batch. The rename trigger's explicit watermark keeps it.
  await pool!.query("SELECT reconcile_message_thread_projection(10)");
  await pool!.query("SELECT reconcile_message_thread_projection(10)");
  const cursor = await pool!.query<{ message_cursor: number }>(
    `SELECT message_cursor FROM message_thread_projection_watermarks WHERE room_id = $1`,
    [renamedRoomId],
  );
  assert.equal(cursor.rows[0]?.message_cursor, 10);

  const latePlan = await pool!.query<{ "QUERY PLAN": Array<{ Plan: ExplainNode }> }>(
    `EXPLAIN (ANALYZE, FORMAT JSON)
     SELECT number FROM messages
      WHERE room_id = $1 AND number > $2 AND number <= $3
      ORDER BY number LIMIT 10`,
    [renamedRoomId, 10, 51],
  );
  const messageNode = flattenExplainPlan(latePlan.rows[0]!["QUERY PLAN"][0]!.Plan)
    .find((node) => node["Relation Name"] === "messages");
  assert.ok((messageNode?.["Actual Rows"] ?? Number.POSITIVE_INFINITY) <= 10);

  const [, liveReply] = await Promise.all([
    pool!.query("SELECT reconcile_message_thread_projection(10)"),
    addMessage!(renamedRoomId, "Live agent", "post-watermark", {
      reply_to_message_id: latest.id,
      thread_root_message_id: root.id,
    }),
  ]);
  await drainThreadProjection(10);
  const exact = await pool!.query<{ reply_count: number; positions: number; rollout_ready: boolean }>(
    `SELECT summary.reply_count,
            (SELECT COUNT(*)::int FROM message_thread_projected_messages AS projected
              WHERE projected.room_id = summary.room_id
                AND projected.thread_root_number = summary.thread_root_number
                AND projected.reply_ordinal IS NOT NULL) AS positions,
            (SELECT completed_at IS NOT NULL FROM message_thread_projection_rollout
              WHERE singleton) AS rollout_ready
       FROM message_thread_summaries AS summary
      WHERE summary.room_id = $1 AND summary.thread_root_number = $2`,
    [renamedRoomId, Number(root.id.slice(4))],
  );
  assert.deepEqual(exact.rows[0], { reply_count: 51, positions: 51, rollout_ready: true });
  assert.equal(liveReply.id, "msg_52");
});

test("PG thread projection rollout: room deletion commit/rollback is enumeration-safe", runOptions, async () => {
  async function resetEnumeration(): Promise<void> {
    await pool!.query(`
      DELETE FROM message_thread_projection_watermarks;
      UPDATE message_thread_projection_rollout
         SET room_cursor = '', watermarks_created = false, completed_at = NULL
       WHERE singleton;
    `);
  }

  const committedRoom = await createProjectWithName!("rollout_delete_commit");
  await resetEnumeration();
  const committingDelete = await pool!.connect();
  const committingReconcile = await pool!.connect();
  await committingDelete.query("BEGIN");
  await committingDelete.query("DELETE FROM rooms WHERE id = $1", [committedRoom.id]);
  const afterCommit = committingReconcile.query("SELECT reconcile_message_thread_projection(10)");
  await new Promise((resolve) => setTimeout(resolve, 50));
  await committingDelete.query("COMMIT");
  await afterCommit;
  committingDelete.release();
  committingReconcile.release();
  const committedWatermark = await pool!.query(
    "SELECT 1 FROM message_thread_projection_watermarks WHERE room_id = $1",
    [committedRoom.id],
  );
  assert.equal(committedWatermark.rowCount, 0);

  const rolledBackRoom = await createProjectWithName!("rollout_delete_rollback");
  await resetEnumeration();
  const rollingBackDelete = await pool!.connect();
  const rollingBackReconcile = await pool!.connect();
  await rollingBackDelete.query("BEGIN");
  await rollingBackDelete.query("DELETE FROM rooms WHERE id = $1", [rolledBackRoom.id]);
  const afterRollback = rollingBackReconcile.query("SELECT reconcile_message_thread_projection(10)");
  await new Promise((resolve) => setTimeout(resolve, 50));
  await rollingBackDelete.query("ROLLBACK");
  await afterRollback;
  rollingBackDelete.release();
  rollingBackReconcile.release();
  const rollbackWatermark = await pool!.query(
    "SELECT 1 FROM message_thread_projection_watermarks WHERE room_id = $1",
    [rolledBackRoom.id],
  );
  assert.equal(rollbackWatermark.rowCount, 1);
});

test("PG thread projection rollout: projection drain and room deletion share one lock order", runOptions, async () => {
  const room = await createProjectWithName!("rollout_projection_delete_order");
  const root = await addMessage!(room.id, "Human", "root");
  const reply = await addMessage!(room.id, "Agent", "reply", {
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  await pool!.query(
    `UPDATE message_thread_projection_rollout
        SET watermarks_created = true, completed_at = NULL
      WHERE singleton`,
  );
  await pool!.query(
    `INSERT INTO message_thread_projection_watermarks (
       room_id, through_message_number, message_cursor, reads_completed, completed_at
     ) VALUES ($1, $2, 0, false, NULL)
     ON CONFLICT (room_id) DO UPDATE SET
       through_message_number = EXCLUDED.through_message_number,
       message_cursor = 0,
       reads_completed = false,
       completed_at = NULL`,
    [room.id, Number(reply.id.slice(4))],
  );

  const roomBlocker = await pool!.connect();
  const reconciler = await pool!.connect();
  const deleter = await pool!.connect();
  try {
    await roomBlocker.query("BEGIN");
    await roomBlocker.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 7880079))",
      [room.id],
    );

    await reconciler.query("SET application_name = 'thread-delete-order-reconciler'");
    await reconciler.query("SET statement_timeout = '3s'");
    const reconciliation = reconciler.query("SELECT reconcile_message_thread_projection(10)");
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const waiting = await pool!.query<{ waiting: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM pg_stat_activity
            WHERE application_name = 'thread-delete-order-reconciler'
              AND wait_event_type = 'Lock'
         ) AS waiting`,
      );
      if (waiting.rows[0]?.waiting) break;
      if (attempt === 99) assert.fail("reconciler did not hold rollout while waiting for the room");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    await deleter.query("SET application_name = 'thread-delete-order-deleter'");
    await deleter.query("SET statement_timeout = '3s'");
    const deletion = deleter.query("DELETE FROM rooms WHERE id = $1", [room.id]);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const waiting = await pool!.query<{ waiting: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM pg_stat_activity
            WHERE application_name = 'thread-delete-order-deleter'
              AND wait_event_type = 'Lock'
         ) AS waiting`,
      );
      if (waiting.rows[0]?.waiting) break;
      if (attempt === 99) assert.fail("delete did not pause at the pre-room rollout fence");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    await roomBlocker.query("COMMIT");
    await Promise.all([reconciliation, deletion]);
  } finally {
    await roomBlocker.query("ROLLBACK").catch(() => undefined);
    await reconciler.query("RESET application_name; RESET statement_timeout").catch(() => undefined);
    await deleter.query("RESET application_name; RESET statement_timeout").catch(() => undefined);
    roomBlocker.release();
    reconciler.release();
    deleter.release();
  }

  const remaining = await pool!.query("SELECT 1 FROM rooms WHERE id = $1", [room.id]);
  assert.equal(remaining.rowCount, 0);
});

test("PG thread projection rollout: enumeration and rename share one global-to-room order", runOptions, async () => {
  const room = await createProjectWithName!("rollout_order_old");
  await pool!.query(`
    DELETE FROM message_thread_projection_watermarks;
    UPDATE message_thread_projection_rollout
       SET room_cursor = '', watermarks_created = false, completed_at = NULL
     WHERE singleton;
  `);

  const roomBlocker = await pool!.connect();
  const reconciler = await pool!.connect();
  const renamer = await pool!.connect();
  const renamedRoomId = "rollout_order_new";
  try {
    await roomBlocker.query("BEGIN");
    await roomBlocker.query("SELECT 1 FROM rooms WHERE id = $1 FOR UPDATE", [room.id]);

    await reconciler.query("SET application_name = 'thread-order-reconciler'");
    await reconciler.query("SET statement_timeout = '3s'");
    const reconciliation = reconciler.query("SELECT reconcile_message_thread_projection(10)");
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const waiting = await pool!.query<{ waiting: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM pg_stat_activity
            WHERE application_name = 'thread-order-reconciler'
              AND wait_event_type = 'Lock'
         ) AS waiting`,
      );
      if (waiting.rows[0]?.waiting) break;
      if (attempt === 99) assert.fail("reconciler did not hold rollout while waiting for the room");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    await renamer.query("SET application_name = 'thread-order-renamer'");
    await renamer.query("SET statement_timeout = '3s'");
    const rename = renamer.query("UPDATE rooms SET id = $1 WHERE id = $2", [renamedRoomId, room.id]);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const waiting = await pool!.query<{ waiting: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM pg_stat_activity
            WHERE application_name = 'thread-order-renamer'
              AND wait_event_type = 'Lock'
         ) AS waiting`,
      );
      if (waiting.rows[0]?.waiting) break;
      if (attempt === 99) assert.fail("rename did not pause at the pre-room rollout fence");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    await roomBlocker.query("COMMIT");
    await Promise.all([reconciliation, rename]);
  } finally {
    await roomBlocker.query("ROLLBACK").catch(() => undefined);
    await reconciler.query("RESET application_name; RESET statement_timeout").catch(() => undefined);
    await renamer.query("RESET application_name; RESET statement_timeout").catch(() => undefined);
    roomBlocker.release();
    reconciler.release();
    renamer.release();
  }

  const exact = await pool!.query<{ room_exists: boolean; watermark_exists: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM rooms WHERE id = $1) AS room_exists,
            EXISTS (SELECT 1 FROM message_thread_projection_watermarks WHERE room_id = $1)
              AS watermark_exists`,
    [renamedRoomId],
  );
  assert.deepEqual(exact.rows[0], { room_exists: true, watermark_exists: true });
});

test("PG thread projection rollout: held rename cannot race the ready transition", runOptions, async () => {
  const room = await createProjectWithName!("rollout_rename_ready_old");
  const root = await addMessage!(room.id, "Human", "legacy root");
  await addMessage!(room.id, "Agent", "legacy reply", {
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  await pool!.query(`
    DELETE FROM message_thread_projected_messages WHERE room_id = '${room.id}';
    DELETE FROM message_thread_participants WHERE room_id = '${room.id}';
    DELETE FROM message_thread_summaries WHERE room_id = '${room.id}';
    UPDATE message_room_thread_stats SET thread_count = 0 WHERE room_id = '${room.id}';
    DELETE FROM message_thread_projection_watermarks;
    UPDATE message_thread_projection_rollout
       SET watermarks_created = true, completed_at = NULL
     WHERE singleton;
  `);

  const rename = await pool!.connect();
  const reconcile = await pool!.connect();
  await rename.query("BEGIN");
  const renamedRoomId = "rollout_rename_ready_new";
  await rename.query("UPDATE rooms SET id = $1 WHERE id = $2", [renamedRoomId, room.id]);

  let reconcileSettled = false;
  const reconciliation = reconcile.query("SELECT reconcile_message_thread_projection(10)")
    .finally(() => { reconcileSettled = true; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(reconcileSettled, false, "ready transition must wait behind the rename's rollout share lock");
  await rename.query("COMMIT");
  await reconciliation;
  rename.release();
  reconcile.release();

  const state = await pool!.query<{ ready: boolean; pending: number }>(
    `SELECT rollout.completed_at IS NOT NULL AS ready,
            (SELECT COUNT(*)::int FROM message_thread_projection_watermarks
              WHERE completed_at IS NULL) AS pending
       FROM message_thread_projection_rollout AS rollout WHERE singleton`,
  );
  assert.deepEqual(state.rows[0], { ready: false, pending: 1 });
  await drainThreadProjection(10);
});

test("PG thread projection rollout: missing/lagging sequences use indexed message maxima", runOptions, async () => {
  const missing = await createProjectWithName!("rollout_missing_sequence");
  const missingRoot = await addMessage!(missing.id, "Human", "root");
  const missingReply = await addMessage!(missing.id, "Agent", "reply", {
    reply_to_message_id: missingRoot.id,
    thread_root_message_id: missingRoot.id,
  });
  const lagging = await createProjectWithName!("rollout_lagging_sequence");
  const laggingRoot = await addMessage!(lagging.id, "Human", "root");
  const laggingReply = await addMessage!(lagging.id, "Agent", "reply", {
    reply_to_message_id: laggingRoot.id,
    thread_root_message_id: laggingRoot.id,
  });
  await pool!.query("DELETE FROM id_sequences WHERE name = 'messages:' || $1", [missing.id]);
  await pool!.query(
    "UPDATE id_sequences SET value = 0 WHERE name = 'messages:' || $1",
    [lagging.id],
  );
  await pool!.query(`
    DELETE FROM message_thread_projection_watermarks;
    UPDATE message_thread_projection_rollout
       SET room_cursor = '', watermarks_created = false, completed_at = NULL
     WHERE singleton;
  `);
  await pool!.query("SELECT reconcile_message_thread_projection(10)");
  const watermarks = await pool!.query<{ room_id: string; through_message_number: number }>(
    `SELECT room_id, through_message_number FROM message_thread_projection_watermarks
      WHERE room_id = ANY($1::text[]) ORDER BY room_id`,
    [[missing.id, lagging.id]],
  );
  assert.deepEqual(watermarks.rows, [
    { room_id: lagging.id, through_message_number: Number(laggingReply.id.slice(4)) },
    { room_id: missing.id, through_message_number: Number(missingReply.id.slice(4)) },
  ].sort((left, right) => left.room_id.localeCompare(right.room_id)));
});

test("PG thread projection rollout: batch limits clamp null, zero, and huge inputs", runOptions, async () => {
  const room = await createProjectWithName!("rollout_batch_clamp");
  await pool!.query(
    `INSERT INTO messages (room_id, number, sender, text, routing_snapshot_version, timestamp)
     SELECT $1, value, 'Human', 'root ' || value, 1, NOW()
       FROM generate_series(1, 2100) AS value`,
    [room.id],
  );
  await pool!.query(`
    DELETE FROM message_thread_projection_watermarks;
    UPDATE message_thread_projection_rollout
       SET room_cursor = '', watermarks_created = true, completed_at = NULL
     WHERE singleton;
  `);
  await pool!.query(
    `INSERT INTO message_thread_projection_watermarks (
       room_id, through_message_number, message_cursor, completed_at
     ) VALUES ($1, 2100, 0, NULL)`,
    [room.id],
  );
  const nullBatch = await pool!.query<{ processed: number }>(
    "SELECT reconcile_message_thread_projection(NULL)::int AS processed",
  );
  const zeroBatch = await pool!.query<{ processed: number }>(
    "SELECT reconcile_message_thread_projection(0)::int AS processed",
  );
  const hugeBatch = await pool!.query<{ processed: number }>(
    "SELECT reconcile_message_thread_projection(1000000)::int AS processed",
  );
  assert.deepEqual(
    [nullBatch.rows[0]?.processed, zeroBatch.rows[0]?.processed, hugeBatch.rows[0]?.processed],
    [500, 1, 1599],
  );
});

test("PG thread projection rollout: only the first post-watermark reply reconstructs its ordinal", runOptions, async () => {
  const room = await createProjectWithName!("rollout_live_ordinals");
  const root = await addMessage!(room.id, "Human", "legacy root");
  let latest = root;
  for (let index = 0; index < 100; index += 1) {
    latest = await addMessage!(room.id, "Agent", `legacy ${index}`, {
      reply_to_message_id: latest.id,
      thread_root_message_id: root.id,
    });
  }
  const watermark = Number(latest.id.slice(4));
  await pool!.query(`
    DELETE FROM message_thread_projected_messages WHERE room_id = '${room.id}';
    DELETE FROM message_thread_participants WHERE room_id = '${room.id}';
    DELETE FROM message_thread_summaries WHERE room_id = '${room.id}';
    UPDATE message_room_thread_stats SET thread_count = 0 WHERE room_id = '${room.id}';
    DELETE FROM message_thread_projection_watermarks;
    UPDATE message_thread_projection_rollout
       SET watermarks_created = true, completed_at = NULL
     WHERE singleton;
  `);
  await pool!.query(
    `INSERT INTO message_thread_projection_watermarks (
       room_id, through_message_number, message_cursor, completed_at
     ) VALUES ($1, $2, 0, NULL)`,
    [room.id, watermark],
  );

  const firstLive = await addMessage!(room.id, "Live", "first live", {
    reply_to_message_id: latest.id,
    thread_root_message_id: root.id,
  });
  const secondLive = await addMessage!(room.id, "Live", "second live", {
    reply_to_message_id: firstLive.id,
    thread_root_message_id: root.id,
  });
  const ordinals = await pool!.query<{ message_number: number; reply_ordinal: number }>(
    `SELECT message_number, reply_ordinal
       FROM message_thread_projected_messages
      WHERE room_id = $1 AND message_number = ANY($2::integer[])
      ORDER BY message_number`,
    [room.id, [Number(firstLive.id.slice(4)), Number(secondLive.id.slice(4))]],
  );
  assert.deepEqual(ordinals.rows, [
    { message_number: Number(firstLive.id.slice(4)), reply_ordinal: 101 },
    { message_number: Number(secondLive.id.slice(4)), reply_ordinal: 102 },
  ]);
});

test("PG thread projection rollout: concurrent first replies share one room lock order", runOptions, async () => {
  const room = await createProjectWithName!("rollout_room_lock_order");
  const rootA = await addMessage!(room.id, "Human", "root A");
  const rootB = await addMessage!(room.id, "Human", "root B");
  await pool!.query(`
    DELETE FROM message_thread_projection_watermarks;
    UPDATE message_thread_projection_rollout
       SET watermarks_created = false, room_cursor = '', completed_at = NULL
     WHERE singleton;
  `);

  const [replyA, replyB] = await Promise.all([
    addMessage!(room.id, "Agent A", "reply A", {
      reply_to_message_id: rootA.id,
      thread_root_message_id: rootA.id,
    }),
    addMessage!(room.id, "Agent B", "reply B", {
      reply_to_message_id: rootB.id,
      thread_root_message_id: rootB.id,
    }),
  ]);
  assert.ok(replyA.id && replyB.id);
  const stats = await pool!.query<{ thread_count: number; summaries: number }>(
    `SELECT stats.thread_count,
            (SELECT COUNT(*)::int FROM message_thread_summaries WHERE room_id = $1) AS summaries
       FROM message_room_thread_stats AS stats WHERE stats.room_id = $1`,
    [room.id],
  );
  assert.deepEqual(stats.rows[0], { thread_count: 2, summaries: 2 });
});
