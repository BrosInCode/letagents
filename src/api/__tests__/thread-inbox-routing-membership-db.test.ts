import assert from "node:assert/strict";
import test from "node:test";

import { decideAgentMessageActivation } from "../../shared/activation-routing.js";

import {
  addMessage,
  attachReceiptAuthorityActivations,
  createProjectWithName,
  db,
  type ExplainNode,
  flattenExplainPlan,
  getGlobalMessageThreadRoutingMembers,
  getMessageById,
  getMessages,
  newReader,
  pool,
  runOptions,
} from "./thread-inbox-db.fixture.js";

test("PG thread routing: high-cardinality membership stays indexed beyond the display cap", runOptions, async () => {
  const room = await createProjectWithName!("parity_routing_membership");
  const ownerAccount = await newReader();
  const oldActor = "Old agent | Test owner | Codex";
  const promptActor = "Prompt agent | Test owner | Codex";
  const root = await addMessage!(room.id, oldActor, "root", { source: "agent" });
  let previous = root;
  for (let index = 0; index < 120; index += 1) {
    previous = await addMessage!(room.id, `Agent ${index}`, `reply ${index}`, {
      source: "agent",
      reply_to_message_id: previous.id,
      thread_root_message_id: root.id,
    });
  }
  await addMessage!(room.id, promptActor, "", {
    source: "agent",
    agent_prompt_kind: "auto",
    reply_to_message_id: previous.id,
    thread_root_message_id: root.id,
  });
  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     ) VALUES
       ('routing_old', $1, 'routing_old_hash', 'worker', 'test', $2,
        'test/old-agent', 'routing-old-instance', 'Old agent', $4,
        'Test owner', 'Codex', NOW(), NOW(), NOW()),
       ('routing_prompt', $1, 'routing_prompt_hash', 'worker', 'test', $3,
        'test/prompt-agent', 'routing-prompt-instance', 'Prompt agent', $4,
        'Test owner', 'Codex', NOW(), NOW(), NOW())`,
    [room.id, oldActor, promptActor, ownerAccount],
  );
  await pool!.query(
    `WITH participant AS (
       SELECT room_id, thread_root_number, participant_number, sender
         FROM message_thread_participants
        WHERE room_id = $1 AND thread_root_number = $2
          AND sender <> 'Agent 0'
     )
     INSERT INTO message_thread_participant_agents (
       room_id, thread_root_number, participant_number, agent_number,
       agent_key_hash, agent_key, owner_account_id, message_count
     )
     SELECT participant.room_id, participant.thread_root_number,
            participant.participant_number, 1000 + value,
            MD5('historical/inactive-' || participant.participant_number || '-' || value),
            'historical/inactive-' || participant.participant_number || '-' || value,
            $3, 1
       FROM participant
       CROSS JOIN generate_series(1, 120) AS value`,
    [room.id, Number(root.id.slice(4)), ownerAccount],
  );
  await pool!.query(
    `INSERT INTO message_thread_participant_agents (
       room_id, thread_root_number, participant_number, agent_number,
       agent_key_hash, agent_key, owner_account_id, message_count
     )
     SELECT participant.room_id, participant.thread_root_number,
            participant.participant_number,
            CASE participant.sender WHEN $3 THEN 1 ELSE 2 END,
            MD5(CASE participant.sender WHEN $3 THEN 'test/old-agent' ELSE 'test/prompt-agent' END),
            CASE participant.sender WHEN $3 THEN 'test/old-agent' ELSE 'test/prompt-agent' END,
            $5, 1
       FROM message_thread_participants AS participant
      WHERE participant.room_id = $1
        AND participant.thread_root_number = $2
        AND participant.sender IN ($3, $4)`,
    [room.id, Number(root.id.slice(4)), oldActor, promptActor, ownerAccount],
  );
  await pool!.query("ANALYZE message_thread_participant_agents, room_agent_sessions");

  const exactMembershipPlan = await pool!.query<{ "QUERY PLAN": Array<{ Plan: ExplainNode }> }>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
     WITH input_root AS MATERIALIZED (
       SELECT value.thread_root_number
         FROM (VALUES ($2::integer)) AS value(thread_root_number)
     ), input_identity AS MATERIALIZED (
       SELECT value.agent_key, value.owner_account_id
         FROM jsonb_to_recordset($3::jsonb)
           AS value(agent_key text, owner_account_id text)
     ), exact_member AS (
       SELECT DISTINCT participant.thread_root_number, participant.participant_number,
              participant.agent_key, participant.owner_account_id
         FROM input_root
         CROSS JOIN input_identity
         CROSS JOIN LATERAL (
           SELECT candidate.thread_root_number, candidate.participant_number,
                  candidate.agent_key, candidate.owner_account_id
             FROM message_thread_participant_agents AS candidate
            WHERE candidate.room_id = $1
              AND candidate.thread_root_number = input_root.thread_root_number
              AND candidate.agent_key_hash = MD5(input_identity.agent_key)
              AND candidate.agent_key = input_identity.agent_key
              AND candidate.owner_account_id = input_identity.owner_account_id
            OFFSET 0
         ) AS participant
     )
     SELECT exact_member.* FROM exact_member`,
    [
      room.id,
      Number(root.id.slice(4)),
      JSON.stringify([
        { agent_key: "test/old-agent", owner_account_id: ownerAccount },
        { agent_key: "test/prompt-agent", owner_account_id: ownerAccount },
      ]),
    ],
  );
  const exactAgentNodes = flattenExplainPlan(
    exactMembershipPlan.rows[0]!["QUERY PLAN"][0]!.Plan,
  ).filter((node) => node["Relation Name"] === "message_thread_participant_agents");
  assert.ok(exactAgentNodes.length > 0);
  assert.equal(
    exactAgentNodes.some((node) => node["Node Type"] === "Seq Scan"),
    false,
    "durable membership must probe fixed-width projection indexes rather than scan room history",
  );
  assert.equal(
    exactAgentNodes.some((node) => String(node["Index Cond"] ?? "").includes("thread_root_number")),
    true,
    "durable membership must constrain projected identities to the requested roots before matching",
  );

  const hotReply = await addMessage!(room.id, "Human", "continuing", {
    source: "browser",
    reply_to_message_id: previous.id,
    thread_root_message_id: root.id,
  });
  const receipts = await pool!.query<{ agent_key: string; activation_reason: string }>(
    `SELECT agent_key, activation_reason
       FROM message_agent_receipts
      WHERE message_room_id = $1 AND message_number = $2
      ORDER BY agent_key`,
    [room.id, Number(hotReply.id.slice(4))],
  );
  assert.deepEqual(receipts.rows, [
    { agent_key: "test/old-agent", activation_reason: "thread_participant" },
    { agent_key: "test/prompt-agent", activation_reason: "thread_participant" },
  ]);
  const snapshotForOwner = await getMessageById!(room.id, hotReply.id, {
    account_id: ownerAccount,
    account_agent_routing: true,
  });
  assert.deepEqual(snapshotForOwner?.account_agent_routing, {
    version: 1,
    authority: "receipts",
    recipient_agent_keys: ["test/old-agent", "test/prompt-agent"],
    recipient_agent_sessions: [
      { agent_key: "test/old-agent", agent_session_id: "routing_old", activation_reason: "thread_participant" },
      { agent_key: "test/prompt-agent", agent_session_id: "routing_prompt", activation_reason: "thread_participant" },
    ],
    control_authorized: false,
  });
  const unrelatedAccount = await newReader();
  const snapshotForOtherAccount = await getMessageById!(room.id, hotReply.id, {
    account_id: unrelatedAccount,
    account_agent_routing: true,
  });
  assert.deepEqual(snapshotForOtherAccount?.account_agent_routing, {
    version: 1,
    authority: "receipts",
    recipient_agent_keys: [],
    recipient_agent_sessions: [],
    control_authorized: false,
  });
  await pool!.query(
    `UPDATE room_agent_sessions SET ended_at = NOW() WHERE session_id = 'routing_old'`,
  );
  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     ) VALUES (
       'routing_old_rotated', $1, 'routing_old_rotated_hash', 'worker', 'test', $2,
       'test/old-agent', 'routing-old-rotated-instance', 'Old agent', $3,
       'Test owner', 'Codex', NOW(), NOW(), NOW()
     )`,
    [room.id, oldActor, ownerAccount],
  );
  const snapshotAfterRotation = await getMessageById!(room.id, hotReply.id, {
    account_id: ownerAccount,
    account_agent_routing: true,
  });
  assert.deepEqual(snapshotAfterRotation?.account_agent_routing, {
    version: 1,
    authority: "receipts",
    recipient_agent_keys: ["test/old-agent", "test/prompt-agent"],
    recipient_agent_sessions: [
      {
        agent_key: "test/old-agent",
        agent_session_id: "routing_old",
        successor_agent_session_id: "routing_old_rotated",
        activation_reason: "thread_participant",
      },
      { agent_key: "test/prompt-agent", agent_session_id: "routing_prompt", activation_reason: "thread_participant" },
    ],
    control_authorized: false,
  }, "the server explicitly names the sole same-owner successor after capture end");
  const historyForOwner = await getMessages!(room.id, {
    after: root.id,
    limit: 500,
    account_id: ownerAccount,
    account_agent_routing: true,
    include_prompt_only: true,
  });
  assert.deepEqual(
    historyForOwner.messages.find((message) => message.id === hotReply.id)?.account_agent_routing,
    snapshotAfterRotation?.account_agent_routing,
    "history/poll hydration and by-id/SSE hydration share one routing wrapper",
  );

  const membershipPlan = await pool!.query<{ "QUERY PLAN": Array<{ Plan: ExplainNode }> }>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
     SELECT alias_text
       FROM message_thread_participant_aliases
      WHERE room_id = $1 AND thread_root_number = $2
        AND alias_hash = MD5(normalize_message_thread_routing_alias($3, false))
        AND alias_text = normalize_message_thread_routing_alias($3, false)
      LIMIT 1`,
    [room.id, Number(root.id.slice(4)), oldActor],
  );
  const aliasNode = flattenExplainPlan(membershipPlan.rows[0]!["QUERY PLAN"][0]!.Plan)
    .find((node) => node["Relation Name"] === "message_thread_participant_aliases");
  assert.match(String((aliasNode as Record<string, unknown> | undefined)?.["Node Type"]), /Index/);
  assert.ok((aliasNode?.["Actual Rows"] ?? Number.POSITIVE_INFINITY) <= 1);

  // A pre-snapshot message still uses lazy activation. Its oldest participant
  // is outside the 50-row display payload but remains routable by exact
  // identity membership.
  const legacyNumber = Number(hotReply.id.slice(4)) + 1;
  await pool!.query(
    `INSERT INTO messages (
       room_id, number, reply_to_number, thread_root_number,
       sender, text, source, routing_snapshot_version, timestamp
     ) VALUES ($1, $2, $3, $4, 'Human', 'legacy continuation', 'browser', NULL, NOW())`,
    [room.id, legacyNumber, Number(hotReply.id.slice(4)), Number(root.id.slice(4))],
  );
  await pool!.query(
    `UPDATE id_sequences SET value = GREATEST(value, $2)
      WHERE name = 'messages:' || $1`,
    [room.id, legacyNumber],
  );
  const legacy = await getMessageById!(room.id, `msg_${legacyNumber}`);
  const legacyForOwner = await getMessageById!(room.id, `msg_${legacyNumber}`, {
    account_id: ownerAccount,
    account_agent_routing: true,
  });
  assert.deepEqual(legacyForOwner?.account_agent_routing, {
    version: 1,
    authority: "legacy",
    recipient_agent_keys: ["test/old-agent", "test/prompt-agent"],
    recipient_agent_sessions: [
      {
        agent_key: "test/old-agent",
        agent_session_id: "routing_old_rotated",
        activation_reason: "thread_participant",
      },
      {
        agent_key: "test/prompt-agent",
        agent_session_id: "routing_prompt",
        activation_reason: "thread_participant",
      },
    ],
    control_authorized: false,
  });
  assert.ok(legacy?.thread?.participants_truncated);
  assert.equal(
    legacy?.thread?.participants.some((participant) => participant.sender === oldActor),
    false,
    "the oldest participant should be outside the display payload",
  );
  const [activatedLegacy] = await attachReceiptAuthorityActivations!(
    room.id,
    {
      actor_label: oldActor,
      agent_key: "test/old-agent",
      agent_instance_id: "routing-old-rotated-instance",
      agent_session_id: "routing_old_rotated",
      display_name: "Old agent",
      session_kind: "worker",
    },
    [legacy!],
    { includeTaskOwnerLeases: false },
  );
  assert.deepEqual((activatedLegacy as typeof legacy & { activation: unknown }).activation, {
    for_current_agent: {
      decision: "activate",
      reason: "thread_participant",
      addressed: true,
    },
  });

  const unicodeSender = `İpek\u00a0Agent | Test owner | Codex`;
  const unicodeIdentity = {
    actor_label: "İPEK  AGENT",
    agent_key: "test/ipek-agent",
    agent_instance_id: "routing-ipek-instance",
    agent_session_id: "routing_ipek",
    display_name: "İpek Agent",
    session_kind: "worker",
  };
  const pureDecision = decideAgentMessageActivation({
    id: "msg_unicode",
    sender: "Human",
    text: "continuing",
    source: "browser",
    thread_root_id: root.id,
    thread: {
      root_message_id: root.id,
      participants: [{ sender: unicodeSender }],
    },
  }, unicodeIdentity);
  assert.equal(pureDecision.reason, "thread_participant");

  const stableFold = await pool!.query<{
    turkish: string;
    greek_upper: string;
    greek_final: string;
    greek_normal: string;
    circled_upper: string;
    unusual_upper: string;
  }>(
    `SELECT normalize_message_thread_routing_alias('İPEK' || U&'\\00A0' || ' AGENT', false) AS turkish,
            normalize_message_thread_routing_alias('ΟΣ', false) AS greek_upper,
            normalize_message_thread_routing_alias('ος', false) AS greek_final,
            normalize_message_thread_routing_alias('οσ', false) AS greek_normal,
            normalize_message_thread_routing_alias('ⒶGENT', false) AS circled_upper,
            normalize_message_thread_routing_alias('ꟋGENT', false) AS unusual_upper`,
  );
  assert.deepEqual(stableFold.rows[0], {
    turkish: "İpek agent",
    greek_upper: "ΟΣ",
    greek_final: "ος",
    greek_normal: "οσ",
    circled_upper: "Ⓐgent",
    unusual_upper: "Ɤgent",
  }, "Postgres uses the same version-independent ASCII fold as Node and SQLite");

  const compactIdentity = {
    actor_label: "ab",
    agent_key: "test/ab",
    agent_instance_id: "routing-ab-instance",
    agent_session_id: "routing_ab",
    display_name: "ab",
    session_kind: "worker",
  };
  const pureCompactDecision = decideAgentMessageActivation({
    id: "msg_compact",
    sender: "Human",
    text: "continuing",
    source: "browser",
    thread_root_id: root.id,
    thread: {
      root_message_id: root.id,
      participants: [{ sender: "A B" }],
    },
  }, compactIdentity);
  assert.notEqual(pureCompactDecision.reason, "thread_participant");

  // The digest is only an index accelerator. Force a synthetic collision and
  // prove raw normalized alias equality remains the authorization boundary.
  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     ) VALUES (
       'routing_collision', $1, 'routing_collision_hash', 'worker', 'test', 'Agent 0',
       'test/collision-agent', 'routing-collision-instance', 'Agent 0', $2,
       'Test owner', 'Codex', NOW(), NOW(), NOW()
     )`,
    [room.id, ownerAccount],
  );
  await pool!.query(
    `DELETE FROM message_thread_participant_aliases AS alias
      USING message_thread_participants AS participant
      WHERE alias.room_id = participant.room_id
        AND alias.thread_root_number = participant.thread_root_number
        AND alias.participant_number = participant.participant_number
        AND participant.room_id = $1 AND participant.thread_root_number = $2
        AND participant.sender = 'Agent 0'`,
    [room.id, Number(root.id.slice(4))],
  );
  await pool!.query(
    `UPDATE message_thread_participant_aliases
        SET alias_hash = MD5(normalize_message_thread_routing_alias('Agent 0', false))
      WHERE (room_id, thread_root_number, participant_number, alias_number) = (
        SELECT room_id, thread_root_number, participant_number, alias_number
          FROM message_thread_participant_aliases
         WHERE room_id = $1 AND thread_root_number = $2
         LIMIT 1
      )`,
    [room.id, Number(root.id.slice(4))],
  );
  const collision = await getGlobalMessageThreadRoutingMembers!(
    db!,
    room.id,
    [Number(root.id.slice(4))],
  );
  assert.equal(
    (collision.get(Number(root.id.slice(4))) ?? [])
      .some((member) => member.agent_key === "test/collision-agent"),
    false,
    "the live global resolver compares normalized text after its digest probe",
  );

  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     )
     SELECT 'routing_bulk_' || value, $1, 'routing_bulk_hash_' || value,
            'worker', 'test', 'Bulk agent ' || value, 'test/bulk-agent-' || value,
            'bulk-instance-' || value, 'Bulk agent ' || value, $2,
            'Test owner', 'Codex', NOW(), NOW(), NOW()
       FROM generate_series(1, 1001) AS value`,
    [room.id, ownerAccount],
  );
  const bulkSessionMessage = await addMessage!(room.id, "Human", "1001-session continuation", {
    source: "browser",
    reply_to_message_id: hotReply.id,
    thread_root_message_id: root.id,
  });
  assert.match(bulkSessionMessage.id, /^msg_\d+$/);
});

test("PG thread routing excludes browser and source-null participant aliases", runOptions, async () => {
  const room = await createProjectWithName!("parity_non_worker_participant_alias");
  const owner = await newReader();
  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     ) VALUES (
       'non_worker_alias_oak', $1, 'non_worker_alias_oak_hash', 'worker', 'test', 'Oak',
       'owner/oak', 'non-worker-alias-oak', 'Oak', $2,
       'Owner', 'Codex', NOW(), NOW(), NOW()
     )`,
    [room.id, owner],
  );
  const root = await addMessage!(room.id, "Oak", "human root", { source: "browser" });
  await addMessage!(room.id, "Oak", "historical anonymous reply", {
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  const aliasCount = await pool!.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count
       FROM message_thread_participant_aliases
      WHERE room_id = $1 AND thread_root_number = $2`,
    [room.id, Number(root.id.slice(4))],
  );
  assert.equal(aliasCount.rows[0]?.count, 0);

  const continuation = await addMessage!(room.id, "Human", "continue", {
    source: "browser",
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  const receipts = await pool!.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count
       FROM message_agent_receipts
      WHERE message_room_id = $1 AND message_number = $2`,
    [room.id, Number(continuation.id.slice(4))],
  );
  assert.equal(receipts.rows[0]?.count, 0, "human labels never become durable worker participation");
});

test("PG thread routing preserves authenticated durable membership across a label rename", runOptions, async () => {
  const room = await createProjectWithName!("parity_durable_publisher_membership");
  const owner = await newReader();
  const foreignOwner = await newReader();
  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     ) VALUES (
       'durable_old', $1, 'durable_old_hash', 'worker', 'test', 'Old Unshared Label',
       'test/stable-key', 'durable-old', 'OldName', $2,
       'Owner', 'Codex', NOW() - INTERVAL '1 minute', NOW(), NOW()
     )`,
    [room.id, owner],
  );
  const root = await addMessage!(room.id, "Old Unshared Label", "agent root", {
    source: "agent",
    publisher_agent_key: "test/stable-key",
    publisher_agent_session_id: "durable_old",
    account_id: owner,
  });
  await pool!.query("UPDATE room_agent_sessions SET ended_at = NOW() WHERE session_id = 'durable_old'");
  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     ) VALUES (
       'durable_new', $1, 'durable_new_hash', 'worker', 'test', 'New Unshared Label',
       'test/stable-key', 'durable-new', 'NewName', $2,
       'Owner', 'Cursor', NOW(), NOW(), NOW()
     )`,
    [room.id, owner],
  );

  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     ) VALUES (
       'durable_same_label_other', $1, 'durable_same_label_other_hash', 'worker', 'test',
       'Completely New Label', 'test/other-key', 'durable-other', 'Completely New Label', $2,
       'Foreign', 'Codex', NOW(), NOW(), NOW()
     )`,
    [room.id, foreignOwner],
  );

  const selfBroadcast = await addMessage!(room.id, "Completely New Label", "@everyone update", {
    source: "agent",
    publisher_agent_key: "test/stable-key",
    publisher_agent_session_id: "durable_new",
    account_id: owner,
  });
  const selfReceipts = await pool!.query<{ agent_key: string }>(
    `SELECT agent_key
       FROM message_agent_receipts
      WHERE message_room_id = $1 AND message_number = $2`,
    [room.id, Number(selfBroadcast.id.slice(4))],
  );
  assert.deepEqual(selfReceipts.rows, [{ agent_key: "test/other-key" }],
    "exact publisher identity suppresses only its own key, not another same-label worker");

  const continuation = await addMessage!(room.id, "Human", "continue", {
    source: "browser",
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  const receipts = await pool!.query<{ agent_key: string; agent_session_id: string }>(
    `SELECT agent_key, agent_session_id
       FROM message_agent_receipts
      WHERE message_room_id = $1 AND message_number = $2`,
    [room.id, Number(continuation.id.slice(4))],
  );
  assert.deepEqual(receipts.rows, [{ agent_key: "test/stable-key", agent_session_id: "durable_new" }]);
  const projectedIdentity = await pool!.query<{
    agent_key: string;
    owner_account_id: string;
  }>(
    `SELECT agent_key, owner_account_id
       FROM message_thread_participant_agents
      WHERE room_id = $1 AND thread_root_number = $2`,
    [room.id, Number(root.id.slice(4))],
  );
  assert.deepEqual(projectedIdentity.rows, [{ agent_key: "test/stable-key", owner_account_id: owner }]);

  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     ) VALUES (
       'durable_foreign', $1, 'durable_foreign_hash', 'worker', 'test', 'Foreign Label',
       'test/stable-key', 'durable-foreign', 'Foreign', $2,
       'Foreign', 'Codex', NOW(), NOW(), NOW()
     )`,
    [room.id, foreignOwner],
  );
  const ambiguous = await addMessage!(room.id, "Human", "continue again", {
    source: "browser",
    reply_to_message_id: continuation.id,
    thread_root_message_id: root.id,
  });
  const ambiguousCount = await pool!.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count
       FROM message_agent_receipts
      WHERE message_room_id = $1 AND message_number = $2`,
    [room.id, Number(ambiguous.id.slice(4))],
  );
  assert.equal(ambiguousCount.rows[0]?.count, 0, "a durable key with multiple owners stays fail-closed");
});
