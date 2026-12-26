import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";

const testDatabaseUrl = process.env.TEST_DB_URL;
const requiresDatabase = !testDatabaseUrl;
if (testDatabaseUrl) {
  process.env.DB_URL = testDatabaseUrl;
} else {
  process.env.DB_URL ??= "postgresql://test:test@127.0.0.1:1/test";
}

const dbClientModule = testDatabaseUrl ? await import("../db/client.js") : null;
const dbModule = testDatabaseUrl ? await import("../db.js") : null;
const schemaModule = testDatabaseUrl ? await import("../db/schema.js") : null;
const accountRoomModule = testDatabaseUrl ? await import("../account-room-membership.js") : null;

const db = dbClientModule?.db;
const pool = dbClientModule?.pool;
const accountRoomRecents = schemaModule?.account_room_recents;
const assignProjectAdmin = dbModule?.assignProjectAdmin;
const createFocusRoomForTask = dbModule?.createFocusRoomForTask;
const createProject = dbModule?.createProject;
const createProjectWithName = dbModule?.createProjectWithName;
const createRoomAgentSession = dbModule?.createRoomAgentSession;
const createTask = dbModule?.createTask;
const getProjectById = dbModule?.getProjectById;
const upsertAccount = dbModule?.upsertAccount;
const upsertRoomParticipant = dbModule?.upsertRoomParticipant;
const archiveAccountRoomForAccount = accountRoomModule?.archiveAccountRoomForAccount;
const deleteAccountRoomForAccount = accountRoomModule?.deleteAccountRoomForAccount;
const getAccountRoomsForAccount = accountRoomModule?.getAccountRoomsForAccount;
const updateAccountRoomPreferences = accountRoomModule?.updateAccountRoomPreferences;
const upsertAccountRoomRecent = accountRoomModule?.upsertAccountRoomRecent;

const createSession = testDatabaseUrl ? (await import("../db/auth/account-sessions.js")).createSession : undefined;

const migrationsFolder = path.resolve(process.cwd(), "drizzle");

// Every GitHub call is answered here; nothing in this file uses the network.
// By default GitHub does not know the repository, as for any made-up name.
const notFound = (): Response => new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
/** GitHub confirms a role on every (public) repository. */
const roleConfirmed = (): Response => Response.json({ private: false, owner: { login: "acct" }, permissions: { triage: true } });
let answerGitHub: () => Response = notFound;
/** Gives the account a GitHub credential, so its repo rooms can be checked. */
const signIn = (accountId: string) =>
  createSession!(accountId, `session-${accountId}`, new Date(Date.now() + 3_600_000).toISOString(), "test-token");
const realFetch = globalThis.fetch;
let githubCalls = 0;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  githubCalls += 1;
  const url = new URL(input instanceof Request ? input.url : String(input));
  assert.equal(url.hostname, "api.github.com", `unexpected network call to ${url.hostname}`);
  return answerGitHub();
}) as typeof fetch;
test.afterEach(() => { answerGitHub = notFound; });
test.after(() => { globalThis.fetch = realFetch; });

function requireTestDeps(): asserts db is NonNullable<typeof db> {
  assert.ok(db);
  assert.ok(pool);
  assert.ok(accountRoomRecents);
  assert.ok(assignProjectAdmin);
  assert.ok(createFocusRoomForTask);
  assert.ok(createProject);
  assert.ok(createProjectWithName);
  assert.ok(createRoomAgentSession);
  assert.ok(createTask);
  assert.ok(getProjectById);
  assert.ok(upsertAccount);
  assert.ok(upsertRoomParticipant);
  assert.ok(archiveAccountRoomForAccount);
  assert.ok(deleteAccountRoomForAccount);
  assert.ok(getAccountRoomsForAccount);
  assert.ok(updateAccountRoomPreferences);
  assert.ok(upsertAccountRoomRecent);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDatabaseReady(): Promise<void> {
  assert.ok(pool);
  let lastError: unknown;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      await pool.query("select 1");
      return;
    } catch (error) {
      lastError = error;
      await sleep(250);
    }
  }
  throw lastError ?? new Error("database did not become ready in time");
}

async function resetDatabase(): Promise<void> {
  assert.ok(db);
  assert.ok(pool);
  await waitForDatabaseReady();
  await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
  await pool.query("CREATE SCHEMA public");
  await migrate(db, { migrationsFolder });
}

if (!requiresDatabase) {
  test.beforeEach(async () => {
    await resetDatabase();
  });

  test.after(async () => {
    await pool?.end();
  });
}

test(
  "getAccountRoomsForAccount returns account rooms with nested focus rooms",
  { skip: requiresDatabase },
  async () => {
    requireTestDeps();

    const account = await upsertAccount({
      provider: "github",
      provider_user_id: "acct-rooms-test",
      login: "EmmyMay",
      display_name: "EmmyMay",
    });
    await signIn(account.id);
    answerGitHub = roleConfirmed;

    const adminRoom = await createProjectWithName("github.com/acct/admin-room");
    await assignProjectAdmin(adminRoom.id, account.id);
    const task = await createTask(adminRoom.id, "Build sidebar", "EmmyMay");
    const adminFocusRoom = await createFocusRoomForTask(adminRoom.id, task.id);

    const participantRoom = await createProjectWithName("github.com/acct/participant-room");
    await upsertRoomParticipant({
      room_id: participantRoom.id,
      participant_key: "human:login:emmymay",
      kind: "human",
      github_login: null,
      display_name: "EmmyMay",
      last_seen_at: "2026-05-10T10:00:00.000Z",
    });

    const agentRoom = await createProjectWithName("github.com/acct/agent-room");
    await createRoomAgentSession({
      room_id: agentRoom.id,
      session_kind: "worker",
      runtime: "codex",
      actor_label: "OwlSolar | EmmyMay's agent | Codex",
      agent_key: "EmmyMay/owlsolar",
      display_name: "OwlSolar",
      owner_account_id: account.id,
      owner_label: "EmmyMay",
      ide_label: "Codex",
    });

    const focusOnlyParent = await createProjectWithName("github.com/acct/focus-only");
    const focusOnlyTask = await createTask(focusOnlyParent.id, "Focused work", "EmmyMay");
    const focusOnlyRoom = await createFocusRoomForTask(focusOnlyParent.id, focusOnlyTask.id);
    assert.ok(focusOnlyRoom);
    await createRoomAgentSession({
      room_id: focusOnlyRoom.room.id,
      session_kind: "worker",
      runtime: "codex",
      actor_label: "OwlSolar 2 | EmmyMay's agent | Codex",
      agent_key: "EmmyMay/owlsolar",
      display_name: "OwlSolar 2",
      owner_account_id: account.id,
      owner_label: "EmmyMay",
      ide_label: "Codex",
    });

    const recentRoom = await createProjectWithName("github.com/acct/recent-room");
    await upsertAccountRoomRecent({
      accountId: account.id,
      roomId: recentRoom.id,
      displayName: "Recent Room",
      source: "open_room",
    });

    const ownedInviteRoom = await createProject();
    await assignProjectAdmin(ownedInviteRoom.id, account.id);
    await upsertAccountRoomRecent({
      accountId: account.id,
      roomId: ownedInviteRoom.id,
      displayName: ownedInviteRoom.display_name,
      source: "create_invite",
    });
    await upsertAccountRoomRecent({
      accountId: account.id,
      roomId: ownedInviteRoom.id,
      displayName: ownedInviteRoom.display_name,
      source: "join",
    });

    const archivedRoom = await createProjectWithName("github.com/acct/archived-room");
    await upsertAccountRoomRecent({
      accountId: account.id,
      roomId: archivedRoom.id,
      displayName: archivedRoom.display_name,
      source: "open_room",
    });
    await db
      .update(accountRoomRecents)
      .set({ archived: true })
      .where(and(
        eq(accountRoomRecents.account_id, account.id),
        eq(accountRoomRecents.room_id, archivedRoom.id)
      ));

    const rooms = await getAccountRoomsForAccount(account.id, {
      login: "EmmyMay",
      limit: 20,
    });
    const roomsById = new Map(rooms.map((room) => [room.room_id, room]));

    assert.equal(roomsById.get(adminRoom.id)?.role, "admin");
    assert.deepEqual(
      roomsById.get(adminRoom.id)?.focus_rooms.map((room) => room.room_id),
      [adminFocusRoom?.room.id]
    );
    assert.equal(roomsById.get(participantRoom.id)?.source, "participant");
    assert.equal(roomsById.get(agentRoom.id)?.source, "agent");
    assert.deepEqual(
      roomsById.get(focusOnlyParent.id)?.focus_rooms.map((room) => room.room_id),
      [focusOnlyRoom.room.id]
    );
    assert.equal(roomsById.get(recentRoom.id)?.display_name, "Recent Room");
    assert.equal(roomsById.get(ownedInviteRoom.id)?.source, "create_invite");
    assert.equal(roomsById.get(ownedInviteRoom.id)?.can_delete, true);
    assert.equal(roomsById.has(archivedRoom.id), false);

    const includingArchived = await getAccountRoomsForAccount(account.id, {
      login: "EmmyMay",
      includeArchived: true,
      limit: 20,
    });
    assert.equal(includingArchived.some((room) => room.room_id === archivedRoom.id), true);
  }
);

test(
  "archiveAccountRoomForAccount only archives associated rooms",
  { skip: requiresDatabase },
  async () => {
    requireTestDeps();

    const account = await upsertAccount({
      provider: "github",
      provider_user_id: "acct-archive-test",
      login: "EmmyMay",
      display_name: "EmmyMay",
    });
    await signIn(account.id);
    answerGitHub = roleConfirmed;

    const unrelatedRoom = await createProjectWithName("github.com/acct/unrelated-room");
    const rejected = await archiveAccountRoomForAccount({
      accountId: account.id,
      roomId: unrelatedRoom.id,
      login: "EmmyMay",
    });
    assert.equal(rejected, null);

    const afterRejected = await getAccountRoomsForAccount(account.id, {
      login: "EmmyMay",
      includeArchived: true,
      limit: 20,
    });
    assert.equal(afterRejected.some((room) => room.room_id === unrelatedRoom.id), false);

    const participantRoom = await createProjectWithName("github.com/acct/archive-room");
    await upsertRoomParticipant({
      room_id: participantRoom.id,
      participant_key: "human:login:emmymay",
      kind: "human",
      github_login: null,
      display_name: "EmmyMay",
      last_seen_at: "2026-05-10T10:00:00.000Z",
    });

    const archived = await archiveAccountRoomForAccount({
      accountId: account.id,
      roomId: participantRoom.id,
      login: "EmmyMay",
    });
    assert.deepEqual(archived, { room_id: participantRoom.id, archived: true, pinned: false });

    const visibleRooms = await getAccountRoomsForAccount(account.id, {
      login: "EmmyMay",
      limit: 20,
    });
    assert.equal(visibleRooms.some((room) => room.room_id === participantRoom.id), false);

    const archivedRooms = await getAccountRoomsForAccount(account.id, {
      login: "EmmyMay",
      includeArchived: true,
      limit: 20,
    });
    assert.equal(archivedRooms.some((room) => room.room_id === participantRoom.id), true);

    const focusOnlyParent = await createProjectWithName("github.com/acct/archive-focus-parent");
    const focusOnlyTask = await createTask(focusOnlyParent.id, "Focused archive", "EmmyMay");
    const focusOnlyRoom = await createFocusRoomForTask(focusOnlyParent.id, focusOnlyTask.id);
    assert.ok(focusOnlyRoom);
    const siblingTask = await createTask(focusOnlyParent.id, "Sibling focus", "SomeoneElse");
    const siblingFocusRoom = await createFocusRoomForTask(focusOnlyParent.id, siblingTask.id);
    assert.ok(siblingFocusRoom);
    await createRoomAgentSession({
      room_id: focusOnlyRoom.room.id,
      session_kind: "worker",
      runtime: "codex",
      actor_label: "FocusOnly | EmmyMay's agent | Codex",
      agent_key: "EmmyMay/focusonly",
      display_name: "FocusOnly",
      owner_account_id: account.id,
      owner_label: "EmmyMay",
      ide_label: "Codex",
    });

    const focusVisibleBeforeArchive = await getAccountRoomsForAccount(account.id, {
      login: "EmmyMay",
      limit: 20,
    });
    const focusParentBeforeArchive = focusVisibleBeforeArchive.find((room) => room.room_id === focusOnlyParent.id);
    assert.ok(focusParentBeforeArchive);
    assert.deepEqual(
      focusParentBeforeArchive.focus_rooms.map((room) => room.room_id),
      [focusOnlyRoom.room.id]
    );

    const archivedFocusParent = await archiveAccountRoomForAccount({
      accountId: account.id,
      roomId: focusOnlyParent.id,
      login: "EmmyMay",
    });
    assert.deepEqual(archivedFocusParent, { room_id: focusOnlyParent.id, archived: true, pinned: false });

    const focusVisibleAfterArchive = await getAccountRoomsForAccount(account.id, {
      login: "EmmyMay",
      limit: 20,
    });
    assert.equal(focusVisibleAfterArchive.some((room) => room.room_id === focusOnlyParent.id), false);

    const archivedFocusParents = await getAccountRoomsForAccount(account.id, {
      login: "EmmyMay",
      includeArchived: true,
      limit: 20,
    });
    const archivedFocusParentEntry = archivedFocusParents.find((room) => room.room_id === focusOnlyParent.id);
    assert.ok(archivedFocusParentEntry);
    assert.deepEqual(
      archivedFocusParentEntry.focus_rooms.map((room) => room.room_id),
      [focusOnlyRoom.room.id]
    );
  }
);

test(
  "updateAccountRoomPreferences pins and restores associated rooms",
  { skip: requiresDatabase },
  async () => {
    requireTestDeps();

    const account = await upsertAccount({
      provider: "github",
      provider_user_id: "acct-prefs-test",
      login: "EmmyMay",
      display_name: "EmmyMay",
    });

    const unrelatedRoom = await createProjectWithName("github.com/acct/prefs-unrelated");
    const rejected = await updateAccountRoomPreferences({
      accountId: account.id,
      roomId: unrelatedRoom.id,
      login: "EmmyMay",
      pinned: true,
    });
    assert.equal(rejected, null);

    const room = await createProjectWithName("github.com/acct/prefs-room");
    await assignProjectAdmin(room.id, account.id);

    const pinned = await updateAccountRoomPreferences({
      accountId: account.id,
      roomId: room.id,
      login: "EmmyMay",
      pinned: true,
    });
    assert.deepEqual(pinned, { room_id: room.id, pinned: true, archived: false });

    const archived = await updateAccountRoomPreferences({
      accountId: account.id,
      roomId: room.id,
      login: "EmmyMay",
      archived: true,
    });
    assert.deepEqual(archived, { room_id: room.id, pinned: true, archived: true });

    const restored = await updateAccountRoomPreferences({
      accountId: account.id,
      roomId: room.id,
      login: "EmmyMay",
      archived: false,
    });
    assert.deepEqual(restored, { room_id: room.id, pinned: true, archived: false });
  }
);

test(
  "deleteAccountRoomForAccount only deletes account-created invite rooms",
  { skip: requiresDatabase },
  async () => {
    requireTestDeps();

    const account = await upsertAccount({
      provider: "github",
      provider_user_id: "acct-delete-test",
      login: "EmmyMay",
      display_name: "EmmyMay",
    });

    const adminOnlyInvite = await createProject();
    await assignProjectAdmin(adminOnlyInvite.id, account.id);
    const blocked = await deleteAccountRoomForAccount({
      accountId: account.id,
      roomId: adminOnlyInvite.id,
    });
    assert.equal(blocked.deleted, false);
    assert.equal(blocked.error, "forbidden");

    const createdInvite = await createProject();
    await assignProjectAdmin(createdInvite.id, account.id);
    await upsertAccountRoomRecent({
      accountId: account.id,
      roomId: createdInvite.id,
      displayName: createdInvite.display_name,
      source: "create_invite",
    });
    await upsertAccountRoomRecent({
      accountId: account.id,
      roomId: createdInvite.id,
      displayName: createdInvite.display_name,
      source: "join",
    });

    const deleted = await deleteAccountRoomForAccount({
      accountId: account.id,
      roomId: createdInvite.id,
    });
    assert.deepEqual(deleted, {
      room_id: createdInvite.id,
      deleted: true,
      deleted_room_ids: [createdInvite.id],
      parent_room_id: null,
    });
    assert.equal(await getProjectById(createdInvite.id), undefined);
  }
);


test("parent association can archive and restore an unopened focus room without hiding its sibling", { skip: requiresDatabase }, async () => {
  requireTestDeps();
  const account = await upsertAccount!({ provider: "github", provider_user_id: "archive-focus", login: "EmmyMay", display_name: "EmmyMay" });
  await signIn(account.id);
  answerGitHub = roleConfirmed;
  const parent = await createProjectWithName!("github.com/acct/archive-focus");
  await assignProjectAdmin!(parent.id, account.id);
  const task = await createTask!(parent.id, "Archive this", "EmmyMay");
  const siblingTask = await createTask!(parent.id, "Keep this", "EmmyMay");
  const child = (await createFocusRoomForTask!(parent.id, task.id))!.room;
  const sibling = (await createFocusRoomForTask!(parent.id, siblingTask.id))!.room;
  const archived = await updateAccountRoomPreferences!({ accountId: account.id, roomId: child.id, archived: true });
  assert.equal(archived?.archived, true);
  const visible = await getAccountRoomsForAccount!(account.id, { login: "EmmyMay" });
  assert.deepEqual(visible.find(room => room.room_id === parent.id)?.focus_rooms.map(room => room.room_id), [sibling.id]);
  const all = await getAccountRoomsForAccount!(account.id, { login: "EmmyMay", includeArchived: true });
  assert.equal(all.find(room => room.room_id === parent.id)?.focus_rooms.find(room => room.room_id === child.id)?.archived, true);
  await updateAccountRoomPreferences!({ accountId: account.id, roomId: child.id, archived: false });
  const restored = await getAccountRoomsForAccount!(account.id, { login: "EmmyMay" });
  assert.equal(restored.find(room => room.room_id === parent.id)?.focus_rooms.length, 2);
});

test("a repo room stays in the list when GitHub gives no answer, and leaves it when GitHub refuses", { skip: requiresDatabase }, async () => {
  requireTestDeps();
  const signedIn = await upsertAccount!({ provider: "github", provider_user_id: "acct-net", login: "EmmyMay", display_name: "EmmyMay" });
  await signIn(signedIn.id);
  const noCredential = await upsertAccount!({ provider: "github", provider_user_id: "acct-net-2", login: "Other", display_name: "Other" });
  const listedWhen = async (name: string, answer: () => Response) => {
    const listed: boolean[] = [];
    for (const account of [signedIn, noCredential]) {
      // A new room each time: nothing about it is remembered from an earlier answer.
      const room = await createProjectWithName!(`github.com/acct/${name}-${account.login!.toLowerCase()}`);
      await upsertAccountRoomRecent!({ accountId: account.id, roomId: room.id, displayName: room.display_name, source: "open_room" });
      answerGitHub = answer;
      const rooms = await getAccountRoomsForAccount!(account.id, { login: account.login });
      listed.push(rooms.some((entry) => entry.room_id === room.id));
    }
    return { signedIn: listed[0], noCredential: listed[1] };
  };

  const kept = { signedIn: true, noCredential: true };
  assert.deepEqual(await listedWhen("down", () => new Response("unavailable", { status: 503 })), kept, "HTTP 503");
  assert.deepEqual(await listedWhen("offline", () => { throw new TypeError("fetch failed"); }), kept, "the connection failed");
  assert.deepEqual(await listedWhen("timeout", () => { throw new DOMException("timed out", "TimeoutError"); }), kept, "the request timed out");
  assert.equal((await listedWhen("refused", notFound)).signedIn, false, "a 404 to the person's own token is a refusal");
});

test("an undecided repo room shows only its entry; the rest comes back when GitHub confirms, and the entry goes when it refuses", { skip: requiresDatabase }, async () => {
  requireTestDeps();
  const { clearGitHubRepoAccessCacheForRoom } = await import("../github/repo-access.js");
  const person = await upsertAccount!({ provider: "github", provider_user_id: "acct-undecided", login: "EmmyMay", display_name: "EmmyMay" });
  await signIn(person.id);
  const room = await createProjectWithName!("github.com/acct/undecided");
  await upsertAccountRoomRecent!({ accountId: person.id, roomId: room.id, displayName: room.display_name, source: "open_room" });
  const task = await createTask!(room.id, "Secret plan", "EmmyMay");
  const focus = (await createFocusRoomForTask!(room.id, task.id))!.room;
  await dbModule!.addMessage(room.id, "someone", "hello");
  await dbModule!.addMessage(focus.id, "someone", "in the focus room");
  const other = await createProject!();
  await assignProjectAdmin!(other.id, person.id);
  await dbModule!.addMessage(other.id, "someone", "not a repo room");

  const shown = async (answer: () => Response, remembered = false) => {
    // Without this the "yes" of an earlier step would answer for 30 minutes.
    if (!remembered) clearGitHubRepoAccessCacheForRoom(room.id);
    answerGitHub = answer;
    const rooms = await getAccountRoomsForAccount!(person.id, { login: person.login });
    assert.ok(rooms.find((entry) => entry.room_id === other.id)?.latest_message_id, "a room without a repository is never affected");
    const entry = rooms.find((candidate) => candidate.room_id === room.id);
    return entry ? {
      name: entry.display_name,
      focus: entry.focus_rooms.map((child) => child.room_id),
      latest: [Boolean(entry.latest_message_id), Boolean(entry.latest_message_at)],
      unconfirmed: "access_unconfirmed" in entry,
    } : null;
  };
  const full = { name: room.display_name, focus: [focus.id], latest: [true, true], unconfirmed: false };
  const entryOnly = { name: room.display_name, focus: [], latest: [false, false], unconfirmed: true };
  const outages = {
    "HTTP 503": () => new Response("unavailable", { status: 503 }),
    "connection failed": () => { throw new TypeError("fetch failed"); },
    timeout: () => { throw new DOMException("timed out", "TimeoutError"); },
  };
  assert.deepEqual(await shown(roleConfirmed), full);
  for (const [name, outage] of Object.entries(outages)) {
    assert.deepEqual(await shown(outage, true), full, `${name}: a remembered "yes" loses nothing`);
    assert.deepEqual(await shown(outage), entryOnly, name);
    assert.deepEqual(await shown(roleConfirmed), full, `${name}: everything is back`);
  }
  // A former member sees the same entry during the outage, and nothing after it.
  assert.deepEqual(await shown(outages["HTTP 503"]), entryOnly);
  assert.equal(await shown(notFound), null);
});

test("an account with no GitHub credential gets the bare entry without one GitHub call, and is told what is missing", { skip: requiresDatabase }, async () => {
  requireTestDeps();
  const person = await upsertAccount!({ provider: "github", provider_user_id: "acct-no-credential", login: "EmmyMay", display_name: "EmmyMay" });
  const room = await createProjectWithName!("github.com/acct/no-credential");
  const unsupported = await createProjectWithName!("gitlab.com/acct/no-credential");
  for (const { id, display_name } of [room, unsupported]) {
    await upsertAccountRoomRecent!({ accountId: person.id, roomId: id, displayName: display_name, source: "open_room" });
  }
  const marks = async () => {
    githubCalls = 0;
    const rooms = await getAccountRoomsForAccount!(person.id, { login: person.login });
    return rooms.map((entry) => [entry.room_id, entry.access_unconfirmed, entry.access_needs_credential]);
  };
  assert.deepEqual(await marks(), [[room.id, true, true]]);
  assert.equal(githubCalls, 0);
  // Signed in again: now GitHub decides, and an outage is only an outage.
  await signIn(person.id);
  answerGitHub = () => new Response("unavailable", { status: 503 });
  assert.deepEqual(await marks(), [[room.id, true, undefined]]);
  assert.ok(githubCalls > 0);
  answerGitHub = roleConfirmed;
  const { clearGitHubRepoAccessCacheForRoom } = await import("../github/repo-access.js");
  clearGitHubRepoAccessCacheForRoom(room.id);
  assert.deepEqual(await marks(), [[room.id, undefined, undefined]]);
});
