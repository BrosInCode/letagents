// Thread-inbox parity suite — Postgres engine (Phase B / PR 4, part 2).
//
// This is the Postgres half of the parity safety net. It asserts the SAME
// golden expectations as the desktop-SQLite spec
// (apps/desktop/electron/__tests__/thread-inbox-parity-sqlite.test.ts), so the
// two engines are provably in parity and the PR-5 SQL-aggregate rewrite of
// getMessageThreads can be proven behaviour-preserving.
//
// KEEP IN SYNC with thread-inbox-parity-sqlite.test.ts: the scenarios and
// expected values below are the shared contract. If you change one engine's
// expectations, change the other (or the parity guarantee is void).

import assert from "node:assert/strict";
import test from "node:test";

import {
  addMessage,
  createProjectWithName,
  type ExplainNode,
  flattenExplainPlan,
  getMessageById,
  getMessageThread,
  getMessageThreads,
  markMessageThreadRead,
  newReader,
  pool,
  runOptions,
  seedRoom,
} from "./thread-inbox-db.fixture.js";

test("PG thread inbox: ordering, reply counts, prompt-only exclusion, unread count", runOptions, async () => {
  const room = await createProjectWithName!("parity_all");
  const reader = await newReader();
  const s = await seedRoom(room.id);

  const page = await getMessageThreads!(room.id, { account_id: reader });

  assert.deepEqual(page.threads.map((t) => t.root.id), [s.rootB.id, s.rootA.id]);
  assert.equal(page.has_more, false);

  const byRoot = new Map(page.threads.map((t) => [t.root.id, t.summary]));
  assert.equal(byRoot.get(s.rootA.id)?.reply_count, 2);
  assert.equal(byRoot.get(s.rootB.id)?.reply_count, 1);
  assert.equal(byRoot.get(s.rootA.id)?.unread_count, 2);
  assert.equal(byRoot.get(s.rootB.id)?.unread_count, 1);
  assert.equal(page.unread_thread_count, 2);
});

test("PG thread inbox: reader-scoped unread at none / partial / latest", runOptions, async () => {
  const room = await createProjectWithName!("parity_reads");
  const reader = await newReader();
  const s = await seedRoom(room.id);

  let thread = await getMessageThread!(room.id, s.rootA.id, { account_id: reader });
  assert.equal(thread?.summary.unread_count, 2);
  assert.equal(thread?.summary.last_read_message_id, null);

  await markMessageThreadRead!(room.id, s.rootA.id, reader, { message_id: s.replyA1.id });
  thread = await getMessageThread!(room.id, s.rootA.id, { account_id: reader });
  assert.equal(thread?.summary.unread_count, 1);
  assert.equal(thread?.summary.last_read_message_id, s.replyA1.id);

  await markMessageThreadRead!(room.id, s.rootA.id, reader, { message_id: s.replyA2.id });
  thread = await getMessageThread!(room.id, s.rootA.id, { account_id: reader });
  assert.equal(thread?.summary.unread_count, 0);
  assert.equal(thread?.summary.has_unread, false);

  // A different reader is unaffected (reads are per-account).
  const other = await newReader();
  const otherThread = await getMessageThread!(room.id, s.rootA.id, { account_id: other });
  assert.equal(otherThread?.summary.unread_count, 2);
});

test("PG thread inbox: unread filter and global-vs-page unread_thread_count", runOptions, async () => {
  const room = await createProjectWithName!("parity_filter");
  const reader = await newReader();
  const s = await seedRoom(room.id);

  await markMessageThreadRead!(room.id, s.rootB.id, reader, { message_id: s.replyB1.id });

  const unread = await getMessageThreads!(room.id, { filter: "unread", account_id: reader });
  assert.deepEqual(unread.threads.map((t) => t.root.id), [s.rootA.id]);
  assert.equal(unread.unread_thread_count, 1);

  const all = await getMessageThreads!(room.id, { filter: "all", account_id: reader });
  assert.deepEqual(all.threads.map((t) => t.root.id), [s.rootB.id, s.rootA.id]);
  assert.equal(all.unread_thread_count, 1);
});

test("PG thread inbox: root-only read cursors cannot hide never-read threads", runOptions, async () => {
  const room = await createProjectWithName!("parity_sparse_unread_cursor");
  const reader = await newReader();
  const rootOnly = await addMessage!(room.id, "Human", "root only");
  await markMessageThreadRead!(room.id, rootOnly.id, reader);

  const unreadRoot = await addMessage!(room.id, "Human", "unread root");
  await addMessage!(room.id, "Agent", "unread reply", {
    reply_to_message_id: unreadRoot.id,
    thread_root_message_id: unreadRoot.id,
  });
  const unread = await getMessageThreads!(room.id, { filter: "unread", account_id: reader });
  assert.equal(unread.unread_thread_count, 1);
  assert.deepEqual(unread.threads.map((thread) => thread.root.id), [unreadRoot.id]);
});

test("PG thread inbox: prompt-only (auto/empty) replies are excluded from thread aggregation", runOptions, async () => {
  const room = await createProjectWithName!("parity_promptonly_reply");
  const reader = await newReader();
  const rootC = await addMessage!(room.id, "Human", "root C", { source: "browser" });
  const visibleReply = await addMessage!(room.id, "Agent", "real reply", {
    source: "agent", reply_to_message_id: rootC.id, thread_root_message_id: rootC.id,
  });
  await addMessage!(room.id, "Agent", "", {
    source: "agent", agent_prompt_kind: "auto",
    reply_to_message_id: visibleReply.id, thread_root_message_id: rootC.id,
  });

  const thread = await getMessageThread!(room.id, rootC.id, { account_id: reader });
  assert.equal(thread?.summary.reply_count, 1);
  assert.equal(thread?.summary.latest_reply?.id, visibleReply.id);
  assert.equal(thread?.summary.unread_count, 1);

  const rootD = await addMessage!(room.id, "Human", "root D", { source: "browser" });
  const firstPromptOnlyReply = await addMessage!(room.id, "Prompt-only agent", "", {
    source: "agent", agent_prompt_kind: "auto",
    reply_to_message_id: rootD.id, thread_root_message_id: rootD.id,
  });
  assert.deepEqual(firstPromptOnlyReply.thread, {
    root_message_id: rootD.id,
    reply_count: 0,
    unread_count: 0,
    has_unread: false,
    latest_reply: null,
    participants: [{
      sender: "Human",
      source: "browser",
      message_count: 1,
      latest_message_id: rootD.id,
    }],
    participant_count: 1,
    participants_truncated: false,
    last_read_message_id: null,
  });
  const fetchedPromptOnlyReply = await getMessageById!(room.id, firstPromptOnlyReply.id, {
    include_prompt_only: true,
    account_id: reader,
  });
  assert.deepEqual(fetchedPromptOnlyReply?.thread, firstPromptOnlyReply.thread);

  const topLevelPrompt = await addMessage!(room.id, "Different prompt agent", "", {
    source: "agent", agent_prompt_kind: "auto",
  });
  assert.equal(topLevelPrompt.thread, null, "top-level prompt rows must not synthesize a thread");
  const page = await getMessageThreads!(room.id, { account_id: reader });
  assert.deepEqual(page.threads.map((t) => t.root.id), [rootC.id]);
});

test("PG thread projection: visible child cannot expose a prompt-only root", runOptions, async () => {
  const room = await createProjectWithName!("parity_prompt_root");
  await pool!.query(
    `INSERT INTO messages (
       room_id, number, sender, text, agent_prompt_kind, routing_snapshot_version, timestamp
     ) VALUES ($1, 1, 'Prompt root', '', 'auto', 1, NOW())`,
    [room.id],
  );
  await pool!.query(
    `INSERT INTO messages (
       room_id, number, reply_to_number, thread_root_number,
       sender, text, routing_snapshot_version, timestamp
     ) VALUES ($1, 2, 1, 1, 'Visible child', 'must remain hidden', 1, NOW())`,
    [room.id],
  );
  const projection = await pool!.query<{ summaries: number; visible_participants: number }>(
    `SELECT
       (SELECT COUNT(*)::int FROM message_thread_summaries WHERE room_id = $1) AS summaries,
       (SELECT COUNT(*)::int FROM message_thread_participants
         WHERE room_id = $1 AND message_count > 0) AS visible_participants`,
    [room.id],
  );
  assert.deepEqual(projection.rows[0], { summaries: 0, visible_participants: 0 });
  assert.deepEqual((await getMessageThreads!(room.id)).threads, []);
});

test("PG thread inbox: participant aggregation (dedup, counts, latest-first)", runOptions, async () => {
  const room = await createProjectWithName!("parity_participants");
  const reader = await newReader();
  const s = await seedRoom(room.id);

  const thread = await getMessageThread!(room.id, s.rootA.id, { account_id: reader });
  const participants = thread?.summary.participants ?? [];
  assert.deepEqual(
    participants.map((p) => ({ sender: p.sender, source: p.source, count: p.message_count })),
    [
      { sender: "Agent", source: "agent", count: 2 },
      { sender: "Human", source: "browser", count: 1 },
    ],
  );
  assert.equal(participants[0]?.latest_message_id, s.replyA2.id);
  assert.equal(participants[1]?.latest_message_id, s.rootA.id);
});

test("PG thread inbox: high-cardinality participants are explicitly capped newest-first", runOptions, async () => {
  const room = await createProjectWithName!("parity_participant_cap");
  const root = await addMessage!(room.id, "Root sender", "root", { source: "browser" });
  let previous = root;
  for (let index = 0; index < 75; index += 1) {
    previous = await addMessage!(room.id, `Agent ${index}`, `reply ${index}`, {
      source: `agent-${index}`,
      reply_to_message_id: previous.id,
      thread_root_message_id: root.id,
    });
  }

  const thread = await getMessageThread!(room.id, root.id);
  assert.equal(thread?.summary.participant_count, 76);
  assert.equal(thread?.summary.participants.length, 50);
  assert.equal(thread?.summary.participants_truncated, true);
  assert.equal(thread?.summary.participants[0]?.sender, "Agent 74");
  assert.equal(thread?.summary.participants.at(-1)?.sender, "Agent 25");
});

test("PG thread inbox: a reply id resolves to its thread root for read + fetch", runOptions, async () => {
  const room = await createProjectWithName!("parity_root_resolution");
  const reader = await newReader();
  const s = await seedRoom(room.id);

  const viaReply = await getMessageThread!(room.id, s.replyA1.id, { account_id: reader });
  assert.equal(viaReply?.root.id, s.rootA.id);
  assert.equal(viaReply?.summary.reply_count, 2);

  await markMessageThreadRead!(room.id, s.replyA1.id, reader, { message_id: s.replyA2.id });
  const afterRead = await getMessageThread!(room.id, s.rootA.id, { account_id: reader });
  assert.equal(afterRead?.summary.unread_count, 0);
});

test("PG thread inbox: cursor pagination across a page boundary", runOptions, async () => {
  const room = await createProjectWithName!("parity_cursor");
  const reader = await newReader();
  const s = await seedRoom(room.id);

  const first = await getMessageThreads!(room.id, { limit: 1, account_id: reader });
  assert.deepEqual(first.threads.map((t) => t.root.id), [s.rootB.id]);
  assert.equal(first.has_more, true);

  const cursor = first.threads[0]?.summary.latest_reply?.id ?? null;
  assert.ok(cursor, "expected a latest_reply cursor");
  const second = await getMessageThreads!(room.id, { limit: 1, before: cursor!, account_id: reader });
  assert.deepEqual(second.threads.map((t) => t.root.id), [s.rootA.id]);
  assert.equal(second.has_more, false);
});

// Perf/scale contract: a bounded page remains a fixed query count even as the
// room grows because summaries and participants are incrementally projected.
test("PG thread inbox: bounded page over a ~2,000-message room", runOptions, async () => {
  const room = await createProjectWithName!("parity_perf");
  const reader = await newReader();

  const threadCount = 200;
  const repliesPerThread = 9; // 200 * (1 root + 9 replies) = 2,000 messages
  for (let t = 0; t < threadCount; t += 1) {
    const root = await addMessage!(room.id, "Human", `root ${t}`, { source: "browser" });
    let prev = root.id;
    for (let r = 0; r < repliesPerThread; r += 1) {
      const reply = await addMessage!(room.id, "Agent", `reply ${t}.${r}`, {
        source: "agent", reply_to_message_id: prev, thread_root_message_id: root.id,
      });
      prev = reply.id;
    }
  }

  // Grow thread cardinality cheaply so the planner selects the production
  // keyset index and the deep-page row bound is measurable. These inserts use
  // the same database trigger as application writes.
  const baseMessageCount = threadCount * (repliesPerThread + 1);
  const bulkThreads = 1_800;
  await pool!.query(
    `INSERT INTO messages (room_id, number, sender, text, routing_snapshot_version, timestamp)
     SELECT $1, $2 + value * 2, 'Human', 'bulk root ' || value, 1, NOW()
       FROM generate_series(0, $3 - 1) AS value`,
    [room.id, baseMessageCount + 1, bulkThreads],
  );
  await pool!.query(
    `INSERT INTO messages (
       room_id, number, reply_to_number, thread_root_number,
       sender, text, routing_snapshot_version, timestamp
     )
     SELECT $1, $2 + value * 2, $2 - 1 + value * 2, $2 - 1 + value * 2,
            'Agent', 'bulk reply ' || value, 1, NOW()
       FROM generate_series(0, $3 - 1) AS value`,
    [room.id, baseMessageCount + 2, bulkThreads],
  );
  await pool!.query("ANALYZE message_thread_summaries, message_thread_reads");
  const projectedThreadCount = threadCount + bulkThreads;

  const limit = 50;
  let queryCount = 0;
  const originalQuery = pool!.query.bind(pool!);
  (pool as unknown as { query: unknown }).query = (...args: unknown[]) => {
    queryCount += 1;
    return (originalQuery as (...a: unknown[]) => unknown)(...args);
  };
  const startedAt = Date.now();
  let page;
  try {
    page = await getMessageThreads!(room.id, { limit, account_id: reader });
  } finally {
    (pool as unknown as { query: unknown }).query = originalQuery;
  }
  const elapsedMs = Date.now() - startedAt;

  // The returned page must be bounded to the requested limit regardless of room size.
  assert.equal(page.threads.length, limit);
  assert.equal(page.has_more, true);
  assert.equal(page.unread_thread_count, projectedThreadCount);
  // One of these reads the page's reactions; like the rest it does not grow with the room.
  assert.ok(queryCount > 0 && queryCount <= 6, `expected at most 6 bounded queries, got ${queryCount}`);

  const deepCursor = await pool!.query<{ latest_reply_number: number }>(
    `SELECT latest_reply_number
       FROM message_thread_summaries
      WHERE room_id = $1
      ORDER BY latest_reply_number DESC
      OFFSET 1000 LIMIT 1`,
    [room.id],
  );
  const cursorNumber = deepCursor.rows[0]!.latest_reply_number;
  const deepPage = await getMessageThreads!(room.id, {
    limit,
    before: `msg_${cursorNumber}`,
    account_id: reader,
  });
  assert.equal(deepPage.threads.length, 50);

  const explained = await pool!.query<{ "QUERY PLAN": Array<{ Plan: ExplainNode }> }>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
     SELECT summary.thread_root_number, summary.reply_count, summary.latest_reply_number,
            thread_read.last_read_message_number, thread_read.last_read_reply_count
       FROM message_thread_summaries AS summary
       LEFT JOIN message_thread_reads AS thread_read
         ON thread_read.room_id = summary.room_id
        AND thread_read.thread_root_number = summary.thread_root_number
        AND thread_read.account_id = $2
      WHERE summary.room_id = $1 AND summary.latest_reply_number < $3
      ORDER BY summary.latest_reply_number DESC
      LIMIT 51`,
    [room.id, reader, cursorNumber],
  );
  const pageNodes = flattenExplainPlan(explained.rows[0]!["QUERY PLAN"][0]!.Plan);
  assert.equal(
    pageNodes.some((node) => node["Relation Name"] === "messages"),
    false,
    "page-key query must not hydrate messages before LIMIT",
  );
  const summaryNode = pageNodes.find((node) => node["Relation Name"] === "message_thread_summaries");
  assert.ok(
    (summaryNode?.["Actual Rows"] ?? Number.POSITIVE_INFINITY) <= 51,
    `deep page summary scan should stay row-bounded: ${JSON.stringify(summaryNode)}`,
  );

  await pool!.query(
    `INSERT INTO message_thread_reads (
       room_id, thread_root_number, account_id, last_read_message_number, read_at
     )
     SELECT summary.room_id, summary.thread_root_number, $2,
            summary.latest_reply_number, NOW()
       FROM message_thread_summaries AS summary
      WHERE summary.room_id = $1
     ON CONFLICT (room_id, thread_root_number, account_id) DO UPDATE SET
       last_read_message_number = EXCLUDED.last_read_message_number,
       read_at = EXCLUDED.read_at`,
    [room.id, reader],
  );
  let allReadQueryCount = 0;
  (pool as unknown as { query: unknown }).query = (...args: unknown[]) => {
    allReadQueryCount += 1;
    return (originalQuery as (...values: unknown[]) => unknown)(...args);
  };
  let allRead;
  try {
    allRead = await getMessageThreads!(room.id, { filter: "unread", account_id: reader });
  } finally {
    (pool as unknown as { query: unknown }).query = originalQuery;
  }
  assert.equal(allRead.threads.length, 0);
  assert.equal(allReadQueryCount, 1, "all-read inbox should stop after the compact aggregate");

  const oldest = await pool!.query<{ thread_root_number: number }>(
    `SELECT thread_root_number FROM message_thread_summaries
      WHERE room_id = $1 ORDER BY latest_reply_number ASC LIMIT 1`,
    [room.id],
  );
  await pool!.query(
    `UPDATE message_thread_reads
        SET last_read_message_number = thread_root_number, read_at = NOW()
      WHERE room_id = $1 AND account_id = $2 AND thread_root_number = $3`,
    [room.id, reader, oldest.rows[0]!.thread_root_number],
  );
  const sparseUnread = await getMessageThreads!(room.id, { filter: "unread", account_id: reader });
  assert.equal(sparseUnread.unread_thread_count, 1);
  assert.deepEqual(
    sparseUnread.threads.map((thread) => Number(thread.root.id.slice(4))),
    [oldest.rows[0]!.thread_root_number],
  );

  const statsExplain = await pool!.query<{ "QUERY PLAN": Array<{ Plan: ExplainNode }> }>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
     SELECT room_stats.thread_count,
            account_stats.read_thread_count,
            account_stats.fully_read_thread_count
       FROM message_room_thread_stats AS room_stats
       LEFT JOIN message_account_thread_read_stats AS account_stats
         ON account_stats.room_id = room_stats.room_id
        AND account_stats.account_id = $2
      WHERE room_stats.room_id = $1`,
    [room.id, reader],
  );
  const statsNodes = flattenExplainPlan(statsExplain.rows[0]!["QUERY PLAN"][0]!.Plan);
  assert.equal(statsNodes.some((node) => node["Relation Name"] === "messages"), false);
  assert.equal(
    statsNodes.some((node) => node["Relation Name"] === "message_thread_reads"),
    false,
    "a warm unread aggregate lookup never scans account cursor history",
  );
  // eslint-disable-next-line no-console
  console.log(`[perf] getMessageThreads over ${baseMessageCount + bulkThreads * 2} messages / ${projectedThreadCount} threads: ${elapsedMs}ms, ${queryCount} pool queries; deep summary rows=${summaryNode?.["Actual Rows"]}`);
});
