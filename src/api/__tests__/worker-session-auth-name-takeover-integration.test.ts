import assert from "node:assert/strict";
import test from "node:test";

import {
  accounts,
  agentIdentity,
  agents,
  buildAgentActorLabel,
  type CreatedSession,
  createFencedRoomAgentSession,
  createRoomAgentSession,
  db,
  dbModule,
  endRoomAgentSession,
  hashToken,
  markRoomAgentDeliveryConnected,
  ownerAccount,
  pool,
  takeoverHarness,
  takeoverTest,
} from "./worker-session-auth.fixture.js";

test("a restarted process takes its name back from the session its old process left behind", takeoverTest, async () => {
  const h = await takeoverHarness();
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const ask = (instance: string, host?: string) => h.register({
    actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn", agent_instance_id: instance,
  }, host);

  const first = await ask("process-1");
  assert.equal(first.session.display_name, "MossDawn");

  // Its process exited a moment ago and a new one on the same machine
  // registers. They share a network, so had the old one been alive it would
  // have reopened its connection by now.
  await h.evidence.closed(first.session.session_id, 20);
  const restarted = await ask("process-2");
  assert.equal(restarted.status, 201, JSON.stringify(restarted.session));
  assert.equal(restarted.session.display_name, "MossDawn");
  assert.deepEqual(await h.stored(first.session.session_id), { display_name: "MossDawn", ended: true });
  assert.deepEqual(await h.liveNamed("MossDawn"), [restarted.session.session_id]);

  // And on every later restart: the name does not drift and nothing piles up.
  for (const instance of ["process-3", "process-4"]) {
    const holder = (await h.liveNamed("MossDawn"))[0]!;
    await h.evidence.closed(holder, 20);
    const next = await ask(instance);
    assert.equal(next.session.display_name, "MossDawn");
    assert.deepEqual(await h.liveNamed("MossDawn"), [next.session.session_id]);
  }
  const live = await pool!.query(
    "SELECT count(*)::int AS n FROM room_agent_sessions WHERE room_id = $1 AND agent_key = $2 AND ended_at IS NULL",
    [h.room.id, key],
  );
  assert.equal(live.rows[0].n, 1, "each restart ends the session it replaces");
});

test("being quiet is not being gone: a session that shows it is there is never ended", takeoverTest, async () => {
  const h = await takeoverHarness();
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const holder = await h.register({ actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn", agent_instance_id: "process-1" });
  let sibling = 0;
  const refused = async (why: string, host?: string) => {
    sibling += 1;
    const other = await h.register({ actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn",
      agent_instance_id: `sibling-${sibling}` }, host);
    assert.equal(other.status, 201, JSON.stringify(other.session));
    assert.notEqual(other.session.display_name, "MossDawn", why);
    assert.deepEqual(await h.stored(holder.session.session_id), { display_name: "MossDawn", ended: false }, why);
  };

  await h.evidence.quiet(holder.session.session_id, 600);
  await refused("connected, and busy or waiting for ten hours");
  await h.evidence.none(holder.session.session_id, 9);
  await refused("an older client, quiet for nine minutes");
  await h.evidence.closed(holder.session.session_id, 10);
  await refused("its connection dropped ten seconds ago: it may be about to reopen it");
  await h.evidence.closed(holder.session.session_id, 120);
  await refused("seen from another machine, a closed connection may be a laptop asleep", "host_b");
  // Its connection is closed, or even announced as left, and yet the agent
  // has made a room call since. Whatever the connection says, it is there.
  await h.evidence.heardAfter(holder.session.session_id, "closed", 20, 1);
  await refused("its connection closed twenty seconds ago and it was heard from a second ago");
  await h.evidence.heardAfter(holder.session.session_id, "exited", 20, 1);
  await refused("an exit was announced for it, and it was heard from after that");
  // The same, as the room records it when the agent makes a call.
  await h.evidence.closed(holder.session.session_id, 20);
  await dbModule!.touchRoomAgentSession(holder.session.session_id);
  await refused("it made a room call after its connection closed");
  // Its process connection is closed and it has made no call since, but it
  // is waiting for messages on a connection that is open now.
  await h.evidence.closed(holder.session.session_id, 20);
  await markRoomAgentDeliveryConnected!({
    room_id: h.room.id, actor_label: holder.session.actor_label, agent_key: key, agent_instance_id: "process-1",
    agent_session_id: holder.session.session_id, session_kind: "worker", runtime: "claude-code",
    display_name: "MossDawn", owner_label: "EmmyMay", ide_label: "Agent", transport: "long_poll",
    credential_fence: { kind: "session_token", token_hash: hashToken(holder.session.session_token) },
  });
  await refused("it holds a delivery connection open");
  await pool!.query("UPDATE room_agent_delivery_sessions SET active_connection_count = 0 WHERE room_id = $1 AND agent_session_id = $2",
    [h.room.id, holder.session.session_id]);
  await h.evidence.unseen(holder.session.session_id, 9);
  await refused("nothing from it for nine minutes", "host_b");

  await h.evidence.unseen(holder.session.session_id, 11);
  const taker = await h.register({ actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn",
    agent_instance_id: "process-2" }, "host_b");
  assert.equal(taker.session.display_name, "MossDawn", "nothing from it for the whole window");
  assert.deepEqual(await h.stored(holder.session.session_id), { display_name: "MossDawn", ended: true });
});

test("what the server does for a session after its agent has gone is not the agent being there", takeoverTest, async () => {
  const h = await takeoverHarness();
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const ask = (instance: string, host: string) => h.register({
    actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn", agent_instance_id: instance,
  }, host);

  // The agent was waiting for messages when its process went. The server
  // closed its delivery lease ten seconds later, and marked the session seen
  // as it did. That is the server's doing, and no sign of the agent.
  const first = await ask("process-1", "host_a");
  await h.evidence.closedThenBookkept(first.session.session_id, "closed", 20);
  const restarted = await ask("process-2", "host_a");
  assert.equal(restarted.session.display_name, "MossDawn");
  assert.deepEqual(await h.stored(first.session.session_id), { display_name: "MossDawn", ended: true });

  await h.evidence.closedThenBookkept(restarted.session.session_id, "exited", 12);
  const elsewhere = await ask("process-3", "host_b");
  assert.equal(elsewhere.session.display_name, "MossDawn");
});

test("a process that said it was exiting passes its name on without the wait", takeoverTest, async () => {
  const h = await takeoverHarness();
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const ask = (instance: string, host: string) => h.register({
    actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn", agent_instance_id: instance,
  }, host);
  const first = await ask("process-1", "host_a");

  // A second ago, and asked for from another machine: a connection that had
  // merely closed would hold the name for the whole window.
  await h.evidence.exited(first.session.session_id, 1);
  const next = await ask("process-2", "host_b");
  assert.equal(next.status, 201, JSON.stringify(next.session));
  assert.equal(next.session.display_name, "MossDawn");
  assert.deepEqual(await h.stored(first.session.session_id), { display_name: "MossDawn", ended: true });
});

test("an agent that registers afresh takes the name of the registration it lost", takeoverTest, async () => {
  const h = await takeoverHarness();
  const common = { display_name: "Atlas", requested_base_display_name: "Atlas" };
  const one = h.worker("a");
  const two = h.worker("b");
  const three = h.worker("c");
  const first = await h.register({ ...common, actor_key: await h.addIdentity("EmmyMay/worker-one"),
    agent_instance_id: one.id, connection_token: one.token });
  assert.equal(first.session.display_name, "Atlas");

  // Offline is not gone. A worker that disconnected keeps its name reserved
  // while its process may still be there to reconnect.
  await h.evidence.quiet(first.session.session_id, 0);
  await endRoomAgentSession!({ room_id: h.room.id, session_id: first.session.session_id });
  const tooSoon = await h.register({ ...common, actor_key: await h.addIdentity("EmmyMay/worker-two"),
    agent_instance_id: two.id, connection_token: two.token });
  assert.equal(tooSoon.status, 201, JSON.stringify(tooSoon.session));
  assert.notEqual(tooSoon.session.display_name, "Atlas");

  await h.evidence.closed(first.session.session_id, 20);
  const fresh = await h.register({ ...common, actor_key: await h.addIdentity("EmmyMay/worker-three"),
    agent_instance_id: three.id, connection_token: three.token });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.session));
  assert.equal(fresh.session.display_name, "Atlas");

  // The evidence was wrong, or the machine woke up: the first worker returns.
  // It proves who it is, keeps its identity and its session, and is given a
  // name of its own instead of being refused.
  const returned = await h.register({ ...common, actor_key: first.session.agent_key, agent_instance_id: one.id,
    connection_token: "d".repeat(43),
    replace_agent_session_id: first.session.session_id, replace_agent_session_token: first.session.session_token });
  assert.equal(returned.status, 201, JSON.stringify(returned.session));
  assert.equal(returned.session.session_id, first.session.session_id);
  assert.equal(returned.session.agent_key, first.session.agent_key);
  assert.notEqual(returned.session.display_name, "Atlas");
  assert.match(returned.session.display_name, /^[A-Za-z]+$/);
  assert.deepEqual(await h.liveNamed("Atlas"), [fresh.session.session_id]);

  // While the one that has its name is there, it stays as it is, whatever
  // name it sends: a worker does not rename itself.
  await h.evidence.quiet(fresh.session.session_id, 60);
  const still = await h.register({ ...common, display_name: "Borrowed", requested_base_display_name: "Borrowed",
    actor_key: first.session.agent_key, agent_instance_id: one.id, connection_token: "e".repeat(43),
    replace_agent_session_id: returned.session.session_id, replace_agent_session_token: returned.session.session_token });
  assert.equal(still.status, 201, JSON.stringify(still.session));
  assert.equal(still.session.display_name, returned.session.display_name);
  assert.deepEqual(await h.stored(fresh.session.session_id), { display_name: "Atlas", ended: false });

  // It was given another name only because its own was held. Once the
  // holder's process is gone, it takes its own the next time it reconnects,
  // and keeps its identity and its session as it does.
  await h.evidence.closed(fresh.session.session_id, 3600);
  const again = await h.register({ ...common, actor_key: first.session.agent_key, agent_instance_id: one.id,
    connection_token: "f".repeat(43),
    replace_agent_session_id: still.session.session_id, replace_agent_session_token: still.session.session_token });
  assert.equal(again.status, 201, JSON.stringify(again.session));
  assert.equal(again.session.display_name, "Atlas");
  assert.equal(again.session.session_id, first.session.session_id);
  assert.deepEqual(await h.stored(fresh.session.session_id), { display_name: "Atlas", ended: true });
  assert.deepEqual(await h.liveNamed("Atlas"), [first.session.session_id]);
});

test("a connected durable worker whose process is gone is ended, and can still return", takeoverTest, async () => {
  const h = await takeoverHarness();
  const common = { display_name: "Atlas", requested_base_display_name: "Atlas" };
  const one = h.worker("a");
  const two = h.worker("b");
  const first = await h.register({ ...common, actor_key: await h.addIdentity("EmmyMay/worker-one"),
    agent_instance_id: one.id, connection_token: one.token });
  await h.evidence.closed(first.session.session_id, 20);

  const fresh = await h.register({ ...common, actor_key: await h.addIdentity("EmmyMay/worker-two"),
    agent_instance_id: two.id, connection_token: two.token });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.session));
  assert.equal(fresh.session.display_name, "Atlas");
  assert.deepEqual(await h.stored(first.session.session_id), { display_name: "Atlas", ended: true });

  const returned = await h.register({ ...common, actor_key: first.session.agent_key, agent_instance_id: one.id,
    connection_token: "c".repeat(43),
    replace_agent_session_id: first.session.session_id, replace_agent_session_token: first.session.session_token });
  assert.equal(returned.status, 201, JSON.stringify(returned.session));
  assert.equal(returned.session.session_id, first.session.session_id);
  assert.notEqual(returned.session.display_name, "Atlas");
  assert.equal((await h.stored(first.session.session_id)).ended, false);
});

test("a name is never taken from another owner's agent or from a supervised worker", takeoverTest, async () => {
  const h = await takeoverHarness();
  if (!db || !accounts || !createRoomAgentSession || !createFencedRoomAgentSession || !pool) throw new Error("no db");
  const now = new Date().toISOString();
  await db.insert(accounts).values({ ...ownerAccount, id: "acct_someone_else", provider_user_id: "someone-else",
    login: "someone", display_name: "Someone", created_at: now, updated_at: now });
  await db.insert(agents!).values({ ...agentIdentity, id: "agent_theirs", canonical_key: "someone/worker-theirs",
    name: "worker-theirs", owner_account_id: "acct_someone_else", owner_login: "someone", owner_label: "Someone",
    created_at: now, updated_at: now });
  const label = (name: string, owner: string) => buildAgentActorLabel({ display_name: name, owner_label: owner, ide_label: "Agent" });
  const hold = (input: { key: string; name: string; owner?: string; ownerLabel?: string; instance: string }) =>
    createRoomAgentSession!({
      room_id: h.room.id, runtime: "claude-code", session_kind: "worker", agent_key: input.key,
      agent_instance_id: input.instance, owner_account_id: input.owner ?? ownerAccount.id,
      owner_label: input.ownerLabel ?? "EmmyMay", ide_label: "Agent", display_name: input.name,
      actor_label: label(input.name, input.ownerLabel ?? "EmmyMay"),
      registration_liveness: { host_id: "host_a", host_kind: "macos", host_label: null, liveness_capability: null, tool_bridge_id: null },
    });
  const theirs = await hold({ key: "someone/worker-theirs", name: "Heron", owner: "acct_someone_else", ownerLabel: "Someone", instance: "their-process" });
  const supervised = await hold({ key: await h.addIdentity("EmmyMay/desktop-codex-supervised"), name: "Crane", instance: "daemon:supervised" });
  const alive = await hold({ key: await h.addIdentity("EmmyMay/worker-alive"), name: "Wren", instance: "alive-process" });
  // Supervision is recorded on the session; a grant row is not needed to mark it.
  await pool.query("ALTER TABLE room_agent_sessions DISABLE TRIGGER ALL");
  await pool.query("UPDATE room_agent_sessions SET supervisor_grant_id = 'grant_supervised' WHERE session_id = $1", [supervised.session_id]);
  await pool.query("ALTER TABLE room_agent_sessions ENABLE TRIGGER ALL");
  for (const session of [theirs, supervised]) await h.evidence.unseen(session.session_id, 600);
  await h.evidence.quiet(alive.session_id, 600);

  const mine = await h.addIdentity("EmmyMay/worker-mine");
  for (const [name, holder] of [["Heron", theirs], ["Crane", supervised], ["Wren", alive]] as const) {
    const registered = await h.register({ actor_key: mine, display_name: name, requested_base_display_name: name,
      agent_instance_id: `process-${name}` });
    assert.equal(registered.status, 201, JSON.stringify(registered.session));
    assert.notEqual(registered.session.display_name, name, `${name} is not given up`);
    assert.deepEqual(await h.stored(holder.session_id), { display_name: name, ended: false }, `the holder of ${name} is untouched`);

    // The store decides for itself. Asked outright to end the holder, it
    // refuses the registration and leaves the holder as it was.
    await assert.rejects(createFencedRoomAgentSession({
      room_id: h.room.id, runtime: "claude-code", session_kind: "worker", agent_key: mine,
      agent_instance_id: `forced-${name}`, owner_account_id: ownerAccount.id, owner_label: "EmmyMay",
      ide_label: "Agent", display_name: `${name}Forced`, actor_label: label(`${name}Forced`, "EmmyMay"),
      registration_liveness: { host_id: "host_a", host_kind: "macos", host_label: null, liveness_capability: null, tool_bridge_id: null },
    }, null, [holder.session_id]),
    (error: { code?: string }) => error.code === "23505", `${name} cannot be taken by asking`);
    assert.deepEqual(await h.stored(holder.session_id), { display_name: name, ended: false });
  }
});

test("a session given another name takes its own the next time it registers after the holder has gone", takeoverTest, async () => {
  const h = await takeoverHarness();
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const body = { actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn" };
  const holder = await h.register({ ...body, agent_instance_id: "process-1" });
  // Its process restarts and registers while the old session still counts.
  const own = await h.register({ ...body, agent_instance_id: "process-2" });
  assert.notEqual(own.session.display_name, "MossDawn");
  const again = (proof: CreatedSession) => h.register({ ...body, agent_instance_id: "process-2",
    replace_agent_session_id: proof.session_id, replace_agent_session_token: proof.session_token });

  // While the holder shows it is there, the session stays as it is.
  await h.evidence.quiet(holder.session.session_id, 60);
  const kept = await again(own.session);
  assert.equal(kept.status, 201, JSON.stringify(kept.session));
  assert.equal(kept.session.display_name, own.session.display_name);
  assert.deepEqual(await h.stored(holder.session.session_id), { display_name: "MossDawn", ended: false });

  // The holder's process is gone. The session takes its own name, keeps its
  // session, and the holder is ended.
  await h.evidence.closed(holder.session.session_id, 3600);
  const healed = await again(kept.session);
  assert.equal(healed.status, 201, JSON.stringify(healed.session));
  assert.equal(healed.session.display_name, "MossDawn");
  assert.equal(healed.session.session_id, own.session.session_id);
  assert.deepEqual(await h.stored(holder.session.session_id), { display_name: "MossDawn", ended: true });
  assert.deepEqual(await h.liveNamed("MossDawn"), [own.session.session_id]);
});

test("a session that reaches for a name it cannot have stays as it is", takeoverTest, async () => {
  const h = await takeoverHarness();
  if (!dbModule) throw new Error("no db");
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const body = { actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn" };
  const holder = await h.register({ ...body, agent_instance_id: "process-1" });
  // It lives under a name that is not the one the room would hand out next.
  const own = await h.register({ actor_key: key, display_name: "Heron", requested_base_display_name: "Heron",
    agent_instance_id: "process-2" });
  assert.equal(own.session.display_name, "Heron");

  // Gone when the route reads the evidence, back before the registration
  // runs: the holder's process reopens its connection in between. The store
  // refuses the name, and the session keeps the one it has instead of being
  // moved to a third.
  await h.evidence.closed(holder.session.session_id, 3600);
  const held = await pool!.connect();
  try {
    // Hold the registration at its first lock until the holder is back.
    await held.query("BEGIN");
    await held.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`mcp_worker_names:${h.room.id}`]);
    const registering = h.register({ ...body, agent_instance_id: "process-2",
      replace_agent_session_id: own.session.session_id, replace_agent_session_token: own.session.session_token });
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(await dbModule.openRoomAgentProcessConnection({ session_id: holder.session.session_id, room_id: h.room.id }));
    await held.query("ROLLBACK");
    const result = await registering;
    assert.equal(result.status, 201, JSON.stringify(result.session));
    assert.equal(result.session.display_name, "Heron");
    assert.equal(result.session.session_id, own.session.session_id);
  } finally {
    held.release();
  }
  assert.deepEqual(await h.stored(holder.session.session_id), { display_name: "MossDawn", ended: false });
});

test("a process that comes back before the registration commits keeps its session and its name", takeoverTest, async () => {
  const h = await takeoverHarness();
  if (!createFencedRoomAgentSession || !dbModule) throw new Error("no db");
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const first = await h.register({ actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn",
    agent_instance_id: "process-1" });
  await h.evidence.closed(first.session.session_id, 20);
  // The route has read it as gone. Before the registration runs, the process
  // reopens its connection.
  assert.ok(await dbModule.openRoomAgentProcessConnection({ session_id: first.session.session_id, room_id: h.room.id }));
  await assert.rejects(createFencedRoomAgentSession({
    room_id: h.room.id, runtime: "claude-code", session_kind: "worker", agent_key: key,
    agent_instance_id: "process-2", owner_account_id: ownerAccount.id, owner_label: "EmmyMay",
    ide_label: "Agent", display_name: "MossDawn", actor_label: first.session.actor_label,
    registration_liveness: { host_id: "host_a", host_kind: "macos", host_label: null, liveness_capability: null, tool_bridge_id: null },
  }, null, [first.session.session_id]), (error: { code?: string }) => error.code === "23505");
  assert.deepEqual(await h.stored(first.session.session_id), { display_name: "MossDawn", ended: false });
});

test("registrations racing for one name each get a session, one gets the name, and none fails", takeoverTest, async () => {
  const h = await takeoverHarness();
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const first = await h.register({ actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn",
    agent_instance_id: "process-1" });
  await h.evidence.closed(first.session.session_id, 20);
  const racers = await Promise.all(Array.from({ length: 5 }, (_, index) => h.register({
    actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn", agent_instance_id: `racer-${index}`,
  })));
  assert.deepEqual(racers.map((racer) => racer.status), [201, 201, 201, 201, 201], JSON.stringify(racers.map((racer) => racer.session)));
  const names = racers.map((racer) => racer.session.display_name);
  assert.equal(names.filter((name) => name === "MossDawn").length, 1);
  assert.equal(new Set(names).size, 5, "no two share a name");
  assert.equal((await h.stored(first.session.session_id)).ended, true);
});

test("a session that registers again keeps the name it has when the one it asks for is held", takeoverTest, async () => {
  const h = await takeoverHarness();
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const ask = (instance: string, extra: Record<string, unknown> = {}) => h.register({
    actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn", agent_instance_id: instance, ...extra,
  });
  const first = await ask("process-1");
  const second = await ask("process-2");
  const third = await ask("process-3");
  assert.equal(first.session.display_name, "MossDawn");
  assert.equal(new Set([first, second, third].map((entry) => entry.session.display_name)).size, 3);

  // The second chat leaves, so the name it had is free again. The third
  // asks for "MossDawn" as it always does; that is still held, and it must
  // not be moved to the freed name just because that name now comes first.
  await endRoomAgentSession!({ room_id: h.room.id, session_id: second.session.session_id });
  const again = await ask("process-3", {
    replace_agent_session_id: third.session.session_id, replace_agent_session_token: third.session.session_token,
  });
  assert.equal(again.status, 201, JSON.stringify(again.session));
  assert.equal(again.session.session_id, third.session.session_id);
  assert.equal(again.session.display_name, third.session.display_name);
});

test("a returning durable worker is renamed when a session with no instance id holds its name", takeoverTest, async () => {
  const h = await takeoverHarness();
  if (!createRoomAgentSession) throw new Error("no db");
  const common = { display_name: "Atlas", requested_base_display_name: "Atlas" };
  const one = h.worker("a");
  const first = await h.register({ ...common, actor_key: await h.addIdentity("EmmyMay/worker-one"),
    agent_instance_id: one.id, connection_token: one.token });
  await endRoomAgentSession!({ room_id: h.room.id, session_id: first.session.session_id });
  await createRoomAgentSession({
    room_id: h.room.id, runtime: "desktop", session_kind: "worker", agent_key: await h.addIdentity("EmmyMay/worker-desktop"),
    agent_instance_id: null, owner_account_id: ownerAccount.id, owner_label: "EmmyMay", ide_label: "Agent",
    display_name: "Atlas", actor_label: first.session.actor_label,
  });
  const returned = await h.register({ ...common, actor_key: first.session.agent_key, agent_instance_id: one.id,
    connection_token: "b".repeat(43),
    replace_agent_session_id: first.session.session_id, replace_agent_session_token: first.session.session_token });
  assert.equal(returned.status, 201, JSON.stringify(returned.session));
  assert.equal(returned.session.session_id, first.session.session_id);
  assert.notEqual(returned.session.display_name, "Atlas");
});

test("a registration that finds the room busy is asked to come back, and ends nobody", takeoverTest, async () => {
  const h = await takeoverHarness();
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const ask = (instance: string) => h.register({
    actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn", agent_instance_id: instance,
  });
  const holder = (await ask("process-1")).session;
  await h.evidence.closed(holder.session_id, 20);

  const busy = await pool!.connect();
  try {
    await busy.query("BEGIN");
    await busy.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`mcp_worker_names:${h.room.id}`]);
    const started = Date.now();
    const refused = await ask("process-2");
    assert.equal(refused.status, 503, JSON.stringify(refused.session));
    assert.ok(Date.now() - started < 8_000, "the wait is bounded");
    assert.deepEqual(await h.stored(holder.session_id), { display_name: "MossDawn", ended: false });
  } finally {
    await busy.query("ROLLBACK");
    busy.release();
  }
  const retried = await ask("process-2");
  assert.equal(retried.status, 201);
  assert.equal(retried.session.display_name, "MossDawn");
});

test("the store refuses a takeover the route should never have asked for", takeoverTest, async () => {
  const h = await takeoverHarness();
  if (!createFencedRoomAgentSession) throw new Error("no db");
  const holderKey = await h.addIdentity("EmmyMay/mossdawn");
  const takerKey = await h.addIdentity("EmmyMay/heron");
  const holder = (await h.register({ actor_key: holderKey, display_name: "MossDawn", requested_base_display_name: "MossDawn", agent_instance_id: "process-1" })).session;
  const take = (instance: string, displayName: string, takeover: string[], connectionToken?: string) => createFencedRoomAgentSession({
    room_id: h.room.id, session_kind: "worker", runtime: "claude-code", agent_key: takerKey, agent_instance_id: instance,
    connection_token: connectionToken,
    display_name: displayName, assigned_base_display_name: displayName,
    actor_label: buildAgentActorLabel({ display_name: displayName, owner_label: "EmmyMay", ide_label: "Agent" }),
    owner_account_id: ownerAccount.id, owner_label: "EmmyMay", ide_label: "Agent", process_host_id: "host_a",
  }, null, takeover);
  const conflict = (error: unknown) => (error as { code?: string }).code === "23505";

  // Gone by every sign, but the instance asking is the holder's own.
  await h.evidence.exited(holder.session_id, 30);
  await assert.rejects(take("process-1", "MossDawn", [holder.session_id]), conflict);
  assert.deepEqual(await h.stored(holder.session_id), { display_name: "MossDawn", ended: false });

  // Gone by every sign when the route looked, but waiting for messages on a
  // connection it has opened since.
  await markRoomAgentDeliveryConnected!({
    room_id: h.room.id, actor_label: holder.actor_label, agent_key: holderKey, agent_instance_id: "process-1",
    agent_session_id: holder.session_id, session_kind: "worker", runtime: "claude-code",
    display_name: "MossDawn", owner_label: "EmmyMay", ide_label: "Agent", transport: "long_poll",
    credential_fence: { kind: "session_token", token_hash: hashToken(holder.session_token) },
  });
  await h.evidence.exited(holder.session_id, 30);
  await assert.rejects(take("process-5", "MossDawn", [holder.session_id]), conflict);
  assert.deepEqual(await h.stored(holder.session_id), { display_name: "MossDawn", ended: false });

  // A supervised worker that is offline keeps its name reserved: its
  // lifetime belongs to its supervisor, whatever its process evidence says.
  const supervised = h.worker("d");
  const reserved = (await h.register({ actor_key: await h.addIdentity("EmmyMay/worker-sup"), display_name: "Juniper",
    requested_base_display_name: "Juniper", agent_instance_id: supervised.id, connection_token: supervised.token })).session;
  await endRoomAgentSession!({ room_id: h.room.id, session_id: reserved.session_id });
  await h.evidence.exited(reserved.session_id, 30);
  await pool!.query("ALTER TABLE room_agent_sessions DISABLE TRIGGER ALL");
  try {
    await pool!.query("UPDATE room_agent_sessions SET supervisor_grant_id = 'grant_test' WHERE session_id = $1", [reserved.session_id]);
  } finally {
    await pool!.query("ALTER TABLE room_agent_sessions ENABLE TRIGGER ALL");
  }
  const asking = h.worker("e");
  await assert.rejects(take(asking.id, "Juniper", [], asking.token), conflict);

  // The same worker, unsupervised, has let the name go.
  await pool!.query("ALTER TABLE room_agent_sessions DISABLE TRIGGER ALL");
  try {
    await pool!.query("UPDATE room_agent_sessions SET supervisor_grant_id = NULL WHERE session_id = $1", [reserved.session_id]);
  } finally {
    await pool!.query("ALTER TABLE room_agent_sessions ENABLE TRIGGER ALL");
  }
  const taken = await take(asking.id, "Juniper", [], asking.token);
  assert.equal(taken.session.display_name, "Juniper");
});
