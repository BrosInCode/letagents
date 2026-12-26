import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  createDeps,
  flushAsyncEvents,
  registerRoomMessageRoutes,
} from "./room-message-routes.fixture.js";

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
