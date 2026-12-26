import assert from "node:assert/strict";
import test from "node:test";

import {
  accountAgentRoutingModule,
  attachReceiptAuthorityActivations,
  createProjectWithName,
  db,
  dbModule,
  type ExplainNode,
  flattenExplainPlan,
  getMessageById,
  newReader,
  pool,
  runOptions,
} from "./thread-inbox-db.fixture.js";

const registerAgentIdentity = dbModule?.registerAgentIdentity;

const getMessageAccountAgentRouting = accountAgentRoutingModule?.getMessageAccountAgentRouting;

test("PG legacy routing keeps multi-owner aliases in the global ambiguity set", runOptions, async () => {
  const room = await createProjectWithName!("parity_legacy_multi_owner_ambiguity");
  const ownerA = await newReader();
  const ownerB = await newReader();
  const validOwner = await newReader();
  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     ) VALUES
       ('legacy_pine_shared_a', $1, 'legacy_pine_shared_a_hash', 'worker', 'test', 'SharedPineA',
        'test/shared-pine', 'legacy-pine-a', 'Pine', $2, 'A', 'Codex', NOW(), NOW(), NOW()),
       ('legacy_pine_shared_b', $1, 'legacy_pine_shared_b_hash', 'worker', 'test', 'SharedPineB',
        'test/shared-pine', 'legacy-pine-b', 'Pine', $3, 'B', 'Cursor', NOW(), NOW(), NOW()),
       ('legacy_pine_valid', $1, 'legacy_pine_valid_hash', 'worker', 'test', 'ValidPine',
        'test/valid-pine', 'legacy-pine-valid', 'Pine', $4, 'C', 'Codex', NOW(), NOW(), NOW())`,
    [room.id, ownerA, ownerB, validOwner],
  );
  const mentionNumber = 1;
  await pool!.query(
    `INSERT INTO messages (
       room_id, number, sender, text, source, routing_snapshot_version, timestamp
     ) VALUES ($1, $2, 'Human', '@Pine inspect', 'browser', NULL, NOW())`,
    [room.id, mentionNumber],
  );
  await pool!.query(
    `UPDATE id_sequences SET value = GREATEST(value, $2) WHERE name = 'messages:' || $1`,
    [room.id, mentionNumber],
  );
  const message = await getMessageById!(room.id, `msg_${mentionNumber}`);
  const validIdentity = {
    actor_label: "ValidPine",
    agent_key: "test/valid-pine",
    agent_instance_id: "legacy-pine-valid",
    agent_session_id: "legacy_pine_valid",
    display_name: "Pine",
    session_kind: "worker",
  };
  const [activation] = await attachReceiptAuthorityActivations!(room.id, validIdentity, [message!]);
  assert.notEqual((activation as { activation?: { for_current_agent?: { decision?: string } } })
    .activation?.for_current_agent?.decision, "activate",
  "excluding an invalid multi-owner key must not manufacture a unique alias");
  const overlay = await getMessageById!(room.id, `msg_${mentionNumber}`, {
    account_id: validOwner,
    account_agent_routing: true,
  });
  assert.deepEqual(overlay?.account_agent_routing, {
    version: 1,
    authority: "legacy",
    recipient_agent_keys: [],
    recipient_agent_sessions: [],
    control_authorized: false,
  });
});

test("PG legacy desktop routing resolves 500 roots against 1,004 workers in constant indexed queries", runOptions, async () => {
  assert.ok(getMessageAccountAgentRouting);
  const room = await createProjectWithName!("parity_large_legacy_desktop_routing");
  const owner = await newReader();

  // Bulk SQL keeps this a query-shape regression instead of spending the test
  // budget in the public create route. The ordinary projection trigger still
  // materializes each visible reply exactly as it does for live writes.
  await pool!.query(
    `INSERT INTO messages (
       room_id, number, sender, text, source, routing_snapshot_version, timestamp
     )
     SELECT $1, value * 2 - 1, 'Legacy agent ' || value,
            'root ' || value, 'agent', NULL, NOW()
       FROM generate_series(1, 500) AS value`,
    [room.id],
  );
  await pool!.query(
    `INSERT INTO messages (
       room_id, number, reply_to_number, thread_root_number,
       sender, text, source, routing_snapshot_version, timestamp
     )
     SELECT $1, value * 2, value * 2 - 1, value * 2 - 1,
            'Human', 'legacy reply ' || value, 'browser', NULL, NOW()
       FROM generate_series(1, 500) AS value`,
    [room.id],
  );
  await pool!.query(
    `UPDATE id_sequences SET value = GREATEST(value, 1000)
      WHERE name = 'messages:' || $1`,
    [room.id],
  );
  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     )
     SELECT 'legacy_scale_' || value, $1, 'legacy_scale_hash_' || value,
            'worker', 'test', 'Legacy agent ' || value,
            'test/legacy-agent-' || value, 'legacy-scale-instance-' || value,
            'Legacy agent ' || value, $2, 'Owner', 'Codex', NOW(), NOW(), NOW()
       FROM generate_series(1, 1004) AS value`,
    [room.id, owner],
  );

  const messageRows = Array.from({ length: 500 }, (_, index) => ({
    number: (index + 1) * 2,
    thread_root_number: (index + 1) * 2 - 1,
    routing_snapshot_version: null,
    publisher_account_id: null,
  }));
  let executeCount = 0;
  const countedExecutor = {
    execute: ((query: Parameters<typeof db.execute>[0]) => {
      executeCount += 1;
      return db!.execute(query);
    }) as typeof db.execute,
    select: db!.select.bind(db),
  } as Parameters<NonNullable<typeof getMessageAccountAgentRouting>>[0];
  const startedAt = performance.now();
  const overlays = await getMessageAccountAgentRouting(
    countedExecutor,
    room.id,
    owner,
    messageRows,
  );
  const elapsedMs = performance.now() - startedAt;

  assert.ok(executeCount <= 6, "legacy dispatch must use fixed-size bounded root batches");
  assert.ok(elapsedMs < 5_000, `legacy overlay exceeded its 5s budget (${elapsedMs.toFixed(0)}ms)`);
  assert.equal(overlays.size, 500);
  for (let value = 1; value <= 500; value += 1) {
    assert.deepEqual(overlays.get(value * 2), {
      version: 1,
      authority: "legacy",
      recipient_agent_keys: [`test/legacy-agent-${value}`],
      recipient_agent_sessions: [{
        agent_key: `test/legacy-agent-${value}`,
        agent_session_id: `legacy_scale_${value}`,
        activation_reason: "thread_participant",
      }],
      control_authorized: false,
    });
  }

  const aliasPlan = await pool!.query<{ "QUERY PLAN": Array<{ Plan: ExplainNode }> }>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
     WITH active_alias AS (
       SELECT normalize_message_thread_routing_alias('Legacy agent ' || value, false) AS alias_text
         FROM generate_series(1, 1004) AS value
     )
     SELECT matched.thread_root_number
       FROM active_alias
       CROSS JOIN LATERAL (
         SELECT candidate.thread_root_number
           FROM message_thread_participant_aliases AS candidate
          WHERE candidate.room_id = $1
            AND candidate.alias_hash = MD5(active_alias.alias_text)
            AND candidate.alias_text = active_alias.alias_text
            AND candidate.thread_root_number <= 999
          OFFSET 0
       ) AS matched`,
    [room.id],
  );
  const aliasNodes = flattenExplainPlan(aliasPlan.rows[0]!["QUERY PLAN"][0]!.Plan)
    .filter((node) => node["Relation Name"] === "message_thread_participant_aliases");
  assert.ok(aliasNodes.length > 0);
  assert.equal(
    aliasNodes.some((node) => String((node as Record<string, unknown>)["Node Type"]).includes("Seq Scan")),
    false,
    "the account overlay shape must drive fixed-width routing-alias index probes",
  );
});

test("PG legacy desktop routing slices unrelated accounts before its bounded member result", runOptions, async () => {
  assert.ok(getMessageAccountAgentRouting);
  const room = await createProjectWithName!("parity_cross_account_legacy_member_bound");
  const globalOwner = await newReader();
  const unrelatedOwner = await newReader();

  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     )
     SELECT 'cross_account_member_' || worker, $1, 'cross_account_hash_' || worker,
            'worker', 'test', 'Cross account agent ' || worker,
            'test/cross-account-' || worker, 'cross-account-instance-' || worker,
            'Cross account agent ' || worker, $2, 'Other owner', 'Codex', NOW(), NOW(), NOW()
       FROM generate_series(1, 201) AS worker`,
    [room.id, globalOwner],
  );
  await pool!.query(
    `INSERT INTO messages (
       room_id, number, sender, text, source, routing_snapshot_version, timestamp
     )
     SELECT $1, root, 'Human', 'legacy root ' || root, 'browser', NULL, NOW()
       FROM generate_series(1, 500) AS root`,
    [room.id],
  );
  await pool!.query(
    `UPDATE id_sequences SET value = GREATEST(value, 500)
      WHERE name = 'messages:' || $1`,
    [room.id],
  );
  await pool!.query(
    `INSERT INTO message_thread_participants (
       room_id, thread_root_number, participant_number, identity_hash,
       sender, source, message_count, latest_message_number, routing_message_count
     )
     SELECT $1, root, worker,
            MD5('Cross account agent ' || worker),
            'Cross account agent ' || worker, 'agent', 0, NULL, 1
       FROM generate_series(1, 500) AS root
       CROSS JOIN generate_series(1, 201) AS worker`,
    [room.id],
  );
  await pool!.query(
    `INSERT INTO message_thread_participant_aliases (
       room_id, thread_root_number, participant_number, alias_number,
       alias_hash, alias_text, is_full
     )
     SELECT $1, root, worker, 1,
            MD5(normalize_message_thread_routing_alias('Cross account agent ' || worker, false)),
            normalize_message_thread_routing_alias('Cross account agent ' || worker, false),
            true
       FROM generate_series(1, 500) AS root
       CROSS JOIN generate_series(1, 201) AS worker`,
    [room.id],
  );

  const messageRows = Array.from({ length: 500 }, (_, index) => ({
    number: index + 1,
    thread_root_number: index + 1,
    routing_snapshot_version: null,
    publisher_account_id: null,
  }));
  let executeCount = 0;
  const countedExecutor = {
    execute: ((query: Parameters<typeof db.execute>[0]) => {
      executeCount += 1;
      return db!.execute(query);
    }) as typeof db.execute,
    select: db!.select.bind(db),
  } as Parameters<NonNullable<typeof getMessageAccountAgentRouting>>[0];
  const startedAt = performance.now();
  const overlays = await getMessageAccountAgentRouting(
    countedExecutor,
    room.id,
    unrelatedOwner,
    messageRows,
  );
  const elapsedMs = performance.now() - startedAt;

  assert.ok(executeCount <= 2, `account slicing rescanned the active population (${executeCount} queries)`);
  assert.ok(elapsedMs < 750, `cross-account legacy slicing rebuilt foreign results (${elapsedMs.toFixed(0)}ms)`);
  assert.equal(overlays.size, 500);
  for (const routing of overlays.values()) {
    assert.deepEqual(routing, {
      version: 1,
      authority: "legacy",
      recipient_agent_keys: [],
      recipient_agent_sessions: [],
      control_authorized: false,
    });
  }
});

test("PG agent identities enforce the desktop routing key equivalence contract", runOptions, async () => {
  const owner = await newReader();
  const otherOwner = await newReader();
  const created = await registerAgentIdentity!({
    owner_account_id: owner,
    owner_login: "CaseOwner",
    owner_label: "Case Owner",
    name: "OakWorker",
    display_name: "Oak",
  });
  const reused = await registerAgentIdentity!({
    owner_account_id: owner,
    owner_login: "caseowner",
    owner_label: "Case Owner",
    name: "oakworker",
    display_name: "Oak renamed",
  });
  assert.equal(reused.id, created.id);
  assert.equal(reused.canonical_key, created.canonical_key);
  await assert.rejects(
    registerAgentIdentity!({
      owner_account_id: otherOwner,
      owner_login: "caseowner",
      owner_label: "Other Owner",
      name: "oakworker",
      display_name: "Collision",
    }),
    /conflicts with an existing owner identity/,
  );
  const count = await pool!.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
       FROM agents
      WHERE normalize_message_thread_routing_alias(canonical_key, true)
          = normalize_message_thread_routing_alias($1, true)`,
    [created.canonical_key],
  );
  assert.equal(count.rows[0]?.count, "1");

  const concurrentOwner = await newReader();
  const [concurrentUpper, concurrentLower] = await Promise.all([
    registerAgentIdentity!({
      owner_account_id: concurrentOwner,
      owner_login: "RaceOwner",
      owner_label: "Race Owner",
      name: "MapleWorker",
      display_name: "Maple upper",
    }),
    registerAgentIdentity!({
      owner_account_id: concurrentOwner,
      owner_login: "raceowner",
      owner_label: "Race Owner",
      name: "mapleworker",
      display_name: "Maple lower",
    }),
  ]);
  assert.equal(
    concurrentUpper.id,
    concurrentLower.id,
    "concurrent routing-equivalent registrations converge on one durable identity",
  );
  const concurrentCount = await pool!.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
       FROM agents
      WHERE normalize_message_thread_routing_alias(canonical_key, true)
          = normalize_message_thread_routing_alias($1, true)`,
    [concurrentUpper.canonical_key],
  );
  assert.equal(concurrentCount.rows[0]?.count, "1");
});
