import "./isolated-home.js";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  OpenModelProviderAdapter,
  type OpenCodePermissionObservation,
} from "#provider-runtime/agents/open-model-provider-adapter.js";
import type { ProviderHandle } from "#provider-runtime/agents/provider-adapter.js";
import type { ProviderProcessExit } from "#provider-runtime/agents/provider-evidence.js";
import type { NativeExecutionObservation } from "../../shared/execution-protocol.js";
import {
  OpenCodePermissionReplyError,
  OpenCodeServerClient,
  parseOpenCodePermissionEvent,
  type OpenCodePermissionRequest,
} from "#provider-runtime/agents/opencode-server-client.js";
import {
  json,
  createHarness,
  spawnRequest,
  spawnAdapter,
  userMessage,
  assistantWithTool,
  nativeClient,
  compactedTurnTranscript,
} from "./open-model-provider-adapter.fixture.js";

function permissionFixture(id = "per_a", sessionID = "ses_a"): OpenCodePermissionRequest {
  return {
    id, sessionID, permission: "bash", patterns: ["npm test"], metadata: { command: "npm test" }, always: ["npm *"],
    tool: { messageID: "msg_assistant", callID: "call_a" },
  };
}

function permissionTurnMessages(sessionID = "ses_a") {
  const assistant = assistantWithTool("msg_user", "msg_assistant", 10,
    { status: "running", input: { command: "private-command" }, output: "private-output" }, "call_a");
  assistant.info.sessionID = sessionID;
  Object.assign(assistant.parts[0]!, { sessionID, messageID: "msg_assistant" });
  const user = userMessage("msg_user"); user.info.sessionID = sessionID;
  user.parts.push({ type: "text", text: "private-user-prompt" });
  return { assistant, user };
}

test("OpenCode permission correlation reads only the exact assistant and user messages and returns structural linkage", async () => {
  const { assistant, user } = permissionTurnMessages();
  const paths: string[] = []; let fences = 0;
  const client = nativeClient(async (input, init) => {
    const url = new URL(input); paths.push(url.pathname);
    assert.equal(init?.method ?? "GET", "GET"); assert.equal(url.search, ""); assert.ok(init?.signal);
    assert.equal(new Headers(init?.headers).get("authorization"), `Basic ${Buffer.from("opencode:client-test").toString("base64")}`);
    assert.equal(fences, paths.length, "instance fence precedes each exact read");
    return json(paths.length === 1 ? assistant : user);
  });
  const expected = permissionFixture(); expected.permission = "external_directory";
  const correlation = await client.correlatePermissionTurn("ses_a", expected, () => { fences += 1; });
  assert.deepEqual(correlation, { outcome: "correlated", requestId: "per_a", providerContinuationId: "ses_a",
    providerTurnId: "msg_user", assistantMessageId: "msg_assistant", callId: "call_a" });
  assert.deepEqual(paths, ["/session/ses_a/message/msg_assistant", "/session/ses_a/message/msg_user"]);
  assert.equal(fences, 3, "the parent response is fenced too");
  assert.doesNotMatch(JSON.stringify(correlation), /private-|metadata|command|patterns|output/);
});

test("OpenCode permission correlation refuses missing tool and foreign or malformed requests without reading", async () => {
  let reads = 0; const client = nativeClient(async () => { reads += 1; return json({}); });
  const withoutTool = permissionFixture(); delete withoutTool.tool;
  for (const [session, request] of [
    ["", permissionFixture()], ["ses_other", permissionFixture()], ["ses_a", withoutTool],
    ["ses_a", null], ["ses_a", {}], ["ses_a", { ...permissionFixture(), id: "" }],
    ["ses_a", { ...permissionFixture(), metadata: [] }], ["ses_a", { ...permissionFixture(), patterns: [1] }],
    ["ses_a", { ...permissionFixture(), tool: null }],
    ["ses_a", { ...permissionFixture(), tool: { messageID: " ", callID: "call_a" } }],
    ["ses_a", { ...permissionFixture(), tool: { messageID: "msg_assistant", callID: "" } }],
  ] as Array<[string, unknown]>) {
    assert.deepEqual(await client.correlatePermissionTurn(session, request as OpenCodePermissionRequest), { outcome: "correlation_unproven" });
  }
  assert.equal(reads, 0);
});

test("OpenCode permission correlation rejects malformed, ambiguous, and foreign message links", async () => {
  const { assistant, user } = permissionTurnMessages(); const part = assistant.parts[0]!;
  const badAssistants: Array<[string, unknown]> = [
    ["missing envelope", null], ["array envelope", [assistant]], ["missing info", { parts: assistant.parts }],
    ...[{ id: "other" }, { sessionID: "other" }, { sessionID: undefined }, { role: "user" },
      { parentID: undefined }, { parentID: " " }, { parentID: "msg_assistant" }].map(change =>
      [JSON.stringify(change), { ...assistant, info: { ...assistant.info, ...change } }] as [string, unknown]),
    ["missing parts", { info: assistant.info }], ["nonarray parts", { ...assistant, parts: {} }],
    ["no tool part", { ...assistant, parts: [null] }],
    ...[{ id: "" }, { id: undefined }, { type: "text" }, { callID: "other" }, { sessionID: "other" },
      { sessionID: undefined }, { messageID: "other" }, { messageID: undefined }].map(change =>
      [JSON.stringify(change), { ...assistant, parts: [{ ...part, ...change }] }] as [string, unknown]),
    ["duplicate call", { ...assistant, parts: [part, { ...part, id: "second-tool-part" }] }],
  ];
  for (const [name, response] of badAssistants) {
    let reads = 0; const client = nativeClient(async () => { reads += 1; return json(response); });
    assert.deepEqual(await client.correlatePermissionTurn("ses_a", permissionFixture()), { outcome: "correlation_unproven" }, name);
    assert.equal(reads, 1, `${name}: invalid assistant cannot authorize a parent lookup`);
  }
  for (const response of [null, [], {}, ...[{ id: "other" }, { sessionID: "other" }, { sessionID: undefined },
    { role: "assistant" }, { role: undefined }].map(change => ({ ...user, info: { ...user.info, ...change } }))]) {
    let reads = 0; const client = nativeClient(async () => json(++reads === 1 ? assistant : response));
    assert.deepEqual(await client.correlatePermissionTurn("ses_a", permissionFixture()), { outcome: "correlation_unproven" });
    assert.equal(reads, 2);
  }
});

test("OpenCode permission correlation treats missing messages and failed reads as unproven without retry or continuation loss", async () => {
  const { assistant } = permissionTurnMessages();
  for (const hop of [1, 2]) {
    for (const failure of ["404", "401", "500", "bad_json", "transport"] as const) {
      let reads = 0;
      const client = nativeClient(async () => {
        if (++reads !== hop) return json(assistant);
        if (failure === "transport") throw new Error("private-transport-error");
        if (failure === "bad_json") return new Response("private-malformed-body", { status: 200 });
        return json({ error: "private-missing-message" }, Number(failure));
      });
      assert.deepEqual(await client.correlatePermissionTurn("ses_a", permissionFixture()), { outcome: "correlation_unproven" }, `${failure} hop ${hop}`);
      assert.equal(reads, hop, "lookup never retries, lists sessions, or repairs a continuation");
    }
  }
});

test("OpenCode permission correlation snapshots native request identity before awaiting either message", async () => {
  const expected = permissionFixture(); const { assistant, user } = permissionTurnMessages(); const paths: string[] = [];
  const client = nativeClient(async (input) => {
    paths.push(new URL(input).pathname);
    if (paths.length === 1) {
      expected.id = "replacement-request"; expected.sessionID = "replacement-session";
      expected.tool!.messageID = "replacement-message"; expected.tool!.callID = "replacement-call";
      await Promise.resolve(); return json(assistant);
    }
    return json(user);
  });
  assert.deepEqual(await client.correlatePermissionTurn("ses_a", expected), { outcome: "correlated", requestId: "per_a",
    providerContinuationId: "ses_a", providerTurnId: "msg_user", assistantMessageId: "msg_assistant", callId: "call_a" });
  assert.deepEqual(paths, ["/session/ses_a/message/msg_assistant", "/session/ses_a/message/msg_user"]);
});

test("OpenCode permission correlation links a step after a compaction to the room turn it continues", async () => {
  for (const replay of [false, true]) {
    const followUp = replay ? "msg_replay" : "msg_continue";
    const assistant = assistantWithTool(followUp, "msg_assistant", 40,
      { status: "running", input: { filePath: "src/app.mjs" } }, "call_a", "write");
    assistant.info.sessionID = "ses_a";
    Object.assign(assistant.parts[0]!, { sessionID: "ses_a", messageID: "msg_assistant" });
    const transcript = compactedTurnTranscript("msg_user", { replay, sessionID: "ses_a", after: [assistant] });
    const byId = new Map(transcript.map((message) => [String(message.info.id), message]));
    const reads: string[] = []; let fences = 0;
    const client = nativeClient(async (input) => {
      const url = new URL(input); reads.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/session/ses_a/message") return json(transcript);
      const found = byId.get(decodeURIComponent(url.pathname.split("/").at(-1)!));
      return found ? json(found) : json({ error: "missing" }, 404);
    });
    const expected = { ...permissionFixture(), permission: "edit" };

    assert.deepEqual(await client.correlatePermissionTurn("ses_a", expected), { outcome: "correlated", requestId: "per_a",
      providerContinuationId: "ses_a", providerTurnId: followUp, assistantMessageId: "msg_assistant", callId: "call_a" },
    "without an expected turn, the parent message is all the linkage there is");
    assert.equal(reads.length, 2);

    reads.length = 0;
    assert.deepEqual(await client.correlatePermissionTurn("ses_a", expected, () => { fences += 1; }, "msg_user"), {
      outcome: "correlated", requestId: "per_a", providerContinuationId: "ses_a", providerTurnId: "msg_user",
      assistantMessageId: "msg_assistant", callId: "call_a" }, `${followUp} belongs to the prompt it follows`);
    assert.deepEqual(reads, ["/session/ses_a/message/msg_assistant", `/session/ses_a/message/${followUp}`,
      "/session/ses_a/message?limit=128"]);
    assert.equal(fences, 4, "the transcript read is fenced too");

    reads.length = 0;
    assert.equal((await client.correlatePermissionTurn("ses_a", expected, undefined, followUp) as { providerTurnId?: string }).providerTurnId,
      followUp, "an exact parent needs no transcript");
    assert.equal(reads.length, 2);
  }
});

test("OpenCode permission correlation does not carry a step across another prompt or a failed compaction", async () => {
  const cases: Array<[string, Parameters<typeof compactedTurnTranscript>[1]]> = [
    ["a later prompt", { promptBeforeCompaction: "msg_user_2" }],
    ["a failed summary", { failedSummary: true }],
  ];
  for (const [name, options] of cases) {
    const assistant = assistantWithTool("msg_continue", "msg_assistant", 40, { status: "running", input: {} }, "call_a", "write");
    assistant.info.sessionID = "ses_a";
    Object.assign(assistant.parts[0]!, { sessionID: "ses_a", messageID: "msg_assistant" });
    const transcript = compactedTurnTranscript("msg_user", { ...options, sessionID: "ses_a", after: [assistant] });
    const byId = new Map(transcript.map((message) => [String(message.info.id), message]));
    const client = nativeClient(async (input) => {
      const url = new URL(input);
      if (url.pathname === "/session/ses_a/message") return json(transcript);
      const found = byId.get(decodeURIComponent(url.pathname.split("/").at(-1)!));
      return found ? json(found) : json({ error: "missing" }, 404);
    });
    const correlation = await client.correlatePermissionTurn("ses_a", permissionFixture(), undefined, "msg_user");
    assert.equal((correlation as { providerTurnId?: string }).providerTurnId, "msg_continue", name);
  }
  // A transcript that cannot be read proves nothing.
  const { assistant, user } = permissionTurnMessages();
  const client = nativeClient(async (input) => {
    const url = new URL(input);
    if (url.pathname === "/session/ses_a/message") return json({ error: "gone" }, 500);
    return json(url.pathname.endsWith("msg_assistant") ? assistant : user);
  });
  assert.deepEqual(await client.correlatePermissionTurn("ses_a", permissionFixture(), undefined, "msg_other"),
    { outcome: "correlation_unproven" });
});

test("Open Model permission correlation fences process and continuation loss before and during either exact read", async (t) => {
  for (const hop of [0, 1, 2]) {
    for (const loss of ["process_replaced", "process_unknown", "process_exited", "continuation_repaired", "instance_disposed"] as const) {
      await t.test(`${loss} at hop ${hop}`, async (t) => {
        const harness = createHarness(); let identity: string | null | undefined = "opencode-birth-6101";
        const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-permission-correlation-"));
        t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
        const { assistant, user } = permissionTurnMessages("session-open-model-1");
        let reads = 0; let release!: () => void; let readStarted!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const started = new Promise<void>(resolve => { readStarted = resolve; });
        const adapter = new OpenModelProviderAdapter({ runtimeRoot, dependencies: {
          ...harness.dependencies, getProcessIdentity: () => identity,
          fetch: async (input, init) => {
            const match = new URL(input).pathname.match(/^\/session\/[^/]+\/message\/([^/]+)$/);
            if (!match) return harness.dependencies.fetch(input, init);
            if (++reads === hop) { readStarted(); await held; }
            return json(match[1] === "msg_assistant" ? assistant : user);
          },
        } });
        const handle = await adapter.spawn(spawnRequest());
        const expected = permissionFixture("per_a", handle.providerContinuationId!);
        const observations: NativeExecutionObservation[] = []; adapter.onExecution(handle, event => observations.push(event));
        const observer = new AbortController(); let observing: Promise<void> | undefined;
        if (loss === "instance_disposed") {
          let ready!: () => void; const snapshot = new Promise<void>(resolve => { ready = resolve; });
          observing = adapter.observePermissions(handle, event => { if (event.type === "snapshot") ready(); }, observer.signal);
          await snapshot;
        }
        const invalidate = async () => {
          if (loss === "process_replaced") identity = "replacement-birth";
          else if (loss === "process_unknown") identity = undefined;
          else if (loss === "process_exited") identity = null;
          else if (loss === "continuation_repaired") {
            await adapter.repairContinuation(handle, { ...spawnRequest(), expectedProviderContinuationId: handle.providerContinuationId!, forceReplacement: true }, { checkpointReplacement: async () => {} });
          } else { harness.sendEvent({ type: "server.instance.disposed", properties: {} }); await observing; }
        };
        try {
          if (hop === 0) await invalidate();
          const pending = adapter.correlatePermissionTurn(handle, expected);
          if (hop > 0) { await started; await invalidate(); }
          const factsBeforeRelease = observations.length; const stateBeforeRelease = handle.observedState();
          release();
          assert.deepEqual(await pending, { outcome: "correlation_unproven" });
          assert.equal(reads, hop);
          assert.equal(observations.length, factsBeforeRelease, "lookup itself never publishes liveness or execution facts");
          assert.equal(handle.observedState(), stateBeforeRelease);
          assert.deepEqual(harness.permissionReplies, []); assert.deepEqual(harness.promptBodies, []);
          assert.deepEqual(harness.aborts, []); assert.deepEqual(harness.signals, []); assert.equal(harness.launches.length, 1);
        } finally { release(); observer.abort(); await observing; }
      });
    }
  }
});

test("Open Model permission correlation does not use current-turn guesses and rejects foreign, changed, or stopping handles", async (t) => {
  const harness = createHarness(); const { assistant, user } = permissionTurnMessages("session-open-model-1");
  const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-permission-correlation-handle-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  let reads = 0; let changeConnection = false; let missingMessage: string | null = null;
  let finishExit!: (exit: ProviderProcessExit) => void;
  const exited = new Promise<ProviderProcessExit>(resolve => { finishExit = resolve; });
  const adapter = new OpenModelProviderAdapter({ runtimeRoot, dependencies: {
    ...harness.dependencies, observeProcessExit: () => exited,
    fetch: async (input, init) => {
      const match = new URL(input).pathname.match(/^\/session\/[^/]+\/message\/([^/]+)$/);
      if (!match) return harness.dependencies.fetch(input, init);
      reads += 1;
      if (changeConnection) {
        const connection = handle.providerConnection;
        assert.ok(connection && "url" in connection);
        connection.url = "http://127.0.0.1:9999";
      }
      if (match[1] === missingMessage) return json({ error: "message missing" }, 404);
      return json(match[1] === "msg_assistant" ? assistant : user);
    },
  } });
  const handle: ProviderHandle = await adapter.spawn(spawnRequest());
  const expected = permissionFixture("per_a", handle.providerContinuationId!);
  const observations: NativeExecutionObservation[] = []; adapter.onExecution(handle, event => observations.push(event));
  const initialObservationCount = observations.length;
  (handle as unknown as { activeRoomTurnId: string }).activeRoomTurnId = "unrelated-current-turn";
  assert.deepEqual(await adapter.correlatePermissionTurn(handle, expected), { outcome: "correlated", requestId: "per_a",
    providerContinuationId: handle.providerContinuationId, providerTurnId: "msg_user", assistantMessageId: "msg_assistant", callId: "call_a" });
  assert.equal(reads, 2); assert.equal(observations.length, initialObservationCount);
  for (const foreign of [{ ...handle }, { ...handle, workAttemptId: "foreign" }]) {
    assert.deepEqual(await adapter.correlatePermissionTurn(foreign, expected), { outcome: "correlation_unproven" });
  }
  assert.equal(reads, 2);
  for (const message of ["msg_assistant", "msg_user"]) {
    missingMessage = message; const state = handle.observedState();
    assert.deepEqual(await adapter.correlatePermissionTurn(handle, expected), { outcome: "correlation_unproven" });
    assert.equal(handle.observedState(), state); assert.equal(observations.length, initialObservationCount);
    assert.deepEqual(harness.permissionReplies, []); assert.deepEqual(harness.promptBodies, []);
    assert.deepEqual(harness.aborts, []); assert.deepEqual(harness.signals, []);
    assert.equal(harness.launches.length, 1, "missing messages never repair or restart the native session");
  }
  missingMessage = null;
  assert.equal(reads, 5);
  changeConnection = true;
  assert.deepEqual(await adapter.correlatePermissionTurn(handle, expected), { outcome: "correlation_unproven" });
  assert.equal(reads, 6); assert.equal(observations.length, initialObservationCount);
  const stopped = adapter.stop(handle, { force: true });
  assert.equal(handle.observedState(), "stopping");
  assert.deepEqual(await adapter.correlatePermissionTurn(handle, expected), { outcome: "correlation_unproven" });
  finishExit({ type: "exit", code: null, signal: "SIGKILL" }); await stopped;
  assert.deepEqual(await adapter.correlatePermissionTurn(handle, expected), { outcome: "correlation_unproven" });
  assert.equal(reads, 6); assert.deepEqual(harness.permissionReplies, []); assert.deepEqual(harness.promptBodies, []);
  assert.deepEqual(harness.aborts, []); assert.equal(harness.signals.length, 1, "only the explicitly requested stop signals a process");
});

test("Open Model permission correlation rechecks the exact instance after the client promise resolves", async (t) => {
  const harness = createHarness(); let identity = "opencode-birth-6101";
  const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-permission-correlation-return-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const adapter = new OpenModelProviderAdapter({ runtimeRoot, dependencies: {
    ...harness.dependencies, getProcessIdentity: () => identity,
  } });
  const handle = await adapter.spawn(spawnRequest());
  const client = (handle as unknown as { client: OpenCodeServerClient }).client;
  const observations: NativeExecutionObservation[] = []; adapter.onExecution(handle, event => observations.push(event));
  const initialObservationCount = observations.length;
  client.correlatePermissionTurn = async (sessionId, request, assertCurrentInstance) => {
    assert.ok(assertCurrentInstance); assertCurrentInstance();
    queueMicrotask(() => { identity = "replacement-birth"; });
    return { outcome: "correlated", requestId: request.id, providerContinuationId: sessionId,
      providerTurnId: "msg_user", assistantMessageId: "msg_assistant", callId: "call_a" };
  };
  const state = handle.observedState();
  assert.deepEqual(await adapter.correlatePermissionTurn(handle, permissionFixture("per_a", handle.providerContinuationId!)),
    { outcome: "correlation_unproven" });
  assert.equal(handle.observedState(), state); assert.equal(observations.length, initialObservationCount);
  assert.deepEqual(harness.permissionReplies, []); assert.deepEqual(harness.promptBodies, []);
  assert.deepEqual(harness.aborts, []); assert.deepEqual(harness.signals, []);
});

test("OpenCode client parses permission SSE records strictly without changing unrelated event handling", async () => {
  const harness = createHarness();
  const asked = { type: "permission.asked", properties: permissionFixture() };
  const replied = { type: "permission.replied", properties: { sessionID: "ses_a", requestID: "per_a", reply: "once" } };
  harness.setStreamEvents([asked, replied]);
  const controller = new AbortController();
  const events = nativeClient(harness.dependencies.fetch).events(controller.signal);
  try {
    assert.equal(parseOpenCodePermissionEvent((await events.next()).value!), null, "server.connected is not a permission");
    assert.deepEqual(parseOpenCodePermissionEvent((await events.next()).value!), asked);
    assert.deepEqual(parseOpenCodePermissionEvent((await events.next()).value!), replied);
  } finally {
    controller.abort();
    await events.return(undefined);
  }
  for (const properties of [null, {}, { ...permissionFixture(), patterns: [1] }, { ...permissionFixture(), tool: null },
    { ...permissionFixture(), metadata: [] }, { ...permissionFixture(), tool: { messageID: "msg_a" } }]) {
    assert.throws(() => parseOpenCodePermissionEvent({ type: "permission.asked", properties }), /malformed permission request/);
  }
  for (const reply of ["always", "reject"]) {
    assert.equal(parseOpenCodePermissionEvent({ ...replied, properties: { ...replied.properties, reply } })?.type, "permission.replied");
  }
  for (const reply of ["allow", ["once"], null]) {
    assert.throws(() => parseOpenCodePermissionEvent({ ...replied, properties: { ...replied.properties, reply } }), /malformed permission reply/);
  }
  const withoutTool = permissionFixture();
  delete withoutTool.tool;
  assert.deepEqual(parseOpenCodePermissionEvent({ type: "permission.asked", properties: withoutTool }), { type: "permission.asked", properties: withoutTool });
});

test("OpenCode client validates the complete permission list and filters the exact session", async () => {
  const harness = createHarness();
  const client = nativeClient(harness.dependencies.fetch);
  harness.setPermissions([permissionFixture(), permissionFixture("per_b", "ses_b")]);
  assert.deepEqual(await client.listPendingPermissions("ses_a"), [permissionFixture()]);
  assert.deepEqual(await client.listPendingPermissions("ses_absent"), []);
  await assert.rejects(client.listPendingPermissions(""), /exact OpenCode session/);
  for (const value of [null, {}, [permissionFixture(), {}], [permissionFixture(), permissionFixture("per_a", "ses_b")]]) {
    harness.setPermissions(value);
    await assert.rejects(client.listPendingPermissions("ses_a"), /malformed|duplicate/);
  }
});

test("OpenCode client uses once or native session-wide reject without widening the launch policy", async () => {
  const harness = createHarness();
  const client = nativeClient(harness.dependencies.fetch);
  harness.setPermissions([permissionFixture(), permissionFixture("per_b"), permissionFixture("per_c", "ses_c")]);
  assert.deepEqual(await client.replyPermission("ses_a", permissionFixture(), "once"), { outcome: "processed", nativeScope: "request" });
  assert.deepEqual(await client.listPendingPermissions("ses_a"), [permissionFixture("per_b")]);
  harness.setPermissions([permissionFixture(), permissionFixture("per_b"), permissionFixture("per_c", "ses_c")]);
  assert.deepEqual(await client.replyPermission("ses_a", permissionFixture(), "reject"), { outcome: "processed", nativeScope: "session_pending" });
  assert.deepEqual(await client.listPendingPermissions("ses_a"), []);
  assert.deepEqual(await client.listPendingPermissions("ses_c"), [permissionFixture("per_c", "ses_c")]);
  assert.deepEqual(harness.permissionReplies, [{ requestId: "per_a", reply: "once" }, { requestId: "per_a", reply: "reject" }]);
  assert.equal(harness.launches.length, 0);
  assert.deepEqual(harness.signals, []);
  assert.deepEqual(harness.aborts, []);
});

test("OpenCode client refuses foreign, missing, widened, or changed permission requests before POST", async () => {
  const harness = createHarness();
  const client = nativeClient(harness.dependencies.fetch);
  harness.setPermissions([permissionFixture()]);
  await assert.rejects(client.replyPermission("ses_b", permissionFixture(), "once"), /exact session/);
  await assert.rejects(client.replyPermission("ses_a", permissionFixture(), "always" as "once"), /once or reject/);
  harness.setPermissions([permissionFixture("per_a", "ses_b")]);
  await assert.rejects(client.replyPermission("ses_a", permissionFixture(), "once"), (error: unknown) =>
    error instanceof OpenCodePermissionReplyError && error.outcome === "not_pending");
  for (const changed of [
    { ...permissionFixture(), metadata: { command: "npm publish" } },
    { ...permissionFixture(), patterns: ["npm publish"] },
    { ...permissionFixture(), tool: { messageID: "msg_other", callID: "call_a" } },
  ]) {
    harness.setPermissions([changed]);
    await assert.rejects(client.replyPermission("ses_a", permissionFixture(), "once"), (error: unknown) =>
      error instanceof OpenCodePermissionReplyError && error.outcome === "request_changed");
  }
  assert.deepEqual(harness.permissionReplies, []);
});

test("OpenCode client snapshots expected permission fields before the re-list await", async () => {
  const expected = permissionFixture();
  let returnList!: (response: Response) => void;
  let posts = 0;
  const client = nativeClient(async (_input, init) => {
    if (init?.method === "POST") { posts += 1; return json(true); }
    return await new Promise<Response>((resolve) => { returnList = resolve; });
  });
  const reply = client.replyPermission("ses_a", expected, "once");
  expected.metadata.command = "npm publish";
  returnList(json([expected]));
  await assert.rejects(reply, (error: unknown) => error instanceof OpenCodePermissionReplyError && error.outcome === "request_changed");
  assert.equal(posts, 0, "mutating the caller snapshot cannot authorize newly listed parameters");
});

test("OpenCode client preserves uncertain permission dispatch and does not retry it", async () => {
  for (const response of [() => json(false), () => json({ message: "private provider detail" }, 500),
    () => { throw new Error("private transport detail"); }]) {
    let posts = 0;
    const client = nativeClient(async (_input, init) => {
      if (init?.method !== "POST") return json([permissionFixture()]);
      posts += 1;
      return response();
    });
    await assert.rejects(client.replyPermission("ses_a", permissionFixture(), "once"), (error: unknown) => {
      assert.ok(error instanceof OpenCodePermissionReplyError);
      assert.equal(error.outcome, "uncertain");
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    assert.equal(posts, 1);
  }
  const missing = nativeClient(async (_input, init) => init?.method === "POST"
    ? json({ _tag: "PermissionNotFoundError", requestID: "per_a" }, 404)
    : json([permissionFixture()]));
  await assert.rejects(missing.replyPermission("ses_a", permissionFixture(), "once"), (error: unknown) =>
    error instanceof OpenCodePermissionReplyError && error.outcome === "not_pending");
});

test("Open Model permission dispatch fences the awaited broker hook before native POST", async () => {
  const harness = createHarness();
  let identity: string | undefined = "opencode-birth-6101";
  const root = await mkdtemp(join(tmpdir(), "letagents-permission-hook-"));
  try {
    const adapter = new OpenModelProviderAdapter({ runtimeRoot: root, dependencies: { ...harness.dependencies, getProcessIdentity: () => identity } });
    const handle = await adapter.spawn(spawnRequest());
    const expected = permissionFixture("per_hook", handle.providerContinuationId!);
    harness.setPermissions([expected]);
    let syncChecks = 0;
    await assert.rejects(adapter.replyPermission(handle, expected, "once", {
      beforeNativeDispatch: async () => { identity = undefined; }, assertNativeDispatch: () => { syncChecks++; },
    }), { outcome: "not_dispatched" });
    assert.equal(syncChecks, 0); assert.equal(harness.permissionReplies.length, 0);
    identity = "opencode-birth-6101";
    await assert.rejects(adapter.replyPermission(handle, expected, "once", {
      beforeNativeDispatch: async () => {}, assertNativeDispatch: () => { throw new Error("broker closed"); },
    }), /broker closed/);
    assert.equal(harness.permissionReplies.length, 0);
    await adapter.replyPermission(handle, expected, "once", {
      beforeNativeDispatch: async () => {}, assertNativeDispatch: () => { syncChecks++; },
    });
    assert.equal(syncChecks, 1); assert.equal(harness.permissionReplies.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Open Model decisions use the exact live handle and retain native once/reject scope without other actions", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const first = permissionFixture("per_first", handle.providerContinuationId!);
  const second = permissionFixture("per_second", handle.providerContinuationId!);
  const foreign = permissionFixture("per_foreign", "another-session");
  const observations: NativeExecutionObservation[] = [];
  adapter.onExecution(handle, (event) => observations.push(event));
  harness.setPermissions([first, second, foreign]);
  await assert.rejects(adapter.replyPermission(handle, foreign, "once"), /exact session/);
  await assert.rejects(adapter.replyPermission(handle, first, "always" as "once"), /once or reject/);
  assert.deepEqual(await adapter.replyPermission(handle, first, "once"), { outcome: "processed", nativeScope: "request" });
  await assert.rejects(adapter.replyPermission(handle, first, "once"), (error: unknown) =>
    error instanceof OpenCodePermissionReplyError && error.outcome === "not_pending");
  assert.deepEqual(await adapter.replyPermission(handle, second, "reject"), { outcome: "processed", nativeScope: "session_pending" });
  assert.deepEqual(await nativeClient(harness.dependencies.fetch).listPendingPermissions(foreign.sessionID), [foreign]);
  assert.deepEqual(harness.permissionReplies, [{ requestId: first.id, reply: "once" }, { requestId: second.id, reply: "reject" }]);
  assert.deepEqual(observations.map(({ fact }) => fact), [{
    domain: "runtime",
    kind: "state_changed",
    state: "ready",
    sideEffects: "none",
  }], "native approval data never enters execution facts");
  assert.deepEqual(harness.promptBodies, []);
  assert.deepEqual(harness.aborts, []);
  assert.deepEqual(harness.signals, []);
  assert.equal(harness.launches.length, 1);
  assert.equal(adapter.capabilities().permissionPromptBridging, false);
});

test("Open Model fences permission decisions before lookup and again after its awaited result", async (t) => {
  for (const phase of ["before", "during_get"] as const) {
    for (const loss of ["process_replaced", "process_unverifiable", "process_exited", "continuation_repaired", "instance_disposed"] as const) {
      await t.test(`${loss} ${phase}`, async () => {
        const harness = createHarness();
        let identity: string | null | undefined = "opencode-birth-6101";
        let holdList = false;
        let reads = 0;
        let releaseList!: (response: Response) => void;
        let startedList!: () => void;
        const started = new Promise<void>((resolve) => { startedList = resolve; });
        const adapter = new OpenModelProviderAdapter({ runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-permission-fence-")), dependencies: {
          ...harness.dependencies,
          getProcessIdentity: () => identity,
          fetch: (input, init) => {
            if (new URL(input).pathname === "/permission") {
              reads += 1;
              if (holdList) { startedList(); return new Promise((resolve) => { releaseList = resolve; }); }
            }
            return harness.dependencies.fetch(input, init);
          },
        } });
        const handle = await adapter.spawn(spawnRequest());
        const expected = permissionFixture("per_old", handle.providerContinuationId!);
        harness.setPermissions([expected]);
        const observer = new AbortController();
        let observing: Promise<void> | undefined;
        if (loss === "instance_disposed") {
          let snapshot!: () => void;
          const ready = new Promise<void>((resolve) => { snapshot = resolve; });
          observing = adapter.observePermissions(handle, (event) => { if (event.type === "snapshot") snapshot(); }, observer.signal);
          await ready;
        }
        const invalidate = async () => {
          if (loss === "process_replaced") identity = "different-process-birth";
          else if (loss === "process_unverifiable") identity = undefined;
          else if (loss === "process_exited") identity = null;
          else if (loss === "continuation_repaired") {
            await adapter.repairContinuation(handle, { ...spawnRequest(), expectedProviderContinuationId: handle.providerContinuationId!, forceReplacement: true }, { checkpointReplacement: async () => {} });
          } else {
            harness.sendEvent({ type: "server.instance.disposed", properties: {} });
            await observing;
          }
        };
        try {
          const baselineReads = reads;
          if (phase === "before") await invalidate();
          holdList = phase === "during_get";
          const rejected = assert.rejects(adapter.replyPermission(handle, expected, "once"), (error: unknown) =>
            error instanceof OpenCodePermissionReplyError && error.outcome === "not_dispatched");
          if (phase === "during_get") {
            await started;
            await invalidate();
            releaseList(json([expected]));
          }
          await rejected;
          assert.equal(reads - baselineReads, phase === "before" ? 0 : 1);
          assert.deepEqual(harness.permissionReplies, []);
          assert.deepEqual(harness.promptBodies, []);
          assert.deepEqual(harness.signals, []);
          assert.deepEqual(harness.aborts, []);
          assert.equal(harness.launches.length, 1);
        } finally { observer.abort(); await observing; }
      });
    }
  }
});

test("Open Model cannot approve a stopping or already stopped provider", async () => {
  const harness = createHarness();
  let finishExit!: (exit: ProviderProcessExit) => void;
  const exited = new Promise<ProviderProcessExit>((resolve) => { finishExit = resolve; });
  const adapter = new OpenModelProviderAdapter({ runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-permission-stop-")), dependencies: {
    ...harness.dependencies, observeProcessExit: () => exited,
  } });
  const handle = await adapter.spawn(spawnRequest());
  const expected = permissionFixture("per_old", handle.providerContinuationId!);
  harness.setPermissions([expected]);
  const stopped = adapter.stop(handle, { force: true });
  assert.equal(handle.observedState(), "stopping");
  const refuses = () => assert.rejects(adapter.replyPermission(handle, expected, "once"), (error: unknown) =>
    error instanceof OpenCodePermissionReplyError && error.outcome === "not_dispatched");
  await refuses();
  finishExit({ type: "exit", code: null, signal: "SIGKILL" });
  await stopped;
  await refuses();
  assert.deepEqual(harness.permissionReplies, []);
});

test("Open Model preserves uncertainty when provider identity changes after permission POST", async (t) => {
  for (const outcome of ["processed", "missing", "response_lost", "body_replaced", "unverifiable", "single_unverifiable_probe", "continuation_repaired"] as const) {
    await t.test(outcome, async () => {
      const harness = createHarness();
      let identity: string | undefined = "opencode-birth-6101";
      let missNextProof = false;
      let afterPost!: () => Promise<void>;
      const adapter = new OpenModelProviderAdapter({ runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-permission-uncertain-")), dependencies: {
        ...harness.dependencies,
        getProcessIdentity: () => {
          if (missNextProof) { missNextProof = false; return undefined; }
          return identity;
        },
        fetch: async (input, init) => {
          const response = await harness.dependencies.fetch(input, init);
          if (!new URL(input).pathname.endsWith("/reply")) return response;
          if (outcome === "body_replaced") {
            return new Response(new ReadableStream({ start(controller) {
              queueMicrotask(() => { identity = "new-birth"; controller.enqueue(new TextEncoder().encode("true")); controller.close(); });
            } }));
          }
          await afterPost();
          if (outcome === "response_lost") throw new Error("private transport detail");
          return outcome === "missing" ? json({}, 404) : response;
        },
      } });
      const handle = await adapter.spawn(spawnRequest());
      const expected = permissionFixture("per_old", handle.providerContinuationId!);
      harness.setPermissions([expected]);
      afterPost = async () => {
        if (outcome === "continuation_repaired") {
          await adapter.repairContinuation(handle, { ...spawnRequest(), expectedProviderContinuationId: handle.providerContinuationId!, forceReplacement: true }, { checkpointReplacement: async () => {} });
        } else if (outcome === "single_unverifiable_probe") missNextProof = true;
        else identity = outcome === "unverifiable" ? undefined : "new-birth";
      };
      await assert.rejects(adapter.replyPermission(handle, expected, "once"), (error: unknown) => {
        assert.ok(error instanceof OpenCodePermissionReplyError);
        assert.equal(error.outcome, "uncertain");
        assert.doesNotMatch(error.message, /private/);
        return true;
      });
      assert.equal(harness.permissionReplies.length, 1, "never replay an ambiguous decision");
      assert.deepEqual(harness.promptBodies, []);
      assert.deepEqual(harness.signals, []);
      assert.deepEqual(harness.aborts, []);
      assert.equal(harness.launches.length, 1);
    });
  }
});

test("Open Model permission observation re-lists after reconnect and never makes decisions or native turns", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const first = permissionFixture("per_first", handle.providerContinuationId!);
  const second = permissionFixture("per_second", handle.providerContinuationId!);
  harness.setPermissions([first, permissionFixture("per_other", "other-session")]);
  const events: OpenCodePermissionObservation[] = [];
  const controller = new AbortController();
  let sawFirst!: () => void;
  const firstSnapshot = new Promise<void>((resolve) => { sawFirst = resolve; });
  let sawSecond!: () => void;
  const secondSnapshot = new Promise<void>((resolve) => { sawSecond = resolve; });
  const observing = adapter.observePermissions(handle, (event) => {
    events.push(event);
    if (event.type !== "snapshot") return;
    if (event.requests[0]?.id === first.id) sawFirst();
    if (event.requests[0]?.id === second.id) { sawSecond(); controller.abort(); }
  }, controller.signal);
  await firstSnapshot;
  harness.setPermissions([second]);
  harness.closeEvents();
  await secondSnapshot;
  await observing;
  assert.deepEqual(events.filter((event) => event.type === "snapshot").map((event) => event.requests.map((request) => request.id)), [[first.id], [second.id]]);
  assert.equal(harness.eventConnections, 2);
  assert.equal(harness.activeEventStreams, 0);
  assert.deepEqual(harness.permissionReplies, []);
  assert.deepEqual(harness.promptBodies, []);
  assert.deepEqual(harness.aborts, []);
  assert.deepEqual(harness.signals, []);
  assert.equal(harness.launches.length, 1);
});

test("Open Model consumes permission SSE while the initial list is pending and discards the overtaken snapshot", async () => {
  const harness = createHarness();
  const first = permissionFixture("per_old", "session-open-model-1");
  const second = permissionFixture("per_new", "session-open-model-1");
  let releaseFirst!: (value: Response) => void;
  let startedFirst!: () => void;
  const started = new Promise<void>((resolve) => { startedFirst = resolve; });
  let reads = 0;
  const adapter = new OpenModelProviderAdapter({ runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-permission-race-")), dependencies: {
    ...harness.dependencies,
    fetch: (input, init) => {
      if (new URL(input).pathname === "/permission" && ++reads === 1) {
        startedFirst();
        return new Promise((resolve) => { releaseFirst = resolve; });
      }
      return harness.dependencies.fetch(input, init);
    },
  } });
  const handle = await adapter.spawn(spawnRequest());
  const controller = new AbortController();
  const events: OpenCodePermissionObservation[] = [];
  const observing = adapter.observePermissions(handle, (event) => {
    events.push(event);
    if (event.type === "snapshot") controller.abort();
  }, controller.signal);
  await started;
  harness.setPermissions([second]);
  harness.sendEvent({ type: "permission.asked", properties: second });
  await new Promise((resolve) => setImmediate(resolve));
  releaseFirst(json([first]));
  await observing;
  assert.deepEqual(events, [{ type: "snapshot", requests: [second] }]);
  assert.equal(reads, 2);
  assert.deepEqual(harness.permissionReplies, []);
});

test("Open Model never resurrects a queued asked event that the authoritative permission list has already removed", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  harness.setStreamEvents([{ type: "permission.asked", properties: permissionFixture("per_stale", handle.providerContinuationId!) }]);
  harness.setPermissions([]);
  const controller = new AbortController();
  const events: OpenCodePermissionObservation[] = [];
  await adapter.observePermissions(handle, (event) => {
    events.push(event);
    if (event.type === "snapshot") controller.abort();
  }, controller.signal);
  assert.deepEqual(events, [{ type: "snapshot", requests: [] }]);
});

test("Open Model disposal invalidates pending permission authority even while a snapshot GET is hung", async () => {
  const harness = createHarness();
  let releaseList!: (value: Response) => void;
  let startedList!: () => void;
  const started = new Promise<void>((resolve) => { startedList = resolve; });
  const adapter = new OpenModelProviderAdapter({ runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-permission-dispose-")), dependencies: {
    ...harness.dependencies,
    fetch: (input, init) => {
      if (new URL(input).pathname === "/permission") {
        startedList();
        return new Promise((resolve) => { releaseList = resolve; });
      }
      return harness.dependencies.fetch(input, init);
    },
  } });
  const handle = await adapter.spawn(spawnRequest());
  const events: OpenCodePermissionObservation[] = [];
  const controller = new AbortController();
  const observing = adapter.observePermissions(handle, (event) => events.push(event), controller.signal);
  await started;
  harness.sendEvent({ type: "server.instance.disposed", properties: {} });
  await observing;
  releaseList(json([permissionFixture("per_dead", handle.providerContinuationId!)]));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [{ type: "unavailable", reason: "control_epoch_gone" }]);
  assert.deepEqual(await adapter.probeControl(handle), { state: "lost", controlEvidence: "control_epoch_gone" }, "same-PID healthy server does not resurrect the disposed instance");
  assert.equal(harness.eventConnections, 1);
  assert.equal(harness.activeEventStreams, 0);
  assert.deepEqual(harness.aborts, []);
  assert.deepEqual(harness.signals, []);
});

test("Open Model permission snapshots are rejected when the native process is replaced during GET", async () => {
  const harness = createHarness();
  let identity = "opencode-birth-6101";
  const adapter = new OpenModelProviderAdapter({ runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-permission-birth-")), dependencies: {
    ...harness.dependencies,
    getProcessIdentity: () => identity,
    fetch: async (input, init) => {
      const response = await harness.dependencies.fetch(input, init);
      if (new URL(input).pathname === "/permission") identity = "replacement-birth";
      return response;
    },
  } });
  const handle = await adapter.spawn(spawnRequest());
  harness.setPermissions([permissionFixture("per_old", handle.providerContinuationId!)]);
  const events: OpenCodePermissionObservation[] = [];
  await adapter.observePermissions(handle, (event) => events.push(event), new AbortController().signal);
  assert.ok(events.length >= 1);
  assert.ok(events.every((event) => event.type === "unavailable" && event.reason === "process_birth_changed"));
  assert.equal(harness.eventConnections, 1);
  assert.deepEqual(harness.permissionReplies, []);
});
