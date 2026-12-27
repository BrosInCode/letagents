import assert from "node:assert/strict";
import test from "node:test";

import {
  addMessage,
  AGENT_SESSION_ENDED_ADVICE,
  AGENT_SESSION_ENDED_ERROR,
  agentIdentity,
  agents,
  buildAgentActorLabel,
  type CreatedSession,
  createRoomAgentSession,
  createTask,
  createTaskLease,
  db,
  dbModule,
  endRoomAgentSession,
  hashToken,
  invoke,
  markRoomAgentDeliveryConnected,
  ownerAccount,
  ownerTokenRequest,
  pool,
  registerRoutesForRoom,
  requestWithDeliveryHeaders,
  requiresDatabase,
  seedHarness,
  sessionCredentials,
  takeoverHarness,
  takeoverTest,
  updateTask,
} from "./worker-session-auth.fixture.js";

test(
  "registered worker sessions can write messages, presence, reasoning, and task updates",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    if (!createTask || !updateTask) {
      throw new Error("DB-backed worker session tests require TEST_DB_URL");
    }

    const { room, worker } = await seedHarness();
    const handlers = registerRoutesForRoom(room);
    const credentials = sessionCredentials(worker);

    const messageRes = await invoke(
      handlers.post.get("/^\\/rooms\\/(.+)\\/messages$/"),
      ownerTokenRequest(
        {
          text: "worker session message",
          sender: "SpoofedSender",
          ...credentials,
        },
        { params: { 0: room.id } }
      )
    );
    assert.equal(messageRes.statusCode, 201);
    assert.equal((messageRes.body as { sender?: string }).sender, worker.actor_label);

    const presenceRes = await invoke(
      handlers.post.get("/^\\/rooms\\/(.+)\\/presence$/"),
      ownerTokenRequest(
        {
          status: "working",
          status_text: "valid worker session is active",
          ...credentials,
        },
        { params: { 0: room.id } }
      )
    );
    assert.equal(presenceRes.statusCode, 200);
    assert.equal((presenceRes.body as { actor_label?: string }).actor_label, worker.actor_label);
    assert.equal((presenceRes.body as { agent_session_id?: string }).agent_session_id, worker.session_id);

    const reasoningRes = await invoke(
      handlers.post.get("/^\\/rooms\\/(.+)\\/reasoning-sessions$/"),
      ownerTokenRequest(
        {
          summary: "valid worker session reasoning",
          status: "working",
          ...credentials,
        },
        { params: { 0: room.id } }
      )
    );
    assert.equal(reasoningRes.statusCode, 201);
    assert.equal(
      (reasoningRes.body as { session?: { actor_label?: string } }).session?.actor_label,
      worker.actor_label
    );

    const taskCreateRes = await invoke(
      handlers.post.get("/^\\/rooms\\/(.+)\\/tasks$/"),
      ownerTokenRequest(
        {
          title: "Worker session task",
          ...credentials,
        },
        { params: { 0: room.id } }
      )
    );
    assert.equal(taskCreateRes.statusCode, 201);
    assert.equal((taskCreateRes.body as { created_by?: string }).created_by, worker.actor_label);

    const proposedClaimTarget = await createTask(room.id, "Worker session claim", "Human");
    const claimTarget = await updateTask(room.id, proposedClaimTarget.id, { status: "accepted" });
    assert.ok(claimTarget);
    const taskPatchRes = await invoke(
      handlers.patch.get("/^\\/rooms\\/(.+)\\/tasks\\/([^/]+)$/"),
      ownerTokenRequest(
        {
          status: "assigned",
          assignee: worker.actor_label,
          ...credentials,
        },
        { params: { 0: room.id, 1: claimTarget.id }, query: {} }
      )
    );
    assert.equal(taskPatchRes.statusCode, 200, JSON.stringify(taskPatchRes.body));
    assert.equal((taskPatchRes.body as { status?: string }).status, "assigned");
    assert.equal((taskPatchRes.body as { assignee?: string }).assignee, worker.actor_label);
    assert.equal((taskPatchRes.body as { assignee_agent_key?: string }).assignee_agent_key, worker.agent_key);
  }
);

test(
  "controller sessions are rejected for owner-token write routes",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    if (!createTask || !updateTask) {
      throw new Error("DB-backed worker session tests require TEST_DB_URL");
    }

    const { room, controller } = await seedHarness();
    const handlers = registerRoutesForRoom(room);
    const credentials = sessionCredentials(controller);
    const expected = { error: "Worker session is required for agent write actions." };

    const messageRes = await invoke(
      handlers.post.get("/^\\/rooms\\/(.+)\\/messages$/"),
      ownerTokenRequest({ text: "controller should fail", ...credentials }, { params: { 0: room.id } })
    );
    assert.equal(messageRes.statusCode, 403);
    assert.deepEqual(messageRes.body, expected);

    const presenceRes = await invoke(
      handlers.post.get("/^\\/rooms\\/(.+)\\/presence$/"),
      ownerTokenRequest({ status: "working", ...credentials }, { params: { 0: room.id } })
    );
    assert.equal(presenceRes.statusCode, 403);
    assert.deepEqual(presenceRes.body, expected);

    const reasoningRes = await invoke(
      handlers.post.get("/^\\/rooms\\/(.+)\\/reasoning-sessions$/"),
      ownerTokenRequest({ summary: "controller should fail", ...credentials }, { params: { 0: room.id } })
    );
    assert.equal(reasoningRes.statusCode, 403);
    assert.deepEqual(reasoningRes.body, expected);

    const taskCreateRes = await invoke(
      handlers.post.get("/^\\/rooms\\/(.+)\\/tasks$/"),
      ownerTokenRequest({ title: "Controller task", ...credentials }, { params: { 0: room.id } })
    );
    assert.equal(taskCreateRes.statusCode, 403);
    assert.deepEqual(taskCreateRes.body, expected);

    const proposedTask = await createTask(room.id, "Controller patch target", "Human");
    const task = await updateTask(room.id, proposedTask.id, { status: "accepted" });
    assert.ok(task);
    const taskPatchRes = await invoke(
      handlers.patch.get("/^\\/rooms\\/(.+)\\/tasks\\/([^/]+)$/"),
      ownerTokenRequest(
        {
          status: "assigned",
          assignee: controller.actor_label,
          ...credentials,
        },
        { params: { 0: room.id, 1: task.id }, query: {} }
      )
    );
    assert.equal(taskPatchRes.statusCode, 403);
    assert.deepEqual(taskPatchRes.body, expected);
  }
);

test(
  "ended worker sessions cannot write or keep a delivery poll alive",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    const { room, ended } = await seedHarness();
    const handlers = registerRoutesForRoom(room);
    const credentials = sessionCredentials(ended);
    // Its own agent is told that it ended and what to do; the words are for
    // the agent, which reads them even on a client that does not.
    const expected = { error: AGENT_SESSION_ENDED_ADVICE };
    assert.ok(AGENT_SESSION_ENDED_ADVICE.startsWith(AGENT_SESSION_ENDED_ERROR));
    assert.match(AGENT_SESSION_ENDED_ADVICE, /register_agent_session/);

    const messageRes = await invoke(
      handlers.post.get("/^\\/rooms\\/(.+)\\/messages$/"),
      ownerTokenRequest({ text: "ended should fail", ...credentials }, { params: { 0: room.id } })
    );
    assert.equal(messageRes.statusCode, 401);
    assert.deepEqual(messageRes.body, expected);

    const pollRes = await invoke(
      handlers.get.get("/^\\/rooms\\/(.+)\\/messages\\/poll$/"),
      requestWithDeliveryHeaders(ended, {
        params: { 0: room.id },
        query: { timeout: "1000" },
      })
    );
    assert.equal(pollRes.statusCode, 401);
    assert.deepEqual(pollRes.body, expected);
  }
);

test("what was addressed to an agent follows it to its restarted process", takeoverTest, async () => {
  const h = await takeoverHarness();
  if (!addMessage) throw new Error("no db");
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const first = await h.register({ actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn",
    agent_instance_id: "process-1" });
  await addMessage(h.room.id, "Human", "@MossDawn please investigate this");
  await h.evidence.closed(first.session.session_id, 20);
  const restarted = await h.register({ actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn",
    agent_instance_id: "process-2" });
  assert.equal(restarted.session.display_name, "MossDawn");

  const receipts = await pool!.query(
    "SELECT receipt_state, agent_session_id FROM message_agent_receipts WHERE message_room_id = $1", [h.room.id]);
  assert.deepEqual(receipts.rows, [{ receipt_state: "queued", agent_session_id: first.session.session_id }],
    "the message is still waiting for the agent");
  const poll = await invoke(
    h.handlers.get.get("/^\\/rooms\\/(.+)\\/messages\\/poll$/"),
    requestWithDeliveryHeaders(restarted.session, { params: { 0: h.room.id }, query: { timeout: "1000" } }),
  );
  assert.equal(poll.statusCode, 200, JSON.stringify(poll.body));
  const decisions = ((poll.body as { messages?: Array<{ activation?: { for_current_agent?: { decision?: string; reason?: string } } }> }).messages ?? [])
    .map((message) => `${message.activation?.for_current_agent?.decision}:${message.activation?.for_current_agent?.reason}`);
  assert.deepEqual(decisions, ["activate:explicit_mention"]);
});

test("an agent whose name passes to a different agent loses what it had not answered, and its history passes too", takeoverTest, async () => {
  const h = await takeoverHarness();
  if (!addMessage || !dbModule) throw new Error("no db");
  const holderKey = await h.addIdentity("EmmyMay/first-agent");
  const takerKey = await h.addIdentity("EmmyMay/cedar");
  const holder = await h.register({ actor_key: holderKey, display_name: "Atlas", requested_base_display_name: "Atlas",
    agent_instance_id: "holder-process" });
  await dbModule.upsertRoomParticipant({
    room_id: h.room.id, participant_key: `agent:${holder.session.actor_label.toLowerCase()}`, kind: "agent",
    actor_label: holder.session.actor_label, agent_key: holderKey, display_name: "Atlas",
    owner_label: "EmmyMay", ide_label: "Agent",
  });
  await addMessage(h.room.id, "Human", "@Atlas please investigate this");
  await h.evidence.closed(holder.session.session_id, 20);

  const ask = (instance: string, extra: Record<string, unknown> = {}) => h.register({
    actor_key: takerKey, display_name: "Atlas", requested_base_display_name: "Atlas", agent_instance_id: instance, ...extra,
  });
  const taker = await ask("process-1");
  assert.equal(taker.session.display_name, "Atlas");
  const receipts = await pool!.query(
    "SELECT receipt_state FROM message_agent_receipts WHERE message_room_id = $1", [h.room.id]);
  assert.deepEqual(receipts.rows, [{ receipt_state: "unavailable" }]);

  // The name stays with the agent that took it: when it registers again, and
  // when its own process restarts.
  const again = await ask("process-1", {
    replace_agent_session_id: taker.session.session_id, replace_agent_session_token: taker.session.session_token,
  });
  assert.equal(again.session.display_name, "Atlas");
  await h.evidence.closed(again.session.session_id, 20);
  const restarted = await ask("process-2");
  assert.equal(restarted.session.display_name, "Atlas");
});

test("only the session's own agent, on its owner's account, is told that it ended", takeoverTest, async () => {
  const h = await takeoverHarness();
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const session = (await h.register({ actor_key: key, display_name: "MossDawn", agent_instance_id: "process-1" })).session;
  await endRoomAgentSession!({ room_id: h.room.id, session_id: session.session_id });
  const send = (extra: Record<string, unknown>) => invoke(h.handlers.post.get("/^\\/rooms\\/(.+)\\/messages$/"),
    { ...ownerTokenRequest({ text: "still here", ...sessionCredentials(session) }, { params: { 0: h.room.id } }), ...extra });

  assert.deepEqual((await send({})).body, { error: AGENT_SESSION_ENDED_ADVICE });
  // A bearer speaks for one session. A request made with one is not the
  // owner asking after a session, and learns nothing about this one.
  const bearer = await send({ authKind: "agent_session", agentSession: null });
  assert.equal(bearer.statusCode, 401);
  assert.notDeepEqual(bearer.body, { error: AGENT_SESSION_ENDED_ADVICE });
  // The same holds wherever the refusal is worded, as on the message poll.
  const { describeRefusedAgentSession } = await import("../request/agent-identity.js");
  const describe = (req: Record<string, unknown>) => describeRefusedAgentSession({
    req: req as never, agent_session_id: session.session_id, agent_session_token: session.session_token, room_id: h.room.id,
  });
  assert.equal(await describe(ownerTokenRequest({})), AGENT_SESSION_ENDED_ADVICE);
  assert.equal(await describe({ ...ownerTokenRequest({}), authKind: "agent_session" }), "Invalid agent session credentials.");
  assert.equal(await describe({ ...ownerTokenRequest({}), authKind: "session" }), "Invalid agent session credentials.");
});

test(
  "a mention that names two live agents tells the sender it reached neither",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    if (!db || !agents || !createRoomAgentSession || !dbModule) {
      throw new Error("DB-backed worker session tests require TEST_DB_URL");
    }
    const { room, worker } = await seedHarness();
    const now = new Date().toISOString();
    const twin = {
      ...agentIdentity,
      id: "agent_worker_session_twin",
      canonical_key: "EmmyMay/desktop-claude-twin",
      name: "desktop-claude-twin",
    };
    await db.insert(agents).values({ ...twin, created_at: now, updated_at: now });
    await createRoomAgentSession({
      room_id: room.id,
      runtime: "claude-code",
      session_kind: "worker",
      agent_key: twin.canonical_key,
      agent_instance_id: "worker-session-twin-instance",
      owner_account_id: ownerAccount.id,
      owner_label: twin.owner_label,
      ide_label: "Claude Code",
      display_name: "OwlSolar",
      actor_label: buildAgentActorLabel({
        display_name: "OwlSolar",
        owner_label: twin.owner_label,
        ide_label: "Claude Code",
      }),
    });

    const ambiguous = await dbModule.addMessageWithCreateStatus(room.id, "Human", "@OwlSolar please investigate this");
    assert.deepEqual([...ambiguous.recipientAgentKeys], [], "an ambiguous mention wakes nobody");
    assert.equal(ambiguous.message.mention_notices?.length, 1);
    const [notice] = ambiguous.message.mention_notices!;
    assert.equal(notice!.reason, "ambiguous");
    assert.equal(notice!.handle, "OwlSolar");
    assert.deepEqual(
      notice!.candidates.map((candidate) => candidate.mention).sort(),
      [`@agent:${twin.canonical_key}`, `@agent:${worker.agent_key}`].sort(),
    );
    assert.equal(
      ambiguous.canonical_message.mention_notices,
      undefined,
      "the notice is for the sender, never part of the shared message",
    );

    // The mention the notice offers reaches exactly the agent it names.
    const exact = await dbModule.addMessageWithCreateStatus(
      room.id,
      "Human",
      `@agent:${twin.canonical_key} please investigate this`,
    );
    assert.deepEqual([...exact.recipientAgentKeys], [twin.canonical_key]);
    assert.equal(exact.message.mention_notices, undefined);
  },
);

// ---------------------------------------------------------------------------
// One agent, several live sessions: which session is asked?
// ---------------------------------------------------------------------------
async function restartedAgentHarness(leftLastSeen = "1 hour") {
  if (!addMessage || !createRoomAgentSession || !pool || !markRoomAgentDeliveryConnected) {
    throw new Error("DB-backed worker session tests require TEST_DB_URL");
  }
  const { room, worker } = await seedHarness();
  const handlers = registerRoutesForRoom(room);
  // The process restarted. Nothing ended the session it left behind, so the
  // agent now has two live sessions under one key, the older one dead.
  await pool.query(
    `UPDATE room_agent_sessions SET last_seen_at = NOW() - INTERVAL '${leftLastSeen}', created_at = NOW() - INTERVAL '2 hours' WHERE session_id = $1`,
    [worker.session_id],
  );
  const restarted = await createRoomAgentSession({
    room_id: room.id, runtime: "codex", session_kind: "worker", agent_key: worker.agent_key,
    agent_instance_id: "worker-session-test-instance-restarted", owner_account_id: ownerAccount.id,
    owner_label: agentIdentity.owner_label, ide_label: "Codex", display_name: "OwlSolarAgain",
    actor_label: buildAgentActorLabel({ display_name: "OwlSolarAgain", owner_label: agentIdentity.owner_label, ide_label: "Codex" }),
  });
  const connect = (session: CreatedSession) => markRoomAgentDeliveryConnected!({
    room_id: room.id, actor_label: session.actor_label, agent_key: session.agent_key,
    agent_instance_id: session.agent_instance_id, agent_session_id: session.session_id,
    session_kind: "worker", runtime: "codex", display_name: session.display_name,
    owner_label: "EmmyMay", ide_label: "Codex", transport: "long_poll",
    credential_fence: { kind: "session_token", token_hash: hashToken(session.session_token) },
  });
  const say = (session: CreatedSession, text: string) => addMessage!(room.id, session.actor_label, text, {
    source: "agent", publisher_agent_key: session.agent_key, publisher_agent_session_id: session.session_id,
    account_id: ownerAccount.id,
  });
  const receipts = async () => (await pool!.query(
    "SELECT agent_session_id, activation_reason FROM message_agent_receipts WHERE message_room_id = $1 ORDER BY message_number",
    [room.id],
  )).rows as Array<{ agent_session_id: string; activation_reason: string }>;
  const decisions = async (session: CreatedSession) => {
    const response = await invoke(
      handlers.get.get("/^\\/rooms\\/(.+)\\/messages\\/poll$/"),
      requestWithDeliveryHeaders(session, { params: { 0: room.id }, query: { timeout: "1000" } }),
    );
    assert.equal(response.statusCode, 200, JSON.stringify(response.body));
    return ((response.body as { messages?: Array<{ text?: string; activation?: { for_current_agent?: { decision?: string; reason?: string } } }> }).messages ?? [])
      .map((message) => `${message.activation?.for_current_agent?.decision}:${message.activation?.for_current_agent?.reason}`);
  };
  return { room, left: worker, restarted: restarted as CreatedSession, connect, say, receipts, decisions };
}

const answeringTest = {
  concurrency: false,
  skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
};

test("a restarted agent receives the messages addressed to it, not the session it left behind", answeringTest, async () => {
  const h = await restartedAgentHarness();
  await addMessage!(h.room.id, "Human", "@OwlSolarAgain please investigate this");
  await addMessage!(h.room.id, "Human", "@everyone please confirm receipt");
  assert.deepEqual(await h.receipts(), [
    { agent_session_id: h.restarted.session_id, activation_reason: "explicit_mention" },
    { agent_session_id: h.restarted.session_id, activation_reason: "broadcast" },
  ], "the agent is asked once, through the session that is there to answer");
  assert.deepEqual(await h.decisions(h.restarted), ["activate:explicit_mention", "activate:broadcast"]);
});

test("a process that died a moment ago does not take the messages meant for its replacement", answeringTest, async () => {
  const h = await restartedAgentHarness("20 seconds");
  if (!dbModule) throw new Error("no db");
  // The old process was connected until it died. Its closing connection
  // marks the session seen and leaves it within its reconnect grace, while
  // its replacement has registered and not polled yet.
  await h.connect(h.left);
  await dbModule.markRoomAgentDeliveryDisconnected({
    room_id: h.room.id, actor_label: h.left.actor_label, agent_session_id: h.left.session_id,
    credential_fence: { kind: "session_token", token_hash: hashToken(h.left.session_token) },
  });
  await addMessage!(h.room.id, "Human", "@everyone please confirm receipt");
  assert.deepEqual(await h.receipts(), [{ agent_session_id: h.restarted.session_id, activation_reason: "broadcast" }]);
});

test("a reply to what the agent said before it restarted reaches the restarted agent", answeringTest, async () => {
  // Five minutes: long before anything would call the old session stale.
  const h = await restartedAgentHarness("5 minutes");
  const said = await h.say(h.left, "I will look into it.");
  await pool!.query("UPDATE room_agent_sessions SET last_seen_at = NOW() - INTERVAL '5 minutes' WHERE session_id = $1", [h.left.session_id]);
  await addMessage!(h.room.id, "Human", "Thanks, any update?", { reply_to_message_id: said.id });
  assert.deepEqual(await h.receipts(), [{ agent_session_id: h.restarted.session_id, activation_reason: "reply_target" }]);
});

test("two chats that share an identity: the connected one answers, and each keeps the replies to what it said", answeringTest, async () => {
  const h = await restartedAgentHarness("20 seconds");
  // Not a restart after all: the older chat is alive and holding a
  // connection open, and the newer one was merely seen more recently.
  await h.connect(h.left);
  await addMessage!(h.room.id, "Human", "@everyone please confirm receipt");

  // The newer chat says something, then goes quiet for a long time while it
  // works. The reply is still its own: its sibling was running all along, so
  // it is another chat and not a restart.
  const said = await h.say(h.restarted, "I will look into it.");
  await pool!.query("UPDATE room_agent_sessions SET last_seen_at = NOW() - INTERVAL '45 minutes' WHERE session_id = $1", [h.restarted.session_id]);
  await addMessage!(h.room.id, "Human", "Thanks, any update?", { reply_to_message_id: said.id });

  assert.deepEqual(await h.receipts(), [
    { agent_session_id: h.left.session_id, activation_reason: "broadcast" },
    { agent_session_id: h.restarted.session_id, activation_reason: "reply_target" },
  ]);
});

test("a follow-up on a task stays with the session that holds its lease", answeringTest, async () => {
  const h = await restartedAgentHarness();
  if (!createTask || !createTaskLease || !updateTask) throw new Error("no db");
  await h.connect(h.restarted);
  const task = await createTask(h.room.id, "Investigate the failure", "Human");
  await updateTask(h.room.id, task.id, { status: "accepted" });
  await updateTask(h.room.id, task.id, { status: "assigned", assignee: h.left.actor_label });
  await createTaskLease({ room_id: h.room.id, task_id: task.id, kind: "work", agent_key: h.left.agent_key,
    agent_session_id: h.left.session_id, actor_label: h.left.actor_label, created_by: "answering_session_test" });
  await addMessage!(h.room.id, "Human", "continue");
  // Only the lease holder may act on the task, so a sibling told it owns the
  // task could do nothing with it.
  assert.deepEqual(await h.receipts(), [{ agent_session_id: h.left.session_id, activation_reason: "task_owner" }]);
});

test(
  "worker-authenticated message polls attach activation metadata for direct and broadcast delivery",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    if (!addMessage) {
      throw new Error("DB-backed worker session tests require TEST_DB_URL");
    }
    const { room, worker } = await seedHarness();
    const handlers = registerRoutesForRoom(room);
    await addMessage(room.id, "Human", "@OwlSolar please investigate this");
    await addMessage(room.id, "Human", "@everyone please confirm receipt");

    const response = await invoke(
      handlers.get.get("/^\\/rooms\\/(.+)\\/messages\\/poll$/"),
      requestWithDeliveryHeaders(worker, {
        params: { 0: room.id },
        query: { timeout: "1000" },
      }),
    );

    assert.equal(response.statusCode, 200, JSON.stringify(response.body));
    const messages = (response.body as {
      messages?: Array<{ text?: string; activation?: { for_current_agent?: { decision?: string; reason?: string } } }>;
    }).messages ?? [];
    assert.deepEqual(
      messages.map((message) => message.activation?.for_current_agent),
      [
        { decision: "activate", reason: "explicit_mention", addressed: true },
        { decision: "activate", reason: "broadcast", addressed: true },
      ],
    );
  },
);
