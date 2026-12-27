import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Response } from "express";

import type { AuthenticatedRequest } from "../http/helpers.js";

const url = process.env.TEST_DB_URL;
if (url) process.env.DB_URL = url;
const client = url ? await import("../db/client.js") : null;
const db = url ? await import("../db.js") : null;
const roomsDb = url ? await import("../db/rooms.js") : null;
const members = url ? await import("../db/room-members.js") : null;
const bindings = url ? await import("../db/git-room-bindings.js") : null;
const reads = url ? await import("../db/room-access-read.js") : null;
const bearer = url ? await import("../db/auth/bearer-accounts.js") : null;
const access = url ? await import("../rooms/access.js") : null;
const decision = url ? await import("../rooms/access-decision.js") : null;
const resolution = url ? await import("../rooms/resolution.js") : null;
const heldFacts = url ? await import("../rooms/request-access-facts.js") : null;
const requestAuth = url ? await import("../request/auth.js") : null;
const options = { skip: !url ? "Set TEST_DB_URL for PostgreSQL integration tests." : false };

test.before(async () => { if (client) await migrate(client.db, { migrationsFolder: resolve("drizzle") }); });
test.after(async () => { await client?.pool.end(); });

const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
let sequence = 0;
const unique = (label: string) => `${label}-${suffix}-${++sequence}`;
const later = () => new Date(Date.now() + 86_400_000).toISOString();

const person = (label: string) => {
  const login = unique(label);
  return db!.upsertAccount({ provider: "github", provider_user_id: login, login });
};
const query = (text: string, values: unknown[]) => client!.pool.query(text, values);
const addMember = (roomId: string, accountId: string) =>
  query("INSERT INTO room_members (room_id, account_id, added_via) VALUES ($1, $2, 'creator')", [roomId, accountId]);

async function addFocusRoom(parentRoomId: string): Promise<string> {
  const id = await roomsDb!.buildFocusRoomId();
  await query(
    `INSERT INTO rooms (id, display_name, kind, parent_room_id, focus_key, focus_status, created_at)
     VALUES ($1, $1, 'focus', $2, $3, 'active', now())`,
    [id, parentRoomId, unique("key")],
  );
  return id;
}

const bind = (roomId: string, host: string, name: string) => query(
  `INSERT INTO room_git_bindings (room_id, provider, host, repository_full_name, repository_owner, repository_name, ref_type, source, created_at, updated_at)
   VALUES ($1, 'github', $2, $3, 'acme', $4, 'default_branch', 'manual', now(), now())`,
  [roomId, host, `acme/${name}`, name],
);

async function countStatements<T>(run: () => Promise<T>): Promise<{ result: T; statements: number }> {
  const pool = client!.pool;
  const original = pool.query;
  let statements = 0;
  pool.query = function (this: unknown, ...args: unknown[]) {
    statements += 1;
    return (original as (...rest: unknown[]) => unknown).apply(this, args);
  } as typeof original;
  try {
    return { result: await run(), statements };
  } finally {
    pool.query = original;
  }
}

/** A request and its response, linked as Express links them. */
function exchange(sessionAccount: unknown) {
  const req = { headers: {}, sessionAccount, authKind: "session" } as unknown as AuthenticatedRequest;
  const res = {
    req,
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) { res.statusCode = code; return res; },
    json(body: unknown) { res.body = body; return res; },
  };
  return { req, res, response: res as unknown as Response };
}

test("the combined room read decides like the separate reads, for every kind of room and person", options, async () => {
  const [admin, member, focusAdmin, stranger] = [await person("admin"), await person("member"), await person("focus-admin"), await person("stranger")];
  const named = await db!.createProjectWithName(unique("access-named"));
  const joinCode = await db!.createProject();
  const bound = await db!.createProjectWithName(unique("access-bound"));
  await bind(bound.id, "github.com", "bound");
  const otherHost = await db!.createProjectWithName(unique("access-other-host"));
  await bind(otherHost.id, "github.example.com", "other");
  const repo = await db!.createProjectWithName(`github.com/${unique("access-owner")}/app`);
  const parents = [named, joinCode, bound, otherHost, repo].map((room) => room.id);
  const focusRooms: string[] = [];
  for (const parent of parents) focusRooms.push(await addFocusRoom(parent));
  const focusWithBinding = await addFocusRoom(named.id);
  await bind(focusWithBinding, "github.com", "focus-only");
  const focusOfOtherHost = await addFocusRoom(otherHost.id);
  await bind(focusOfOtherHost, "github.com", "focus-github");

  for (const parent of parents) {
    await db!.assignProjectAdmin(parent, admin.id);
    await addMember(parent, member.id);
  }
  for (const focus of focusRooms) await db!.assignProjectAdmin(focus, focusAdmin.id);

  // GitHub is not asked here: the stub answers with the repository it was given.
  const deps = {
    getGitRoomBindingForRoom: bindings!.getGitRoomBindingForRoom,
    resolveRepoRoomAccessDecision: async () => ({ kind: "allow" as const }),
  };
  const seen = new Set<string>();
  for (const roomId of [...parents, ...focusRooms, focusWithBinding, focusOfOtherHost]) {
    const separate = await roomsDb!.getRoomWithTombstoneByExactId(roomId);
    for (const account of [admin, member, focusAdmin, stranger]) {
      const combined = await reads!.getRoomWithAccessFactsByExactId(roomId, account.id);
      assert.deepEqual({ project: combined!.project, deleted: combined!.deleted }, separate, roomId);
      const accessRoomId = decision!.getProjectAccessRoomId(separate!.project);
      assert.equal(combined!.access.accessRoomId, accessRoomId);
      assert.equal(combined!.access.memberRole, await members!.getRoomMemberRole(accessRoomId, account.id));
      for (const id of [roomId, accessRoomId]) {
        assert.deepEqual(combined!.access.bindings.get(id) ?? null, await bindings!.getGitRoomBindingForRoom(id));
      }

      const principal = { kind: "person" as const, account: { account_id: account.id, provider: "github", login: account.login, provider_access_token: null } };
      const before = await decision!.decideRoomRead({ project: separate!.project, principal }, deps);
      const after = await countStatements(() =>
        decision!.decideRoomRead({ project: separate!.project, principal, facts: combined!.access }, deps));
      assert.deepEqual(after.result, before, `${roomId} ${account.login}`);
      assert.equal(after.statements, 0);
      seen.add(`${before.target?.kind} ${before.kind}`);
    }
  }
  assert.deepEqual([...seen].sort(), ["membership allow", "membership membership_required", "repo allow"]);
});

test("a deleted or unknown room keeps its answer for a signed-in person", options, async () => {
  const account = { account_id: (await person("deleted")).id };
  const room = await db!.createProjectWithName(unique("access-deleted"));
  await query("INSERT INTO deleted_rooms (room_id) VALUES ($1)", [room.id]);
  for (const [roomId, status] of [[room.id, 410], [unique("access-missing"), 404]] as const) {
    const { res, response } = exchange(account);
    assert.equal((await resolution!.resolveRoomRequestOrReply(roomId, response)).project, null);
    assert.equal(res.statusCode, status);
  }
});

test("a member opens a room with one statement, and a later check reads the database again", options, async () => {
  const account = await person("one-read");
  const sessionAccount = { ...account, account_id: account.id };
  const room = await db!.createProjectWithName(unique("access-count"));
  await addMember(room.id, account.id);

  const { req, response } = exchange(sessionAccount);
  const entry = await countStatements(async () => {
    const { project } = await resolution!.resolveRoomRequestOrReply(room.id, response);
    return { project: project!, allowed: await access!.requireGitRoomParticipant(req, response, project!) };
  });
  assert.equal(entry.result.allowed, true);
  assert.equal(entry.statements, 1);

  // Removed after the entry check: the same request with the same room object is refused.
  await query("DELETE FROM room_members WHERE room_id = $1 AND account_id = $2", [room.id, account.id]);
  assert.equal(await access!.requireGitRoomParticipant(req, response, entry.result.project), false);
  assert.equal(response.statusCode, 403);
});

test("facts serve only the account and room they were read for", options, async () => {
  const [insider, outsider] = [await person("insider"), await person("outsider")];
  const [room, other] = [await db!.createProjectWithName(unique("access-own")), await db!.createProjectWithName(unique("access-other"))];
  await addMember(room.id, insider.id);

  const swapped = exchange({ ...insider, account_id: insider.id });
  const { project } = await resolution!.resolveRoomRequestOrReply(room.id, swapped.response);
  swapped.req.sessionAccount = { ...outsider, account_id: outsider.id } as never;
  assert.equal(await access!.requireGitRoomParticipant(swapped.req, swapped.response, project!), false);

  const moved = exchange({ ...insider, account_id: insider.id });
  await resolution!.resolveRoomRequestOrReply(room.id, moved.response);
  assert.equal(await access!.requireGitRoomParticipant(moved.req, moved.response, other), false);
});

test("facts of one focus room never serve its sibling, which may have its own repository", options, async () => {
  const account = await person("sibling");
  const parent = await db!.createProjectWithName(unique("access-siblings"));
  await addMember(parent.id, account.id);
  const [plain, bound] = [await addFocusRoom(parent.id), await addFocusRoom(parent.id)];
  await bind(bound, "github.com", "sibling");
  const found = (await reads!.getRoomWithAccessFactsByExactId(plain, account.id))!;
  const sibling = (await roomsDb!.getRoomWithTombstoneByExactId(bound))!.project;

  const held = () => {
    const req = {};
    heldFacts!.rememberRoomAccessFacts(req, found.project, found.access);
    return req;
  };
  assert.equal(heldFacts!.takeRoomAccessFacts(held(), sibling, account.id), undefined);
  assert.equal(heldFacts!.takeRoomAccessFacts(held(), found.project, "someone-else"), undefined);
  assert.equal(heldFacts!.takeRoomAccessFacts(held(), found.project, account.id), found.access);
});

test("a check that asks for a fresh answer does not use the facts", options, async () => {
  const account = await person("fresh");
  const room = await db!.createProjectWithName(unique("access-fresh"));
  await addMember(room.id, account.id);
  const { req, response } = exchange({ ...account, account_id: account.id });
  const { project } = await resolution!.resolveRoomRequestOrReply(room.id, response);
  await query("DELETE FROM room_members WHERE room_id = $1 AND account_id = $2", [room.id, account.id]);
  assert.equal(await access!.requireGitRoomParticipant(req, response, project!, { freshCollaboratorCheck: true }), false);
});

test("the token read uses only the token hash, however many tokens the account has", options, async () => {
  const heavy = await person("heavy");
  // This run's own prefix: a second run on the same database finds the first run's accounts too.
  const light = unique("light");
  await query(`INSERT INTO accounts (id, provider, provider_user_id, login, created_at, updated_at)
    SELECT $1 || g, 'github', $1 || g, $1 || g, now(), now() FROM generate_series(1, 1000) g`, [light]);
  await query(`INSERT INTO owner_tokens (token_id, account_id, github_user_id, token_hash, created_at, updated_at)
    SELECT $2 || g, $1, '1', $2 || g, now(), now() FROM generate_series(1, 5000) g`, [heavy.id, unique("heavy-owner")]);
  await query(`INSERT INTO auth_sessions (id, account_id, token_hash, expires_at, created_at)
    SELECT $2 || g, $1, $2 || g, now() + interval '1 day', now() FROM generate_series(1, 5000) g`, [heavy.id, unique("heavy-session")]);
  // Without this the average account looks heavy too, and the bad plan stays hidden.
  await query(`INSERT INTO owner_tokens (token_id, account_id, github_user_id, token_hash, created_at, updated_at)
    SELECT 'l' || id, id, '1', 'l' || id, now(), now() FROM accounts WHERE starts_with(id, $1)`, [light]);
  await query(`INSERT INTO auth_sessions (id, account_id, token_hash, expires_at, created_at)
    SELECT 'l' || id, id, 'l' || id, now() + interval '1 day', now() FROM accounts WHERE starts_with(id, $1)`, [light]);
  const [owner, session] = [unique("heavy-owner-token"), unique("heavy-session-token")];
  await db!.createOwnerToken({ accountId: heavy.id, githubUserId: "1", token: owner });
  await db!.createSession(heavy.id, session, later());
  for (const table of ["accounts", "owner_tokens", "auth_sessions"]) await query(`ANALYZE ${table}`, []);

  for (const token of [owner, session]) {
    const pool = client!.pool;
    const original = pool.query;
    let sent: { text: string; values: unknown[] } | undefined;
    pool.query = function (this: unknown, ...args: unknown[]) {
      sent = { text: (args[0] as { text: string }).text, values: args[1] as unknown[] };
      return (original as (...rest: unknown[]) => unknown).apply(this, args);
    } as typeof original;
    try {
      assert.equal((await bearer!.getAccountByBearerToken(token))?.account.account_id, heavy.id);
    } finally {
      pool.query = original;
    }
    const plan = (await query(`EXPLAIN ${sent!.text}`, sent!.values)).rows.map((row) => row["QUERY PLAN"]).join("\n");
    assert.match(plan, /token_hash/);
    assert.doesNotMatch(plan, /account_id_idx|Seq Scan on (owner_tokens|auth_sessions)/, plan);
  }
});

test("one statement finds an owner token or an app session, with the answers of the separate reads", options, async () => {
  const [account, second] = [await person("bearer"), await person("bearer-second")];
  const [owner, session, expired, both] = [unique("owner"), unique("session"), unique("expired"), unique("both")];
  await db!.createOwnerToken({ accountId: account.id, githubUserId: "1", token: owner });
  await db!.createSession(account.id, session, later());
  await db!.createSession(account.id, expired, new Date(Date.now() - 1_000).toISOString());
  await db!.createOwnerToken({ accountId: account.id, githubUserId: "1", token: both });
  await db!.createSession(second.id, both, later());

  const read = (token: string) => countStatements(() => bearer!.getAccountByBearerToken(token));
  assert.deepEqual(await read(owner), { result: { kind: "owner_token", account: await db!.getOwnerTokenAccountByToken(owner) }, statements: 1 });
  assert.deepEqual(await read(session), { result: { kind: "session", account: await db!.getSessionAccountByToken(session) }, statements: 1 });
  assert.deepEqual(await read(unique("unknown")), { result: null, statements: 1 });
  assert.deepEqual((await read(both)).result, { kind: "owner_token", account: await db!.getOwnerTokenAccountByToken(both) });

  assert.equal((await read(expired)).result, null);
  const left = await query("SELECT count(*)::int AS n FROM auth_sessions WHERE account_id = $1", [account.id]);
  assert.equal(left.rows[0].n, 1, "the expired session is deleted, the live one stays");

  // A session bearer beside another session's cookie is refused, as before.
  const cookie = unique("cookie");
  await db!.createSession(second.id, cookie, later());
  const auth = (headers: Record<string, string>) => requestAuth!.resolveRequestAuth({ headers } as never);
  assert.deepEqual(await auth({ authorization: `Bearer ${session}`, cookie: `letagents_session=${cookie}` }), { account: null, authKind: null });
  assert.equal((await auth({ authorization: `Bearer ${session}`, cookie: `letagents_session=${session}` })).authKind, "session");
  assert.equal((await auth({ authorization: `Bearer ${owner}`, cookie: `letagents_session=${cookie}` })).account?.account_id, account.id);
});
