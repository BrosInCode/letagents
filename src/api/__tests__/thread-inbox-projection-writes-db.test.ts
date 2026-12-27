import assert from "node:assert/strict";
import test from "node:test";

import {
  addMessage,
  createProjectWithName,
  dbModule,
  getMessageThread,
  getMessageThreads,
  markMessageThreadRead,
  newReader,
  pool,
  runOptions,
  seedRoom,
} from "./thread-inbox-db.fixture.js";

const addMessageWithCreateStatus = dbModule?.addMessageWithCreateStatus;

const getMessageThreadReadOverlays = dbModule?.getMessageThreadReadOverlays;

test("PG thread projection: trigger is atomic, idempotent, and concurrency-safe", runOptions, async () => {
  if (!addMessageWithCreateStatus) throw new Error("requires TEST_DB_URL");
  const room = await createProjectWithName!("parity_projection");
  const root = await addMessage!(room.id, "Human", "root", { source: "browser" });

  const first = await addMessageWithCreateStatus(room.id, "Agent", "first", {
    source: "agent",
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
    client_message_id: "projection-first",
  });
  const replay = await addMessageWithCreateStatus(room.id, "Agent", "first", {
    source: "agent",
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
    client_message_id: "projection-first",
  });
  assert.equal(first.created, true);
  assert.equal(replay.created, false);
  assert.equal(replay.message.id, first.message.id);

  const concurrentReplies = await Promise.all(Array.from({ length: 12 }, (_, index) =>
    addMessageWithCreateStatus(room.id, "Agent", `parallel ${index}`, {
      source: "agent",
      reply_to_message_id: root.id,
      thread_root_message_id: root.id,
      client_message_id: `projection-parallel-${index}`,
    })));
  assert.equal(concurrentReplies.every((reply) => reply.created), true);

  await assert.rejects(
    addMessageWithCreateStatus(room.id, "Agent", "must roll back", {
      source: "agent",
      reply_to_message_id: root.id,
      thread_root_message_id: root.id,
      client_message_id: "projection-rollback",
      with_created_message_in_transaction: async () => {
        throw new Error("force transaction rollback");
      },
    }),
    /force transaction rollback/,
  );

  const projection = await pool!.query<{
    reply_count: number;
    latest_reply_number: number;
    participant_count: number;
  }>(
    `SELECT reply_count, latest_reply_number, participant_count
       FROM message_thread_summaries
      WHERE room_id = $1 AND thread_root_number = $2`,
    [room.id, Number(root.id.slice(4))],
  );
  assert.equal(projection.rows[0]?.reply_count, 13);

  const latestReply = concurrentReplies
    .map((reply) => reply.message)
    .reduce((latest, candidate) => Number(candidate.id.slice(4)) > Number(latest.id.slice(4)) ? candidate : latest);
  assert.equal(projection.rows[0]?.latest_reply_number, Number(latestReply.id.slice(4)));
  assert.equal(projection.rows[0]?.participant_count, 2);

  const participants = await pool!.query<{
    sender: string;
    source: string | null;
    message_count: number;
    latest_message_number: number;
  }>(
    `SELECT sender, source, message_count, latest_message_number
       FROM message_thread_participants
      WHERE room_id = $1 AND thread_root_number = $2
      ORDER BY sender`,
    [room.id, Number(root.id.slice(4))],
  );
  assert.deepEqual(
    participants.rows.map((row) => ({ ...row, latest_message_number: Number(row.latest_message_number) })),
    [
      {
        sender: "Agent",
        source: "agent",
        message_count: 13,
        latest_message_number: Number(latestReply.id.slice(4)),
      },
      {
        sender: "Human",
        source: "browser",
        message_count: 1,
        latest_message_number: Number(root.id.slice(4)),
      },
    ],
  );

  const rolledBack = await pool!.query(
    `SELECT 1 FROM messages WHERE room_id = $1 AND client_message_id = $2`,
    [room.id, "projection-rollback"],
  );
  assert.equal(rolledBack.rowCount, 0);
});

test("PG thread projection: projected message mutations are explicitly immutable", runOptions, async () => {
  const room = await createProjectWithName!("parity_projection_immutable");
  const standalone = await addMessage!(room.id, "Human", "standalone");
  const root = await addMessage!(room.id, "Human", "root");
  const reply = await addMessage!(room.id, "Agent", "reply", {
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  const rootNumber = Number(root.id.slice(4));
  const replyNumber = Number(reply.id.slice(4));

  await assert.rejects(
    pool!.query("DELETE FROM messages WHERE room_id = $1 AND number = $2", [room.id, replyNumber]),
    (error: unknown) => (error as { code?: string }).code === "23514",
  );
  await assert.rejects(
    pool!.query(
      "UPDATE messages SET sender = 'changed' WHERE room_id = $1 AND number = $2",
      [room.id, rootNumber],
    ),
    (error: unknown) => (error as { code?: string }).code === "23514",
  );
  await assert.rejects(
    pool!.query(
      "UPDATE messages SET number = number + 1000 WHERE room_id = $1 AND number = $2",
      [room.id, Number(standalone.id.slice(4))],
    ),
    (error: unknown) => (error as { code?: string }).code === "23514",
  );

  const visibilityUpdate = await pool!.query(
    `UPDATE messages SET visibility = 'rental_visible'
      WHERE room_id = $1 AND number = $2 RETURNING number`,
    [room.id, replyNumber],
  );
  assert.equal(visibilityUpdate.rowCount, 1);
  await pool!.query("DELETE FROM rooms WHERE id = $1", [room.id]);
  const remaining = await pool!.query(
    `SELECT 1 FROM message_thread_summaries WHERE room_id = $1`,
    [room.id],
  );
  assert.equal(remaining.rowCount, 0, "room cascades remain allowed");
});

test("PG thread projection: read cursor stores reply position", runOptions, async () => {
  const room = await createProjectWithName!("parity_read_projection");
  const reader = await newReader();
  const otherReader = await newReader();
  const s = await seedRoom(room.id);

  await markMessageThreadRead!(room.id, s.rootA.id, reader, { message_id: s.replyA1.id });
  const cursor = await pool!.query<{
    last_read_message_number: number;
    last_read_reply_count: number;
  }>(
    `SELECT last_read_message_number, last_read_reply_count
       FROM message_thread_reads
      WHERE room_id = $1 AND thread_root_number = $2 AND account_id = $3`,
    [room.id, Number(s.rootA.id.slice(4)), reader],
  );
  assert.equal(cursor.rows[0]?.last_read_message_number, Number(s.replyA1.id.slice(4)));
  assert.equal(cursor.rows[0]?.last_read_reply_count, 1);

  await addMessage!(room.id, "Agent", "new unread reply", {
    source: "agent",
    reply_to_message_id: s.replyA2.id,
    thread_root_message_id: s.rootA.id,
  });
  const thread = await getMessageThread!(room.id, s.rootA.id, { account_id: reader });
  assert.equal(thread?.summary.reply_count, 3);
  assert.equal(thread?.summary.unread_count, 2);

  const overlays = await getMessageThreadReadOverlays!(
    room.id,
    [{ root_message_id: s.rootA.id, reply_count: 3 }],
    [reader, otherReader],
  );
  assert.deepEqual(overlays.get(reader)?.get(s.rootA.id), {
    last_read_message_id: s.replyA1.id,
    unread_count: 2,
    has_unread: true,
  });
  assert.deepEqual(overlays.get(otherReader)?.get(s.rootA.id), {
    last_read_message_id: null,
    unread_count: 3,
    has_unread: true,
  });

  // Simulate an older application instance that only advances the legacy
  // message-number cursor. The database trigger must still repair the new
  // reply-position projection during a rolling deploy.
  await pool!.query(
    `UPDATE message_thread_reads
        SET last_read_message_number = $1, read_at = NOW()
      WHERE room_id = $2 AND thread_root_number = $3 AND account_id = $4`,
    [Number(s.replyA2.id.slice(4)), room.id, Number(s.rootA.id.slice(4)), reader],
  );
  const repairedCursor = await pool!.query<{ last_read_reply_count: number }>(
    `SELECT last_read_reply_count
       FROM message_thread_reads
      WHERE room_id = $1 AND thread_root_number = $2 AND account_id = $3`,
    [room.id, Number(s.rootA.id.slice(4)), reader],
  );
  assert.equal(repairedCursor.rows[0]?.last_read_reply_count, 2);
});

test("PG thread projection: prompt-only cursors retain the preceding visible ordinal", runOptions, async () => {
  const room = await createProjectWithName!("parity_prompt_cursor");
  const root = await addMessage!(room.id, "Human", "root");
  const visible = await addMessage!(room.id, "Agent", "visible", {
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  const prompt = await addMessage!(room.id, "Agent prompt", "", {
    agent_prompt_kind: "auto",
    reply_to_message_id: visible.id,
    thread_root_message_id: root.id,
  });
  const steadyReader = await newReader();
  const backfillReader = await newReader();
  const rootNumber = Number(root.id.slice(4));
  const promptNumber = Number(prompt.id.slice(4));

  await pool!.query(
    `INSERT INTO message_thread_reads (
       room_id, thread_root_number, account_id, last_read_message_number, read_at
     ) VALUES ($1, $2, $3, $4, NOW())`,
    [room.id, rootNumber, steadyReader, promptNumber],
  );
  await pool!.query("ALTER TABLE message_thread_reads DISABLE TRIGGER message_thread_reads_position_before_write");
  try {
    await pool!.query(
      `INSERT INTO message_thread_reads (
         room_id, thread_root_number, account_id,
         last_read_message_number, last_read_reply_count, read_at
       ) VALUES ($1, $2, $3, $4, 0, NOW())`,
      [room.id, rootNumber, backfillReader, promptNumber],
    );
  } finally {
    await pool!.query("ALTER TABLE message_thread_reads ENABLE TRIGGER message_thread_reads_position_before_write");
  }
  await pool!.query(
    `UPDATE message_thread_projection_rollout
        SET watermarks_created = true, completed_at = NULL WHERE singleton`,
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
       read_account_cursor = '', reads_completed = false, completed_at = NULL`,
    [room.id, promptNumber],
  );
  await pool!.query("SELECT reconcile_message_thread_projection(10)");

  const cursors = await pool!.query<{ account_id: string; last_read_reply_count: number }>(
    `SELECT account_id, last_read_reply_count FROM message_thread_reads
      WHERE room_id = $1 AND thread_root_number = $2 ORDER BY account_id`,
    [room.id, rootNumber],
  );
  assert.deepEqual(cursors.rows.map((row) => row.last_read_reply_count), [1, 1]);
});

test("PG thread projection: prompt-only multi-sender routing stays materialized but hidden", runOptions, async () => {
  const room = await createProjectWithName!("parity_prompt_routing");
  const promptOwner = await newReader();
  const root = await addMessage!(room.id, "Human", "root", { source: "browser" });
  const visible = await addMessage!(room.id, "Visible agent", "visible", {
    source: "agent",
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  await addMessage!(room.id, "Prompt agent A", "", {
    source: "agent-a",
    agent_prompt_kind: "auto",
    reply_to_message_id: visible.id,
    thread_root_message_id: root.id,
  });
  await addMessage!(room.id, "Prompt agent B", "", {
    source: "agent-b",
    agent_prompt_kind: "auto",
    reply_to_message_id: visible.id,
    thread_root_message_id: root.id,
  });
  const supersededPrompt = await addMessage!(room.id, "Superseded agent", "", {
    source: "same-agent",
    agent_prompt_kind: "auto",
    reply_to_message_id: visible.id,
    thread_root_message_id: root.id,
    publisher_agent_key: "test/superseded",
    account_id: promptOwner,
  });
  await addMessage!(room.id, "Superseded agent", "", {
    source: "same-agent",
    agent_prompt_kind: "auto",
    reply_to_message_id: visible.id,
    thread_root_message_id: root.id,
    publisher_agent_key: "test/superseded",
    account_id: promptOwner,
  });

  const routing = await pool!.query<{ sender: string; message_count: number; routing_message_count: number }>(
    `SELECT sender, message_count, routing_message_count
       FROM message_thread_participants
      WHERE room_id = $1 AND thread_root_number = $2
      ORDER BY sender`,
    [room.id, Number(root.id.slice(4))],
  );
  assert.deepEqual(routing.rows.map((row) => row.sender), [
    "Human", "Prompt agent A", "Prompt agent B", "Superseded agent", "Visible agent",
  ]);
  assert.deepEqual(
    routing.rows.filter((row) => row.sender.startsWith("Prompt agent"))
      .map((row) => ({ visible: row.message_count, routing: row.routing_message_count })),
    [{ visible: 0, routing: 1 }, { visible: 0, routing: 1 }],
  );

  const thread = await getMessageThread!(room.id, root.id);
  assert.deepEqual(thread?.summary.participants.map((participant) => participant.sender), [
    "Visible agent", "Human",
  ]);
  const cleanup = await pool!.query<{
    messages: number;
    projected: number;
    routing_count: number;
    durable_count: number;
  }>(
    `SELECT
       (SELECT COUNT(*)::int FROM messages WHERE room_id = $1 AND number = $2) AS messages,
       (SELECT COUNT(*)::int FROM message_thread_projected_messages
         WHERE room_id = $1 AND message_number = $2) AS projected,
       (SELECT routing_message_count FROM message_thread_participants
         WHERE room_id = $1 AND thread_root_number = $3 AND sender = 'Superseded agent') AS routing_count,
       (SELECT message_count FROM message_thread_participant_agents
         WHERE room_id = $1 AND thread_root_number = $3
           AND agent_key = 'test/superseded') AS durable_count`,
    [room.id, Number(supersededPrompt.id.slice(4)), Number(root.id.slice(4))],
  );
  assert.deepEqual(cleanup.rows[0], {
    messages: 0,
    projected: 0,
    routing_count: 1,
    durable_count: 1,
  });
});

test("PG thread read overlay: extreme account skew stays one cursor query", runOptions, async () => {
  const room = await createProjectWithName!("parity_overlay_batch");
  const root = await addMessage!(room.id, "Human", "root");
  await addMessage!(room.id, "Agent", "reply", {
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  const accountIds = Array.from({ length: 10_000 }, (_, index) => `overlay_${index}`);

  let queryCount = 0;
  const originalQuery = pool!.query.bind(pool!);
  (pool as unknown as { query: unknown }).query = (...args: unknown[]) => {
    queryCount += 1;
    return (originalQuery as (...values: unknown[]) => unknown)(...args);
  };
  let overlays;
  try {
    overlays = await getMessageThreadReadOverlays!(
      room.id,
      [
        { root_message_id: root.id, reply_count: 1 },
        { root_message_id: root.id, reply_count: 7 },
      ],
      [...accountIds, accountIds[0]!],
    );
  } finally {
    (pool as unknown as { query: unknown }).query = originalQuery;
  }
  assert.equal(overlays.size, accountIds.length);
  assert.equal(queryCount, 1, "one thread and 10k subscribers should use one array-bound read");
  assert.deepEqual(overlays.get(accountIds.at(-1)!)?.get(root.id), {
    last_read_message_id: null,
    unread_count: 7,
    has_unread: true,
  });
  const reversed = await getMessageThreadReadOverlays!(
    room.id,
    [
      { root_message_id: root.id, reply_count: 7 },
      { root_message_id: root.id, reply_count: 1 },
    ],
    [accountIds[0]!],
  );
  assert.equal(reversed.get(accountIds[0]!)?.get(root.id)?.unread_count, 7);
  await assert.rejects(
    getMessageThreadReadOverlays!(
      room.id,
      [{ root_message_id: root.id, reply_count: 1 }],
      Array.from({ length: 100_001 }, (_, index) => `overflow_${index}`),
    ),
    /exceeds 100000 account\/thread pairs/,
  );
});

test("PG thread projection: repeated long-thread cursor writes use materialized ordinals", runOptions, async () => {
  const room = await createProjectWithName!("parity_long_read");
  const reader = await newReader();
  const root = await addMessage!(room.id, "Human", "root");
  let latest = root;
  for (let index = 0; index < 400; index += 1) {
    latest = await addMessage!(room.id, "Agent", `reply ${index}`, {
      reply_to_message_id: latest.id,
      thread_root_message_id: root.id,
    });
  }
  await markMessageThreadRead!(room.id, root.id, reader, { message_id: latest.id });
  const rootNumber = Number(root.id.slice(4));
  const latestNumber = Number(latest.id.slice(4));
  for (let index = 0; index < 50; index += 1) {
    await pool!.query(
      `UPDATE message_thread_reads
          SET last_read_message_number = $1, read_at = NOW()
        WHERE room_id = $2 AND thread_root_number = $3 AND account_id = $4`,
      [latestNumber, room.id, rootNumber, reader],
    );
  }
  const cursor = await pool!.query<{ last_read_reply_count: number }>(
    `SELECT last_read_reply_count FROM message_thread_reads
      WHERE room_id = $1 AND thread_root_number = $2 AND account_id = $3`,
    [room.id, rootNumber, reader],
  );
  assert.equal(cursor.rows[0]?.last_read_reply_count, 400);

  await addMessage!(room.id, "Agent", "one more", {
    reply_to_message_id: latest.id,
    thread_root_message_id: root.id,
  });
  const page = await getMessageThreads!(room.id, { account_id: reader });
  assert.equal(page.unread_thread_count, 1);
  assert.equal(page.threads[0]?.summary.unread_count, 1);
});

test("PG thread projection: a reply never fan-outs across reader cursors", runOptions, async () => {
  const room = await createProjectWithName!("parity_high_readers");
  const root = await addMessage!(room.id, "Human", "root");
  const reply = await addMessage!(room.id, "Agent", "reply", {
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  const rootNumber = Number(root.id.slice(4));
  const replyNumber = Number(reply.id.slice(4));
  const readerCount = 500;
  await pool!.query(
    `INSERT INTO accounts (id, provider, provider_user_id, login, created_at, updated_at)
     SELECT 'fanout_' || value, 'test', 'fanout_' || value, 'fanout_' || value, NOW(), NOW()
       FROM generate_series(1, $1) AS value`,
    [readerCount],
  );
  await pool!.query(
    `INSERT INTO message_thread_reads (
       room_id, thread_root_number, account_id, last_read_message_number, read_at
     )
     SELECT $1, $2, 'fanout_' || value, $3, NOW()
       FROM generate_series(1, $4) AS value`,
    [room.id, rootNumber, replyNumber, readerCount],
  );
  const before = await pool!.query<{ versions: string[] }>(
    `SELECT ARRAY_AGG(xmin::text ORDER BY account_id) AS versions
       FROM message_thread_reads
      WHERE room_id = $1 AND thread_root_number = $2`,
    [room.id, rootNumber],
  );
  assert.equal(before.rows[0]?.versions.length, readerCount);

  await addMessage!(room.id, "Agent", "invalidates all", {
    reply_to_message_id: reply.id,
    thread_root_message_id: root.id,
  });
  const after = await pool!.query<{ versions: string[] }>(
    `SELECT ARRAY_AGG(xmin::text ORDER BY account_id) AS versions
       FROM message_thread_reads
      WHERE room_id = $1 AND thread_root_number = $2`,
    [room.id, rootNumber],
  );
  assert.deepEqual(after.rows[0]?.versions, before.rows[0]?.versions);

  const sample = await getMessageThreads!(room.id, { account_id: "fanout_1" });
  assert.equal(sample.unread_thread_count, 1);
  assert.equal(sample.threads[0]?.summary.unread_count, 1);
});
