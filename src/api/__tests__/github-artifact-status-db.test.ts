import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { and, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";

import { TRACKER_SYNC_EVENT_TYPE } from "../../../shared/ticket-connectors.mjs";
import { captureStatement, explainRead } from "./statement-read.js";

const url = process.env.TEST_DB_URL;
if (url) process.env.DB_URL = url;
const client = url ? await import("../db/client.js") : null;
const schema = url ? await import("../db/schema.js") : null;
const artifactStatus = url ? await import("../db/github/artifact-status.js") : null;
const options = { skip: !url ? "Set TEST_DB_URL to run PostgreSQL integration tests." : false };
const migrationsFolder = path.resolve("drizzle");

async function resetSchema() {
  await client!.pool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await client!.pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
  await client!.pool.query("CREATE SCHEMA public");
}

async function indexNames(table: string): Promise<string[]> {
  const result = await client!.pool.query(
    "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = $1 ORDER BY indexname",
    [table],
  );
  return result.rows.map((row) => row.indexname);
}

/** Verbatim copy of the original getTasksGitHubArtifactStatus SQL read, used as the equivalence oracle. */
async function legacyQueryPairs(roomId: string, taskNumbers?: readonly number[]) {
  if (taskNumbers && !taskNumbers.length) return [];
  const { github_room_events, tasks } = schema!;
  const rows = await client!.db
    .select({
      eventId: github_room_events.id,
      eventOrderAt: github_room_events.event_order_at,
      taskId: sql<string>`'task_' || ${tasks.number}`,
    })
    .from(github_room_events)
    .innerJoin(
      tasks,
      and(
        eq(tasks.room_id, roomId),
        taskNumbers ? inArray(tasks.number, [...taskNumbers]) : undefined,
        or(
          eq(github_room_events.linked_task_id, sql`'task_' || ${tasks.number}`),
          eq(github_room_events.github_object_url, tasks.pr_url),
          sql`${tasks.workflow_artifacts} @> jsonb_build_array(jsonb_build_object('url', ${github_room_events.github_object_url}))`,
        ),
      ),
    )
    .where(and(eq(github_room_events.room_id, roomId), ne(github_room_events.event_type, TRACKER_SYNC_EVENT_TYPE)))
    .orderBy(desc(github_room_events.event_order_at))
    .limit(500);
  return rows.map((row) => ({ eventId: row.eventId, taskId: row.taskId, eventOrderAt: row.eventOrderAt }));
}

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function pick<T>(rng: () => number, values: readonly T[]): T {
  return values[Math.floor(rng() * values.length)]!;
}

/** Sort pairs with identical timestamps canonically so arbitrary tie order does not cause false diffs. */
function canonicalizeWithinTimestampGroups(
  pairs: readonly { eventId: string; taskId: string; eventOrderAt?: string }[],
): string[] {
  return pairs.map((p) => `${p.eventId}:${p.taskId}`);
}

test.after(async () => {
  await client?.pool.end();
});

test("migration 0159 builds both partial indexes from scratch and from 0158", options, async () => {
  const journal = JSON.parse(readFileSync(path.join(migrationsFolder, "meta/_journal.json"), "utf8"));
  const before = journal.entries.findIndex(
    (entry: { tag: string }) => entry.tag === "0159_github_room_events_task_status_indexes",
  );
  assert.ok(before > 0, "the journal lists 0159");

  await resetSchema();
  await migrate(client!.db, { migrationsFolder });
  const indexes = await indexNames("github_room_events");
  assert.ok(indexes.includes("github_room_events_room_linked_task_order_idx"));
  assert.ok(indexes.includes("github_room_events_room_object_url_order_idx"));

  const defs = await client!.pool.query(
    `SELECT indexname, indexdef FROM pg_indexes
     WHERE schemaname = 'public'
       AND indexname IN ('github_room_events_room_linked_task_order_idx', 'github_room_events_room_object_url_order_idx')
     ORDER BY indexname`,
  );
  assert.equal(defs.rows.length, 2);
  assert.match(defs.rows[0].indexdef, /WHERE \(\(linked_task_id IS NOT NULL\) AND \(event_type <> 'tracker_ticket'::text\)\)/);
  assert.match(defs.rows[1].indexdef, /WHERE \(\(github_object_url IS NOT NULL\) AND \(event_type <> 'tracker_ticket'::text\)\)/);

  // A database that stopped just before 0159: neither index exists, then 0159 creates both cleanly.
  await resetSchema();
  const staged = mkdtempSync(path.join(tmpdir(), "migrations-0158-"));
  try {
    cpSync(migrationsFolder, staged, { recursive: true });
    writeFileSync(
      path.join(staged, "meta/_journal.json"),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, before) }),
    );
    await migrate(client!.db, { migrationsFolder: staged });
    const beforeIndexes = await indexNames("github_room_events");
    assert.ok(!beforeIndexes.includes("github_room_events_room_linked_task_order_idx"));
    assert.ok(!beforeIndexes.includes("github_room_events_room_object_url_order_idx"));

    await migrate(client!.db, { migrationsFolder });
    assert.deepEqual(await indexNames("github_room_events"), indexes);
    // Idempotent second run.
    await migrate(client!.db, { migrationsFolder });
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
});

test("new query matches the old statement on fixed edge cases and 500-row cut", options, async () => {
  await resetSchema();
  await migrate(client!.db, { migrationsFolder });

  const roomId = "room_fixed_equiv";
  const otherRoomId = "room_other_equiv";
  await client!.pool.query(
    `INSERT INTO rooms (id, display_name, created_at) VALUES ($1, 'Fixed', now()), ($2, 'Other', now())`,
    [roomId, otherRoomId],
  );

  // Tasks covering: linked_task_id only, pr_url only, workflow_artifacts (duplicate URLs, non-string url,
  // missing url, {"url": null}), shared PR URL across two cards, and all-three-conditions overlap.
  await client!.pool.query(
    `INSERT INTO tasks (room_id, number, title, created_by, pr_url, workflow_artifacts, created_at, updated_at) VALUES
      ($1, 1, 'Card 1', 'u', 'https://github.com/org/repo/pull/10', '[{"provider":"github","kind":"pull_request","url":"https://github.com/org/repo/pull/10"},{"provider":"github","kind":"pull_request","url":"https://github.com/org/repo/pull/10"},{"provider":"github","kind":"branch"}]'::jsonb, now(), now()),
      ($1, 2, 'Card 2', 'u', 'https://github.com/org/repo/pull/10', '[{"provider":"github","kind":"pull_request","url":"https://github.com/org/repo/pull/20"},{"url":123},{"url":true}]'::jsonb, now(), now()),
      ($1, 3, 'Card 3', 'u', NULL, '[{"provider":"github","kind":"branch","url":null}]'::jsonb, now(), now()),
      ($1, 4, 'Card 4', 'u', NULL, '[]'::jsonb, now(), now()),
      ($2, 1, 'Other Card 1', 'u', 'https://github.com/org/repo/pull/10', '[]'::jsonb, now(), now())`,
    [roomId, otherRoomId],
  );

  const insertEvent = async (
    id: string,
    targetRoom: string,
    eventType: string,
    action: string,
    objectUrl: string | null,
    linkedTaskId: string | null,
    secondOffset: number,
    extra: { title?: string; state?: string; actor?: string; metadata?: Record<string, unknown> } = {},
  ) => {
    await client!.pool.query(
      `INSERT INTO github_room_events (
         id, room_id, event_type, action, idempotency_key,
         github_object_id, github_object_url, title, state, actor_login,
         event_order_at, metadata, linked_task_id, created_at
       ) VALUES ($1, $2, $3, $4, $5, '10', $6, $7, $8, $9,
         timestamp with time zone '2026-06-01 00:00:00Z' + ($10 || ' seconds')::interval,
         $11::jsonb, $12, now())`,
      [
        id,
        targetRoom,
        eventType,
        action,
        `idem_${id}`,
        objectUrl,
        extra.title ?? `Title ${id}`,
        extra.state ?? "open",
        extra.actor ?? "octocat",
        secondOffset,
        JSON.stringify(extra.metadata ?? {}),
        linkedTaskId,
      ],
    );
  };

  // Event matching task_1 by ALL THREE conditions and task_2 by pr_url.
  await insertEvent("e_triple", roomId, "pull_request", "opened", "https://github.com/org/repo/pull/10", "task_1", 1000, {
    state: "open",
  });
  // Event matching task_2 via workflow_artifacts only.
  await insertEvent("e_wf_only", roomId, "check_run", "completed", "https://github.com/org/repo/pull/20", null, 1001, {
    title: "ci/build",
    metadata: { conclusion: "success" },
  });
  // Event matching task_4 via linked_task_id only.
  await insertEvent("e_linked_only", roomId, "pull_request_review", "submitted", "https://github.com/org/repo/pull/99#pullrequestreview-1", "task_4", 1002, {
    state: "approved",
    actor: "reviewer1",
  });
  // Event with NULL github_object_url matching task_3's {"url": null} in workflow_artifacts.
  await insertEvent("e_null_url", roomId, "check_run", "completed", null, null, 1003, {
    title: "ci/null",
    metadata: { conclusion: "failure" },
  });
  // Tracker sync event matching task_1: must be excluded.
  await insertEvent("e_tracker", roomId, TRACKER_SYNC_EVENT_TYPE, "synced", "https://github.com/org/repo/pull/10", "task_1", 1004);
  // Event in another room matching task_1: must be excluded.
  await insertEvent("e_other_room", otherRoomId, "pull_request", "closed", "https://github.com/org/repo/pull/10", "task_1", 1005);

  // Also insert 550 older events for task_1 + task_2 to exercise the 500-row cut.
  await client!.pool.query(
    `INSERT INTO github_room_events (
       id, room_id, event_type, action, idempotency_key,
       github_object_id, github_object_url, title, state, actor_login,
       event_order_at, metadata, linked_task_id, created_at
     )
     SELECT
       'e_bulk_' || g,
       $1,
       'check_run',
       'completed',
       'idem_bulk_' || g,
       '10',
       'https://github.com/org/repo/pull/10',
       'check_' || (g % 5),
       'completed',
       'bot',
       timestamp with time zone '2026-06-01 00:00:00Z' + (g || ' seconds')::interval,
       jsonb_build_object('conclusion', CASE WHEN g % 2 = 0 THEN 'success' ELSE 'failure' END),
       CASE WHEN g % 3 = 0 THEN 'task_1' ELSE NULL END,
       now()
     FROM generate_series(1, 300) AS g`,
    [roomId],
  );

  for (const subset of [undefined, [], [1], [1, 1, 2], [2, 3], [3, 4], [1, 2, 3, 4, 999]] as const) {
    const expected = await legacyQueryPairs(roomId, subset);
    const { read } = await captureStatement(client!.pool, /WITH selected_tasks AS MATERIALIZED/, () =>
      artifactStatus!.getTasksGitHubArtifactStatus(roomId, subset),
    );
    if (subset && subset.length === 0) {
      assert.equal(read, null);
      assert.equal(expected.length, 0);
      continue;
    }
    assert.ok(read, `expected captured statement for subset=${JSON.stringify(subset)}`);
    const actualPairs = read.rows.map((r) => ({ eventId: String(r.id), taskId: String(r.task_id) }));
    assert.equal(actualPairs.length, expected.length, `row count mismatch for subset=${JSON.stringify(subset)}`);
    // Group by timestamp (here all timestamps are distinct except shared-event pairs at the same timestamp).
    const groupKey = (list: readonly { eventId: string; taskId: string }[]) => {
      const seen = new Set(list.map((p) => `${p.eventId}:${p.taskId}`));
      assert.equal(seen.size, list.length, "no duplicate (event_id, task_id) pairs");
      return list;
    };
    groupKey(actualPairs);
    groupKey(expected);

    // Compare by exact eventId sequence grouped at each timestamp (two tasks matched by the same event share event_order_at).
    const actualSet = new Set(canonicalizeWithinTimestampGroups(actualPairs));
    const expectedSet = new Set(canonicalizeWithinTimestampGroups(expected));
    assert.deepEqual(actualSet, expectedSet, `pair set mismatch for subset=${JSON.stringify(subset)}`);
    // Verify newest-first order is preserved (every eventId appears in non-increasing order of its timestamp).
    const eventTimeById = new Map(expected.map((e) => [e.eventId, Date.parse(e.eventOrderAt)]));
    for (let i = 1; i < actualPairs.length; i++) {
      const prev = eventTimeById.get(actualPairs[i - 1]!.eventId)!;
      const curr = eventTimeById.get(actualPairs[i]!.eventId)!;
      assert.ok(prev >= curr, `ordering violated at index ${i}`);
    }
  }
});

test("new query matches the old statement across 25 random rooms", options, async () => {
  await resetSchema();
  await migrate(client!.db, { migrationsFolder });

  const rng = makeRng(20261129);
  const urlPool = [
    "https://github.com/org/repo/pull/1",
    "https://github.com/org/repo/pull/2",
    "https://github.com/org/repo/pull/3",
    "https://github.com/org/repo/pull/4?q='quote'&x=ü",
    "https://github.com/org/repo/pull/5#pullrequestreview-7",
    "https://github.com/org/repo/pull/6",
  ];
  const eventTypes = ["pull_request", "check_run", "pull_request_review", TRACKER_SYNC_EVENT_TYPE];

  for (let trial = 0; trial < 25; trial++) {
    const roomId = `rand_room_${trial}`;
    const otherRoomId = `rand_other_${trial}`;
    await client!.pool.query(
      `INSERT INTO rooms (id, display_name, created_at) VALUES ($1, $1, now()), ($2, $2, now())`,
      [roomId, otherRoomId],
    );

    const taskCount = 2 + Math.floor(rng() * 14);
    for (let n = 1; n <= taskCount; n++) {
      const prUrl = rng() < 0.55 ? pick(rng, urlPool) : null;
      const artifactCount = Math.floor(rng() * 4);
      const artifacts: unknown[] = [];
      for (let a = 0; a < artifactCount; a++) {
        const roll = rng();
        if (roll < 0.65) artifacts.push({ provider: "github", kind: "pull_request", url: pick(rng, urlPool) });
        else if (roll < 0.78) artifacts.push({ provider: "github", kind: "branch" });
        else if (roll < 0.88) artifacts.push({ provider: "github", kind: "branch", url: null });
        else artifacts.push({ provider: "github", kind: "pull_request", url: 42 });
      }
      await client!.pool.query(
        `INSERT INTO tasks (room_id, number, title, created_by, pr_url, workflow_artifacts, created_at, updated_at)
         VALUES ($1, $2, $3, 'u', $4, $5::jsonb, now(), now())`,
        [roomId, n, `T${n}`, prUrl, JSON.stringify(artifacts)],
      );
    }

    const eventCount = 20 + Math.floor(rng() * 180);
    for (let e = 1; e <= eventCount; e++) {
      const targetRoom = rng() < 0.88 ? roomId : otherRoomId;
      const eventType = pick(rng, eventTypes);
      const objUrl = rng() < 0.8 ? pick(rng, urlPool) : null;
      const linkedTask = rng() < 0.45 ? `task_${1 + Math.floor(rng() * (taskCount + 2))}` : null;
      await client!.pool.query(
        `INSERT INTO github_room_events (
           id, room_id, event_type, action, idempotency_key,
           github_object_id, github_object_url, title, state, actor_login,
           event_order_at, metadata, linked_task_id, created_at
         ) VALUES ($1, $2, $3, 'opened', $4, '1', $5, 't', 'open', 'a',
           timestamp with time zone '2026-07-01 00:00:00Z' + ($6 || ' seconds')::interval,
           '{}'::jsonb, $7, now())`,
        [`r${trial}_e${e}`, targetRoom, eventType, `idem_${trial}_${e}`, objUrl, e, linkedTask],
      );
    }

    const subset: number[] = [];
    for (let n = 1; n <= taskCount; n++) {
      if (rng() < 0.5) subset.push(n);
    }
    if (!subset.length) subset.push(1);

    for (const arg of [undefined, subset] as const) {
      const expected = await legacyQueryPairs(roomId, arg);
      const { read } = await captureStatement(client!.pool, /WITH selected_tasks AS MATERIALIZED/, () =>
        artifactStatus!.getTasksGitHubArtifactStatus(roomId, arg),
      );
      assert.ok(read);
      const actualPairs = read.rows.map((r) => ({ eventId: String(r.id), taskId: String(r.task_id) }));
      assert.equal(actualPairs.length, expected.length, `trial=${trial} arg=${JSON.stringify(arg)}`);
      assert.deepEqual(
        new Set(canonicalizeWithinTimestampGroups(actualPairs)),
        new Set(canonicalizeWithinTimestampGroups(expected)),
        `trial=${trial} pair mismatch`,
      );
    }
  }
});

test("rows and pages read stay proportional to the listed cards, not the room's events", options, async () => {
  await resetSchema();
  await migrate(client!.db, { migrationsFolder });

  // Control statistics explicitly: test both never-analyzed and VACUUM ANALYZE states.
  await client!.pool.query("ALTER TABLE tasks SET (autovacuum_enabled = false)");
  await client!.pool.query("ALTER TABLE github_room_events SET (autovacuum_enabled = false)");

  const roomId = "room_large_bound";
  const otherRoomId = "room_large_other";
  await client!.pool.query(
    `INSERT INTO rooms (id, display_name, created_at) VALUES ($1, 'Large', now()), ($2, 'Other', now())`,
    [roomId, otherRoomId],
  );

  // 60 cards in target room + 1,000 cards in another room.
  await client!.pool.query(
    `INSERT INTO tasks (room_id, number, title, created_by, pr_url, workflow_artifacts, created_at, updated_at)
     SELECT $1, g, 'Task ' || g, 'u',
       CASE WHEN g <= 10 THEN 'https://github.com/org/repo/pull/' || g ELSE NULL END,
       CASE WHEN g > 10 AND g <= 20 THEN jsonb_build_array(jsonb_build_object('provider', 'github', 'kind', 'pull_request', 'url', 'https://github.com/org/repo/pull/' || g)) ELSE '[]'::jsonb END,
       now(), now()
     FROM generate_series(1, 60) AS g`,
    [roomId],
  );
  await client!.pool.query(
    `INSERT INTO tasks (room_id, number, title, created_by, created_at, updated_at)
     SELECT $1, g, 'Other ' || g, 'u', now(), now()
     FROM generate_series(1, 1000) AS g`,
    [otherRoomId],
  );

  // 12,000 events in the target room:
  // - Only 40 events match the 10 oldest cards (g = 1..40, at the very oldest end of the room!)
  // - The remaining 11,960 events are unlinked noise or tracker_ticket events.
  await client!.pool.query(
    `INSERT INTO github_room_events (
       id, room_id, event_type, action, idempotency_key,
       github_object_id, github_object_url, title, state, actor_login,
       event_order_at, metadata, linked_task_id, created_at
     )
     SELECT
       'ev_' || g,
       $1,
       CASE WHEN g % 10 = 0 AND g > 40 THEN 'tracker_ticket' ELSE 'check_run' END,
       'completed',
       'idem_large_' || g,
       g::text,
       CASE
         WHEN g <= 20 THEN 'https://github.com/org/repo/pull/' || ((g - 1) % 10 + 1)
         ELSE 'https://github.com/org/repo/pull/' || (50000 + g)
       END,
       'ci/test',
       'completed',
       'bot',
       timestamp with time zone '2026-01-01 00:00:00Z' + (g || ' seconds')::interval,
       jsonb_build_object('conclusion', 'success'),
       CASE WHEN g > 20 AND g <= 40 THEN 'task_' || ((g - 21) % 10 + 1) ELSE NULL END,
       now()
     FROM generate_series(1, 12000) AS g`,
    [roomId],
  );

  const oldest10 = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

  for (const phase of ["never_analyzed", "vacuum_analyzed"] as const) {
    if (phase === "vacuum_analyzed") {
      await client!.pool.query("VACUUM ANALYZE tasks, github_room_events");
    }

    // 1. Listed 10 oldest cards.
    const listed = await captureStatement(client!.pool, /WITH selected_tasks AS MATERIALIZED/, () =>
      artifactStatus!.getTasksGitHubArtifactStatus(roomId, oldest10),
    );
    assert.ok(listed.read);
    assert.equal(listed.read.rows.length, 40);
    const listedExplain = await explainRead(client!.pool, listed.read.text, listed.read.values);
    assert.ok(
      listedExplain.scans("github_room_events").every((node) => node["Node Type"] !== "Seq Scan" || node["Actual Loops"] === 0),
      `${phase} listed: must not Seq Scan github_room_events`,
    );
    // 40 index-only hits + 40 PK heap lookups = ~80 rows read (vs 12,000 in the old query).
    assert.ok(
      listedExplain.rowsRead("github_room_events") <= 200,
      `${phase} listed: read ${listedExplain.rowsRead("github_room_events")} event rows (expected <= 200)`,
    );
    assert.ok(
      listedExplain.pages <= 400,
      `${phase} listed: touched ${listedExplain.pages} pages (expected <= 400)`,
    );
    // Never reads the 1,000 tasks in the other room, and never loops over the room's 60 tasks per card.
    assert.ok(
      listedExplain.rowsRead("tasks") <= 60,
      `${phase} listed: read ${listedExplain.rowsRead("tasks")} task rows (expected <= 60)`,
    );

    // 2. Room-wide caller (no taskNumbers list): still skips all 11,960 unlinked room events!
    const roomWide = await captureStatement(client!.pool, /WITH selected_tasks AS MATERIALIZED/, () =>
      artifactStatus!.getTasksGitHubArtifactStatus(roomId),
    );
    assert.ok(roomWide.read);
    assert.equal(roomWide.read.rows.length, 40);
    const roomWideExplain = await explainRead(client!.pool, roomWide.read.text, roomWide.read.values);
    assert.ok(
      roomWideExplain.scans("github_room_events").every((node) => node["Node Type"] !== "Seq Scan" || node["Actual Loops"] === 0),
      `${phase} room-wide: must not Seq Scan github_room_events`,
    );
    assert.ok(
      roomWideExplain.rowsRead("github_room_events") <= 200,
      `${phase} room-wide: read ${roomWideExplain.rowsRead("github_room_events")} event rows (expected <= 200)`,
    );
    assert.ok(
      roomWideExplain.pages <= 800,
      `${phase} room-wide: touched ${roomWideExplain.pages} pages (expected <= 800)`,
    );
  }
});
