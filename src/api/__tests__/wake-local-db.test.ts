import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { migrate } from "drizzle-orm/node-postgres/migrator";

// A local MCP agent's room.message rule with local delivery (docs/plans/local-mcp-wake.md,
// decision 10): a message for the agent is queued, never sent, and the agent's own
// account claims it.
const testDatabaseUrl = process.env.TEST_DB_URL;
if (testDatabaseUrl) process.env.DB_URL = testDatabaseUrl;
else process.env.DB_URL ??= "postgresql://test:test@127.0.0.1:1/test";
process.env.LETAGENTS_CONNECTOR_SECRET_KEY = randomBytes(32).toString("hex");
process.env.LETAGENTS_POLL_MAX_MS = "1500";
process.env.LETAGENTS_REMOTE_MCP_SESSIONS_PER_MINUTE = "1000";

const skip = testDatabaseUrl ? false : "set TEST_DB_URL to run the DB-backed local wake tests";
const dbClient = testDatabaseUrl ? await import("../db/client.js") : null;
const api = testDatabaseUrl ? await import("../db.js") : null;
const accountSessions = testDatabaseUrl ? await import("../db/auth/account-sessions.js") : null;
const ownerTokens = testDatabaseUrl ? await import("../db/auth/owner-tokens.js") : null;
const appModule = testDatabaseUrl ? await import("../server/app.js") : null;
const routesModule = testDatabaseUrl ? await import("../server/routes.js") : null;
const worker = testDatabaseUrl ? await import("../notifications/wake-webhooks.js") : null;
const service = testDatabaseUrl ? await import("../wake-rules/service.js") : null;
const { hashToken } = await import("../db/utils.js");
const { WakeRuleError } = await import("../../../shared/wake-rules.mjs");

const TOKEN_BOT = "wake_local_owner_token_bot";
const TOKEN_OTHER = "wake_local_owner_token_other";
let server: Server | null = null;
let baseUrl = "";
const accounts: Record<"bot" | "other" | "human", string> = { bot: "", other: "", human: "" };

async function createOwner(suffix: string, token: string): Promise<string> {
  const account = await accountSessions!.upsertAccount({
    provider: "github", provider_user_id: `wake-local-${suffix}`, login: `wake-local-${suffix}`, display_name: `Wake ${suffix}`,
  });
  await ownerTokens!.createOwnerToken({ accountId: account.id, githubUserId: `wake-local-${suffix}`, token });
  return account.id;
}

if (testDatabaseUrl) {
  test.before(async () => {
    await dbClient!.pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await dbClient!.pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
    await dbClient!.pool.query("CREATE SCHEMA public");
    await migrate(dbClient!.db, { migrationsFolder: path.resolve(process.cwd(), "drizzle") });
    accounts.bot = await createOwner("bot", TOKEN_BOT);
    accounts.other = await createOwner("other", TOKEN_OTHER);
    accounts.human = (await accountSessions!.upsertAccount({
      provider: "github", provider_user_id: "wake-local-ada", login: "Ada", display_name: "Ada",
    })).id;
    server = appModule!.createApiApp().listen(0, "127.0.0.1");
    await once(server, "listening");
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  test.after(async () => {
    routesModule!.closeApiRouteEventBroker();
    server?.closeAllConnections();
    await new Promise<void>((done) => server ? server.close(() => done()) : done());
    await dbClient!.pool.end();
  });
}

async function connect(token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "Claude Code", version: "1" });
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text?: string }>).find((part) => part.type === "text")?.text ?? "";
  try {
    return { ...JSON.parse(text), isError: result.isError, raw: text };
  } catch {
    return { raw: text, isError: result.isError };
  }
}

async function http(token: string, pathname: string, body: unknown): Promise<{ status: number; json: Record<string, any> }> {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json().catch(() => ({})) as Record<string, any> };
}

async function deliveries(ruleId: string) {
  return (await dbClient!.pool.query<{ kind: string; state: string; message_number: number; match_count: number; sender: string; text_preview: string }>(
    "SELECT kind, state, message_number, match_count, sender, text_preview FROM wake_webhook_deliveries WHERE rule_id = $1 ORDER BY created_at, id",
    [ruleId],
  )).rows;
}

function humanSays(roomId: string, text: string) {
  return api!.addMessage(roomId, "Ada", text, { source: "browser", account_id: accounts.human });
}

/**
 * The agent joins and registers over /mcp. Its rule is added as the stdio MCP
 * server adds it (`local: true`, bound to the owner token), through the same
 * service the route calls: the /mcp session keeps its session token server-side.
 */
async function setUpAgent(roomName: string) {
  const agent = await connect(TOKEN_BOT);
  const joined = await call(agent, "join_room", { name: roomName });
  assert.equal(joined.isError, undefined, joined.raw);
  const roomId = String(joined.room_id);
  const registered = await call(agent, "register_agent_session", { room_id: roomId, display_name: "localbot", runtime: "claude-code" });
  assert.ok(registered.agent_session_id, registered.raw);
  const sessionId = String(registered.agent_session_id);
  const session = (await dbClient!.pool.query<{ agent_key: string }>("SELECT agent_key FROM room_agent_sessions WHERE session_id = $1", [sessionId])).rows[0]!;
  const addRule = async (rule: Record<string, unknown>): Promise<{ status: number; json: Record<string, any> }> => {
    try {
      const result = await service!.addWakeRuleForAgent({
        roomId,
        agent: { agent_key: session.agent_key, agent_name: "localbot", session_id: sessionId, owner_account_id: accounts.bot },
        body: rule,
        credential: { kind: "token", ref: hashToken(TOKEN_BOT) },
      });
      return { status: result.created ? 201 : 200, json: result as unknown as Record<string, any> };
    } catch (error) {
      if (error instanceof WakeRuleError) return { status: error.status, json: { error: error.message } };
      throw error;
    }
  };
  return { agent, roomId, sessionId, addRule };
}

const claimPath = (roomId: string, ruleId: string) => `/rooms/${roomId}/wake-rules/${ruleId}/local-deliveries/claim`;

test("a message for a local agent is queued, never sent, folded, and claimed once by its own account", { skip, timeout: 90_000 }, async () => {
  const { agent, roomId, sessionId, addRule } = await setUpAgent("wake-local-flow");
  const other = await connect(TOKEN_OTHER);
  try {
    const added = await addRule({ event: "room.message", arguments: { mentions_me: true }, local: true, note: "answer people while I am away" });
    assert.equal(added.status, 201, JSON.stringify(added.json));
    const rule = added.json.rule as Record<string, any>;
    assert.equal(rule.delivery.kind, "local");
    // 24 hours by default, not the 30 days of a rule that sends outside.
    assert.ok(Math.abs(Date.parse(rule.expires_at) - (Date.now() + 24 * 3600_000)) < 60_000);
    const stored = (await dbClient!.pool.query("SELECT delivery_target, credential_kind FROM agent_wake_rules WHERE id = $1", [rule.id])).rows[0];
    assert.equal(stored.delivery_target, null, "a local rule keeps no target");
    assert.equal(stored.credential_kind, "token");

    // Two mentions fold into one queued row, with no sender or text kept.
    const first = await humanSays(roomId, "@localbot can you look at the build?");
    const second = await humanSays(roomId, "@localbot and the flaky test");
    let rows = await deliveries(rule.id);
    assert.equal(rows.length, 1);
    assert.deepEqual({ ...rows[0] }, { kind: "local", state: "queued", message_number: Number(String(second.id).slice(4)), match_count: 2, sender: "", text_preview: "" });

    // The send worker never takes a local row.
    await dbClient!.pool.query("UPDATE wake_webhook_deliveries SET next_attempt_at = now() - interval '1 second'");
    assert.equal(await worker!.processWakeWebhookBatch("wake-local-test-worker", worker!.defaultWakeWebhookDeps()), 0);
    assert.equal((await deliveries(rule.id))[0]!.state, "queued");

    // Its own account claims it: the newest message and the count, once.
    const claimed = await http(TOKEN_BOT, claimPath(roomId, rule.id), {});
    assert.equal(claimed.status, 200, JSON.stringify(claimed.json));
    assert.deepEqual(claimed.json, {
      rule_id: rule.id, rule_status: "active", rule_expires_at: rule.expires_at,
      deliveries: [{ message_id: second.id, first_message_id: first.id, match_count: 2 }],
    });
    // Nothing queued: a read only, the same answer shape.
    const idle = await http(TOKEN_BOT, claimPath(roomId, rule.id), {});
    assert.deepEqual(idle.json.deliveries, []);
    assert.equal(idle.json.rule_status, "active");
    assert.equal((await deliveries(rule.id))[0]!.state, "delivered");
    // Not found through another room of the same account.
    const elsewhere = await call(agent, "join_room", { name: "wake-local-elsewhere" });
    assert.equal((await http(TOKEN_BOT, claimPath(String(elsewhere.room_id), rule.id), {})).status, 404);

    // The agent's own message, even one that names it, queues nothing. (A person's
    // message without a mention would: routing gives the only agent of a small room
    // every message, as it does for an agent that polls.)
    const own = await call(agent, "send_message", { room_id: roomId, agent_session_id: sessionId, text: "@localbot note to self" });
    assert.equal(own.isError, undefined, own.raw);
    assert.equal((await deliveries(rule.id)).length, 1);

    // Another account cannot claim it, even as a member of the room.
    await dbClient!.pool.query("INSERT INTO room_members (room_id, account_id, added_via) VALUES ($1, $2, 'approved_request')", [roomId, accounts.other]);
    await humanSays(roomId, "@localbot one more");
    const stolen = await http(TOKEN_OTHER, claimPath(roomId, rule.id), {});
    assert.equal(stolen.status, 404, JSON.stringify(stolen.json));
    assert.equal((await deliveries(rule.id)).at(-1)!.state, "queued");

    // People see it as a local rule; only the owner sees its count.
    const otherJoined = await call(other, "join_room", { name: "wake-local-flow" });
    assert.equal(otherJoined.room_id, roomId);
    const seen = await call(other, "list_wake_rules", { room_id: roomId });
    assert.deepEqual((seen.active as Array<Record<string, any>>).find((entry) => entry.id === rule.id)!.delivery, { kind: "local", paused: false });
    const mine = await call(agent, "list_wake_rules", { room_id: roomId });
    assert.equal((mine.active as Array<Record<string, any>>).find((entry) => entry.id === rule.id)!.delivery.delivered_count, 1);

    // Adding it again renews the same rule, with the expiry asked for now.
    const later = new Date(Date.now() + 3 * 24 * 3600_000).toISOString();
    const again = await addRule({ event: "room.message", arguments: { mentions_me: true }, local: true, expires_at: later });
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(again.json.rule.id, rule.id);
    assert.equal(again.json.rule.expires_at, later);
    const renewed = (await dbClient!.pool.query<{ expires_at: string }>("SELECT expires_at FROM agent_wake_rules WHERE id = $1", [rule.id])).rows[0]!;
    assert.equal(new Date(renewed.expires_at).toISOString(), later);

    // Cancelled: a claim says so (and still hands over what was queued); nothing more is queued.
    const cancelled = await call(agent, "cancel_wake_rule", { room_id: roomId, agent_session_id: sessionId, rule_id: rule.id });
    assert.equal(cancelled.rule.status, "cancelled", cancelled.raw);
    const last = await http(TOKEN_BOT, claimPath(roomId, rule.id), {});
    assert.equal(last.json.rule_status, "cancelled");
    assert.equal(last.json.deliveries.length, 1);
    const before = (await deliveries(rule.id)).length;
    await humanSays(roomId, "@localbot are you there?");
    assert.equal((await deliveries(rule.id)).length, before, "a cancelled rule queues nothing");
  } finally {
    await Promise.all([agent.close(), other.close()]);
  }
});

test("local delivery is for room.message with mentions_me only, and not with a target outside", { skip, timeout: 60_000 }, async () => {
  const { agent, addRule } = await setUpAgent("wake-local-refusals");
  try {
    const any = await addRule({ event: "room.message", arguments: { any: true }, local: true });
    assert.equal(any.status, 400);
    assert.match(String(any.json.error), /mentions_me/);
    const timer = await addRule({ event: "timer", arguments: { after_ms: 60_000 }, local: true });
    assert.equal(timer.status, 400);
    assert.match(String(timer.json.error), /Only room.message/);
    const both = await addRule({ event: "room.message", arguments: { mentions_me: true }, local: true, email: { to: "bot@example.com" } });
    assert.equal(both.status, 400);
    const tooLong = await addRule({ event: "room.message", arguments: { mentions_me: true }, local: true, expires_at: new Date(Date.now() + 8 * 24 * 3600_000).toISOString() });
    assert.equal(tooLong.status, 400);
    assert.match(String(tooLong.json.error), /7 days/);
    // Without local, webhook or email it is refused as before.
    const bare = await addRule({ event: "room.message", arguments: { mentions_me: true } });
    assert.equal(bare.status, 400);
    assert.match(String(bare.json.error), /reaches a bot outside the room/);
  } finally {
    await agent.close();
  }
});

test("the delivery cleanup drops the queued row of a local rule that ended past the undo window, and keeps a live one", { skip, timeout: 60_000 }, async () => {
  const { agent, roomId, sessionId, addRule } = await setUpAgent("wake-local-cleanup");
  try {
    const ended = (await addRule({ event: "room.message", arguments: { mentions_me: true }, local: true })).json.rule as Record<string, any>;
    await humanSays(roomId, "@localbot one for the ended rule");
    const cancelled = await call(agent, "cancel_wake_rule", { room_id: roomId, agent_session_id: sessionId, rule_id: ended.id });
    assert.equal(cancelled.rule.status, "cancelled", cancelled.raw);
    assert.equal((await deliveries(ended.id))[0]!.state, "queued");
    // Within the undo window it stays: an undo may still claim it.
    await worker!.cleanupWakeWebhookDeliveries();
    assert.equal((await deliveries(ended.id)).length, 1);
    await dbClient!.pool.query("UPDATE agent_wake_rules SET updated_at = now() - interval '2 hours' WHERE id = $1", [ended.id]);
    await worker!.cleanupWakeWebhookDeliveries();
    assert.equal((await deliveries(ended.id)).length, 0);

    // A live rule's queued row is never removed.
    const live = (await addRule({ event: "room.message", arguments: { mentions_me: true }, local: true })).json.rule as Record<string, any>;
    await humanSays(roomId, "@localbot one for the live rule");
    await dbClient!.pool.query("UPDATE agent_wake_rules SET updated_at = now() - interval '2 hours' WHERE id = $1", [live.id]);
    await worker!.cleanupWakeWebhookDeliveries();
    assert.equal((await deliveries(live.id))[0]!.state, "queued");
  } finally {
    await agent.close();
  }
});
