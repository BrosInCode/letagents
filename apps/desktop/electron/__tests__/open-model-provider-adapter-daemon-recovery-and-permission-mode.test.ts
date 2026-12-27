import "./isolated-home.js";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  OpenModelProviderAdapter,
  type OpenModelProviderAdapterDependencies,
} from "#provider-runtime/agents/open-model-provider-adapter.js";
import { PROCESS_ENDED_DURING_TURN } from "#provider-runtime/agents/provider-adapter.js";
import type { ProviderProcessExit } from "#provider-runtime/agents/provider-evidence.js";
import type { OpenCodePermissionRequest } from "#provider-runtime/agents/opencode-server-client.js";
import { NO_REPLY_FAILURE } from "../../../../shared/room-turn-no-reply.mjs";
import {
  testMcpRuntime,
  type LaunchRecord,
  type TranscriptMessage,
  json,
  LAUNCH_BUDGET_MS,
  spawnAdapter,
  userMessage,
  toolStep,
  assistantMessage,
  assistantWithTool,
} from "./open-model-provider-adapter.fixture.js";

/**
 * A real daemon supervising one Open Model agent: the real adapter, action
 * router, delivery, execution capture and stores, over a fake OpenCode. Only
 * the room, the server and the OpenCode processes are doubles. Every fake
 * process serves the sessions the agent's runtime directory keeps, as a real
 * one does, and starts a session of its own.
 */
async function openModelDaemonFixture(options: { permissionProfileId?: string } = {}) {
  const { SupervisorDaemon } = await import(new URL("../../daemon/main.ts", import.meta.url).href);
  const { WorkDurabilityStore } = await import(new URL("../../daemon/durability-store.ts", import.meta.url).href);
  const { DAEMON_PROTOCOL_VERSION } = await import(new URL("../../daemon/types.ts", import.meta.url).href);
  const { ProviderActionPortRouter } = await import(new URL("../../daemon/provider-action-port-router.ts", import.meta.url).href);
  // The daemon's own endpoint: a socket file on POSIX, a named pipe with its proof on Windows.
  const { connectDaemon, daemonEndpoint } = await import(new URL("../../../../shared/daemon-endpoint.mjs", import.meta.url).href);
  const { DatabaseSync } = await import("node:sqlite");
  const root = await mkdtemp(join(tmpdir(), "open-model-daemon-"));
  const id = "open_model_agent";
  const paths = {
    lockPath: join(root, "daemon.lock"), socketPath: daemonEndpoint(root).listenPath, peerProofPath: daemonEndpoint(root).proofPath,
    manifestPath: join(root, "daemon-state.sqlite"), auditPath: join(root, "audit.jsonl"),
    attemptsPath: join(root, "attempts.json"), attemptsRoot: join(root, "attempt-data"), workspaceRoot: root,
  };
  const { daemonSocketRequest } = await import("./daemon-socket-request.js");
  const request = (method: string, params?: unknown) => daemonSocketRequest(paths.socketPath, method, params);
  const eventually = async (check: () => Promise<boolean> | boolean, label: string, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!await check()) {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const workAttemptId = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const workspace = join(root, "worktrees", "repo", workAttemptId);
  await mkdir(join(root, "repos", "repo.git"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, ".letagents-work-attempt.json"), JSON.stringify({ version: 1, repo: "repo",
    work_attempt_id: workAttemptId, task_id: id, remote_url: "https://example.invalid/repo", resolved_revision: "a".repeat(40),
    bare_path: join(root, "repos", "repo.git") }));
  const durability = new WorkDurabilityStore(paths.attemptsPath, paths.attemptsRoot, undefined, join(root, "worktrees"));
  const attempt = await durability.createAttempt({ taskId: id, leaseId: id, leaseEpoch: 0, workspacePath: workspace, workAttemptId });
  await durability.close();

  type FakeProcess = { pid: number; port: number; alive: boolean; exited: Promise<ProviderProcessExit>; end(exit: ProviderProcessExit): void };
  /** One turn of a session: the prompt's own message id, what the session keeps of the answer, and the process that is running it. */
  type FakeTurn = { id: string; sessionId: string; assistants: TranscriptMessage[]; runningOn: number | null };
  const processes: FakeProcess[] = [];
  /** How each process was launched, in the order they were: the access level it runs with is in its config. */
  const launches: LaunchRecord[] = [];
  /** Kept in the agent's runtime directory: every process reads all of them. */
  const sessions = new Map<string, FakeTurn[]>();
  const turns: FakeTurn[] = [];
  const streams = new Set<{ port: number; send(event: Record<string, unknown>): void; close(): void }>();
  /** Permission requests a process is waiting on, and the answers it was given. */
  const pendingPermissions: Array<{ port: number; request: OpenCodePermissionRequest }> = [];
  const permissionReplies: Array<{ id: string; reply: string }> = [];
  let nextPort = 43_821;
  const refused = () => Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  const dependencies: OpenModelProviderAdapterDependencies = {
    unsupportedSystem: () => null,
    resolveMcpRuntime: testMcpRuntime,
    launch(input) {
      launches.push(input);
      let resolveExit!: (exit: ProviderProcessExit) => void;
      const process: FakeProcess = { pid: 6_101 + processes.length, port: nextPort - 1, alive: true,
        exited: new Promise((resolve) => { resolveExit = resolve; }),
        end: (exit) => {
          if (!process.alive) return;
          process.alive = false;
          for (const stream of [...streams]) if (stream.port === process.port) stream.close();
          resolveExit(exit);
        } };
      processes.push(process);
      const child = new EventEmitter() as ReturnType<OpenModelProviderAdapterDependencies["launch"]>["child"];
      Object.assign(child, { pid: process.pid, unref() {} });
      return { child, exited: process.exited };
    },
    getProcessIdentity: (pid) => processes.find((process) => process.pid === pid)?.alive ? `opencode-birth-${pid}` : null,
    observeProcessExit: (pid) => processes.find((process) => process.pid === pid)?.exited ?? Promise.resolve({ type: "exit", code: 1, signal: null }),
    signalProcess: (pid, signal) => processes.find((process) => process.pid === pid)?.end({ type: "exit", code: null, signal }),
    allocatePort: async () => nextPort++,
    discoverRuntimeConnection: async () => null,
    async fetch(input, init) {
      const url = new URL(input);
      if (url.pathname.endsWith("/models")) return json({ data: [{ id: "qwen/qwen3-coder", context_length: 262144 }] });
      const process = processes.find((candidate) => candidate.port === Number(url.port));
      if (!process?.alive) throw refused();
      if (url.pathname === "/global/health") return json({ healthy: true, version: "1.18.20" });
      if (url.pathname === "/permission") return json(pendingPermissions.filter((pending) => pending.port === process.port).map((pending) => pending.request));
      const [, permissionId] = url.pathname.match(/^\/permission\/([^/]+)\/reply$/) ?? [];
      if (permissionId && init?.method === "POST") {
        const index = pendingPermissions.findIndex((pending) => pending.port === process.port && pending.request.id === decodeURIComponent(permissionId));
        if (index < 0) return json({ error: "not pending" }, 404);
        const [answered] = pendingPermissions.splice(index, 1);
        permissionReplies.push({ id: answered!.request.id, reply: String((JSON.parse(String(init.body)) as { reply: string }).reply) });
        return json(true);
      }
      if (url.pathname === "/config") return json({ model: "letagents-open-model/qwen/qwen3-coder" });
      if (url.pathname === "/event") {
        const encoder = new TextEncoder();
        let connection: { port: number; send(event: Record<string, unknown>): void; close(): void };
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            connection = { port: process.port,
              send(event) { controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)); },
              close() { if (streams.delete(connection)) controller.close(); } };
            streams.add(connection);
            connection.send({ type: "server.connected", properties: {} });
            init?.signal?.addEventListener("abort", () => connection.close(), { once: true });
          },
          cancel() { streams.delete(connection); },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname === "/session" && init?.method === "POST") {
        const sessionId = `session-open-model-${sessions.size + 1}`;
        sessions.set(sessionId, []);
        return json({ id: sessionId });
      }
      if (url.pathname === "/session") return json([...sessions.keys()].map((sessionId) => ({ id: sessionId })));
      if (url.pathname === "/session/status") {
        // A process knows only the turns it runs itself.
        return json(Object.fromEntries(turns.filter((turn) => turn.runningOn === process.port).map((turn) => [turn.sessionId, { type: "busy" }])));
      }
      const [, messageSessionId, messageId] = url.pathname.match(/^\/session\/([^/]+)\/message\/([^/]+)$/) ?? [];
      if (messageSessionId) {
        // One message by its id, as the permission lookup reads it.
        const sessionId = decodeURIComponent(messageSessionId);
        const wanted = decodeURIComponent(messageId!);
        const found = (sessions.get(sessionId) ?? []).flatMap((turn) => [userMessage(turn.id), ...turn.assistants])
          .find((message) => message.info.id === wanted);
        return found
          ? json({ info: { ...found.info, sessionID: sessionId }, parts: found.parts.map((part) => ({ ...part, sessionID: sessionId, messageID: wanted })) })
          : json({ error: "no such message" }, 404);
      }
      const [, sessionId, action] = url.pathname.match(/^\/session\/([^/]+)\/([^/]+)$/) ?? [];
      const session = sessionId ? sessions.get(decodeURIComponent(sessionId)) : undefined;
      if (session && action === "prompt_async" && init?.method === "POST") {
        const turn: FakeTurn = { id: String((JSON.parse(String(init.body)) as { messageID: string }).messageID),
          sessionId: decodeURIComponent(sessionId!), assistants: [], runningOn: process.port };
        session.push(turn);
        turns.push(turn);
        return new Response(null, { status: 204 });
      }
      if (session && action === "message") return json(session.flatMap((turn) => [userMessage(turn.id), ...turn.assistants]));
      if (session && action === "abort" && init?.method === "POST") {
        for (const turn of session) turn.runningOn = null;
        return json(true);
      }
      assert.fail(`Unexpected OpenCode request: ${init?.method ?? "GET"} ${url.pathname}`);
    },
    now: () => new Date().toISOString(),
    probeGit: async () => null,
  };
  const makeAdapter = () => new OpenModelProviderAdapter({ binary: "/opt/letagents/opencode", runtimeRoot: join(root, "runtime"),
    dependencies, startTimeoutMs: LAUNCH_BUDGET_MS, turnTimeoutMs: 30_000 });
  const roomMessages: Array<Record<string, unknown>> = [];
  const published: string[] = [];
  let mints = 0;
  // A daemon that starts again on the same files gets a new adapter: only the fake processes outlive it.
  const makeDaemon = () => new SupervisorDaemon(paths, "darwin", new ProviderActionPortRouter({ "open-model": async () => makeAdapter() }), true,
    50, undefined, {}, {
      poll: async ({ afterMessageId, signal }: { afterMessageId: string | null; signal: AbortSignal }) => {
        const from = afterMessageId ? roomMessages.findIndex((message) => message.id === afterMessageId) + 1 : 0;
        if (roomMessages.length > from) return { messages: roomMessages.slice(from) };
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 20);
          signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
        });
        return { messages: [] };
      },
      publish: async (input: { text: string; roomId: string }) => {
        published.push(input.text);
        return { messageId: `msg_${900 + published.length}`, roomId: input.roomId };
      },
    }, {
      listWorkLeases: async () => [], readWorkLease: async () => null,
      attestWorkLease: async () => { throw new Error("unused"); },
      rebindWorkLease: async () => { throw new Error("unused"); },
      createWorkerSession: async () => {
        mints += 1;
        return { sessionId: `${id}-session`, bearer: `${id}-bearer-${mints}`, bearerId: `${id}-bearer-id-${mints}`,
          expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString() };
      },
    });
  let daemon = makeDaemon();
  const read = <T>(sql: string): T[] => {
    const database = new DatabaseSync(paths.manifestPath, { readOnly: true });
    try { return database.prepare(sql).all(id).map((row) => ({ ...row })) as T[]; } finally { database.close(); }
  };
  const cleanup = async () => {
    for (const process of processes) process.end({ type: "exit", code: null, signal: "SIGTERM" });
    await daemon.stop();
    await rm(root, { recursive: true, force: true });
  };
  try {
    await daemon.start();
    (daemon as unknown as { publishNativeActivity: () => Promise<boolean> }).publishNativeActivity = async () => true;
    type Receipt = { source_message_id: string; state: string; last_error: string | null; provider_turn_id: string | null };
    const inboxOf = () => (daemon as unknown as { supervisedInbox: {
      bootstrapCursor(input: { agent_id: string; room_id: string; last_observed_message_id: string | null }): Promise<unknown>;
      receipts(agentId: string): Promise<Receipt[]>;
    } }).supervisedInbox;
    const inbox = { bootstrapCursor: (input: Parameters<ReturnType<typeof inboxOf>["bootstrapCursor"]>[0]) => inboxOf().bootstrapCursor(input),
      receipts: (agentId: string) => inboxOf().receipts(agentId) };
    assert.equal((await request("manifest.put", { entry: {
      id, room_id: "room_1", display_name: "Agent", provider: "open-model", model: "qwen/qwen3-coder", charter: "test",
      desired_state: "running", observed_state: "absent", condition: "none", permission_profile_id: options.permissionProfileId ?? "full_access",
      created_by: "test", created_at: "2026-01-01T00:00:00.000Z", delivery_mode: "daemon_inbox",
      workspace_path: attempt.workspace_path, work_attempt_id: attempt.work_attempt_id,
    } })).ok, true);
    await inbox.bootstrapCursor({ agent_id: id, room_id: "room_1", last_observed_message_id: null });
    /** What the desktop app hands every daemon it starts: the agent's credential and the grant it works under. */
    const handOverSecrets = async () => {
      const daemonGeneration = (await request("daemon.status")).result.generation;
      // A key of the test's own making, for a provider that is never called.
      assert.equal((await request("supervisor.install_open_model_credential", { entry_id: id, api_key: "test-key-for-the-fake-provider",
        base_url: "https://openrouter.ai/api/v1", model: "qwen/qwen3-coder", daemon_generation: daemonGeneration })).ok, true);
      assert.equal((await request("supervisor.install_host_grant", {
        entry_id: id, room_id: "room_1", agent_key: "owner/agent", grant_id: `grant-${id}`,
        supervisor_grant: `${id}-parent`, grant_generation: 1, api_url: "https://letagents.example", daemon_generation: daemonGeneration,
        host_id: "host-1", installation_id: "installation-1", grant_expires_at: new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
      })).ok, true);
    };
    await handOverSecrets();
    const view = async () => (await request("manifest.list")).result[0] as {
      observed_state: string; condition: string; last_error: string | null; activity?: Array<{ summary: string }>; permission_pending?: true;
      room_agent_state: { ingress: { state: string }; inbox: { state: string; detail: string | null } };
    };
    await eventually(() => processes.length === 1, "OpenCode is launched");
    await eventually(async () => (await view())?.room_agent_state?.ingress.state === "observing", "the agent listens to its room");
    const receipt = async (messageId: string) => (await inbox.receipts(id)).find((item) => item.source_message_id === messageId);
    type HostApprovals = {
      list(roomId: string): Promise<Array<{ status: string; detail: string | null; reference: Record<string, unknown> | null; presentation: unknown }>>;
      decide(input: unknown): Promise<string>;
    };
    let asks = 0;
    return { id, request, eventually, view, read, published, roomMessages, turns, sessions, processes, receipt, cleanup,
      daemon: () => daemon,
      get hostApprovals() { return (daemon as unknown as { hostApprovals: HostApprovals }).hostApprovals; },
      permissionReplies,
      /** The background service stops and starts again on the same files. Agent processes keep running, as they do when it is updated. */
      restartDaemon: async () => {
        await daemon.stop();
        daemon = makeDaemon();
        await daemon.start();
        (daemon as unknown as { publishNativeActivity: () => Promise<boolean> }).publishNativeActivity = async () => true;
        await handOverSecrets();
      },
      /** The access level the nth process was launched with, as OpenCode reads it. */
      launchedPermission: (index: number) => (JSON.parse(launches[index]?.env.OPENCODE_CONFIG_CONTENT ?? "{}") as { permission?: unknown }).permission,
      /** The newest process asks its owner to allow a shell command the turn's model wants to run. */
      ask: (turn: FakeTurn, command = "git status") => {
        asks += 1;
        const assistant = assistantWithTool(turn.id, `assistant-ask-${asks}`, 10 + asks, { status: "running", input: { command } }, `call-ask-${asks}`);
        turn.assistants.push(assistant);
        const port = turn.runningOn!;
        const native: OpenCodePermissionRequest = { id: `per_ask_${asks}`, sessionID: turn.sessionId, permission: "bash", patterns: [command],
          metadata: { command }, always: [], tool: { messageID: `assistant-ask-${asks}`, callID: `call-ask-${asks}` } };
        pendingPermissions.push({ port, request: native });
        for (const stream of streams) if (stream.port === port) stream.send({ type: "permission.asked", properties: native });
        return native;
      },
      receipts: () => inbox.receipts(id),
      /** Send the agent its nth room message and wait until its process has been given the prompt. */
      begin: async (ordinal: number) => {
        // Unless it was sent earlier and has been waiting behind the message before it.
        if (!roomMessages.some((message) => message.id === `msg_${ordinal}`)) {
          roomMessages.push({ id: `msg_${ordinal}`, sender: "someone", text: `request ${ordinal}`, activation: { for_current_agent: { decision: "activate" } } });
        }
        await eventually(async () => turns.length === ordinal && Boolean((await receipt(`msg_${ordinal}`))?.provider_turn_id), `msg_${ordinal} starts its turn`).catch(async (error) => {
          const current = await view();
          const row = await receipt(`msg_${ordinal}`);
          throw new Error(`${(error as Error).message}: row is ${row?.state} (${row?.last_error}); agent is ${current.observed_state}/${current.condition} (${current.last_error}); inbox ${current.room_agent_state.inbox.state} (${current.room_agent_state.inbox.detail})`);
        });
        return turns[ordinal - 1]!;
      },
      /** The turn ends in its session with these assistant messages, and the process that ran it reports the session idle. */
      end: (turn: FakeTurn, assistants: TranscriptMessage[]) => {
        turn.assistants = assistants;
        const port = turn.runningOn;
        turn.runningOn = null;
        for (const stream of streams) if (stream.port === port) stream.send({ type: "session.idle", properties: { sessionID: turn.sessionId } });
      },
      /**
       * From here on a convergence pass that has not begun waits until the
       * returned function lets it go, as passes wait for each other and for
       * the network. What delivery does by itself between two messages is
       * then all that happens between them.
       */
      holdConvergence: () => {
        const execution = (daemon as unknown as { providerExecution: { converge(...args: unknown[]): Promise<void> } }).providerExecution;
        const converge = execution.converge.bind(execution);
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        execution.converge = async (...args: unknown[]) => { await held; return converge(...args); };
        return () => { execution.converge = converge; release(); };
      },
      /** The agent's newest process ends now, as it does when it crashes: what its session holds of a running turn stays as it is. */
      exitProcess: () => {
        const process = processes.at(-1)!;
        for (const turn of turns) if (turn.runningOn === process.port) turn.runningOn = null;
        process.end({ type: "exit", code: 1, signal: null });
      },
      /** The turns in the agent's execution record, its recovery boundaries, and whether the record has a gap. */
      recorded: () => ({
        turns: read<{ provider_turn_id: string; state: string }>("SELECT provider_turn_id,state FROM runs WHERE agent_id=? ORDER BY created_at_ms,rowid"),
        boundaries: read<{ n: number }>("SELECT COUNT(*) AS n FROM agent_runtime_recoveries WHERE agent_id=? AND phase='complete'")[0]!.n,
        gaps: read<{ last: number; max: number }>("SELECT last_source_sequence AS last, max_observed_sequence AS max FROM execution_observers WHERE agent_id=?")
          .filter((observer) => observer.max !== observer.last).length,
      }) };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** What an OpenCode session holds of a turn whose process ended under it, and how the message then settles. */
const OPEN_MODEL_SESSION_AFTER_EXIT = {
  "its answer": { settles: "acknowledged", reason: null,
    assistants: (turnId: string, ordinal: number): TranscriptMessage[] => [assistantMessage(turnId, `assistant-${ordinal}`, 10, `Recovered ${ordinal}.`)] },
  "the provider's error": { settles: "acknowledged_failed", reason: /provider failure/i,
    assistants: (turnId: string, ordinal: number): TranscriptMessage[] => [{ info: { id: `assistant-${ordinal}`, role: "assistant", parentID: turnId,
      time: { created: 10, completed: 11 }, error: { name: "APIError", data: { message: "Exact provider failure." } } }, parts: [] }] },
  "a step that never finished": { settles: "acknowledged_failed", reason: PROCESS_ENDED_DURING_TURN,
    assistants: (turnId: string, ordinal: number): TranscriptMessage[] => [{ info: { id: `assistant-${ordinal}`, role: "assistant", parentID: turnId,
      time: { created: 10 } }, parts: [{ id: `text-${ordinal}`, type: "text", text: "Half of" }] }] },
  "nothing but the prompt": { settles: "acknowledged_failed", reason: PROCESS_ENDED_DURING_TURN, assistants: (): TranscriptMessage[] => [] },
  "a step whose tool call never returned": { settles: "acknowledged_failed", reason: PROCESS_ENDED_DURING_TURN,
    assistants: (turnId: string, ordinal: number): TranscriptMessage[] => [toolStep(turnId, `assistant-${ordinal}`, 10, "I will inspect the files.", "running")] },
  "a tool call that returned, with no step after it": { settles: "acknowledged_failed", reason: PROCESS_ENDED_DURING_TURN,
    assistants: (turnId: string, ordinal: number): TranscriptMessage[] => [toolStep(turnId, `assistant-${ordinal}`, 10, "I will inspect the files.", "completed")] },
  // The last step ended at the output limit before it wrote anything.
  "a last step cut off at the output limit with no text": { settles: "acknowledged_failed", reason: NO_REPLY_FAILURE.outputLimit,
    assistants: (turnId: string, ordinal: number): TranscriptMessage[] => [{ info: { id: `assistant-${ordinal}`, role: "assistant", parentID: turnId,
      time: { created: 10, completed: 11 } }, parts: [{ id: `finish-${ordinal}`, type: "step-finish", reason: "length" }] }] },
  // A tool call the owner's policy refused ends the turn there, whatever the model said before it.
  "a refused tool call after some narration": { settles: "acknowledged_failed", reason: NO_REPLY_FAILURE.deniedTool,
    assistants: (turnId: string, ordinal: number): TranscriptMessage[] => [{ info: { id: `assistant-${ordinal}`, role: "assistant", parentID: turnId,
      time: { created: 10, completed: 11 } }, parts: [{ id: `text-${ordinal}`, type: "text", text: "I will list the files." },
      { id: `tool-${ordinal}`, type: "tool", tool: "bash", callID: `call-${ordinal}`,
        state: { status: "error", input: { command: "ls" }, error: "The user rejected permission to use this specific tool call", time: { start: 10, end: 11 } } },
      { id: `finish-${ordinal}`, type: "step-finish", reason: "tool-calls" }] }] },
  // OpenCode goes on after a step it could not read a finish reason for.
  "a finished step with text, and a later step begun": { settles: "acknowledged_failed", reason: PROCESS_ENDED_DURING_TURN,
    assistants: (turnId: string, ordinal: number): TranscriptMessage[] => [
      { info: { id: `assistant-${ordinal}`, role: "assistant", parentID: turnId, time: { created: 10, completed: 11 } },
        parts: [{ id: `text-${ordinal}`, type: "text", text: "Half an answer." }, { id: `finish-${ordinal}`, type: "step-finish", reason: "unknown" }] },
      { info: { id: `assistant-${ordinal}-next`, role: "assistant", parentID: turnId, time: { created: 12 } }, parts: [] }] },
} as const;

test("an earlier process's session is read to the same answer or reason for every kind of turn it kept", async () => {
  const { adapter, handle, harness, runtimeRoot } = await spawnAdapter();
  try {
    for (const [left, session] of Object.entries(OPEN_MODEL_SESSION_AFTER_EXIT)) {
      harness.setTranscriptFactories([(turnId) => [userMessage(turnId), ...session.assistants(turnId, 1)]]);
      const result = await adapter.recoverRoomTurn(handle, { inboxItemId: `inbox-${left}`, providerTurnId: "turn-recovery",
        originProcessEnded: true, providerContinuationId: "session-open-model-earlier" });
      if (session.settles === "acknowledged") {
        assert.deepEqual([result.outcome, result.text], ["reply", "Recovered 1."], `${left}: the kept answer is the answer`);
        continue;
      }
      assert.equal((result as { providerContinuationId?: string }).providerContinuationId, "session-open-model-earlier", `${left}: the failure names the session that ran the turn`);
      assert.equal(result.text, null, left);
      assert.equal(result.outcome, session.reason === PROCESS_ENDED_DURING_TURN ? "interrupted" : "failed", left);
      if (typeof session.reason === "string") assert.equal(result.error, session.reason, left);
      else assert.match(result.error ?? "", session.reason, left);
    }
    assert.equal(harness.promptBodies.length, 0, "reading an earlier session never prompts the model");
  } finally {
    await rm(runtimeRoot, { recursive: true, force: true });
  }
});

// The full daemon run is slow (about 18 s a case on Windows), so it covers one
// case for each way a message settles: answered, failed with the provider's
// reason, and cut off by the exit. The test above checks every kind of turn.
const OPEN_MODEL_SESSION_AFTER_EXIT_DAEMON_CASES = ["its answer", "the provider's error", "nothing but the prompt"] as const;
for (const left of OPEN_MODEL_SESSION_AFTER_EXIT_DAEMON_CASES) {
  const session = OPEN_MODEL_SESSION_AFTER_EXIT[left];
  test(`an Open Model agent whose process ends during two turns in a row, leaving ${left} in the session, settles both without a person and answers its next message`, async () => {
    const { ACTIVITY_RECORD_CONTINUED_NOTICE } = await import(new URL("../../daemon/runtime-recovery-journal.ts", import.meta.url).href);
    const agent = await openModelDaemonFixture();
    let letConverge = () => {};
    try {
      for (const ordinal of [1, 2]) {
        const turn = await agent.begin(ordinal);
        await agent.eventually(() => agent.recorded().turns.at(-1)?.state === "active" && agent.recorded().turns.length === ordinal,
          `turn ${ordinal} is recorded as started`);
        letConverge();
        turn.assistants = session.assistants(turn.id, ordinal);
        // The next message is already waiting behind this one: it is dispatched the moment this one settles.
        agent.roomMessages.push({ id: `msg_${ordinal + 1}`, sender: "someone", text: `request ${ordinal + 1}`, activation: { for_current_agent: { decision: "activate" } } });
        await agent.eventually(async () => Boolean(await agent.receipt(`msg_${ordinal + 1}`)), `msg_${ordinal + 1} waits in the agent's inbox`);
        agent.exitProcess();
        await agent.eventually(() => agent.processes.length === ordinal + 1, `process ${ordinal + 1} replaces it`);
        // No later pass of the daemon comes between this message settling and the next one starting.
        letConverge = agent.holdConvergence();
        await agent.eventually(async () => (await agent.receipt(`msg_${ordinal}`))?.state === session.settles, `msg_${ordinal} settles ${session.settles}`).catch(async (error) => {
          const row = await agent.receipt(`msg_${ordinal}`);
          const current = await agent.view();
          throw new Error(`${(error as Error).message}: row is ${row?.state} (${row?.last_error}); agent is ${current.observed_state}/${current.condition} (${current.last_error})`);
        });
        const reason = (await agent.receipt(`msg_${ordinal}`))!.last_error;
        if (typeof session.reason === "string") assert.equal(reason, session.reason, "the room and the owner read why the message has no answer");
        else if (session.reason) assert.match(reason ?? "", session.reason, "the provider's own reason stays on the message");
      }
      // The third process takes the next message, in a session of its own.
      const third = await agent.begin(3);
      await agent.eventually(() => agent.recorded().turns.length === 3, "turn 3 is recorded as started");
      letConverge();
      agent.end(third, [assistantMessage(third.id, "assistant-3", 10, "Answer 3.")]);
      await agent.eventually(async () => (await agent.receipt("msg_3"))?.state === "acknowledged", "msg_3 is answered");

      assert.deepEqual(agent.published, left === "its answer" ? ["Recovered 1.", "Recovered 2.", "Answer 3."] : ["Answer 3."],
        "an answer the session kept is delivered; a turn that was cut off is never run again");
      assert.deepEqual(agent.turns.map((turn) => turn.sessionId), ["session-open-model-1", "session-open-model-2", "session-open-model-3"],
        "every process ran its turn in its own session, and each earlier turn was read where it ran");
      assert.equal(agent.turns.length, 3, "no prompt was sent twice");
      await agent.eventually(() => agent.recorded().turns.at(-1)?.state === "terminal", "the third turn is recorded to its end");
      const record = agent.recorded();
      // An ended process's turn cannot be given an ending by a process that
      // did not run it: it stays lost, behind the boundary that lets the
      // record go on, and its message carries what was read.
      assert.deepEqual(record.turns.map((turn) => turn.state), ["lost", "lost", "terminal"]);
      assert.equal(record.boundaries, 2, "one boundary for each ended process");
      assert.equal(record.gaps, 0, "the record has no gap");
      const current = await agent.view();
      assert.equal(current.condition, "none", current.last_error ?? "");
      assert.equal(current.room_agent_state.inbox.state, "empty", "nothing waits behind a message that needs a person");
      assert.ok(current.activity?.some((event) => event.summary === ACTIVITY_RECORD_CONTINUED_NOTICE), "the owner reads that part of the record is missing");
    } finally {
      letConverge();
      await agent.cleanup();
    }
  });
}

type OpenModelDaemonAgent = Awaited<ReturnType<typeof openModelDaemonFixture>>;

/** The owner saves a new permission mode. A running process keeps the one it started with. */
async function ownerSavesPermissionMode(agent: OpenModelDaemonAgent, permissionProfileId: string): Promise<void> {
  const daemonGeneration = (await agent.request("daemon.status")).result.generation;
  const saved = (await agent.request("supervisor.get_agent_configuration", { entry_id: agent.id, daemon_generation: daemonGeneration })).result;
  const updated = await agent.request("supervisor.update_agent_configuration", { entry_id: agent.id, daemon_generation: daemonGeneration,
    expected_revision: saved.config_revision,
    configuration: { model: saved.model, reasoning_effort: saved.reasoning_effort, charter: saved.charter, permission_profile_id: permissionProfileId } });
  assert.equal(updated.result.outcome, "updated", updated.error);
  assert.equal(updated.result.configuration.config_revision, saved.config_revision + 1);
}

/** The model of `turn` asks to run a command. The owner sees one card for it, allows it once, and the process is told so. */
async function ownerAllowsTheCommand(agent: OpenModelDaemonAgent, turn: Awaited<ReturnType<OpenModelDaemonAgent["begin"]>>): Promise<void> {
  const { createHash } = await import("node:crypto");
  const asked = agent.ask(turn, "git status");
  await agent.eventually(async () => (await agent.hostApprovals.list("room_1")).some((card) => card.status === "pending"), "the request is a card the owner can answer")
    .catch(async (error) => {
      const cards = await agent.hostApprovals.list("room_1");
      throw new Error(`${(error as Error).message}: cards are ${JSON.stringify(cards.map((card) => [card.status, card.detail]))}`);
    });
  const cards = (await agent.hostApprovals.list("room_1")).filter((card) => card.status === "pending");
  assert.equal(cards.length, 1);
  const card = cards[0]!;
  assert.ok(card.reference, "the request is journaled, so a decision can name it");
  assert.equal(agent.read<{ state: string }>("SELECT state FROM execution_approval_requests WHERE agent_id=?").at(-1)?.state, "requested");
  assert.equal(await agent.hostApprovals.decide({ expected: card.reference, decisionId: "decision-allow-once", actorId: "host-owner",
    decision: "allow_once", projectionSha256: createHash("sha256").update(JSON.stringify(card.presentation)).digest("hex") }), "resolved");
  assert.deepEqual(agent.permissionReplies, [{ id: asked.id, reply: "once" }], "the process was told to go ahead, once");
  assert.equal(agent.read<{ state: string }>("SELECT state FROM execution_approval_requests WHERE agent_id=?").at(-1)?.state, "resolved");
}

test("an Open Model agent whose process crashed after its owner changed its permission mode still gets answerable approval cards", async () => {
  const agent = await openModelDaemonFixture({ permissionProfileId: "full_access" });
  try {
    // The owner saves the new mode while a turn runs, so the process has not been replaced when it crashes.
    await agent.begin(1);
    await ownerSavesPermissionMode(agent, "ask_before_write");
    // The next message waits behind the one the process is running when it crashes.
    agent.roomMessages.push({ id: "msg_2", sender: "someone", text: "request 2", activation: { for_current_agent: { decision: "activate" } } });
    agent.exitProcess();
    await agent.eventually(() => agent.processes.length === 2, "a replacement process starts");
    await agent.eventually(async () => (await agent.receipt("msg_1"))?.state === "acknowledged_failed", "the cut-off message settles");
    await ownerAllowsTheCommand(agent, await agent.begin(2));
  } finally { await agent.cleanup(); }
});

test("an Open Model agent that was paused and resumed after its owner changed its permission mode still gets answerable approval cards", async () => {
  const agent = await openModelDaemonFixture({ permissionProfileId: "full_access" });
  try {
    const first = await agent.begin(1);
    // The new mode waits for the turn to end; the owner pauses the agent before it does.
    await ownerSavesPermissionMode(agent, "auto_review");
    assert.equal((await agent.request("manifest.set_desired_state", { id: agent.id, desired_state: "paused" })).ok, true);
    await agent.eventually(async () => (await agent.view()).observed_state === "paused", "the agent is paused");
    assert.equal((await agent.request("manifest.set_desired_state", { id: agent.id, desired_state: "running" })).ok, true);
    await agent.eventually(() => agent.processes.length === 2, "a new process starts on resume");
    assert.equal(first.runningOn === agent.processes[1]!.port, false, "the first turn did not move to it");
    await agent.eventually(async () => (await agent.receipt("msg_1"))?.state === "acknowledged_failed", "the turn the pause cut off settles, and is not run again");
    await ownerAllowsTheCommand(agent, await agent.begin(2));
  } finally { await agent.cleanup(); }
});

test("an Open Model agent asks its owner about a command while the mode the owner saved waits for the turn to end, and the owner's answer is accepted", async () => {
  const agent = await openModelDaemonFixture({ permissionProfileId: "full_access" });
  try {
    const first = await agent.begin(1);
    await ownerSavesPermissionMode(agent, "ask_before_write");
    assert.equal((await agent.view()).permission_pending, true, "the saved mode is not the one the process runs");
    // A saved mode that has not been applied does not make the owner's own answer wrong.
    await ownerAllowsTheCommand(agent, first);
    agent.end(first, [assistantMessage(first.id, "assistant-1", 10, "Done 1.")]);
    await agent.eventually(() => agent.processes.length === 2, "the process is replaced when the turn ends");
  } finally { await agent.cleanup(); }
});

const FULL_ACCESS = { "*": "allow" };
const ASK_BEFORE_WRITE = { "*": "allow", edit: "ask", bash: "ask" };

test("an idle Open Model agent is restarted at once with the permission mode its owner saved, and takes its next message under it", async () => {
  const agent = await openModelDaemonFixture({ permissionProfileId: "full_access" });
  const releaseConvergence = agent.holdConvergence();
  try {
    const first = await agent.begin(1);
    agent.end(first, [assistantMessage(first.id, "assistant-1", 10, "Done 1.")]);
    await agent.eventually(async () => (await agent.receipt("msg_1"))?.state === "acknowledged", "msg_1 is answered");
    assert.equal((await agent.view()).permission_pending, undefined, "nothing is pending before the owner saves");

    await ownerSavesPermissionMode(agent, "ask_before_write");
    // Between the save and the restart the owner is shown that the new level is not applied yet.
    assert.equal((await agent.view()).permission_pending, true, "the saved mode is pending until the process is replaced");
    assert.equal(agent.processes.length, 1);

    releaseConvergence();
    await agent.eventually(() => agent.processes.length === 2, "the idle process is replaced without a pause and resume");
    await agent.eventually(async () => (await agent.view()).permission_pending === undefined, "nothing is pending once the new process has the mode");
    assert.equal(agent.processes[0]!.alive, false, "the old process is gone");
    assert.deepEqual(agent.launchedPermission(0), FULL_ACCESS);
    assert.deepEqual(agent.launchedPermission(1), ASK_BEFORE_WRITE, "the replacement is launched with the saved mode");

    // The next message runs on the new process.
    const second = await agent.begin(2);
    assert.equal(second.runningOn, agent.processes[1]!.port, "the next turn runs under the saved mode");
    assert.equal(agent.processes.length, 2, "and nothing is restarted again");
  } finally { releaseConvergence(); await agent.cleanup(); }
});

test("an Open Model agent in the middle of a turn finishes it under the old mode, and the queued message waits for the replacement", async () => {
  const agent = await openModelDaemonFixture({ permissionProfileId: "full_access" });
  try {
    const first = await agent.begin(1);
    // The next message is already waiting behind the turn that is running.
    agent.roomMessages.push({ id: "msg_2", sender: "someone", text: "request 2", activation: { for_current_agent: { decision: "activate" } } });
    await agent.eventually(async () => Boolean(await agent.receipt("msg_2")), "msg_2 waits in the agent's inbox");

    await ownerSavesPermissionMode(agent, "ask_before_write");
    assert.equal((await agent.view()).permission_pending, true);
    // A turn is never interrupted for it, however long the daemon tries.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(agent.processes.length, 1, "the process is not replaced while its turn runs");
    assert.equal(agent.processes[0]!.alive, true);
    assert.equal(first.runningOn, agent.processes[0]!.port, "the turn is still running on it");
    assert.equal((await agent.view()).permission_pending, true, "and the owner is still told the new level waits");

    agent.end(first, [assistantMessage(first.id, "assistant-1", 10, "Done 1.")]);
    await agent.eventually(async () => (await agent.receipt("msg_1"))?.state === "acknowledged", "the turn finishes under the old mode");
    await agent.eventually(() => agent.processes.length === 2, "the process is replaced when its turn ends");
    const second = await agent.begin(2);
    assert.equal(second.runningOn, agent.processes[1]!.port, "the queued message is delivered to the replacement, never to the old process");
    assert.equal(agent.processes[0]!.alive, false);
    assert.deepEqual(agent.launchedPermission(1), ASK_BEFORE_WRITE);
    await agent.eventually(async () => (await agent.view()).permission_pending === undefined, "nothing is pending once the replacement runs");
  } finally { await agent.cleanup(); }
});

test("an Open Model agent whose background service restarted between its owner's save and the restart is still replaced with the saved mode", async () => {
  const agent = await openModelDaemonFixture({ permissionProfileId: "full_access" });
  try {
    const first = await agent.begin(1);
    agent.end(first, [assistantMessage(first.id, "assistant-1", 10, "Done 1.")]);
    await agent.eventually(async () => (await agent.receipt("msg_1"))?.state === "acknowledged", "msg_1 is answered");
    // The service goes down before it gets to replace the process.
    (agent.daemon() as unknown as { runtimeConfigurationApply: { refreshManaged(): Promise<void> } }).runtimeConfigurationApply.refreshManaged = async () => undefined;
    await ownerSavesPermissionMode(agent, "ask_before_write");
    assert.equal((await agent.view()).permission_pending, true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(agent.processes.length, 1, "nothing replaced the process yet");

    await agent.restartDaemon();
    await agent.eventually(() => agent.processes.length === 2, "the service that starts next replaces the process");
    await agent.eventually(async () => (await agent.view()).permission_pending === undefined, "and nothing is pending after that");
    assert.deepEqual(agent.launchedPermission(1), ASK_BEFORE_WRITE);
    const second = await agent.begin(2);
    assert.equal(second.runningOn, agent.processes[1]!.port, "the next turn runs under the saved mode");
  } finally { await agent.cleanup(); }
});

test("an Open Model agent whose background service restarted in the middle of its turn is replaced with the saved mode when that turn ends", async () => {
  const agent = await openModelDaemonFixture({ permissionProfileId: "full_access" });
  try {
    const first = await agent.begin(1);
    agent.roomMessages.push({ id: "msg_2", sender: "someone", text: "request 2", activation: { for_current_agent: { decision: "activate" } } });
    await agent.eventually(async () => Boolean(await agent.receipt("msg_2")), "msg_2 waits in the agent's inbox");
    await ownerSavesPermissionMode(agent, "ask_before_write");

    await agent.restartDaemon();
    // The process and its turn outlive the service. The saved mode is still waiting for them.
    await agent.eventually(async () => (await agent.view()).permission_pending === true, "the service that starts next still knows the saved mode is waiting");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(agent.processes.length, 1, "the turn that is running is not interrupted");
    assert.equal(agent.processes[0]!.alive, true);

    agent.end(first, [assistantMessage(first.id, "assistant-1", 10, "Done 1.")]);
    await agent.eventually(async () => (await agent.receipt("msg_1"))?.state === "acknowledged", "the turn finishes under the old mode");
    await agent.eventually(() => agent.processes.length === 2, "the process is replaced when the turn ends");
    const second = await agent.begin(2);
    assert.equal(second.runningOn, agent.processes[1]!.port, "the queued message runs under the saved mode");
    assert.deepEqual(agent.launchedPermission(1), ASK_BEFORE_WRITE);
    await agent.eventually(async () => (await agent.view()).permission_pending === undefined, "nothing is pending after that");
  } finally { await agent.cleanup(); }
});
