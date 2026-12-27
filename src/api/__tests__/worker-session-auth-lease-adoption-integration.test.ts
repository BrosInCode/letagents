import assert from "node:assert/strict";
import test from "node:test";

import {
  buildAgentActorLabel,
  type CreatedSession,
  createFencedRoomAgentSession,
  db,
  endRoomAgentSession,
  invoke,
  leaseHarness,
  ownerAccount,
  ownerTokenRequest,
  pool,
  sessionCredentials,
  takeoverHarness,
  takeoverTest,
} from "./worker-session-auth.fixture.js";

test("an agent that starts again holds the leases its old session held", takeoverTest, async () => {
  const h = await takeoverHarness({ realCoordination: true });
  const leases = await leaseHarness(h);
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const body = { actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn" };
  const first = (await h.register({ ...body, agent_instance_id: "process-1" })).session;
  const work = await leases.give(first, "Fix the flaky test", "work", "assigned");
  const review = await leases.give(first, "Review the migration", "review");

  // Its process exits and a new one registers: the name comes back, and with
  // it the work the agent was doing.
  await h.evidence.exited(first.session_id, 5);
  const restarted = (await h.register({ ...body, agent_instance_id: "process-2" })).session;
  assert.equal(restarted.display_name, "MossDawn");
  assert.deepEqual(await leases.held(work.lease.id), {
    agent_session_id: restarted.session_id, agent_key: key, actor_label: restarted.actor_label, epoch: 1, status: "active",
  });
  assert.equal((await leases.held(review.lease.id)).agent_session_id, restarted.session_id);
  // Which is what lets it go on: the old session is refused, the new one
  // moves the task forward.
  const stale = await leases.advance(first, work.task.id, "in_progress");
  assert.equal(stale.statusCode, 401, JSON.stringify(stale.body));
  const moved = await leases.advance(restarted, work.task.id, "in_progress");
  assert.equal(moved.statusCode, 200, JSON.stringify(moved.body));

  assert.equal((await pool!.query(
    "SELECT count(*)::int AS n FROM coordination_events WHERE room_id = $1 AND lease_id = $2 AND event_type = 'lease_adopt'",
    [h.room.id, work.lease.id])).rows[0].n, 1, "the move is on record");

  // It disconnects and registers again, in the same process: what it held
  // is still its own.
  await endRoomAgentSession!({ room_id: h.room.id, session_id: restarted.session_id });
  const again = (await h.register({ ...body, agent_instance_id: "process-2" })).session;
  assert.notEqual(again.session_id, restarted.session_id);
  assert.deepEqual(await leases.held(work.lease.id), {
    agent_session_id: again.session_id, agent_key: key, actor_label: again.actor_label, epoch: 2, status: "active",
  });
  // A review lease has no fence to advance: its epoch stays as it was.
  assert.deepEqual(await leases.held(review.lease.id), {
    agent_session_id: again.session_id, agent_key: key, actor_label: again.actor_label, epoch: 0, status: "active",
  });
});

test("a room admin's disconnect takes an agent's work away; its own disconnect does not", takeoverTest, async () => {
  const h = await takeoverHarness({ realCoordination: true });
  const leases = await leaseHarness(h);
  const disconnect = h.handlers.post.get("/^\\/rooms\\/(.+)\\/agent-sessions\\/([^/]+)\\/disconnect$/");
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const body = { actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn", agent_instance_id: "process-1" };
  const first = (await h.register(body)).session;
  const work = await leases.give(first, "Fix the flaky test", "work", "assigned");

  // The agent disconnects itself and registers again: its work comes with it.
  const left = await invoke(disconnect, ownerTokenRequest(sessionCredentials(first), { params: { 0: h.room.id, 1: first.session_id } }));
  assert.equal(left.statusCode, 200, JSON.stringify(left.body));
  const back = (await h.register(body)).session;
  assert.equal((await leases.held(work.lease.id)).agent_session_id, back.session_id);

  // A room admin disconnects it: the work stays behind for the admin to release.
  const removed = await invoke(disconnect, ownerTokenRequest({}, { params: { 0: h.room.id, 1: back.session_id } }));
  assert.equal(removed.statusCode, 200, JSON.stringify(removed.body));
  const again = (await h.register(body)).session;
  assert.notEqual(again.session_id, back.session_id);
  assert.equal((await leases.held(work.lease.id)).agent_session_id, back.session_id);
});

test("work is not taken from an agent that was only silent, or that only disconnected", takeoverTest, async () => {
  const h = await takeoverHarness({ realCoordination: true });
  const leases = await leaseHarness(h);
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const body = { actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn" };
  const untouched = async (lease: { id: string }, holder: CreatedSession, why: string) => assert.deepEqual(
    await leases.held(lease.id),
    { agent_session_id: holder.session_id, agent_key: key, actor_label: holder.actor_label, epoch: 0, status: "active" }, why);

  // Two processes under one identity, both there. One disconnects, and the
  // other registers again. The first may register again too: its work is
  // not the other's to take.
  const first = (await h.register({ ...body, agent_instance_id: "process-1" })).session;
  const sibling = (await h.register({ ...body, agent_instance_id: "process-2" })).session;
  const work = await leases.give(first, "Fix the flaky test", "work", "assigned");
  await h.evidence.quiet(first.session_id, 0);
  await endRoomAgentSession!({ room_id: h.room.id, session_id: first.session_id });
  const siblingAgain = (await h.register({ ...body, agent_instance_id: "process-2",
    replace_agent_session_id: sibling.session_id, replace_agent_session_token: sibling.session_token })).session;
  await untouched(work.lease, first, "its holder disconnected; nothing says its process exited");
  const firstAgain = (await h.register({ ...body, agent_instance_id: "process-1" })).session;
  assert.equal((await leases.held(work.lease.id)).agent_session_id, firstAgain.session_id);

  // An agent silent for long enough loses its name to a sibling that asks
  // for it. It does not lose its work: silence is not an exit.
  const quiet = (await h.register({ ...body, display_name: "Heron", requested_base_display_name: "Heron",
    agent_instance_id: "process-3" })).session;
  assert.equal(quiet.display_name, "Heron");
  const held = await leases.give(quiet, "Write the release notes", "work", "assigned");
  await h.evidence.none(quiet.session_id, 61);
  const taker = (await h.register({ ...body, display_name: "Heron", requested_base_display_name: "Heron",
    agent_instance_id: "process-2",
    replace_agent_session_id: siblingAgain.session_id, replace_agent_session_token: siblingAgain.session_token })).session;
  assert.equal(taker.display_name, "Heron");
  assert.deepEqual(await h.stored(quiet.session_id), { display_name: "Heron", ended: true });
  await untouched(held.lease, quiet, "its holder was silent; nothing says its process exited");
  // It was there after all. It registers again, under another name, and
  // its work is still its own.
  const back = (await h.register({ ...body, display_name: "Heron", requested_base_display_name: "Heron",
    agent_instance_id: "process-3" })).session;
  assert.notEqual(back.display_name, "Heron");
  assert.equal((await leases.held(held.lease.id)).agent_session_id, back.session_id);
  const moved = await leases.advance(back, held.task.id, "in_progress");
  assert.equal(moved.statusCode, 200, JSON.stringify(moved.body));
});

test("an agent that carries a name on carries its work, under whatever identity it returns", takeoverTest, async () => {
  const h = await takeoverHarness({ realCoordination: true });
  const leases = await leaseHarness(h);
  // Without a durable handle an agent is given a new identity by every
  // process it runs in. Its name is all that says it is the same agent.
  const before = await h.addIdentity("EmmyMay/mossdawn");
  const after = await h.addIdentity("EmmyMay/dunemarsh");
  const asks = { display_name: "MossDawn", requested_base_display_name: "MossDawn" };
  const first = (await h.register({ ...asks, actor_key: before, agent_instance_id: "process-1" })).session;
  const work = await leases.give(first, "Fix the flaky test", "work", "assigned");
  const review = await leases.give(first, "Review the migration", "review");

  await h.evidence.exited(first.session_id, 5);
  const restarted = (await h.register({ ...asks, actor_key: after, agent_instance_id: "process-2" })).session;
  assert.equal(restarted.display_name, "MossDawn");
  assert.equal(restarted.agent_key, after);
  assert.deepEqual(await leases.held(work.lease.id), {
    agent_session_id: restarted.session_id, agent_key: after, actor_label: restarted.actor_label, epoch: 1, status: "active",
  });
  // A review is asked for by each identity in its own right, and stays.
  assert.equal((await leases.held(review.lease.id)).agent_session_id, first.session_id);
  const assigned = (await pool!.query("SELECT assignee, assignee_agent_key FROM tasks WHERE room_id = $1 AND number = $2",
    [h.room.id, Number(work.task.id.replace("task_", ""))])).rows[0];
  assert.deepEqual(assigned, { assignee: restarted.actor_label, assignee_agent_key: after });
  const moved = await leases.advance(restarted, work.task.id, "in_progress");
  assert.equal(moved.statusCode, 200, JSON.stringify(moved.body));
});

test("nothing passes from an identity that is still in the room", takeoverTest, async () => {
  const h = await takeoverHarness();
  const leases = await leaseHarness(h);
  // An identity whose key is not its name: a name that is also a key
  // cannot pass on at all while that identity has a session.
  const theirs = await h.addIdentity("EmmyMay/reefwave");
  const mine = await h.addIdentity("EmmyMay/dunemarsh");
  const asks = { display_name: "MossDawn", requested_base_display_name: "MossDawn" };
  // One identity, two processes. The one called MossDawn holds the work.
  const named = (await h.register({ ...asks, actor_key: theirs, agent_instance_id: "process-1" })).session;
  const sibling = (await h.register({ ...asks, actor_key: theirs, agent_instance_id: "process-2" })).session;
  assert.notEqual(sibling.display_name, "MossDawn");
  const work = await leases.give(named, "Fix the flaky test", "work", "assigned");

  // Its process goes, and another agent is given the name. The identity
  // that had the work is still here, in its other process: the work is its.
  await h.evidence.exited(named.session_id, 5);
  await h.evidence.quiet(sibling.session_id, 1);
  const other = (await h.register({ ...asks, actor_key: mine, agent_instance_id: "process-3" })).session;
  assert.equal(other.display_name, "MossDawn");
  assert.deepEqual(await leases.held(work.lease.id), {
    agent_session_id: named.session_id, agent_key: theirs, actor_label: named.actor_label, epoch: 0, status: "active",
  });
  const again = (await h.register({ actor_key: theirs, display_name: sibling.display_name,
    requested_base_display_name: sibling.display_name, agent_instance_id: "process-2",
    replace_agent_session_id: sibling.session_id, replace_agent_session_token: sibling.session_token })).session;
  assert.equal(again.session_id, sibling.session_id);
  assert.deepEqual(await leases.held(work.lease.id), {
    agent_session_id: sibling.session_id, agent_key: theirs, actor_label: again.actor_label, epoch: 1, status: "active",
  });
});

test("a durable worker's name may pass on while it is away; its work waits for it", takeoverTest, async () => {
  const h = await takeoverHarness({ realCoordination: true });
  const leases = await leaseHarness(h);
  const common = { display_name: "Atlas", requested_base_display_name: "Atlas" };
  const one = h.worker("a");
  const two = h.worker("b");
  const first = (await h.register({ ...common, actor_key: await h.addIdentity("EmmyMay/worker-one"),
    agent_instance_id: one.id, connection_token: one.token })).session;
  const work = await leases.give(first, "Write the release notes", "work", "assigned");
  const reviewing = await leases.give(first, "Review the migration", "review");

  // Its chat is closed for the night: the process says it is exiting. Another
  // durable worker of the same owner asks for its name and is given it. The
  // identity that held the work comes back to its own row, so the work is
  // not the other's to take.
  await h.evidence.exited(first.session_id, 5);
  const other = (await h.register({ ...common, actor_key: await h.addIdentity("EmmyMay/worker-two"),
    agent_instance_id: two.id, connection_token: two.token })).session;
  assert.equal(other.display_name, "Atlas");
  assert.equal((await leases.held(work.lease.id)).agent_session_id, first.session_id);
  assert.equal((await leases.held(reviewing.lease.id)).agent_session_id, first.session_id);
  assert.equal("adopted_task_leases" in (other as object), false);

  const returning = await h.register({ ...common, actor_key: first.agent_key, agent_instance_id: one.id,
    connection_token: "d".repeat(43),
    replace_agent_session_id: first.session_id, replace_agent_session_token: first.session_token });
  assert.equal(returning.status, 201, JSON.stringify(returning.session));
  const returned = returning.session;
  assert.notEqual(returned.display_name, "Atlas");
  assert.equal(returned.session_id, first.session_id);
  assert.equal((await leases.held(work.lease.id)).agent_session_id, returned.session_id);
  // It works under its new label, and the board says so: "Atlas" is
  // someone else now.
  assert.equal((await leases.held(work.lease.id)).actor_label, returned.actor_label);
  const assigned = (await pool!.query("SELECT assignee, assignee_agent_key FROM tasks WHERE room_id = $1 AND number = $2",
    [h.room.id, Number(work.task.id.replace("task_", ""))])).rows[0];
  assert.deepEqual(assigned, { assignee: returned.actor_label, assignee_agent_key: returned.agent_key });
  const moved = await leases.advance(returned, work.task.id, "in_progress");
  assert.equal(moved.statusCode, 200, JSON.stringify(moved.body));
  const refused = await leases.advance(other, work.task.id, "in_review");
  assert.notEqual(refused.statusCode, 200);
});

test("leases are not adopted from a live session, a supervised one, or another owner's", takeoverTest, async () => {
  const h = await takeoverHarness();
  const leases = await leaseHarness(h);
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const body = { actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn" };
  const live = (await h.register({ ...body, agent_instance_id: "process-1" })).session;
  const supervised = (await h.register({ ...body, agent_instance_id: "process-2" })).session;
  const theirs = (await h.register({ ...body, agent_instance_id: "process-3" })).session;
  const expired = (await h.register({ ...body, agent_instance_id: "process-4" })).session;
  const fromLive = await leases.give(live, "Held by a session that is there");
  const fromSupervised = await leases.give(supervised, "Held under a supervisor");
  const fromTheirs = await leases.give(theirs, "Held by another owner's session");
  const fromExpired = await leases.give(expired, "Held by a lease that ran out");
  for (const session of [supervised, theirs, expired]) {
    await endRoomAgentSession!({ room_id: h.room.id, session_id: session.session_id });
  }
  await pool!.query("ALTER TABLE room_agent_sessions DISABLE TRIGGER ALL");
  try {
    await pool!.query("UPDATE room_agent_sessions SET supervisor_grant_id = 'grant_test' WHERE session_id = $1", [supervised.session_id]);
    await pool!.query("UPDATE room_agent_sessions SET owner_account_id = 'acct_someone_else' WHERE session_id = $1", [theirs.session_id]);
  } finally {
    await pool!.query("ALTER TABLE room_agent_sessions ENABLE TRIGGER ALL");
  }
  // Another agent of the same owner, under another name, whose process has
  // exited and which has left the room: its work is not this agent's.
  const stranger = (await h.register({ actor_key: await h.addIdentity("EmmyMay/cedarpeak"), display_name: "CedarPeak",
    requested_base_display_name: "CedarPeak", agent_instance_id: "process-6" })).session;
  const fromStranger = await leases.give(stranger, "Held by another agent");
  await endRoomAgentSession!({ room_id: h.room.id, session_id: stranger.session_id });
  // Every one of their processes is known to have exited. That alone moves
  // nothing: the live one's session has not ended, and may yet be resumed.
  for (const session of [live, supervised, theirs, expired, stranger]) await h.evidence.exited(session.session_id, 30);
  await pool!.query("UPDATE task_leases SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1", [fromExpired.lease.id]);

  // It asks for a name nobody holds, so that it takes nothing over.
  const next = (await h.register({ ...body, display_name: "Heron", requested_base_display_name: "Heron",
    agent_instance_id: "process-5" })).session;
  assert.equal(next.display_name, "Heron");
  assert.deepEqual(await h.stored(live.session_id), { display_name: "MossDawn", ended: false });
  assert.equal((await pool!.query("SELECT status FROM task_leases WHERE id = $1", [fromExpired.lease.id])).rows[0].status, "active");
  assert.equal((await leases.held(fromStranger.lease.id)).agent_session_id, stranger.session_id);
  assert.equal((await leases.held(fromLive.lease.id)).agent_session_id, live.session_id);
  assert.equal((await leases.held(fromSupervised.lease.id)).agent_session_id, supervised.session_id);
  assert.equal((await leases.held(fromTheirs.lease.id)).agent_session_id, theirs.session_id);
  assert.equal((await leases.held(fromExpired.lease.id)).agent_session_id, expired.session_id);
  assert.notEqual(next.session_id, live.session_id);
});

test("a lease that something is writing to is left for the next registration", takeoverTest, async () => {
  const h = await takeoverHarness();
  const leases = await leaseHarness(h);
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const body = { actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn" };
  const first = (await h.register({ ...body, agent_instance_id: "process-1" })).session;
  const work = await leases.give(first, "Fix the flaky test");
  await endRoomAgentSession!({ room_id: h.room.id, session_id: first.session_id });
  await h.evidence.exited(first.session_id, 5);

  const writing = await pool!.connect();
  let second: CreatedSession;
  try {
    await writing.query("BEGIN");
    await writing.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`task_lease:${work.lease.id}`]);
    const started = Date.now();
    second = (await h.register({ ...body, agent_instance_id: "process-2" })).session;
    assert.ok(Date.now() - started < 3_000, "the registration does not wait for the lease");
    assert.equal((await leases.held(work.lease.id)).agent_session_id, first.session_id);
  } finally {
    await writing.query("ROLLBACK");
    writing.release();
  }
  const again = (await h.register({ ...body, agent_instance_id: "process-2",
    replace_agent_session_id: second.session_id, replace_agent_session_token: second.session_token })).session;
  assert.equal((await leases.held(work.lease.id)).agent_session_id, again.session_id);
});

test("an agent is told which of its work it holds again, and the board names it", takeoverTest, async () => {
  const h = await takeoverHarness();
  const leases = await leaseHarness(h);
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const first = (await h.register({ actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn",
    agent_instance_id: "process-1" })).session;
  const work = await leases.give(first, "Fix the flaky test", "work", "assigned");
  const before = (await pool!.query("SELECT last_heartbeat_at FROM task_leases WHERE id = $1", [work.lease.id])).rows[0];
  await pool!.query("UPDATE task_leases SET last_heartbeat_at = NOW() - INTERVAL '1 hour' WHERE id = $1", [work.lease.id]);

  // It returns under another name: the one it had is asked for by nobody.
  await h.evidence.exited(first.session_id, 5);
  await endRoomAgentSession!({ room_id: h.room.id, session_id: first.session_id });
  await h.evidence.exited(first.session_id, 5);
  const restarted = await h.register({ actor_key: key, display_name: "Heron", requested_base_display_name: "Heron",
    agent_instance_id: "process-2" });
  assert.equal(restarted.session.display_name, "Heron");
  assert.deepEqual((restarted.session as unknown as { adopted_task_leases: unknown }).adopted_task_leases,
    [{ lease_id: work.lease.id, task_id: work.task.id, kind: "work" }]);
  assert.equal((await leases.held(work.lease.id)).actor_label, restarted.session.actor_label);
  const after = (await pool!.query(
    "SELECT last_heartbeat_at > NOW() - INTERVAL '1 minute' AS fresh FROM task_leases WHERE id = $1", [work.lease.id])).rows[0];
  assert.ok(before && after.fresh, "a lease that moved is a lease that is held");
  const assigned = (await pool!.query("SELECT assignee, assignee_agent_key FROM tasks WHERE room_id = $1 AND number = $2",
    [h.room.id, Number(work.task.id.replace("task_", ""))])).rows[0];
  assert.deepEqual(assigned, { assignee: restarted.session.actor_label, assignee_agent_key: key });

  // Nothing is said when there is nothing to say.
  const again = await h.register({ actor_key: key, display_name: "Heron", requested_base_display_name: "Heron",
    agent_instance_id: "process-2",
    replace_agent_session_id: restarted.session.session_id, replace_agent_session_token: restarted.session.session_token });
  assert.equal("adopted_task_leases" in (again.session as object), false);
});

test("a lease that moved while it was being adopted is left where it went", takeoverTest, async () => {
  const h = await takeoverHarness();
  const leases = await leaseHarness(h);
  if (!db) throw new Error("no db");
  const { adoptTaskLeasesFromEndedSessionsTx } = await import("../db/coordination/lease-adoption.js");
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const body = { actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn" };
  const first = (await h.register({ ...body, agent_instance_id: "process-1" })).session;
  const work = await leases.give(first, "Fix the flaky test");
  await endRoomAgentSession!({ room_id: h.room.id, session_id: first.session_id });
  await h.evidence.exited(first.session_id, 5);
  // A successor that has adopted the lease already; the lease is then put
  // back, so that the adoption under test finds it to adopt.
  const successor = (await h.register({ ...body, display_name: "Heron", requested_base_display_name: "Heron",
    agent_instance_id: "process-9" })).session;
  await pool!.query("UPDATE task_leases SET agent_session_id = $2, actor_label = $3, epoch = 0 WHERE id = $1",
    [work.lease.id, first.session_id, first.actor_label]);

  // Between reading the lease and locking its row, something else that does
  // not take the lease's advisory lock advanced it. (Once the row is locked,
  // nothing can.)
  const adopted = await db.transaction(async (tx) => {
    const original = tx.execute.bind(tx);
    let advanced = false;
    const racing = Object.assign(Object.create(tx), {
      execute: async (query: unknown) => {
        const result = await original(query as never);
        if (!advanced) {
          advanced = true;
          await pool!.query("UPDATE task_leases SET epoch = epoch + 1 WHERE id = $1", [work.lease.id]);
        }
        return result;
      },
    });
    return adoptTaskLeasesFromEndedSessionsTx(racing, {
      room_id: h.room.id, agent_key: key, owner_account_id: ownerAccount.id,
      successor: { session_id: successor.session_id, agent_instance_id: "process-9",
        actor_label: successor.actor_label, display_name: successor.display_name, process_host_id: "host_a" },
      now: new Date().toISOString(),
    });
  });
  assert.deepEqual(adopted, []);
  assert.deepEqual(await leases.held(work.lease.id), {
    agent_session_id: first.session_id, agent_key: key, actor_label: first.actor_label, epoch: 1, status: "active",
  });
});

test("a supervised worker adopts nothing: its leases move on its supervisor's word", takeoverTest, async () => {
  const h = await takeoverHarness();
  const leases = await leaseHarness(h);
  if (!createFencedRoomAgentSession) throw new Error("no db");
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const first = (await h.register({ actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn",
    agent_instance_id: "process-1" })).session;
  const work = await leases.give(first, "Fix the flaky test");
  await h.evidence.exited(first.session_id, 5);
  await endRoomAgentSession!({ room_id: h.room.id, session_id: first.session_id });
  await h.evidence.exited(first.session_id, 5);
  await pool!.query("ALTER TABLE room_agent_sessions DISABLE TRIGGER ALL");
  try {
    const created = await createFencedRoomAgentSession({
      room_id: h.room.id, session_kind: "worker", runtime: "codex", agent_key: key, agent_instance_id: "daemon:process-2",
      display_name: "MossDawn", assigned_base_display_name: "MossDawn",
      actor_label: buildAgentActorLabel({ display_name: "MossDawn", owner_label: "EmmyMay", ide_label: "Agent" }),
      owner_account_id: ownerAccount.id, owner_label: "EmmyMay", ide_label: "Agent", process_host_id: "host_a",
      supervisor_grant_id: "grant_test",
    }, null, []);
    assert.deepEqual(created.adopted_task_leases, []);
  } finally {
    await pool!.query("ALTER TABLE room_agent_sessions ENABLE TRIGGER ALL");
  }
  assert.equal((await leases.held(work.lease.id)).agent_session_id, first.session_id);
});
