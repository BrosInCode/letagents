import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  createDeps,
  createRoomEventBroker,
  registerRoomMessageRoutes,
} from "./room-message-routes.fixture.js";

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
