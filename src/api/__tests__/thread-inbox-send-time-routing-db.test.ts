import assert from "node:assert/strict";
import test from "node:test";

import {
  accountAgentRoutingModule,
  addMessage,
  attachReceiptAuthorityActivations,
  createProjectWithName,
  db,
  dbModule,
  type ExplainNode,
  flattenExplainPlan,
  getGlobalMessageThreadRoutingMembers,
  getMessageById,
  getMessages,
  newReader,
  pool,
  runOptions,
} from "./thread-inbox-db.fixture.js";

const { captureStatement, explainRead } = await import("./statement-read.js");

const getMessageRecipientAgentKeys = dbModule?.getMessageRecipientAgentKeys;
const getMessageRecipientAgentTargets = dbModule?.getMessageRecipientAgentTargets;

const getMessageAccountAgentRoutings = accountAgentRoutingModule?.getMessageAccountAgentRoutings;

test("PG send-time routing resolves aliases globally before account filtering", runOptions, async () => {
  const room = await createProjectWithName!("parity_global_receipt_aliases");
  const aliceAccount = await newReader();
  const bobAccount = await newReader();
  const aliceLabel = "Oak | Alice | Codex";
  const bobLabel = "Oak | Bob | Cursor";
  const root = await addMessage!(room.id, aliceLabel, "root", { source: "agent" });
  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     ) VALUES
       ('global_oak_alice', $1, 'global_oak_alice_hash', 'worker', 'test', $2,
        'test/alice-oak', 'global-oak-alice', 'Oak', $4,
        'Alice', 'Codex', NOW(), NOW(), NOW()),
       ('global_oak_bob', $1, 'global_oak_bob_hash', 'worker', 'test', $3,
        'test/bob-oak', 'global-oak-bob', 'Oak', $5,
        'Bob', 'Cursor', NOW(), NOW(), NOW())`,
    [room.id, aliceLabel, bobLabel, aliceAccount, bobAccount],
  );

  const quoted = await addMessage!(room.id, "Human", "replying", {
    source: "browser",
    reply_to_message_id: root.id,
  });
  const quotedReceipts = await pool!.query<{ agent_key: string; activation_reason: string }>(
    `SELECT agent_key, activation_reason FROM message_agent_receipts
      WHERE message_room_id = $1 AND message_number = $2 ORDER BY agent_key`,
    [room.id, Number(quoted.id.slice(4))],
  );
  assert.deepEqual(quotedReceipts.rows, [
    { agent_key: "test/alice-oak", activation_reason: "reply_target" },
  ], "the unique full reply label wins before the ambiguous Oak segment");

  const ambiguousMention = await addMessage!(room.id, "Human", "@Oak please inspect", {
    source: "browser",
  });
  const ambiguousCount = await pool!.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM message_agent_receipts
      WHERE message_room_id = $1 AND message_number = $2`,
    [room.id, Number(ambiguousMention.id.slice(4))],
  );
  assert.equal(ambiguousCount.rows[0]?.count, 0, "same alias across accounts fails closed globally");

  const exactMention = await addMessage!(room.id, "Human", "@test/alice-oak please inspect", {
    source: "browser",
    account_id: aliceAccount,
  });
  const aliceOverlay = await getMessageById!(room.id, exactMention.id, {
    account_id: aliceAccount,
    account_agent_routing: true,
  });
  const bobOverlay = await getMessageById!(room.id, exactMention.id, {
    account_id: bobAccount,
    account_agent_routing: true,
  });
  assert.deepEqual(aliceOverlay?.account_agent_routing, {
    version: 1,
    authority: "receipts",
    recipient_agent_keys: ["test/alice-oak"],
    recipient_agent_sessions: [{
      agent_key: "test/alice-oak",
      agent_session_id: "global_oak_alice",
      activation_reason: "explicit_mention",
    }],
    control_authorized: true,
  });
  assert.deepEqual(bobOverlay?.account_agent_routing, {
    version: 1,
    authority: "receipts",
    recipient_agent_keys: [],
    recipient_agent_sessions: [],
    control_authorized: false,
  });

  const workerStop = await addMessage!(room.id, aliceLabel, "/stop-codex-room", {
    source: "agent",
    publisher_agent_key: "test/alice-oak",
    publisher_agent_session_id: "global_oak_alice",
    account_id: aliceAccount,
  });
  const workerStopOverlay = await getMessageById!(room.id, workerStop.id, {
    account_id: aliceAccount,
    account_agent_routing: true,
  });
  assert.equal(
    workerStopOverlay?.account_agent_routing?.control_authorized,
    false,
    "an account-owned worker publication is not human stop-control authority",
  );
  const legacyNumber = Number(workerStop.id.slice(4)) + 1;
  await pool!.query(
    `INSERT INTO messages (
       room_id, number, reply_to_number, thread_root_number,
       sender, text, source, routing_snapshot_version, timestamp
     ) VALUES ($1, $2, $3, $4, 'Human', 'legacy continuation', 'browser', NULL, NOW())`,
    [room.id, legacyNumber, Number(quoted.id.slice(4)), Number(root.id.slice(4))],
  );
  await pool!.query(
    `UPDATE id_sequences SET value = GREATEST(value, $2)
      WHERE name = 'messages:' || $1`,
    [room.id, legacyNumber],
  );
  const legacyAlice = await getMessageById!(room.id, `msg_${legacyNumber}`, {
    account_id: aliceAccount,
    account_agent_routing: true,
  });
  const legacyBob = await getMessageById!(room.id, `msg_${legacyNumber}`, {
    account_id: bobAccount,
    account_agent_routing: true,
  });
  assert.deepEqual(legacyAlice?.account_agent_routing, {
    version: 1,
    authority: "legacy",
    recipient_agent_keys: ["test/alice-oak"],
    recipient_agent_sessions: [{
      agent_key: "test/alice-oak",
      agent_session_id: "global_oak_alice",
      activation_reason: "thread_participant",
    }],
    control_authorized: false,
  });
  assert.deepEqual(legacyBob?.account_agent_routing, {
    version: 1,
    authority: "legacy",
    recipient_agent_keys: [],
    recipient_agent_sessions: [],
    control_authorized: false,
  }, "legacy routing resolves the unique full label globally before the shared Oak segment");

  const aliceIdentity = {
    actor_label: aliceLabel,
    agent_key: "test/alice-oak",
    agent_instance_id: "global-oak-alice",
    agent_session_id: "global_oak_alice",
    display_name: "Oak",
    session_kind: "worker",
  };
  const bobIdentity = {
    actor_label: bobLabel,
    agent_key: "test/bob-oak",
    agent_instance_id: "global-oak-bob",
    agent_session_id: "global_oak_bob",
    display_name: "Oak",
    session_kind: "worker",
  };
  const legacyMessage = await getMessageById!(room.id, `msg_${legacyNumber}`);
  const [legacyAliceActivation, legacyBobActivation] = await Promise.all([
    attachReceiptAuthorityActivations!(room.id, aliceIdentity, [legacyMessage!]),
    attachReceiptAuthorityActivations!(room.id, bobIdentity, [legacyMessage!]),
  ]);
  assert.equal((legacyAliceActivation[0] as { activation?: { for_current_agent?: { decision?: string } } })
    .activation?.for_current_agent?.decision, "activate",
  "the unique full historical label wins for the matching worker");
  assert.notEqual((legacyBobActivation[0] as { activation?: { for_current_agent?: { decision?: string } } })
    .activation?.for_current_agent?.decision, "activate",
  "the globally ambiguous Oak segment cannot re-promote the other account");

  const ambiguousLegacyNumber = legacyNumber + 1;
  await pool!.query(
    `INSERT INTO messages (
       room_id, number, sender, text, source, routing_snapshot_version, timestamp
     ) VALUES ($1, $2, 'Human', '@Oak inspect', 'browser', NULL, NOW())`,
    [room.id, ambiguousLegacyNumber],
  );
  await pool!.query(
    `UPDATE id_sequences SET value = GREATEST(value, $2)
      WHERE name = 'messages:' || $1`,
    [room.id, ambiguousLegacyNumber],
  );
  const ambiguousLegacy = await getMessageById!(room.id, `msg_${ambiguousLegacyNumber}`);
  const [ambiguousAlice, ambiguousBob] = await Promise.all([
    attachReceiptAuthorityActivations!(room.id, aliceIdentity, [ambiguousLegacy!]),
    attachReceiptAuthorityActivations!(room.id, bobIdentity, [ambiguousLegacy!]),
  ]);
  for (const activation of [ambiguousAlice[0], ambiguousBob[0]]) {
    assert.notEqual((activation as { activation?: { for_current_agent?: { decision?: string } } })
      .activation?.for_current_agent?.decision, "activate",
    "separate worker reads must share one global ambiguity authority");
  }
});

test("PG send-time routing lets one reachable identity break a same-owner stale alias tie", runOptions, async () => {
  const room = await createProjectWithName!("parity_reachable_receipt_alias");
  const ownerAccount = await newReader();
  const staleActorLabel = "GardenPoint | EmmyMay's agent | Agent";
  const currentActorLabel = "GardenPoint | EmmyMay's agent | Cursor";
  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     ) VALUES
       ('gardenpoint_stale', $1, 'gardenpoint_stale_hash', 'worker', 'test', $2,
        'test/old-gardenpoint', 'gardenpoint-stale', 'GardenPoint', $4,
        'EmmyMay', 'Agent', NOW() - INTERVAL '1 day', NOW(), NOW()),
       ('gardenpoint_current', $1, 'gardenpoint_current_hash', 'worker', 'test', $3,
        'test/gardenpoint', 'gardenpoint-current', 'GardenPoint', $4,
        'EmmyMay', 'Cursor', NOW(), NOW(), NOW())`,
    [room.id, staleActorLabel, currentActorLabel, ownerAccount],
  );
  await pool!.query(
    `INSERT INTO room_agent_delivery_sessions (
       room_id, delivery_key, actor_label, agent_key, agent_instance_id,
       display_name, owner_label, ide_label, agent_session_id, session_kind,
       runtime, transport, active_connection_count, last_connected_at,
       created_at, updated_at
     ) VALUES (
       $1, 'agent_session:gardenpoint_current', $2, 'test/gardenpoint',
       'gardenpoint-current', 'GardenPoint', 'EmmyMay', 'Cursor',
       'gardenpoint_current', 'worker', 'test', 'long_poll', 1,
       NOW(), NOW(), NOW()
     )`,
    [room.id, currentActorLabel],
  );

  const mention = await addMessage!(room.id, "EmmyMay", "@GardenPoint why did you have issues reading a file?", {
    source: "browser",
    account_id: ownerAccount,
  });
  const receipts = await pool!.query<{ agent_key: string; activation_reason: string }>(
    `SELECT agent_key, activation_reason FROM message_agent_receipts
      WHERE message_room_id = $1 AND message_number = $2 ORDER BY agent_key`,
    [room.id, Number(mention.id.slice(4))],
  );
  assert.deepEqual(receipts.rows, [
    { agent_key: "test/gardenpoint", activation_reason: "explicit_mention" },
  ]);
});

test("PG send-time routing unions rotation aliases before choosing one durable receipt", runOptions, async () => {
  const room = await createProjectWithName!("parity_rotation_alias_union");
  const owner = await newReader();
  const conflictingOwner = await newReader();
  const oldAlias = "RotatedOld | Owner | Codex";
  const newAlias = "RotatedNew | Owner | Codex";
  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     ) VALUES
       ('rotation_old', $1, 'rotation_old_hash', 'worker', 'test', $2,
        'test/rotated', 'rotation-old', 'RotatedOld', $4,
        'Owner', 'Codex', NOW() - INTERVAL '1 minute', NOW(), NOW()),
       ('rotation_new', $1, 'rotation_new_hash', 'worker', 'test', $3,
        'test/rotated', 'rotation-new', 'RotatedNew', $4,
        'Owner', 'Codex', NOW(), NOW(), NOW()),
       ('conflict_old', $1, 'conflict_old_hash', 'worker', 'test', 'ConflictOld',
        'test/conflicted', 'conflict-old', 'ConflictOld', $4,
        'Owner', 'Codex', NOW() - INTERVAL '1 minute', NOW(), NOW()),
       ('conflict_new', $1, 'conflict_new_hash', 'worker', 'test', 'ConflictNew',
        'test/conflicted', 'conflict-new', 'ConflictNew', $5,
        'Other', 'Cursor', NOW(), NOW(), NOW())`,
    [room.id, oldAlias, newAlias, owner, conflictingOwner],
  );
  // Mid-rotation: the old session is the one still holding a connection, so
  // it is the one there to answer until the rotation completes.
  await pool!.query(
    `INSERT INTO room_agent_delivery_sessions (
       room_id, delivery_key, actor_label, agent_key, agent_instance_id, display_name,
       agent_session_id, session_kind, runtime, transport, active_connection_count,
       last_connected_at, created_at, updated_at
     ) VALUES ($1, 'agent_session:rotation_old', $2, 'test/rotated', 'rotation-old', 'RotatedOld',
       'rotation_old', 'worker', 'test', 'long_poll', 1, NOW(), NOW(), NOW())`,
    [room.id, oldAlias],
  );

  const assertSingleRotatedReceipt = async (messageId: string, reason: string) => {
    const receipts = await pool!.query<{ agent_key: string; agent_session_id: string; activation_reason: string }>(
      `SELECT agent_key, agent_session_id, activation_reason
         FROM message_agent_receipts
        WHERE message_room_id = $1 AND message_number = $2`,
      [room.id, Number(messageId.slice(4))],
    );
    assert.deepEqual(receipts.rows, [{
      agent_key: "test/rotated",
      agent_session_id: "rotation_old",
      activation_reason: reason,
    }]);
  };

  const explicit = await addMessage!(room.id, "Human", "@RotatedNew please inspect", { source: "browser" });
  await assertSingleRotatedReceipt(explicit.id, "explicit_mention");
  const rotationOverlay = await getMessageById!(room.id, explicit.id, {
    account_id: owner,
    account_agent_routing: true,
  });
  assert.deepEqual(rotationOverlay?.account_agent_routing, {
    version: 1,
    authority: "receipts",
    recipient_agent_keys: ["test/rotated"],
    recipient_agent_sessions: [{
      agent_key: "test/rotated",
      agent_session_id: "rotation_old",
      activation_reason: "explicit_mention",
    }],
    control_authorized: false,
  });

  const root = await addMessage!(room.id, newAlias, "agent root", { source: "agent" });
  const quoted = await addMessage!(room.id, "Human", "replying", {
    source: "browser",
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  await assertSingleRotatedReceipt(quoted.id, "reply_target");

  const prompt = await addMessage!(room.id, newAlias, "", {
    source: "agent",
    agent_prompt_kind: "auto",
    reply_to_message_id: quoted.id,
    thread_root_message_id: root.id,
  });
  const continuation = await addMessage!(room.id, "Human", "continuing", {
    source: "browser",
    reply_to_message_id: quoted.id,
    thread_root_message_id: root.id,
  });
  await assertSingleRotatedReceipt(continuation.id, "thread_participant");

  const continuationSnapshot = await getMessageById!(room.id, continuation.id);
  const rotationIdentity = (session: "rotation_old" | "rotation_new", displayName: string) => ({
    actor_label: session === "rotation_old" ? oldAlias : newAlias,
    agent_key: "test/rotated",
    agent_instance_id: session === "rotation_old" ? "rotation-old" : "rotation-new",
    agent_session_id: session,
    display_name: displayName,
    session_kind: "worker",
  });
  const [oldActivation, overlappingNewActivation] = await Promise.all([
    attachReceiptAuthorityActivations!(room.id, rotationIdentity("rotation_old", "RotatedOld"), [continuationSnapshot!]),
    attachReceiptAuthorityActivations!(room.id, rotationIdentity("rotation_new", "RotatedNew"), [continuationSnapshot!]),
  ]);
  assert.equal((oldActivation[0] as { activation?: { for_current_agent?: { decision?: string } } })
    .activation?.for_current_agent?.decision, "activate");
  assert.equal((overlappingNewActivation[0] as { activation?: { for_current_agent?: { decision?: string } } })
    .activation?.for_current_agent?.decision, "silent");
  const legacyRotationNumber = Number(continuation.id.slice(4)) + 1;
  await pool!.query(
    `INSERT INTO messages (
       room_id, number, reply_to_number, thread_root_number,
       sender, text, source, routing_snapshot_version, timestamp
     ) VALUES ($1, $2, $3, $4, 'Human', 'legacy overlap continuation', 'browser', NULL, NOW())`,
    [room.id, legacyRotationNumber, Number(continuation.id.slice(4)), Number(root.id.slice(4))],
  );
  await pool!.query(
    `UPDATE id_sequences SET value = GREATEST(value, $2)
      WHERE name = 'messages:' || $1`,
    [room.id, legacyRotationNumber],
  );
  const legacyRotation = await getMessageById!(room.id, `msg_${legacyRotationNumber}`);
  const [oldLegacyActivation, newLegacyActivation] = await Promise.all([
    attachReceiptAuthorityActivations!(room.id, rotationIdentity("rotation_old", "RotatedOld"), [legacyRotation!]),
    attachReceiptAuthorityActivations!(room.id, rotationIdentity("rotation_new", "RotatedNew"), [legacyRotation!]),
  ]);
  assert.equal((oldLegacyActivation[0] as { activation?: { for_current_agent?: { decision?: string } } })
    .activation?.for_current_agent?.decision, "activate");
  assert.notEqual((newLegacyActivation[0] as { activation?: { for_current_agent?: { decision?: string } } })
    .activation?.for_current_agent?.decision, "activate",
  "same-key legacy rotation overlap has one deterministic recipient");
  const legacyBroadcastNumber = legacyRotationNumber + 1;
  await pool!.query(
    `INSERT INTO messages (
       room_id, number, sender, text, source, routing_snapshot_version, timestamp
     ) VALUES ($1, $2, 'Human', '@everyone continue', 'browser', NULL, NOW())`,
    [room.id, legacyBroadcastNumber],
  );
  const legacyBroadcast = await getMessageById!(room.id, `msg_${legacyBroadcastNumber}`);
  const [oldBroadcastActivation, newBroadcastActivation] = await Promise.all([
    attachReceiptAuthorityActivations!(room.id, rotationIdentity("rotation_old", "RotatedOld"), [legacyBroadcast!]),
    attachReceiptAuthorityActivations!(room.id, rotationIdentity("rotation_new", "RotatedNew"), [legacyBroadcast!]),
  ]);
  assert.equal((oldBroadcastActivation[0] as { activation?: { for_current_agent?: { decision?: string } } })
    .activation?.for_current_agent?.decision, "activate");
  assert.notEqual((newBroadcastActivation[0] as { activation?: { for_current_agent?: { decision?: string } } })
    .activation?.for_current_agent?.decision, "activate",
  "broadcasts must obey the same exact representative authority as thread membership");
  await pool!.query(
    `UPDATE id_sequences SET value = GREATEST(value, $2)
      WHERE name = 'messages:' || $1`,
    [room.id, legacyBroadcastNumber],
  );
  await pool!.query("UPDATE room_agent_sessions SET ended_at = NOW() WHERE session_id = 'rotation_old'");
  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     ) VALUES (
       'rotation_foreign', $1, 'rotation_foreign_hash', 'worker', 'test', 'ForeignRotated',
       'test/rotated', 'rotation-foreign', 'ForeignRotated', $2,
       'Other', 'Cursor', NOW(), NOW(), NOW()
     )`,
    [room.id, conflictingOwner],
  );
  const [ambiguousSuccessorActivation] = await attachReceiptAuthorityActivations!(
    room.id,
    rotationIdentity("rotation_new", "RotatedNew"),
    [continuationSnapshot!],
  );
  assert.equal((ambiguousSuccessorActivation as { activation?: { for_current_agent?: { decision?: string } } })
    .activation?.for_current_agent?.decision, "silent");
  const ambiguousSuccessorOverlay = await getMessageById!(room.id, continuation.id, {
    account_id: owner,
    account_agent_routing: true,
  });
  assert.deepEqual(ambiguousSuccessorOverlay?.account_agent_routing, {
    version: 1,
    authority: "receipts",
    recipient_agent_keys: ["test/rotated"],
    recipient_agent_sessions: [{
      agent_key: "test/rotated",
      agent_session_id: "rotation_old",
      activation_reason: "thread_participant",
    }],
    control_authorized: false,
  }, "an ended capture with ambiguous live successors has no inferred desktop target");
  await pool!.query("UPDATE room_agent_sessions SET ended_at = NOW() WHERE session_id = 'rotation_foreign'");
  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at, ended_at
     )
     SELECT 'rotation_history_' || value, $1, 'rotation_history_hash_' || value,
            'worker', 'test', 'Historical rotation ' || value,
            'test/rotated', 'rotation-history-' || value, 'Historical rotation ' || value, $2,
            'Owner', 'Codex', NOW() - INTERVAL '1 day', NOW(), NOW(), NOW()
       FROM generate_series(1, 2000) AS value`,
    [room.id, owner],
  );
  const boundedSuccessorPlan = await pool!.query<{ "QUERY PLAN": Array<{ Plan: ExplainNode }> }>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
     WITH selected_session AS (
       SELECT session.session_id, session.owner_account_id, session.ended_at
         FROM room_agent_sessions AS session
         JOIN (VALUES ('rotation_old'), ('rotation_new')) AS requested(session_id)
           ON requested.session_id = session.session_id
        WHERE session.room_id = $1
          AND session.agent_key = 'test/rotated'
          AND session.session_kind = 'worker'
     ), live_summary AS (
       SELECT COUNT(*)::int AS live_count,
              CASE WHEN COUNT(*) = 1 THEN MIN(session.session_id) ELSE NULL END AS sole_live_session_id
         FROM room_agent_sessions AS session
        WHERE session.room_id = $1
          AND session.agent_key = 'test/rotated'
          AND session.session_kind = 'worker'
          AND session.ended_at IS NULL
     )
     SELECT * FROM selected_session CROSS JOIN live_summary`,
    [room.id],
  );
  const successorSessionNodes = flattenExplainPlan(
    boundedSuccessorPlan.rows[0]!["QUERY PLAN"][0]!.Plan,
  ).filter((node) => node["Relation Name"] === "room_agent_sessions");
  assert.ok(successorSessionNodes.length > 0);
  assert.equal(
    successorSessionNodes.some((node) => node["Node Type"] === "Seq Scan"),
    false,
    "successor authority must not scan historical rotations",
  );
  const [successorActivation] = await attachReceiptAuthorityActivations!(
    room.id,
    rotationIdentity("rotation_new", "RotatedNew"),
    [continuationSnapshot!],
  );
  assert.equal((successorActivation as { activation?: { for_current_agent?: { decision?: string } } })
    .activation?.for_current_agent?.decision, "activate");
  const successorOverlay = await getMessageById!(room.id, continuation.id, {
    account_id: owner,
    account_agent_routing: true,
  });
  assert.deepEqual(successorOverlay?.account_agent_routing, {
    version: 1,
    authority: "receipts",
    recipient_agent_keys: ["test/rotated"],
    recipient_agent_sessions: [{
      agent_key: "test/rotated",
      agent_session_id: "rotation_old",
      successor_agent_session_id: "rotation_new",
      activation_reason: "thread_participant",
    }],
    control_authorized: false,
  }, "the server names the exact same-owner successor only after the capture ends");
  assert.deepEqual(
    await getMessageRecipientAgentTargets!(room.id, Number(continuation.id.slice(4))),
    [{
      agent_key: "test/rotated",
      agent_session_id: "rotation_old",
      owner_account_id: owner,
      successor_agent_session_id: "rotation_new",
    }],
    "cross-instance prompt visibility carries the same captured/successor authority",
  );

  const conflicted = await addMessage!(room.id, "Human", "@ConflictNew inspect", { source: "browser" });
  const conflictCount = await pool!.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM message_agent_receipts
      WHERE message_room_id = $1 AND message_number = $2`,
    [room.id, Number(conflicted.id.slice(4))],
  );
  assert.equal(conflictCount.rows[0]?.count, 0, "a durable key with multiple owners fails closed");
});

test("PG send-time routing persists a 6,000-recipient broadcast in bounded chunks", runOptions, async () => {
  const room = await createProjectWithName!("parity_large_broadcast_receipts");
  const owner = await newReader();
  const unrelatedOwner = await newReader();
  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     )
     SELECT 'broadcast_6000_' || value, $1, 'broadcast_hash_' || value,
            'worker', 'test', 'Broadcast agent ' || value,
            'test/broadcast-agent-' || value, 'broadcast-instance-' || value,
            'Broadcast agent ' || value, $2, 'Owner', 'Codex', NOW(), NOW(), NOW()
       FROM generate_series(1, 6000) AS value`,
    [room.id, owner],
  );
  const broadcast = await addMessage!(room.id, "Human", "@everyone status", {
    source: "browser",
    account_id: owner,
  });
  const receiptCount = await pool!.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM message_agent_receipts
      WHERE message_room_id = $1 AND message_number = $2`,
    [room.id, Number(broadcast.id.slice(4))],
  );
  assert.equal(receiptCount.rows[0]?.count, 6_000);
  assert.equal(
    (await getMessageRecipientAgentKeys!(room.id, Number(broadcast.id.slice(4)))).length,
    6_000,
    "cross-instance bridge hydration accepts every supported receipt target",
  );
  const exactBridgeTargets = await getMessageRecipientAgentTargets!(
    room.id,
    Number(broadcast.id.slice(4)),
  );
  assert.equal(exactBridgeTargets.length, 6_000);
  assert.ok(exactBridgeTargets.every((target: {
    owner_account_id: string;
    agent_session_id: string;
  }) => target.owner_account_id === owner && target.agent_session_id.startsWith("broadcast_6000_")));
  const overlayStartedAt = performance.now();
  const broadcastOverlay = await getMessageById!(room.id, broadcast.id, {
    account_id: owner,
    account_agent_routing: true,
  });
  const overlayMs = performance.now() - overlayStartedAt;
  assert.equal(broadcastOverlay?.account_agent_routing?.authority, "receipts");
  if (broadcastOverlay?.account_agent_routing?.authority === "receipts") {
    assert.equal(broadcastOverlay.account_agent_routing.recipient_agent_keys.length, 6_000);
    assert.equal(broadcastOverlay.account_agent_routing.recipient_agent_sessions?.length, 6_000);
  }
  assert.ok(overlayMs < 2_000, `6,000-recipient overlay took ${overlayMs.toFixed(1)}ms`);
  const { result: batchedOverlays, read: overlayRead } = await captureStatement(pool!, /WITH live_successor AS/, () =>
    getMessageAccountAgentRoutings!(
      db!,
      room.id,
      [owner, unrelatedOwner],
      [{
        number: Number(broadcast.id.slice(4)),
        thread_root_number: null,
        routing_snapshot_version: 1,
        publisher_account_id: owner,
        publisher_agent_key: null,
        reply_to_number: null,
        sender: "Human",
        source: "browser",
        text: "@everyone status",
      }],
    ));
  // The clock above depends on the machine; this does not. The overlay reads
  // one receipt and one session for each recipient. A statement that left the
  // session join to the planner read 3,000 sessions for each receipt here.
  assert.ok(overlayRead, "the overlay sent its receipt statement");
  const overlayPlan = await explainRead(pool!, overlayRead.text, overlayRead.values);
  assert.ok(
    overlayPlan.rowsRead("message_agent_receipts") <= 6_000,
    `receipt rows read: ${overlayPlan.rowsRead("message_agent_receipts")}`,
  );
  assert.ok(
    overlayPlan.rowsRead("room_agent_sessions") <= 6_000,
    `session rows read: ${overlayPlan.rowsRead("room_agent_sessions")}`,
  );
  // About 3 pages for each recipient; the statement above touched 588,000.
  assert.ok(overlayPlan.pages <= 60_000, `pages touched: ${overlayPlan.pages}`);
  assert.equal(
    batchedOverlays.get(owner)?.get(Number(broadcast.id.slice(4)))?.recipient_agent_keys.length,
    6_000,
  );
  assert.deepEqual(
    batchedOverlays.get(unrelatedOwner)?.get(Number(broadcast.id.slice(4))),
    {
      version: 1,
      authority: "receipts",
      recipient_agent_keys: [],
      recipient_agent_sessions: [],
      control_authorized: false,
    },
    "the broker batch slices one receipt query without leaking another account's workers",
  );

  const supportedFanoutMessages = [broadcast];
  for (let index = 2; index <= 5; index += 1) {
    supportedFanoutMessages.push(await addMessage!(room.id, "Human", `@everyone status ${index}`, {
      source: "browser",
      account_id: owner,
    }));
  }
  const fanoutHistory = await getMessages!(room.id, {
    limit: 200,
    account_id: owner,
    account_agent_routing: true,
  });
  for (const message of supportedFanoutMessages) {
    const hydrated = fanoutHistory.messages.find((candidate) => candidate.id === message.id);
    assert.equal(hydrated?.account_agent_routing?.authority, "receipts");
    assert.equal(
      hydrated?.account_agent_routing?.recipient_agent_keys.length,
      6_000,
      "a history page can represent several individually supported large fanouts",
    );
  }

  const root = await addMessage!(room.id, "Broadcast agent 1", "thread root", { source: "agent" });
  const continuationStartedAt = performance.now();
  const continuation = await addMessage!(room.id, "Human", "continue", {
    source: "browser",
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  const continuationMs = performance.now() - continuationStartedAt;
  const continuationReceipts = await pool!.query<{ agent_key: string }>(
    `SELECT agent_key FROM message_agent_receipts
      WHERE message_room_id = $1 AND message_number = $2`,
    [room.id, Number(continuation.id.slice(4))],
  );
  assert.deepEqual(continuationReceipts.rows, [{ agent_key: "test/broadcast-agent-1" }]);
  assert.ok(continuationMs < 750, `6,000-worker thread reply took ${continuationMs.toFixed(1)}ms`);
  let membershipQueries = 0;
  const countedMembershipExecutor = {
    execute: ((query: Parameters<typeof db.execute>[0]) => {
      membershipQueries += 1;
      return db!.execute(query);
    }) as typeof db.execute,
  };
  const globalMembers = await getGlobalMessageThreadRoutingMembers!(
    countedMembershipExecutor,
    room.id,
    [Number(root.id.slice(4))],
  );
  assert.equal(membershipQueries, 1, "6,000 workers resolve one thread root in one set-based statement");
  assert.deepEqual(
    globalMembers.get(Number(root.id.slice(4)))?.map((member) => member.agent_key),
    ["test/broadcast-agent-1"],
  );
});

test("PG send-time durable candidates stay below the PostgreSQL bind ceiling", runOptions, async () => {
  const room = await createProjectWithName!("parity_candidate_bind_ceiling");
  const owner = await newReader();
  const root = await addMessage!(room.id, "Human", "root", { source: "browser" });
  const rootNumber = Number(root.id.slice(4));
  await pool!.query(
    `INSERT INTO message_thread_participants (
       room_id, thread_root_number, participant_number, identity_hash,
       sender, source, message_count, latest_message_number, routing_message_count
     ) VALUES ($1, $2, 100000, MD5('candidate-participant'),
               'Historical workers', 'agent', 0, NULL, 1)`,
    [room.id, rootNumber],
  );
  await pool!.query(
    `INSERT INTO message_thread_participant_agents (
       room_id, thread_root_number, participant_number, agent_number,
       agent_key_hash, agent_key, owner_account_id, message_count
     )
     SELECT $1, $2, 100000, value,
            MD5('historical/candidate-' || value),
            'historical/candidate-' || value, $3, 1
       FROM generate_series(1, 65536) AS value`,
    [room.id, rootNumber, owner],
  );
  await pool!.query(
    `INSERT INTO room_agent_sessions (
       session_id, room_id, token_hash, session_kind, runtime, actor_label,
       agent_key, agent_instance_id, display_name, owner_account_id,
       owner_label, ide_label, created_at, updated_at, last_seen_at
     )
     SELECT 'candidate_active_' || value, $1, 'candidate_active_hash_' || value,
            'worker', 'test', 'Unrelated active ' || value,
            'active/unrelated-' || value, 'candidate-active-instance-' || value,
            'Unrelated active ' || value, $2, 'Owner', 'Codex', NOW(), NOW(), NOW()
       FROM generate_series(1, 1000) AS value`,
    [room.id, owner],
  );
  // The rollout explicitly analyzes the freshly materialized projection;
  // model that production planner contract after this synthetic bulk load.
  await pool!.query("ANALYZE message_thread_participant_agents");
  await pool!.query("ANALYZE room_agent_sessions");

  const continuationStartedAt = performance.now();
  const continuation = await addMessage!(room.id, "Human", "continue", {
    source: "browser",
    reply_to_message_id: root.id,
    thread_root_message_id: root.id,
  });
  const continuationMs = performance.now() - continuationStartedAt;
  assert.match(continuation.id, /^msg_\d+$/);
  const receiptCount = await pool!.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count
       FROM message_agent_receipts
      WHERE message_room_id = $1 AND message_number = $2`,
    [room.id, Number(continuation.id.slice(4))],
  );
  assert.equal(receiptCount.rows[0]?.count, 0);
  assert.ok(
    continuationMs < 500,
    `inactive history was scanned instead of probing from active identities (${continuationMs.toFixed(1)}ms)`,
  );
});
