import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  addMessage,
  agentIdentity,
  agents,
  type CreatedSession,
  createResponseRecorder,
  createTask,
  createTaskLease,
  db,
  dbModule,
  endRoomAgentSession,
  getRoomAgentDeliverySessions,
  hashToken,
  invoke,
  markRoomAgentDeliveryConnected,
  migrationsFolder,
  ownerAccount,
  ownerTokenRequest,
  pickLocalCodename,
  pool,
  registerRoutesForRoom,
  requestWithDeliveryHeaders,
  requiresDatabase,
  seedHarness,
  sessionCredentials,
  sleep,
  updateTask,
} from "./worker-session-auth.fixture.js";

function createPendingResponseRecorder() {
  let resolveSettled!: (response: ReturnType<typeof createResponseRecorder>) => void;
  const settled = new Promise<ReturnType<typeof createResponseRecorder>>((resolve) => {
    resolveSettled = resolve;
  });
  const response = createResponseRecorder();
  response.json = function json(payload: unknown) {
    this.body = payload;
    resolveSettled(this);
    return this;
  };
  return { response, settled };
}

test("durable MCP workers keep identity and name through retries, crashes, and clean reconnects", {
  skip: requiresDatabase,
}, async () => {
  const { room } = await seedHarness();
  const handlers = registerRoutesForRoom(room);
  const register = handlers.post.get("/^\\/rooms\\/(.+)\\/agent-sessions$/");
  const disconnect = handlers.post.get("/^\\/rooms\\/(.+)\\/agent-sessions\\/([^/]+)\\/disconnect$/");
  const body = {
    actor_key: agentIdentity.canonical_key, display_name: "Atlas", requested_base_display_name: "Atlas",
    agent_instance_id: `worker_${"a".repeat(32)}`, session_kind: "worker", ide_label: "Agent",
    runtime: "codex", connection_token: "a".repeat(43),
  };
  const joinWorker = (value: Record<string, unknown>) => invoke(register, ownerTokenRequest(value, { params: { 0: room.id } }));
  const first = await joinWorker(body);
  assert.equal(first.statusCode, 201, JSON.stringify(first.body));
  let current = first.body as CreatedSession;
  const task = await createTask!(room.id, "Durable chat owns its work across reconnects", "Human");
  await updateTask!(room.id, task.id, { status: "accepted" });
  const assigned = await invoke(handlers.patch.get("/^\\/rooms\\/(.+)\\/tasks\\/([^/]+)$/"),
    ownerTokenRequest({ status: "assigned", assignee: current.actor_label, ...sessionCredentials(current) },
      { params: { 0: room.id, 1: task.id }, query: {} }));
  assert.equal(assigned.statusCode, 200, JSON.stringify(assigned.body));
  await createTaskLease!({ room_id: room.id, task_id: task.id, kind: "work", agent_key: current.agent_key,
    agent_session_id: current.session_id, actor_label: current.actor_label, created_by: "durable_worker_test" });
  const retry = await joinWorker(body);
  assert.equal(retry.statusCode, 201, JSON.stringify(retry.body));
  assert.equal((retry.body as CreatedSession).session_id, current.session_id);
  assert.equal((retry.body as CreatedSession).session_token, current.session_token);

  // A stale heartbeat is never sufficient proof to take over a durable worker.
  await pool!.query("UPDATE room_agent_sessions SET last_seen_at = NOW() - INTERVAL '1 day' WHERE session_id = $1", [current.session_id]);
  assert.equal((await joinWorker({ ...body, connection_token: "b".repeat(43) })).statusCode, 409);
  for (let i = 0; i < 4; i++) {
    const old = current;
    if (i % 2 === 0) {
      const ended = await invoke(disconnect, ownerTokenRequest(sessionCredentials(old), { params: { 0: room.id, 1: old.session_id } }));
      assert.equal(ended.statusCode, 200, JSON.stringify(ended.body));
    }
    const resumed = await joinWorker({ ...body, display_name: "Ignored rename", connection_token: String(i).repeat(43),
      replace_agent_session_id: old.session_id, replace_agent_session_token: old.session_token });
    assert.equal(resumed.statusCode, 201, JSON.stringify(resumed.body));
    current = resumed.body as CreatedSession;
    assert.equal(current.session_id, old.session_id);
    assert.equal(current.agent_key, old.agent_key);
    assert.equal(current.display_name, "Atlas");
    assert.equal(current.actor_label, old.actor_label);
    assert.notEqual(current.session_token, old.session_token);
    // A delayed disconnect authenticated before rotation must not end its successor.
    assert.equal(await endRoomAgentSession!({ session_id: old.session_id, room_id: room.id,
      credential_fence: { kind: "session_token", token_hash: hashToken(old.session_token) } }), null);
    const staleDisconnect = await invoke(disconnect, ownerTokenRequest(sessionCredentials(old), { params: { 0: room.id, 1: old.session_id } }));
    assert.ok([401, 403].includes(staleDisconnect.statusCode), JSON.stringify(staleDisconnect.body));
  }
  const rows = await pool!.query("SELECT * FROM room_agent_sessions WHERE agent_instance_id = $1", [body.agent_instance_id]);
  assert.equal(rows.rowCount, 1, "reconnects do not add historical worker rows");
  assert.equal(rows.rows[0].ended_at, null);
  const continued = await invoke(handlers.patch.get("/^\\/rooms\\/(.+)\\/tasks\\/([^/]+)$/"),
    ownerTokenRequest({ status: "in_progress", ...sessionCredentials(current) },
      { params: { 0: room.id, 1: task.id }, query: {} }));
  assert.equal(continued.statusCode, 200, JSON.stringify(continued.body));
  const leases = await pool!.query("SELECT agent_session_id FROM task_leases WHERE task_id = $1 AND status = 'active'", [task.id]);
  assert.deepEqual(leases.rows, [{ agent_session_id: current.session_id }]);
});

test("separate durable chats reserve different names even when one is offline", { skip: requiresDatabase }, async () => {
  const { room } = await seedHarness();
  const handlers = registerRoutesForRoom(room);
  const register = handlers.post.get("/^\\/rooms\\/(.+)\\/agent-sessions$/");
  const joinWorker = (value: Record<string, unknown>) => invoke(register, ownerTokenRequest(value, { params: { 0: room.id } }));
  const now = new Date().toISOString();
  const secondKey = "EmmyMay/second-chat";
  await db!.insert(agents!).values({ ...agentIdentity, id: "agent_second_chat", canonical_key: secondKey,
    name: "second-chat", created_at: now, updated_at: now });
  const common = { display_name: "Atlas", requested_base_display_name: "Atlas", session_kind: "worker", runtime: "codex", ide_label: "Agent" };
  const first = await joinWorker({ ...common, actor_key: agentIdentity.canonical_key,
    agent_instance_id: `worker_${"a".repeat(32)}`, connection_token: "a".repeat(43) });
  assert.equal(first.statusCode, 201, JSON.stringify(first.body));
  const one = first.body as CreatedSession;
  await endRoomAgentSession!({ room_id: room.id, session_id: one.session_id });
  const second = await joinWorker({ ...common, actor_key: secondKey,
    agent_instance_id: `worker_${"b".repeat(32)}`, connection_token: "b".repeat(43) });
  assert.equal(second.statusCode, 201, JSON.stringify(second.body));
  const two = second.body as CreatedSession;
  assert.notEqual(two.agent_key, one.agent_key);
  assert.notEqual(two.display_name, one.display_name);
  assert.notEqual(two.session_id, one.session_id);
  const resumed = await joinWorker({ ...common, actor_key: one.agent_key, agent_instance_id: one.agent_instance_id,
    connection_token: "c".repeat(43), replace_agent_session_id: one.session_id, replace_agent_session_token: one.session_token });
  assert.equal(resumed.statusCode, 201, JSON.stringify(resumed.body));
  assert.equal((resumed.body as CreatedSession).display_name, one.display_name);
});

test("concurrent durable registration retries converge on one connection", { skip: requiresDatabase }, async () => {
  const { room } = await seedHarness();
  const handlers = registerRoutesForRoom(room);
  const register = handlers.post.get("/^\\/rooms\\/(.+)\\/agent-sessions$/");
  const body = { actor_key: agentIdentity.canonical_key, display_name: "Juniper", session_kind: "worker",
    agent_instance_id: `worker_${"c".repeat(32)}`, connection_token: "c".repeat(43) };
  const replies = await Promise.all(Array.from({ length: 4 }, () => invoke(register, ownerTokenRequest(body, { params: { 0: room.id } }))));
  for (const result of replies) assert.equal(result.statusCode, 201, JSON.stringify(result.body));
  assert.equal(new Set(replies.map((result) => (result.body as CreatedSession).session_id)).size, 1);
  assert.equal(new Set(replies.map((result) => (result.body as CreatedSession).display_name)).size, 1);
});

test(
  "agent session registration creates independent workers for reused MCP identity",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    const { room, worker } = await seedHarness();
    const handlers = registerRoutesForRoom(room);
    const registerHandler = handlers.post.get("/^\\/rooms\\/(.+)\\/agent-sessions$/");

    if (!markRoomAgentDeliveryConnected || !getRoomAgentDeliverySessions) {
      throw new Error("DB-backed worker session tests require TEST_DB_URL");
    }
    await markRoomAgentDeliveryConnected({
      room_id: room.id,
      actor_label: worker.actor_label,
      agent_key: worker.agent_key,
      agent_instance_id: worker.agent_instance_id,
      agent_session_id: worker.session_id,
      session_kind: "worker",
      runtime: "codex",
      display_name: worker.display_name,
      owner_label: "EmmyMay",
      ide_label: "Codex",
      credential_fence: { kind: "session_token", token_hash: hashToken(worker.session_token) },
      transport: "long_poll",
    });
    const registrationBody = {
      actor_key: worker.agent_key,
      actor_label: worker.actor_label,
      display_name: worker.display_name,
      ide_label: "Antigravity",
      session_kind: "worker",
      runtime: "antigravity",
      repo_branch: "codex/git-rooms",
    };
    const [secondRegistration, thirdRegistration] = await Promise.all([
      invoke(
        registerHandler,
        ownerTokenRequest({
          ...registrationBody,
          agent_instance_id: "different-antigravity-instance-2",
        }, { params: { 0: room.id } })
      ),
      invoke(
        registerHandler,
        ownerTokenRequest({
          ...registrationBody,
          agent_instance_id: "different-antigravity-instance-3",
        }, { params: { 0: room.id } })
      ),
    ]);

    assert.equal(secondRegistration.statusCode, 201, JSON.stringify(secondRegistration.body));
    const secondSession = secondRegistration.body as {
      session_id?: string;
      session_token?: string;
      display_name?: string;
      repo_branch?: string | null;
    };
    assert.ok(secondSession.session_id);
    assert.notEqual(secondSession.session_id, worker.session_id);
    assert.equal(secondSession.repo_branch, "codex/git-rooms");

    assert.equal(thirdRegistration.statusCode, 201, JSON.stringify(thirdRegistration.body));
    const thirdSession = thirdRegistration.body as {
      session_id?: string;
      session_token?: string;
      display_name?: string;
      repo_branch?: string | null;
    };
    assert.ok(thirdSession.session_id);
    assert.notEqual(thirdSession.session_id, worker.session_id);
    assert.notEqual(thirdSession.session_id, secondSession.session_id);
    assert.equal(thirdSession.repo_branch, "codex/git-rooms");
    // Concurrent same-name registrations each receive their own codename;
    // a held name is never decorated with a number.
    assert.deepEqual(
      [secondSession.display_name, thirdSession.display_name].sort(),
      [
        pickLocalCodename(`${worker.agent_key}:1`).display_name,
        pickLocalCodename(`${worker.agent_key}:2`).display_name,
      ].sort()
    );
    for (const displayName of [secondSession.display_name, thirdSession.display_name]) {
      assert.match(displayName ?? "", /^[A-Za-z]+$/, "a collision name is one mentionable word");
      assert.notEqual(displayName, worker.display_name);
    }

    const oldDeliverySession = (await getRoomAgentDeliverySessions(room.id))
      .find((session) => session.agent_session_id === worker.session_id);
    assert.equal(oldDeliverySession?.active_connection_count, 1);
    assert.equal(oldDeliverySession?.reconnect_grace_expires_at, null);

    const oldSessionMessage = await invoke(
      handlers.post.get("/^\\/rooms\\/(.+)\\/messages$/"),
      ownerTokenRequest(
        {
          text: "original worker session can still write",
          ...sessionCredentials(worker),
        },
        { params: { 0: room.id } }
      )
    );
    assert.equal(oldSessionMessage.statusCode, 201);

    const thirdMessage = await invoke(
      handlers.post.get("/^\\/rooms\\/(.+)\\/messages$/"),
      ownerTokenRequest(
        {
          text: "new worker session can write independently",
          agent_session_id: thirdSession.session_id,
          agent_session_token: thirdSession.session_token,
        },
        { params: { 0: room.id } }
      )
    );
    assert.equal(thirdMessage.statusCode, 201);

    const thirdPresence = await invoke(
      handlers.post.get("/^\\/rooms\\/(.+)\\/presence$/"),
      ownerTokenRequest(
        {
          status: "working",
          status_text: "branch-aware worker session is active",
          agent_session_id: thirdSession.session_id,
          agent_session_token: thirdSession.session_token,
        },
        { params: { 0: room.id } }
      )
    );
    assert.equal(thirdPresence.statusCode, 200);
    assert.equal((thirdPresence.body as { repo_branch?: string | null }).repo_branch, "codex/git-rooms");
  }
);

test(
  "same-instance registration rotates with exact prior credentials or stale expiry",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    const { room } = await seedHarness();
    const handlers = registerRoutesForRoom(room);
    const registerHandler = handlers.post.get("/^\\/rooms\\/(.+)\\/agent-sessions$/");
    if (!markRoomAgentDeliveryConnected || !getRoomAgentDeliverySessions || !pool || !createTask || !createTaskLease || !updateTask || !addMessage) {
      throw new Error("DB-backed worker session tests require TEST_DB_URL");
    }

    const registrationBody = {
      actor_key: agentIdentity.canonical_key,
      display_name: "SwiftCrest",
      requested_base_display_name: "SwiftCrest",
      ide_label: "Agent",
      agent_instance_id: "same-instance-reconnect",
      session_kind: "worker",
      runtime: "codex",
      registration_liveness: {
        host_id: "host_swiftcrest",
        liveness_capability: "codex_app_server_runtime_stream",
        tool_bridge_id: "bridge_swiftcrest",
      },
    };

    const first = await invoke(
      registerHandler,
      ownerTokenRequest(registrationBody, { params: { 0: room.id } })
    );
    assert.equal(first.statusCode, 201, JSON.stringify(first.body));
    const firstSession = first.body as CreatedSession;
    assert.equal(firstSession.display_name, "SwiftCrest");
    await markRoomAgentDeliveryConnected({
      room_id: room.id,
      actor_label: firstSession.actor_label,
      agent_key: firstSession.agent_key,
      agent_instance_id: firstSession.agent_instance_id,
      agent_session_id: firstSession.session_id,
      session_kind: "worker",
      runtime: "codex",
      display_name: firstSession.display_name,
      owner_label: agentIdentity.owner_label,
      ide_label: "Agent",
      credential_fence: { kind: "session_token", token_hash: hashToken(firstSession.session_token) },
      transport: "long_poll",
    });
    const firstPresence = await invoke(
      handlers.post.get("/^\\/rooms\\/(.+)\\/presence$/"),
      ownerTokenRequest({
        status: "working",
        status_text: "first SwiftCrest transport",
        ...sessionCredentials(firstSession),
      }, { params: { 0: room.id } }),
    );
    assert.equal(firstPresence.statusCode, 200, JSON.stringify(firstPresence.body));
    const proposedContinuityTask = await createTask(room.id, "SwiftCrest continuity", "Human");
    const continuityTask = await updateTask(room.id, proposedContinuityTask.id, { status: "accepted" });
    assert.ok(continuityTask);
    const assignedContinuityTask = await invoke(
      handlers.patch.get("/^\\/rooms\\/(.+)\\/tasks\\/([^/]+)$/"),
      ownerTokenRequest({
        status: "assigned",
        assignee: firstSession.actor_label,
        ...sessionCredentials(firstSession),
      }, { params: { 0: room.id, 1: continuityTask.id }, query: {} }),
    );
    assert.equal(assignedContinuityTask.statusCode, 200, JSON.stringify(assignedContinuityTask.body));
    await createTaskLease({
      room_id: room.id,
      task_id: continuityTask.id,
      kind: "work",
      agent_key: firstSession.agent_key,
      agent_session_id: firstSession.session_id,
      actor_label: firstSession.actor_label,
      created_by: "task_85_test",
    });
    const assignmentNow = new Date().toISOString();
    await pool.query(
      `INSERT INTO board_manager_assignments
        (id, room_id, agent_session_id, agent_key, actor_label, runtime_source,
         assigned_by, status, last_heartbeat_at, released_by, release_reason,
         released_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'external', 'task_85_test', 'active',
         $6, NULL, NULL, NULL, $6, $6)`,
      [
        "board_manager_task85_continuity",
        room.id,
        firstSession.session_id,
        firstSession.agent_key,
        firstSession.actor_label,
        assignmentNow,
      ],
    );
    const baselineMessage = await addMessage(room.id, "Human", "task_85 pending-poll baseline");
    const predecessorPollHandler = handlers.get.get("/^\\/rooms\\/(.+)\\/messages\\/poll$/");
    assert.ok(predecessorPollHandler, "expected long-poll route handler to be registered");
    const predecessorPollRecorder = createPendingResponseRecorder();
    await predecessorPollHandler(
      requestWithDeliveryHeaders(firstSession, {
        params: { 0: room.id },
        query: { after: baselineMessage.id, timeout: "5000" },
      }),
      predecessorPollRecorder.response,
    );
    const pollBeforeRotation = await Promise.race([
      predecessorPollRecorder.settled.then(() => "settled" as const),
      sleep(50).then(() => "pending" as const),
    ]);
    assert.equal(pollBeforeRotation, "pending", "predecessor poll is live before rotation");

    // The exact prior credential is the reconnect proof. It rotates behind
    // the instance fence and keeps the base display name.
    const resumed = await invoke(
      registerHandler,
      ownerTokenRequest({
        ...registrationBody,
        replace_agent_session_id: firstSession.session_id,
        replace_agent_session_token: firstSession.session_token,
      }, { params: { 0: room.id } })
    );
    assert.equal(resumed.statusCode, 201, JSON.stringify(resumed.body));
    const resumedSession = resumed.body as CreatedSession;
    assert.equal(resumedSession.display_name, "SwiftCrest");
    assert.equal(
      resumedSession.session_id,
      firstSession.session_id,
      "credential rotation preserves every session-bound authority reference",
    );
    assert.notEqual(resumedSession.session_token, firstSession.session_token);
    const disconnectedPredecessorPoll = await Promise.race([
      predecessorPollRecorder.settled,
      sleep(1_000).then(() => null),
    ]);
    assert.ok(disconnectedPredecessorPoll, "rotation wakes the already-authenticated predecessor poll");
    assert.equal(disconnectedPredecessorPoll.statusCode, 200);
    assert.deepEqual(
      (disconnectedPredecessorPoll.body as { messages?: unknown[] }).messages,
      [],
      "the predecessor transport closes without consuming a successor message",
    );

    const afterResume = await pool.query<{
      session_id: string;
      ended_at: string | null;
    }>(
      `SELECT session_id, ended_at
         FROM room_agent_sessions
        WHERE room_id = $1 AND agent_key = $2 AND agent_instance_id = $3
        ORDER BY created_at`,
      [room.id, agentIdentity.canonical_key, registrationBody.agent_instance_id],
    );
    assert.equal(afterResume.rows.length, 1);
    assert.equal(afterResume.rows[0]?.session_id, firstSession.session_id);
    assert.equal(afterResume.rows[0]?.ended_at, null);
    assert.equal(afterResume.rows.filter((row) => row.ended_at === null).length, 1);
    const deliveries = await getRoomAgentDeliverySessions(room.id);
    assert.equal(
      deliveries.find((delivery) => delivery.agent_session_id === firstSession.session_id)?.active_connection_count,
      0,
      "the replaced session cannot keep a duplicate delivery channel",
    );
    const resumedPresence = await invoke(
      handlers.post.get("/^\\/rooms\\/(.+)\\/presence$/"),
      ownerTokenRequest({
        status: "working",
        status_text: "resumed SwiftCrest transport",
        ...sessionCredentials(resumedSession),
      }, { params: { 0: room.id } }),
    );
    assert.equal(resumedPresence.statusCode, 200, JSON.stringify(resumedPresence.body));
    assert.equal(
      (resumedPresence.body as { agent_session_id?: string }).agent_session_id,
      resumedSession.session_id,
      "the replacement owns the single current presence projection",
    );
    const rejectedPredecessorWrite = await invoke(
      handlers.post.get("/^\\/rooms\\/(.+)\\/messages$/"),
      ownerTokenRequest({
        text: "old SwiftCrest credential must be fenced",
        ...sessionCredentials(firstSession),
      }, { params: { 0: room.id } }),
    );
    assert.equal(rejectedPredecessorWrite.statusCode, 401, JSON.stringify(rejectedPredecessorWrite.body));
    const resumedTaskUpdate = await invoke(
      handlers.patch.get("/^\\/rooms\\/(.+)\\/tasks\\/([^/]+)$/"),
      ownerTokenRequest({
        status: "in_progress",
        ...sessionCredentials(resumedSession),
      }, { params: { 0: room.id, 1: continuityTask.id }, query: {} }),
    );
    assert.equal(resumedTaskUpdate.statusCode, 200, JSON.stringify(resumedTaskUpdate.body));
    assert.equal((resumedTaskUpdate.body as { status?: string }).status, "in_progress");
    const continuityAuthority = await pool.query<{
      active_leases: string;
      lease_session_id: string | null;
      manager_session_id: string | null;
    }>(
      `SELECT
         (SELECT COUNT(*)::text FROM task_leases WHERE task_id = $1 AND status = 'active') AS active_leases,
         (SELECT agent_session_id FROM task_leases WHERE task_id = $1 AND status = 'active' LIMIT 1) AS lease_session_id,
         (SELECT agent_session_id FROM board_manager_assignments WHERE room_id = $2 AND status = 'active' LIMIT 1) AS manager_session_id`,
      [continuityTask.id, room.id],
    );
    assert.deepEqual(continuityAuthority.rows[0], {
      active_leases: "1",
      lease_session_id: resumedSession.session_id,
      manager_session_id: resumedSession.session_id,
    });

    // A separate live transport cannot steal the instance with a public
    // session id and a forged credential, even if it copies the bridge label.
    const foreignFresh = await invoke(
      registerHandler,
      ownerTokenRequest({
        ...registrationBody,
        replace_agent_session_id: resumedSession.session_id,
        replace_agent_session_token: "forged-session-secret",
      }, { params: { 0: room.id } })
    );
    assert.equal(foreignFresh.statusCode, 409, JSON.stringify(foreignFresh.body));
    assert.equal(
      (foreignFresh.body as { code?: string }).code,
      "agent_instance_already_active",
    );
    const currentAfterConflict = await pool.query<{ ended_at: string | null }>(
      "SELECT ended_at FROM room_agent_sessions WHERE session_id = $1",
      [resumedSession.session_id],
    );
    assert.equal(currentAfterConflict.rows[0]?.ended_at, null);

    const partialProof = await invoke(
      registerHandler,
      ownerTokenRequest({
        ...registrationBody,
        replace_agent_session_id: resumedSession.session_id,
      }, { params: { 0: room.id } })
    );
    assert.equal(partialProof.statusCode, 400, JSON.stringify(partialProof.body));
    assert.equal(
      (partialProof.body as { code?: string }).code,
      "invalid_agent_session_replacement_proof",
    );

    // Once heartbeat freshness expires, a successor without the old secret
    // may reclaim the crashed instance. This covers missed disconnect/restart
    // recovery without weakening the fresh-session fence.
    await pool.query(
      "UPDATE room_agent_sessions SET last_seen_at = NOW() - INTERVAL '3 minutes' WHERE session_id = $1",
      [resumedSession.session_id],
    );
    const staleReplacement = await invoke(
      registerHandler,
      ownerTokenRequest({
        ...registrationBody,
        registration_liveness: {
          ...registrationBody.registration_liveness,
          tool_bridge_id: "bridge_successor_after_crash",
        },
      }, { params: { 0: room.id } })
    );
    assert.equal(staleReplacement.statusCode, 201, JSON.stringify(staleReplacement.body));
    assert.equal((staleReplacement.body as CreatedSession).display_name, "SwiftCrest");

    // Simultaneous first registration from two distinct transports is
    // serialized by the instance fence: exactly one wins and one fails.
    const concurrentBase = {
      ...registrationBody,
      display_name: "CedarRun",
      requested_base_display_name: "CedarRun",
      agent_instance_id: "concurrent-same-instance",
    };
    const concurrentResults = await Promise.all([
      invoke(registerHandler, ownerTokenRequest({
        ...concurrentBase,
        registration_liveness: {
          ...registrationBody.registration_liveness,
          tool_bridge_id: "bridge_concurrent_a",
        },
      }, { params: { 0: room.id } })),
      invoke(registerHandler, ownerTokenRequest({
        ...concurrentBase,
        registration_liveness: {
          ...registrationBody.registration_liveness,
          tool_bridge_id: "bridge_concurrent_b",
        },
      }, { params: { 0: room.id } })),
    ]);
    assert.deepEqual(
      concurrentResults.map((result) => result.statusCode).sort(),
      [201, 409],
    );
    const concurrentActive = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM room_agent_sessions
        WHERE room_id = $1 AND agent_key = $2 AND agent_instance_id = $3 AND ended_at IS NULL`,
      [room.id, agentIdentity.canonical_key, concurrentBase.agent_instance_id],
    );
    assert.equal(concurrentActive.rows[0]?.count, "1");
  }
);

test("chosen avatar stays on durable identity and authenticated room projections, never routing labels", { skip: requiresDatabase }, async () => {
  const { room, worker } = await seedHarness();
  const { registerAgentIdentity, getMessages, getRoomAgentPresence, getRoomParticipants, upsertRoomAgentPresence, upsertRoomParticipant } = dbModule!;
  // The additive migration preserves identities that predate avatars.
  await pool!.query('ALTER TABLE agents DROP COLUMN avatar');
  const { readFile } = await import("node:fs/promises");
  await pool!.query(await readFile(path.join(migrationsFolder, "0149_agent_avatar.sql"), "utf8"));
  const input = { owner_account_id: ownerAccount.id, owner_login: agentIdentity.owner_login, owner_label: agentIdentity.owner_label, name: agentIdentity.name, display_name: "Atlas" };
  const avatar = { kind: "character", character: "orbit", color: "sage" } as const;
  const chosen = await registerAgentIdentity({ ...input, avatar });
  assert.equal(chosen.canonical_key, agentIdentity.canonical_key);
  assert.equal(chosen.id, agentIdentity.id);
  const preserved = await registerAgentIdentity(input);
  assert.deepEqual(preserved.avatar, avatar, "old callers must not erase presentation");
  await assert.rejects(registerAgentIdentity({ ...input, avatar: { kind: "image", dataUrl: "https://example.com/avatar.png" } }), /avatar/);
  await assert.rejects(registerAgentIdentity({ ...input, owner_account_id: "another-owner", avatar: { kind: "initials", color: "rose" } }), /owner identity/);
  await upsertRoomParticipant({ room_id: room.id, participant_key: "agent:avatar", kind: "agent", agent_key: worker.agent_key, display_name: worker.display_name, actor_label: worker.actor_label });
  await upsertRoomAgentPresence({ room_id: room.id, actor_label: worker.actor_label, agent_key: worker.agent_key, agent_session_id: worker.session_id, session_kind: "worker", runtime: "codex", display_name: worker.display_name, status: "idle" });
  await markRoomAgentDeliveryConnected!({ room_id: room.id, actor_label: worker.actor_label, agent_key: worker.agent_key,
    agent_instance_id: worker.agent_instance_id, agent_session_id: worker.session_id, session_kind: "worker", runtime: "codex",
    display_name: worker.display_name, owner_label: agentIdentity.owner_label, ide_label: "Codex", transport: "long_poll",
    credential_fence: { kind: "session_token", token_hash: hashToken(worker.session_token) } });
  assert.deepEqual((await getRoomAgentPresence(room.id)).find(row => row.agent_key === worker.agent_key)?.avatar, avatar);
  assert.deepEqual((await getRoomParticipants(room.id)).find(row => row.agent_key === worker.agent_key)?.avatar, avatar);
  const first = await addMessage!(room.id, worker.actor_label, "Hello", { source: "agent", publisher_agent_key: worker.agent_key, publisher_agent_session_id: worker.session_id, account_id: ownerAccount.id });
  await addMessage!(room.id, "Human", "Reply", { source: "browser", reply_to_message_id: first.id, account_id: ownerAccount.id });
  await addMessage!(room.id, worker.actor_label, "Same label, no authority", { source: "agent" });
  const page = await getMessages(room.id);
  assert.deepEqual(page.messages.find(message => message.id === first.id)?.agent_identity?.avatar, avatar);
  assert.deepEqual(page.messages.find(message => message.text === "Reply")?.reply_to?.agent_identity?.avatar, avatar);
  assert.equal(page.messages.find(message => message.text === "Same label, no authority")?.agent_identity, null);
  const cleared = await registerAgentIdentity({ ...input, avatar: null });
  assert.equal(cleared.avatar, null);
  assert.equal(cleared.canonical_key, worker.agent_key);
});
