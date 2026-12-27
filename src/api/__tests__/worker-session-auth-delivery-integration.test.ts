import assert from "node:assert/strict";
import test from "node:test";

import {
  createFencedRoomAgentSession,
  dbModule,
  getRoomAgentDeliverySessions,
  hashToken,
  markRoomAgentDeliveryConnected,
  ownerAccount,
  pool,
  requiresDatabase,
  seedHarness,
} from "./worker-session-auth.fixture.js";

const markRoomAgentDeliveryHeartbeat = dbModule?.markRoomAgentDeliveryHeartbeat;
const pauseDesktopRoomAgentDelivery = dbModule?.pauseDesktopRoomAgentDelivery;
const upsertDesktopRoomAgentDeliveryAndPresenceHeartbeat = dbModule?.upsertDesktopRoomAgentDeliveryAndPresenceHeartbeat;

test(
  "delivery connected writes reject a worker session that already ended",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    const { room, ended } = await seedHarness();
    if (!markRoomAgentDeliveryConnected) {
      throw new Error("DB-backed worker session tests require TEST_DB_URL");
    }
    await assert.rejects(
      markRoomAgentDeliveryConnected({
        room_id: room.id,
        actor_label: ended.actor_label,
        agent_key: ended.agent_key,
        agent_instance_id: ended.agent_instance_id,
        agent_session_id: ended.session_id,
        session_kind: "worker",
        runtime: "codex",
        display_name: ended.display_name,
        owner_label: "EmmyMay",
        ide_label: "Codex",
        credential_fence: { kind: "session_token", token_hash: hashToken(ended.session_token) },
        transport: "sse",
      }),
      { name: "InactiveRoomAgentDeliverySessionError" },
    );
  },
);

test(
  "rotating a stable worker session id fences the predecessor credential at delivery commit",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    const { room, worker } = await seedHarness();
    if (!createFencedRoomAgentSession || !markRoomAgentDeliveryConnected || !markRoomAgentDeliveryHeartbeat || !getRoomAgentDeliverySessions) {
      throw new Error("DB-backed worker session tests require TEST_DB_URL");
    }
    const deliveryInput = {
      room_id: room.id,
      actor_label: worker.actor_label,
      agent_key: worker.agent_key,
      agent_instance_id: worker.agent_instance_id,
      agent_session_id: worker.session_id,
      session_kind: "worker" as const,
      runtime: worker.runtime,
      display_name: worker.display_name,
      owner_label: worker.owner_label,
      ide_label: worker.ide_label,
      transport: "sse" as const,
    };
    await markRoomAgentDeliveryConnected({
      ...deliveryInput,
      delivery_instance_id: "predecessor-instance",
      credential_fence: { kind: "session_token", token_hash: hashToken(worker.session_token) },
    });
    const [rotation, staleReopen] = await Promise.allSettled([
      createFencedRoomAgentSession({
        room_id: room.id,
        session_kind: "worker",
        runtime: worker.runtime,
        actor_label: worker.actor_label,
        agent_key: worker.agent_key,
        agent_instance_id: worker.agent_instance_id,
        display_name: worker.display_name,
        owner_account_id: ownerAccount.id,
        owner_label: worker.owner_label,
        ide_label: worker.ide_label,
      }, {
        session_id: worker.session_id,
        session_token: worker.session_token,
      }),
      markRoomAgentDeliveryConnected({
        ...deliveryInput,
        credential_fence: { kind: "session_token", token_hash: hashToken(worker.session_token) },
      }),
    ]);
    assert.equal(rotation.status, "fulfilled");
    if (rotation.status !== "fulfilled") throw rotation.reason;
    const rotated = rotation.value;
    assert.equal(rotated.session.session_id, worker.session_id);
    assert.ok(
      staleReopen.status === "fulfilled"
      || (staleReopen.reason as { name?: string })?.name === "InactiveRoomAgentDeliverySessionError",
    );
    const afterRotation = await getRoomAgentDeliverySessions(room.id);
    assert.equal(
      afterRotation.find((delivery) => delivery.agent_session_id === worker.session_id)?.active_connection_count,
      0,
      "rotation retires a stale connection even when its reconnect raced on another DB connection",
    );
    const retiredInstances = await pool!.query<{ count: number }>(`
      SELECT count(*)::int AS count
      FROM room_agent_delivery_instances
      WHERE room_id = $1 AND delivery_key = $2
    `, [room.id, `agent_session:${worker.session_id}`]);
    assert.equal(retiredInstances.rows[0]?.count, 0, "rotation retires predecessor instance tokens atomically");

    await assert.rejects(markRoomAgentDeliveryConnected({
      ...deliveryInput,
      credential_fence: { kind: "session_token", token_hash: hashToken(worker.session_token) },
    }), { name: "InactiveRoomAgentDeliverySessionError" });
    await markRoomAgentDeliveryConnected({
      ...deliveryInput,
      delivery_instance_id: "successor-instance",
      credential_fence: {
        kind: "session_token",
        token_hash: hashToken(rotated.session.session_token),
      },
    });
    assert.equal(await markRoomAgentDeliveryHeartbeat({
      room_id: room.id,
      actor_label: worker.actor_label,
      agent_session_id: worker.session_id,
      delivery_instance_id: "successor-instance",
      credential_fence: {
        kind: "session_token",
        token_hash: hashToken(rotated.session.session_token),
      },
    }), true);
    const successorDelivery = await getRoomAgentDeliverySessions(room.id);
    assert.equal(
      successorDelivery.find((delivery) => delivery.agent_session_id === worker.session_id)?.active_connection_count,
      1,
    );
  },
);

test(
  "an inactive credential heartbeat immediately retires only its durable delivery projection",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    const { room, worker } = await seedHarness();
    if (!markRoomAgentDeliveryConnected || !markRoomAgentDeliveryHeartbeat || !pool) {
      throw new Error("DB-backed worker session tests require TEST_DB_URL");
    }
    const credentialFence = {
      kind: "session_token" as const,
      token_hash: hashToken(worker.session_token),
    };
    await markRoomAgentDeliveryConnected({
      room_id: room.id,
      actor_label: worker.actor_label,
      agent_key: worker.agent_key,
      agent_instance_id: worker.agent_instance_id,
      agent_session_id: worker.session_id,
      session_kind: "worker",
      runtime: worker.runtime,
      display_name: worker.display_name,
      owner_label: worker.owner_label,
      ide_label: worker.ide_label,
      credential_fence: credentialFence,
      transport: "sse",
    });

    // Model natural expiry/revocation without running the normal retirement
    // helper: the next exact-fingerprint heartbeat is the durable backstop.
    await pool.query(
      "UPDATE room_agent_sessions SET ended_at = NOW() WHERE room_id = $1 AND session_id = $2",
      [room.id, worker.session_id],
    );
    assert.equal(await markRoomAgentDeliveryHeartbeat({
      room_id: room.id,
      actor_label: worker.actor_label,
      agent_session_id: worker.session_id,
      credential_fence: credentialFence,
    }), false);

    const projection = await pool.query<{ active_connection_count: number }>(`
      SELECT active_connection_count
      FROM room_agent_delivery_sessions
      WHERE room_id = $1 AND agent_session_id = $2
    `, [room.id, worker.session_id]);
    assert.equal(projection.rows[0]?.active_connection_count, 0);
  },
);

test(
  "new instance accounting survives a summary-only retirement from an older API binary",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    const { room, worker } = await seedHarness();
    if (!markRoomAgentDeliveryConnected || !markRoomAgentDeliveryHeartbeat || !getRoomAgentDeliverySessions || !pool) {
      throw new Error("DB-backed worker session tests require TEST_DB_URL");
    }
    const deliveryInput = {
      room_id: room.id,
      actor_label: worker.actor_label,
      agent_key: worker.agent_key,
      agent_instance_id: worker.agent_instance_id,
      agent_session_id: worker.session_id,
      session_kind: "worker" as const,
      runtime: worker.runtime,
      display_name: worker.display_name,
      owner_label: worker.owner_label,
      ide_label: worker.ide_label,
      transport: "sse" as const,
      credential_fence: { kind: "session_token" as const, token_hash: hashToken(worker.session_token) },
    };
    await markRoomAgentDeliveryConnected({
      ...deliveryInput,
      delivery_instance_id: "mixed-version-predecessor",
    });

    // This is the exact pre-0080 retirement shape: the old binary resets the
    // aggregate projection but cannot know about the new instance table.
    await pool.query(`
      UPDATE room_agent_delivery_sessions
      SET active_connection_count = 0,
          last_disconnected_at = NOW(),
          reconnect_grace_expires_at = NOW(),
          updated_at = NOW()
      WHERE room_id = $1 AND delivery_key = $2
    `, [room.id, `agent_session:${worker.session_id}`]);

    await markRoomAgentDeliveryConnected({
      ...deliveryInput,
      delivery_instance_id: "mixed-version-successor",
    });
    await pool.query(`
      UPDATE room_agent_delivery_instances
      SET updated_at = NOW() - INTERVAL '2 minutes'
      WHERE room_id = $1
        AND delivery_key = $2
        AND instance_id = 'mixed-version-predecessor'
    `, [room.id, `agent_session:${worker.session_id}`]);

    assert.equal(await markRoomAgentDeliveryHeartbeat({
      room_id: room.id,
      actor_label: worker.actor_label,
      agent_session_id: worker.session_id,
      delivery_instance_id: "mixed-version-successor",
      credential_fence: deliveryInput.credential_fence,
    }), true);
    const deliveries = await getRoomAgentDeliverySessions(room.id);
    assert.equal(
      deliveries.find((delivery) => delivery.agent_session_id === worker.session_id)?.active_connection_count,
      1,
      "removing the unknown predecessor cannot subtract the live successor below its instance floor",
    );
  },
);

test(
  "desktop presence heartbeat and credential rotation converge atomically",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    const { room, worker } = await seedHarness();
    if (!createFencedRoomAgentSession || !upsertDesktopRoomAgentDeliveryAndPresenceHeartbeat || !pool) {
      throw new Error("DB-backed worker session tests require TEST_DB_URL");
    }
    const oldFence = { kind: "session_token" as const, token_hash: hashToken(worker.session_token) };
    const heartbeatInput = {
      room_id: room.id,
      actor_label: worker.actor_label,
      agent_key: worker.agent_key,
      agent_instance_id: worker.agent_instance_id,
      agent_session_id: worker.session_id,
      session_kind: "worker" as const,
      runtime: worker.runtime,
      display_name: worker.display_name,
      owner_label: worker.owner_label,
      ide_label: worker.ide_label,
      credential_fence: oldFence,
      presence: {
        status: "working" as const,
        status_text: "old credential heartbeat",
      },
    };
    await upsertDesktopRoomAgentDeliveryAndPresenceHeartbeat(heartbeatInput);

    // FOR SHARE credential validation is retained through both delivery and
    // presence writes. Rotation either wins first (old heartbeat rejects) or
    // waits, then retires both projections after the heartbeat commits.
    const [rotation, staleHeartbeat] = await Promise.allSettled([
      createFencedRoomAgentSession({
        room_id: room.id,
        session_kind: "worker",
        runtime: worker.runtime,
        actor_label: worker.actor_label,
        agent_key: worker.agent_key,
        agent_instance_id: worker.agent_instance_id,
        display_name: worker.display_name,
        owner_account_id: ownerAccount.id,
        owner_label: worker.owner_label,
        ide_label: worker.ide_label,
      }, {
        session_id: worker.session_id,
        session_token: worker.session_token,
      }),
      upsertDesktopRoomAgentDeliveryAndPresenceHeartbeat(heartbeatInput),
    ]);
    assert.equal(rotation.status, "fulfilled");
    assert.ok(
      staleHeartbeat.status === "fulfilled"
      || (staleHeartbeat.reason as { name?: string })?.name === "InactiveRoomAgentDeliverySessionError",
    );
    const projections = await pool.query<{
      active_connection_count: number;
      presence_count: number;
    }>(`
      SELECT
        COALESCE(MAX(d.active_connection_count), 0)::int AS active_connection_count,
        (SELECT COUNT(*)::int FROM room_agent_presence p
          WHERE p.room_id = $1 AND p.agent_session_id = $2) AS presence_count
      FROM room_agent_delivery_sessions d
      WHERE d.room_id = $1 AND d.agent_session_id = $2
    `, [room.id, worker.session_id]);
    assert.deepEqual(projections.rows[0], {
      active_connection_count: 0,
      presence_count: 0,
    });
  },
);

test(
  "desktop delivery signal sequence rejects a pause that commits after a newer resume",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    const { room, worker } = await seedHarness();
    if (!pauseDesktopRoomAgentDelivery || !upsertDesktopRoomAgentDeliveryAndPresenceHeartbeat || !pool) {
      throw new Error("DB-backed worker session tests require TEST_DB_URL");
    }
    const credentialFence = {
      kind: "session_token" as const,
      token_hash: hashToken(worker.session_token),
    };
    const delivery = {
      room_id: room.id,
      actor_label: worker.actor_label,
      agent_key: worker.agent_key,
      agent_instance_id: worker.agent_instance_id,
      agent_session_id: worker.session_id,
      session_kind: "worker" as const,
      runtime: worker.runtime,
      display_name: worker.display_name,
      owner_label: worker.owner_label,
      ide_label: worker.ide_label,
      credential_fence: credentialFence,
    };
    await pauseDesktopRoomAgentDelivery({
      ...delivery,
      desktop_signal_sequence: 1,
      presence: {
        ...delivery,
        status: "idle",
        status_text: "room closed",
      },
    });
    await upsertDesktopRoomAgentDeliveryAndPresenceHeartbeat({
      ...delivery,
      desktop_signal_sequence: 2,
      presence: {
        status: "idle",
        status_text: "resumed",
      },
    });
    await assert.rejects(
      pauseDesktopRoomAgentDelivery({
        ...delivery,
        desktop_signal_sequence: 1,
        presence: {
          ...delivery,
          status: "idle",
          status_text: "late stale pause",
        },
      }),
      (error: unknown) => (
        error instanceof Error
        && error.name === "StaleDesktopRoomAgentDeliverySignalError"
        && (error as Error & { currentSequence?: number }).currentSequence === 2
      ),
    );
    const current = await pool.query<{
      active_connection_count: number;
      desktop_signal_sequence: number;
      status_text: string | null;
    }>(`
      SELECT d.active_connection_count, d.desktop_signal_sequence, p.status_text
      FROM room_agent_delivery_sessions d
      LEFT JOIN room_agent_presence p
        ON p.room_id = d.room_id AND p.agent_session_id = d.agent_session_id
      WHERE d.room_id = $1 AND d.agent_session_id = $2
    `, [room.id, worker.session_id]);
    assert.deepEqual(current.rows[0], {
      active_connection_count: 1,
      desktop_signal_sequence: 2,
      status_text: "resumed",
    });
  },
);
