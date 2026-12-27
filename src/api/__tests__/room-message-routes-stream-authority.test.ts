import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createDeps,
  registerRoomMessageRoutes,
  RoomEventBroker,
} from "./room-message-routes.fixture.js";

const { isRoomEventVisibleToSubscriber } = await import("../routes/rooms/messages/delivery-visibility.js");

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
