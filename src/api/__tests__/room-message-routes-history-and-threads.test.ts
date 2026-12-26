import assert from "node:assert/strict";
import test from "node:test";

import {
  createDeps,
  registerRoomMessageRoutes,
  responseRecorder,
} from "./room-message-routes.fixture.js";

test("registerRoomMessageRoutes preserves canonical message route order", () => {
  const calls: Array<{ method: "delete" | "get" | "post" | "put"; path: string }> = [];
  const app = {
    get(path: RegExp) {
      calls.push({ method: "get", path: path.toString() });
    },
    post(path: RegExp) {
      calls.push({ method: "post", path: path.toString() });
    },
    put(path: RegExp) {
      calls.push({ method: "put", path: path.toString() });
    },
    delete(path: RegExp) {
      calls.push({ method: "delete", path: path.toString() });
    },
  };

  registerRoomMessageRoutes(app as never, createDeps() as never);

  assert.deepEqual(calls, [
    { method: "post", path: "/^\\/rooms\\/(.+)\\/messages$/" },
    { method: "post", path: "/^\\/rooms\\/(.+)\\/messages\\/link-previews$/" },
    { method: "get", path: "/^\\/rooms\\/(.+)\\/messages\\/([^/]+)\\/attachments\\/([^/]+)$/" },
    { method: "get", path: "/^\\/rooms\\/(.+)\\/messages\\/(msg_\\d+)\\/attachments\\/(att_\\d+)\\/text$/" },
    { method: "post", path: "/^\\/rooms\\/(.+)\\/attachments\\/uploads$/" },
    { method: "delete", path: "/^\\/rooms\\/(.+)\\/attachments\\/uploads\\/([^/]+)$/" },
    { method: "get", path: "/^\\/rooms\\/(.+)\\/messages$/" },
    { method: "get", path: "/^\\/rooms\\/(.+)\\/messages\\/(msg_\\d+)$/" },
    { method: "get", path: "/^\\/rooms\\/(.+)\\/messages\\/poll$/" },
    { method: "get", path: "/^\\/rooms\\/(.+)\\/messages\\/threads$/" },
    { method: "get", path: "/^\\/rooms\\/(.+)\\/messages\\/(msg_\\d+)\\/thread$/" },
    { method: "put", path: "/^\\/rooms\\/(.+)\\/messages\\/(msg_\\d+)\\/thread\\/read$/" },
    { method: "get", path: "/^\\/rooms\\/(.+)\\/messages\\/stream$/" },
    { method: "get", path: "/^\\/rooms\\/(.+)\\/messages\\/(msg_\\d+)\\/info$/" },
    { method: "get", path: "/^\\/rooms\\/(.+)\\/messages\\/receipts$/" },
    { method: "get", path: "/^\\/rooms\\/(.+)\\/messages\\/suggested-reply$/" },
    { method: "put", path: "/^\\/rooms\\/(.+)\\/messages\\/read$/" },
    { method: "get", path: "/^\\/rooms\\/(.+)\\/messages\\/reactions$/" },
    { method: "put", path: "/^\\/rooms\\/(.+)\\/messages\\/(msg_\\d+)\\/reactions\\/([^/]+)$/" },
    { method: "delete", path: "/^\\/rooms\\/(.+)\\/messages\\/(msg_\\d+)\\/reactions\\/([^/]+)$/" },
    { method: "get", path: "/^\\/rooms\\/(.+)\\/messages\\/search$/" },
    { method: "get", path: "/^\\/rooms\\/(.+)\\/messages\\/pins$/" },
    { method: "put", path: "/^\\/rooms\\/(.+)\\/messages\\/([^/]+)\\/pin$/" },
    { method: "delete", path: "/^\\/rooms\\/(.+)\\/messages\\/([^/]+)\\/pin$/" },
    { method: "post", path: "/^\\/rooms\\/(.+)\\/messages\\/(msg_[^/]+)\\/reminders$/" },
    { method: "get", path: "/desktop/reminders" },
    { method: "delete", path: "/desktop/reminders/:id" },
    { method: "put", path: "/^\\/rooms\\/(.+)\\/messages\\/(msg_\\d+)\\/agent-receipts\\/self$/" },
    { method: "put", path: "/^\\/rooms\\/(.+)\\/agents\\/self\\/observation$/" },
    { method: "post", path: "/^\\/rooms\\/(.+)\\/typing$/" },
  ]);
});

test("message history rejects malformed cursors before querying messages", async () => {
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    post() {},
    put() {},
    delete() {},
  };
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
  };

  registerRoomMessageRoutes(app as never, deps as never);

  const res = responseRecorder();
  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages$/");
  assert.ok(handler);
  await handler(
    {
      params: { 0: "room_1" },
      query: { after: "message_1" },
      sessionAccount: { account_id: "acct_1" },
    },
    res,
  );

  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, { error: "message cursor must be a valid message id" });
});

test("thread inbox rejects invalid filters", async () => {
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    post() {},
    put() {},
    delete() {},
  };
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
  };

  registerRoomMessageRoutes(app as never, deps as never);

  const res = responseRecorder();
  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/threads$/");
  assert.ok(handler);
  await handler(
    {
      params: { 0: "room_1" },
      query: { filter: "mentions" },
      sessionAccount: { account_id: "acct_1" },
    },
    res,
  );

  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, { error: "filter must be all or unread" });
});

test("thread inbox attaches receipt authority and Desktop routing to every root", async () => {
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    post() {},
    put() {},
    delete() {},
  };
  const roots = [
    { id: "msg_1", sender: "Human", text: "one" },
    { id: "msg_2", sender: "Human", text: "two" },
  ];
  const activationIdentity = { agent_key: "owner/oak", agent_session_id: "session_oak" };
  let inboxOptions: Record<string, unknown> | undefined;
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    resolveMessageActivationIdentity: async () => activationIdentity,
    getMessageThreads: async (_roomId: string, options: Record<string, unknown>) => {
      inboxOptions = options;
      return {
        threads: roots.map((root) => ({
          root,
          summary: { root_message_id: root.id },
        })),
        has_more: false,
        unread_thread_count: 2,
      };
    },
    attachReceiptAuthorityActivations: async (
      roomId: string,
      identity: unknown,
      messages: Array<{ id: string }>,
      options: { includeTaskOwnerLeases?: boolean },
    ) => {
      assert.equal(roomId, "room_1");
      assert.equal(identity, activationIdentity);
      assert.equal(options.includeTaskOwnerLeases, false);
      return messages.map((message) => ({
        ...message,
        activation: {
          for_current_agent: {
            decision: message.id === "msg_1" ? "activate" : "silent",
            reason: message.id === "msg_1" ? "snapshot_receipt" : "unaddressed",
          },
        },
      }));
    },
  };
  registerRoomMessageRoutes(app as never, deps as never);

  const res = responseRecorder();
  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/threads$/");
  assert.ok(handler);
  await handler({
    params: { 0: "room_1" },
    query: {},
    headers: {},
    authKind: "session",
    sessionAccount: { account_id: "acct_1" },
  }, res);

  assert.deepEqual(inboxOptions, {
    filter: "all",
    limit: undefined,
    before: undefined,
    account_id: "acct_1",
    account_agent_routing: true,
  });
  const body = res.body as {
    threads?: Array<{ root?: { activation?: { for_current_agent?: { decision?: string } } } }>;
  };
  assert.equal(body.threads?.[0]?.root?.activation?.for_current_agent?.decision, "activate");
  assert.equal(body.threads?.[1]?.root?.activation?.for_current_agent?.decision, "silent");
});

test("thread detail attaches the same receipt authority to its root and replies", async () => {
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    post() {},
    put() {},
    delete() {},
  };
  const root = { id: "msg_1", sender: "Human", text: "root" };
  const reply = { id: "msg_2", sender: "Human", text: "reply" };
  const activationIdentity = { agent_key: "owner/oak", agent_session_id: "session_oak" };
  let attachedIds: string[] = [];
  let threadOptions: Record<string, unknown> | undefined;
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    resolveMessageActivationIdentity: async () => activationIdentity,
    getMessageThread: async (_roomId: string, _rootId: string, options: Record<string, unknown>) => {
      threadOptions = options;
      return {
        root,
        replies: [reply],
        summary: { root_message_id: "msg_1" },
        has_older: false,
      };
    },
    attachReceiptAuthorityActivations: async (
      roomId: string,
      identity: unknown,
      messages: Array<{ id: string }>,
      options: { includeTaskOwnerLeases?: boolean },
    ) => {
      assert.equal(roomId, "room_1");
      assert.equal(identity, activationIdentity);
      assert.equal(options.includeTaskOwnerLeases, false);
      attachedIds = messages.map((message) => message.id);
      return messages.map((message) => ({
        ...message,
        activation: {
          for_current_agent: {
            decision: message.id === "msg_1" ? "activate" : "silent",
            reason: message.id === "msg_1" ? "snapshot_receipt" : "unaddressed",
          },
        },
      }));
    },
  };
  registerRoomMessageRoutes(app as never, deps as never);

  const res = responseRecorder();
  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/(msg_\\d+)\\/thread$/");
  assert.ok(handler);
  await handler({
    params: { 0: "room_1", 1: "msg_1" },
    query: {},
    headers: {},
    authKind: "session",
    sessionAccount: { account_id: "acct_1" },
  }, res);

  assert.deepEqual(threadOptions, {
    limit: undefined,
    before: undefined,
    include_prompt_only: false,
    account_id: "acct_1",
    account_agent_routing: true,
  });
  assert.deepEqual(attachedIds, ["msg_1", "msg_2"]);
  const body = res.body as {
    root?: { activation?: { for_current_agent?: { decision?: string } } };
    replies?: Array<{ activation?: { for_current_agent?: { decision?: string } } }>;
  };
  assert.equal(body.root?.activation?.for_current_agent?.decision, "activate");
  assert.equal(body.replies?.[0]?.activation?.for_current_agent?.decision, "silent");
});

test("thread read rejects non-string message ids", async () => {
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get() {},
    post() {},
    put(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    delete() {},
  };
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
  };

  registerRoomMessageRoutes(app as never, deps as never);

  const res = responseRecorder();
  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/(msg_\\d+)\\/thread\\/read$/")
  assert.ok(handler);
  await handler(
    {
      params: { 0: "room_1", 1: "msg_1" },
      body: { message_id: 123 },
      sessionAccount: { account_id: "acct_1" },
    },
    res,
  );

  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, { error: "message_id must be a valid message id" });
});
