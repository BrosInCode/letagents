import assert from "node:assert/strict";
import test from "node:test";

import {
  createDeps,
  registerRoomMessageRoutes,
  responseRecorder,
} from "./room-message-routes.fixture.js";

test("owner-token message writes require a registered worker session", async () => {
  let messageCreated = false;
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get() {},
    post(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    put() {},
    delete() {},
  };
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    emitProjectMessage: async () => {
      messageCreated = true;
      return { id: "msg_1", timestamp: new Date().toISOString() };
    },
    rememberRoomParticipantFromMessage: async () => undefined,
  };

  registerRoomMessageRoutes(app as never, deps as never);

  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };

  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages$/");
  assert.ok(handler);
  await handler(
    {
      params: { 0: "room_1" },
      body: { sender: "FakeAgent", text: "hello" },
      authKind: "owner_token",
      sessionAccount: { account_id: "acct_1" },
    },
    res
  );

  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.body, {
    error: "Registered worker session is required for agent write actions.",
  });
  assert.equal(messageCreated, false);
});

test("worker message writes persist server-authenticated publisher identity", async () => {
  let createdOptions: {
    publisher_agent_key?: string | null;
    publisher_agent_session_id?: string | null;
    account_id?: string | null;
  } | null = null;
  let rememberedParticipant: { sender: string; agentKey?: string | null } | null = null;
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get() {},
    post(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    put() {},
    delete() {},
  };
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    emitProjectMessage: async (
      _projectId: string,
      sender: string,
      text: string,
      options?: {
        source?: string;
        publisher_agent_key?: string | null;
        publisher_agent_session_id?: string | null;
        account_id?: string | null;
      },
    ) => {
      createdOptions = options ?? null;
      return {
        id: "msg_1",
        client_message_id: null,
        agent_identity: {
          actor_label: sender,
          agent_key: options?.publisher_agent_key || "",
          agent_session_id: options?.publisher_agent_session_id || null,
        },
        sender,
        text,
        source: options?.source,
        timestamp: new Date().toISOString(),
      };
    },
    rememberRoomParticipantFromMessage: async (input: { sender: string; agentKey?: string | null }) => {
      rememberedParticipant = { sender: input.sender, agentKey: input.agentKey };
    },
  };

  registerRoomMessageRoutes(app as never, deps as never);
  const res = responseRecorder();
  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages$/");
  assert.ok(handler);
  await handler({
    params: { 0: "room_1" },
    body: { sender: "forged", text: "hello" },
    authKind: "agent_session",
    agentSession: {
      bearer_id: "bearer_1",
      bearer_generation: 1,
      capabilities: [],
      room_id: "room_1",
      agent_session_id: "agent_session_497",
      actor_label: "MapleRidge | EmmyMay's agent | Supervisor Worker",
      agent_key: "owner/maple-ridge",
      owner_account_id: "acct_owner",
      agent_instance_id: null,
      session_kind: "worker",
      runtime: "codex",
      display_name: "MapleRidge",
      owner_label: "EmmyMay",
      ide_label: "Supervisor Worker",
      repo_branch: null,
      expires_at: "2026-07-23T20:00:00.000Z",
    },
    sessionAccount: null,
  }, res);

  assert.equal(res.statusCode, 201);
  assert.deepEqual(createdOptions && {
    publisher_agent_key: createdOptions.publisher_agent_key,
    publisher_agent_session_id: createdOptions.publisher_agent_session_id,
    account_id: createdOptions.account_id,
  }, {
    publisher_agent_key: "owner/maple-ridge",
    publisher_agent_session_id: "agent_session_497",
    account_id: "acct_owner",
  });
  assert.equal(
    (res.body as { sender?: string }).sender,
    "MapleRidge | EmmyMay's agent | Supervisor Worker",
  );
  // The participant is recorded after the acknowledgement. It must carry the
  // sender's key: a participant without one reads as somebody else's, and
  // the agent's own name is then held against it when it registers again.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(rememberedParticipant, {
    sender: "MapleRidge | EmmyMay's agent | Supervisor Worker",
    agentKey: "owner/maple-ridge",
  });
});

test("desktop app-session human messages can post as browser activity", async () => {
  let createdMessage: { sender: string; text: string; options?: { source?: string; account_id?: string | null } } | null = null;
  let rememberedSource: string | null | undefined;
  let rememberedAccountRoom:
    | { accountId: string; roomId: string; displayName?: string | null; source?: string | null }
    | null = null;
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get() {},
    post(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    put() {},
    delete() {},
  };
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    emitProjectMessage: async (_projectId: string, sender: string, text: string, options?: { source?: string; account_id?: string | null }) => {
      createdMessage = { sender, text, options };
      return {
        id: "msg_1",
        sender,
        text,
        source: options?.source,
        timestamp: new Date().toISOString(),
        account_agent_routing: {
          version: 1,
          authority: "receipts",
          recipient_agent_keys: ["owner/oak"],
          control_authorized: true,
        },
      };
    },
    rememberRoomParticipantFromMessage: async (input: { source?: string | null }) => {
      rememberedSource = input.source;
    },
    rememberAccountRoom: async (input: {
      accountId: string;
      roomId: string;
      displayName?: string | null;
      source?: string | null;
    }) => {
      rememberedAccountRoom = input;
    },
  };

  registerRoomMessageRoutes(app as never, deps as never);

  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };

  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages$/");
  assert.ok(handler);
  await handler(
    {
      params: { 0: "room_1" },
      body: { sender: "EmmyMay", text: "hello from desktop" },
      headers: {},
      authKind: "session",
      sessionAccount: { account_id: "acct_1" },
    },
    res
  );

  assert.equal(res.statusCode, 201);
  assert.deepEqual(createdMessage, {
    sender: "EmmyMay",
    text: "hello from desktop",
    options: {
      source: "browser",
      agent_prompt_kind: null,
      reply_to: null,
      thread_root_id: null,
      attachments: [],
      attachment_uploader: { account_id: "acct_1", agent_session_id: null },
      account_id: "acct_1",
      account_agent_routing: true,
    },
  });
  assert.equal(rememberedSource, "browser");
  assert.deepEqual((res.body as { account_agent_routing?: unknown }).account_agent_routing, {
    version: 1,
    authority: "receipts",
    recipient_agent_keys: ["owner/oak"],
    control_authorized: true,
  });
  assert.deepEqual(rememberedAccountRoom, {
    accountId: "acct_1",
    roomId: "room_1",
    displayName: undefined,
    source: "open_room",
  });
});

test("desktop app-session messages ignore agent-shaped display labels", async () => {
  let createdMessage: { sender: string; text: string; options?: { source?: string; account_id?: string | null } } | null = null;
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get() {},
    post(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    put() {},
    delete() {},
  };
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    emitProjectMessage: async (_projectId: string, sender: string, text: string, options?: { source?: string; account_id?: string | null }) => {
      createdMessage = { sender, text, options };
      return { id: "msg_1", sender, text, source: options?.source, timestamp: new Date().toISOString() };
    },
    rememberRoomParticipantFromMessage: async () => undefined,
  };

  registerRoomMessageRoutes(app as never, deps as never);

  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };

  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages$/");
  assert.ok(handler);
  await handler(
    {
      params: { 0: "room_1" },
      body: { sender: "BadgerMoon | EmmyMay's agent | Agent", text: "hello from desktop" },
      headers: {},
      authKind: "session",
      sessionAccount: { account_id: "acct_1" },
    },
    res
  );

  assert.equal(res.statusCode, 201);
  assert.deepEqual(createdMessage, {
    sender: "BadgerMoon | EmmyMay's agent | Agent",
    text: "hello from desktop",
    options: {
      source: "browser",
      agent_prompt_kind: null,
      reply_to: null,
      thread_root_id: null,
      attachments: [],
      attachment_uploader: { account_id: "acct_1", agent_session_id: null },
      account_id: "acct_1",
      account_agent_routing: true,
    },
  });
});

test("desktop local sync forwards client message idempotency key", async () => {
  let createdMessage: {
    sender: string;
    text: string;
    options?: { source?: string; client_message_id?: string | null; account_id?: string | null };
  } | null = null;
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get() {},
    post(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    put() {},
    delete() {},
  };
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    emitProjectMessage: async (
      _projectId: string,
      sender: string,
      text: string,
      options?: { source?: string; client_message_id?: string | null; account_id?: string | null },
    ) => {
      createdMessage = { sender, text, options };
      return { id: "msg_1", sender, text, source: options?.source, timestamp: new Date().toISOString() };
    },
    rememberRoomParticipantFromMessage: async () => undefined,
  };

  registerRoomMessageRoutes(app as never, deps as never);

  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };

  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages$/");
  assert.ok(handler);
  await handler(
    {
      params: { 0: "room_1" },
      body: {
        sender: "EmmyMay",
        text: "synced local message",
        client_message_id: "local-chat:room_1:1",
      },
      headers: {},
      authKind: "session",
      sessionAccount: { account_id: "acct_1" },
    },
    res
  );

  assert.equal(res.statusCode, 201);
  assert.deepEqual(createdMessage, {
    sender: "EmmyMay",
    text: "synced local message",
    options: {
      source: "browser",
      agent_prompt_kind: null,
      reply_to: null,
      thread_root_id: null,
      attachments: [],
      attachment_uploader: { account_id: "acct_1", agent_session_id: null },
      client_message_id: "local-chat:room_1:1",
      account_id: "acct_1",
      account_agent_routing: true,
    },
  });
});

test("desktop thread replies forward root and quoted reply targets separately", async () => {
  let createdOptions:
    | { reply_to?: string | null; thread_root_id?: string | null }
    | null = null;
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get() {},
    post(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    put() {},
    delete() {},
  };
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    emitProjectMessage: async (
      _projectId: string,
      sender: string,
      text: string,
      options?: { reply_to?: string | null; thread_root_id?: string | null },
    ) => {
      createdOptions = options ?? null;
      return { id: "msg_9", sender, text, timestamp: new Date().toISOString() };
    },
    rememberRoomParticipantFromMessage: async () => undefined,
  };

  registerRoomMessageRoutes(app as never, deps as never);

  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };

  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages$/");
  assert.ok(handler);
  await handler(
    {
      params: { 0: "room_1" },
      body: {
        sender: "EmmyMay",
        text: "quoted reply",
        reply_to: "msg_7",
        thread_root_id: "msg_1",
      },
      headers: {},
      authKind: "session",
      sessionAccount: { account_id: "acct_1" },
    },
    res,
  );

  assert.equal(res.statusCode, 201);
  assert.equal(createdOptions?.reply_to, "msg_7");
  assert.equal(createdOptions?.thread_root_id, "msg_1");
});

test("agent-shaped message writes require a registered worker session", async () => {
  let messageCreated = false;
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get() {},
    post(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    put() {},
    delete() {},
  };
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    emitProjectMessage: async () => {
      messageCreated = true;
      return { id: "msg_1", timestamp: new Date().toISOString() };
    },
    rememberRoomParticipantFromMessage: async () => undefined,
  };

  registerRoomMessageRoutes(app as never, deps as never);

  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };

  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages$/");
  assert.ok(handler);
  await handler(
    {
      params: { 0: "room_1" },
      body: {
        sender: "BadgerMoon | EmmyMay's agent | Agent",
        text: "[status] in the room and available",
      },
      authKind: null,
      sessionAccount: null,
    },
    res
  );

  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.body, {
    error: "Registered worker session is required for agent write actions.",
  });
  assert.equal(messageCreated, false);
});

test("invalid agent session credentials do not create messages", async () => {
  let messageCreated = false;
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get() {},
    post(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    put() {},
    delete() {},
  };
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    emitProjectMessage: async () => {
      messageCreated = true;
      return { id: "msg_1", timestamp: new Date().toISOString() };
    },
    rememberRoomParticipantFromMessage: async () => undefined,
  };

  registerRoomMessageRoutes(app as never, deps as never);

  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };

  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages$/");
  assert.ok(handler);
  await handler(
    {
      params: { 0: "room_1" },
      body: {
        sender: "BadgerMoon | EmmyMay's agent | Agent",
        text: "[status] in the room and available",
        agent_session_id: "agent_session_bad",
        agent_session_token: "bad-token",
      },
      authKind: null,
      sessionAccount: null,
    },
    res
  );

  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.body, {
    error: "Invalid agent session credentials.",
  });
  assert.equal(messageCreated, false);
});

for (const failure of ["participant", "account", "blocked", "persistence"] as const) {
  test(`message acknowledgement survives secondary work: ${failure}`, { timeout: 2_000 }, async (t) => {
    const errors: unknown[][] = [];
    t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });
    let handler: (req: unknown, res: unknown) => Promise<void>;
    const { registerCreateMessageRoute } = await import("../routes/rooms/messages/create-message.js");
    const calls: string[] = [];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const message = { id: "msg_1", timestamp: "2026-09-09T00:00:00.000Z" };
    registerCreateMessageRoute({ post(_path: unknown, callback: typeof handler) { handler = callback; } } as never, {
      ...createDeps(),
      resolveCanonicalRoomRequestId: async () => "room_1",
      resolveRoomOrReply: async () => ({ id: "room_1" }),
      requireParticipant: async () => true,
      emitProjectMessage: async () => {
        calls.push("save");
        if (failure === "persistence") throw new Error("database unavailable");
        return message;
      },
      rememberRoomParticipantFromMessage: async () => {
        calls.push("participant");
        if (failure === "participant") throw new Error("participant unavailable");
        if (failure === "blocked") await blocked;
      },
      rememberAccountRoom: async () => {
        calls.push("account");
        if (failure === "account") throw new Error("account unavailable");
      },
    } as never);
    const res = {
      statusCode: 200, body: undefined as unknown,
      status(code: number) { this.statusCode = code; return this; },
      json(body: unknown) { this.body = body; return this; },
    };
    try {
      await handler!({ params: { 0: "room_1" }, body: { sender: "Alice", text: "hello" },
        authKind: "session", sessionAccount: { account_id: "acct_1" } }, res);
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (failure === "persistence") {
        assert.equal(res.statusCode, 500);
        assert.deepEqual(calls, ["save"]);
      } else {
        assert.equal(res.statusCode, 201);
        assert.deepEqual(res.body, { ...message, room_id: "room_1" });
        assert.deepEqual(calls, ["save", "participant", "account"]);
        if (failure !== "blocked") assert.equal(errors.length, 1);
      }
    } finally { release(); }
  });
}
