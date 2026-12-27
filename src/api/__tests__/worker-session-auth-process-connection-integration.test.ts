import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  type CreatedSession,
  dbModule,
  endRoomAgentSession,
  invoke,
  leaseHarness,
  LETAGENTS_AGENT_SESSION_ID_HEADER,
  LETAGENTS_AGENT_SESSION_TOKEN_HEADER,
  ownerTokenRequest,
  pool,
  sessionCredentials,
  takeoverHarness,
  takeoverTest,
} from "./worker-session-auth.fixture.js";

test("a process connection records when the process was there and when it left", takeoverTest, async () => {
  const h = await takeoverHarness();
  if (!dbModule) throw new Error("no db");
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const session = (await h.register({ actor_key: key, display_name: "MossDawn", agent_instance_id: "process-1" })).session;
  const row = async () => (await pool!.query(
    "SELECT process_seen_at IS NOT NULL AS seen, process_disconnected_at IS NOT NULL AS disconnected FROM room_agent_sessions WHERE session_id = $1",
    [session.session_id],
  )).rows[0] as { seen: boolean; disconnected: boolean };
  assert.deepEqual(await row(), { seen: false, disconnected: false }, "nothing is known until the process connects");

  const dropped = await dbModule.openRoomAgentProcessConnection({ session_id: session.session_id, room_id: h.room.id });
  assert.ok(dropped);
  assert.deepEqual(await row(), { seen: true, disconnected: false });
  // The connection drops and the process reopens it. The old connection's
  // close arrives late, and must not say the process has left.
  const reopened = await dbModule.openRoomAgentProcessConnection({ session_id: session.session_id, room_id: h.room.id });
  assert.ok(reopened);
  await dbModule.closeRoomAgentProcessConnection({ session_id: session.session_id, connection_id: dropped! });
  assert.deepEqual(await row(), { seen: true, disconnected: false });
  assert.equal(await dbModule.refreshRoomAgentProcessConnection({ session_id: session.session_id, connection_id: dropped! }), "replaced");
  assert.equal(await dbModule.refreshRoomAgentProcessConnection({ session_id: session.session_id, connection_id: reopened! }), "current");

  // A process that exits speaks for its own connection. Another process
  // holds the session now, so the exit of the first says nothing about it.
  const exit = (connection_id: string | null) =>
    dbModule!.recordRoomAgentProcessExit({ session_id: session.session_id, room_id: h.room.id, connection_id });
  const exited = async () => (await pool!.query(
    "SELECT process_connection_id = 'exited' AS exited FROM room_agent_sessions WHERE session_id = $1", [session.session_id],
  )).rows[0].exited as boolean;
  assert.equal(await exit(dropped!), false);
  assert.equal(await exit(null), false, "a process with no connection cannot speak over one that has");
  assert.equal(await exited(), false);
  assert.equal(await exit(reopened!), true);
  assert.equal(await exited(), true);
  assert.equal(await dbModule.refreshRoomAgentProcessConnection({ session_id: session.session_id, connection_id: reopened! }), "replaced");
  // The process starts again and connects: it is there.
  const restarted = await dbModule.openRoomAgentProcessConnection({ session_id: session.session_id, room_id: h.room.id });
  assert.equal(await exited(), false);
  assert.deepEqual(await row(), { seen: true, disconnected: false });
  await dbModule.closeRoomAgentProcessConnection({ session_id: session.session_id, connection_id: restarted! });
  assert.equal(await exit(null), true, "its connection had dropped when it exited");
  const last = await dbModule.openRoomAgentProcessConnection({ session_id: session.session_id, room_id: h.room.id });

  await dbModule.closeRoomAgentProcessConnection({ session_id: session.session_id, connection_id: last! });
  assert.deepEqual(await row(), { seen: true, disconnected: true });

  await endRoomAgentSession!({ room_id: h.room.id, session_id: session.session_id });
  assert.equal(await dbModule.openRoomAgentProcessConnection({ session_id: session.session_id, room_id: h.room.id }), null,
    "an ended session accepts no connection");
});

// The routes themselves, driven as a process drives them.
async function processRoutes(h: Awaited<ReturnType<typeof takeoverHarness>>) {
  const { waitForSseCleanupDrain } = await import("../http/sse.js");
  const connections = await import("../rooms/agent-process-connections.js");
  const open = h.handlers.get.get("/^\\/rooms\\/(.+)\\/agent-sessions\\/([^/]+)\\/process$/");
  const exit = h.handlers.post.get("/^\\/rooms\\/(.+)\\/agent-sessions\\/([^/]+)\\/process\\/exit$/");
  const disconnect = h.handlers.post.get("/^\\/rooms\\/(.+)\\/agent-sessions\\/([^/]+)\\/disconnect$/");
  const connect = async (
    targetSessionId: string,
    credentials: { session_id: string; session_token: string },
    account: Record<string, unknown> = {},
  ) => {
    const req = Object.assign(new EventEmitter(), ownerTokenRequest({}, {
      ...account,
      params: { 0: h.room.id, 1: targetSessionId },
      headers: {
        [LETAGENTS_AGENT_SESSION_ID_HEADER.toLowerCase()]: credentials.session_id,
        [LETAGENTS_AGENT_SESSION_TOKEN_HEADER.toLowerCase()]: credentials.session_token,
      },
    }));
    const written: string[] = [];
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200, body: null as unknown, writableEnded: false, destroyed: false,
      writableNeedDrain: false, writableLength: 0, socket: null,
      status(code: number) { this.statusCode = code; return this; },
      json(payload: unknown) { this.body = payload; return this; },
      setHeader() { return this; },
      flushHeaders() { return undefined; },
      write(chunk: string) { written.push(chunk); return true; },
      end() { this.writableEnded = true; return this; },
    });
    await open!(req as never, res as never);
    return {
      status: res.statusCode, body: res.body as { code?: string } | null, written,
      get closed() { return res.writableEnded; },
      connectionId: () => /"connection_id":"([^"]+)"/.exec(written.join(""))?.[1] ?? null,
      // The process goes away: its end of the connection closes.
      drop: async () => { req.emit("close"); await waitForSseCleanupDrain(); },
      settle: waitForSseCleanupDrain,
    };
  };
  const evidence = async (sessionId: string) => (await pool!.query(
    `SELECT process_seen_at IS NOT NULL AS seen, process_disconnected_at IS NOT NULL AS disconnected,
            process_connection_id AS connection FROM room_agent_sessions WHERE session_id = $1`, [sessionId],
  )).rows[0] as { seen: boolean; disconnected: boolean; connection: string | null };
  return { connect, exit, disconnect, evidence, connections };
}

test("the process connection is open to a session's own process and to no one else", takeoverTest, async () => {
  const h = await takeoverHarness();
  const routes = await processRoutes(h);
  const mine = (await h.register({ actor_key: await h.addIdentity("EmmyMay/mossdawn"), display_name: "MossDawn", agent_instance_id: "process-1" })).session;
  const other = (await h.register({ actor_key: await h.addIdentity("EmmyMay/heron"), display_name: "Heron", agent_instance_id: "process-2" })).session;

  // Another session's id and an id that does not exist are refused alike,
  // so the answer says nothing of which sessions exist.
  assert.equal((await routes.connect(other.session_id, mine)).status, 403);
  assert.equal((await routes.connect("agent_session_999999", mine)).status, 403);
  assert.equal((await routes.connect(mine.session_id, { session_id: mine.session_id, session_token: "not-the-token" })).status, 401);
  assert.deepEqual(await routes.evidence(other.session_id), { seen: false, disconnected: false, connection: null });
  assert.deepEqual(await routes.evidence(mine.session_id), { seen: false, disconnected: false, connection: null });

  const connection = await routes.connect(mine.session_id, mine);
  assert.equal(connection.status, 200);
  assert.ok(connection.connectionId(), "the process is told the name of its connection");
  assert.deepEqual(await routes.evidence(mine.session_id), { seen: true, disconnected: false, connection: connection.connectionId() });
  await connection.drop();
  assert.deepEqual(await routes.evidence(mine.session_id), { seen: true, disconnected: true, connection: connection.connectionId() });
  assert.equal(routes.connections.heldAgentProcessConnectionCount(), 0);
});

test("a process whose session ended is told so, connected or not", takeoverTest, async () => {
  const h = await takeoverHarness();
  const routes = await processRoutes(h);
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const ask = (instance: string) => h.register({
    actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn", agent_instance_id: instance,
  });

  // Connected when its session is ended: told at once, over the connection.
  const first = (await ask("process-1")).session;
  const connection = await routes.connect(first.session_id, first);
  const ended = await invoke(routes.disconnect, ownerTokenRequest(sessionCredentials(first), {
    params: { 0: h.room.id, 1: first.session_id },
  }));
  assert.equal(ended.statusCode, 200, JSON.stringify(ended.body));
  await connection.settle();
  assert.ok(connection.written.join("").includes("event: ended"));
  assert.equal(connection.closed, true);

  // Its name passes on. A connection it still had open, against what the
  // evidence said, is told at once; and it is told again when it next asks.
  // It is refused as a stranger only if it cannot prove the session was its
  // own, or if it is asked after on another owner's account.
  const second = (await ask("process-2")).session;
  const stillOpen = await routes.connect(second.session_id, second);
  await h.evidence.closed(second.session_id, 20);
  const taker = (await ask("process-3")).session;
  assert.equal(taker.display_name, "MossDawn");
  await stillOpen.settle();
  assert.ok(stillOpen.written.join("").includes("event: ended"));
  const returning = await routes.connect(second.session_id, second);
  assert.equal(returning.status, 410);
  assert.equal(returning.body?.code, "agent_session_ended");
  assert.equal((await routes.connect(second.session_id, { session_id: second.session_id, session_token: "not-the-token" })).status, 401);
  assert.equal((await routes.connect(second.session_id, second, {
    sessionAccount: { account_id: "acct_someone_else", login: "someone", display_name: "Someone" },
  })).status, 401);
});

test("a worker that disconnects while its process runs keeps its name for the full window", takeoverTest, async () => {
  const h = await takeoverHarness();
  const routes = await processRoutes(h);
  const worker = h.worker("a");
  const common = { display_name: "Atlas", requested_base_display_name: "Atlas" };
  const first = (await h.register({ ...common, actor_key: await h.addIdentity("EmmyMay/worker-one"),
    agent_instance_id: worker.id, connection_token: worker.token }, "host_a")).session;
  const connection = await routes.connect(first.session_id, first);
  const left = await invoke(routes.disconnect, ownerTokenRequest(sessionCredentials(first), {
    params: { 0: h.room.id, 1: first.session_id },
  }));
  assert.equal(left.statusCode, 200, JSON.stringify(left.body));
  await connection.settle();
  assert.equal(connection.closed, true);
  // The room closed the connection, not the process: nothing is recorded
  // against the process, which is still running.
  assert.equal((await routes.evidence(first.session_id)).disconnected, false);

  const age = (minutes: number) => pool!.query(
    `UPDATE room_agent_sessions SET process_seen_at = NOW() - INTERVAL '${minutes} minutes',
       last_seen_at = NOW() - INTERVAL '${minutes} minutes', agent_heard_at = NOW() - INTERVAL '${minutes} minutes'
     WHERE session_id = $1`, [first.session_id]);
  let asked = 0;
  const askFor = async () => {
    asked += 1;
    const other = h.worker("bcdef"[asked]!);
    return (await h.register({ ...common, actor_key: await h.addIdentity(`EmmyMay/worker-other-${asked}`),
      agent_instance_id: other.id, connection_token: other.token }, "host_a")).session;
  };
  await age(9);
  assert.notEqual((await askFor()).display_name, "Atlas", "same machine, nine minutes on: still reserved");
  await age(11);
  assert.equal((await askFor()).display_name, "Atlas");
});

test("a server that shuts down lets go of its connections and says nothing about the processes", takeoverTest, async () => {
  const h = await takeoverHarness();
  const routes = await processRoutes(h);
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const holder = (await h.register({ actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn", agent_instance_id: "process-1" })).session;
  const connection = await routes.connect(holder.session_id, holder);
  assert.equal(routes.connections.heldAgentProcessConnectionCount(), 1);

  routes.connections.releaseAgentProcessConnectionsForShutdown();
  await connection.settle();
  assert.equal(connection.closed, true, "nothing is left open to hold the server up");
  assert.equal(routes.connections.heldAgentProcessConnectionCount(), 0);
  assert.deepEqual(await routes.evidence(holder.session_id), { seen: true, disconnected: false, connection: connection.connectionId() });

  // However long the server is away, the process is not taken for gone on
  // the strength of a connection the server itself closed.
  await pool!.query("UPDATE room_agent_sessions SET process_seen_at = NOW() - INTERVAL '5 minutes', last_seen_at = NOW() - INTERVAL '5 minutes' WHERE session_id = $1", [holder.session_id]);
  const other = await h.register({ actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn", agent_instance_id: "process-2" });
  assert.notEqual(other.session.display_name, "MossDawn");
  assert.deepEqual(await h.stored(holder.session_id), { display_name: "MossDawn", ended: false });

  // A connection that arrives while the server is letting go is let go too.
  try {
    const late = await routes.connect(holder.session_id, holder);
    await late.settle();
    assert.equal(late.closed, true);
    assert.equal(routes.connections.heldAgentProcessConnectionCount(), 0);
    assert.equal((await routes.evidence(holder.session_id)).disconnected, false);
  } finally {
    routes.connections.resumeAgentProcessConnections();
  }
});

test("a session that registers again in place is not told it has ended", takeoverTest, async () => {
  const h = await takeoverHarness();
  const routes = await processRoutes(h);
  const body = { actor_key: await h.addIdentity("EmmyMay/mossdawn"), display_name: "MossDawn",
    requested_base_display_name: "MossDawn", agent_instance_id: "process-1" };
  const first = (await h.register(body)).session;
  const connection = await routes.connect(first.session_id, first);
  const again = await h.register({ ...body,
    replace_agent_session_id: first.session_id, replace_agent_session_token: first.session_token });
  assert.equal(again.status, 201, JSON.stringify(again.session));
  assert.equal(again.session.session_id, first.session_id);
  await connection.settle();
  assert.equal(connection.written.join("").includes("event: ended"), false);
  await connection.drop();
});

test("a process announces its exit over the route, for its own connection only", takeoverTest, async () => {
  const h = await takeoverHarness();
  const routes = await processRoutes(h);
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const ask = (instance: string, host: string) => h.register({
    actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn", agent_instance_id: instance,
  }, host);
  const holder = (await ask("process-1", "host_a")).session;
  const other = (await h.register({ actor_key: await h.addIdentity("EmmyMay/heron"), display_name: "Heron", agent_instance_id: "process-9" })).session;
  const connection = await routes.connect(holder.session_id, holder);
  const announce = (targetSessionId: string, credentials: CreatedSession, connectionId: string | null) => invoke(routes.exit,
    ownerTokenRequest({ ...sessionCredentials(credentials), process_connection_id: connectionId }, {
      params: { 0: h.room.id, 1: targetSessionId },
    }));

  assert.equal((await announce(holder.session_id, other, connection.connectionId())).statusCode, 403, "not for another's session");
  const stale = await announce(holder.session_id, holder, "00000000-0000-4000-8000-000000000000");
  assert.deepEqual(stale.body, { recorded: false }, "not for a connection that is not the one open");
  assert.equal((await routes.evidence(holder.session_id)).connection, connection.connectionId());

  await connection.drop();
  const announced = await announce(holder.session_id, holder, connection.connectionId());
  assert.deepEqual(announced.body, { recorded: true });
  assert.equal((await routes.evidence(holder.session_id)).connection, "exited");

  // The exit is never recorded as earlier than the last thing the agent
  // did, even if the clocks that stamped the two disagree.
  await pool!.query("UPDATE room_agent_sessions SET process_connection_id = 'open-again', process_disconnected_at = NULL, agent_heard_at = NOW() + INTERVAL '2 seconds' WHERE session_id = $1", [holder.session_id]);
  assert.equal(await dbModule!.recordRoomAgentProcessExit({ session_id: holder.session_id, room_id: h.room.id, connection_id: "open-again" }), true);
  const stamps = (await pool!.query("SELECT process_disconnected_at >= agent_heard_at AS ordered FROM room_agent_sessions WHERE session_id = $1", [holder.session_id])).rows[0];
  assert.equal(stamps.ordered, true);

  // The announcement was itself a room call, heard as it was made. It does
  // not count as the agent being heard from after it left.
  const next = await ask("process-2", "host_b");
  assert.equal(next.session.display_name, "MossDawn");
  assert.deepEqual(await h.stored(holder.session_id), { display_name: "MossDawn", ended: true });
});

test("what was known of one process is not held against the next to register", takeoverTest, async () => {
  const h = await takeoverHarness();
  const routes = await processRoutes(h);
  const worker = h.worker("a");
  const common = { display_name: "Atlas", requested_base_display_name: "Atlas" };
  const durable = { ...common, actor_key: await h.addIdentity("EmmyMay/worker-one"), agent_instance_id: worker.id, connection_token: worker.token };
  const first = (await h.register(durable, "host_a")).session;
  await h.evidence.exited(first.session_id, 30);

  // Its process starts again and registers. Whether or not this one ever
  // opens a connection, the exit of the last one says nothing about it.
  const again = await h.register({ ...durable, connection_token: "b".repeat(43),
    replace_agent_session_id: first.session_id, replace_agent_session_token: first.session_token }, "host_a");
  assert.equal(again.status, 201, JSON.stringify(again.session));
  assert.equal(again.session.session_id, first.session_id);
  assert.deepEqual(await routes.evidence(first.session_id), { seen: false, disconnected: false, connection: null });

  const other = h.worker("c");
  const asked = await h.register({ ...common, actor_key: await h.addIdentity("EmmyMay/worker-two"),
    agent_instance_id: other.id, connection_token: other.token }, "host_b");
  assert.notEqual(asked.session.display_name, "Atlas");
  assert.deepEqual(await h.stored(first.session_id), { display_name: "Atlas", ended: false });
});

test("a connection let go of after the session ended is not a process that exited", takeoverTest, async () => {
  const h = await takeoverHarness();
  const routes = await processRoutes(h);
  const leases = await leaseHarness(h);
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const body = { actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn" };
  const first = (await h.register({ ...body, agent_instance_id: "process-1" }, "host_a")).session;
  const sibling = (await h.register({ ...body, agent_instance_id: "process-2" }, "host_a")).session;
  const work = await leases.give(first, "Fix the flaky test");

  // The session ends on one server while another holds its connection. The
  // process then lets the connection go, and that server records the close.
  const connection = await routes.connect(first.session_id, first);
  await endRoomAgentSession!({ room_id: h.room.id, session_id: first.session_id });
  await dbModule!.closeRoomAgentProcessConnection({ session_id: first.session_id, connection_id: connection.connectionId()! });
  assert.equal((await routes.evidence(first.session_id)).disconnected, false, "nothing is recorded on an ended session");

  // Even were it recorded, a close after the end is no exit.
  await pool!.query(`UPDATE room_agent_sessions SET process_disconnected_at = ended_at + INTERVAL '2 seconds',
    process_seen_at = ended_at + INTERVAL '2 seconds', agent_heard_at = ended_at - INTERVAL '1 second',
    last_seen_at = ended_at - INTERVAL '1 second' WHERE session_id = $1`, [first.session_id]);
  await pool!.query("UPDATE room_agent_sessions SET ended_at = ended_at - INTERVAL '20 seconds', process_disconnected_at = process_disconnected_at - INTERVAL '20 seconds', process_seen_at = process_seen_at - INTERVAL '20 seconds', agent_heard_at = agent_heard_at - INTERVAL '20 seconds', last_seen_at = last_seen_at - INTERVAL '20 seconds' WHERE session_id = $1", [first.session_id]);
  const again = (await h.register({ ...body, agent_instance_id: "process-2",
    replace_agent_session_id: sibling.session_id, replace_agent_session_token: sibling.session_token }, "host_a")).session;
  assert.equal(again.session_id, sibling.session_id);
  assert.equal((await leases.held(work.lease.id)).agent_session_id, first.session_id);
  await connection.drop();
});
