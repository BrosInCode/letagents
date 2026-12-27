import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  AGENT_SESSION_ENDED_ADVICE,
  buildAgentActorLabel,
  type CreatedSession,
  createFencedRoomAgentSession,
  dbModule,
  endRoomAgentSession,
  hashToken,
  invoke,
  markRoomAgentDeliveryConnected,
  ownerAccount,
  ownerTokenRequest,
  pool,
  sessionCredentials,
  takeoverHarness,
  takeoverTest,
} from "./worker-session-auth.fixture.js";

test("of two durable workers under one name, the older keeps it when it reconnects", takeoverTest, async () => {
  const h = await takeoverHarness();
  const common = { display_name: "Atlas", requested_base_display_name: "Atlas" };
  const one = h.worker("a");
  const two = h.worker("b");
  const senior = (await h.register({ ...common, ide_label: "Agent", actor_key: await h.addIdentity("EmmyMay/worker-one"),
    agent_instance_id: one.id, connection_token: one.token })).session;
  // A namesake under another label, as the store once allowed.
  const junior = (await h.register({ display_name: "Heron", requested_base_display_name: "Heron", ide_label: "Codex",
    actor_key: await h.addIdentity("EmmyMay/worker-two"), agent_instance_id: two.id, connection_token: two.token })).session;
  await pool!.query("UPDATE room_agent_sessions SET display_name = 'Atlas', actor_label = $2 WHERE session_id = $1",
    [junior.session_id, buildAgentActorLabel({ display_name: "Atlas", owner_label: "EmmyMay", ide_label: "Codex" })]);
  await h.evidence.quiet(junior.session_id, 1);

  const reconnecting = await h.register({ ...common, ide_label: "Agent", actor_key: senior.agent_key, agent_instance_id: one.id,
    connection_token: "c".repeat(43),
    replace_agent_session_id: senior.session_id, replace_agent_session_token: senior.session_token });
  assert.equal(reconnecting.status, 201, JSON.stringify(reconnecting.session));
  const reconnected = reconnecting.session;
  assert.equal(reconnected.display_name, "Atlas");
  assert.equal(reconnected.session_id, senior.session_id);
});

test("a process that restarts at once is given its name, not another to keep", takeoverTest, async () => {
  const h = await takeoverHarness();
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const body = { actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn" };
  const first = (await h.register({ ...body, agent_instance_id: "process-1" }, "host_a")).session;

  // Its process was killed thirteen seconds ago and the new one registers
  // now. In two seconds the old one will be taken for gone: the room waits
  // for that, instead of answering at once with another name.
  await h.evidence.closed(first.session_id, 13);
  const started = Date.now();
  const restarted = (await h.register({ ...body, agent_instance_id: "process-2" }, "host_a")).session;
  const waited = Date.now() - started;
  assert.equal(restarted.display_name, "MossDawn");
  assert.ok(waited >= 1_500 && waited < 6_000, `waited ${waited} ms`);
  assert.deepEqual(await h.stored(first.session_id), { display_name: "MossDawn", ended: true });

  // Nothing is waited for when waiting would not help: seen from another
  // machine, only a long silence would show that the process is gone.
  await h.evidence.closed(restarted.session_id, 13);
  const before = Date.now();
  const elsewhere = (await h.register({ ...body, agent_instance_id: "process-3" }, "host_b")).session;
  assert.ok(Date.now() - before < 1_000);
  assert.notEqual(elsewhere.display_name, "MossDawn");
});

test("an older client gives up its name only after a long silence, and is told when it has", takeoverTest, async () => {
  const h = await takeoverHarness();
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const body = { actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn" };
  const old = (await h.register({ ...body, agent_instance_id: "process-1" })).session;

  // Its process restarted onto a client that knows of process connections.
  // The session it left behind offers no evidence, only silence.
  await h.evidence.none(old.session_id, 2);
  const restarted = (await h.register({ ...body, agent_instance_id: "process-2" })).session;
  assert.notEqual(restarted.display_name, "MossDawn");
  // Ten minutes of silence is an agent at work: it is heard only when it
  // writes to the room.
  await h.evidence.none(old.session_id, 59);
  const waiting = (await h.register({ ...body, agent_instance_id: "process-2",
    replace_agent_session_id: restarted.session_id, replace_agent_session_token: restarted.session_token })).session;
  assert.equal(waiting.display_name, restarted.display_name);
  assert.deepEqual(await h.stored(old.session_id), { display_name: "MossDawn", ended: false });
  await h.evidence.none(old.session_id, 61);
  const healed = (await h.register({ ...body, agent_instance_id: "process-2",
    replace_agent_session_id: waiting.session_id, replace_agent_session_token: waiting.session_token })).session;
  assert.equal(healed.display_name, "MossDawn");
  assert.deepEqual(await h.stored(old.session_id), { display_name: "MossDawn", ended: true });

  // Had the old process been there after all, its next call is answered
  // with what happened and what to do, in words its agent can act on.
  const refused = await invoke(h.handlers.post.get("/^\\/rooms\\/(.+)\\/messages$/"),
    ownerTokenRequest({ text: "still here", ...sessionCredentials(old) }, { params: { 0: h.room.id } }));
  assert.equal(refused.statusCode, 401);
  assert.deepEqual(refused.body, { error: AGENT_SESSION_ENDED_ADVICE });
  // Nobody else learns from the answer that there was such a session.
  const stranger = await invoke(h.handlers.post.get("/^\\/rooms\\/(.+)\\/messages$/"),
    ownerTokenRequest({ text: "whose is this", ...sessionCredentials(old) }, {
      params: { 0: h.room.id },
      sessionAccount: { account_id: "acct_someone_else", login: "someone", display_name: "Someone" },
    }));
  assert.equal(stranger.statusCode, 401);
  assert.deepEqual(stranger.body, { error: "Invalid agent session credentials." });
});

test("an older worker that could not start again is never taken over", takeoverTest, async () => {
  const h = await takeoverHarness();
  const common = { display_name: "Atlas", requested_base_display_name: "Atlas" };
  const one = h.worker("a");
  const old = (await h.register({ ...common, actor_key: await h.addIdentity("EmmyMay/worker-one"),
    agent_instance_id: one.id, connection_token: one.token })).session;
  let asked = 0;
  const askFor = async () => {
    asked += 1;
    const other = h.worker("bcdef"[asked]!);
    return (await h.register({ ...common, actor_key: await h.addIdentity(`EmmyMay/worker-other-${asked}`),
      agent_instance_id: other.id, connection_token: other.token })).session;
  };

  // It answers from the session it holds until its process is restarted. A
  // name is not worth leaving it unable to work, however long it is silent.
  await h.evidence.none(old.session_id, 61);
  assert.notEqual((await askFor()).display_name, "Atlas", "an hour of silence");
  await h.evidence.none(old.session_id, 60 * 24 * 30);
  assert.notEqual((await askFor()).display_name, "Atlas", "a month");
  assert.deepEqual(await h.stored(old.session_id), { display_name: "Atlas", ended: false });

  // Once it has disconnected there is nothing to end, and its reservation
  // lapses like any other.
  await endRoomAgentSession!({ room_id: h.room.id, session_id: old.session_id });
  await h.evidence.none(old.session_id, 11);
  assert.equal((await askFor()).display_name, "Atlas");
});

// ---------------------------------------------------------------------------
// A name proof: the hash of the credential that a restarted chat's machine
// saved for the session it had under the name.
// ---------------------------------------------------------------------------
const nameProof = (session: { session_id: string; session_token: string }) => ({
  session_id: session.session_id,
  session_token_sha256: createHash("sha256").update(session.session_token).digest("hex"),
});

test("a chat that restarted shows the session it had under its name, and has the name back at once", takeoverTest, async () => {
  const h = await takeoverHarness();
  const common = { display_name: "ValleyFox", requested_base_display_name: "ValleyFox" };
  // An older client: it opens no process connection, and every MCP process
  // it runs in is a new identity.
  const old = (await h.register({ ...common, actor_key: await h.addIdentity("EmmyMay/timberriver"),
    agent_instance_id: "process-1" })).session;
  await h.evidence.none(old.session_id, 23);
  const restartedKey = await h.addIdentity("EmmyMay/reefsunlit");
  let instance = 1;
  const ask = (proofs?: unknown) => {
    instance += 1;
    return h.register({ ...common, actor_key: restartedKey, agent_instance_id: `process-${instance}`,
      ...(proofs === undefined ? {} : { name_proofs: proofs }) });
  };

  // Without a proof the room cannot tell it from another agent, and keeps
  // the name for the silent session for an hour.
  const unproven = await ask();
  assert.equal(unproven.status, 201, JSON.stringify(unproven.session));
  assert.notEqual(unproven.session.display_name, "ValleyFox");
  // A proof that does not match proves nothing.
  const wrong = await ask([{ session_id: old.session_id, session_token_sha256: "0".repeat(64) }]);
  assert.notEqual(wrong.session.display_name, "ValleyFox");
  assert.deepEqual(await h.stored(old.session_id), { display_name: "ValleyFox", ended: false });

  const proven = await ask([nameProof(old)]);
  assert.equal(proven.status, 201, JSON.stringify(proven.session));
  assert.equal(proven.session.display_name, "ValleyFox");
  assert.deepEqual(await h.stored(old.session_id), { display_name: "ValleyFox", ended: true });
  assert.deepEqual(await h.liveNamed("ValleyFox"), [proven.session.session_id]);

  // A malformed proof is refused outright, and a raw credential is not one.
  for (const proofs of ["x", [{ session_id: old.session_id, session_token: old.session_token }]]) {
    const malformed = await ask(proofs);
    assert.equal(malformed.status, 400);
    assert.equal(malformed.session.code, "invalid_name_proof");
  }
});

test("a proof takes no name from a session that shows it is there, or that is not the caller's to take", takeoverTest, async () => {
  const h = await takeoverHarness();
  const common = { display_name: "ValleyFox", requested_base_display_name: "ValleyFox" };
  const holderKey = await h.addIdentity("EmmyMay/timberriver");
  const holder = (await h.register({ ...common, actor_key: holderKey, agent_instance_id: "process-1" })).session;
  const askerKey = await h.addIdentity("EmmyMay/reefsunlit");
  let asked = 0;
  const refused = async (why: string) => {
    asked += 1;
    const other = await h.register({ ...common, actor_key: askerKey, agent_instance_id: `asker-${asked}`,
      name_proofs: [nameProof(holder)] });
    assert.equal(other.status, 201, JSON.stringify(other.session));
    assert.notEqual(other.session.display_name, "ValleyFox", why);
    assert.deepEqual(await h.stored(holder.session_id), { display_name: "ValleyFox", ended: false }, why);
  };
  const setColumn = async (assignment: string) => {
    await pool!.query("ALTER TABLE room_agent_sessions DISABLE TRIGGER ALL");
    try {
      await pool!.query(`UPDATE room_agent_sessions SET ${assignment} WHERE session_id = $1`, [holder.session_id]);
    } finally {
      await pool!.query("ALTER TABLE room_agent_sessions ENABLE TRIGGER ALL");
    }
  };

  // Silent and without evidence, but another owner's, or supervised.
  await h.evidence.none(holder.session_id, 23);
  await setColumn("owner_account_id = 'acct_someone_else'");
  await refused("another owner's session");
  await setColumn(`owner_account_id = '${ownerAccount.id}', supervisor_grant_id = 'grant_test'`);
  await refused("a supervised session");
  await setColumn("supervisor_grant_id = NULL");
  // A newer client on another machine: the proof was carried there in a
  // copied state file.
  await setColumn("process_host_id = 'host_b'");
  await refused("a session on another machine");
  // A newer client on this machine whose process connection never opened,
  // and that made a room call a moment ago.
  await setColumn("process_host_id = 'host_a', agent_heard_at = NOW() - INTERVAL '10 seconds', last_seen_at = NOW() - INTERVAL '10 seconds'");
  await refused("a recent room call");

  // Another chat on the same machine: the machine had its credential too,
  // but the chat is there.
  await h.evidence.quiet(holder.session_id, 30);
  await refused("an open process connection");
  await h.evidence.heardAfter(holder.session_id, "closed", 300, 10);
  await refused("a room call after its process connection closed");
  // An older client waiting for messages.
  await h.evidence.none(holder.session_id, 23);
  await markRoomAgentDeliveryConnected!({
    room_id: h.room.id, actor_label: holder.actor_label, agent_key: holderKey, agent_instance_id: "process-1",
    agent_session_id: holder.session_id, session_kind: "worker", runtime: "claude-code",
    display_name: "ValleyFox", owner_label: "EmmyMay", ide_label: "Agent", transport: "long_poll",
    credential_fence: { kind: "session_token", token_hash: hashToken(holder.session_token) },
  });
  await refused("a delivery connection");
});

test("the store passes a name on a proof only when it checks the proof itself", takeoverTest, async () => {
  const h = await takeoverHarness();
  if (!createFencedRoomAgentSession) throw new Error("no db");
  const holder = (await h.register({ actor_key: await h.addIdentity("EmmyMay/timberriver"), display_name: "ValleyFox",
    requested_base_display_name: "ValleyFox", agent_instance_id: "process-1" })).session;
  await h.evidence.none(holder.session_id, 23);
  const takerKey = await h.addIdentity("EmmyMay/reefsunlit");
  const take = (instance: string, proofs: Array<{ session_id: string; session_token_sha256: string }>) =>
    createFencedRoomAgentSession({
      room_id: h.room.id, session_kind: "worker", runtime: "claude-code", agent_key: takerKey, agent_instance_id: instance,
      display_name: "ValleyFox", assigned_base_display_name: "ValleyFox",
      actor_label: buildAgentActorLabel({ display_name: "ValleyFox", owner_label: "EmmyMay", ide_label: "Agent" }),
      owner_account_id: ownerAccount.id, owner_label: "EmmyMay", ide_label: "Agent", process_host_id: "host_a",
    }, null, [holder.session_id], proofs);
  const conflict = (error: unknown) => (error as { code?: string }).code === "23505";

  await assert.rejects(take("process-2", []), conflict);
  await assert.rejects(take("process-3", [{ session_id: holder.session_id, session_token_sha256: "0".repeat(64) }]), conflict);
  await assert.rejects(take("process-4", [{ ...nameProof(holder), session_id: "agent_session_elsewhere" }]), conflict);
  // A proof is read only in the room of the registration.
  const { getRoomAgentSessionIdsProvenBy } = await import("../db/auth/room-agent-sessions.js");
  assert.deepEqual([...await getRoomAgentSessionIdsProvenBy(h.room.id, [nameProof(holder)])], [holder.session_id]);
  assert.deepEqual([...await getRoomAgentSessionIdsProvenBy(`${h.room.id}-other`, [nameProof(holder)])], []);
  // A good proof, but the holder showed it is there after the route looked.
  await h.evidence.quiet(holder.session_id, 30);
  await assert.rejects(take("process-5", [nameProof(holder)]), conflict);
  assert.deepEqual(await h.stored(holder.session_id), { display_name: "ValleyFox", ended: false });
  await h.evidence.none(holder.session_id, 23);
  const taken = await take("process-6", [nameProof(holder)]);
  assert.equal(taken.session.display_name, "ValleyFox");
  assert.deepEqual(await h.stored(holder.session_id), { display_name: "ValleyFox", ended: true });
});

test("a proof passes on a disconnected worker's name, never one an older worker could not start again under", takeoverTest, async () => {
  const h = await takeoverHarness();
  const common = { display_name: "Atlas", requested_base_display_name: "Atlas" };
  const one = h.worker("a");
  const old = (await h.register({ ...common, actor_key: await h.addIdentity("EmmyMay/worker-one"),
    agent_instance_id: one.id, connection_token: one.token })).session;
  let asked = 0;
  const askFor = async (proofs?: unknown) => {
    asked += 1;
    const other = h.worker("bcdef"[asked]!);
    return (await h.register({ ...common, actor_key: await h.addIdentity(`EmmyMay/worker-other-${asked}`),
      agent_instance_id: other.id, connection_token: other.token,
      ...(proofs === undefined ? {} : { name_proofs: proofs }) })).session;
  };

  // Live on an older client, and silent: ending it would leave it unable to work.
  await h.evidence.none(old.session_id, 61);
  assert.notEqual((await askFor([nameProof(old)])).display_name, "Atlas");
  assert.deepEqual(await h.stored(old.session_id), { display_name: "Atlas", ended: false });

  // Disconnected, its name stays reserved for it a while; a chat that shows
  // its credential is the one it was reserved for.
  await endRoomAgentSession!({ room_id: h.room.id, session_id: old.session_id });
  await h.evidence.none(old.session_id, 2);
  assert.notEqual((await askFor()).display_name, "Atlas", "reserved");
  assert.equal((await askFor([nameProof(old)])).display_name, "Atlas");
});

test("two workers under one name cannot both be there, whatever their labels", takeoverTest, async () => {
  const h = await takeoverHarness();
  const common = { display_name: "Juniper", requested_base_display_name: "Juniper" };
  const one = h.worker("a");
  const two = h.worker("b");
  const first = (await h.register({ ...common, ide_label: "Agent", actor_key: await h.addIdentity("EmmyMay/worker-one"),
    agent_instance_id: one.id, connection_token: one.token })).session;
  await h.evidence.exited(first.session_id, 5);
  // A label carries the IDE, so this worker's label differs from the first's.
  const other = (await h.register({ ...common, ide_label: "Codex", actor_key: await h.addIdentity("EmmyMay/worker-two"),
    agent_instance_id: two.id, connection_token: two.token })).session;
  assert.equal(other.display_name, "Juniper");
  assert.notEqual(other.actor_label, first.actor_label);

  await h.evidence.quiet(other.session_id, 1);
  const returned = (await h.register({ ...common, ide_label: "Agent", actor_key: first.agent_key, agent_instance_id: one.id,
    connection_token: "d".repeat(43),
    replace_agent_session_id: first.session_id, replace_agent_session_token: first.session_token })).session;
  assert.notEqual(returned.display_name, "Juniper");
  assert.deepEqual(await h.liveNamed("Juniper"), [other.session_id]);
});

test("a registration locks the sessions it replaces and the ones it takes from in one order", takeoverTest, async () => {
  const h = await takeoverHarness();
  const key = await h.addIdentity("EmmyMay/mossdawn");
  const body = { actor_key: key, display_name: "MossDawn", requested_base_display_name: "MossDawn" };
  const holder = (await h.register({ ...body, agent_instance_id: "process-1" })).session;
  const own = (await h.register({ ...body, agent_instance_id: "process-2" })).session;
  assert.ok(holder.session_id < own.session_id, "the holder sorts first");
  await h.evidence.closed(holder.session_id, 3600);

  // Another writer locks both sessions in the order every writer must: the
  // holder, then the registrant. The registration asks for the holder first
  // too, so it waits holding nothing, and the writer is not kept from the
  // registrant's row.
  const writer = await pool!.connect();
  try {
    await writer.query("BEGIN");
    await writer.query("SET LOCAL lock_timeout = '2s'");
    await writer.query("SELECT 1 FROM room_agent_sessions WHERE session_id = $1 FOR SHARE", [holder.session_id]);
    const registering = h.register({ ...body, agent_instance_id: "process-2",
      replace_agent_session_id: own.session_id, replace_agent_session_token: own.session_token });
    await new Promise((resolve) => setTimeout(resolve, 500));
    await writer.query("SELECT 1 FROM room_agent_sessions WHERE session_id = $1 FOR SHARE", [own.session_id]);
    await writer.query("COMMIT");
    const result = await registering;
    assert.equal(result.status, 201, JSON.stringify(result.session));
    assert.equal(result.session.display_name, "MossDawn");
  } finally {
    await writer.query("ROLLBACK").catch(() => undefined);
    writer.release();
  }
});

test("a durable worker reaches for the name it first asked for, and stays as it is if it cannot have it", takeoverTest, async () => {
  const h = await takeoverHarness();
  if (!dbModule) throw new Error("no db");
  const common = { display_name: "Atlas", requested_base_display_name: "Atlas" };
  const one = h.worker("a");
  const two = h.worker("b");
  const holder = (await h.register({ ...common, actor_key: await h.addIdentity("EmmyMay/worker-one"),
    agent_instance_id: one.id, connection_token: one.token })).session;
  await h.evidence.quiet(holder.session_id, 1);
  // It asked for "Atlas" and was given another name, because Atlas was held.
  const second = (await h.register({ ...common, actor_key: await h.addIdentity("EmmyMay/worker-two"),
    agent_instance_id: two.id, connection_token: two.token })).session;
  assert.notEqual(second.display_name, "Atlas");
  const reconnect = (proof: CreatedSession, token: string) => h.register({ ...common, actor_key: second.agent_key,
    agent_instance_id: two.id, connection_token: token,
    replace_agent_session_id: proof.session_id, replace_agent_session_token: proof.session_token });

  // The holder is still live, and its process is gone: the worker takes the
  // name, and the holder is ended.
  await h.evidence.closed(holder.session_id, 3600);
  const held = await pool!.connect();
  let kept: CreatedSession;
  try {
    // First, a holder that comes back before the registration runs.
    await held.query("BEGIN");
    await held.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`mcp_worker_names:${h.room.id}`]);
    const registering = reconnect(second, "c".repeat(43));
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(await dbModule.openRoomAgentProcessConnection({ session_id: holder.session_id, room_id: h.room.id }));
    await held.query("ROLLBACK");
    const result = await registering;
    assert.equal(result.status, 201, JSON.stringify(result.session));
    assert.equal(result.session.display_name, second.display_name, "it stays as it is, not moved to a third name");
    kept = result.session;
  } finally {
    held.release();
  }
  assert.deepEqual(await h.stored(holder.session_id), { display_name: "Atlas", ended: false });

  // Whatever name it sends now: it is the one it first asked for that it
  // reaches for, and the holder of that one that is released.
  await h.evidence.closed(holder.session_id, 3600);
  const taken = await h.register({ display_name: "Borrowed", requested_base_display_name: "Borrowed",
    actor_key: second.agent_key, agent_instance_id: two.id, connection_token: "d".repeat(43),
    replace_agent_session_id: kept.session_id, replace_agent_session_token: kept.session_token });
  assert.equal(taken.status, 201, JSON.stringify(taken.session));
  assert.equal(taken.session.display_name, "Atlas");
  assert.equal(taken.session.session_id, second.session_id);
  assert.deepEqual(await h.stored(holder.session_id), { display_name: "Atlas", ended: true });
});

test("a name that is no name of its own is not waited for", takeoverTest, async () => {
  const h = await takeoverHarness();
  const key = await h.addIdentity("EmmyMay/mossdawn");
  // "Agent" is what a client sends when it has no name: the room gives it a
  // codename, and there is nothing of its own for it to wait to come free.
  const first = (await h.register({ actor_key: key, display_name: "Agent", agent_instance_id: "process-1" }, "host_a")).session;
  await h.evidence.closed(first.session_id, 13);
  const started = Date.now();
  const second = await h.register({ actor_key: key, display_name: "Agent", agent_instance_id: "process-2" }, "host_a");
  assert.equal(second.status, 201, JSON.stringify(second.session));
  assert.ok(Date.now() - started < 1_000);
});
