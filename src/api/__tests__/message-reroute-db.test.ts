import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import express from "express";
import { migrate } from "drizzle-orm/node-postgres/migrator";

const url = process.env.TEST_DB_URL;
if (url) process.env.DB_URL = url;
else process.env.DB_URL ??= "postgresql://test:test@127.0.0.1:1/test";
const client = url ? await import("../db/client.js") : null;
const api = url ? await import("../db.js") : null;
const schema = url ? await import("../db/schema.js") : null;
const worker = url ? await import("../messages/jev-routing-worker.js") : null;
const reroutes = url ? await import("../db/messages/reroute.js") : null;
const accountRouting = url ? await import("../db/messages/account-agent-routing.js") : null;
const settle = url ? await import("./settle-background-db-work.js") : null;
const { rankJevCandidates } = await import("../messages/jev-conversation-routing.js");
const { registerMessageReceiptsRoute } = await import("../routes/rooms/messages/receipts.js");
const { registerMessageRerouteRoute } = await import("../routes/rooms/messages/reroute.js");
const { registerMessageInfoRoute } = await import("../routes/rooms/messages/info.js");
const { registerMessageHistoryRoutes } = await import("../routes/rooms/messages/history.js");
const { attachReceiptAuthorityActivations } = await import("../routes/rooms/messages/receipt-activation.js");
const { createRoomEventBroker } = await import("../server/room-event-broker.js");
const { messageEvents } = await import("../server/events.js");
const skip = { skip: !url && "set TEST_DB_URL to run message reroute tests" };

test.beforeEach(async () => {
  if (!client) return;
  await settle!.settleBackgroundDbWork();
  await client.pool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await client.pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
  await client.pool.query("CREATE SCHEMA public");
  await migrate(client.db, { migrationsFolder: path.resolve("drizzle") });
  process.env.LETAGENTS_JEV_ROUTING = "active";
  process.env.TYPESAFE_API_KEY = "fixture-key";
});
test.after(async () => {
  await settle?.settleBackgroundDbWork();
  await client?.pool.end();
});

let serial = 0;
async function account(id: string) {
  const now = new Date().toISOString();
  await client!.db.insert(schema!.accounts).values({
    id, provider: "github", provider_user_id: id, login: id, created_at: now, updated_at: now,
  });
}

async function seed(count = 4) {
  const ownerId = `owner-${++serial}`;
  const room = await api!.createProjectWithName(`reroute-${serial}`);
  await account(ownerId);
  await api!.assignProjectAdmin(room.id, ownerId);
  const sessions = [];
  for (let i = 0; i < count; i++) sessions.push(await api!.createRoomAgentSession({
    room_id: room.id, session_kind: "worker", runtime: i % 2 ? "codex" : "claude-code",
    actor_label: `Agent${i}`, agent_key: `${ownerId}/agent${i}`, display_name: `Agent${i}`,
    owner_account_id: ownerId, owner_label: ownerId, ide_label: i % 2 ? "Codex" : "Claude Code",
  }));
  await client!.pool.query("UPDATE rooms SET jev_routing_enabled = true WHERE id = $1", [room.id]);
  const key = (index: number) => sessions[index]!.agent_key;
  const send = (text: string, extra = {}) => api!.addMessageWithCreateStatus(room.id, ownerId, text, {
    source: "browser", account_id: ownerId, ...extra,
  });
  const reply = (index: number, replyTo: string) => api!.addMessageWithCreateStatus(
    room.id, sessions[index]!.actor_label, "Here is my answer.", {
      source: "agent", publisher_agent_key: key(index),
      publisher_agent_session_id: sessions[index]!.session_id, account_id: ownerId,
      reply_to_message_id: replyTo,
    });
  /** Send an untagged message and let routing answer with these scores. */
  const routed = async (text: string, elected: number[], scores: Record<number, [number, number]> = {}) => {
    const sent = await send(text);
    const [job] = await worker!.claimJevRoutingJobs();
    assert.ok(job, "an untagged message in a routed room queues a routing job");
    await worker!.completeJevRoutingJob(job, {
      mode: "active", elected: elected.map(key), electionReason: elected.length ? "elected" : "none_chosen",
      needsResponse: 0.9, choice: elected.length ? "agent_1" : "none", confidence: 0.9,
      probabilitiesByAgentKey: Object.fromEntries(Object.entries(scores).map(([index, [pick]]) => [key(Number(index)), pick])),
      respondByAgentKey: Object.fromEntries(Object.entries(scores).map(([index, [, respond]]) => [key(Number(index)), respond])),
      candidateAgentKeys: sessions.map((session) => session.agent_key), latencyMs: 1,
    });
    return { id: sent.message.id, number: Number(sent.message.id.slice(4)) };
  };
  const receipts = async (number: number) => (await client!.pool.query<{
    agent_key: string; receipt_state: string; activation_reason: string;
  }>(`SELECT agent_key, receipt_state, activation_reason FROM message_agent_receipts
       WHERE message_room_id = $1 AND message_number = $2 ORDER BY created_at, agent_key`, [room.id, number])).rows;
  const identity = (index: number) => ({
    actor_label: sessions[index]!.actor_label, agent_key: key(index),
    agent_session_id: sessions[index]!.session_id, owner_account_id: ownerId, session_kind: "worker" as const,
  });
  return { room, ownerId, sessions, key, send, reply, routed, receipts, identity };
}

type Seeded = Awaited<ReturnType<typeof seed>>;

async function withServer<T>(run: (call: (accountId: string | null, method: "GET" | "POST", pathname: string, body?: unknown) =>
  Promise<{ status: number; body: any }>) => Promise<T>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const accountId = req.header("x-test-account");
    if (accountId) {
      (req as any).sessionAccount = { account_id: accountId, login: accountId };
      (req as any).authKind = "session";
    }
    next();
  });
  const deps = {
    resolveCanonicalRoomRequestId: async (roomId: string) => roomId,
    resolveRoomOrReply: async (roomId: string, res: express.Response) => {
      const project = await api!.getProjectById(roomId);
      if (!project) res.status(404).json({ error: "Room not found" });
      return project;
    },
    requireParticipant: async () => true,
    shouldIncludePromptOnlyMessages: () => false,
  } as any;
  registerMessageReceiptsRoute(app, deps);
  registerMessageRerouteRoute(app, deps);
  registerMessageInfoRoute(app, deps);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await run(async (accountId, method, pathname, body) => {
      const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
        method,
        headers: {
          ...(accountId ? { "x-test-account": accountId } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          // A person's write carries the app's own origin.
          origin: `http://127.0.0.1:${port}`,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const room = (a: Seeded) => encodeURIComponent(a.room.id);

/** One worker long-poll through the real route, with a short hold. */
async function workerPoll(a: Seeded, index: number, after: string, timeout = "1000", identity = a.identity(index), overrides: Record<string, unknown> = {}) {
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get(routePath: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) { handlers.set(routePath.toString(), handler); },
    post() {}, put() {}, delete() {},
  };
  const eventSources = {
    messageEvents, taskEvents: new EventEmitter(), githubRoomEvents: new EventEmitter(),
    reasoningEvents: new EventEmitter(), artifactEvents: new EventEmitter(),
    rentalActivityEvents: new EventEmitter(), messageInfoEvents: new EventEmitter(),
    agentWorkEvents: new EventEmitter(), agentApprovalEvents: new EventEmitter(),
    executionDelegationEvents: new EventEmitter(),
  };
  const broker = createRoomEventBroker(eventSources as never);
  registerMessageHistoryRoutes(app as never, {
    ...eventSources, roomEventBroker: broker,
    roomMessageOverlayBatcher: { async prepare() { return new Map(); }, async prepareMany() { return new Map(); }, close() {} },
    resolveCanonicalRoomRequestId: async () => a.room.id,
    resolveRoomOrReply: async () => api!.getProjectById(a.room.id),
    requireParticipant: async () => true,
    shouldIncludePromptOnlyMessages: () => true,
    resolveRequestProjectRepoAccessRoomName: async () => a.room.id,
    reauthorizeGitRoomParticipant: async () => true,
    beginRoomAgentDelivery: async () => ({
      identity, checkCredential: async () => true, end: async () => undefined,
    }),
    ...overrides,
  } as never);
  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/poll$/");
  assert.ok(handler);
  const events = new EventEmitter();
  let resolveBody!: (body: any) => void;
  const body = new Promise<any>((resolve) => { resolveBody = resolve; });
  const req = {
    params: { 0: a.room.id }, query: { after, timeout }, headers: {}, authKind: "agent_session", sessionAccount: null,
    get() { return undefined; }, on: events.on.bind(events), off: events.off.bind(events),
  };
  const res = { headersSent: false, status() { return this; }, json(payload: unknown) {
    this.headersSent = true; resolveBody(payload); return this;
  } };
  const request = handler(req, res);
  return { body, done: async () => { await request; broker.close(); } };
}

test("routing's shortlist puts the agents it woke first, then the rest by both answers, and drops agents with no weight", () => {
  const ranked = rankJevCandidates({
    elected: ["b"],
    probabilitiesByAgentKey: { a: 0.30, b: 0.55, c: 0.10, d: 0.05, e: 0 },
    respondByAgentKey: { a: 0.20, b: 0.60, c: 0.45, d: 0.02, e: 0 },
  });
  assert.deepEqual(ranked, ["b", "c", "a"], "c (0.55) is ahead of a (0.50): both answers count");
  assert.deepEqual(rankJevCandidates({ elected: [], probabilitiesByAgentKey: { a: 0, b: 0.2 }, respondByAgentKey: {} }), ["b"]);
  assert.deepEqual(rankJevCandidates({ elected: ["x", "y", "z", "w"], probabilitiesByAgentKey: {}, respondByAgentKey: {} }), ["x", "y", "z"]);
  assert.deepEqual(rankJevCandidates({ elected: [], probabilitiesByAgentKey: {}, respondByAgentKey: {} }), []);
});

test("the sender's receipts carry routing's shortlist; a message routing never judged carries none", skip, async () => {
  const a = await seed();
  const judged = await a.routed("Which agent knows the design?", [0], { 0: [0.6, 0.7], 1: [0.2, 0.4], 2: [0.1, 0.1], 3: [0, 0] });
  const nobody = await a.routed("Thanks, all good.", [], { 1: [0.2, 0.1], 2: [0.05, 0.3] });
  const mention = await a.send("@Agent1 please look at this");
  const pending = await a.send("And which agent knows the tests?");
  await withServer(async (call) => {
    const answer = await call(a.ownerId, "GET",
      `/rooms/${room(a)}/messages/receipts?ids=${[judged.id, nobody.id, mention.message.id, pending.message.id].join(",")}`);
    assert.equal(answer.status, 200);
    const byId = new Map<string, any>(answer.body.receipts.map((receipt: any) => [receipt.message_id, receipt]));
    assert.deepEqual(byId.get(judged.id).routing, { candidate_agent_keys: [a.key(0), a.key(1), a.key(2)] });
    assert.deepEqual(byId.get(nobody.id).routing, { candidate_agent_keys: [a.key(2), a.key(1)] },
      "nobody was woken, and the closest matches are still listed");
    assert.equal(byId.get(nobody.id).no_wake.reason, "routing_chose_none");
    assert.equal("routing" in byId.get(mention.message.id), false, "a mention went where its sender said");
    assert.equal("routing" in byId.get(pending.message.id), false, "routing has not answered yet");
  });
});

test("web Message info offers routing's next choices to the sender alone, and only agents that can take the message", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Who knows the billing code?", [0], { 0: [0.6, 0.7], 1: [0.2, 0.4], 2: [0.1, 0.3] });
  const mention = await a.send("@Agent1 please look at this");
  const reader = `reader-${serial}`;
  await account(reader);
  // Agent2 stopped: it is on routing's list, and it cannot take a message now.
  await client!.pool.query("UPDATE room_agent_sessions SET ended_at = now() WHERE session_id = $1", [a.sessions[2]!.session_id]);
  const info = `/rooms/${room(a)}/messages/${sent.id}/info`;
  await withServer(async (call) => {
    const mine = await call(a.ownerId, "GET", info);
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    assert.deepEqual(mine.body.routing, { candidates: [{ agent_key: a.key(1), display_name: "Agent1" }] },
      "not the agent routing woke, and not the agent that stopped");
    assert.equal("routing" in (await call(reader, "GET", info)).body, false, "another person gets no reroute list");
    assert.equal("routing" in (await call(a.ownerId, "GET", `/rooms/${room(a)}/messages/${mention.message.id}/info`)).body, false,
      "a mention went where its sender said");

    const asked = await call(a.ownerId, "POST", `/rooms/${room(a)}/messages/${sent.id}/reroute`, { agent_key: a.key(1), replaces: [] });
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    const after = await call(a.ownerId, "GET", info);
    assert.deepEqual(after.body.routing, { candidates: [] }, "the asked agent leaves the list");
    const rows = (body: any) => body.agents_asked
      .map((agent: any) => [agent.agent_key, agent.receipt_state, agent.activation_reason_label])
      .sort((left: string[], right: string[]) => left[0]!.localeCompare(right[0]!));
    assert.deepEqual(rows(after.body), [
      [a.key(0), "queued", "Chosen by routing"],
      [a.key(1), "queued", "Asked by you"],
    ], "Ask with nothing to replace leaves the first agent with the message");
    assert.deepEqual(rows((await call(reader, "GET", info)).body)[1], [a.key(1), "queued", "Asked by the sender"]);
  });
});

test("the sender gives a routed message to another agent: same message, one more receipt, the first agent replaced", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Who can review the release notes?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  const messagesBefore = (await client!.pool.query("SELECT count(*)::int AS n FROM messages WHERE room_id = $1", [a.room.id])).rows[0]!.n;
  await withServer(async (call) => {
    const answer = await call(a.ownerId, "POST", `/rooms/${room(a)}/messages/${sent.id}/reroute`,
      { agent_key: a.key(1), replaces: [a.key(0)] });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(answer.body, { message_id: sent.id, agent_key: a.key(1), replaced_agent_keys: [a.key(0)] });

    assert.deepEqual(await a.receipts(sent.number), [
      { agent_key: a.key(0), receipt_state: "replaced", activation_reason: "jev_routed" },
      { agent_key: a.key(1), receipt_state: "queued", activation_reason: "sender_reroute" },
    ]);
    const messagesAfter = (await client!.pool.query("SELECT count(*)::int AS n FROM messages WHERE room_id = $1", [a.room.id])).rows[0]!.n;
    assert.equal(messagesAfter, messagesBefore, "no second message");
    const events = await client!.pool.query(
      "SELECT from_state, to_state, actor_session_id FROM message_agent_receipt_events WHERE message_room_id = $1 AND to_state = 'replaced'", [a.room.id]);
    assert.deepEqual(events.rows, [{ from_state: "queued", to_state: "replaced", actor_session_id: null }]);
    const record = await client!.pool.query(
      "SELECT agent_key, agent_session_id, requested_by_account_id, replaced_agent_keys, delivered_at FROM message_reroutes WHERE room_id = $1", [a.room.id]);
    assert.deepEqual(record.rows, [{
      agent_key: a.key(1), agent_session_id: a.sessions[1]!.session_id, requested_by_account_id: a.ownerId,
      replaced_agent_keys: [a.key(0)], delivered_at: null,
    }]);

    const shown = (await call(a.ownerId, "GET", `/rooms/${room(a)}/messages/receipts?ids=${sent.id}`)).body.receipts[0];
    assert.deepEqual(shown.agents.map((agent: any) => [agent.agent_key, agent.state, agent.activation_reason_label, agent.finished_at !== null]), [
      [a.key(0), "replaced", "Chosen by routing", true],
      [a.key(1), "queued", "Asked by you", false],
    ]);
    assert.equal(shown.no_wake, null);
  });
});

test("a message that woke nobody can be given to an agent, with nothing to replace", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Thanks, that is all.", [], { 2: [0.1, 0.3] });
  await withServer(async (call) => {
    const answer = await call(a.ownerId, "POST", `/rooms/${room(a)}/messages/${sent.id}/reroute`, { agent_key: a.key(2) });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(await a.receipts(sent.number), [
      { agent_key: a.key(2), receipt_state: "queued", activation_reason: "sender_reroute" },
    ]);
    const shown = (await call(a.ownerId, "GET", `/rooms/${room(a)}/messages/receipts?ids=${sent.id}`)).body.receipts[0];
    assert.equal(shown.no_wake, null, "the message has an agent now");
  });
});

test("only the sender reroutes, only a routed message, only to an agent that can take it, and a refusal changes nothing", skip, async () => {
  const a = await seed();
  await account("someone-else");
  const sent = await a.routed("Who knows the billing code?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  const mention = await a.send("@Agent1 please look at this");
  const agentMessage = await a.reply(0, sent.id);
  await client!.pool.query("UPDATE room_agent_sessions SET ended_at = now() WHERE session_id = $1", [a.sessions[3]!.session_id]);
  await withServer(async (call) => {
    const post = (accountId: string | null, id: string, body: unknown) =>
      call(accountId, "POST", `/rooms/${room(a)}/messages/${id}/reroute`, body);
    assert.equal((await post(null, sent.id, { agent_key: a.key(1) })).status, 401, "nobody signed in");
    const stranger = await post("someone-else", sent.id, { agent_key: a.key(1) });
    assert.deepEqual([stranger.status, stranger.body.code], [404, "not_found"], "another person's message looks absent");
    const unrouted = await post(a.ownerId, mention.message.id, { agent_key: a.key(2) });
    assert.deepEqual([unrouted.status, unrouted.body.code], [409, "not_routed"]);
    const fromAgent = await post(a.ownerId, agentMessage.message.id, { agent_key: a.key(2) });
    assert.deepEqual([fromAgent.status, fromAgent.body.code], [404, "not_found"], "an agent's message is not the person's to reroute");
    const again = await post(a.ownerId, sent.id, { agent_key: a.key(0) });
    assert.deepEqual([again.status, again.body.code], [409, "already_asked"]);
    const gone = await post(a.ownerId, sent.id, { agent_key: a.key(3), replaces: [a.key(0)] });
    assert.deepEqual([gone.status, gone.body.code], [409, "agent_unavailable"]);
    assert.equal((await post(a.ownerId, sent.id, {})).status, 400);
    assert.equal((await post(a.ownerId, sent.id, { agent_key: a.key(1), replaces: "all" })).status, 400);
    assert.equal((await post(a.ownerId, "msg_999999", { agent_key: a.key(1) })).status, 404);
  });
  assert.deepEqual(await a.receipts(sent.number), [
    { agent_key: a.key(0), receipt_state: "replied", activation_reason: "jev_routed" },
  ], "no refusal replaced the first agent or added a receipt");
  assert.equal((await client!.pool.query("SELECT count(*)::int AS n FROM message_reroutes")).rows[0]!.n, 0);
});

test("an agent that already finished is not replaced, and a replaced agent that answers all the same shows as replied", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Who can check the migration?", [0, 1], { 0: [0.5, 0.7], 1: [0.4, 0.6], 2: [0.1, 0.2] });
  await a.reply(0, sent.id);
  const result = await reroutes!.rerouteMessageToAgent({
    roomId: a.room.id, messageNumber: sent.number, agentKey: a.key(2), replaces: [a.key(0), a.key(1)], requesterAccountId: a.ownerId,
  });
  assert.equal(result.status, "rerouted");
  assert.deepEqual(result.status === "rerouted" && result.replaced_agent_keys, [a.key(1)], "the agent that replied keeps its outcome");
  await a.reply(1, sent.id);
  assert.deepEqual((await a.receipts(sent.number)).map((row) => [row.agent_key, row.receipt_state]), [
    [a.key(0), "replied"], [a.key(1), "replied"], [a.key(2), "queued"],
  ]);
});

test("a replaced receipt no longer asks its agent for an answer; the chosen agent is asked", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Who can check the deploy script?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  const message = (await api!.getMessageById(a.room.id, sent.id))!;
  const decision = async (index: number) => ((await attachReceiptAuthorityActivations(a.room.id, a.identity(index) as never, [message]))[0] as any)
    .activation.for_current_agent;
  assert.equal((await decision(0)).decision, "activate");
  assert.equal((await decision(1)).decision, "silent");
  await reroutes!.rerouteMessageToAgent({
    roomId: a.room.id, messageNumber: sent.number, agentKey: a.key(1), replaces: [a.key(0)], requesterAccountId: a.ownerId,
  });
  assert.equal((await decision(0)).decision, "silent", "the first agent reads it as not for it");
  const chosen = await decision(1);
  assert.deepEqual([chosen.decision, chosen.reason, chosen.addressed], ["activate", "sender_reroute", true]);
});

test("the next untagged message continues with the agent the sender chose", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Who can check the deploy script?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  const next = { number: sent.number + 1, timestamp: new Date().toISOString(), publisher_account_id: a.ownerId };
  assert.equal((await accountRouting!.getRecentHumanConversationRecipient(client!.db, a.room.id, next))?.agentKey, a.key(0));
  await reroutes!.rerouteMessageToAgent({
    roomId: a.room.id, messageNumber: sent.number, agentKey: a.key(1), replaces: [a.key(0)], requesterAccountId: a.ownerId,
  });
  assert.equal((await accountRouting!.getRecentHumanConversationRecipient(client!.db, a.room.id, next))?.agentKey, a.key(1));
});

test("a replaced agent that answers all the same does not get the conversation back", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Who can check the deploy script?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  await askAgent1(a, sent.number);
  const nextAfter = (id: string) => accountRouting!.getRecentHumanConversationRecipient(client!.db, a.room.id, {
    number: Number(id.slice(4)) + 1, timestamp: new Date().toISOString(), publisher_account_id: a.ownerId,
  });
  // Agent0 runs where nobody could stop it, and answers.
  const stray = await a.reply(0, sent.id);
  assert.deepEqual((await a.receipts(sent.number)).map((row) => [row.agent_key, row.receipt_state]),
    [[a.key(0), "replied"], [a.key(1), "queued"]]);
  assert.equal((await nextAfter(stray.message.id))?.agentKey, a.key(1), "the only answer is the replaced agent's: the chosen agent continues");
  const chosen = await a.reply(1, sent.id);
  assert.equal((await nextAfter(chosen.message.id))?.agentKey, a.key(1), "both answered: the chosen agent continues");

  // A follow-up in the message's thread goes to the chosen agent too.
  const follow = await a.send("And the rollback?", { thread_root_message_id: sent.id, reply_to_message_id: sent.id });
  const owners = await accountRouting!.getHumanThreadRootRecipientOwners(
    client!.db, a.room.id, sent.number, Number(follow.message.id.slice(4)), [a.key(0), a.key(1)]);
  assert.deepEqual([...owners.keys()], [a.key(1)]);
});

test("Ask instead replaces only the agents routing chose, and two requests at once give one receipt", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Who can check the migration?", [0], { 0: [0.5, 0.7], 1: [0.4, 0.6], 2: [0.2, 0.3] });
  const ask = (index: number, replaces: number[]) => reroutes!.rerouteMessageToAgent({
    roomId: a.room.id, messageNumber: sent.number, agentKey: a.key(index), replaces: replaces.map(a.key), requesterAccountId: a.ownerId,
  });
  // The desktop app and the web ask for the same agent at the same moment.
  const both = await Promise.all([ask(1, []), ask(1, [])]);
  assert.deepEqual(both.map((result) => result.status).sort(), ["already_asked", "rerouted"]);

  // Agent1 was asked by hand. A later "Ask instead" names it, and takes only routing's own choice.
  const third = await ask(2, [0, 1]);
  assert.deepEqual(third.status === "rerouted" && third.replaced_agent_keys, [a.key(0)]);
  assert.deepEqual((await a.receipts(sent.number)).map((row) => [row.agent_key, row.receipt_state]),
    [[a.key(0), "replaced"], [a.key(1), "queued"], [a.key(2), "queued"]]);

  await withServer(async (call) => {
    const many = Array.from({ length: reroutes!.MAX_REROUTE_REPLACES + 1 }, (_, index) => `${a.ownerId}/extra${index}`);
    const refused = await call(a.ownerId, "POST", `/rooms/${room(a)}/messages/${sent.id}/reroute`, { agent_key: a.key(3), replaces: many });
    assert.deepEqual([refused.status, refused.body.code], [400, "invalid_replaces"]);
  });
});

/** The hand-over state of one rerouted message for one agent. */
async function handOver(a: Seeded, number: number, index = 1) {
  const { rows } = await client!.pool.query<{
    delivery_attempts: number; delivered_session_id: string | null; delivered: boolean; settled: boolean;
  }>(`SELECT delivery_attempts, delivered_session_id, delivered_at IS NOT NULL AS delivered, settled_at IS NOT NULL AS settled
        FROM message_reroutes WHERE room_id = $1 AND message_number = $2 AND agent_key = $3`, [a.room.id, number, a.key(index)]);
  return rows[0]!;
}

/** Let the wait before a repeated hand-over pass, less `leftMs`. */
async function passRetryWait(a: Seeded, leftMs = -1000) {
  await client!.pool.query(
    `UPDATE message_reroutes SET delivered_at = now() - make_interval(secs => $2) WHERE room_id = $1 AND delivered_at IS NOT NULL`,
    [a.room.id, (reroutes!.LATE_REROUTE_RETRY_MS - leftMs) / 1000]);
}

const askAgent1 = (a: Seeded, number: number) => reroutes!.rerouteMessageToAgent({
  roomId: a.room.id, messageNumber: number, agentKey: a.key(1), replaces: [a.key(0)], requesterAccountId: a.ownerId,
});
const claimFor = (a: Seeded, index: number, cursorNumber: number) => reroutes!.claimLateRerouteDeliveries({
  roomId: a.room.id, agentKey: a.key(index), agentSessionId: a.sessions[index]!.session_id, cursorNumber,
});

test("a late hand-over is the agent's alone, waits for its confirmation, and is repeated when none comes", skip, async () => {
  const a = await seed();
  const first = await a.routed("Who can check the deploy script?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  const second = await a.routed("And who can check the tests?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  for (const sent of [first, second]) await askAgent1(a, sent.number);

  assert.deepEqual((await claimFor(a, 2, second.number)).messageNumbers, [], "another agent claims nothing");
  // The reader is past the first message and still before the second.
  assert.deepEqual(await claimFor(a, 1, first.number), { messageNumbers: [first.number], retryAfterMs: null });
  assert.equal((await handOver(a, second.number)).delivered, false, "a message ahead of the reader is left to the ordinary read");

  const waiting = await claimFor(a, 1, first.number);
  assert.deepEqual(waiting.messageNumbers, [], "no second hand-over while the first waits for its confirmation");
  assert.ok(waiting.retryAfterMs !== null && waiting.retryAfterMs > 0 && waiting.retryAfterMs <= reroutes!.LATE_REROUTE_RETRY_MS);

  await reroutes!.releaseLateRerouteDeliveries({ roomId: a.room.id, agentKey: a.key(1), messageNumbers: [first.number] });
  assert.deepEqual(await handOver(a, first.number),
    { delivery_attempts: 0, delivered_session_id: null, delivered: false, settled: false }, "an unwritten page gives the attempt back");
  assert.deepEqual((await claimFor(a, 1, first.number)).messageNumbers, [first.number], "and the next poll takes the message at once");

  await passRetryWait(a);
  assert.deepEqual((await claimFor(a, 1, first.number)).messageNumbers, [first.number], "no confirmation came: the message is handed over again");
  assert.equal((await handOver(a, first.number)).delivery_attempts, 2);
});

test("a hand-over ends when the worker reports the message, when its receipt moves on, or when the attempts run out", skip, async () => {
  const a = await seed();
  const observed = await a.routed("Who can check the deploy script?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  const started = await a.routed("And who can check the tests?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  const unconfirmed = await a.routed("And who can check the docs?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  for (const sent of [observed, started, unconfirmed]) await askAgent1(a, sent.number);
  const cursor = unconfirmed.number;
  assert.deepEqual((await claimFor(a, 1, cursor)).messageNumbers, [observed.number, started.number, unconfirmed.number]);

  // Another session's report, or a report from before the hand-over, proves nothing.
  const report = (sessionIndex: number, number: number) => reroutes!.settleObservedRerouteDeliveries({
    roomId: a.room.id, agentKey: a.key(1), agentSessionId: a.sessions[sessionIndex]!.session_id, firstNumber: number, lastNumber: number,
  });
  await report(2, observed.number);
  assert.equal((await handOver(a, observed.number)).settled, false);
  await report(1, observed.number);
  assert.equal((await handOver(a, observed.number)).settled, true, "the worker that was handed the message reported it");

  // The agent started on the second message.
  await client!.pool.query(
    `UPDATE message_agent_receipts SET receipt_state = 'responding' WHERE message_room_id = $1 AND message_number = $2 AND agent_key = $3`,
    [a.room.id, started.number, a.key(1)]);

  await passRetryWait(a);
  assert.deepEqual((await claimFor(a, 1, cursor)).messageNumbers, [unconfirmed.number], "only the unconfirmed message is handed over again");
  assert.equal((await handOver(a, started.number)).settled, true);

  await passRetryWait(a);
  assert.deepEqual((await claimFor(a, 1, cursor)).messageNumbers, [unconfirmed.number]);
  assert.equal((await handOver(a, unconfirmed.number)).delivery_attempts, reroutes!.LATE_REROUTE_MAX_ATTEMPTS);
  await passRetryWait(a);
  assert.deepEqual(await claimFor(a, 1, cursor), { messageNumbers: [], retryAfterMs: null }, "the attempts ran out");
  assert.equal((await handOver(a, unconfirmed.number)).settled, true);
});

test("a worker that already read past a message gets it from its next poll, keeps its position, and is not handed it again at once", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Who can check the deploy script?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  const later = await a.send("@Agent2 a later message for another agent");
  await askAgent1(a, sent.number);
  const cursor = later.message.id;
  const poll = await workerPoll(a, 1, cursor);
  const body = await poll.body;
  await poll.done();
  assert.deepEqual(body.messages.map((message: any) => message.id), [sent.id]);
  assert.deepEqual(body.messages[0].activation.for_current_agent.reason, "sender_reroute");
  assert.equal(body.messages[0].activation.for_current_agent.decision, "activate");
  assert.equal(body.last_observed_message_id, cursor, "the older message never moves the reader back");
  assert.deepEqual(await handOver(a, sent.number),
    { delivery_attempts: 1, delivered_session_id: a.sessions[1]!.session_id, delivered: true, settled: false });

  const again = await workerPoll(a, 1, cursor, "200");
  const empty = await again.body;
  await again.done();
  assert.deepEqual(empty.messages, [], "the hand-over waits for its confirmation");
});

test("a lost answer does not lose the message: the next poll after the wait carries it again, and a confirmed one is not repeated", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Who can check the deploy script?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  const later = await a.send("@Agent2 a later message for another agent");
  await askAgent1(a, sent.number);
  const cursor = later.message.id;
  const read = async (timeout = "300") => {
    const poll = await workerPoll(a, 1, cursor, timeout);
    const body = await poll.body;
    await poll.done();
    return body.messages.map((message: any) => message.id);
  };
  assert.deepEqual(await read(), [sent.id]);
  // The worker never got that answer, and so never confirmed it.
  await passRetryWait(a);
  assert.deepEqual(await read(), [sent.id], "the message is handed over again");

  // This time the worker has it and reports what it read.
  await reroutes!.settleObservedRerouteDeliveries({
    roomId: a.room.id, agentKey: a.key(1), agentSessionId: a.sessions[1]!.session_id, firstNumber: sent.number, lastNumber: sent.number,
  });
  await passRetryWait(a);
  assert.deepEqual(await read(), []);
});

test("an open poll repeats an unconfirmed hand-over when it is due, not at its own timeout", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Who can check the deploy script?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  const later = await a.send("@Agent2 a later message for another agent");
  await askAgent1(a, sent.number);
  const first = await workerPoll(a, 1, later.message.id);
  await first.body;
  await first.done();
  await passRetryWait(a, 400);
  const startedAt = Date.now();
  const poll = await workerPoll(a, 1, later.message.id, "8000");
  const body = await poll.body;
  await poll.done();
  assert.deepEqual(body.messages.map((message: any) => message.id), [sent.id]);
  assert.ok(Date.now() - startedAt < 4000, `the poll answered when the hand-over was due (${Date.now() - startedAt} ms)`);
});

/** A second worker session of agent 1: the same agent, started again. */
async function secondSession(a: Seeded, label = "Agent1 again") {
  const session = await api!.createRoomAgentSession({
    room_id: a.room.id, session_kind: "worker", runtime: "codex", actor_label: label, agent_key: a.key(1),
    display_name: "Agent1", owner_account_id: a.ownerId, owner_label: a.ownerId, ide_label: "Codex",
  });
  assert.notEqual(session.session_id, a.sessions[1]!.session_id);
  return { ...a.identity(1), actor_label: session.actor_label, agent_session_id: session.session_id };
}

test("a later session of the same agent takes a rerouted message its first session never got", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Who can check the deploy script?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  const later = await a.send("@Agent2 a later message for another agent");
  await askAgent1(a, sent.number);
  // The agent starts again before the message reaches its first session.
  const successor = await secondSession(a);
  await api!.endRoomAgentSession({ session_id: a.sessions[1]!.session_id, room_id: a.room.id });
  const poll = await workerPoll(a, 1, later.message.id, "1000", successor);
  const body = await poll.body;
  await poll.done();
  assert.deepEqual(body.messages.map((message: any) => message.id), [sent.id]);
  assert.equal(body.messages[0].activation.for_current_agent.reason, "sender_reroute");
  assert.equal((await handOver(a, sent.number)).delivered_session_id, successor.agent_session_id);
});

test("a second session that the receipt does not belong to takes nothing and blocks nothing", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Who can check the deploy script?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  const later = await a.send("@Agent2 a later message for another agent");
  await askAgent1(a, sent.number);
  // The first session still runs: the receipt is its own.
  const strayIdentity = await secondSession(a);
  const stray = await workerPoll(a, 1, later.message.id, "200", strayIdentity);
  assert.deepEqual((await stray.body).messages, []);
  await stray.done();
  assert.deepEqual(await handOver(a, sent.number),
    { delivery_attempts: 0, delivered_session_id: null, delivered: false, settled: false }, "it took nothing");
  // It does not claim at all: no attempt is used, and the receipt's session is not made to wait.
  assert.deepEqual(await reroutes!.claimLateRerouteDeliveries({
    roomId: a.room.id, agentKey: a.key(1), agentSessionId: strayIdentity.agent_session_id, cursorNumber: sent.number,
  }), { messageNumbers: [], retryAfterMs: null });

  const poll = await workerPoll(a, 1, later.message.id);
  const body = await poll.body;
  await poll.done();
  assert.deepEqual(body.messages.map((message: any) => message.id), [sent.id], "the receipt's own session takes it at once");
});

test("when the receipt's session ended and two sessions run, neither takes the message; the one that stays takes it", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Who can check the deploy script?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  await askAgent1(a, sent.number);
  const second = await secondSession(a);
  const third = await secondSession(a, "Agent1 once more");
  await api!.endRoomAgentSession({ session_id: a.sessions[1]!.session_id, room_id: a.room.id });
  const claim = (identity: { agent_session_id: string }) => reroutes!.claimLateRerouteDeliveries({
    roomId: a.room.id, agentKey: a.key(1), agentSessionId: identity.agent_session_id, cursorNumber: sent.number,
  });
  // No session has the right to the receipt, so no poll writes to the row again and again.
  for (const identity of [second, third, second]) assert.deepEqual(await claim(identity), { messageNumbers: [], retryAfterMs: null });
  assert.deepEqual(await handOver(a, sent.number), { delivery_attempts: 0, delivered_session_id: null, delivered: false, settled: false });
  await api!.endRoomAgentSession({ session_id: third.agent_session_id, room_id: a.room.id });
  assert.deepEqual((await claim(second)).messageNumbers, [sent.number], "the agent's only live session takes it");
});

test("a forward read that fails gives the claimed message back, with no attempt lost", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Who can check the deploy script?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  const later = await a.send("@Agent2 a later message for another agent");
  await askAgent1(a, sent.number);
  const failed = await workerPoll(a, 1, later.message.id, "200", a.identity(1), {
    getMessagesAfter: async () => { throw new Error("the read failed"); },
  });
  assert.equal((await failed.body).error, "Messages could not be fetched.");
  await failed.done();
  assert.deepEqual(await handOver(a, sent.number), { delivery_attempts: 0, delivered_session_id: null, delivered: false, settled: false });
  const poll = await workerPoll(a, 1, later.message.id);
  const body = await poll.body;
  await poll.done();
  assert.deepEqual(body.messages.map((message: any) => message.id), [sent.id], "the next poll takes it at once");
});

test("an agent whose session ended with no other session is shown as unavailable, and the hand-over ends", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Who can check the deploy script?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  await askAgent1(a, sent.number);
  await api!.endRoomAgentSession({ session_id: a.sessions[1]!.session_id, room_id: a.room.id });
  assert.equal((await a.receipts(sent.number)).find((receipt) => receipt.agent_key === a.key(1))?.receipt_state, "unavailable");
  assert.deepEqual(await claimFor(a, 1, sent.number), { messageNumbers: [], retryAfterMs: null });
  assert.equal((await handOver(a, sent.number)).settled, true);
});

test("rerouted messages come one on a page, oldest first, and never with newer rows", skip, async () => {
  const a = await seed();
  const first = await a.routed("Who can check the deploy script?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  const second = await a.routed("And who can check the tests?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  const cursor = (await a.send("@Agent2 a later message for another agent")).message.id;
  const newer = await a.send("@Agent1 a new message for this agent");
  for (const sent of [first, second]) await askAgent1(a, sent.number);
  const read = async () => {
    const poll = await workerPoll(a, 1, cursor);
    const body = await poll.body;
    await poll.done();
    return body;
  };
  const one = await read();
  assert.deepEqual(one.messages.map((message: any) => message.id), [first.id]);
  assert.equal(one.has_more, true, "the reader is told to poll again");
  assert.equal(one.last_observed_message_id, cursor);
  const two = await read();
  assert.deepEqual(two.messages.map((message: any) => message.id), [second.id]);
  assert.equal(two.has_more, true, "a newer row still waits after the cursor");
  assert.equal(two.last_observed_message_id, cursor);
  const three = await read();
  assert.deepEqual(three.messages.map((message: any) => message.id), [newer.message.id], "then the ordinary read goes on");
});

test("a message the ordinary read carried with its activation is not handed over a second time at once", skip, async () => {
  const a = await seed();
  const before = await a.send("@Agent2 an earlier message for another agent");
  const sent = await a.routed("Who can check the deploy script?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  // The person asks before the agent's reader reaches the message.
  await askAgent1(a, sent.number);
  const forward = await workerPoll(a, 1, before.message.id);
  const page = await forward.body;
  await forward.done();
  const carried = page.messages.find((message: any) => message.id === sent.id);
  assert.equal(carried?.activation.for_current_agent.reason, "sender_reroute");
  assert.deepEqual(await handOver(a, sent.number),
    { delivery_attempts: 1, delivered_session_id: a.sessions[1]!.session_id, delivered: true, settled: false },
    "the forward page counts as the hand-over");

  const next = await workerPoll(a, 1, sent.id, "200");
  assert.deepEqual((await next.body).messages, [], "no late copy follows it");
  await next.done();
});

test("a worker with an open poll gets a rerouted older message at once", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Who can check the deploy script?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  const later = await a.send("@Agent2 a later message for another agent");
  const poll = await workerPoll(a, 1, later.message.id, "5000");
  // The poll is open and has found nothing after its position.
  await new Promise((resolve) => setTimeout(resolve, 150));
  const startedAt = Date.now();
  await withServer(async (call) => {
    const answer = await call(a.ownerId, "POST", `/rooms/${room(a)}/messages/${sent.id}/reroute`,
      { agent_key: a.key(1), replaces: [a.key(0)] });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
  });
  const body = await poll.body;
  await poll.done();
  assert.ok(Date.now() - startedAt < 3000, "the open poll answered on the reroute, not on its timeout");
  assert.deepEqual(body.messages.map((message: any) => message.id), [sent.id]);
  assert.equal(body.messages[0].activation.for_current_agent.reason, "sender_reroute");
  assert.equal(body.last_observed_message_id, later.message.id);
});

test("the replaced agent's open poll is not answered by the reroute", skip, async () => {
  const a = await seed();
  const sent = await a.routed("Who can check the deploy script?", [0], { 0: [0.6, 0.6], 1: [0.3, 0.4] });
  const later = await a.send("@Agent2 a later message for another agent");
  const poll = await workerPoll(a, 0, later.message.id, "700");
  await new Promise((resolve) => setTimeout(resolve, 150));
  await withServer(async (call) => {
    await call(a.ownerId, "POST", `/rooms/${room(a)}/messages/${sent.id}/reroute`, { agent_key: a.key(1), replaces: [a.key(0)] });
  });
  const body = await poll.body;
  await poll.done();
  assert.deepEqual(body.messages, [], "its poll ends on its own timeout, with nothing new");
});
