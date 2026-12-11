import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import http from "node:http";

import express from "express";

process.env.DB_URL ??= "postgresql://test:test@127.0.0.1:1/test";
const { registerRoomMessageRoutes } = await import("../routes/rooms/messages/index.js");
const { createRoomEventBroker, RoomEventBroker } = await import("../server/room-event-broker.js");
const { isRoomEventVisibleToSubscriber } = await import("../routes/rooms/messages/delivery-visibility.js");
const { closeHttpServerIntake } = await import("../server/graceful-shutdown.js");
const { createRoomStreamEndLog } = await import("../routes/rooms/messages/stream-end-log.js");
const { replyStreamOpenDenied } = await import("../routes/rooms/messages/stream.js");
const { githubRepoAccessInvalidationEvents } = await import("../github/repo-access.js");

test("account stream overlays batch without rehydrating canonical message bodies", () => {
  const streamSource = readFileSync(
    fileURLToPath(new URL("../routes/rooms/messages/stream.ts", import.meta.url)),
    "utf8",
  );
  assert.match(streamSource, /hydrateLiveMessageForSubscriber\(/);
  assert.doesNotMatch(streamSource, /getMessageById\(/);
  assert.doesNotMatch(streamSource, /client_message_id/);
  assert.doesNotMatch(
    streamSource,
    /runStreamHydration[\s\S]*hydrateLiveMessageForSubscriber/,
    "subscriber calls must reach the shared overlay batch before any capacity gate",
  );
  const pollSource = readFileSync(
    fileURLToPath(new URL("../routes/rooms/messages/history.ts", import.meta.url)),
    "utf8",
  );
  assert.doesNotMatch(
    pollSource,
    /runPollOverlay\(\(\) => hydrateLiveMessageForSubscriber/,
    "live polls must reach the shared overlay batch before any capacity gate",
  );
});

function createDeps() {
  const unused = async () => {
    throw new Error("not invoked");
  };

  const eventSources = {
    messageEvents: new EventEmitter(),
    taskEvents: new EventEmitter(),
    githubRoomEvents: new EventEmitter(),
    reasoningEvents: new EventEmitter(),
    artifactEvents: new EventEmitter(),
    rentalActivityEvents: new EventEmitter(),
    messageInfoEvents: new EventEmitter(),
    agentWorkEvents: new EventEmitter(),
    agentApprovalEvents: new EventEmitter(),
    executionDelegationEvents: new EventEmitter(),
  };

  return {
    ...eventSources,
    roomEventBroker: createRoomEventBroker(eventSources),
    roomMessageOverlayBatcher: {
      async prepare(input: {
        message: { thread?: { root_message_id: string } | null };
        targets: Array<{ accountId: string; accountAgentRouting: boolean }>;
      }) {
        return new Map(input.targets.map((target) => [target.accountId, {
          ...(input.message.thread ? {
            thread_read: {
              last_read_message_id: null,
              unread_count: 0,
              has_unread: false,
            },
          } : {}),
          ...(target.accountAgentRouting ? {
            account_agent_routing: {
              version: 1 as const,
              authority: "receipts" as const,
              recipient_agent_keys: [],
              recipient_agent_sessions: [],
              control_authorized: false,
            },
          } : {}),
        }]));
      },
      async prepareMany(input: {
        messages: Array<{ id: string; thread?: { root_message_id: string } | null }>;
        targets: Array<{ accountId: string; accountAgentRouting: boolean }>;
      }) {
        return new Map(input.messages.map((message) => [Number(message.id.slice(4)),
          new Map(input.targets.map((target) => [target.accountId, {
            ...(message.thread ? { thread_read: {
              last_read_message_id: null, unread_count: 0, has_unread: false,
            } } : {}),
            ...(target.accountAgentRouting ? { account_agent_routing: {
              version: 1 as const, authority: "receipts" as const,
              recipient_agent_keys: [], recipient_agent_sessions: [], control_authorized: false,
            } } : {}),
          }]))]));
      },
      close() {},
    },
    getMessageStreamCheckpoint: async () => ({ checkpoint: null, cursorExists: true }),
    // No sender rerouted a message in these rooms; the default reads the database.
    lateRerouteStore: {
      claim: async () => ({ messageNumbers: [], retryAfterMs: null }), release: async () => undefined,
      handedOver: async () => undefined, load: async () => null, activate: async (_room, _identity, page) => page,
    },
    resolveRequestProjectRepoAccessRoomName: async (_req: unknown, project: { id: string }) => project.id,
    reauthorizeGitRoomParticipant: async () => true,
    resolveCanonicalRoomRequestId: unused,
    resolveRoomOrReply: unused,
    requireParticipant: unused,
    parseOptionalAgentPromptKind: () => null,
    parseOptionalReplyToMessageId: (value: unknown) => typeof value === "string" ? value.trim() || null : null,
    parseOptionalThreadRootMessageId: (value: unknown) => typeof value === "string" ? value.trim() || null : null,
    shouldIncludePromptOnlyMessages: () => false,
    emitProjectMessage: unused,
    rememberRoomParticipantFromMessage: unused,
    rememberAccountRoom: async () => undefined,
  };
}

test("room streams negotiate pointer-only resource invalidations without stranding legacy cursors", async () => {
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    post() {}, put() {}, delete() {},
  };
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
  };
  registerRoomMessageRoutes(app as never, deps as never);
  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/stream$/");
  assert.ok(handler);

  function open(query: Record<string, unknown>) {
    let closeHandler: (() => void) | null = null;
    const req = {
      params: { 0: "room_1" }, query, headers: {}, authKind: "session",
      sessionAccount: { account_id: "acct_1" },
      get() { return undefined; },
      on(event: string, callback: () => void) {
        if (event === "close") closeHandler = callback;
        return this;
      },
    };
    const res = {
      statusCode: 200, headers: new Map<string, string>(), writes: [] as string[], writableEnded: false,
      socket: { setKeepAlive() {} },
      setHeader(name: string, value: string) { this.headers.set(name, value); },
      flushHeaders() {},
      write(chunk: string) { this.writes.push(chunk); return true; },
      status(code: number) { this.statusCode = code; return this; },
      json(body: unknown) { this.writes.push(JSON.stringify(body)); return this; },
      end() { this.writableEnded = true; },
    };
    return { req, res, close: () => closeHandler?.() };
  }

  const negotiated = open({ stream_capability: "resource_invalidation_v1" });
  const legacy = open({});
  await Promise.all([
    handler(negotiated.req, negotiated.res),
    handler(legacy.req, legacy.res),
  ]);
  negotiated.res.writes.length = 0;
  legacy.res.writes.length = 0;

  deps.agentWorkEvents.emit("agent_work:invalidated", { projectId: "room_1" });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  const negotiatedOutput = negotiated.res.writes.join("");
  assert.match(negotiatedOutput, /event: resource_invalidation_v1/);
  assert.match(negotiatedOutput, /"room_id":"room_1","resource":"agent_work"/);
  assert.doesNotMatch(negotiatedOutput, /attempt|agent_key|revision|summary/);

  const legacyOutput = legacy.res.writes.join("");
  assert.doesNotMatch(legacyOutput, /resource_invalidation_v1|agent_work/);
  assert.match(legacyOutput, /event: room_sync/);
  const negotiatedCursor = negotiatedOutput.match(/id: ([^\n]+)/)?.[1];
  assert.ok(negotiatedCursor);
  assert.match(legacyOutput, new RegExp(`id: ${negotiatedCursor}`));
  assert.match(legacyOutput, new RegExp(`"event_cursor":"${negotiatedCursor}"`));
  assert.match(legacyOutput, /"gap":false/);

  negotiated.res.writes.length = 0;
  legacy.res.writes.length = 0;
  deps.agentApprovalEvents.emit("agent_approval:invalidated", { projectId: "room_1" });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  const approvalOutput = negotiated.res.writes.join("");
  assert.match(approvalOutput, /event: resource_invalidation_v1/);
  assert.match(approvalOutput, /"room_id":"room_1","resource":"agent_approval"/);
  assert.doesNotMatch(approvalOutput, /request_id|projection|decision|agent_key|revision/);

  const legacyApprovalOutput = legacy.res.writes.join("");
  assert.doesNotMatch(legacyApprovalOutput, /resource_invalidation_v1|agent_approval/);
  assert.match(legacyApprovalOutput, /event: room_sync/);
  assert.match(legacyApprovalOutput, /"gap":false/);

  negotiated.res.writes.length = 0;
  legacy.res.writes.length = 0;
  deps.executionDelegationEvents.emit("execution_delegation:invalidated", { projectId: "room_1" });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  const delegationOutput = negotiated.res.writes.join("");
  assert.match(delegationOutput, /event: resource_invalidation_v1/);
  assert.match(delegationOutput, /"room_id":"room_1","resource":"execution_delegation"/);
  assert.doesNotMatch(delegationOutput, /delegation_instance_id|agent_key|approver|revision|scope/);

  const legacyDelegationOutput = legacy.res.writes.join("");
  assert.doesNotMatch(legacyDelegationOutput, /resource_invalidation_v1|execution_delegation/);
  assert.match(legacyDelegationOutput, /event: room_sync/);
  assert.match(legacyDelegationOutput, /"gap":false/);

  negotiated.close();
  legacy.close();
  deps.roomEventBroker.close();
});

const flushAsyncEvents = () => new Promise<void>((resolve) => setImmediate(resolve));

test("prompt-only broker frames admit only same-owner durable candidates for exact hydration", async () => {
  const event = {
    kind: "message_created" as const,
    roomId: "room_1",
    message: { id: "msg_1", text: "", agent_prompt_kind: "auto" } as never,
    recipientAgentTargetSet: new Set(["acct_owner\u0000owner/target"]),
  };
  assert.equal(isRoomEventVisibleToSubscriber({
    event,
    includePromptOnly: true,
    recipientAgentIdentity: {
      owner_account_id: "acct_owner",
      agent_key: "owner/target",
      agent_session_id: "session_target",
    },
  }), true);
  assert.equal(isRoomEventVisibleToSubscriber({
    event,
    includePromptOnly: true,
    recipientAgentIdentity: {
      owner_account_id: "acct_owner",
      agent_key: "owner/other",
      agent_session_id: "session_target",
    },
  }), false);
  assert.equal(isRoomEventVisibleToSubscriber({
    event,
    includePromptOnly: true,
    recipientAgentIdentity: {
      owner_account_id: "acct_other",
      agent_key: "owner/target",
      agent_session_id: "session_target",
    },
  }), false, "the same durable key in another account cannot see the body");
  assert.equal(isRoomEventVisibleToSubscriber({
    event,
    includePromptOnly: true,
    recipientAgentIdentity: {
      owner_account_id: "acct_owner",
      agent_key: "owner/target",
      agent_session_id: "session_overlap",
    },
  }), true, "a same-owner/key generation is only admitted to fresh server-side revalidation");
  assert.equal(isRoomEventVisibleToSubscriber({
    event,
    includePromptOnly: true,
    recipientAgentIdentity: null,
  }), false);

  const broker = new RoomEventBroker({ instanceId: "recipient-isolation" });
  const intended = broker.subscribe("room_1", {
    accept: (candidate) => isRoomEventVisibleToSubscriber({
      event: candidate,
      includePromptOnly: true,
      recipientAgentIdentity: {
        owner_account_id: "acct_owner",
        agent_key: "owner/target",
        agent_session_id: "session_target",
      },
    }),
  });
  const unrelated = broker.subscribe("room_1", {
    accept: (candidate) => isRoomEventVisibleToSubscriber({
      event: candidate,
      includePromptOnly: true,
      recipientAgentIdentity: {
        owner_account_id: "acct_owner",
        agent_key: "owner/other",
        agent_session_id: "session_other",
      },
    }),
  });
  broker.publish(event);
  assert.equal((await intended.next())?.type, "event", "the intended recipient still receives the prompt");
  const unrelatedRead = unrelated.next();
  assert.equal(await Promise.race([
    unrelatedRead.then(() => true),
    new Promise<false>((resolve) => setImmediate(() => resolve(false))),
  ]), false, "an unrelated subscriber never receives or queues the prompt body");
  unrelated.close();
  assert.equal(await unrelatedRead, null);
  intended.close();
  broker.close();
});

function responseRecorder() {
  return {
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
}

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
    { method: "post", path: "/^\\/rooms\\/(.+)\\/messages\\/(msg_\\d+)\\/reroute$/" },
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

test("desktop app-session streams do not require worker delivery credentials", async () => {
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

  let closeHandler: (() => void) | null = null;
  const req = {
    params: { 0: "room_1" },
    headers: {},
    authKind: "session",
    sessionAccount: { account_id: "acct_1" },
    on(event: string, handler: () => void) {
      if (event === "close") closeHandler = handler;
      return this;
    },
  };
  const res = {
    statusCode: 200,
    headers: new Map<string, string>(),
    writes: [] as string[],
    writableEnded: false,
    socket: { setKeepAlive() {} },
    setHeader(name: string, value: string) {
      this.headers.set(name, value);
    },
    flushHeaders() {},
    write(chunk: string) {
      this.writes.push(chunk);
      return true;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.writes.push(JSON.stringify(body));
      return this;
    },
    end() {
      this.writableEnded = true;
    },
  };

  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/stream$/");
  assert.ok(handler);
  await handler(req, res);
  closeHandler?.();

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers.get("Content-Type"), "text/event-stream");
  assert.match(res.writes.join(""), /: connected/);
});

test("broker retirement closes a real SSE socket so HTTP shutdown drains", async () => {
  const app = express();
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
  };
  app.use((req, _res, next) => {
    Object.assign(req, {
      authKind: "owner_token",
      sessionAccount: { account_id: "acct_1" },
    });
    next();
  });
  registerRoomMessageRoutes(app as never, deps as never);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const response = await fetch(
    `http://127.0.0.1:${address.port}/rooms/room_1/messages/stream`,
    { headers: { "X-LetAgents-Desktop-Client": "1" } },
  );
  assert.equal(response.status, 200);

  const intakeStopped = closeHttpServerIntake(server);
  deps.roomEventBroker.close();
  const body = await response.text();
  await Promise.race([
    intakeStopped,
    new Promise<never>((_resolve, reject) => setTimeout(
      () => reject(new Error("HTTP server did not drain its broker-owned SSE connection")),
      1_000,
    )),
  ]);
  assert.match(body, /: connected/);
});

test("one canonical broker event resolves a thousand long polls without repeat history reads", async () => {
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    post() {}, put() {}, delete() {},
  };
  let historyReads = 0;
  let routingRowCalls = 0;
  let routingCalls = 0;
  const eventSources = {
    messageEvents: new EventEmitter(),
    taskEvents: new EventEmitter(),
    githubRoomEvents: new EventEmitter(),
    reasoningEvents: new EventEmitter(),
    artifactEvents: new EventEmitter(),
    rentalActivityEvents: new EventEmitter(),
    messageInfoEvents: new EventEmitter(),
  };
  const broker = createRoomEventBroker(eventSources);
  const { createRoomMessageOverlayBatcher } = await import("../server/room-message-overlays.js");
  const batcher = createRoomMessageOverlayBatcher({
    async loadRoutingRows() {
      routingRowCalls += 1;
      return [{
        number: 7,
        thread_root_number: null,
        routing_snapshot_version: 1,
        publisher_account_id: null,
        publisher_agent_key: null,
        reply_to_number: null,
        sender: "Human",
        source: "browser",
        text: "hello",
      }];
    },
    async loadAccountRoutings(_roomId, accountIds) {
      routingCalls += 1;
      return new Map(accountIds.map((accountId) => [accountId, new Map([[7, {
        version: 1 as const,
        authority: "receipts" as const,
        recipient_agent_keys: [],
        recipient_agent_sessions: [],
        control_authorized: false,
      }]])]));
    },
  });
  const deps = {
    ...createDeps(),
    ...eventSources,
    roomEventBroker: broker,
    roomMessageOverlayBatcher: batcher,
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    getMessagesAfter: async () => {
      historyReads += 1;
      return { messages: [], has_more: false };
    },
  };
  registerRoomMessageRoutes(app as never, deps as never);
  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/poll$/");
  assert.ok(handler);

  const responses = Array.from({ length: 1_000 }, () => {
    const requestEvents = new EventEmitter();
    let resolveBody!: (body: { messages: Array<{ id?: string }> }) => void;
    const body = new Promise<{ messages: Array<{ id?: string }> }>((resolve) => { resolveBody = resolve; });
    const req = {
      params: { 0: "room_1" },
      query: { after: "msg_6", timeout: "60000" },
      headers: {},
      authKind: "session",
      sessionAccount: { account_id: "acct_1" },
      get() { return undefined; },
      on: requestEvents.on.bind(requestEvents),
      off: requestEvents.off.bind(requestEvents),
    };
    const res = {
      headersSent: false,
      status() { return this; },
      json(payload: { messages: Array<{ id?: string }> }) {
        this.headersSent = true;
        resolveBody(payload);
        return this;
      },
    };
    return { request: handler(req, res), body };
  });
  await Promise.all(responses.map(({ request }) => request));
  assert.equal(historyReads, 1_000, "each new poll checks its own durable backlog once");

  eventSources.messageEvents.emit("message:created", {
    projectId: "room_1",
    message: {
      id: "msg_7", sender: "Human", text: "hello", source: "browser",
      timestamp: new Date().toISOString(), routing_snapshot_version: 1,
    },
  });
  const bodies = await Promise.all(responses.map(({ body }) => body));
  assert.equal(historyReads, 1_000, "the live broker event causes no additional history query");
  assert.equal(routingRowCalls, 1);
  assert.equal(routingCalls, 1);
  assert.ok(bodies.every((body) => body.messages[0]?.id === "msg_7"));
  broker.close();
  batcher.close();
});

test("a live event during the first backlog read never makes a person's poll skip older messages", async () => {
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    post() {}, put() {}, delete() {},
  };
  const row = (number: number) => ({
    id: `msg_${number}`, sender: "Human", text: `message ${number}`, source: "browser",
    timestamp: new Date().toISOString(), routing_snapshot_version: 1,
  });
  let reads = 0;
  let releaseFirstRead!: () => void;
  const firstReadGate = new Promise<void>((resolve) => { releaseFirstRead = resolve; });
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    // The first read began before msg_10 was written: it holds msg_5..msg_9.
    // Any later read from the same cursor also sees msg_10.
    getMessagesAfter: async () => {
      reads += 1;
      if (reads === 1) {
        await firstReadGate;
        return { messages: [5, 6, 7, 8, 9].map(row), has_more: false };
      }
      return { messages: [5, 6, 7, 8, 9, 10].map(row), has_more: false };
    },
  };
  registerRoomMessageRoutes(app as never, deps as never);
  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/poll$/");
  assert.ok(handler);

  const requestEvents = new EventEmitter();
  const bodies: Array<{ messages: Array<{ id?: string }> }> = [];
  const req = {
    params: { 0: "room_1" },
    query: { after: "msg_4", timeout: "60000" },
    headers: {},
    authKind: "session",
    sessionAccount: { account_id: "acct_1" },
    get() { return undefined; },
    on: requestEvents.on.bind(requestEvents),
    off: requestEvents.off.bind(requestEvents),
  };
  const res = {
    headersSent: false,
    status() { return this; },
    json(payload: { messages: Array<{ id?: string }> }) {
      this.headersSent = true;
      bodies.push(payload);
      return this;
    },
  };
  const request = handler(req, res);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1, "the first backlog read is in flight");

  deps.messageEvents.emit("message:created", { projectId: "room_1", message: row(10) });
  for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  releaseFirstRead();
  await request;
  for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => setImmediate(resolve));

  assert.equal(bodies.length, 1);
  const ids = bodies[0]!.messages.map((message) => message.id);
  assert.equal(ids[0], "msg_5", `the response starts right after the cursor, got ${ids.join(", ")}`);
  assert.deepEqual(ids.slice(0, 5), ["msg_5", "msg_6", "msg_7", "msg_8", "msg_9"]);
  deps.roomEventBroker.close();
});

/** A message store whose reads take a snapshot when they start and finish only when released. */
function heldReadStore() {
  const committed: number[] = [];
  const pending: Array<() => void> = [];
  let calls = 0;
  const row = (number: number) => ({
    id: `msg_${number}`, sender: "Human", text: `message ${number}`, source: "browser",
    timestamp: new Date().toISOString(), routing_snapshot_version: 1,
  });
  return {
    row,
    commit(number: number) { committed.push(number); },
    reads: () => pending.length,
    calls: () => calls,
    async getMessagesAfter(_roomId: string, after?: string) {
      calls += 1;
      const cursor = Number(after?.slice(4) ?? 0);
      const snapshot = committed.filter((number) => number > cursor).map(row);
      await new Promise<void>((resolve) => pending.push(resolve));
      return { messages: snapshot, has_more: false };
    },
    async releaseReads() {
      for (let round = 0; round < 10; round += 1) {
        while (pending.length) pending.shift()!();
        for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => setImmediate(resolve));
      }
    },
  };
}

function openPersonPoll(handler: (req: unknown, res: unknown) => Promise<void>, after: string, timeout = "1000") {
  const events = new EventEmitter();
  const startedAt = Date.now();
  let resolveBody!: (body: { messages: Array<{ id?: string }>; last_observed_message_id?: string; at: number }) => void;
  const body = new Promise<{ messages: Array<{ id?: string }>; last_observed_message_id?: string; at: number }>((resolve) => { resolveBody = resolve; });
  const req = {
    params: { 0: "room_1" }, query: { after, timeout }, headers: {},
    authKind: "session", sessionAccount: { account_id: "acct_1" }, get() { return undefined; },
    on: events.on.bind(events), off: events.off.bind(events),
  };
  const res = {
    headersSent: false,
    status() { return this; },
    json(payload: { messages: Array<{ id?: string }>; last_observed_message_id?: string }) {
      this.headersSent = true;
      resolveBody({ ...payload, at: Date.now() - startedAt });
      return this;
    },
  };
  return { request: handler(req, res), body };
}

test("a message that arrives while two polls read their backlog reaches both without waiting for the timeout", async () => {
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) { handlers.set(path.toString(), handler); },
    post() {}, put() {}, delete() {},
  };
  const store = heldReadStore();
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    getMessagesAfter: store.getMessagesAfter,
  };
  registerRoomMessageRoutes(app as never, deps as never);
  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/poll$/")!;

  // P1 reads from msg_4 and sees a routed update of msg_4 meanwhile.
  const first = openPersonPoll(handler, "msg_4");
  await new Promise((resolve) => setImmediate(resolve));
  deps.messageEvents.emit("message:routed", { projectId: "room_1", message: store.row(4) });
  // Any read this event starts begins now, before msg_5 exists.
  for (let tick = 0; tick < 10; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  // P2 opens at msg_4; msg_5 is written and announced during P2's first read.
  const second = openPersonPoll(handler, "msg_4");
  for (let tick = 0; tick < 10; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  store.commit(5);
  deps.messageEvents.emit("message:created", { projectId: "room_1", message: store.row(5) });
  for (let tick = 0; tick < 10; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  // Every read is still held: msg_5's event has reached both polls first.
  await store.releaseReads();

  const [firstBody, secondBody] = await Promise.all([first.body, second.body]);
  await Promise.all([first.request, second.request]);
  assert.deepEqual(secondBody.messages.map((message) => message.id), ["msg_5"]);
  assert.ok(secondBody.at < 500, `P2 answered after ${secondBody.at} ms`);
  assert.deepEqual(firstBody.messages.map((message) => message.id), ["msg_5"]);
  assert.ok(firstBody.at < 500, `P1 answered after ${firstBody.at} ms`);
  deps.roomEventBroker.close();
});

test("polls at one cursor that see the same event during their backlog read share one extra read", async () => {
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) { handlers.set(path.toString(), handler); },
    post() {}, put() {}, delete() {},
  };
  const store = heldReadStore();
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    getMessagesAfter: store.getMessagesAfter,
  };
  registerRoomMessageRoutes(app as never, deps as never);
  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/poll$/")!;
  const polls = Array.from({ length: 50 }, () => openPersonPoll(handler, "msg_4"));
  for (let tick = 0; tick < 10; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.calls(), 50, "each poll reads its backlog once");
  store.commit(5);
  deps.messageEvents.emit("message:created", { projectId: "room_1", message: store.row(5) });
  for (let tick = 0; tick < 10; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  await store.releaseReads();
  const bodies = await Promise.all(polls.map((poll) => poll.body));
  await Promise.all(polls.map((poll) => poll.request));
  assert.ok(bodies.every((body) => body.messages.map((message) => message.id).join() === "msg_5"));
  assert.equal(store.calls(), 51, "one shared read after the event, not one per poll");
  deps.roomEventBroker.close();
});

test("a routed update of a row at the cursor during the backlog read is still answered", async () => {
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) { handlers.set(path.toString(), handler); },
    post() {}, put() {}, delete() {},
  };
  const store = heldReadStore();
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    getMessagesAfter: store.getMessagesAfter,
  };
  registerRoomMessageRoutes(app as never, deps as never);
  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/poll$/")!;

  const poll = openPersonPoll(handler, "msg_4");
  await new Promise((resolve) => setImmediate(resolve));
  deps.messageEvents.emit("message:routed", { projectId: "room_1", message: store.row(4) });
  await store.releaseReads();
  const body = await poll.body;
  await poll.request;
  assert.deepEqual(body.messages.map((message) => message.id), ["msg_4"]);
  assert.ok(body.at < 500, `answered after ${body.at} ms`);
  deps.roomEventBroker.close();
});

test("one broker gap coalesces a thousand poll catch-ups without executor overflow", async () => {
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    post() {}, put() {}, delete() {},
  };
  let historyReads = 0;
  let releaseGap!: () => void;
  const gapGate = new Promise<void>((resolve) => { releaseGap = resolve; });
  const eventSources = {
    messageEvents: new EventEmitter(), taskEvents: new EventEmitter(),
    githubRoomEvents: new EventEmitter(), reasoningEvents: new EventEmitter(),
    artifactEvents: new EventEmitter(), rentalActivityEvents: new EventEmitter(),
    messageInfoEvents: new EventEmitter(),
  };
  const broker = createRoomEventBroker(eventSources);
  const batcher = {
    async prepare(input: { targets: Array<{ accountId: string }> }) {
      return new Map(input.targets.map((target) => [target.accountId, {
        account_agent_routing: {
          version: 1 as const,
          authority: "receipts" as const,
          recipient_agent_keys: [],
          recipient_agent_sessions: [],
          control_authorized: false,
        },
      }]));
    },
    async prepareMany(input: {
      messages: Array<{ id: string }>;
      targets: Array<{ accountId: string }>;
    }) {
      return new Map(input.messages.map((message) => [Number(message.id.slice(4)),
        new Map(input.targets.map((target) => [target.accountId, {
          account_agent_routing: {
            version: 1 as const, authority: "receipts" as const,
            recipient_agent_keys: [], recipient_agent_sessions: [], control_authorized: false,
          },
        }]))]));
    },
    close() {},
  };
  const getMessagesAfter = async () => {
    historyReads += 1;
    if (historyReads > 1_000) await gapGate;
    return historyReads <= 1_000
      ? { messages: [], has_more: false }
      : { messages: [{
          id: "msg_7", text: "", source: "system", agent_prompt_kind: "auto",
        }], has_more: false };
  };
  registerRoomMessageRoutes(app as never, {
    ...createDeps(), ...eventSources, roomEventBroker: broker,
    roomMessageOverlayBatcher: batcher,
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    shouldIncludePromptOnlyMessages: () => true,
    beginRoomAgentDelivery: async () => ({
      identity: {
        actor_label: "Agent", agent_key: "owner/agent", agent_session_id: "session_1",
        owner_account_id: "acct_1", session_kind: "worker",
      },
      checkCredential: async () => true,
      end: async () => undefined,
    }),
    getMessagesAfter,
  } as never);
  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/poll$/");
  assert.ok(handler);
  const responses = Array.from({ length: 1_000 }, () => {
    const events = new EventEmitter();
    let resolveBody!: (body: {
      messages: Array<{ id?: string }>;
      last_observed_message_id?: string | null;
    }) => void;
    const body = new Promise<{
      messages: Array<{ id?: string }>;
      last_observed_message_id?: string | null;
    }>((resolve) => { resolveBody = resolve; });
    const req = {
      params: { 0: "room_1" }, query: { after: "msg_6", timeout: "60000" },
      headers: {}, authKind: "agent_session", sessionAccount: null,
      get() { return undefined; }, on: events.on.bind(events), off: events.off.bind(events),
    };
    const res = { headersSent: false, status() { return this; }, json(payload: never) {
      this.headersSent = true; resolveBody(payload); return this;
    } };
    return { request: handler(req, res), body };
  });
  await Promise.all(responses.map(({ request }) => request));
  assert.equal(historyReads, 1_000);
  broker.markGap("room_1");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(historyReads, 1_001, "all gap waiters share one canonical durable read");
  releaseGap();
  const bodies = await Promise.all(responses.map(({ body }) => body));
  assert.ok(bodies.every((body) => (
    body.messages.length === 0 && body.last_observed_message_id === "msg_7"
  )), "silent prompt rows advance every worker cursor without exposing the body");
  broker.close();
  batcher.close();
});

test("browser app sessions hydrate account thread reads and human routing", async () => {
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    post() {}, put() {}, delete() {},
  };
  let overlayTargets: Array<{ accountId: string; accountAgentRouting: boolean }> | null = null;
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    beginRoomAgentDelivery: async () => null,
    getMessage: async () => ({ id: "msg_8", sender: "Human", text: "thread update", source: "browser", timestamp: new Date().toISOString(), routing_snapshot_version: 1, thread: { root_message_id: "msg_1", reply_count: 4 } }),
    roomMessageOverlayBatcher: {
      async prepare(input: { targets: Array<{ accountId: string; accountAgentRouting: boolean }> }) {
        overlayTargets = input.targets;
        return new Map([["acct_1", {
          account_agent_routing: { targets: [], unresolved_mentions: [] },
          thread_read: {
            last_read_message_id: "msg_6",
            unread_count: 2,
            has_unread: true,
          },
        }]]);
      },
      close() {},
    },
  };
  registerRoomMessageRoutes(app as never, deps as never);

  let closeHandler: (() => void) | null = null;
  const req = {
    params: { 0: "room_1" }, query: {}, headers: {}, authKind: "session",
    sessionAccount: { account_id: "acct_1" },
    get() { return undefined; },
    on(event: string, handler: () => void) {
      if (event === "close") closeHandler = handler;
      return this;
    },
  };
  const res = {
    statusCode: 200, headers: new Map<string, string>(), writes: [] as string[], writableEnded: false,
    socket: { setKeepAlive() {} },
    setHeader(name: string, value: string) { this.headers.set(name, value); },
    flushHeaders() {},
    write(chunk: string) { this.writes.push(chunk); return true; },
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.writes.push(JSON.stringify(body)); return this; },
    end() { this.writableEnded = true; },
  };
  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/stream$/");
  assert.ok(handler);
  await handler(req, res);
  res.writes.length = 0;
  deps.messageEvents.emit("message:created", {
    projectId: "room_1",
    message: {
      id: "msg_8", sender: "Human", text: "thread update",
      source: "browser", timestamp: new Date().toISOString(),
      thread: {
        root_message_id: "msg_1",
        reply_count: 4,
        unread_count: 4,
        has_unread: true,
        latest_reply: null,
        participants: [],
        participant_count: 0,
        participants_truncated: false,
        last_read_message_id: null,
      },
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(overlayTargets, [{ accountId: "acct_1", accountAgentRouting: true }]);
  assert.match(res.writes.join(""), /"last_read_message_id":"msg_6"/);
  closeHandler?.();
});

test("worker streams fail closed when activation authority cannot be attached", async () => {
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
    getMessageStreamCheckpoint: async () => ({ checkpoint: "msg_9", cursorExists: true }),
    beginRoomAgentDelivery: async () => ({
      identity: {
        actor_label: "Worker | Owner | Codex",
        agent_key: "owner/worker",
        agent_instance_id: "instance_1",
        agent_session_id: "session_1",
        session_kind: "worker",
        runtime: "codex",
        display_name: "Worker",
        owner_label: "Owner",
        ide_label: "Codex",
        owner_account_id: "account_1",
        repo_branch: null,
      },
      checkCredential: async () => true,
      end: async () => undefined,
    }),
    roomMessageOverlayBatcher: {
      async prepare() { throw new Error("injected activation authority failure"); },
      close() {},
    },
  };
  registerRoomMessageRoutes(app as never, deps as never);

  let closeHandler: (() => void) | null = null;
  const req = {
    params: { 0: "room_1" },
    query: {},
    authKind: "agent_session",
    get() { return undefined; },
    on(event: string, handler: () => void) {
      if (event === "close") closeHandler = handler;
      return this;
    },
  };
  const res = {
    statusCode: 200,
    headers: new Map<string, string>(),
    writes: [] as string[],
    writableEnded: false,
    socket: { setKeepAlive() {} },
    setHeader(name: string, value: string) { this.headers.set(name, value); },
    flushHeaders() {},
    write(chunk: string) { this.writes.push(chunk); return true; },
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.writes.push(JSON.stringify(body)); return this; },
    end() { this.writableEnded = true; },
  };

  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/stream$/");
  assert.ok(handler);
  await handler(req, res);
  res.writes.length = 0;
  deps.messageEvents.emit("message:created", {
    projectId: "room_1",
    message: {
      id: "msg_9",
      sender: "Human",
      text: "secret body must not escape",
      source: "browser",
      timestamp: new Date().toISOString(),
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  const output = res.writes.join("");
  assert.equal(res.writableEnded, true);
  assert.match(output, /event: room_sync/);
  assert.match(output, /"gap":true/);
  assert.doesNotMatch(output, /secret body must not escape/);
  closeHandler?.();
});

test("desktop streams close without advancing when account routing hydration returns no row", async () => {
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
  const app = {
    get(path: RegExp, handler: (req: unknown, res: unknown) => Promise<void>) {
      handlers.set(path.toString(), handler);
    },
    post() {}, put() {}, delete() {},
  };
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }),
    requireParticipant: async () => true,
    roomMessageOverlayBatcher: {
      async prepare() { return new Map(); },
      close() {},
    },
  };
  registerRoomMessageRoutes(app as never, deps as never);

  let closeHandler: (() => void) | null = null;
  const req = {
    params: { 0: "room_1" },
    query: {},
    headers: {},
    authKind: "session",
    sessionAccount: { account_id: "acct_1" },
    get() { return undefined; },
    on(event: string, handler: () => void) {
      if (event === "close") closeHandler = handler;
      return this;
    },
  };
  const res = {
    statusCode: 200,
    headers: new Map<string, string>(),
    writes: [] as string[],
    writableEnded: false,
    socket: { setKeepAlive() {} },
    setHeader(name: string, value: string) { this.headers.set(name, value); },
    flushHeaders() {},
    write(chunk: string) { this.writes.push(chunk); return true; },
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.writes.push(JSON.stringify(body)); return this; },
    end() { this.writableEnded = true; },
  };

  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/stream$/");
  assert.ok(handler);
  await handler(req, res);
  res.writes.length = 0;
  deps.messageEvents.emit("message:created", {
    projectId: "room_1",
    message: {
      id: "msg_10",
      sender: "Human",
      text: "must be retried by the durable fallback",
      source: "browser",
      timestamp: new Date().toISOString(),
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  const output = res.writes.join("");
  assert.equal(res.writableEnded, true);
  assert.match(output, /event: room_sync/);
  assert.match(output, /"gap":true/);
  assert.doesNotMatch(output, /msg_10|must be retried/);
  closeHandler?.();
});

test("room streams forward rental activity and patch frames", async () => {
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

  let closeHandler: (() => void) | null = null;
  const req = {
    params: { 0: "room_1" },
    headers: {},
    authKind: "session",
    sessionAccount: { account_id: "acct_1" },
    on(event: string, handler: () => void) {
      if (event === "close") closeHandler = handler;
      return this;
    },
  };
  const res = {
    statusCode: 200,
    headers: new Map<string, string>(),
    writes: [] as string[],
    writableEnded: false,
    socket: { setKeepAlive() {} },
    setHeader(name: string, value: string) {
      this.headers.set(name, value);
    },
    flushHeaders() {},
    write(chunk: string) {
      this.writes.push(chunk);
      return true;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.writes.push(JSON.stringify(body));
      return this;
    },
    end() {
      this.writableEnded = true;
    },
  };

  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/stream$/");
  assert.ok(handler);
  await handler(req, res);
  deps.rentalActivityEvents.emit("activity:created", {
    activity: {
      id: "rev_1",
      session_id: "rsess_1",
      room_id: "room_1",
      event_type: "patch.proposed",
      source: "patch_gate",
      verified: true,
      visibility: "rental_visible",
      payload: { patch_id: "rpatch_1" },
      created_at: new Date("2026-05-12T10:00:00.000Z"),
    },
  });
  await flushAsyncEvents();
  closeHandler?.();

  const output = res.writes.join("");
  assert.match(output, /event: rental_activity/);
  assert.match(output, /event: rental_patch/);
  assert.match(output, /"patch_id":"rpatch_1"/);
  assert.doesNotMatch(output, /event: rental_usage/);
  assert.equal(output.match(/^id: /gm)?.length, 1, "only the final derived rental frame advances the cursor");
  assert.ok(output.indexOf("event: rental_activity") < output.indexOf("id: "));
  assert.ok(output.indexOf("id: ") < output.indexOf("event: rental_patch"));
});

test("room streams forward artifact update invalidations", async () => {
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

  let closeHandler: (() => void) | null = null;
  const req = {
    params: { 0: "room_1" },
    headers: {},
    authKind: "session",
    sessionAccount: { account_id: "acct_1" },
    on(event: string, handler: () => void) {
      if (event === "close") closeHandler = handler;
      return this;
    },
  };
  const res = {
    statusCode: 200,
    headers: new Map<string, string>(),
    writes: [] as string[],
    writableEnded: false,
    socket: { setKeepAlive() {} },
    setHeader(name: string, value: string) {
      this.headers.set(name, value);
    },
    flushHeaders() {},
    write(chunk: string) {
      this.writes.push(chunk);
      return true;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.writes.push(JSON.stringify(body));
      return this;
    },
    end() {
      this.writableEnded = true;
    },
  };

  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/stream$/");
  assert.ok(handler);
  await handler(req, res);
  deps.artifactEvents.emit("artifact:updated", {
    projectId: "room_1",
    artifact: {
      identity_key: "github:branch:ref:codex/git-rooms",
    },
  });
  await flushAsyncEvents();
  closeHandler?.();

  const output = res.writes.join("");
  assert.match(output, /event: artifact_update/);
  assert.match(output, /"artifact_identity_key":"github:branch:ref:codex\/git-rooms"/);
});

test("room streams forward redacted GitHub event updates", async () => {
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

  let closeHandler: (() => void) | null = null;
  const req = {
    params: { 0: "room_1" },
    headers: {},
    authKind: "session",
    sessionAccount: { account_id: "acct_1" },
    on(event: string, handler: () => void) {
      if (event === "close") closeHandler = handler;
      return this;
    },
  };
  const res = {
    statusCode: 200,
    headers: new Map<string, string>(),
    writes: [] as string[],
    writableEnded: false,
    socket: { setKeepAlive() {} },
    setHeader(name: string, value: string) {
      this.headers.set(name, value);
    },
    flushHeaders() {},
    write(chunk: string) {
      this.writes.push(chunk);
      return true;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.writes.push(JSON.stringify(body));
      return this;
    },
    end() {
      this.writableEnded = true;
    },
  };

  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/stream$/");
  assert.ok(handler);
  await handler(req, res);
  deps.githubRoomEvents.emit("github_event:updated", {
    projectId: "room_1",
    event: {
      id: "gre_1",
      room_id: "room_1",
      delivery_id: "delivery_1",
      event_type: "pull_request",
      action: "opened",
      idempotency_key: "delivery_1:pull_request",
      semantic_id: "pull_request:42",
      github_object_id: "42",
      github_object_url: "https://github.com/BrosInCode/letagents/pull/42",
      title: "Track Git Room artifacts",
      state: "open",
      actor_login: "EmmyMay",
      provider_event_at: "2026-06-28T10:00:00.000Z",
      provider_object_updated_at: "2026-06-28T10:00:00.000Z",
      event_order_at: "2026-06-28T10:00:00.000Z",
      ref: "codex/git-rooms",
      base_ref: "main",
      head_ref: "codex/git-rooms",
      head_sha: "abc123",
      metadata: { body: "private body", draft: false },
      linked_task_id: "task_7",
      created_at: "2026-06-28T10:00:01.000Z",
    },
  });
  await flushAsyncEvents();
  closeHandler?.();

  const output = res.writes.join("");
  assert.match(output, /event: github_event/);
  assert.match(output, /"event_type":"pull_request"/);
  assert.match(output, /"room_id":"room_1"/);
  assert.match(output, /"body":null/);
  assert.match(output, /"body_redacted":true/);
  assert.doesNotMatch(output, /private body/);
});

test("room stream does NOT forward internal/provider_only/renter_only rental activity events", async () => {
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

  let closeHandler: (() => void) | null = null;
  const req = {
    params: { 0: "room_1" },
    headers: {},
    authKind: "session",
    sessionAccount: { account_id: "acct_1" },
    on(event: string, handler: () => void) {
      if (event === "close") closeHandler = handler;
      return this;
    },
  };
  const res = {
    statusCode: 200,
    headers: new Map<string, string>(),
    writes: [] as string[],
    writableEnded: false,
    socket: { setKeepAlive() {} },
    setHeader(name: string, value: string) {
      this.headers.set(name, value);
    },
    flushHeaders() {},
    write(chunk: string) {
      this.writes.push(chunk);
      return true;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.writes.push(JSON.stringify(body));
      return this;
    },
    end() {
      this.writableEnded = true;
    },
  };

  const handler = handlers.get("/^\\/rooms\\/(.+)\\/messages\\/stream$/");
  assert.ok(handler);
  await handler(req, res);

  // Emit internal event (budget.meter_stale) — should NOT appear on generic stream
  deps.rentalActivityEvents.emit("activity:created", {
    activity: {
      id: "rev_internal",
      session_id: "rsess_1",
      room_id: "room_1",
      event_type: "budget.meter_stale",
      source: "system",
      verified: true,
      visibility: "internal",
      payload: {},
      created_at: new Date("2026-05-12T10:00:00.000Z"),
    },
  });

  // Emit provider_only event (agent.note) — should NOT appear on generic stream
  deps.rentalActivityEvents.emit("activity:created", {
    activity: {
      id: "rev_provider",
      session_id: "rsess_1",
      room_id: "room_1",
      event_type: "agent.note",
      source: "agent",
      verified: false,
      visibility: "provider_only",
      payload: { note: "thinking..." },
      created_at: new Date("2026-05-12T10:01:00.000Z"),
    },
  });

  // Emit renter_only event — should NOT appear on generic stream
  deps.rentalActivityEvents.emit("activity:created", {
    activity: {
      id: "rev_renter",
      session_id: "rsess_1",
      room_id: "room_1",
      event_type: "session.silence_nudge_sent",
      source: "system",
      verified: true,
      visibility: "renter_only",
      payload: {},
      created_at: new Date("2026-05-12T10:02:00.000Z"),
    },
  });

  // Emit rental_visible event (session.started) — SHOULD appear on generic stream
  deps.rentalActivityEvents.emit("activity:created", {
    activity: {
      id: "rev_visible",
      session_id: "rsess_1",
      room_id: "room_1",
      event_type: "session.started",
      source: "system",
      verified: true,
      visibility: "rental_visible",
      payload: { session_id: "rsess_1" },
      created_at: new Date("2026-05-12T10:03:00.000Z"),
    },
  });

  await flushAsyncEvents();
  closeHandler?.();

  const output = res.writes.join("");

  // Only rental_visible event should produce frames
  assert.match(output, /event: rental_activity/, "rental_visible event should produce a rental_activity frame");
  assert.match(output, /rev_visible/, "rental_visible event payload should be present");

  // Internal, provider_only, renter_only must NOT produce any frames
  assert.doesNotMatch(output, /rev_internal/, "internal event must not leak to generic stream");
  assert.doesNotMatch(output, /rev_provider/, "provider_only event must not leak to generic stream");
  assert.doesNotMatch(output, /rev_renter/, "renter_only event must not leak to generic stream");
  assert.doesNotMatch(output, /budget\.meter_stale/, "budget.meter_stale must not produce SSE frame");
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


test("worker stream routing barrier retains frames, coalesces readers and releases without an event", async () => {
  const { waitForMessageRouting } = await import("../routes/rooms/messages/wait-for-routing.js");
  let ready = false;
  let calls = 0;
  let closed = false;
  const load = async () => {
    calls++;
    await new Promise((resolve) => setImmediate(resolve));
    return { checkpoint: ready ? "msg_3" : "msg_1", cursorExists: true };
  };
  let completed = 0;
  const frames = ["msg_2", "msg_3"].map((messageId) => waitForMessageRouting({
    roomId: "routing-stream", messageId, includePromptOnly: false, closed: () => closed, load,
  }).then((value) => { completed++; return value; }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(completed, 0);
  assert.equal(calls, 1, "concurrent worker streams share the checkpoint query");
  ready = true; // Simulate committed completion followed by a lost notification.
  assert.deepEqual(await Promise.all(frames), [true, true]);
  closed = true;
  assert.equal(await waitForMessageRouting({ roomId: "routing-stream", messageId: "msg_4", includePromptOnly: false, closed: () => closed, load }), false);
});

test("worker stream routing barrier wakes on a routed event, not on a timer", async () => {
  const { waitForMessageRouting } = await import("../routes/rooms/messages/wait-for-routing.js");
  const { messageEvents } = await import("../server/events.js");
  let ready = false;
  let calls = 0;
  const load = async () => {
    calls++;
    await new Promise((resolve) => setImmediate(resolve));
    return { checkpoint: ready ? "msg_5" : "msg_1", cursorExists: true };
  };
  const started = Date.now();
  const frame = waitForMessageRouting({
    roomId: "routing-event-room", messageId: "msg_5", includePromptOnly: false, closed: () => false, load,
    fallbackMs: 60_000,
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls, 1, "a blocked frame does not read again on a short timer");
  messageEvents.emit("message:routed", { projectId: "another-room", message: { id: "msg_9" }, recipientAgentTargets: [] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 1, "another room's event does not wake it");
  ready = true; // The routing job committed; its event follows.
  messageEvents.emit("message:routed", { projectId: "routing-event-room", message: { id: "msg_5" }, recipientAgentTargets: [] });
  assert.equal(await frame, true);
  assert.equal(calls, 2);
  assert.ok(Date.now() - started < 5_000);
});

test("worker stream routing barrier reads again when the event lands during a read", async () => {
  const { waitForMessageRouting } = await import("../routes/rooms/messages/wait-for-routing.js");
  const { messageEvents } = await import("../server/events.js");
  let calls = 0;
  const load = async () => {
    calls++;
    // The job commits and its event fires while the first read is in flight,
    // after that read took its snapshot.
    if (calls === 1) {
      messageEvents.emit("message:routed", { projectId: "routing-race-room", message: { id: "msg_2" }, recipientAgentTargets: [] });
      return { checkpoint: "msg_1", cursorExists: true };
    }
    return { checkpoint: "msg_2", cursorExists: true };
  };
  assert.equal(await waitForMessageRouting({
    roomId: "routing-race-room", messageId: "msg_2", includePromptOnly: false, closed: () => false, load,
    fallbackMs: 60_000,
  }), true);
  assert.equal(calls, 2);
});

test('typing reaches only opted-in other people; agent SSE/poll stay parked and reconnect has no replay', async () => {
  const { roomTyping } = await import('../server/room-typing.js');
  const handlers = new Map<string, Function>();
  const app = Object.fromEntries(['get', 'post', 'put', 'delete'].map(method => [method,
    (path: RegExp, handler: Function) => handlers.set(`${method}:${path}`, handler)]));
  const room = `typing-live-${Date.now()}`;
  let historyReads = 0;
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async () => room,
    resolveRoomOrReply: async (_id: string) => ({ id: room }),
    requireParticipant: async () => true,
    getMessagesAfter: async () => { historyReads++; return { messages: [], has_more: false }; },
    beginRoomAgentDelivery: async () => null,
  };
  registerRoomMessageRoutes(app as never, deps as never);
  const stream = handlers.get('get:/^\\/rooms\\/(.+)\\/messages\\/stream$/')!;
  const poll = handlers.get('get:/^\\/rooms\\/(.+)\\/messages\\/poll$/')!;
  const requests: EventEmitter[] = [];
  function open(account: string, auth = 'session', capability = true) {
    const req = Object.assign(new EventEmitter(), { params: { 0: room },
      query: capability ? { stream_capability: 'room_typing_v1' } : {}, headers: {},
      authKind: auth, sessionAccount: { account_id: account }, get() {} });
    requests.push(req);
    const res = Object.assign(new EventEmitter(), { writes: [] as string[], writableLength: 0,
      writableNeedDrain: false, writableEnded: false, headersSent: false,
      socket: { setKeepAlive() {} }, setHeader() {}, flushHeaders() {},
      status() { return this; }, json(value: unknown) { this.writes.push(JSON.stringify(value)); return this; },
      write(value: string) { this.writes.push(value); return true; }, end() { this.writableEnded = true; } });
    return { req, res };
  }
  const human = open('bea'), self = open('ada'), otherSelf = open('ada'), agent = open('agent', 'owner_token'), worker = open('worker', 'agent_session'), legacy = open('cy', 'session', false);
  const agentPoll = open('agent', 'owner_token');
  Object.assign(agentPoll.req.query, { after: 'msg_1', timeout: '60000' });
  const all = [human, self, otherSelf, agent, worker, legacy];
  try {
    for (const pair of all) { await stream(pair.req, pair.res); pair.res.writes.length = 0; }
    await poll(agentPoll.req, agentPoll.res);
    const checkpoint = deps.roomEventBroker.subscribe(room);
    const cursor = checkpoint.checkpointCursor;
    checkpoint.close();
    roomTyping.report(room, 'ada', 'Ada', { client_id: 'composer_test_live', sequence: 1, typing: true, ttl_ms: 5000 });
    await new Promise(resolve => setImmediate(resolve));
    assert.match(human.res.writes.join(''), /event: room_typing_v1/);
    assert.doesNotMatch(human.res.writes.join(''), /^id: /m);
    for (const pair of [self, otherSelf, agent, worker, legacy, agentPoll]) assert.equal(pair.res.writes.length, 0);
    assert.equal(historyReads, 1, 'typing never wakes the actual long-poll handler');
    const reconnect = open('bea');
    await stream(reconnect.req, reconnect.res);
    assert.doesNotMatch(reconnect.res.writes.join(''), /room_typing_v1/, 'no snapshot or replay');
    const after = deps.roomEventBroker.subscribe(room);
    assert.equal(after.checkpointCursor, cursor, 'no broker event or cursor');
    after.close();
    human.req.emit('close');
    const before = human.res.writes.length;
    roomTyping.report(room, 'ada', 'Ada', { client_id: 'composer_test_live', sequence: 2, typing: false, ttl_ms: 0 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(human.res.writes.length, before, 'subscription removed with connection');
  } finally {
    for (const req of requests) req.emit('close');
    deps.roomEventBroker.close();
  }
});

for (const failure of ['denied', 'throws'] as const) {
  test(`typing authorization ${failure} drops only the hint; message delivery owns stream closure`, async (context) => {
    // Stub only Date.now: the first `mock.timers.enable()` in a process makes Node queue an
    // ExperimentalWarning, which prints through console.error. If that tick runs after the
    // console.error mock below, the warning is counted as a log of this test.
    let now = Date.now();
    context.mock.method(Date, 'now', () => now);
    const { roomTyping } = await import('../server/room-typing.js');
    const handlers = new Map<string, Function>();
    const app = Object.fromEntries(['get', 'post', 'put', 'delete'].map(method => [method,
      (path: RegExp, handler: Function) => handlers.set(`${method}:${path}`, handler)]));
    const room = `typing-authorization-${failure}-${Date.now()}`;
    let failing = false;
    const deps = {
      ...createDeps(),
      resolveCanonicalRoomRequestId: async () => room,
      resolveRoomOrReply: async () => ({ id: room }),
      requireParticipant: async () => true,
      reauthorizeGitRoomParticipant: async () => {
        if (failing && failure === 'throws') throw new Error('temporary dependency failure');
        return !failing;
      },
    };
    registerRoomMessageRoutes(app as never, deps as never);
    const req = Object.assign(new EventEmitter(), { params: { 0: room },
      query: { stream_capability: 'room_typing_v1' }, headers: {}, authKind: 'session',
      sessionAccount: { account_id: 'bea' }, get() {} });
    const res = Object.assign(new EventEmitter(), { writes: [] as string[], writableLength: 0,
      writableNeedDrain: false, writableEnded: false, socket: { setKeepAlive() {} },
      setHeader() {}, flushHeaders() {}, status() { return this; }, json() { return this; },
      write(value: string) { this.writes.push(value); return true; }, end() { this.writableEnded = true; } });
    const errorLog = context.mock.method(console, 'error', () => {});
    try {
      await handlers.get('get:/^\\/rooms\\/(.+)\\/messages\\/stream$/')!(req, res);
      res.writes.length = 0;
      failing = true;
      now += 60001;
      roomTyping.report(room, 'ada', 'Ada', { client_id: 'composer_auth_test', sequence: 1, typing: true, ttl_ms: 5000 });
      await flushAsyncEvents();
      assert.equal(res.writes.length, 0, 'denied/failed hint is dropped');
      assert.equal(res.writableEnded, false, 'a hint cannot close the stream');
      assert.equal(errorLog.mock.callCount(), failure === 'throws' ? 1 : 0);
      // The next real room event still enforces the same existing authorization.
      deps.roomEventBroker.publish({ kind: 'message_info_updated', roomId: room, messageIds: null });
      await flushAsyncEvents();
      assert.equal(res.writableEnded, true, 'real event keeps its authorization behavior');
    } finally { req.emit('close'); deps.roomEventBroker.close(); }
  });
}

test("preview reads leave message SSE frames unchanged and produce no agent-visible event", async () => {
  const routes = new Map<string, Function>();
  const app = Object.fromEntries(["get", "post", "put", "delete"].map(method => [method,
    (path: RegExp, handler: Function) => routes.set(`${method}:${path}`, handler)]));
  const deps = {
    ...createDeps(), resolveCanonicalRoomRequestId: async () => "room_1",
    resolveRoomOrReply: async () => ({ id: "room_1" }), requireParticipant: async () => true,
    getMessageLinkPreviews: async () => [{ kind: "pull", number: 1, repository: "org/repo", title: "Stored", state: "open", url: "https://github.com/org/repo/pull/1" }],
  };
  registerRoomMessageRoutes(app as never, deps as never);
  let close = () => {};
  const req = { params: { 0: "room_1" }, query: {}, headers: {}, authKind: "session", sessionAccount: { account_id: "person" },
    on(event: string, handler: () => void) { if (event === "close") close = handler; return this; } };
  const res = { writes: [] as string[], writableEnded: false, socket: { setKeepAlive() {} },
    setHeader() {}, flushHeaders() {}, write(chunk: string) { this.writes.push(chunk); return true; }, end() { this.writableEnded = true; } };
  const stream = routes.get("get:/^\\/rooms\\/(.+)\\/messages\\/stream$/")!;
  const previewRead = routes.get("post:/^\\/rooms\\/(.+)\\/messages\\/link-previews$/")!;
  const agent = deps.roomEventBroker.subscribe("room_1", { kinds: new Set(["message_created"]) });
  const message = { id: "msg_1", sender: "Ada", text: "https://github.com/org/repo/pull/1", source: "browser", timestamp: "2026-10-02T00:00:00Z" };
  try {
    await stream(req, res);
    const emit = async () => { deps.messageEvents.emit("message:created", { projectId: "room_1", message }); await flushAsyncEvents(); await flushAsyncEvents(); };
    await emit(); await agent.next();
    const before = [...res.writes];
    const output = { body: null as any, json(value: any) { this.body = value; } };
    await previewRead({ ...req, body: { references: [{ kind: "pull", number: 1 }] } }, output);
    assert.equal(output.body.previews[0].title, "Stored");
    await flushAsyncEvents();
    assert.deepEqual(res.writes, before, "a preview read emits no SSE event, receipt, notification or wake source");
    assert.equal(await Promise.race([agent.next().then(() => true), flushAsyncEvents().then(() => false)]), false);
    await emit();
    const frames = res.writes.filter(frame => frame.includes('"text":'));
    assert.equal(frames.length, 2);
    assert.equal(frames[0]!.replace(/^id:.*\n/m, ""), frames[1]!.replace(/^id:.*\n/m, ""));
    assert.doesNotMatch(frames.join(""), /previews|Stored/);
  } finally { close(); agent.close(); deps.roomEventBroker.close(); }
});

/**
 * A real HTTP server around the stream route with an owner-token agent whose
 * delivery lease and broker subscriptions are counted.
 */
async function startCountedStreamServer(t: import("node:test").TestContext, input: {
  roomId: string;
  credentialValid?: () => Promise<boolean>;
  reauthorize?: () => Promise<boolean>;
  logRoomStreamEnd?: (line: { logLabel: string; roomId: string; actor: { label: string | null; accountId: string | null; kind: string }; reason: string }) => void;
  onBeginDelivery?: (disconnect: () => void) => void;
}) {
  const counts = { deliveryEnds: 0, subscriptions: 0, subscriptionCloses: 0 };
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async (roomId: string) => roomId,
    resolveRoomOrReply: async (roomId: string) => ({ id: roomId }),
    requireParticipant: async () => true,
    ...(input.reauthorize ? { reauthorizeGitRoomParticipant: input.reauthorize } : {}),
    ...(input.logRoomStreamEnd ? { logRoomStreamEnd: input.logRoomStreamEnd } : {}),
    beginRoomAgentDelivery: async (delivery: { onSessionDisconnected: () => void }) => {
      input.onBeginDelivery?.(delivery.onSessionDisconnected);
      return {
        identity: {
          actor_label: "Looping MCP",
          agent_key: "owner/looping-mcp",
          agent_instance_id: null,
          agent_session_id: null,
          session_kind: "controller",
        },
        checkCredential: input.credentialValid ?? (async () => true),
        end: async () => { counts.deliveryEnds += 1; },
      };
    },
  };
  const subscribe = deps.roomEventBroker.subscribe.bind(deps.roomEventBroker);
  deps.roomEventBroker.subscribe = ((roomId: string, options: never) => {
    counts.subscriptions += 1;
    const subscription = subscribe(roomId, options);
    const close = subscription.close.bind(subscription);
    subscription.close = () => {
      counts.subscriptionCloses += 1;
      close();
    };
    return subscription;
  }) as typeof deps.roomEventBroker.subscribe;
  const app = express();
  app.use((req, _res, next) => {
    Object.assign(req, { authKind: "owner_token", sessionAccount: { account_id: "acct_loop" } });
    next();
  });
  registerRoomMessageRoutes(app as never, deps as never);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    deps.roomEventBroker.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/rooms/${input.roomId}/messages/stream?actor_label=Looping%20MCP&actor_key=owner%2Flooping-mcp&include_prompt_only=1`;
  return { counts, url };
}

/** Waits for the cleanup that runs after the response, then a little longer to catch a second run. */
async function settleCleanup(counts: { deliveryEnds: number }): Promise<void> {
  for (let i = 0; i < 100 && counts.deliveryEnds === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 30));
}

function gate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  return { opened, release };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

for (const failure of [
  {
    name: "a delivery credential that is no longer valid",
    roomId: "room_open_credential",
    credentialValid: async () => false,
    status: 401,
    code: "STREAM_CREDENTIAL_REJECTED",
    retryAfter: null,
    reason: "first_check:credential:delivery_credential_rejected",
  },
  {
    name: "a refusal of access",
    roomId: "room_open_access",
    reauthorize: async () => false,
    status: 403,
    code: "STREAM_ACCESS_DENIED",
    retryAfter: null,
    reason: "first_check:access:authorize_denied",
  },
  {
    name: "a check that gets no answer",
    roomId: "room_open_unavailable",
    reauthorize: async () => { throw new Error("upstream timed out"); },
    status: 503,
    code: "ROOM_ACCESS_CHECK_UNAVAILABLE",
    retryAfter: "5",
    reason: "first_check:unavailable:check_threw",
  },
]) {
  test(`a first live check that fails on ${failure.name} answers ${failure.status} before any SSE byte`, async (t) => {
    t.mock.method(console, "error", () => undefined);
    const logged: Array<{ roomId: string; actor: { label: string | null; accountId: string | null; kind: string }; reason: string }> = [];
    const server = await startCountedStreamServer(t, {
      roomId: failure.roomId,
      credentialValid: failure.credentialValid,
      reauthorize: failure.reauthorize,
      logRoomStreamEnd: (line) => logged.push(line),
    });
    const response = await fetch(server.url, { headers: { Accept: "text/event-stream" } });
    const body = await response.text();
    await settleCleanup(server.counts);

    assert.equal(response.status, failure.status);
    assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
    assert.doesNotMatch(response.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.doesNotMatch(body, /: connected/);
    const json = JSON.parse(body) as { code?: string; error?: string; room_id?: string };
    assert.equal(json.code, failure.code);
    assert.equal(typeof json.error, "string");
    assert.equal(json.room_id, failure.roomId);
    assert.equal(response.headers.get("retry-after"), failure.retryAfter);
    assert.deepEqual(server.counts, { deliveryEnds: 1, subscriptions: 1, subscriptionCloses: 1 }, "cleanup ran exactly once");
    assert.deepEqual(logged.map((line) => [line.roomId, line.actor, line.reason]), [
      [failure.roomId, { label: null, accountId: "acct_loop", kind: "owner_token" }, failure.reason],
    ]);
  });
}

test("a stream refusal keeps clear of the codes that make installed clients stop the room for good", () => {
  const unavailable = {
    headers: new Map<string, string>(),
    statusCode: 200,
    body: undefined as unknown,
    setHeader(name: string, value: string) { this.headers.set(name, value); },
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.body = body; return this; },
  };
  replyStreamOpenDenied(unavailable as never, "github.com/example/repo", { kind: "unavailable", reason: "repo_access_unavailable" });
  assert.equal(unavailable.statusCode, 503);
  assert.equal(unavailable.headers.get("Retry-After"), "30");
  assert.equal((unavailable.body as { code: string }).code, "REPO_ACCESS_UNAVAILABLE");

  for (const reason of ["repo_collaborator_required", "membership_required", "unsupported_repo_provider"]) {
    const refused = responseRecorder();
    replyStreamOpenDenied(refused as never, "room_1", { kind: "access", reason });
    assert.equal(refused.statusCode, 403);
    assert.equal((refused.body as { code: string }).code, "STREAM_ACCESS_DENIED", reason);
  }
});

test("a first live check that passes opens the stream with the same first frames", async (t) => {
  const logged: string[] = [];
  const server = await startCountedStreamServer(t, {
    roomId: "room_open_allowed",
    logRoomStreamEnd: (line) => logged.push(line.reason),
  });
  const controller = new AbortController();
  const response = await fetch(server.url, { headers: { Accept: "text/event-stream" }, signal: controller.signal });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("event: room_sync")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  while (!text.endsWith("\n\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  assert.match(
    text,
    /^: connected\n\nevent: room_sync\ndata: \{"room_id":"room_open_allowed","checkpoint":null,"requested_cursor":null,"event_cursor":null,"gap":false\}\n\n$/,
  );
  assert.deepEqual(server.counts, { deliveryEnds: 0, subscriptions: 1, subscriptionCloses: 0 });

  controller.abort();
  await reader.cancel().catch(() => undefined);
  for (let i = 0; i < 50 && server.counts.deliveryEnds === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(server.counts, { deliveryEnds: 1, subscriptions: 1, subscriptionCloses: 1 });
  assert.deepEqual(logged, [], "a client that leaves is not an early end");
});

test("a looping client's refusals log once per window, then say how many were suppressed", async (t) => {
  t.mock.method(console, "error", () => undefined);
  let now = 1_000_000;
  const lines: string[] = [];
  const server = await startCountedStreamServer(t, {
    roomId: "room_open_looping",
    reauthorize: async () => false,
    logRoomStreamEnd: createRoomStreamEndLog({ now: () => now, log: (line) => lines.push(line) }),
  });
  for (let i = 0; i < 3; i += 1) {
    // A new client-chosen label on each request neither names nor keys the line.
    const response = await fetch(server.url.replace("Looping%20MCP", `Label%20${i}`));
    assert.equal(response.status, 403);
    await response.text();
    now += 1_000;
  }
  assert.deepEqual(lines, [
    '[room messages stream] ended stream early room=room_open_looping account=acct_loop actor="" kind=owner_token reason=first_check:access:authorize_denied',
  ]);
  assert.doesNotMatch(lines[0]!, /looping-mcp|Label|Bearer|cookie/i, "no client label, actor key, token or header value");

  now += 5 * 60_000;
  const response = await fetch(server.url);
  await response.text();
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /reason=first_check:access:authorize_denied \(2 more suppressed in the previous 300s\)$/);
});

test("the stream end log keeps a bounded number of windows", () => {
  let now = 0;
  const lines: string[] = [];
  const log = createRoomStreamEndLog({ now: () => now, log: (line) => lines.push(line), maxKeys: 2 });
  const actor = { label: "Agent", accountId: "acct_1", kind: "owner_token" };
  log({ logLabel: "s", roomId: "room_a", actor, reason: "r" });
  log({ logLabel: "s", roomId: "room_b", actor, reason: "r" });
  log({ logLabel: "s", roomId: "room_a", actor, reason: "r" });
  assert.equal(lines.length, 2, "room_a is still inside its window");
  log({ logLabel: "s", roomId: "room_c", actor, reason: "r" });
  log({ logLabel: "s", roomId: "room_a", actor, reason: "r" });
  assert.equal(lines.length, 4, "room_c evicted the oldest window (room_a), so room_a logs again");
  now += 1;
  log({ logLabel: "s", roomId: "room_c", actor, reason: "r" });
  assert.equal(lines.length, 4, "room_c survived: only the oldest window is dropped");
});

test("a client that leaves during a first check that then passes is cleaned up once", async (t) => {
  const check = gate();
  let checks = 0;
  const server = await startCountedStreamServer(t, {
    roomId: "room_race_client_leaves",
    reauthorize: async () => { checks += 1; await check.opened; return true; },
  });
  const request = http.get(server.url);
  request.on("error", () => undefined);
  for (let i = 0; i < 100 && checks === 0; i += 1) await pause(10);
  assert.equal(checks, 1, "the first check is in flight");
  request.destroy();
  await pause(50);
  check.release();
  await settleCleanup(server.counts);
  assert.deepEqual(server.counts, { deliveryEnds: 1, subscriptions: 1, subscriptionCloses: 1 });
});

test("an invalidation during the first check whose follow-up check refuses answers 403", async (t) => {
  const check = gate();
  let checks = 0;
  const server = await startCountedStreamServer(t, {
    roomId: "room_race_invalidated",
    reauthorize: async () => {
      checks += 1;
      if (checks === 1) {
        await check.opened;
        return true;
      }
      return false;
    },
  });
  const pending = fetch(server.url);
  for (let i = 0; i < 100 && checks === 0; i += 1) await pause(10);
  githubRepoAccessInvalidationEvents.emit("invalidate", { roomName: "room_race_invalidated" });
  check.release();
  const response = await pending;
  const body = JSON.parse(await response.text()) as { code: string };
  await settleCleanup(server.counts);
  assert.equal(response.status, 403);
  assert.equal(body.code, "STREAM_ACCESS_DENIED");
  assert.equal(checks, 2, "the invalidation forced one trailing check");
  assert.deepEqual(server.counts, { deliveryEnds: 1, subscriptions: 1, subscriptionCloses: 1 });
});

test("a delivery session that disconnects during the first check answers 401", async (t) => {
  const check = gate();
  let checks = 0;
  let disconnect!: () => void;
  const server = await startCountedStreamServer(t, {
    roomId: "room_race_session_disconnect",
    reauthorize: async () => { checks += 1; await check.opened; return true; },
    onBeginDelivery: (onDisconnect) => { disconnect = onDisconnect; },
  });
  const pending = fetch(server.url);
  for (let i = 0; i < 100 && checks === 0; i += 1) await pause(10);
  disconnect();
  check.release();
  const response = await pending;
  const body = await response.text();
  await settleCleanup(server.counts);
  assert.equal(response.status, 401);
  assert.doesNotMatch(body, /: connected/);
  assert.deepEqual(server.counts, { deliveryEnds: 1, subscriptions: 1, subscriptionCloses: 1 });
});

test("a refusal does not wait for the delivery disconnect to finish", { timeout: 5_000 }, async (t) => {
  const end = gate();
  const counts = { deliveryEnds: 0 };
  const deps = {
    ...createDeps(),
    resolveCanonicalRoomRequestId: async (roomId: string) => roomId,
    resolveRoomOrReply: async (roomId: string) => ({ id: roomId }),
    requireParticipant: async () => true,
    reauthorizeGitRoomParticipant: async () => false,
    logRoomStreamEnd: () => undefined,
    beginRoomAgentDelivery: async () => ({
      identity: { actor_label: "A", agent_key: "o/a", agent_instance_id: null, agent_session_id: null, session_kind: "controller" },
      checkCredential: async () => true,
      end: async () => { counts.deliveryEnds += 1; await end.opened; },
    }),
  };
  const app = express();
  app.use((req, _res, next) => { Object.assign(req, { authKind: "owner_token", sessionAccount: { account_id: "acct_slow" } }); next(); });
  registerRoomMessageRoutes(app as never, deps as never);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    end.release();
    deps.roomEventBroker.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const response = await fetch(`http://127.0.0.1:${address.port}/rooms/room_slow_end/messages/stream`);
  assert.equal(response.status, 403, "the refusal arrives while the disconnect is still pending");
  await response.text();
  assert.equal(counts.deliveryEnds, 1);
  end.release();
});
