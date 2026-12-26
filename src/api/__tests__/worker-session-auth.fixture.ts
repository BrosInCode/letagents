import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import path from "node:path";
import test from "node:test";

import { migrate } from "drizzle-orm/node-postgres/migrator";

const testDatabaseUrl = process.env.TEST_DB_URL;
export const requiresDatabase = !testDatabaseUrl;
if (testDatabaseUrl) {
  process.env.DB_URL = testDatabaseUrl;
} else {
  process.env.DB_URL ??= "postgresql://test:test@127.0.0.1:1/test";
}

const dbClientModule = testDatabaseUrl ? await import("../db/client.js") : null;
export const dbModule = testDatabaseUrl ? await import("../db.js") : null;
const schemaModule = testDatabaseUrl ? await import("../db/schema.js") : null;
const { registerRoomMessageRoutes } = await import("../routes/rooms/messages/index.js");
const { createRoomEventBroker } = await import("../server/room-event-broker.js");
const { registerRoomPresenceRoutes } = await import("../routes/rooms/presence/index.js");
const { registerRoomReasoningRoutes } = await import("../routes/rooms/reasoning.js");
const { registerRoomTaskRoutes } = await import("../routes/rooms/tasks/index.js");
const { createTaskCoordinationEnforcement } = await import("../tasks/coordination-enforcement.js");
export const { buildAgentActorLabel } = await import("../../shared/agent-identity.js");
export const { pickLocalCodename } = await import("../../shared/codenames.js");
export const { hashToken } = await import("../db/utils.js");
export const {
  AGENT_SESSION_ENDED_ADVICE,
  AGENT_SESSION_ENDED_ERROR,
  LETAGENTS_AGENT_SESSION_ID_HEADER,
  LETAGENTS_AGENT_SESSION_TOKEN_HEADER,
} = await import("../../shared/request-headers.js");

export const db = dbClientModule?.db;
export const pool = dbClientModule?.pool;
export const accounts = schemaModule?.accounts;
export const agents = schemaModule?.agents;
export const addMessage = dbModule?.addMessage;
const createProjectWithName = dbModule?.createProjectWithName;
export const createFencedRoomAgentSession = dbModule?.createFencedRoomAgentSession;
export const createRoomAgentSession = dbModule?.createRoomAgentSession;
export const createTask = dbModule?.createTask;
export const createTaskLease = dbModule?.createTaskLease;
export const endRoomAgentSession = dbModule?.endRoomAgentSession;
export const getRoomAgentDeliverySessions = dbModule?.getRoomAgentDeliverySessions;
export const markRoomAgentDeliveryConnected = dbModule?.markRoomAgentDeliveryConnected;

export const updateTask = dbModule?.updateTask;

export const migrationsFolder = path.resolve(process.cwd(), "drizzle");
export const ownerAccount = {
  id: "acct_worker_session_test",
  provider: "github",
  provider_user_id: "worker-session-test",
  login: "emmymay",
  display_name: "EmmyMay",
  avatar_url: null,
};
export const agentIdentity = {
  id: "agent_worker_session_test",
  canonical_key: "EmmyMay/owlsolar",
  name: "owlsolar",
  display_name: "OwlSolar",
  owner_account_id: ownerAccount.id,
  owner_login: ownerAccount.login,
  owner_label: "EmmyMay",
};

export type CreatedSession = {
  session_id: string;
  session_token: string;
  actor_label: string;
  agent_key: string;
  agent_instance_id: string | null;
  display_name: string;
};

type Handler = (
  req: Record<string, unknown>,
  res: ReturnType<typeof createResponseRecorder>
) => Promise<void>;

type RouteHandlers = ReturnType<typeof createRouteApp>["handlers"];

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDatabaseReady(): Promise<void> {
  if (!pool) {
    throw new Error("DB-backed worker session tests require TEST_DB_URL");
  }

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
  if (!db || !pool) {
    throw new Error("DB-backed worker session tests require TEST_DB_URL");
  }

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

function createRouteApp() {
  const handlers = {
    delete: new Map<string, Handler>(),
    get: new Map<string, Handler>(),
    patch: new Map<string, Handler>(),
    post: new Map<string, Handler>(),
    put: new Map<string, Handler>(),
  };

  const app = {
    delete(path: RegExp, handler: Handler) {
      handlers.delete.set(path.toString(), handler);
    },
    get(path: RegExp, handler: Handler) {
      handlers.get.set(path.toString(), handler);
    },
    patch(path: RegExp, handler: Handler) {
      handlers.patch.set(path.toString(), handler);
    },
    post(path: RegExp, handler: Handler) {
      handlers.post.set(path.toString(), handler);
    },
    put(path: RegExp, handler: Handler) {
      handlers.put.set(path.toString(), handler);
    },
  };

  return { app, handlers };
}

export function createResponseRecorder() {
  return {
    statusCode: 200,
    body: null as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
    redirect(code: number, location: string) {
      this.statusCode = code;
      this.body = { location };
      return this;
    },
    setHeader() {
      return this;
    },
    write() {
      return true;
    },
    end() {
      return undefined;
    },
  };
}

export function ownerTokenRequest(body: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    body,
    authKind: "owner_token",
    sessionAccount: {
      account_id: ownerAccount.id,
      login: ownerAccount.login,
      display_name: ownerAccount.display_name,
    },
    ...extra,
  };
}

export function sessionCredentials(session: CreatedSession): Record<string, string> {
  return {
    agent_session_id: session.session_id,
    agent_session_token: session.session_token,
  };
}

export function requestWithDeliveryHeaders(session: CreatedSession, extra: Record<string, unknown> = {}) {
  const headers = new Map<string, string>([
    [LETAGENTS_AGENT_SESSION_ID_HEADER.toLowerCase(), session.session_id],
    [LETAGENTS_AGENT_SESSION_TOKEN_HEADER.toLowerCase(), session.session_token],
  ]);

  return {
    query: {},
    authKind: "owner_token",
    sessionAccount: {
      account_id: ownerAccount.id,
      login: ownerAccount.login,
      display_name: ownerAccount.display_name,
    },
    get(name: string) {
      return headers.get(name.toLowerCase()) ?? "";
    },
    on() {
      return this;
    },
    off() {
      return this;
    },
    ...extra,
  };
}

export async function seedHarness() {
  if (
    !db ||
    !accounts ||
    !agents ||
    !createProjectWithName ||
    !createRoomAgentSession
  ) {
    throw new Error("DB-backed worker session tests require TEST_DB_URL");
  }

  const now = new Date().toISOString();
  await db.insert(accounts).values({
    ...ownerAccount,
    created_at: now,
    updated_at: now,
  });
  await db.insert(agents).values({
    ...agentIdentity,
    created_at: now,
    updated_at: now,
  });

  const room = await createProjectWithName("github.com/brosincode/letagents");
  const baseSessionInput = {
    room_id: room.id,
    runtime: "codex",
    agent_key: agentIdentity.canonical_key,
    agent_instance_id: "worker-session-test-instance",
    owner_account_id: ownerAccount.id,
    owner_label: agentIdentity.owner_label,
    ide_label: "Codex",
  };

  const ended = await createRoomAgentSession({
    ...baseSessionInput,
    session_kind: "worker",
    display_name: "EndedOwl",
    actor_label: buildAgentActorLabel({
      display_name: "EndedOwl",
      owner_label: agentIdentity.owner_label,
      ide_label: "Codex",
    }),
  });
  if (!endRoomAgentSession) {
    throw new Error("DB-backed worker session tests require TEST_DB_URL");
  }
  await endRoomAgentSession({
    session_id: ended.session_id,
    room_id: room.id,
    owner_account_id: ownerAccount.id,
  });

  const worker = await createRoomAgentSession({
    ...baseSessionInput,
    session_kind: "worker",
    display_name: "OwlSolar",
    actor_label: buildAgentActorLabel({
      display_name: "OwlSolar",
      owner_label: agentIdentity.owner_label,
      ide_label: "Codex",
    }),
  });
  const controller = await createRoomAgentSession({
    ...baseSessionInput,
    session_kind: "controller",
    display_name: "ControllerOwl",
    actor_label: buildAgentActorLabel({
      display_name: "ControllerOwl",
      owner_label: agentIdentity.owner_label,
      ide_label: "Codex",
    }),
  });

  return { room, worker, controller, ended };
}

export function registerRoutesForRoom(room: { id: string }, options: { realCoordination?: boolean } = {}): RouteHandlers {
  if (!addMessage) {
    throw new Error("DB-backed worker session tests require TEST_DB_URL");
  }

  const { app, handlers } = createRouteApp();
  const resolveCanonicalRoomRequestId = async () => room.id;
  const resolveRoomOrReply = async () => room;
  const requireParticipant = async () => true;
  const messageEvents = new EventEmitter();
  const taskEvents = new EventEmitter();
  const reasoningEvents = new EventEmitter();
  const roomEventBroker = createRoomEventBroker({
    messageEvents,
    taskEvents,
    reasoningEvents,
    githubRoomEvents: new EventEmitter(),
    artifactEvents: new EventEmitter(),
    rentalActivityEvents: new EventEmitter(),
    messageInfoEvents: new EventEmitter(),
  });

  registerRoomMessageRoutes(app as never, {
    roomEventBroker,
    resolveCanonicalRoomRequestId,
    resolveRoomOrReply,
    requireParticipant,
    reauthorizeGitRoomParticipant: async () => true,
    parseOptionalAgentPromptKind: () => null,
    parseOptionalReplyToMessageId: (value) => typeof value === "string" ? value.trim() || null : null,
    parseOptionalThreadRootMessageId: (value) => typeof value === "string" ? value.trim() || null : null,
    shouldIncludePromptOnlyMessages: () => false,
    emitProjectMessage: async (projectId, sender, text, options) => addMessage(projectId, sender, text, {
      source: options?.source,
      agent_prompt_kind: options?.agent_prompt_kind,
      reply_to_message_id: options?.reply_to,
      attachments: options?.attachments,
    }),
    rememberRoomParticipantFromMessage: async () => undefined,
    rememberAccountRoom: async () => undefined,
  } as never);

  registerRoomPresenceRoutes(app as never, {
    resolveCanonicalRoomRequestId,
    resolveRoomOrReply,
    requireAdmin: async () => true,
    requireParticipant,
    rememberAgentRoomParticipant: async () => undefined,
  } as never);

  registerRoomReasoningRoutes(app as never, {
    reasoningEvents,
    resolveCanonicalRoomRequestId,
    resolveRoomOrReply,
    requireParticipant,
  } as never);

  registerRoomTaskRoutes(app as never, {
    taskEvents,
    resolveCanonicalRoomRequestId,
    resolveRoomOrReply,
    requireAdmin: async () => true,
    requireParticipant,
    resolveProjectRole: async () => "participant",
    toRoomResponse: (project) => project as unknown as Record<string, unknown>,
    normalizeOptionalString: (value) => typeof value === "string" ? value.trim() || null : null,
    enforceTaskAdmissionCoordination: async () => ({ kind: "allow" }),
    isTrustedAgentCreator: async () => false,
    emitTaskLifecycleStatusMessage: async () => undefined,
    validateOwnerTokenTaskActorKey: async ({ actorKey }) => ({ actorKey, error: null }),
    getTaskById: dbModule!.getTaskById,
    getTaskOwnershipState: dbModule!.getTaskOwnershipState,
    updateTask: dbModule!.updateTask,
    enforceTaskCoordinationMutation: options.realCoordination
      // The check the server makes, against the leases the store holds.
      ? createTaskCoordinationEnforcement({
          getAgentIdentityByCanonicalKey: dbModule!.getAgentIdentityByCanonicalKey,
          createCoordinationEvent: dbModule!.createCoordinationEvent,
          getActiveTaskLocks: dbModule!.getActiveTaskLocks,
          getTasks: dbModule!.getTasks,
          getFocusRoomsForParent: async () => [],
          getActiveTaskLeases: dbModule!.getActiveTaskLeases,
          updateTaskLeaseWorkflowRefs: dbModule!.updateTaskLeaseWorkflowRefs,
          shouldRequireBoardIntent: async () => false,
          verifyBoardIntentApproval: dbModule!.verifyBoardIntentApproval,
          getActiveBoardManager: dbModule!.getActiveBoardManager,
        } as never).enforceTaskCoordinationMutation
      : async () => ({ kind: "allow" }),
    enforceFocusParentBoardWriteIsolation: async () => ({ kind: "allow" }),
    emitProjectMessage: async (projectId, sender, text) => addMessage(projectId, sender, text),
  } as never);

  return handlers;
}

export async function invoke(
  handler: Handler | undefined,
  req: Record<string, unknown>
): Promise<ReturnType<typeof createResponseRecorder>> {
  assert.ok(handler, "expected route handler to be registered");
  const res = createResponseRecorder();
  await handler(req, res);
  return res;
}

// ---------------------------------------------------------------------------
// Takeover: a name held by a session whose process is gone passes on.
// ---------------------------------------------------------------------------
export async function takeoverHarness(options: { realCoordination?: boolean } = {}) {
  if (!db || !agents || !pool || !dbModule) throw new Error("DB-backed worker session tests require TEST_DB_URL");
  const { room } = await seedHarness();
  const handlers = registerRoutesForRoom(room, options);
  const registerHandler = handlers.post.get("/^\\/rooms\\/(.+)\\/agent-sessions$/");
  const now = new Date().toISOString();
  const addIdentity = async (key: string) => {
    await db!.insert(agents!).values({
      ...agentIdentity, id: `agent_${key.replace(/[^a-z0-9]/gi, "_")}`, canonical_key: key,
      name: key.split("/")[1]!, created_at: now, updated_at: now,
    });
    return key;
  };
  const register = async (body: Record<string, unknown>, host = "host_a") => {
    const response = await invoke(
      registerHandler,
      ownerTokenRequest({
        ide_label: "Agent", session_kind: "worker", runtime: "claude-code",
        // One stored host id throughout: the file that holds it can be copied
        // between machines, so it is not what tells machines apart.
        registration_liveness: { host_id: "host_shared_file", host_kind: "macos", liveness_capability: "session_activity" },
        process_host_id: host,
        ...body,
      }, { params: { 0: room.id } }),
    );
    return { status: response.statusCode, session: response.body as CreatedSession & { code?: string } };
  };
  const set = (sessionId: string, assignments: string) => pool!.query(
    `UPDATE room_agent_sessions SET ${assignments} WHERE session_id = $1`, [sessionId],
  );
  const evidence = {
    // The process exited: its connection was seen to close this long ago.
    closed: (sessionId: string, secondsAgo: number) => set(sessionId,
      `process_seen_at = NOW() - INTERVAL '${secondsAgo} seconds', process_disconnected_at = NOW() - INTERVAL '${secondsAgo} seconds', process_connection_id = 'closed-connection', last_seen_at = NOW() - INTERVAL '${secondsAgo} seconds', agent_heard_at = NOW() - INTERVAL '${secondsAgo} seconds'`),
    // Its connection closed this long ago, but the agent has made a room call since.
    heardAfter: (sessionId: string, how: "closed" | "exited", secondsAgo: number, heardSecondsAgo: number) => set(sessionId,
      `process_seen_at = NOW() - INTERVAL '${secondsAgo} seconds', process_disconnected_at = NOW() - INTERVAL '${secondsAgo} seconds', process_connection_id = '${how === "exited" ? "exited" : "closed-connection"}', last_seen_at = NOW() - INTERVAL '${heardSecondsAgo} seconds', agent_heard_at = NOW() - INTERVAL '${heardSecondsAgo} seconds'`),
    // Alive and connected, but the agent has made no room call for this long.
    quiet: (sessionId: string, minutes: number) => set(sessionId,
      `process_seen_at = NOW(), process_disconnected_at = NULL, process_connection_id = 'open-connection', last_seen_at = NOW() - INTERVAL '${minutes} minutes', agent_heard_at = NOW() - INTERVAL '${minutes} minutes'`),
    // Nothing at all from it for this long: no connection, no activity.
    unseen: (sessionId: string, minutes: number) => set(sessionId,
      `process_seen_at = NOW() - INTERVAL '${minutes} minutes', process_disconnected_at = NULL, process_connection_id = 'open-connection', last_seen_at = NOW() - INTERVAL '${minutes} minutes', agent_heard_at = NOW() - INTERVAL '${minutes} minutes'`),
    // The process said it was exiting, this long ago.
    exited: (sessionId: string, secondsAgo: number) => set(sessionId,
      `process_seen_at = NOW() - INTERVAL '${secondsAgo} seconds', process_disconnected_at = NOW() - INTERVAL '${secondsAgo} seconds', process_connection_id = 'exited', last_seen_at = NOW() - INTERVAL '${secondsAgo} seconds', agent_heard_at = NOW() - INTERVAL '${secondsAgo} seconds'`),
    // Its connection closed this long ago and the agent has made no call
    // since. The server has: it closed the agent's delivery lease afterwards.
    closedThenBookkept: (sessionId: string, how: "closed" | "exited", secondsAgo: number) => set(sessionId,
      `process_seen_at = NOW() - INTERVAL '${secondsAgo} seconds', process_disconnected_at = NOW() - INTERVAL '${secondsAgo} seconds', process_connection_id = '${how === "exited" ? "exited" : "closed-connection"}', agent_heard_at = NOW() - INTERVAL '${secondsAgo} seconds', last_seen_at = NOW()`),
    // An older client: it never opens a process connection, and does not
    // say which machine it is on.
    none: (sessionId: string, minutes: number) => set(sessionId,
      `process_seen_at = NULL, process_disconnected_at = NULL, process_connection_id = NULL, process_host_id = NULL, last_seen_at = NOW() - INTERVAL '${minutes} minutes', agent_heard_at = NOW() - INTERVAL '${minutes} minutes'`),
  };
  const stored = async (sessionId: string) => {
    const row = (await pool!.query(
      "SELECT display_name, ended_at FROM room_agent_sessions WHERE session_id = $1", [sessionId],
    )).rows[0] as { display_name: string; ended_at: string | null };
    return { display_name: row.display_name, ended: row.ended_at !== null };
  };
  const liveNamed = async (name: string) => (await pool!.query(
    "SELECT session_id FROM room_agent_sessions WHERE room_id = $1 AND display_name = $2 AND session_kind = 'worker' AND ended_at IS NULL",
    [room.id, name],
  )).rows.map((row) => row.session_id as string);
  const worker = (letter: string) => ({ id: `worker_${letter.repeat(32)}`, token: letter.repeat(43) });
  return { room, handlers, addIdentity, register, evidence, stored, liveNamed, worker };
}

export const takeoverTest = { concurrency: false, skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false };

// ---------------------------------------------------------------------------
// What an agent had follows it: its leases, and its name without a detour.
// ---------------------------------------------------------------------------
export async function leaseHarness(h: Awaited<ReturnType<typeof takeoverHarness>>) {
  const give = async (session: CreatedSession, title: string, kind: "work" | "review" = "work", status?: "assigned") => {
    const task = await createTask!(h.room.id, title, "Human");
    if (status) {
      await updateTask!(h.room.id, task.id, { status: "accepted" });
      await updateTask!(h.room.id, task.id, { status, assignee: session.actor_label, assignee_agent_key: session.agent_key });
    }
    const lease = await createTaskLease!({ room_id: h.room.id, task_id: task.id, kind, agent_key: session.agent_key,
      agent_session_id: session.session_id, agent_instance_id: session.agent_instance_id ?? null,
      actor_label: session.actor_label, created_by: "lease_adoption_test" });
    return { task, lease };
  };
  const held = async (leaseId: string) => (await pool!.query(
    "SELECT agent_session_id, agent_key, actor_label, epoch, status FROM task_leases WHERE id = $1", [leaseId],
  )).rows[0] as { agent_session_id: string; agent_key: string; actor_label: string; epoch: number; status: string };
  const advance = (session: CreatedSession, taskId: string, status: string) => invoke(
    h.handlers.patch.get("/^\\/rooms\\/(.+)\\/tasks\\/([^/]+)$/"),
    ownerTokenRequest({ status, actor_key: session.agent_key, actor_label: session.actor_label, ...sessionCredentials(session) },
      { params: { 0: h.room.id, 1: taskId }, query: {} }));
  return { give, held, advance };
}
