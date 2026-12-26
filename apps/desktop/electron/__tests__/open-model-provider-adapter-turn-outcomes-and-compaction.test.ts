import "./isolated-home.js";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OpenModelProviderAdapter } from "#provider-runtime/agents/open-model-provider-adapter.js";
import type {
  ProviderRoomTurnResult,
  ProviderStreamEvent,
} from "#provider-runtime/agents/provider-adapter.js";
import type { NativeExecutionObservation } from "../../shared/execution-protocol.js";
import { NO_REPLY_FAILURE } from "../../../../shared/room-turn-no-reply.mjs";
import {
  type TranscriptMessage,
  LAUNCH_BUDGET_MS,
  createHarness,
  spawnRequest,
  spawnAdapter,
  assistantMessage,
  assistantWithTool,
  compactedTurnTranscript,
} from "./open-model-provider-adapter.fixture.js";

/** What OpenCode keeps when a model spends its whole output budget reasoning: no text part. */
function outputLimitedAssistant(turnId: string, id: string, created: number): TranscriptMessage {
  return {
    info: { id, role: "assistant", parentID: turnId, time: { created, completed: created + 1 }, finish: "length" },
    parts: [
      { id: `${id}-start`, type: "step-start" },
      { id: `${id}-reasoning`, type: "reasoning", text: "Reviewing every file in the pull request first." },
      { id: `${id}-finish`, type: "step-finish", reason: "length" },
    ],
  };
}

test("Open Model classifies the exact no-reply sentinel and a finished empty answer without rerunning", async () => {
  const sentinel = await spawnAdapter();
  sentinel.harness.setAssistantText("LETAGENTS_NO_ROOM_REPLY");
  const noReply = await sentinel.adapter.runRoomTurn(sentinel.handle, {
    inboxItemId: "inbox-no-reply",
    sourceMessage: { text: "observe only" },
    activation: { decision: "activate" },
    actionId: "no-reply",
  });
  assert.equal(noReply.outcome, "no_reply");
  assert.equal(sentinel.harness.promptBodies.length, 1);

  const empty = await spawnAdapter();
  empty.harness.omitAssistantText();
  const missingText = await empty.adapter.runRoomTurn(empty.handle, {
    inboxItemId: "inbox-empty",
    sourceMessage: { text: "reply" },
    activation: { decision: "activate" },
    actionId: "empty",
  });
  assert.deepEqual(missingText, {
    turnId: String(empty.harness.promptBodies[0]?.messageID),
    providerContinuationId: empty.handle.providerContinuationId,
    outcome: "failed",
    text: null,
    evidence: "transcript",
    error: NO_REPLY_FAILURE.emptyAnswer,
  });
  assert.equal(empty.harness.promptBodies.length, 1);
});

test("Open Model settles a turn that hit its output limit before writing text, and a re-read agrees", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const observations: NativeExecutionObservation[] = [];
  const checkpointed: ProviderRoomTurnResult[] = [];
  adapter.onExecution(handle, (event) => observations.push(event));
  harness.setTranscriptFactories([(turnId) => [outputLimitedAssistant(turnId, "assistant-length", 10)]]);

  const result = await adapter.runRoomTurn(handle, {
    inboxItemId: "inbox-output-limit",
    sourceMessage: { text: "review the pull request" },
    activation: { decision: "activate" },
    actionId: "output-limit",
  }, { checkpointTerminalResult: async (terminal) => { checkpointed.push(terminal); } });

  const turnId = String(harness.promptBodies[0]?.messageID);
  const settled = {
    turnId,
    providerContinuationId: handle.providerContinuationId,
    outcome: "failed",
    text: null,
    evidence: "transcript",
    error: NO_REPLY_FAILURE.outputLimit,
  };
  assert.deepEqual(result, settled);
  assert.deepEqual(checkpointed, [settled], "the exact terminal is checkpointed before the adapter returns");
  assert.ok(observations.some(({ fact }) => fact.domain === "turn" && fact.state === "terminal"
    && fact.providerTurnId === turnId && fact.turnOutcome === "failed"));

  // Retry delivery re-reads the same completed turn. It must reach the same
  // settled answer, not "unreadable", and never prompt the model again.
  const reread = await adapter.recoverRoomTurn(handle, { inboxItemId: "inbox-output-limit", providerTurnId: turnId });
  assert.deepEqual(reread, settled);
  assert.equal(harness.promptBodies.length, 1);
});

test("Open Model does not settle an earlier empty step while the turn's last step is unfinished", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  harness.setTranscriptFactories([(turnId) => [
    outputLimitedAssistant(turnId, "assistant-length", 10),
    { info: { id: "assistant-next", role: "assistant", parentID: turnId, time: { created: 20 } }, parts: [] },
  ]]);

  const result = await adapter.runRoomTurn(handle, {
    inboxItemId: "inbox-unfinished",
    sourceMessage: { text: "review the pull request" },
    activation: { decision: "activate" },
    actionId: "unfinished",
  });

  assert.deepEqual(result, {
    turnId: String(harness.promptBodies[0]?.messageID),
    outcome: "unreadable",
    text: null,
    evidence: "none",
  });
});

test("Open Model reads the answer a turn gives after OpenCode compacts it, without streaming the summary", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const streamed: ProviderStreamEvent[] = [];
  adapter.onStream(handle, (event) => streamed.push(event));
  harness.setTranscriptFactories([(turnId) => compactedTurnTranscript(turnId, {
    after: [assistantMessage("msg_continue", "msg_after", 40, "Answer written after the compaction.")],
  })]);

  const result = await adapter.runRoomTurn(handle, {
    inboxItemId: "inbox-compacted",
    sourceMessage: { text: "wire the reviewed modules" },
    activation: { decision: "activate" },
    actionId: "compacted",
  });

  assert.deepEqual(result, { turnId: String(harness.promptBodies[0]?.messageID), outcome: "reply",
    text: "Answer written after the compaction.", evidence: "transcript" });
  assert.equal(harness.promptBodies.length, 1);
  assert.doesNotMatch(JSON.stringify(streamed), /PRIVATE-COMPACTION-SUMMARY/, "the summary is OpenCode's record, not the agent's words");
  assert.match(JSON.stringify(streamed), /Answer written after the compaction/);

  // With no answer after the compaction, the summary is still not the reply.
  const unanswered = await spawnAdapter();
  unanswered.harness.setTranscriptFactories([(turnId) => compactedTurnTranscript(turnId, {
    after: [assistantWithTool("msg_continue", "msg_denied", 40, { status: "error", input: { filePath: "src/app.mjs" },
      error: "The user rejected permission to use this specific tool call." }, "call_denied", "write")],
  })]);
  const settled = await unanswered.adapter.runRoomTurn(unanswered.handle, {
    inboxItemId: "inbox-compacted-denied",
    sourceMessage: { text: "wire the reviewed modules" },
    activation: { decision: "activate" },
    actionId: "compacted-denied",
  });
  assert.equal(settled.outcome, "failed");
  assert.equal(settled.error, NO_REPLY_FAILURE.deniedTool);
});

test("Open Model follows a turn's steps live across an OpenCode compaction", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const session = handle.providerContinuationId!;
  const toolEvents: Array<Record<string, unknown>> = [];
  const streamed: ProviderStreamEvent[] = [];
  let afterCompletedLive!: () => void;
  const afterCompleted = new Promise<void>((resolve) => { afterCompletedLive = resolve; });
  adapter.onStream(handle, (event) => {
    streamed.push(event);
    if (event.kind !== "tool_lifecycle") return;
    const payload = event.payload as Record<string, unknown>;
    toolEvents.push(payload);
    if (payload.callID === "call_after" && payload.status === "completed") afterCompletedLive();
  });
  const afterStep = (status: "running" | "completed") => assistantWithTool("msg_continue", "msg_after", 40,
    { status, input: { filePath: "src/app.mjs" }, ...(status === "completed" ? { output: "written" } : {}) }, "call_after", "write");
  harness.holdTurnOpenWithTranscript();
  harness.setTranscriptFactories([
    (turnId) => compactedTurnTranscript(turnId).slice(0, 2),
    (turnId) => compactedTurnTranscript(turnId, { after: [afterStep("running")] }),
    (turnId) => compactedTurnTranscript(turnId, { after: [afterStep("completed"),
      assistantMessage("msg_continue", "msg_final", 50, "Rewired after the compaction.")] }),
  ]);
  const initialRead = harness.nextMessageRead();
  const turn = adapter.runRoomTurn(handle, {
    inboxItemId: "inbox-compacting",
    sourceMessage: { text: "wire the reviewed modules" },
    activation: { decision: "activate" },
    actionId: "compacting",
  });
  await initialRead;
  // The summary step streams while OpenCode compacts; none of it is the agent's.
  harness.sendEvent({ type: "message.updated", properties: { sessionID: session, info: { id: "msg_summary", role: "assistant",
    parentID: "msg_compaction", summary: true, mode: "compaction", sessionID: session, time: { created: 21 } } } });
  harness.sendEvent({ type: "message.part.updated", properties: { sessionID: session, part: {
    id: "msg_summary-live", messageID: "msg_summary", sessionID: session, type: "text", text: "PRIVATE-LIVE-SUMMARY" } } });
  harness.sendEvent({ type: "message.part.delta", properties: { sessionID: session, messageID: "msg_summary",
    partID: "msg_summary-live", field: "text", delta: "PRIVATE-LIVE-DELTA" } });
  // A step that answers OpenCode's own "continue" message, then its tool finishing.
  harness.sendEvent({ type: "message.updated", properties: { sessionID: session,
    info: { id: "msg_after", role: "assistant", parentID: "msg_continue", sessionID: session, time: { created: 40 } } } });
  harness.sendEvent({ type: "message.part.updated", properties: { sessionID: session, part: {
    id: "msg_after-tool", messageID: "msg_after", sessionID: session, type: "tool", tool: "write", callID: "call_after",
    state: { status: "completed", input: { filePath: "src/app.mjs" }, output: "written" } } } });
  let timer: NodeJS.Timeout | undefined;
  const live = await Promise.race([afterCompleted.then(() => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 2_000); })]);
  clearTimeout(timer);
  harness.completeTurn();
  const result = await turn;

  assert.equal(live, true, "the step after the compaction is followed while the turn runs");
  assert.doesNotMatch(JSON.stringify(streamed), /PRIVATE-(LIVE|COMPACTION)-/, "no part of the summary is streamed as the agent's words");
  assert.deepEqual(toolEvents.filter((event) => event.callID === "call_after").map((event) => event.status), ["running", "completed"]);
  assert.equal(result.outcome, "reply");
  assert.equal(result.text, "Rewired after the compaction.");
});

type ToolOutcome = "denied" | "ran";

function toolPart(messageId: string, callId: string, outcome: ToolOutcome, session?: string): Record<string, unknown> {
  return { id: `${callId}-part`, messageID: messageId, ...(session ? { sessionID: session } : {}), type: "tool", tool: "bash", callID: callId,
    state: outcome === "denied"
      ? { status: "error", input: { command: "gh pr view 4" }, error: "The user rejected permission to use this specific tool call." }
      : { status: "completed", input: { command: "git status" }, output: "clean", metadata: { exit: 0 } } };
}

/** One model step of a turn: its tool calls finish in order, then the step ends. */
function stepEvents(session: string, turnId: string, step: number, calls: readonly ToolOutcome[]): Array<Record<string, unknown>> {
  const id = `assistant-step-${step}`;
  const info = { id, role: "assistant", parentID: turnId, sessionID: session, time: { created: 10 + step } };
  return [
    { type: "message.updated", properties: { sessionID: session, info } },
    ...calls.map((outcome, call) => ({ type: "message.part.updated",
      properties: { sessionID: session, part: toolPart(id, `call-${step}-${call}`, outcome, session) } })),
    { type: "message.updated", properties: { sessionID: session, info: { ...info, time: { created: 10 + step, completed: 10 + step } } } },
  ];
}

/** The same step as the transcript keeps it. */
function stepMessage(turnId: string, step: number, calls: readonly ToolOutcome[]): TranscriptMessage {
  const id = `assistant-step-${step}`;
  return { info: { id, role: "assistant", parentID: turnId, time: { created: 10 + step, completed: 10 + step } },
    parts: [...calls.map((outcome, call) => toolPart(id, `call-${step}-${call}`, outcome)),
      { id: `${id}-finish`, type: "step-finish", reason: "tool-calls" }] };
}

/** Runs a held-open turn through `steps`, then ends it unless the adapter already did. */
async function runSteps(steps: ReadonlyArray<readonly ToolOutcome[]>) {
  const harness = createHarness();
  // Long enough that only the denial bound, or the test, ends the turn.
  const adapter = new OpenModelProviderAdapter({ binary: "/opt/letagents/opencode",
    runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-opencode-denials-")), dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS, turnTimeoutMs: 10_000 });
  const handle = await adapter.spawn(spawnRequest());
  const observations: NativeExecutionObservation[] = [];
  adapter.onExecution(handle, (event) => observations.push(event));
  harness.holdTurnOpenWithTranscript();
  harness.setTranscriptFactories([() => [], (turnId) => [...steps.map((calls, step) => stepMessage(turnId, step, calls)),
    assistantMessage(turnId, "assistant-final", 90, "Answered without the denied calls.")]]);
  const initialRead = harness.nextMessageRead();
  const turn = adapter.runRoomTurn(handle, {
    inboxItemId: "inbox-denials",
    sourceMessage: { text: "check the pull request" },
    activation: { decision: "activate" },
    actionId: "denials",
  });
  await initialRead;
  const turnId = String(harness.promptBodies[0]?.messageID);
  steps.forEach((calls, step) => { for (const event of stepEvents(handle.providerContinuationId!, turnId, step, calls)) harness.sendEvent(event); });
  let timer: NodeJS.Timeout | undefined;
  const endedByAdapter = await Promise.race([turn.then(() => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 300); })]);
  clearTimeout(timer);
  if (!endedByAdapter) harness.completeTurn();
  return { adapter, handle, harness, observations, turnId, endedByAdapter, result: await turn };
}

test("Open Model ends a turn whose model keeps retrying denied tool calls, three steps in a row", async () => {
  const { adapter, handle, harness, observations, turnId, endedByAdapter, result } = await runSteps([["denied"], ["denied", "denied"], ["denied"]]);
  const settled = { turnId, providerContinuationId: handle.providerContinuationId, outcome: "failed", text: null,
    evidence: "transcript", error: NO_REPLY_FAILURE.deniedTool };
  assert.equal(endedByAdapter, true);
  assert.deepEqual(harness.aborts, [handle.providerContinuationId]);
  assert.deepEqual(result, settled);
  assert.ok(observations.some(({ fact }) => fact.domain === "turn" && fact.state === "terminal"
    && fact.providerTurnId === turnId && fact.turnOutcome === "failed"));

  // A re-read finds the three denied steps and the step the abort ended.
  harness.setTranscriptFactories([(id) => [stepMessage(id, 0, ["denied"]), stepMessage(id, 1, ["denied", "denied"]), stepMessage(id, 2, ["denied"]),
    { info: { id: "assistant-step-3", role: "assistant", parentID: id, time: { created: 13, completed: 14 },
      error: { name: "MessageAbortedError", data: { message: "Aborted" } } }, parts: [] }]]);
  assert.deepEqual(await adapter.recoverRoomTurn(handle, { inboxItemId: "inbox-denials", providerTurnId: turnId }), settled,
    "the re-read reports the denials, not the abort that ended the turn");
});

test("Open Model treats one step's parallel denials as one refusal", async () => {
  // One Deny rejects every request pending in the session.
  const { harness, endedByAdapter, result } = await runSteps([["denied", "denied", "denied"], ["denied", "denied"]]);
  assert.equal(endedByAdapter, false);
  assert.deepEqual(harness.aborts, []);
  assert.equal(result.text, "Answered without the denied calls.");
});

test("Open Model lets a turn go on when a step runs a tool among its denied calls", async () => {
  const { harness, endedByAdapter, result } = await runSteps([["denied"], ["denied"], ["denied", "ran"], ["denied"], ["denied"]]);
  assert.equal(endedByAdapter, false);
  assert.deepEqual(harness.aborts, []);
  assert.equal(result.text, "Answered without the denied calls.");
});

test("Open Model recovering a turn does not stop a model writing its answer after denied steps", async () => {
  const harness = createHarness();
  const adapter = new OpenModelProviderAdapter({ binary: "/opt/letagents/opencode",
    runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-opencode-answering-")), dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS, turnTimeoutMs: 10_000 });
  const handle = await adapter.spawn(spawnRequest());
  const denied = (turnId: string) => [stepMessage(turnId, 0, ["denied"]), stepMessage(turnId, 1, ["denied"]), stepMessage(turnId, 2, ["denied"])];
  harness.holdTurnOpenWithTranscript();
  harness.setTranscriptFactories([
    (turnId) => [...denied(turnId), { info: { id: "assistant-answer", role: "assistant", parentID: turnId, time: { created: 20 } },
      parts: [{ id: "answer-text", type: "text", text: "Answering without the pull request check" }] }],
    (turnId) => [...denied(turnId), assistantMessage(turnId, "assistant-answer", 20, "Answering without the pull request check.")],
  ]);
  const read = harness.nextMessageRead();
  const turn = adapter.recoverRoomTurn(handle, { inboxItemId: "inbox-answering", providerTurnId: "turn-recovery" });
  await read;
  await new Promise((resolve) => setTimeout(resolve, 100));
  harness.completeTurn();
  const result = await turn;
  assert.deepEqual(harness.aborts, []);
  assert.equal(result.text, "Answering without the pull request check.");
});

test("Open Model settles a turn that stopped on a denied tool call", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const observations: NativeExecutionObservation[] = [];
  const checkpointed: ProviderRoomTurnResult[] = [];
  adapter.onExecution(handle, (event) => observations.push(event));
  harness.setTranscriptFactories([(turnId) => [assistantWithTool(turnId, "assistant-denied", 10, {
    status: "error", input: { command: "gh pr view 4" }, error: "The user rejected permission to use this specific tool call.",
  })]]);

  const result = await adapter.runRoomTurn(handle, {
    inboxItemId: "inbox-denied",
    sourceMessage: { text: "check the pull request" },
    activation: { decision: "activate" },
    actionId: "denied",
  }, { checkpointTerminalResult: async (terminal) => { checkpointed.push(terminal); } });

  const turnId = String(harness.promptBodies[0]?.messageID);
  const settled = { turnId, providerContinuationId: handle.providerContinuationId, outcome: "failed", text: null,
    evidence: "transcript", error: NO_REPLY_FAILURE.deniedTool };
  assert.deepEqual(result, settled);
  assert.deepEqual(checkpointed, [settled]);
  assert.ok(observations.some(({ fact }) => fact.domain === "turn" && fact.state === "terminal"
    && fact.providerTurnId === turnId && fact.turnOutcome === "failed"));
  assert.deepEqual(await adapter.recoverRoomTurn(handle, { inboxItemId: "inbox-denied", providerTurnId: turnId }), settled,
    "a re-read reaches the same settled answer");
  assert.equal(harness.promptBodies.length, 1);

  // A tool that failed on its own is not a denial; that turn stays unreadable as before.
  const failed = await spawnAdapter();
  failed.harness.setTranscriptFactories([(id) => [assistantWithTool(id, "assistant-failed", 10, {
    status: "error", input: { command: "npm test" }, error: "Command exited with code 1",
  })]]);
  assert.equal((await failed.adapter.runRoomTurn(failed.handle, { inboxItemId: "inbox-failed-tool",
    sourceMessage: { text: "run tests" }, activation: { decision: "activate" }, actionId: "failed-tool" })).outcome, "unreadable");
});

for (const ending of ["output limit", "denied tool call"] as const) test(`an Open Model turn that ended on its ${ending} settles its room message and the next one is delivered`, async () => {
  const { SupervisedAgentDelivery } = await import(new URL("../../daemon/supervised-agent-delivery.ts", import.meta.url).href);
  const { SupervisedAgentInboxStore } = await import(new URL("../../daemon/supervised-agent-inbox-store.ts", import.meta.url).href);
  const { ProviderActionPortRouter } = await import(new URL("../../daemon/provider-action-port-router.ts", import.meta.url).href);
  const harness = createHarness();
  const root = await mkdtemp(join(tmpdir(), "letagents-open-model-delivery-"));
  const adapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot: join(root, "runtime"),
    dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });
  const router = new ProviderActionPortRouter({ "open-model": async () => adapter });
  const handle = await router.spawn({ provider: "open-model", ...spawnRequest() });
  // The first room message gets the ending seen in the field; the second gets
  // an ordinary reply.
  harness.setTranscriptFactories([(turnId) => harness.promptBodies.length === 1
    ? [ending === "output limit" ? outputLimitedAssistant(turnId, "assistant-length", 10)
      : assistantWithTool(turnId, "assistant-denied", 10, { status: "error", input: { command: "gh pr view 4" },
        error: "The user rejected permission to use this specific tool call." })]
    : [assistantMessage(turnId, "assistant-reply", 20, "Second message answered.")]]);
  const store = new SupervisedAgentInboxStore(join(root, "state.sqlite"));
  const published: string[] = [];
  let recoveries = 0;
  const recoverRoomTurn = adapter.recoverRoomTurn.bind(adapter);
  adapter.recoverRoomTurn = async (...args) => { recoveries += 1; return recoverRoomTurn(...args); };
  const delivery = new SupervisedAgentDelivery(store, router, {
    poll: async () => ({}),
    publish: async (input: { roomId: string; text: string }) => {
      published.push(input.text);
      return { messageId: `reply-${published.length}`, roomId: input.roomId };
    },
  }, async () => true);
  const agent = {
    agentId: "open-model-agent", roomId: "room", provider: "open-model", deliveryMode: "daemon_inbox" as const,
    apiUrl: "https://letagents.test", agentSessionId: "worker-session", bearer: "memory",
    executionGenerationId: "generation-1", daemonGeneration: 1, handle,
    workAttemptId: handle.workAttemptId, providerContinuationId: handle.providerContinuationId,
    providerConnection: handle.providerConnection,
  };
  try {
    await delivery.pump(agent);
    for (const id of ["1", "2"]) {
      await store.ingestPoll({ agent_id: agent.agentId, room_id: agent.roomId, last_observed_message_id: id,
        messages: [{ source_message_id: id, source_message: { id }, activation: {} }] });
    }
    await delivery.pump(agent);

    const receipts = await store.receipts(agent.agentId);
    assert.deepEqual(receipts.map((item: { state: string }) => item.state), ["acknowledged_failed", "acknowledged"]);
    assert.equal(receipts[0].last_error, ending === "output limit" ? NO_REPLY_FAILURE.outputLimit : NO_REPLY_FAILURE.deniedTool);
    assert.equal(receipts[0].attempt_count, 1);
    assert.equal(receipts[0].timeline.some((event: { phase: string }) => ["result_unreadable", "blocked"].includes(event.phase)), false);
    assert.deepEqual(published, ["Second message answered."]);
    assert.equal(harness.promptBodies.length, 2, "each room message reached the model exactly once");
    assert.equal(recoveries, 0, "a settled answer is never re-read");
  } finally {
    await delivery.fenceAndDrain();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

const promotionEndedMessage = "The free promotion for DeepSeek V4.1 Flash Uncensored has ended. This one-time notice is to let you know that if you keep using this model, requests will be charged to your credit balance. Retry to continue.";
for (const { name, message, expectedDetail } of [
  { name: "promotion ended", message: promotionEndedMessage, expectedDetail: `: ${promotionEndedMessage}` },
  {
    name: "insufficient credits",
    message: "This request requires more credits. Visit https://provider.invalid/key/secret-id.",
    expectedDetail: ": This request requires more credits. Visit provider settings",
  },
  { name: "missing explanation", message: undefined, expectedDetail: ". The provider did not include an explanation." },
  { name: "blank explanation", message: "  \n  ", expectedDetail: ". The provider did not include an explanation." },
  {
    name: "sensitive and lengthy explanation",
    message: `Payment notice. api_key=private-credential-value Authorization: Bearer private-bearer-value https://provider.invalid/secret-link ${"extra ".repeat(100)}`,
    expectedDetail: `: ${`Payment notice. api_key=[REDACTED] Authorization: Bearer [REDACTED] provider settings ${"extra ".repeat(100)}`.slice(0, 320)}`,
  },
]) test(`Open Model checkpoints the provider's 402 explanation before surfacing it: ${name}`, async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const observations: NativeExecutionObservation[] = [];
  let checkpointed: ProviderRoomTurnResult | null = null;
  adapter.onExecution(handle, (event) => observations.push(event));
  harness.setTranscriptFactories([
    (turnId) => [{
      info: {
        id: "assistant-provider-error",
        role: "assistant",
        parentID: turnId,
        time: { created: 10, completed: 11 },
        error: {
          name: "APIError",
          data: {
            statusCode: 402,
            message,
          },
        },
      },
      parts: [],
    }],
  ]);

  const expectedError = `Open Model request was rejected by the provider (HTTP 402)${expectedDetail}`;
  await assert.rejects(
    adapter.runRoomTurn(handle, {
      inboxItemId: "inbox-provider-error",
      sourceMessage: { text: "say hi" },
      activation: { decision: "activate" },
      actionId: "provider-error",
    }, {
      checkpointTerminalResult: async (result) => { checkpointed = result; },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, expectedError);
      assert.doesNotMatch(error.message, /secret-id|provider\.invalid|private-credential|private-bearer|secret-link|https?:\/\//);
      assert.equal(
        (error as Error & { roomTurnRecoveryOutcome?: string }).roomTurnRecoveryOutcome,
        "terminal_failure",
      );
      return true;
    },
  );
  const turnId = String(harness.promptBodies[0]?.messageID);
  assert.deepEqual(checkpointed, {
    turnId,
    providerContinuationId: handle.providerContinuationId,
    outcome: "failed",
    text: null,
    evidence: "transcript",
    error: expectedError,
  });
  const terminal = observations.find(({ fact }) =>
    fact.domain === "turn" && fact.kind === "state_changed" && fact.state === "terminal");
  assert.ok(terminal?.fact.domain === "turn");
  assert.equal(terminal.fact.sideEffects, "none");
  assert.equal(terminal.fact.providerTurnId, turnId);
  assert.equal(terminal.fact.providerContinuationId, handle.providerContinuationId);
  await assert.rejects(adapter.recoverRoomTurn(handle, {
    inboxItemId: "inbox-provider-error", providerTurnId: turnId,
  }), { message: expectedError });
  assert.equal(harness.promptBodies.length, 1, "a rejected turn is never replayed automatically");
});

test("Open Model preserves safe 403 explanations in terminal checkpoints without blaming the API key", async () => {
  const cases = [
    {
      message: "This model requires you to complete the following before use: 18+ age confirmation. Confirm at https://openrouter.ai/settings/preferences.",
      expected: /18\+ age confirmation\. Confirm at provider settings/,
    },
    { message: "Your organization does not have access to this model.", expected: /organization does not have access/ },
    { message: "  \n  ", expected: /Check the provider's account requirements and model permissions/ },
    { message: undefined, expected: /Check the provider's account requirements and model permissions/ },
    {
      message: `Permission denied. api_key=private-credential-value Authorization: Bearer private-bearer-value https://provider.invalid/secret-link ${"extra ".repeat(100)}`,
      expected: /Permission denied.*\[REDACTED\]/,
    },
  ];
  for (const { message, expected } of cases) {
    const { adapter, handle, harness } = await spawnAdapter();
    let checkpointed: ProviderRoomTurnResult | null = null;
    harness.setTranscriptFactories([(turnId) => [{
      info: { id: "assistant-forbidden", role: "assistant", parentID: turnId,
        time: { created: 10, completed: 11 },
        error: { name: "APIError", data: { statusCode: 403, message } } },
      parts: [],
    }]]);
    await assert.rejects(adapter.runRoomTurn(handle, {
      inboxItemId: "inbox-forbidden", sourceMessage: { text: "hi" },
      activation: { decision: "activate" }, actionId: "forbidden",
    }, { checkpointTerminalResult: async (result) => { checkpointed = result; } }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /access was denied by the provider \(HTTP 403\)/);
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /Check the API key|private-credential|private-bearer|secret-link|https?:\/\//);
      assert.ok(error.message.length < 400, "provider detail is bounded");
      assert.equal((checkpointed as ProviderRoomTurnResult & { error: string })?.error, error.message);
      assert.equal((error as Error & { roomTurnRecoveryOutcome: string }).roomTurnRecoveryOutcome, "terminal_failure");
      return true;
    });
    assert.equal(harness.promptBodies.length, 1, "a forbidden turn is not replayed");
  }
});

test("Open Model observes overflow compaction until the replay answers, without publishing an unreadable result", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const session = handle.providerContinuationId!;
  const events: ProviderStreamEvent[] = [];
  const terminals: ProviderRoomTurnResult[] = [];
  let phase: "overflow" | "compacting" | "done" = "overflow";
  harness.holdTurnOpenWithTranscript();
  harness.setTranscriptFactories([(turnId) => {
    const messages = compactedTurnTranscript(turnId, { replay: true, sessionID: session,
      after: [assistantMessage("msg_replay", "msg_answer", 40, "Recovered answer.")] });
    if (phase === "overflow") return messages.slice(0, 2);
    if (phase === "compacting") {
      messages[3]!.info.time = { created: 21 };
      messages[3]!.parts = [];
      return messages.slice(0, 4);
    }
    return messages;
  }]);
  let progress!: () => void;
  const compacting = new Promise<void>((resolve) => { progress = resolve; });
  adapter.onStream(handle, (event) => {
    events.push(event);
    if (event.method === "letagents/compaction" && event.summary === "Compacting conversation") progress();
  });
  const initial = harness.nextMessageRead();
  const turn = adapter.runRoomTurn(handle, { inboxItemId: "overflow", sourceMessage: {}, activation: {}, actionId: "overflow" },
    { checkpointTerminalResult: async (result) => { terminals.push(result); } });
  await initial;
  const overflowRead = harness.nextMessageRead();
  harness.sendEvent({ type: "session.error", properties: { sessionID: session,
    error: { name: "ContextOverflowError", data: { message: "input exceeds context length" } } } });
  await overflowRead;
  assert.equal(terminals.length, 0);
  phase = "compacting";
  harness.sendEvent({ type: "message.updated", properties: { info: { id: "msg_summary", role: "assistant",
    parentID: "msg_compaction", summary: true, mode: "compaction", sessionID: session, time: { created: 21 } } } });
  await compacting;
  assert.equal(adapter.compactionProgress(handle.workAttemptId)?.state, "compacting");
  assert.equal(terminals.length, 0, "compaction is still part of the original turn");
  phase = "done";
  harness.completeTurn();
  const result = await turn;
  assert.equal(result.outcome, "reply");
  assert.equal(result.text, "Recovered answer.");
  assert.equal(terminals.length, 1);
  assert.equal(adapter.compactionProgress(handle.workAttemptId), null);
  assert.equal(harness.promptBodies.length, 1, "only OpenCode replays its own prompt");
  assert.ok(events.some((event) => event.summary?.includes("context limit reached")));
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE-COMPACTION-SUMMARY/);
});

test("Open Model restores compaction progress on a result re-read and preserves a failed summary's error", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const turnId = "msg_existing";
  let failed = false;
  harness.holdTurnOpenWithTranscript();
  harness.setTranscriptFactories([() => {
    const messages = compactedTurnTranscript(turnId, { failedSummary: failed, sessionID: handle.providerContinuationId! }).slice(0, 4);
    if (!failed) { messages[3]!.info.time = { created: 21 }; messages[3]!.parts = []; }
    return messages;
  }]);
  let progress!: () => void;
  const compacting = new Promise<void>((resolve) => { progress = resolve; });
  adapter.onStream(handle, (event) => { if (event.summary === "Compacting conversation") progress(); });
  const results: ProviderRoomTurnResult[] = [];
  const turn = adapter.recoverRoomTurn(handle, { inboxItemId: "recover-compaction", providerTurnId: turnId },
    { checkpointTerminalResult: async (result) => { results.push(result); } });
  const failure = assert.rejects(turn, /too large/);
  await compacting;
  assert.equal(adapter.compactionProgress(handle.workAttemptId)?.state, "compacting");
  await new Promise<void>((resolve) => setImmediate(resolve));
  failed = true;
  harness.completeTurn();
  await failure;
  assert.equal(results[0]?.outcome, "failed");
  assert.match(results[0]?.outcome === "failed" ? results[0].error ?? "" : "", /too large/);
  assert.equal(adapter.compactionProgress(handle.workAttemptId), null);
  assert.equal(harness.promptBodies.length, 0);
});
