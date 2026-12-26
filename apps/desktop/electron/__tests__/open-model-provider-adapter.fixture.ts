// Shared fixtures for the open-model-provider-adapter tests, split out of
// open-model-provider-adapter.test.ts. It is not a test file: the *.test.ts glob does not match it.
import "./isolated-home.js";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OpenModelProviderAdapter,
  type OpenModelProviderAdapterDependencies,
} from "#provider-runtime/agents/open-model-provider-adapter.js";
import type { ProviderSpawnRequest } from "#provider-runtime/agents/provider-adapter.js";
import type { ProviderProcessExit } from "#provider-runtime/agents/provider-evidence.js";
import {
  OpenCodeServerClient,
  type OpenCodePermissionRequest,
} from "#provider-runtime/agents/opencode-server-client.js";

/** Windows starts the sealed MCP runtime; a test has no packaged one. */
export const testMcpRuntime = () => ({ entryPath: join(tmpdir(), "letagents-mcp-entry.js"), readRoots: [] });

export type LaunchRecord = {
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
};
export type TranscriptMessage = {
  info: Record<string, unknown>;
  parts: Array<Record<string, unknown>>;
};
export type TranscriptFactory = (turnId: string) => TranscriptMessage[];

export function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// A launch that is expected to get as far as its first session has a budget
// no runner will exhaust. The harness answers at once, so the size costs
// nothing. With 100ms, a slow file write before the health check used up the
// budget and the launch timed out. Cleanup then waited for the harness's
// process to exit, which it never does, and Node ended the file: that test
// and every test after it were cancelled. Where a test asserted the phase, it
// saw "health" where it expected "session".
export const LAUNCH_BUDGET_MS = 10_000;

export function createHarness() {
  const launches: LaunchRecord[] = [];
  const promptBodies: Array<Record<string, unknown>> = [];
  const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  const aborts: string[] = [];
  const sessions = new Set(["session-open-model-1"]);
  let nextSession = 1;
  let assistantText = "OpenCode bounded reply.";
  let includeAssistantText = true;
  let holdTurnOpen = false;
  let configBody: Record<string, unknown> = { model: "letagents-open-model/qwen/qwen3-coder" };
  let nativeStatus: Record<string, unknown> = { type: "busy" };
  let statusReads = 0;
  let statusReadsHeldAfterAbort = 0;
  const messageReadWaiters: Array<() => void> = [];
  let transcriptWhileBusy = false;
  let transcriptFactories: TranscriptFactory[] | null = null;
  let streamEvents: Array<Record<string, unknown>> = [];
  let promptFailure: Error | null = null;
  let observedProcessExit: Promise<ProviderProcessExit>;
  let messageReads = 0;
  let permissions: unknown = [];
  const permissionReplies: Array<{ requestId: string; reply: string }> = [];
  const eventStreams = new Set<{ send(event: Record<string, unknown>): void; close(): void }>();
  let eventConnections = 0;
  const gitProbes: Array<{ workspace: string; environment: NodeJS.ProcessEnv }> = [];
  let gitProblem: string | null = null;

  const neverExits = new Promise<ProviderProcessExit>(() => {});
  observedProcessExit = neverExits;
  const dependencies: OpenModelProviderAdapterDependencies = {
    unsupportedSystem: () => null,
    resolveMcpRuntime: testMcpRuntime,
    launch(input) {
      launches.push(input);
      const child = new EventEmitter() as ReturnType<OpenModelProviderAdapterDependencies["launch"]>["child"];
      Object.assign(child, { pid: 6101, unref() {} });
      return { child, exited: neverExits };
    },
    getProcessIdentity(pid) {
      return pid === 6101 ? "opencode-birth-6101" : null;
    },
    observeProcessExit() {
      return observedProcessExit;
    },
    signalProcess(pid, signal) {
      signals.push({ pid, signal });
    },
    allocatePort: async () => 43821,
    discoverRuntimeConnection: async () => null,
    async fetch(input, init) {
      const url = new URL(input);
      if (url.pathname.endsWith("/models")) return json({ data: [{ id: "qwen/qwen3-coder", context_length: 262144 }] });
      const authorization = new Headers(init?.headers).get("authorization");
      assert.match(authorization ?? "", /^Basic /);
      if (url.pathname === "/global/health") return json({ healthy: true, version: "1.18.20" });
      if (url.pathname === "/permission") return json(permissions);
      const permissionMatch = url.pathname.match(/^\/permission\/([^/]+)\/reply$/);
      if (permissionMatch && init?.method === "POST") {
        const requestId = decodeURIComponent(permissionMatch[1]!);
        const { reply } = JSON.parse(String(init.body)) as { reply: string };
        permissionReplies.push({ requestId, reply });
        assert.ok(Array.isArray(permissions));
        const pending = permissions as OpenCodePermissionRequest[];
        const current = pending.find((request) => request.id === requestId);
        if (!current) return json({ _tag: "PermissionNotFoundError", requestID: requestId }, 404);
        permissions = pending.filter((request) => reply === "reject"
          ? request.sessionID !== current.sessionID
          : request.id !== current.id);
        return json(true);
      }
      if (url.pathname === "/event") {
        eventConnections += 1;
        const encoder = new TextEncoder();
        let connection: { send(event: Record<string, unknown>): void; close(): void };
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            connection = {
              send(event) { controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)); },
              close() { if (eventStreams.delete(connection)) controller.close(); },
            };
            eventStreams.add(connection);
            controller.enqueue(encoder.encode(
              'data: {"type":"server.connected","properties":{}}\n\n',
            ));
            for (const event of streamEvents) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
            }
            init?.signal?.addEventListener("abort", () => connection.close(), {
              once: true,
            });
          },
          cancel() { eventStreams.delete(connection); },
        }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.pathname === "/config") return json(configBody);
      if (url.pathname === "/session" && init?.method === "POST") {
        const id = nextSession === 1 ? "session-open-model-1" : `session-open-model-${nextSession}`;
        nextSession += 1;
        sessions.add(id);
        return json({ id });
      }
      if (url.pathname === "/session") {
        return json([...sessions].map((id) => ({ id })));
      }
      const promptMatch = url.pathname.match(/^\/session\/([^/]+)\/prompt_async$/);
      if (promptMatch && init?.method === "POST") {
        if (promptFailure) throw promptFailure;
        promptBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(null, { status: 204 });
      }
      const messageMatch = url.pathname.match(/^\/session\/([^/]+)\/message$/);
      if (messageMatch) {
        messageReads += 1;
        for (const wake of messageReadWaiters.splice(0)) wake();
        if (holdTurnOpen && !transcriptWhileBusy) return json([]);
        const turnId = String(promptBodies.at(-1)?.messageID ?? "turn-recovery");
        if (transcriptFactories) {
          const factory = transcriptFactories[
            Math.min(messageReads - 1, transcriptFactories.length - 1)
          ];
          return json(factory?.(turnId) ?? []);
        }
        return json([{
          info: {
            id: "assistant-1",
            role: "assistant",
            parentID: turnId,
            time: { created: 1_700_000_000_000, completed: 1_700_000_000_001 },
          },
          parts: [
            { id: "reasoning-1", type: "reasoning", text: "Checking the bounded context." },
            ...(includeAssistantText
              ? [{ id: "text-1", type: "text", text: assistantText }]
              : []),
            { id: "finish-1", type: "step-finish", reason: "stop" },
          ],
        }]);
      }
      if (url.pathname === "/session/status") {
        statusReads += 1;
        if (!holdTurnOpen && statusReadsHeldAfterAbort > 0) {
          statusReadsHeldAfterAbort -= 1;
          return json({ "session-open-model-1": nativeStatus });
        }
        return json(holdTurnOpen ? { "session-open-model-1": nativeStatus } : {});
      }
      if (url.pathname.endsWith("/abort") && init?.method === "POST") {
        aborts.push(decodeURIComponent(url.pathname.split("/")[2] ?? ""));
        holdTurnOpen = false;
        return json(true);
      }
      assert.fail(`Unexpected OpenCode request: ${init?.method ?? "GET"} ${url.pathname}`);
    },
    now: () => "2026-07-28T00:00:00.000Z",
    async probeGit(workspace, environment) {
      gitProbes.push({ workspace, environment });
      return gitProblem;
    },
  };

  return {
    dependencies,
    gitProbes,
    set gitProblem(value: string | null) { gitProblem = value; },
    launches,
    promptBodies,
    signals,
    aborts,
    permissionReplies,
    get eventConnections() { return eventConnections; },
    get activeEventStreams() { return eventStreams.size; },
    sendEvent(event: Record<string, unknown>) { for (const stream of eventStreams) stream.send(event); },
    closeEvents() { for (const stream of eventStreams) stream.close(); },
    get messageReads() {
      return messageReads;
    },
    get statusReads() {
      return statusReads;
    },
    /** Resolves when the adapter next reads the session transcript. */
    nextMessageRead(): Promise<void> {
      return new Promise((resolve) => { messageReadWaiters.push(resolve); });
    },
    /** The session keeps reporting its held status for this many reads after an abort. */
    holdStatusAfterAbort(reads: number) {
      statusReadsHeldAfterAbort = reads;
    },
    setAssistantText(value: string) {
      assistantText = value;
      includeAssistantText = true;
    },
    omitAssistantText() {
      includeAssistantText = false;
    },
    holdTurnOpen() {
      holdTurnOpen = true;
    },
    holdTurnOpenWithTranscript() {
      holdTurnOpen = true;
      transcriptWhileBusy = true;
    },
    becomeIdleWithoutEvent() {
      holdTurnOpen = false;
    },
    /** OpenCode is waiting out a backoff before it re-sends a failed model request. */
    holdTurnInRetry() {
      holdTurnOpen = true;
      transcriptWhileBusy = true;
      nativeStatus = {
        type: "retry",
        attempt: 2,
        message: "Rate limit exceeded",
        next: 1_790_000_000_000,
      };
    },
    completeTurn() {
      holdTurnOpen = false;
      transcriptWhileBusy = false;
      for (const stream of eventStreams) {
        stream.send({
          type: "session.idle",
          properties: { sessionID: "session-open-model-1" },
        });
      }
    },
    setTranscriptFactories(factories: TranscriptFactory[]) {
      transcriptFactories = factories;
    },
    setStreamEvents(events: Array<Record<string, unknown>>) {
      streamEvents = events;
    },
    /** What a running OpenCode serves from `/config`. */
    setConfig(value: Record<string, unknown>) {
      configBody = value;
    },
    setPromptFailure(error: Error) {
      promptFailure = error;
    },
    setPermissions(value: unknown) {
      permissions = value;
    },
    completeObservedProcessExit(exit: ProviderProcessExit) {
      observedProcessExit = Promise.resolve(exit);
    },
  };
}

export function spawnRequest(overrides: Partial<ProviderSpawnRequest> = {}): ProviderSpawnRequest {
  return {
    workAttemptId: "work-attempt-open-model-1",
    roomId: "focus_37",
    deliveryMode: "daemon_inbox",
    agentDisplayName: "QuartzCove",
    cwd: "/tmp/open-model-worktree",
    workspaceKind: "git_worktree",
    launchPolicy: { permission: { "*": "allow" } },
    model: "qwen/qwen3-coder",
    reasoningEffort: null,
    permissionProfileId: "full_access",
    configurationRevision: 1,
    supervisorEntryId: "supervised-open-model-1",
    supervisorSocketPath: "/tmp/letagents-supervisor.sock",
    supervisorExecutionGenerationId: "generation-open-model-1",
    supervisorWorkerSession: {
      agentSessionId: "agent-session-open-model-1",
      roomCursor: null,
    },
    providerCredential: {
      apiKey: "provider-api-key-must-stay-out-of-config",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "qwen/qwen3-coder",
      contextWindow: 262144,
    },
    ...overrides,
  };
}

export async function spawnAdapter(overrides: Partial<ProviderSpawnRequest> = {}, harness = createHarness()) {
  const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-opencode-adapter-"));
  const adapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });
  const handle = await adapter.spawn(spawnRequest(overrides));
  return { adapter, handle, harness, runtimeRoot };
}

export function userMessage(id: string): TranscriptMessage {
  return { info: { id, role: "user", time: { created: 5 } }, parts: [] };
}

/** A completed model step that ended on one tool call, in the given state. */
export function toolStep(turnId: string, id: string, created: number, text: string, status: "running" | "completed"): TranscriptMessage {
  return {
    info: { id, role: "assistant", parentID: turnId, time: { created, completed: created + 1 } },
    parts: [
      { id: `${id}-text`, type: "text", text },
      { id: `${id}-tool`, type: "tool", tool: "bash", callID: `${id}-call`,
        state: { status, input: { command: "ls" }, time: { start: created }, ...(status === "completed" ? { output: "files" } : {}) } },
      { id: `${id}-finish`, type: "step-finish", reason: "tool-calls" },
    ],
  };
}

export function assistantMessage(
  turnId: string,
  id: string,
  created: number,
  text: string | null,
  reason: "tool-calls" | "stop" = "stop",
): TranscriptMessage {
  return {
    info: {
      id,
      role: "assistant",
      parentID: turnId,
      time: { created, completed: created + 1 },
    },
    parts: [
      ...(text === null ? [] : [{ id: `${id}-text`, type: "text", text }]),
      { id: `${id}-finish`, type: "step-finish", reason },
    ],
  };
}

export function assistantWithTool(
  turnId: string,
  id: string,
  created: number,
  toolState: Record<string, unknown>,
  toolCallId = "call-1",
  tool = "bash",
): TranscriptMessage {
  return {
    info: { id, role: "assistant", parentID: turnId, time: { created, completed: created + 1 } },
    parts: [
      { id: `${id}-tool`, type: "tool", tool, callID: toolCallId, state: toolState },
      { id: `${id}-finish`, type: "step-finish", reason: "tool-calls" },
    ],
  };
}

export function nativeClient(fetchImpl: OpenModelProviderAdapterDependencies["fetch"]): OpenCodeServerClient {
  return new OpenCodeServerClient("http://127.0.0.1:43821", { username: "opencode", password: "client-test" }, fetchImpl);
}

/**
 * What OpenCode 1.18.20 writes when it compacts a session in the middle of a
 * turn: its compaction request, the summary step, then either a synthetic
 * "continue" message or (after an overflow) a replay of the prompt. Later
 * steps answer that last message, not the prompt that started the turn.
 */
export function compactedTurnTranscript(turnId: string, options: {
  replay?: boolean; failedSummary?: boolean; promptBeforeCompaction?: string;
  after?: TranscriptMessage[]; sessionID?: string;
} = {}): TranscriptMessage[] {
  const followUp = options.replay ? "msg_replay" : "msg_continue";
  const prompt = userMessage(turnId);
  prompt.parts.push({ type: "text", text: "room prompt" });
  return [
    prompt,
    assistantWithTool(turnId, "msg_before", 10, { status: "completed", input: { command: "git merge" }, output: "merged" }, "call_before"),
    ...(options.promptBeforeCompaction ? [{ info: { id: options.promptBeforeCompaction, role: "user", time: { created: 15 } },
      parts: [{ type: "text", text: "a later room prompt" }] }] : []),
    { info: { id: "msg_compaction", role: "user", time: { created: 20 } },
      parts: [{ type: "compaction", auto: true, overflow: Boolean(options.replay) }] },
    { info: { id: "msg_summary", role: "assistant", parentID: "msg_compaction", mode: "compaction", agent: "compaction",
      summary: true, time: { created: 21, completed: 22 },
      ...(options.failedSummary ? { error: { name: "ContextOverflowError", data: { message: "too large" } } } : {}) },
    parts: [{ id: "msg_summary-text", type: "text", text: "PRIVATE-COMPACTION-SUMMARY" },
      { id: "msg_summary-finish", type: "step-finish", reason: options.failedSummary ? "error" : "stop" }] },
    { info: { id: followUp, role: "user", time: { created: 30 } },
      parts: options.replay ? [{ type: "text", text: "room prompt" }]
        : [{ type: "text", synthetic: true, metadata: { compaction_continue: true }, text: "Continue if you have next steps." }] },
    ...(options.after ?? []),
  ].map((message) => {
    if (options.sessionID) message.info.sessionID = options.sessionID;
    return message as TranscriptMessage;
  });
}
