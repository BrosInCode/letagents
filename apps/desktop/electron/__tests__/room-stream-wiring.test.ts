import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test, { mock } from "node:test";

import { createElectronTestEnv } from "./harness.js";
import type { DesktopRoomStreamEvent, DesktopTaskSummary } from "../ipc-types.js";

// How the parts of the room stream work together: the order of requests,
// events and cursor moves, and that every timer, request and listener is given
// back. Time is a clock the test moves, and every request waits until the test
// answers it, so each test can stop or switch the room at an exact moment.

const env = createElectronTestEnv({ prefix: "room-stream-wiring-",
  paths: ["state", "chatStorage", "localChatDb", "localProfile"] });
env.resetState({});

const realSetImmediate = globalThis.setImmediate;
/** Lets every answered request and every promise behind it finish. */
async function settle(turns = 25): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await new Promise<void>((resolve) => { realSetImmediate(resolve); });
}

type Timer = { at: number; ms: number; run: () => void };
const clock = {
  now: Date.now(),
  timers: new Map<object, Timer>(),
  /** The waits still pending, shortest first. */
  pending: () => [...clock.timers.values()].map((timer) => timer.ms).sort((a, b) => a - b),
  async advance(ms: number): Promise<void> {
    const end = clock.now + ms;
    for (;;) {
      const next = [...clock.timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      clock.timers.delete(next[0]);
      clock.now = Math.max(clock.now, next[1].at);
      next[1].run();
      await settle();
    }
    clock.now = end;
  },
};
const realTimers = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now };

const emitted: DesktopRoomStreamEvent[] = [];
/** Called for each event as it leaves main. */
let onEmit: ((event: DesktopRoomStreamEvent) => void) | null = null;
mock.module("../main/window.js", { namedExports: {
  emitToMainWindow: (channel: string, payload: unknown) => {
    if (channel !== "desktop:room:stream-event") return;
    emitted.push(payload as DesktopRoomStreamEvent);
    onEmit?.(payload as DesktopRoomStreamEvent);
  },
  getMainWindow: () => null,
  hasOpenWindows: () => false,
  focusMainWindow: () => {},
  createWindow: () => {},
} });

const auth = { token: null as string | null, held: null as Promise<void> | null };
const realAuth = await import("../main/auth.js");
mock.module("../main/auth.js", { namedExports: {
  ...realAuth,
  readStoredAuth: async () => {
    if (auth.held) await auth.held;
    return { token: auth.token, account: null };
  },
} });

type Storage = { effectiveMode: "cloud" | "local" };
let storageFor: (room: string) => Promise<Storage> | Storage = () => ({ effectiveMode: "cloud" });
const realLocalStore = await import("../main/rooms/local-store.js");
mock.module("../main/rooms/local-store.js", { namedExports: {
  ...realLocalStore,
  resolveLocalAwareRoomStorageMode: async (room: string) => storageFor(room),
  localRoomIdentifierForStorage: (_storage: unknown, room: string) => `stored_${room}`,
} });

type LocalPage = { messages: Array<Record<string, unknown>>; has_more: boolean };
const local = {
  stamp: "1",
  queries: [] as Array<{ room: string; after: string | null | undefined }>,
  pages: [] as Array<LocalPage | Error>,
  tasks: null as null | { room: string; signal: AbortSignal; onTasks: (tasks: DesktopTaskSummary[]) => void; onError: (error: unknown) => void },
};
const realLocalMessages = await import("../main/rooms/messages/local-store.js");
mock.module("../main/rooms/messages/local-store.js", { namedExports: {
  ...realLocalMessages,
  getLocalChatChangeStamp: async () => local.stamp,
  getLocalChatMessages: async (room: string, options: { after?: string | null }) => {
    local.queries.push({ room, after: options.after });
    const page = local.pages.shift() ?? { messages: [], has_more: false };
    if (page instanceof Error) throw page;
    return page;
  },
} });
mock.module("../main/rooms/messages/thread-reader.js", { namedExports: { resolveLocalThreadReaderKey: async () => "local:reader" } });
mock.module("../main/rooms/local-task-subscription.js", { namedExports: {
  ...await import("../main/rooms/local-task-subscription.js"),
  subscribeLocalTasks: (room: string, signal: AbortSignal, onTasks: never, onError: never) => {
    local.tasks = { room, signal, onTasks, onError };
    return new Promise<void>(() => undefined);
  },
} });

const {
  startDesktopRoomStream,
  stopDesktopRoomStream,
  getActiveRoomIdentifier,
  acknowledgeDesktopRoomStreamGapRepair,
  emitPersistedLocalRoomArtifactUpdate,
  setExecutionDelegationInvalidationHandler,
} = await import("../main/room-stream.js");
const { startRoomStreamGapRepair } = await import("../main/room-stream/gap-repair.js");
const { subscribeRoomStreamPointers } = await import("../main/room-stream-pointers.js");
const roomInfo = await import("../main/rooms/room-info.js");

type RequestKind = "stream" | "catch-up" | "long-poll" | "latest" | "join";
type FakeRequest = {
  kind: RequestKind;
  room: string;
  after: string | null;
  headers: Headers;
  signal: AbortSignal;
  answered: boolean;
  /** Answer with JSON, also after an abort: a response can already be on its way. */
  json(body: unknown, status?: number, headers?: Record<string, string>): Promise<void>;
  page(ids: string[], hasMore?: boolean): Promise<void>;
  sse(): Promise<Sse>;
};
type Sse = {
  raw(text: string | Uint8Array): Promise<void>;
  frame(event: string, data: unknown, id?: string): Promise<void>;
  /** The connection's room_sync. */
  sync(payload?: Record<string, unknown>): Promise<void>;
  message(id: string, cursor?: string): Promise<void>;
  drop(): Promise<void>;
};

const requests: FakeRequest[] = [];
const encoder = new TextEncoder();
const frameText = (event: string, data: unknown, id?: string) =>
  `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;

function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const signal = init!.signal as AbortSignal;
  const kind: RequestKind = url.pathname.endsWith("/join") ? "join" : url.pathname.endsWith("/stream") ? "stream"
    : url.pathname.endsWith("/poll") ? (url.searchParams.get("timeout") === "0" ? "catch-up" : "long-poll") : "latest";
  const room = decodeURIComponent(url.pathname.split("/").at(kind === "latest" || kind === "join" ? -2 : -3)!);
  return new Promise<Response>((resolve, reject) => {
    const answer = async (response: Response) => {
      request.answered = true;
      resolve(response);
      await settle();
    };
    const request: FakeRequest = {
      kind, room, after: url.searchParams.get("after"), headers: new Headers(init!.headers), signal, answered: false,
      json: (body, status = 200, headers = {}) => answer(new Response(JSON.stringify(body), { status, headers })),
      page: (ids, hasMore = false) => request.json({ room_id: room, has_more: hasMore, messages: ids.map((id) => ({ id, sender: "ada", text: id })) }),
      sse: async () => {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
        signal.addEventListener("abort", () => { try { controller.error(new DOMException("Aborted", "AbortError")); } catch { /* ended */ } });
        await answer(new Response(body, { status: 200 }));
        const raw = async (text: string | Uint8Array) => {
          controller.enqueue(typeof text === "string" ? encoder.encode(text) : text);
          await settle();
        };
        return {
          raw,
          frame: (event, data, id) => raw(frameText(event, data, id)),
          sync: (payload = {}) => raw(frameText("room_sync", { room_id: room, checkpoint: null, gap: false, ...payload })),
          message: (id, cursor) => raw(frameText("message", { id, sender: "ada", text: id }, cursor)),
          drop: async () => { controller.error(new Error("socket dropped")); await settle(); },
        };
      },
    };
    requests.push(request);
    // The held request ends on abort in the next turn, as a real one does. A test may answer it before that.
    if (!lateAnswers) signal.addEventListener("abort", () => { if (!request.answered) reject(new DOMException("Aborted", "AbortError")); });
  });
}
/** true: an aborted request can still be answered, as when the response had already arrived. */
let lateAnswers = false;

const sent = (kind: RequestKind) => requests.filter((request) => request.kind === kind);
const newest = (kind: RequestKind): FakeRequest => {
  const request = sent(kind).at(-1);
  assert.ok(request, `a ${kind} request was sent`);
  return request;
};
/** Requests that still hold a socket. */
const held = () => requests.filter((request) => !request.answered && !request.signal.aborted).map((request) => request.kind);
type OpenEvent = Extract<DesktopRoomStreamEvent, { type: "open" }>;
const repairTokens = () => emitted
  .filter((event): event is OpenEvent => event.type === "open" && event.deliveryRepairToken !== undefined)
  .map((event) => event.deliveryRepairToken!);
const messageIds = () => emitted.flatMap((event) => event.type === "message" ? [event.message.id]
  : event.type === "message_batch" || event.type === "message_window" ? event.messages.map((message) => message.id) : []);
const types = () => emitted.map((event) => event.type === "open"
  ? `open${event.gap ? ":gap" : ""}${event.verified ? ":verified" : ""}` : event.type);
const acknowledge = (room: string, token = repairTokens().at(-1)!) => acknowledgeDesktopRoomStreamGapRepair(room, { token });

/** Opens a cloud room up to its handshake. With `after`, the catch-up is answered with no message. */
async function connect(room: string, after: string | null = null, sync: Record<string, unknown> = {}): Promise<Sse> {
  void startDesktopRoomStream(room, after);
  await settle();
  const sse = await newest("stream").sse();
  if (after) await newest("catch-up").page([]);
  await sse.sync(sync);
  return sse;
}

test.beforeEach(() => {
  emitted.length = 0;
  onEmit = null;
  requests.length = 0;
  clock.timers.clear();
  auth.token = null;
  auth.held = null;
  lateAnswers = false;
  storageFor = () => ({ effectiveMode: "cloud" });
  Object.assign(local, { stamp: "1", queries: [], pages: [], tasks: null });
  globalThis.setTimeout = ((run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const handle = { ref: () => handle, unref: () => handle, hasRef: () => true, refresh: () => handle };
    clock.timers.set(handle, { at: clock.now + ms, ms, run: () => run(...args) });
    return handle;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle: object) => { clock.timers.delete(handle); }) as typeof clearTimeout;
  Date.now = () => clock.now;
  globalThis.fetch = fakeFetch as typeof fetch;
});
test.afterEach(async () => {
  await stopDesktopRoomStream();
  await settle();
  globalThis.setTimeout = realTimers.setTimeout;
  globalThis.clearTimeout = realTimers.clearTimeout;
  Date.now = realTimers.now;
  roomInfo.clearJoinedRoomInfoCache();
});

// --- Connect, stop and switch ---------------------------------------------

test("a connect sends the stream, then the catch-up, and holds only the join check once the handshake came", async () => {
  auth.token = "token-1";
  let ready = false;
  void startDesktopRoomStream(" connect-room ", "msg_4").then(() => { ready = true; });
  assert.equal(getActiveRoomIdentifier(), "connect-room", "the room is active before anything is awaited");
  await settle();
  assert.deepEqual(requests.map((request) => request.kind), ["stream"]);
  assert.equal(newest("stream").room, "connect-room");
  assert.equal(newest("stream").after, "msg_4");
  assert.equal(newest("stream").headers.get("Authorization"), "Bearer token-1");
  assert.deepEqual(clock.pending(), [4_000, 30_000], "the ready limit and the join check");

  const sse = await newest("stream").sse();
  assert.deepEqual(types(), ["open"]);
  assert.deepEqual(requests.map((request) => request.kind), ["stream", "catch-up"]);
  assert.equal(newest("catch-up").after, "msg_4");
  assert.deepEqual(clock.pending(), [4_000, 4_000, 30_000], "the handshake limit runs too");
  await sse.sync({ event_cursor: "c1" });
  assert.equal(ready, false, "the handshake waits behind the catch-up, and the start waits for the handshake");
  await newest("catch-up").page(["msg_5", "msg_6"]);
  assert.equal(ready, true);
  assert.deepEqual(types(), ["open", "message_batch", "open:gap:verified", "open:verified"]);
  assert.deepEqual(clock.pending(), [30_000]);
  assert.deepEqual(held(), [], "one transport: no poll beside a healthy stream");

  await stopDesktopRoomStream();
  assert.deepEqual(clock.pending(), []);
  assert.equal(newest("stream").signal.aborted, true);
  assert.equal(getActiveRoomIdentifier(), null);
});

test("a stop releases every timer and request in each state of the stream", async (t) => {
  const states: Record<string, (room: string) => Promise<void>> = {
    "waiting for the response headers": async (room) => { void startDesktopRoomStream(room, "msg_1"); await settle(); },
    "waiting for the handshake": async (room) => { void startDesktopRoomStream(room, "msg_1"); await settle(); await newest("stream").sse(); },
    "waiting to reconnect beside a poll": async (room) => {
      void startDesktopRoomStream(room, "msg_1"); await settle(); await newest("stream").json({}, 500);
      assert.deepEqual(clock.pending(), [1_000, 4_000, 30_000]);
      assert.deepEqual(held(), ["long-poll"]);
    },
    "waiting for a catch-up retry beside a poll": async (room) => {
      void startDesktopRoomStream(room, "msg_1"); await settle(); const sse = await newest("stream").sse();
      await newest("catch-up").json({}, 500); await sse.sync();
      assert.deepEqual(clock.pending(), [20_000, 30_000]);
      assert.deepEqual(held(), ["long-poll", "catch-up"], "the handshake repairs the messages that the catch-up did not");
    },
    "waiting between two reads of an empty room": async (room) => {
      void startDesktopRoomStream(room); await settle(); await newest("stream").json({}, 500);
      await newest("latest").page([]);
      assert.deepEqual(clock.pending(), [1_000, 1_500, 4_000, 30_000]);
    },
    "waiting after a failed poll": async (room) => {
      void startDesktopRoomStream(room, "msg_1"); await settle(); await newest("stream").json({}, 500);
      await newest("long-poll").json({}, 500);
      assert.deepEqual(clock.pending(), [1_000, 2_500, 4_000, 30_000]);
      assert.equal(getEventListeners(newest("long-poll").signal, "abort").length, 2, "the wait listens for the stop");
    },
  };
  for (const [name, enter] of Object.entries(states)) await t.test(name, async () => {
    requests.length = 0;
    emitted.length = 0;
    await enter(`stop-${name}`);
    const events = emitted.length;
    const sentBefore = requests.length;
    await stopDesktopRoomStream(` stop-${name} `);
    await settle();
    assert.deepEqual(clock.pending(), []);
    assert.deepEqual(held(), []);
    if (name === "waiting after a failed poll") {
      assert.equal(getEventListeners(newest("long-poll").signal, "abort").length, 1, "only the fake request still listens");
    }
    await clock.advance(120_000);
    assert.equal(emitted.length, events, "a stopped stream emits nothing");
    assert.equal(requests.length, sentBefore, "a stopped stream asks nothing");
  });
});

test("a stop that names another room leaves the stream alone", async () => {
  const sse = await connect("kept-room");
  await stopDesktopRoomStream("other-room");
  assert.equal(getActiveRoomIdentifier(), "kept-room");
  await sse.message("msg_1");
  assert.deepEqual(messageIds(), ["msg_1"]);
});

test("a frame that was read as the room closed reaches neither the renderer nor the cursor", async () => {
  const sse = await connect("closing-room", null, { event_cursor: "c1" });
  acknowledge("closing-room");
  // The frame is on its way to the reader, and the room closes before the reader goes on.
  const frame = sse.message("msg_late", "c_late");
  await stopDesktopRoomStream();
  await frame;
  assert.deepEqual(messageIds(), []);
  void startDesktopRoomStream("closing-room");
  await settle();
  assert.equal(newest("stream").headers.get("Last-Event-ID"), "c1");
});

test("a start for the open room moves its message cursor and opens no second connection", async () => {
  const sse = await connect("same-room", "msg_1");
  await startDesktopRoomStream("same-room ", "msg_9");
  await startDesktopRoomStream("same-room", null);
  assert.equal(sent("stream").length, 1);
  await sse.drop();
  assert.equal(newest("long-poll").after, "msg_9", "a start without a message id keeps the cursor");
});

test("answers that arrive after a room switch reach neither the renderer nor the new room's cursor", async (t) => {
  const late: Record<string, (room: string) => Promise<() => Promise<unknown>>> = {
    "the sign-in read": async (room) => {
      let release!: () => void;
      auth.held = new Promise((resolve) => { release = resolve; });
      void startDesktopRoomStream(room, "msg_1");
      await settle();
      return async () => { auth.held = null; release(); await settle(); };
    },
    "a refusal": async (room) => {
      void startDesktopRoomStream(room, "msg_1"); await settle();
      const request = newest("stream");
      return () => request.json({ code: "ROOM_DELETED" }, 404);
    },
    "a catch-up page": async (room) => {
      void startDesktopRoomStream(room, "msg_1"); await settle(); await newest("stream").sse();
      const request = newest("catch-up");
      return () => request.page(["msg_old"], true);
    },
    "a long-poll page": async (room) => {
      void startDesktopRoomStream(room, "msg_1"); await settle(); await newest("stream").json({}, 500);
      const request = newest("long-poll");
      return () => request.page(["msg_old"]);
    },
    "a latest page": async (room) => {
      void startDesktopRoomStream(room); await settle(); await newest("stream").json({}, 500);
      const request = newest("latest");
      return () => request.page(["msg_old"]);
    },
    "a latest window": async (room) => {
      void startDesktopRoomStream(room, "msg_0"); await settle(); await newest("stream").sse();
      for (let page = 1; page <= 5; page += 1) await newest("catch-up").page([`msg_p${page}`], page < 5);
      const request = newest("latest");
      return () => request.page(["msg_old"]);
    },
  };
  for (const [name, prepare] of Object.entries(late)) await t.test(name, async () => {
    lateAnswers = true;
    const answer = await prepare(`late ${name}`);
    const next = `next ${name}`;
    void startDesktopRoomStream(next, "msg_next");
    await settle();
    emitted.length = 0;
    const streams = sent("stream").length;
    await answer();
    assert.deepEqual(emitted, []);
    assert.equal(getActiveRoomIdentifier(), next, "a late refusal does not stop the new room");
    if (name === "the sign-in read") {
      assert.ok(sent("stream").every((request) => request.room === next || request.signal.aborted));
    } else assert.equal(sent("stream").length, streams);
    // The 1.5 s pause of a latest-page poll is not cut short; it ends by itself and does nothing.
    assert.deepEqual(clock.pending().filter((ms) => ms !== 1_500), [4_000, 30_000], "only the new room's timers");
    await sent("stream").find((request) => request.room === next)!.sse();
    assert.equal(newest("catch-up").room, next);
    assert.equal(newest("catch-up").after, "msg_next");
    await stopDesktopRoomStream();
  });
});

test("a start whose storage choice fails gives back its timers and lets the room start again", async () => {
  storageFor = () => Promise.reject(new Error("disk full"));
  await assert.rejects(startDesktopRoomStream("broken-room"), /disk full/);
  assert.equal(getActiveRoomIdentifier(), null);
  assert.deepEqual(clock.pending(), []);
  await assert.rejects(startDesktopRoomStream("  "), /Choose a room/);
});

// --- Sign-out and account change ------------------------------------------

test("each request reads the sign-in again, so an account change reaches the next one", async () => {
  auth.token = "first";
  const sse = await connect("account-room", "msg_1");
  auth.token = "second";
  await sse.drop();
  assert.equal(newest("long-poll").headers.get("Authorization"), "Bearer second");
  auth.token = null;
  await newest("long-poll").page(["msg_2"]);
  assert.equal(newest("long-poll").headers.get("Authorization"), null);
  auth.token = "third";
  await clock.advance(1_000);
  assert.equal(newest("stream").headers.get("Authorization"), "Bearer third");
  await newest("stream").sse();
  assert.equal(newest("catch-up").headers.get("Authorization"), "Bearer third");
});

// --- Reconnect and backoff ------------------------------------------------

test("the reconnect wait doubles to 30 s beside one poll, and a connection resets it", async () => {
  void startDesktopRoomStream("backoff-room", "msg_1");
  await settle();
  for (const wait of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
    await newest("stream").json({}, 500);
    const streams = sent("stream").length;
    await clock.advance(wait - 1);
    assert.equal(sent("stream").length, streams, `no reconnect before ${wait} ms`);
    await clock.advance(1);
    assert.equal(sent("stream").length, streams + 1);
  }
  assert.equal(sent("long-poll").length, 1, "seven failures started one poll");
  assert.equal(types().filter((type) => type === "error").length, 7);
  assert.equal(types().filter((type) => type === "open:gap").length, 1, "only the first failure lets the first room read go");
  const sse = await newest("stream").sse();
  await newest("catch-up").page([]);
  assert.equal(newest("long-poll").signal.aborted, true, "the poll ends when the catch-up closed the gap");
  await sse.drop();
  assert.ok(clock.pending().includes(1_000));
});

test("Retry-After holds one reconnect; the doubling goes on under it", async () => {
  void startDesktopRoomStream("retry-after-room", "msg_1");
  await settle();
  await newest("stream").json({ code: "REPO_ACCESS_UNAVAILABLE" }, 503, { "Retry-After": "45" });
  assert.ok(clock.pending().includes(45_000));
  await clock.advance(45_000);
  assert.equal(sent("stream").length, 2);
  await newest("stream").json({ code: "REPO_ACCESS_UNAVAILABLE" }, 503);
  assert.ok(clock.pending().includes(30_000), "no Retry-After means 30 s");
  await clock.advance(30_000);
  assert.equal(sent("stream").length, 3);
  await newest("stream").json({}, 500);
  assert.ok(clock.pending().includes(4_000), "the wait of the server is not kept");
});

test("a failed poll waits 2.5 s, and its wait leaves no listener behind", async () => {
  void startDesktopRoomStream("poll-wait-room", "msg_1");
  await settle();
  await newest("stream").json({}, 500);
  const failed = newest("long-poll");
  await failed.json({}, 500);
  assert.equal(getEventListeners(failed.signal, "abort").length, 2);
  await clock.advance(2_499);
  assert.equal(sent("long-poll").length, 1);
  await clock.advance(1);
  assert.equal(sent("long-poll").length, 2);
  assert.equal(getEventListeners(failed.signal, "abort").length, 1, "only the fake request still listens");
});

test("a poll page moves the cursor of the next poll and of the reconnect", async () => {
  void startDesktopRoomStream("poll-room", "msg_1");
  await settle();
  await newest("stream").json({}, 500);
  await newest("long-poll").page(["msg_2", "msg_3"]);
  assert.equal(newest("long-poll").after, "msg_3");
  assert.deepEqual(types().slice(-2), ["message", "message"], "a poll emits each message by itself");
  await clock.advance(1_000);
  assert.equal(newest("stream").after, "msg_3");
});

test("a room without messages polls its latest page every 1.5 s until one comes", async () => {
  void startDesktopRoomStream("empty-room");
  await settle();
  await newest("stream").json({}, 500);
  await newest("latest").page([]);
  await clock.advance(1_499);
  assert.equal(sent("latest").length, 1);
  await clock.advance(1);
  await newest("latest").page(["msg_1"]);
  await clock.advance(1_500);
  assert.equal(newest("long-poll").after, "msg_1");
});

test("a poll that was stopped during its 1.5 s wait never runs beside the next one", async () => {
  void startDesktopRoomStream("empty-flapping-room");
  await settle();
  await newest("stream").json({}, 500);
  await newest("latest").page([]);
  // The stream comes back during that wait, brings the first message, and drops again before the wait ends.
  await clock.advance(1_000);
  const sse = await newest("stream").sse();
  await sse.sync();
  await sse.message("msg_1");
  await sse.drop();
  await clock.advance(500);
  assert.deepEqual(held().filter((kind) => kind === "long-poll"), ["long-poll"], "one poll");
  for (const poll of sent("long-poll")) await poll.page(["msg_2"]);
  assert.deepEqual(messageIds(), ["msg_1", "msg_2"], "each message comes once");
  await stopDesktopRoomStream();
  await settle();
  assert.deepEqual(held(), [], "no poll outlives the room");
});

test("a drop during the catch-up keeps that catch-up: the next connection waits for the same one", async () => {
  void startDesktopRoomStream("shared-catch-up", "msg_1");
  await settle();
  const first = await newest("stream").sse();
  const catchUp = newest("catch-up");
  await first.sync({ event_cursor: "c1" });
  await first.message("msg_3", "c3");
  await first.drop();
  assert.equal(sent("stream").length, 1, "the reconnect waits until the frames that arrived were handled");
  await catchUp.page(["msg_2"]);
  assert.deepEqual(messageIds(), ["msg_2", "msg_3"], "frames that arrived before the drop are not lost");
  await clock.advance(1_000);
  assert.equal(newest("stream").after, "msg_3");
});

// --- Catch-up -------------------------------------------------------------

test("frames wait for the catch-up and come in wire order, also double and out-of-order ones", async () => {
  void startDesktopRoomStream("order-room", "msg_1");
  await settle();
  const sse = await newest("stream").sse();
  await sse.sync({ event_cursor: "c0" });
  await sse.raw(["msg_4", "msg_3", "msg_5", "msg_5"].map((id, index) => frameText("message", { id, sender: "ada", text: id }, `c${index + 1}`)).join(""));
  assert.deepEqual(types(), ["open"]);
  await newest("catch-up").page(["msg_2", "msg_3"]);
  assert.deepEqual(messageIds(), ["msg_2", "msg_3", "msg_4", "msg_3", "msg_5", "msg_5"], "main drops no repeat: the renderer joins by id");
  acknowledge("order-room");
  await sse.message("msg_2", "c5");
  await sse.drop();
  assert.equal(newest("long-poll").after, "msg_2", "the cursor is the message that came last");
  await clock.advance(1_000);
  assert.equal(newest("stream").headers.get("Last-Event-ID"), "c5");
});

test("one frame that arrives in pieces, and several in one piece, are read the same", async () => {
  const sse = await connect("pieces-room", "msg_1");
  const text = frameText("message", { id: "msg_2", sender: "ada", text: "é✓" }, "c2");
  const bytes = encoder.encode(text);
  const cut = bytes.indexOf(0xc3) + 1;
  // One cut inside a character, one between the two line ends of the frame.
  for (const piece of [bytes.slice(0, cut), bytes.slice(cut, -1), bytes.slice(-1)]) await sse.raw(piece);
  const message = emitted.find((event) => event.type === "message");
  assert.equal(message?.type === "message" && message.message.text, "é✓");
  await sse.raw(frameText("message", { id: "msg_3", sender: "ada" }) + ": heartbeat\n\n" + frameText("message", { id: "msg_4", sender: "ada" }));
  assert.deepEqual(messageIds(), ["msg_2", "msg_3", "msg_4"]);
});

test("a failed catch-up keeps the poll and tries again every 20 s until one succeeds", async () => {
  void startDesktopRoomStream("retry-room", "msg_1");
  await settle();
  const sse = await newest("stream").sse();
  await sse.sync({ event_cursor: "c1" });
  await newest("catch-up").json({}, 500);
  acknowledge("retry-room");
  const poll = newest("long-poll");
  await clock.advance(20_000);
  await newest("catch-up").page(["msg_1"], true); // More to come, but no progress: also a failure.
  assert.equal(poll.signal.aborted, false);
  await clock.advance(20_000);
  assert.equal(sent("catch-up").length, 3);
  await newest("catch-up").page([]);
  assert.equal(poll.signal.aborted, true);
  assert.equal(clock.pending().includes(20_000), false, "no retry is left");
  await sse.drop();
  await clock.advance(1_000);
  assert.equal(newest("stream").headers.get("Last-Event-ID"), "c1", "the retry also closed the repair that waited for the messages");
});

test("a drop cancels the catch-up retry, because the next connection has its own", async () => {
  void startDesktopRoomStream("cancel-retry-room", "msg_1");
  await settle();
  const sse = await newest("stream").sse();
  await newest("catch-up").json({}, 500);
  assert.ok(clock.pending().includes(20_000));
  await sse.drop();
  assert.equal(clock.pending().includes(20_000), false);
  assert.ok(clock.pending().includes(1_000));
});

test("a long catch-up sends the renderer its first pass, then one window", async () => {
  void startDesktopRoomStream("long-room", "msg_0");
  await settle();
  await newest("stream").sse();
  for (let page = 1; page <= 6; page += 1) await newest("catch-up").page([`msg_${page}`], page < 6);
  assert.deepEqual(messageIds(), ["msg_1", "msg_2", "msg_3", "msg_4"], "pages of the second pass wait for the window");
  await newest("latest").page(["msg_5", "msg_6"]);
  assert.equal(types().at(-1), "message_window");
  assert.deepEqual(messageIds().slice(-2), ["msg_5", "msg_6"]);
});

test("the window that ends a long catch-up is sent once: the next catch-up sends its messages again", async () => {
  void startDesktopRoomStream("after-window-room", "msg_0");
  await settle();
  const sse = await newest("stream").sse();
  for (let page = 1; page <= 5; page += 1) await newest("catch-up").page([`msg_${page}`], page < 5);
  await newest("latest").page(["msg_5"]);
  assert.equal(types().at(-1), "message_window");
  await sse.drop();
  await clock.advance(1_000);
  await newest("stream").sse();
  await newest("catch-up").page(["msg_6"]);
  assert.equal(sent("latest").length, 1, "no second window");
  assert.equal(types().at(-1), "message_batch");
  assert.equal(messageIds().at(-1), "msg_6");
});

// --- Gaps and cursors -----------------------------------------------------

test("a gap's cursor is kept only when its messages and its room read are both done, in either order", async (t) => {
  for (const order of ["read first", "messages first"]) await t.test(order, async () => {
    const room = `gap ${order}`;
    const sse = await connect(room, "msg_1", { event_cursor: "c1" });
    acknowledge(room);
    await sse.sync({ gap: true, event_cursor: "c2" });
    assert.equal(newest("long-poll").signal.aborted, false, "a poll fills in until the messages are repaired");
    if (order === "read first") {
      acknowledge(room);
      await sse.frame("task_remove", { task_id: "t1" }, "c3");
      await newest("catch-up").page(["msg_2"]);
    } else {
      await newest("catch-up").page(["msg_2"]);
      await sse.frame("task_remove", { task_id: "t1" }, "c3");
      acknowledge(room);
    }
    assert.equal(newest("long-poll").signal.aborted, true);
    await sse.drop();
    await clock.advance(1_000);
    assert.equal(newest("stream").headers.get("Last-Event-ID"), "c3");
    await stopDesktopRoomStream();
  });
});

test("a drop while a gap still waits for its messages goes back to the cursor before the gap", async () => {
  const sse = await connect("half-repaired", "msg_1", { event_cursor: "c1" });
  acknowledge("half-repaired");
  await sse.sync({ gap: true, event_cursor: "c2" });
  acknowledge("half-repaired");
  await sse.frame("task_remove", { task_id: "t1" }, "c3");
  await sse.drop();
  await clock.advance(1_000);
  assert.equal(newest("stream").headers.get("Last-Event-ID"), "c1");
});

test("a newer gap replaces the one before it: the old answer closes nothing", async () => {
  const sse = await connect("newer-gap", "msg_1", { event_cursor: "c1" });
  acknowledge("newer-gap");
  await sse.sync({ gap: true, event_cursor: "c2" });
  const old = repairTokens().at(-1)!;
  await sse.sync({ gap: true, event_cursor: "c3" });
  assert.deepEqual(repairTokens(), [1, 2, 3]);
  assert.equal(sent("catch-up").length, 2, "the second gap waits for the running catch-up");
  await newest("catch-up").page([]);
  assert.equal(sent("catch-up").length, 3, "and then for one that began after it");
  await newest("catch-up").page([]);
  acknowledge("newer-gap", old);
  acknowledge("another-room", 3);
  await sse.drop();
  await clock.advance(1_000);
  assert.equal(newest("stream").headers.get("Last-Event-ID"), "c1");
});

test("a catch-up that ends as a newer gap opens closes only its own gap", async () => {
  // Between the end of a catch-up and the answer to those who wait for it lie
  // a few microtasks. A newer gap can open in each of them.
  let unanswered = 0;
  for (let turns = 0; turns < 24; turns += 1) {
    const room = `gap-at-turn-${turns}`;
    const sse = await connect(room, "msg_1", { event_cursor: "c1" });
    acknowledge(room);
    await sse.sync({ gap: true, event_cursor: "c2" });
    onEmit = (event) => {
      if (event.type !== "message_batch") return;
      onEmit = null;
      void (async () => {
        for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
        startRoomStreamGapRepair(room, { supersede: true });
      })();
    };
    await newest("catch-up").page(["msg_2"]);
    // At one turn the newer gap still joins the run that is ending, and sends no
    // request of its own. Every other turn after the end leaves one unanswered.
    if (held().includes("catch-up")) {
      unanswered += 1;
      acknowledge(room);
      await sse.drop();
      await clock.advance(1_000);
      assert.equal(newest("stream").headers.get("Last-Event-ID"), "c1", `turn ${turns}: the newer gap still waits for its messages`);
    }
    await stopDesktopRoomStream();
    await settle();
  }
  assert.ok(unanswered > 0, "some gap opened after the catch-up ended");
});

test("a damaged frame during an owed repair asks for its messages again, not for a second room read", async () => {
  const sse = await connect("damaged-room", "msg_1", { event_cursor: "c1" });
  assert.deepEqual(repairTokens(), [1]);
  await sse.frame("task_update", {}, "c2");
  assert.deepEqual(repairTokens(), [1]);
  assert.equal(sent("catch-up").length, 2);
  await newest("catch-up").page([]);
  acknowledge("damaged-room");
  await sse.frame("task_update", {}, "c3");
  assert.deepEqual(repairTokens(), [1, 2]);
  await sse.drop();
  await clock.advance(1_000);
  assert.equal(newest("stream").headers.get("Last-Event-ID"), "c1", "the damaged frames moved no cursor");
});

test("a refused join during an owed repair asks for no messages: only the room read is owed", async () => {
  await connect("owed-room", "msg_1", { event_cursor: "c1" });
  assert.deepEqual(repairTokens(), [1]);
  await clock.advance(30_000);
  await newest("join").json({ error: "gone" }, 404);
  assert.deepEqual(repairTokens(), [1], "the room read that is owed shows why the room is closed");
  assert.equal(sent("catch-up").length, 1, "the catch-up of the connect was enough");
  assert.deepEqual(held(), [], "and no poll starts");
});

test("a gap that the server reports is repaired by the renderer, also in a room opened by its code", async (t) => {
  // Loaded by address: the renderer has its own TypeScript project.
  const { useDesktopAppData } = await import(new URL("../../renderer/src/composables/useDesktopAppData.ts", import.meta.url).href);
  const { ref, computed } = await import("vue");
  for (const [name, opened] of [["by its own id", "room_7"], ["by its code", "CODE-1234"]] as const) await t.test(name, async () => {
    const reads: string[] = [];
    const snapshot = {
      roomIdentifier: "room_7", access: { status: "ready" }, room: { identifier: "room_7", code: "CODE-1234", name: "Seven" },
      messages: [], tasks: [], focusRooms: [], participants: [], presence: [], reasoningSessions: [], recentActivity: [], roomArtifacts: [],
    };
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { configurable: true, value: { letagentsDesktop: { room: {
      getSnapshot: async (room: string) => { reads.push(room); return snapshot; },
      repairStreamDelivery: async (room: string, repair: { token: number }) => acknowledgeDesktopRoomStreamGapRepair(room, repair),
    } } } });
    try {
      const renderer = useDesktopAppData({
        ...Object.fromEntries(["appInfo", "authStatus", "diagnostics", "mcpInstallState", "repoStatus", "rootRoomSnapshot", "selectedRootRoomIdentifier"]
          .map((key) => [key, ref(null)])),
        ...Object.fromEntries(["accountRooms", "recentRootRooms", "selectedMcpTargetIds", "settingsAccountRooms", "workers"].map((key) => [key, ref([])])),
        activeEntry: ref({ type: "room", kind: "parent", id: "room:parent:room_7", roomIdentifier: opened }),
        currentParentRoom: computed(() => null),
        loading: ref(false), sessionGeneration: ref(0), selectedSnapshot: ref(snapshot),
        reconcileActiveEntry: () => undefined, rememberRootRoomSnapshot: () => undefined, scheduleLiveMetadataRefresh: () => undefined,
        resolveSelectedRoomIdentifier: () => opened,
        syncRoomStream: (room: string | null) => room ? startDesktopRoomStream(room) : stopDesktopRoomStream(),
      });
      onEmit = renderer.handleRoomStreamEvent;
      void renderer.syncSelectedRoomStream(opened);
      await settle();
      const sse = await newest("stream").sse();
      await sse.sync({ room_id: "room_7", event_cursor: "c1" });
      assert.deepEqual(reads, [opened], "the start of the connection asks for one read");
      emitted.length = 0;
      await sse.sync({ room_id: "room_7", gap: true, event_cursor: "c2" });
      assert.deepEqual(reads, [opened, opened], "the gap asks for one more");
      assert.ok(emitted.some((event) => event.type === "open" && event.roomIdentifier === "room_7"), "pins, reactions and receipts are kept under the canonical id");
      await sse.drop();
      await clock.advance(1_000);
      assert.equal(newest("stream").headers.get("Last-Event-ID"), "c2", "the repair closed");
      await renderer.syncSelectedRoomStream(null);
    } finally {
      onEmit = null;
      if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
      else delete (globalThis as { window?: unknown }).window;
    }
  });
});

test("frames that outgrow the queue, by number or by size, become one gap", async (t) => {
  for (const [name, count, size] of [["number", 257, 0], ["size", 3, 400_000]] as const) await t.test(name, async () => {
    const room = `overflow ${name}`;
    void startDesktopRoomStream(room, "msg_1");
    await settle();
    const sse = await newest("stream").sse();
    await sse.sync({ event_cursor: "c1" });
    for (let index = 0; index < count; index += 1) {
      await sse.frame("task_remove", { task_id: `t${index}`, filler: "x".repeat(size) }, `c${index + 2}`);
    }
    emitted.length = 0;
    await newest("catch-up").page([]);
    assert.deepEqual(types(), ["open:gap:verified"]);
    await newest("catch-up").page([]);
    acknowledge(room);
    await sse.frame("task_remove", { task_id: "after" }, "c_after");
    assert.equal(types().at(-1), "task_remove", "frames are handled again");
    await stopDesktopRoomStream();
  });
});

test("a queue that overflows keeps the room's canonical id, so later pointers are not damaged frames", async (t) => {
  for (const [name, count, size] of [["number", 257, 0], ["size", 3, 400_000]] as const) await t.test(name, async () => {
    const code = `CODE-${name}`;
    void startDesktopRoomStream(code, "msg_1");
    await settle();
    const sse = await newest("stream").sse();
    await sse.sync({ room_id: "room_canonical", event_cursor: "c1" });
    for (let index = 0; index < count; index += 1) await sse.frame("task_remove", { task_id: `t${index}`, filler: "x".repeat(size) });
    emitted.length = 0;
    await newest("catch-up").page([]);
    const gap = emitted.find((event): event is OpenEvent => event.type === "open");
    assert.equal(gap?.roomIdentifier, code, "the renderer knows this room by the id it opened");
    await newest("catch-up").page([]);
    acknowledge(code);
    const repairs = repairTokens().length;
    await sse.frame("resource_invalidation_v1", { room_id: "room_canonical", resource: "message_pins" }, "c_pin");
    assert.equal(types().at(-1), "resource_invalidation");
    assert.equal(repairTokens().length, repairs, "no room read for a sound pointer");
    await sse.drop();
    await clock.advance(1_000);
    assert.equal(newest("stream").headers.get("Last-Event-ID"), "c_pin");
    await stopDesktopRoomStream();
  });
});

test("the 32 rooms used last keep their event cursor", async () => {
  for (let index = 0; index < 33; index += 1) {
    await connect(`lru_${index}`, null, { event_cursor: `cursor_${index}` });
    acknowledge(`lru_${index}`);
  }
  for (const [room, cursor] of [["lru_0", null], ["lru_1", "cursor_1"], ["lru_32", "cursor_32"]]) {
    void startDesktopRoomStream(room!);
    await settle();
    assert.equal(newest("stream").headers.get("Last-Event-ID"), cursor, room!);
  }
});

test("a connection without a handshake is reported once, and its late handshake still counts", async () => {
  void startDesktopRoomStream("quiet-server", "msg_1");
  await settle();
  const sse = await newest("stream").sse();
  await newest("catch-up").page([]);
  await clock.advance(4_000);
  assert.deepEqual(types(), ["open", "open:gap", "open:gap"], "the ready limit and the handshake limit");
  await sse.sync({ event_cursor: "c1" });
  assert.deepEqual(types().slice(3), ["open:gap:verified", "open:verified"]);
});

test("a connection that dropped before its handshake reports no gap later", async () => {
  const first = await connect("dropped-early", "msg_1", { event_cursor: "c1" });
  await first.drop();
  await clock.advance(1_000);
  const second = await newest("stream").sse();
  await newest("catch-up").page([]);
  await second.drop();
  emitted.length = 0;
  await clock.advance(1_000);
  assert.equal(held().includes("stream"), true, "the third connection waits for its answer");
  await clock.advance(10_000);
  assert.deepEqual(types(), [], "the handshake limit ended with its connection");
});

// --- Refusals -------------------------------------------------------------

test("a refusal on any request ends the stream once and forgets the join", async (t) => {
  const refuse = (request: FakeRequest) => request.json({ code: "ROOM_DELETED" }, 410);
  const places: Record<string, (room: string) => Promise<void>> = {
    connect: async () => { await refuse(newest("stream")); },
    "first catch-up": async () => { await newest("stream").sse(); await refuse(newest("catch-up")); },
    "catch-up retry": async () => {
      await newest("stream").sse(); await newest("catch-up").json({}, 500);
      await clock.advance(20_000); await refuse(newest("catch-up"));
    },
    "gap repair": async () => {
      const sse = await newest("stream").sse(); await newest("catch-up").page([]);
      await sse.sync({ gap: true }); await refuse(newest("catch-up"));
    },
    "long poll": async () => { await newest("stream").json({}, 500); await refuse(newest("long-poll")); },
    "latest window": async () => {
      await newest("stream").sse();
      for (let page = 1; page <= 5; page += 1) await newest("catch-up").page([`msg_p${page}`], page < 5);
      await refuse(newest("latest"));
    },
  };
  for (const [name, reach] of Object.entries(places)) await t.test(name, async () => {
    const room = `refused ${name}`;
    emitted.length = 0;
    roomInfo.rememberJoinedRoomInfo(room, { room_id: room });
    void startDesktopRoomStream(room, "msg_1");
    await settle();
    await reach(room);
    assert.deepEqual(emitted.at(-1), { type: "access_refused", roomIdentifier: room, code: "ROOM_DELETED", httpStatus: 410 });
    assert.equal(types().filter((type) => type === "access_refused").length, 1);
    assert.equal(roomInfo.joinedRoomInfoRemainingMs(room), 0);
    assert.equal(getActiveRoomIdentifier(), null);
    assert.deepEqual(clock.pending(), []);
    assert.deepEqual(held(), []);
  });
});

test("only the codes that a retry cannot fix are refusals", async (t) => {
  for (const [status, body, refused] of [
    [404, { code: "ROOM_NOT_FOUND" }, "ROOM_NOT_FOUND"],
    [503, { code: "ROOM_DELETED" }, "ROOM_DELETED"],
    [404, { code: "OTHER" }, null],
    [503, { code: "OTHER" }, null],
    [401, { code: "ROOM_DELETED" }, null],
    [410, null, null],
  ] as const) await t.test(`${status} ${JSON.stringify(body)}`, async () => {
    emitted.length = 0;
    void startDesktopRoomStream(`code ${status}`, "msg_1");
    await settle();
    await newest("stream").json(body, status);
    const event = emitted.find((candidate) => candidate.type === "access_refused");
    assert.equal(event?.type === "access_refused" ? event.code : null, refused);
    if (!refused) assert.ok(emitted.some((candidate) => candidate.type === "error" && candidate.message === `Room stream failed with HTTP ${status}.`));
    await stopDesktopRoomStream();
  });
});

// --- What each frame becomes ----------------------------------------------

const session = { id: "s1", title: "Work", status: "active" };
const activity = { id: "a1", session_id: "rental_1", type: "patch", created_at: "2026-12-01T00:00:00.000Z", payload: { patch_id: "p1" } };

test("every known frame reaches the renderer and moves the event cursor; its damaged form does neither", async (t) => {
  const frames: Array<[event: string, good: unknown, expected: Record<string, unknown>, damaged: unknown[]]> = [
    ["task_update", { id: "t1", title: "One", status: "open" }, { type: "task_update" }, [{ title: "no id" }, "", "[]", "not json"]],
    ["task_remove", { task_id: "t1" }, { type: "task_remove", taskId: "t1" }, [{ task_id: "" }]],
    ["artifact_update", { artifact_identity_key: "pr:1" }, { type: "artifact_update", artifactIdentityKey: "pr:1", artifact: null }, [{}]],
    ["reasoning_update", { session }, { type: "reasoning_update" }, [{ session: {} }, {}]],
    ["reasoning_remove", { session_id: "s1" }, { type: "reasoning_remove", sessionId: "s1" }, [{}]],
    ["reasoning_remove", { id: "s2" }, { type: "reasoning_remove", sessionId: "s2" }, []],
    ["live_activity_update", { session: { ...session, kind: "live" } }, { type: "live_activity_update" }, [{ session }, { session_id: "s1" }]],
    ["live_activity_remove", { session_id: "s1" }, { type: "live_activity_remove", sessionId: "s1" }, [{}]],
    ["rental_activity", { activity }, { type: "rental_activity" }, [{ activity: {} }]],
    ["rental_patch", { activity }, { type: "rental_patch", patchId: "p1" }, [{ activity: {} }]],
    ["rental_usage", { activity }, { type: "rental_usage", sessionId: "rental_1" }, [{ activity: {} }]],
    ["session_disconnect", {}, { type: "session_disconnect", message: "Room stream disconnected." }, []],
    ["message_info_updated", { message_ids: null }, { type: "resource_invalidation", resource: "message_info" }, [{ message_ids: [""] }, {}]],
    ["message", { id: "msg_7", sender: "ada", text: "hi" }, { type: "message", live: true }, [{ text: "no id" }]],
  ];
  for (const [index, [event, good, expected, damaged]] of frames.entries()) await t.test(`${event} ${index}`, async () => {
    const room = `frame-${index}`;
    const sse = await connect(room, "msg_1", { event_cursor: "c0" });
    acknowledge(room);
    emitted.length = 0;
    await sse.frame(event, { ...(good as object), room_id: "canonical-room" }, "c_good");
    assert.equal(emitted.length, 1);
    assert.partialDeepStrictEqual(emitted[0], { ...expected, roomIdentifier: "canonical-room" });
    for (const payload of damaged) {
      emitted.length = 0;
      await sse.frame(event, payload, "c_bad");
      assert.deepEqual(types(), ["open:gap:verified"], `${event} ${JSON.stringify(payload)}`);
      await newest("catch-up").page([]);
      acknowledge(room);
    }
    await sse.drop();
    await clock.advance(1_000);
    assert.equal(newest("stream").headers.get("Last-Event-ID"), "c_good");
    await stopDesktopRoomStream();
  });
});

test("the renderer hears of the five resources it shows; main's listeners hear of every one", async () => {
  const pointers: string[] = [];
  const sse = await connect("resource-room");
  const unsubscribe = subscribeRoomStreamPointers((pointer) => { pointers.push("resource" in pointer ? pointer.resource : "gap"); });
  try {
    emitted.length = 0;
    const shown = ["agent_work", "wake_rules", "message_reactions", "message_pins", "pages"];
    for (const resource of [...shown, "jobs"]) await sse.frame("resource_invalidation_v1", { room_id: "resource-room", resource });
    assert.deepEqual(emitted, shown.map((resource) => ({ type: "resource_invalidation", roomIdentifier: "resource-room", resource })));
    assert.deepEqual(pointers, [...shown, "jobs"]);
  } finally {
    unsubscribe();
  }
});

test("a delegation pointer wakes main's handler, and a handler that fails harms nothing", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });
  const calls: string[] = [];
  setExecutionDelegationInvalidationHandler((room) => { calls.push(room); return Promise.reject(new Error("daemon away")); });
  const pointers: unknown[] = [];
  const unsubscribe = subscribeRoomStreamPointers((pointer) => { pointers.push(pointer); });
  try {
    const sse = await connect("delegation-room");
    pointers.length = 0;
    emitted.length = 0;
    await sse.frame("resource_invalidation_v1", { room_id: "delegation-room", resource: "execution_delegation" }, "c1");
    assert.deepEqual(calls, ["delegation-room"]);
    assert.deepEqual(emitted, []);
    assert.deepEqual(pointers, [{ roomIds: ["delegation-room"], resource: "execution_delegation" }]);
    assert.deepEqual(warnings, ["Execution delegation invalidation failed: daemon away"]);
    await sse.message("msg_1");
    assert.deepEqual(messageIds(), ["msg_1"]);
  } finally {
    unsubscribe();
    setExecutionDelegationInvalidationHandler(null);
  }
});

// --- A room on this computer ----------------------------------------------

test("a local room reads its messages in order, once each, and asks no server", async () => {
  storageFor = () => ({ effectiveMode: "local" });
  local.pages.push(
    { messages: [{ id: "msg_1" }, { id: "msg_2" }], has_more: true },
    { messages: [{ id: "msg_2" }, { id: "msg_3" }], has_more: false },
  );
  await startDesktopRoomStream("local-room", "msg_0");
  await settle();
  assert.deepEqual(messageIds(), ["msg_1", "msg_2"]);
  await clock.advance(250);
  assert.deepEqual(messageIds(), ["msg_1", "msg_2", "msg_3"], "a message seen before is not repeated");
  assert.deepEqual(local.queries, [{ room: "stored_local-room", after: "msg_0" }, { room: "stored_local-room", after: "msg_2" }]);

  // Unchanged: no query for 10 s. Then an error: reported, and tried again after 2.5 s.
  await clock.advance(250 + 1_500);
  const queries = local.queries.length;
  await clock.advance(7_500);
  assert.equal(local.queries.length, queries);
  local.pages.push(new Error("database is locked"));
  await clock.advance(1_500);
  assert.deepEqual(emitted.at(-1), { type: "error", roomIdentifier: "local-room", message: "database is locked" });
  await clock.advance(2_499);
  assert.equal(local.queries.length, queries + 1);
  await clock.advance(1);
  assert.equal(local.queries.length, queries + 2, "a failed query is tried again although nothing changed");

  await stopDesktopRoomStream();
  local.stamp = "3";
  await clock.advance(60_000);
  assert.equal(local.queries.length, queries + 2);
  assert.deepEqual(clock.pending(), []);
  assert.deepEqual(requests, []);
});

test("a local board sends what changed, and nothing after the room closed", async () => {
  storageFor = () => ({ effectiveMode: "local" });
  await startDesktopRoomStream("local-board");
  await settle();
  const board = local.tasks!;
  assert.equal(board.room, "stored_local-board");
  const task = (id: string, title: string) => ({ id, title }) as DesktopTaskSummary;
  const changes = () => emitted.flatMap((event) => event.type === "task_update" ? [`${event.task.id}=${event.task.title}`]
    : event.type === "task_remove" ? [`-${event.taskId}`] : []);
  board.onTasks([task("t1", "One"), task("t2", "Two")]);
  board.onTasks([task("t2", "Two"), task("t1", "Uno")]);
  board.onTasks([task("t1", "Uno")]);
  assert.deepEqual(changes(), ["t1=One", "t2=Two", "t1=Uno", "-t2"]);
  board.onError(new Error("board away"));
  assert.deepEqual(emitted.at(-1), { type: "error", roomIdentifier: "local-board", message: "board away" });
  const artifact = { identity_key: "pr:1", room_id: "stored_local-board", provider: "github", kind: "pull_request" } as never;
  emitPersistedLocalRoomArtifactUpdate("stored_other", artifact);
  assert.equal(types().includes("artifact_update"), false);
  emitPersistedLocalRoomArtifactUpdate(" stored_local-board ", artifact);
  assert.deepEqual(types().at(-1), "artifact_update");
  emitted.length = 0;
  await stopDesktopRoomStream();
  assert.equal(board.signal.aborted, true);
  board.onTasks([]);
  board.onError(new Error("late"));
  emitPersistedLocalRoomArtifactUpdate("stored_local-board", artifact);
  assert.deepEqual(emitted, []);
});
