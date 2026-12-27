import "./isolated-home.js";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  OPEN_MODEL_PROVIDER_RETRY_METHOD,
  OpenModelProviderAdapter,
} from "#provider-runtime/agents/open-model-provider-adapter.js";
import type {
  ProviderHandle,
  ProviderRoomTurnRequest,
  ProviderSpawnRequest,
  ProviderStreamEvent,
} from "#provider-runtime/agents/provider-adapter.js";
import type { NativeExecutionObservation } from "../../shared/execution-protocol.js";
import {
  LAUNCH_BUDGET_MS,
  createHarness,
  spawnRequest,
  spawnAdapter,
  assistantMessage,
  assistantWithTool,
} from "./open-model-provider-adapter.fixture.js";

/** Mirrors OpenCode's Identifier.create("msg", "ascending"): hex(ms * 0x1000 + counter) + base62 randomness. */
function openCodeStyleAscendingId(timestampMs: number, counter: number): string {
  let encoded = BigInt(timestampMs) * BigInt(0x1000) + BigInt(counter);
  const timeBytes = Buffer.alloc(6);
  for (let index = 5; index >= 0; index -= 1) {
    timeBytes[index] = Number(encoded & BigInt(0xff));
    encoded >>= BigInt(8);
  }
  return `msg_${timeBytes.toString("hex")}00000000000000`;
}

test("Open Model runs one bounded OpenCode prompt and returns the exact assistant reply", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const checkpoints: string[] = [];
  const stream: ProviderStreamEvent[] = [];
  const observations: NativeExecutionObservation[] = [];
  adapter.onStream(handle, (event) => stream.push(event));
  adapter.onExecution(handle, (event) => observations.push(event));

  const result = await adapter.runRoomTurn(handle, {
    inboxItemId: "inbox-open-model-1",
    sourceMessage: { id: "message-1", text: "say hi" },
    activation: { decision: "activate", reason: "explicit_mention" },
    actionId: "action-open-model-1",
    observedContext: [{ id: "message-0", text: "Earlier context" }],
  }, {
    beforeNativeDispatch: async () => { checkpoints.push("dispatch"); },
    checkpointTurnStarted: async (turnId) => { checkpoints.push(`turn:${turnId}`); },
    checkpointTerminalResult: async () => { checkpoints.push("terminal"); },
  });

  assert.equal(harness.promptBodies.length, 1);
  const prompt = harness.promptBodies[0]!;
  assert.deepEqual(prompt.model, {
    providerID: "letagents-open-model",
    modelID: "qwen/qwen3-coder",
  });
  assert.match(JSON.stringify(prompt.parts), /daemon-owned room inbox item/);
  assert.match(JSON.stringify(prompt.parts), /chat reply publication does not publish code or create PRs/);
  assert.match(JSON.stringify(prompt.parts), /standing merge approval/);
  assert.match(JSON.stringify(prompt.parts), /GitHub webfetch 404.*gh using its existing authentication/);
  assert.match(JSON.stringify(prompt.parts), /explicit git fetch.*FETCH_HEAD/);
  assert.doesNotMatch(JSON.stringify(prompt.parts), /durable charter/i);
  assert.match(JSON.stringify(prompt.parts), /Earlier context/);
  assert.deepEqual(result, {
    turnId: prompt.messageID,
    outcome: "reply",
    text: "OpenCode bounded reply.",
    evidence: "transcript",
  });
  assert.deepEqual(checkpoints, [
    "dispatch",
    `turn:${String(prompt.messageID)}`,
    "terminal",
  ]);
  assert.ok(stream.some((event) => event.method === "reasoning/summaryTextDelta"));
  assert.ok(stream.some((event) => event.method === "item/agentMessage/delta"));
  const lifecycleFacts = observations.filter(({ fact }) => fact.domain === "turn");
  assert.equal(lifecycleFacts.length, 2, "typed turn active and terminal facts are emitted");
});

/** A PNG signature and a few more bytes, as a view into a larger buffer the way a download slice would be. */
function pngView() {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 250, 251]);
  const backing = new Uint8Array([9, 9, ...bytes, 9]);
  return { bytes, view: backing.subarray(2, 2 + bytes.length) };
}

function imageTurn(png = pngView()): ProviderRoomTurnRequest {
  return {
    inboxItemId: "inbox-open-model-images",
    actionId: "action-open-model-images",
    sourceMessage: { id: "message-1", text: "What is in these?" },
    activation: { decision: "activate" },
    attachments: [
      { index: 1, fileName: "notes.pdf", mimeType: "application/pdf", sizeBytes: 500, status: "cannot_read_pdf", category: "file" },
      { index: 2, fileName: 'shot "1".png', mimeType: "image/png", sizeBytes: png.bytes.length, status: "image",
        image: { mimeType: "image/png", base64: Buffer.from(png.view).toString("base64") } },
      { index: 3, fileName: "staged.png", mimeType: "image/png", sizeBytes: 10, status: "image",
        image: { mimeType: "image/png", path: "/scratch/turn-1/image-2.png" } },
    ],
  };
}

function launchedModalities(harness: ReturnType<typeof createHarness>) {
  const config = JSON.parse(harness.launches[0]!.env.OPENCODE_CONFIG_CONTENT ?? "{}") as {
    provider: Record<string, { models: Record<string, { modalities?: unknown }> }>;
  };
  return config.provider["letagents-open-model"]!.models["qwen/qwen3-coder"]!.modalities;
}

test("Open Model sends included images as labelled data-URL file parts when its owner says the model reads images", async () => {
  const { adapter, handle, harness } = await spawnAdapter({ imageInput: true });
  assert.deepEqual(launchedModalities(harness), { input: ["text", "image"], output: ["text"] },
    "the runtime is started with image input for this model");
  assert.equal(adapter.roomTurnImageDelivery(handle), "memory");
  const png = pngView();

  const result = await adapter.runRoomTurn(handle, imageTurn(png));

  assert.equal(result.outcome, "reply");
  assert.equal(harness.promptBodies.length, 1);
  const [prompt, ...rest] = harness.promptBodies[0]!.parts as Array<Record<string, unknown>>;
  assert.equal(prompt!.type, "text");
  assert.match(String(prompt!.text), /Included after this text as image 1\./);
  assert.match(String(prompt!.text), /Attachment 1: "notes\.pdf" \(application\/pdf, 500 bytes\)\. Not given: this agent cannot read PDFs\./);
  assert.deepEqual(rest, [
    { type: "text", text: 'Image 1: "shot \\"1\\".png"' },
    { type: "file", mime: "image/png", filename: 'shot "1".png', url: `data:image/png;base64,${Buffer.from(png.bytes).toString("base64")}` },
  ], "only the image with bytes in memory is sent, after its label; the view's own bytes only");
  assert.equal(JSON.stringify(rest).includes("notes.pdf"), false, "a file that is not an image is only a note in the text");
  assert.equal(JSON.stringify(rest).includes("/scratch/turn-1"), false, "a file path is never sent to OpenCode");
});

test("Open Model sends only the prompt text, even when attachments carry bytes, unless its owner says the model reads images", async () => {
  for (const overrides of [{}, { imageInput: false }] as Array<Partial<ProviderSpawnRequest>>) {
    const { adapter, handle, harness } = await spawnAdapter(overrides);
    assert.equal(launchedModalities(harness), undefined, "the runtime is not told this model reads images");
    assert.equal(adapter.roomTurnImageDelivery(handle), null);

    await adapter.runRoomTurn(handle, imageTurn());

    const parts = harness.promptBodies[0]!.parts as Array<Record<string, unknown>>;
    assert.equal(parts.length, 1, "a model that cannot read images gets no file part");
    assert.equal(parts[0]!.type, "text");
    assert.equal(JSON.stringify(parts).includes("data:image"), false);
  }
});

test("Open Model sends no image parts when the turn has no included image bytes", async () => {
  const { adapter, handle, harness } = await spawnAdapter({ imageInput: true });
  await adapter.runRoomTurn(handle, {
    inboxItemId: "inbox-open-model-no-bytes", actionId: "action-open-model-no-bytes",
    sourceMessage: {}, activation: {},
    attachments: [
      { index: 1, fileName: "staged.png", mimeType: "image/png", sizeBytes: 10, status: "image",
        image: { mimeType: "image/png", path: "/scratch/turn-1/image-1.png" } },
      { index: 2, fileName: "huge.png", mimeType: "image/png", sizeBytes: 11 * 1024 * 1024, status: "too_large" },
    ],
  });
  assert.equal((harness.promptBodies[0]!.parts as unknown[]).length, 1);
});

test("Open Model image delivery follows its own current handle and nothing else", async () => {
  const withImages = await spawnAdapter({ imageInput: true });
  const without = await spawnAdapter({ imageInput: false });
  assert.equal(withImages.adapter.roomTurnImageDelivery(withImages.handle), "memory");
  assert.equal(without.adapter.roomTurnImageDelivery(without.handle), null);
  assert.equal(withImages.adapter.roomTurnImageDelivery(without.handle), null, "a handle this adapter does not hold is not trusted");
  assert.equal(withImages.adapter.roomTurnImageDelivery({ workAttemptId: "unknown" } as ProviderHandle), null);
});

test("Open Model reattaches with image input exactly as the running runtime was configured", async () => {
  const born = await spawnAdapter({ imageInput: true });
  const launched = JSON.parse(born.harness.launches[0]!.env.OPENCODE_CONFIG_CONTENT ?? "{}") as Record<string, unknown>;
  const reattach = async (served: Record<string, unknown>) => {
    born.harness.setConfig(served);
    const replacement = new OpenModelProviderAdapter({
      binary: "/opt/letagents/opencode",
      runtimeRoot: born.runtimeRoot,
      dependencies: born.harness.dependencies,
      startTimeoutMs: LAUNCH_BUDGET_MS,
      turnTimeoutMs: 100,
    });
    const attached = await replacement.attach({
      workAttemptId: born.handle.workAttemptId,
      providerContinuationId: born.handle.providerContinuationId!,
      providerConnection: null,
    });
    assert.ok(attached && !("state" in attached));
    return { replacement, attached };
  };

  const same = await reattach(launched);
  assert.equal(same.replacement.roomTurnImageDelivery(same.attached), "memory", "the served configuration lists image input");
  await same.replacement.runRoomTurn(same.attached, imageTurn());
  const parts = born.harness.promptBodies.at(-1)!.parts as Array<Record<string, unknown>>;
  assert.deepEqual(parts.slice(1).map(part => part.type), ["text", "file"]);

  // A runtime started before the owner turned image input on keeps its old configuration.
  const old = await reattach({ model: "letagents-open-model/qwen/qwen3-coder" });
  assert.equal(old.replacement.roomTurnImageDelivery(old.attached), null);
  const before = born.harness.promptBodies.length;
  await old.replacement.runRoomTurn(old.attached, imageTurn());
  assert.equal((born.harness.promptBodies.at(-1)!.parts as unknown[]).length, 1);
  assert.equal(born.harness.promptBodies.length, before + 1);

  // The spawn request's setting does not outlive the runtime: a runtime that was started without image input stays without.
  const plain = await spawnAdapter({ imageInput: false });
  plain.harness.setConfig(JSON.parse(plain.harness.launches[0]!.env.OPENCODE_CONFIG_CONTENT ?? "{}"));
  const replacement = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode", runtimeRoot: plain.runtimeRoot, dependencies: plain.harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS, turnTimeoutMs: 100,
  });
  const attached = await replacement.attach({
    workAttemptId: plain.handle.workAttemptId,
    providerContinuationId: plain.handle.providerContinuationId!,
    providerConnection: null,
  });
  assert.ok(attached && !("state" in attached));
  assert.equal(replacement.roomTurnImageDelivery(attached), null);
});

test("Open Model does not mint lifecycle evidence when native prompt dispatch is rejected", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const stream: ProviderStreamEvent[] = [];
  const observations: NativeExecutionObservation[] = [];
  adapter.onStream(handle, (event) => stream.push(event));
  adapter.onExecution(handle, (event) => observations.push(event));
  harness.setPromptFailure(new Error("injected prompt rejection"));

  await assert.rejects(
    adapter.runRoomTurn(handle, { inboxItemId: "rejected", sourceMessage: {}, activation: {}, actionId: "rejected" }),
    /injected prompt rejection/,
  );
  assert.equal(observations.some(({ fact }) => fact.domain === "turn"), false);
});

test("Open Model checkpoints the turn id before native prompt dispatch and turn-active evidence", async () => {
  const harness = createHarness();
  const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-open-model-checkpoint-order-"));
  const trace: string[] = [];
  const adapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: {
      ...harness.dependencies,
      async fetch(input, init) {
        const url = new URL(input);
        if (url.pathname.endsWith("/prompt_async") && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { messageID?: string };
          trace.push(`prompt_async:${body.messageID ?? ""}`);
        }
        return harness.dependencies.fetch(input, init);
      },
    },
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });
  try {
    const handle = await adapter.spawn(spawnRequest({
      workAttemptId: "attempt-checkpoint-order",
      cwd: runtimeRoot,
    }));
    const observations: NativeExecutionObservation[] = [];
    adapter.onExecution(handle, (event) => {
      observations.push(event);
      if (event.fact.domain === "turn" && event.fact.state === "active") {
        trace.push(`turn_active:${event.fact.providerTurnId}`);
      }
    });

    const result = await adapter.runRoomTurn(handle, {
      inboxItemId: "inbox-order-1",
      sourceMessage: { text: "check ordering" },
      activation: { decision: "activate" },
      actionId: "action-order-1",
    }, {
      beforeNativeDispatch: async () => { trace.push("dispatch"); },
      checkpointTurnStarted: async (turnId) => { trace.push(`checkpoint:${turnId}`); },
    });

    assert.deepEqual(trace, [
      "dispatch",
      `checkpoint:${result.turnId}`,
      `prompt_async:${result.turnId}`,
      `turn_active:${result.turnId}`,
    ]);

    // A rejected prompt_async after checkpointing must still emit zero turn facts and reset to idle.
    trace.length = 0;
    observations.length = 0;
    harness.setPromptFailure(new Error("rejected after checkpoint"));
    let rejectedTurnId = "";
    await assert.rejects(
      adapter.runRoomTurn(handle, {
        inboxItemId: "inbox-order-2",
        sourceMessage: { text: "fail dispatch" },
        activation: { decision: "activate" },
        actionId: "action-order-2",
      }, {
        beforeNativeDispatch: async () => { trace.push("dispatch"); },
        checkpointTurnStarted: async (turnId) => {
          rejectedTurnId = turnId;
          trace.push(`checkpoint:${turnId}`);
        },
      }),
      /rejected after checkpoint/,
    );
    assert.deepEqual(trace, [
      "dispatch",
      `checkpoint:${rejectedTurnId}`,
      `prompt_async:${rejectedTurnId}`,
    ]);
    assert.equal(observations.some(({ fact }) => fact.domain === "turn"), false);
    assert.equal(handle.observedState(), "idle");
  } finally {
    await rm(runtimeRoot, { recursive: true, force: true });
  }
});

test("Open Model turn ids use OpenCode's ascending scheme so the native loop can exit", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const before = Date.now();

  const result = await adapter.runRoomTurn(handle, {
    inboxItemId: "inbox-native-id",
    sourceMessage: { text: "say hi" },
    activation: { decision: "activate" },
    actionId: "supervised-room:supervised_agent-1:focus_38:msg_15:action:v1",
  });

  const after = Date.now();
  const turnId = String(harness.promptBodies[0]!.messageID);
  assert.equal(result.turnId, turnId);
  assert.match(
    turnId,
    /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/,
    "the user message ID must use OpenCode's native ascending scheme",
  );
  // OpenCode exits its agentic loop only while lastUser.id < lastAssistant.id
  // under raw string comparison. The dispatched ID must therefore sort after
  // everything already in the session and below the assistant IDs OpenCode
  // mints afterwards (its same-millisecond counter starts at 1).
  assert.ok(turnId > openCodeStyleAscendingId(before - 1, 4095));
  assert.ok(turnId < openCodeStyleAscendingId(after, 1));
});

test("Open Model surfaces tool calls as neutral tool_lifecycle stream events, deduped by status", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const stream: ProviderStreamEvent[] = [];
  adapter.onStream(handle, (event) => stream.push(event));
  harness.holdTurnOpenWithTranscript();
  // Initial snapshot sees the tool running; a live message.part.updated re-sends
  // the same running part (must dedup); the session.idle snapshot then sees it
  // completed with output plus the final answer.
  harness.setTranscriptFactories([
    (turnId) => [assistantWithTool(turnId, "assistant-tool", 10, { status: "running", input: { command: "ls" } })],
    (turnId) => [
      assistantWithTool(turnId, "assistant-tool", 10, { status: "completed", input: { command: "ls" }, output: "file-a\nfile-b" }),
      assistantMessage(turnId, "assistant-final", 20, "Listed the files."),
    ],
  ]);
  harness.setStreamEvents([
    { type: "message.part.updated", properties: { part: { id: "assistant-tool-tool", messageID: "assistant-tool", type: "tool", tool: "bash", callID: "call-1", state: { status: "running", input: { command: "ls" } } } } },
    { type: "session.idle", properties: { sessionID: "session-open-model-1" } },
  ]);

  const result = await adapter.runRoomTurn(handle, {
    inboxItemId: "inbox-tool",
    sourceMessage: { text: "list files" },
    activation: { decision: "activate" },
    actionId: "tool",
  });
  assert.equal(result.outcome, "reply");

  const toolEvents = stream.filter((event) => event.kind === "tool_lifecycle" && !event.liveDisplayOnly);
  assert.equal(toolEvents.length, 2, "one event per distinct (callID, status); the repeated running snapshot is deduped");
  for (const event of toolEvents) {
    // Neutral method + non-error kind so the daemon never misreads a tool as
    // a terminal/idle turn boundary.
    assert.equal(event.method, "item/toolCall/updated");
    assert.doesNotMatch(event.method, /completed|finished|idle|stopped|interrupted/);
  }
  const running = toolEvents[0]!.payload as Record<string, unknown>;
  const completed = toolEvents[1]!.payload as Record<string, unknown>;
  assert.deepEqual({ tool: running.tool, callID: running.callID, status: running.status }, { tool: "bash", callID: "call-1", status: "running" });
  assert.equal(completed.status, "completed");
  assert.equal(completed.output, "file-a\nfile-b");
});

test("Open Model sends the output of a running shell command to the live feed only, as whole lines, once per change", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const stream: ProviderStreamEvent[] = [];
  adapter.onStream(handle, (event) => stream.push(event));
  harness.holdTurnOpenWithTranscript();
  harness.setTranscriptFactories([
    (turnId) => [assistantWithTool(turnId, "assistant-tool", 10, { status: "running", input: { command: "npm test" } })],
    (turnId) => [
      assistantWithTool(turnId, "assistant-tool", 10, { status: "completed", input: { command: "npm test" }, output: "ok\nall passed\n" }),
      assistantMessage(turnId, "assistant-final", 20, "Tests pass."),
    ],
  ]);
  const running = (output: string) => ({ type: "message.part.updated", properties: { part: {
    id: "assistant-tool-tool", messageID: "assistant-tool", type: "tool", tool: "bash", callID: "call-1",
    state: { status: "running", input: { command: "npm test" }, metadata: { output, description: "Run tests" } },
  } } });
  harness.setStreamEvents([
    running("\u001b[32mok\u001b[0m\nall pa"),
    running("\u001b[32mok\u001b[0m\nall pa"),
    running("\u001b[32mok\u001b[0m\nall passed\n"),
    { type: "session.idle", properties: { sessionID: "session-open-model-1" } },
  ]);

  const result = await adapter.runRoomTurn(handle, {
    inboxItemId: "inbox-live-output",
    sourceMessage: { text: "run the tests" },
    activation: { decision: "activate" },
    actionId: "live-output",
  });
  assert.equal(result.outcome, "reply");
  const live = stream.filter((event) => event.liveDisplayOnly === true);
  assert.deepEqual(live.map((event) => (event.payload as { output: string }).output), ["ok\n", "ok\nall passed\n"],
    "control sequences are removed, a line that is still being written waits, and a repeated version is not sent again");
  for (const event of live) {
    assert.equal(event.method, "item/toolCall/updated");
    assert.equal(event.summary, null, "a display-only event is never activity");
    assert.deepEqual(
      { callID: (event.payload as any).callID, status: (event.payload as any).status, outputProgress: (event.payload as any).outputProgress },
      { callID: "call-1", status: "running", outputProgress: true },
    );
  }
  const lifecycle = stream.filter((event) => event.kind === "tool_lifecycle" && !event.liveDisplayOnly);
  assert.deepEqual(lifecycle.map((event) => (event.payload as { status: string }).status), ["running", "completed"], "the call's own states are unchanged");
});

test("Open Model announces each provider retry, without provider text or a changed outcome", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const stream: ProviderStreamEvent[] = [];
  adapter.onStream(handle, (event) => stream.push(event));
  harness.holdTurnOpenWithTranscript();
  harness.setTranscriptFactories([
    (turnId) => [{ info: { id: "assistant-retrying", role: "assistant", parentID: turnId, time: { created: 10 } }, parts: [] }],
    (turnId) => [assistantMessage(turnId, "assistant-retrying", 10, "Answer after the retries.")],
  ]);
  const retry = (attempt: number, next: number, message: string, sessionID = "session-open-model-1") => ({
    type: "session.status",
    properties: { sessionID, status: { type: "retry", attempt, message, next } },
  });
  harness.setStreamEvents([
    { type: "session.status", properties: { sessionID: "session-open-model-1", status: { type: "busy" } } },
    retry(1, 1_790_000_002_000, "Rate limit exceeded for key sk-or-v1-0123456789abcdef0123456789abcdef, see https://provider.example/limits"),
    // A repeat of the same scheduled retry, which 1.18.20 does not send, is ignored.
    retry(1, 1_790_000_002_000, "Rate limit exceeded"),
    retry(2, 1_790_000_006_000, "Rate limit exceeded"),
    // Another session's retry is not this agent's.
    retry(3, 1_790_000_014_000, "Rate limit exceeded", "session-of-another-agent"),
    // A later step of the same turn fails and its attempts start again.
    retry(1, 1_790_000_030_000, "Overloaded"),
    { type: "session.status", properties: { sessionID: "session-open-model-1", status: { type: "retry", attempt: "2", message: "x", next: 1 } } },
    { type: "session.idle", properties: { sessionID: "session-open-model-1" } },
  ]);

  const result = await adapter.runRoomTurn(handle, {
    inboxItemId: "inbox-retry-notice",
    sourceMessage: { text: "hello" },
    activation: { decision: "activate" },
    actionId: "retry-notice",
  });

  assert.equal(result.outcome, "reply", "a retry notice never changes how the turn ends");
  assert.equal(result.text, "Answer after the retries.");
  const notices = stream.filter((event) => event.method === OPEN_MODEL_PROVIDER_RETRY_METHOD);
  assert.deepEqual(notices.map((event) => event.summary), [
    "The model provider returned an error. Retrying (attempt 1).",
    "The model provider returned an error. Retrying (attempt 2).",
    "The model provider returned an error. Retrying (attempt 1).",
  ]);
  for (const notice of notices) {
    // The daemon reads a provider_event under a neutral method as ordinary work.
    assert.equal(notice.kind, "provider_event");
    assert.doesNotMatch(notice.method, /^(?:result|turn|thread|item)(?:\/|$)/i);
    assert.doesNotMatch(notice.method, /(?:failed|systemError|error_during_execution|completed|finished|idle|stopped|interrupted)$/i);
    assert.equal(notice.nativeEventId, undefined);
    assert.equal(notice.nativeLifecyclePhase, undefined);
    const payload = notice.payload as Record<string, unknown>;
    for (const operationalKey of ["status", "subtype", "threadStatus", "turnStatus", "turn", "thread", "item"]) {
      assert.equal(operationalKey in payload, false, `${operationalKey} would be read as lifecycle state`);
    }
  }
  const first = notices[0]!.payload as Record<string, unknown>;
  assert.equal(first.attempt, 1);
  assert.equal(first.nextRetryAt, new Date(1_790_000_002_000).toISOString());
  assert.doesNotMatch(JSON.stringify(notices), /sk-or-v1-0123456789abcdef/, "the provider key is redacted everywhere");
  assert.equal(notices[0]!.payloadRedacted, true, "a redacted payload says so");
  assert.equal(notices[1]!.payloadRedacted, false);
  assert.doesNotMatch(JSON.stringify(notices), /provider\.example/, "provider links are not passed on");
  assert.match(String(first.message), /^Rate limit exceeded for key /);
});

test("Open Model waits for the session boundary and selects the final answer after tool-call children", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  harness.holdTurnOpenWithTranscript();
  harness.setTranscriptFactories([
    (turnId) => [assistantMessage(turnId, "assistant-tool", 10, null, "tool-calls")],
    (turnId) => [
      assistantMessage(turnId, "assistant-tool", 10, null, "tool-calls"),
      assistantMessage(turnId, "assistant-final", 20, "Hi from the final assistant step."),
    ],
  ]);
  harness.setStreamEvents([{
    type: "session.idle",
    properties: { sessionID: "session-open-model-1" },
  }]);

  const result = await adapter.runRoomTurn(handle, {
    inboxItemId: "inbox-tool-first",
    sourceMessage: { text: "say hi" },
    activation: { decision: "activate" },
    actionId: "tool-first",
  });

  assert.equal(result.outcome, "reply");
  assert.equal(result.text, "Hi from the final assistant step.");
  assert.equal(harness.messageReads, 2, "the completed tool child is not a room-turn terminal");
});

test("Open Model does not mistake prompt materialization lag for an empty completed turn", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  harness.setTranscriptFactories([
    () => [],
    (turnId) => [assistantMessage(turnId, "assistant-final", 20, "Materialized reply.")],
  ]);
  harness.setStreamEvents([{
    type: "session.idle",
    properties: { sessionID: "session-open-model-1" },
  }]);

  const result = await adapter.runRoomTurn(handle, {
    inboxItemId: "inbox-materializing",
    sourceMessage: { text: "say hi" },
    activation: { decision: "activate" },
    actionId: "materializing",
  });

  assert.equal(result.outcome, "reply");
  assert.equal(result.text, "Materialized reply.");
  assert.equal(harness.messageReads, 2);
});
