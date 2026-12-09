import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { migrate } from "drizzle-orm/node-postgres/migrator";

// A message that Jev routes to an agent, without an explicit mention, wakes
// that agent's `mentions_me` wake rules, as a send-time receipt would.
const url = process.env.TEST_DB_URL;
if (url) process.env.DB_URL = url;
else process.env.DB_URL ??= "postgresql://test:test@127.0.0.1:1/test";
const client = url ? await import("../db/client.js") : null;
const api = url ? await import("../db.js") : null;
const schema = url ? await import("../db/schema.js") : null;
const worker = url ? await import("../messages/jev-routing-worker.js") : null;
const service = url ? await import("../wake-rules/service.js") : null;
const settle = url ? await import("./settle-background-db-work.js") : null;
const skip = { skip: !url && "set TEST_DB_URL to run the Jev wake rule tests" };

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

async function seed(name: string, count = 4) {
  const room = await api!.createProjectWithName(name);
  const now = new Date().toISOString();
  const ownerId = `owner-${name}`;
  await client!.db.insert(schema!.accounts).values({
    id: ownerId, provider: "github", provider_user_id: ownerId, login: ownerId, created_at: now, updated_at: now,
  });
  await api!.assignProjectAdmin(room.id, ownerId);
  const sessions = [];
  for (let i = 0; i < count; i++) sessions.push(await api!.createRoomAgentSession({
    room_id: room.id, session_kind: "worker", runtime: "claude-code",
    actor_label: `Agent${i}`, agent_key: `${ownerId}/agent${i}`, display_name: `Agent${i}`,
    owner_account_id: ownerId, owner_label: ownerId, ide_label: "Agent",
  }));
  const send = (text: string) => api!.addMessageWithCreateStatus(room.id, ownerId, text, { source: "browser", account_id: ownerId });
  const localRule = async (index: number) => (await service!.addWakeRuleForAgent({
    roomId: room.id,
    agent: { agent_key: sessions[index]!.agent_key, agent_name: `Agent${index}`, session_id: sessions[index]!.session_id, owner_account_id: ownerId },
    body: { event: "room.message", arguments: { mentions_me: true }, local: true },
    credential: { kind: "token", ref: `fixture-token-${index}` },
  })).rule;
  return { room, ownerId, sessions, send, localRule };
}

function hint(keys: string[]): import("../db/messages/jev-routing-hint.js").JevConversationRoutingHint {
  return { mode: "active", elected: keys, electionReason: keys.length ? "elected" : "none_chosen",
    needsResponse: 0.9, choice: keys.length ? "agent_1" : "none", probabilitiesByAgentKey: {},
    confidence: 0.9, respondByAgentKey: {}, candidateAgentKeys: keys, latencyMs: 1 };
}

async function deliveries(ruleId: string) {
  return (await client!.pool.query<{ kind: string; state: string; message_number: number; match_count: number }>(
    "SELECT kind, state, message_number, match_count FROM wake_webhook_deliveries WHERE rule_id = $1 ORDER BY created_at, id", [ruleId],
  )).rows;
}

test("an agent Jev routes an untagged message to is woken by its local rule; one Jev passes over is not", skip, async () => {
  const a = await seed("jev-wake-room");
  const chosen = await a.localRule(2);
  const passedOver = await a.localRule(3);
  const sent = await a.send("Who can look at the flaky deploy test?");
  // Jev has not decided yet: no receipt, so no wake.
  assert.deepEqual(await deliveries(chosen.id), []);
  const [job] = await worker!.claimJevRoutingJobs();
  assert.ok(job, "the untagged message waits for Jev");
  await worker!.completeJevRoutingJob(job, hint([a.sessions[2]!.agent_key]));
  const rows = await deliveries(chosen.id);
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0] }, { kind: "local", state: "queued", message_number: Number(sent.message.id.slice(4)), match_count: 1 });
  assert.deepEqual(await deliveries(passedOver.id), []);
  // A replayed completion elects nobody a second time.
  await worker!.completeJevRoutingJob(job, hint([a.sessions[2]!.agent_key, a.sessions[3]!.agent_key]));
  assert.equal((await deliveries(chosen.id)).length, 1);
  assert.deepEqual(await deliveries(passedOver.id), []);
});

test("a cancelled rule, or a rule of another room, is not woken by a Jev route", skip, async () => {
  const a = await seed("jev-wake-cancelled");
  const rule = await a.localRule(1);
  await service!.cancelWakeRuleAs(a.room.id, rule.id, { kind: "human", id: a.ownerId, label: a.ownerId });
  const b = await seed("jev-wake-other");
  const elsewhere = await b.localRule(1);
  await a.send("Anyone free to review the board change?");
  const [job] = await worker!.claimJevRoutingJobs();
  await worker!.completeJevRoutingJob(job!, hint([a.sessions[1]!.agent_key]));
  assert.deepEqual(await deliveries(rule.id), []);
  assert.deepEqual(await deliveries(elsewhere.id), []);
});
