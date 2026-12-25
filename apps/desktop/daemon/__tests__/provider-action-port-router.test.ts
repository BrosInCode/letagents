import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";

import {
  antigravityApprovalKind,
  ProviderActionPortRouter,
  providerFromConnection,
  type NativeProviderAdapter,
} from "../provider-action-port-router.js";
import type {
  ProviderActionConnectionRef,
  ProviderActionRef,
  ProviderActionSpawn,
  ProviderActionTerminal,
} from "../provider-action-port.js";
import { SupervisorDaemon } from "../main.js";
import type { DaemonManifestEntry } from "../types.js";
import { daemonSocketRequest } from "../../electron/__tests__/daemon-socket-request.js";
import { removeTestDirectory } from "../../electron/__tests__/harness.js";
import { testNamedDaemonEndpoint } from "../../electron/__tests__/platform.js";
import {
  OpenModelProviderAdapter,
  type OpenModelProviderAdapterDependencies,
} from "#provider-runtime/agents/open-model-provider-adapter.js";
import type { ProviderProcessExit } from "#provider-runtime/agents/provider-evidence.js";

const TEST_PROVIDER_TURN_AUTHORITY = {
  work_attempt_id: "attempt-native-resolution",
  origin_execution_generation_id: "generation-native-resolution",
  provider_continuation_id: "thread-native-resolution",
} as const;
import { devMcpServerEntryFromEnv } from "../dev-spawn-options.js";
import { ManifestStore } from "../manifest-store.js";
import { SupervisedAgentInboxStore } from "../supervised-agent-inbox-store.js";
import type { NativeExecutionObservation, NativeTurnBoundary } from "../../shared/execution-protocol.js";
import type { ClaudeNativePermissionRequest, ProviderPermissionObservation, ProviderPermissionRequest } from "../../shared/provider-permissions.js";
import { noWorkLeaseHttp, runtimeReadySubscription, testDaemonEndpoint, WAIT_SCALE } from "./helpers/daemon-fixture.js";
import { connectDaemon } from "../../../../shared/daemon-endpoint.mjs";

const execFileAsync = promisify(execFile);

const ownedTestDeliveryHttp = {
  latest: async () => ({ messages: [] }),
  poll: async ({ signal }: { signal: AbortSignal }) => new Promise<{ messages: never[] }>((resolve) => {
    if (signal.aborted) resolve({ messages: [] });
    else signal.addEventListener("abort", () => resolve({ messages: [] }), { once: true });
  }),
  publish: async () => {},
};

const ownedTestGrantHttp = {
  ...noWorkLeaseHttp,
  createWorkerSession: async ({ agentInstanceId }: { agentInstanceId: string }) => ({
    sessionId: `session_${agentInstanceId.replace(/:/g, "_")}`,
    bearer: `bearer_${agentInstanceId}`,
    bearerId: `bearer_id_${agentInstanceId}`,
    expiresAt: "2099-01-01T00:00:00.000Z",
  }),
};

async function installOwnedTestGrant(socketPath: string, entryId: string, roomId: string): Promise<void> {
  const generation = ((await daemonRequest(socketPath, "daemon.status")).result as { generation: number }).generation;
  const installed = await daemonRequest(socketPath, "supervisor.install_host_grant", {
    entry_id: entryId,
    room_id: roomId,
    agent_key: `owner/${entryId}`,
    grant_id: `grant_${entryId}_${generation}`,
    supervisor_grant: `grant-secret-${entryId}`,
    grant_generation: generation,
    api_url: "http://127.0.0.1:9",
    daemon_generation: generation,
    host_id: "host-test",
    installation_id: "installation-test",
    grant_expires_at: "2099-01-01T00:00:00.000Z",
  });
  assert.equal(installed.ok, true, installed.error);
  const bootstrapped = await daemonRequest(socketPath, "supervisor.bootstrap_room_ingress", {
    entry_id: entryId,
    daemon_generation: generation,
  });
  assert.equal(bootstrapped.ok, true, bootstrapped.error);
}

async function eventually(predicate: () => Promise<boolean>, label: string, timeoutMs = 4_000 * WAIT_SCALE): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function daemonRequest(socketPath: string, method: string, params?: unknown): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  return daemonSocketRequest(socketPath, method, params);
}

type FakeProvider = "codex" | "claude-code" | "open-model" | "antigravity";

test("restoration preserves permission ownership while replacement retires it", async () => {
  const adapter = fakeAdapter("codex", []);
  const router = new ProviderActionPortRouter({ codex: async () => adapter });
  const handle = await router.spawn({ provider: "codex", workAttemptId: "repair", roomId: "room", cwd: "/repo", launchPolicy: {} });
  const request = { workAttemptId: handle.workAttemptId, expectedProviderContinuationId: handle.providerContinuationId!, cwd: "/repo", launchPolicy: {} };
  const native = { id: 1, method: "item/commandExecution/requestApproval", connectionId: "socket-1",
    params: { threadId: handle.providerContinuationId, turnId: "turn", itemId: "item", startedAtMs: 1 } };
  const listeners: Parameters<NonNullable<NativeProviderAdapter["observePermissions"]>>[1][] = [];
  adapter.observePermissions = async (_handle, listener) => { listeners.push(listener); };
  const events: ProviderPermissionObservation[] = [];
  await router.observePermissions(handle, event => events.push(event), new AbortController().signal);
  const snapshot = { type: "snapshot" as const, connectionId: "socket-1", requests: [native] };
  listeners[0]!(snapshot);
  const toldRecorded: string[] = [];
  adapter.repairContinuation = async nativeHandle => {
    listeners[0]!(snapshot); // Pending requests can arrive while restoration awaits the provider.
    return { handle: nativeHandle, outcome: "rematerialized", previousProviderContinuationId: request.expectedProviderContinuationId,
      replacementProviderContinuationId: request.expectedProviderContinuationId, notices: ["said while restoring"],
      noticesRecorded: () => { toldRecorded.push("restoring"); } };
  };
  const restored = await router.repairContinuation(handle, request, { checkpointReplacement: async () => {} });
  listeners[0]!(snapshot);
  assert.equal(restored.handle, handle);
  // The provider's owner-visible lines of a repair reach the daemon in its result.
  assert.deepEqual(restored.notices, ["said while restoring"]);
  // So does the way to tell the provider that they are recorded. The router does not call it.
  assert.deepEqual(toldRecorded, []);
  restored.noticesRecorded!();
  assert.deepEqual(events.map(event => event.type), ["snapshot", "snapshot", "snapshot"]);
  adapter.repairContinuation = async nativeHandle => {
    nativeHandle.providerContinuationId = "replacement";
    return { handle: nativeHandle, outcome: "replaced", previousProviderContinuationId: request.expectedProviderContinuationId,
      replacementProviderContinuationId: "replacement", notices: ["said while replacing"],
      noticesRecorded: () => { toldRecorded.push("replacing"); } };
  };
  const replaced = await router.repairContinuation(handle, request, { checkpointReplacement: async () => {} });
  assert.deepEqual(replaced.notices, ["said while replacing"]);
  replaced.noticesRecorded!();
  assert.deepEqual(toldRecorded, ["restoring", "replacing"]);
  listeners[0]!(snapshot);
  assert.equal(events.at(-1)!.type, "unavailable");
  assert.deepEqual(await router.correlatePermissionTurn(replaced.handle, { provider: "codex", native }), { outcome: "correlation_unproven" });
  await router.observePermissions(replaced.handle, event => events.push(event), new AbortController().signal);
  const current = { ...native, params: { ...native.params, threadId: "replacement" } };
  listeners[1]!({ type: "snapshot", connectionId: "socket-1", requests: [current] });
  assert.equal(events.at(-1)!.type, "snapshot");
  assert.equal((await router.correlatePermissionTurn(replaced.handle, { provider: "codex", native: current })).outcome, "correlated");
});

for (const mutation of ["handle", "continuation", "pid", "connection", "owner", "detach"] as const) {
  test(`restoration rejects changed ${mutation} authority`, async () => {
    const adapter = fakeAdapter("codex", []);
    const router = new ProviderActionPortRouter({ codex: async () => adapter });
    const spawn = { provider: "codex", workAttemptId: "repair", roomId: "room", cwd: "/repo", launchPolicy: {} };
    const handle = await router.spawn(spawn);
    const continuation = handle.providerContinuationId!;
    const controller = new AbortController();
    let successor = handle;
    adapter.repairContinuation = async nativeHandle => {
      if (mutation === "handle") nativeHandle = { ...nativeHandle };
      if (mutation === "continuation") nativeHandle.providerContinuationId = "different";
      if (mutation === "pid") nativeHandle.pid! += 1;
      if (mutation === "connection") nativeHandle.providerConnection!.processIdentity = "different-birth";
      if (mutation === "owner") successor = await router.spawn(spawn);
      if (mutation === "detach") controller.abort();
      return { handle: nativeHandle, outcome: "rematerialized", previousProviderContinuationId: continuation,
        replacementProviderContinuationId: nativeHandle.providerContinuationId! };
    };
    await assert.rejects(router.repairContinuation(handle, { workAttemptId: "repair",
      expectedProviderContinuationId: continuation, cwd: "/repo", launchPolicy: {} }, {
      checkpointReplacement: async () => {}, detachSignal: controller.signal,
    }), /ownership changed|process identity|must preserve/);
    if (mutation === "owner") await router.poke(successor, "still owned");
  });
}

test("permission routing preserves frozen Codex request identity and fences native dispatch", async () => {
  const calls: string[] = [];
  const adapter = fakeAdapter("codex", calls);
  const router = new ProviderActionPortRouter({ codex: async () => adapter });
  const handle = await router.spawn({ provider: "codex", workAttemptId: "permission", roomId: "room", cwd: "/repo", launchPolicy: {} });
  const native = Object.freeze({ id: 1, method: "item/commandExecution/requestApproval", connectionId: "socket-1",
    params: Object.freeze({ threadId: handle.providerContinuationId, turnId: "turn", itemId: "item", startedAtMs: 1 }) });
  const request = { provider: "codex" as const, native };
  adapter.observePermissions = async (_handle, listener) => { listener({ type: "snapshot", connectionId: "socket-1", requests: [native] }); };
  await router.observePermissions(handle, event => {
    assert.equal(event.type, "snapshot");
    if (event.type === "snapshot") { assert.equal(event.requests[0]!.native, native); assert.equal(event.connectionId, "socket-1"); }
  }, new AbortController().signal);
  assert.deepEqual(await router.correlatePermissionTurn(handle, request), { outcome: "correlated", providerContinuationId: handle.providerContinuationId, providerTurnId: "turn", kind: "command" });
  adapter.replyPermission = async (_handle, expected, _reply, options) => {
    assert.equal(expected, native);
    await options!.beforeNativeDispatch(); options!.assertNativeDispatch!(); calls.push("send");
    return { outcome: "sent", scope: "request" };
  };
  assert.deepEqual(await router.replyPermission(handle, request, "once", {
    beforeNativeDispatch: async () => { calls.push("intent"); }, assertNativeDispatch: () => { calls.push("fence"); },
  }), { outcome: "sent_unacknowledged", nativeScope: "request" });
  assert.deepEqual(calls.slice(-3), ["intent", "fence", "send"]);
  await assert.rejects(router.replyPermission(handle, request, "once", {
    beforeNativeDispatch: async () => {}, assertNativeDispatch: () => { throw new Error("closed"); },
  }), /closed/);
  assert.equal(calls.filter(value => value === "send").length, 1);
  await assert.rejects(router.replyPermission({ ...handle, providerConnection: { ...handle.providerConnection!, processIdentity: "forged" } }, request, "once", { beforeNativeDispatch: async () => {} }), /binding changed/);
});

test("Codex permission snapshots reject missing or inconsistent RPC identity", async () => {
  const adapter = fakeAdapter("codex", []);
  const router = new ProviderActionPortRouter({ codex: async () => adapter });
  const handle = await router.spawn({ provider: "codex", workAttemptId: "permission", roomId: "room", cwd: "/repo", launchPolicy: {} });
  const native = Object.freeze({ id: 1, method: "item/commandExecution/requestApproval", connectionId: "socket-1",
    params: { threadId: handle.providerContinuationId, turnId: "turn", itemId: "item", startedAtMs: 1 } });
  let emit!: Parameters<NonNullable<NativeProviderAdapter["observePermissions"]>>[1];
  adapter.observePermissions = async (_handle, listener) => { emit = listener; };
  const events: ProviderPermissionObservation[] = [];
  await router.observePermissions(handle, event => events.push(event), new AbortController().signal);
  for (const snapshot of [
    { type: "snapshot" as const, requests: [] },
    { type: "snapshot" as const, requests: [native] },
    { type: "snapshot" as const, connectionId: " ", requests: [] },
    { type: "snapshot" as const, connectionId: "socket-2", requests: [native] },
    { type: "snapshot" as const, connectionId: "socket-1", requests: [native, { ...native, id: 2, connectionId: "socket-2" }] },
  ]) {
    emit(snapshot);
    assert.deepEqual(events.at(-1), { type: "degraded" });
  }
  emit({ type: "snapshot", connectionId: "socket-1", requests: [] });
  assert.deepEqual(events.at(-1), { type: "snapshot", connectionId: "socket-1", requests: [] });
});

test("Codex generic permission routing requires an exact bounded current-turn profile", async () => {
  const adapter = fakeAdapter("codex", []);
  const router = new ProviderActionPortRouter({ codex: async () => adapter });
  const handle = await router.spawn({ provider: "codex", workAttemptId: "permission", roomId: "room", cwd: "/repo", launchPolicy: {} });
  const native = Object.freeze({ id: 1, method: "item/permissions/requestApproval", connectionId: "socket-1",
    params: Object.freeze({ threadId: handle.providerContinuationId, turnId: "turn", itemId: "item", startedAtMs: 1,
      cwd: "/repo", permissions: { network: { enabled: true } } }) });
  adapter.inspectPermissionProfile = async (_handle, expected) => expected === native
    ? structuredClone(native.params.permissions) : null;
  assert.deepEqual(await router.correlatePermissionTurn(handle, { provider: "codex", native }), {
    outcome: "correlated", providerContinuationId: handle.providerContinuationId, providerTurnId: "turn", kind: "network",
  });
  for (const params of [
    { ...native.params, permissions: undefined },
    { ...native.params, permissions: "network" },
    { ...native.params, permissions: { network: { enabled: true }, reason: "x".repeat(24 * 1024) } },
  ]) {
    assert.deepEqual(await router.correlatePermissionTurn(handle, { provider: "codex", native: { ...native, params } }),
      { outcome: "correlation_unproven" });
  }
  adapter.inspectPermissionProfile = async () => {
    await router.spawn({ provider: "codex", workAttemptId: "permission", roomId: "room", cwd: "/repo", launchPolicy: {} });
    return structuredClone(native.params.permissions);
  };
  assert.deepEqual(await router.correlatePermissionTurn(handle, { provider: "codex", native }),
    { outcome: "correlation_unproven" });
});

test("Codex MCP tool routing requires exact live adapter inspection without itemId or startedAtMs", async () => {
  const adapter = fakeAdapter("codex", []);
  const router = new ProviderActionPortRouter({ codex: async () => adapter });
  const spawn = { provider: "codex", workAttemptId: "permission", roomId: "room", cwd: "/repo", launchPolicy: {} };
  const handle = await router.spawn(spawn);
  const native = Object.freeze({ id: 1, method: "mcpServer/elicitation/request", connectionId: "socket-1",
    params: Object.freeze({ threadId: handle.providerContinuationId, turnId: "turn" }) });
  const request = { provider: "codex" as const, native };
  assert.deepEqual(await router.correlatePermissionTurn(handle, request), { outcome: "correlation_unproven" });
  adapter.inspectPermissionMcpToolCall = async (_handle, expected) => expected === native ? native.params : null;
  assert.deepEqual(await router.correlatePermissionTurn(handle, request), {
    outcome: "correlated", providerContinuationId: handle.providerContinuationId, providerTurnId: "turn", kind: "command",
  });
  assert.deepEqual(await router.correlatePermissionTurn(handle, { ...request, native: { ...native } }), { outcome: "correlation_unproven" });
  adapter.inspectPermissionMcpToolCall = async () => { await router.spawn(spawn); return native.params; };
  assert.deepEqual(await router.correlatePermissionTurn(handle, request), { outcome: "correlation_unproven" });
});

test("permission routing snapshots OpenCode payloads and refuses replacement during broker checkpoint", async () => {
  const adapter = fakeAdapter("open-model", []);
  const router = new ProviderActionPortRouter({ "open-model": async () => adapter });
  const spawn = { provider: "open-model", workAttemptId: "permission", roomId: "room", cwd: "/repo", launchPolicy: {} };
  const handle = await router.spawn(spawn);
  const native = { id: "request", sessionID: handle.providerContinuationId!, permission: "bash", patterns: [], metadata: {}, always: [] };
  const request = { provider: "open-model" as const, native };
  adapter.observePermissions = async (_handle, listener) => { listener({ type: "snapshot", connectionId: "socket-1", requests: [native] }); };
  let observedConnection: string | null = null;
  await router.observePermissions(handle, event => {
    if (event.type === "snapshot") {
      assert.notEqual(event.requests[0]!.native, native);
      assert.deepEqual(event.requests[0]!.native, native);
      observedConnection = event.connectionId;
    }
  }, new AbortController().signal);
  assert.match(observedConnection!, /^[a-f0-9]{64}$/);
  let sends = 0;
  adapter.replyPermission = async (_handle, expected, _reply, options) => {
    assert.notEqual(expected, native); assert.deepEqual(expected, native);
    await options!.beforeNativeDispatch(); options!.assertNativeDispatch!(); sends++;
    return { outcome: "processed", nativeScope: "session_pending" };
  };
  assert.deepEqual(await router.replyPermission(handle, request, "reject", { beforeNativeDispatch: async () => {} }), { outcome: "native_processed", nativeScope: "session_pending" });
  await assert.rejects(router.replyPermission(handle, request, "once", { beforeNativeDispatch: async () => { await router.spawn(spawn); } }), /binding changed/);
  assert.equal(sends, 1);
});

test("Codex file-change routing requires inspected edits and fences replacement during inspection", async () => {
  const adapter = fakeAdapter("codex", []);
  const router = new ProviderActionPortRouter({ codex: async () => adapter });
  const spawn = { provider: "codex", workAttemptId: "permission", roomId: "room", cwd: "/repo", launchPolicy: {} };
  const handle = await router.spawn(spawn);
  const native = Object.freeze({ id: 1, method: "item/fileChange/requestApproval", connectionId: "socket-1",
    params: Object.freeze({ threadId: handle.providerContinuationId, turnId: "turn", itemId: "item", startedAtMs: 1 }) });
  const request = { provider: "codex" as const, native };
  assert.deepEqual(await router.correlatePermissionTurn(handle, request), { outcome: "correlation_unproven" });
  const changes = [{ path: "/repo/new.txt", kind: { type: "add" as const }, diff: "exact contents" }];
  adapter.inspectPermissionFileChanges = async (_handle, expected) => { assert.equal(expected, native); return changes; };
  assert.deepEqual(await router.correlatePermissionTurn(handle, request), { outcome: "correlated",
    providerContinuationId: handle.providerContinuationId, providerTurnId: "turn", kind: "file_change", fileChanges: changes });
  adapter.replyPermission = async (_handle, expected, _reply, options) => {
    assert.equal(expected, native); assert.deepEqual(options!.expectedFileChanges, changes);
    await options!.beforeNativeDispatch(); options!.assertNativeDispatch!();
    return { outcome: "sent", scope: "request" };
  };
  await router.replyPermission(handle, request, "once", { expectedFileChanges: changes, beforeNativeDispatch: async () => {} });
  adapter.inspectPermissionFileChanges = async () => { await router.spawn(spawn); return changes; };
  assert.deepEqual(await router.correlatePermissionTurn(handle, request), { outcome: "correlation_unproven" });
});

test("permission correlation and post-dispatch results reject replacement across native awaits", async () => {
  const adapter = fakeAdapter("open-model", []);
  const router = new ProviderActionPortRouter({ "open-model": async () => adapter });
  const spawn = { provider: "open-model", workAttemptId: "permission", roomId: "room", cwd: "/repo", launchPolicy: {} };
  let handle = await router.spawn(spawn);
  const request = { provider: "open-model" as const, native: { id: "request", sessionID: handle.providerContinuationId!, permission: "bash", patterns: [], metadata: {}, always: [] } };
  adapter.correlatePermissionTurn = async nativeHandle => {
    await router.spawn(spawn);
    return { outcome: "correlated", providerContinuationId: nativeHandle.providerContinuationId!, providerTurnId: "turn" };
  };
  assert.deepEqual(await router.correlatePermissionTurn(handle, request), { outcome: "correlation_unproven" });
  handle = await router.spawn(spawn);
  let sends = 0;
  adapter.replyPermission = async (_handle, _request, _reply, options) => {
    await options!.beforeNativeDispatch(); options!.assertNativeDispatch!(); sends++;
    await router.spawn(spawn);
    throw Object.assign(new Error("native response lost"), { outcome: "not_pending" });
  };
  await assert.rejects(router.replyPermission(handle, request, "reject", { beforeNativeDispatch: async () => {} }), { outcome: "uncertain" });
  assert.equal(sends, 1);
});

// Antigravity's adapter sends Claude Code's native shape. The router tags it with its own provider and
// answers it as Claude's; only the approval kind follows the tool it names.
for (const provider of ["claude-code", "antigravity"] as const) {
  test(`${provider} permission routing tags, closes, correlates and answers Claude-shaped requests`, async () => {
    const calls: string[] = [];
    const adapter = fakeAdapter(provider, calls);
    const router = new ProviderActionPortRouter({ [provider]: async () => adapter });
    const spawn = { provider, workAttemptId: "permission", roomId: "room", cwd: "/repo", launchPolicy: {} };
    const handle = await router.spawn(spawn);
    const tool = (id: string, tool_name: string, input: Record<string, unknown>): ClaudeNativePermissionRequest =>
      ({ id, request: { subtype: "can_use_tool", tool_name, tool_use_id: `${id}-tool`, input } });
    const natives = [tool("bash", "Bash", { command: "npm test" }), tool("write", "Write", { file_path: "/repo/a.ts", content: "x" }),
      tool("edit", "Edit", { file_path: "/repo/a.ts", old_string: "a", new_string: "b" }), tool("multi", "MultiEdit", { file_path: "/repo/a.ts" }),
      tool("notebook", "NotebookEdit", { notebook_path: "/repo/a.ipynb" }), tool("fetch", "WebFetch", { url: "https://example.test/" }),
      tool("search", "WebSearch", { query: "acp" }), tool("own", "browser_click", { selector: "#go" })];
    let emit!: Parameters<NonNullable<NativeProviderAdapter["observePermissions"]>>[1];
    adapter.observePermissions = async (_handle, listener) => { emit = listener; };
    const events: ProviderPermissionObservation[] = [];
    await router.observePermissions(handle, event => events.push(event), new AbortController().signal);
    emit({ type: "snapshot", requests: natives });
    const snapshot = events.at(-1)!;
    assert.equal(snapshot.type, "snapshot");
    if (snapshot.type !== "snapshot") return;
    assert.match(snapshot.connectionId!, /^[a-f0-9]{64}$/);
    assert.deepEqual(snapshot.requests, natives.map(native => ({ provider, native })));
    assert.notEqual(snapshot.requests[0]!.native, natives[0], "the native payload is copied, never shared");
    const requests = snapshot.requests as Extract<ProviderPermissionRequest, { provider: typeof provider }>[];

    emit({ type: "request_closed", request: natives[1]!, providerContinuationId: handle.providerContinuationId!, providerTurnId: "turn" });
    assert.deepEqual(events.at(-1), { type: "request_closed", request: { provider, native: natives[1] },
      providerContinuationId: handle.providerContinuationId, providerTurnId: "turn" });
    const before = events.length;
    emit({ type: "request_closed", request: { id: 1, method: "item/commandExecution/requestApproval", connectionId: "socket" } });
    assert.equal(events.length, before, "a Codex-shaped closure is not this provider's");

    const asked: ClaudeNativePermissionRequest[] = [];
    adapter.correlatePermissionTurn = async (nativeHandle, request) => {
      asked.push(request as ClaudeNativePermissionRequest);
      return { outcome: "correlated", providerContinuationId: nativeHandle.providerContinuationId!, providerTurnId: "turn" };
    };
    const kinds: string[] = [];
    for (const request of requests) {
      const correlated = await router.correlatePermissionTurn(handle, request);
      assert.equal(correlated.outcome, "correlated");
      if (correlated.outcome === "correlated") {
        assert.equal(correlated.providerTurnId, "turn");
        assert.equal(correlated.providerContinuationId, handle.providerContinuationId);
        kinds.push(correlated.kind);
      }
    }
    assert.deepEqual(kinds, provider === "claude-code" ? natives.map(() => "command")
      : ["command", "file_change", "file_change", "file_change", "file_change", "network", "network", "command"]);
    assert.deepEqual(asked, natives);
    assert.notEqual(asked[0], requests[0]!.native, "the adapter correlates a copy");
    const other = provider === "claude-code" ? "antigravity" : "claude-code";
    assert.deepEqual(await router.correlatePermissionTurn(handle, { provider: other, native: natives[0]! }), { outcome: "correlation_unproven" },
      "a request tagged for the other Claude-shaped provider is never this runtime's");
    adapter.correlatePermissionTurn = async () => ({ outcome: "correlated", providerContinuationId: "another-session", providerTurnId: "turn" });
    assert.deepEqual(await router.correlatePermissionTurn(handle, requests[0]!), { outcome: "correlation_unproven" });
    adapter.correlatePermissionTurn = async () => ({ outcome: "correlation_unproven" });
    assert.deepEqual(await router.correlatePermissionTurn(handle, requests[0]!), { outcome: "correlation_unproven" });

    adapter.replyPermission = async (_handle, expected, reply, options) => {
      assert.notEqual(expected, requests[0]!.native); assert.deepEqual(expected, natives[0]);
      await options!.beforeNativeDispatch(); options!.assertNativeDispatch!(); calls.push(`send:${reply}`);
      return { outcome: "sent", scope: "request" };
    };
    for (const reply of ["once", "reject"] as const) {
      assert.deepEqual(await router.replyPermission(handle, requests[0]!, reply, {
        beforeNativeDispatch: async () => { calls.push("intent"); }, assertNativeDispatch: () => { calls.push("fence"); },
      }), { outcome: "sent_unacknowledged", nativeScope: "request" });
    }
    assert.deepEqual(calls.slice(-6), ["intent", "fence", "send:once", "intent", "fence", "send:reject"]);
    await assert.rejects(router.replyPermission(handle, { provider: other, native: natives[0]! }, "once", { beforeNativeDispatch: async () => {} }),
      /binding changed/);
    adapter.replyPermission = async (_handle, _request, _reply, options) => {
      await options!.beforeNativeDispatch(); options!.assertNativeDispatch!();
      return { outcome: "processed", nativeScope: "request" };
    };
    await assert.rejects(router.replyPermission(handle, requests[0]!, "once", { beforeNativeDispatch: async () => {} }), { outcome: "uncertain" },
      "only a sent reply is a Claude-shaped provider's evidence");
    await router.spawn(spawn);
    emit({ type: "snapshot", requests: natives });
    assert.deepEqual(events.at(-1), { type: "unavailable" }, "a replaced runtime's requests are no longer observed");
  });
}

test("Antigravity's approval kind follows the tool its adapter names", () => {
  for (const name of ["Bash", "browser_click", "Read", "", "bash"]) assert.equal(antigravityApprovalKind(name), "command", name);
  for (const name of ["Write", "Edit", "MultiEdit", "NotebookEdit"]) assert.equal(antigravityApprovalKind(name), "file_change", name);
  for (const name of ["WebFetch", "WebSearch"]) assert.equal(antigravityApprovalKind(name), "network", name);
});

function fakeAdapter(provider: FakeProvider, calls: string[]): NativeProviderAdapter {
  const handles = new Map<string, ReturnType<typeof nativeHandle>>();
  let nextPid = provider === "codex" ? 100 : provider === "claude-code" ? 200 : provider === "antigravity" ? 400 : 300;
  return {
    capabilities: () => ({
      resume: true,
      midTurnInjection: false,
      transcriptAccess: true,
      permissionPromptBridging: false,
      survivesRestart: provider === "codex",
      turnControl: "native_interrupt",
    }),
    async spawn(input: ProviderActionSpawn) {
      calls.push(`${provider}:spawn:${input.workAttemptId}`);
      const handle = {
        ...nativeHandle(provider, input.workAttemptId, `continuation:${input.workAttemptId}`, ++nextPid),
        ...(input.lifecycleAuthorityMode ? { lifecycleAuthorityMode: input.lifecycleAuthorityMode } : {}),
      };
      handles.set(input.workAttemptId, handle);
      return handle;
    },
    async attach(ref: ProviderActionRef) {
      calls.push(`${provider}:attach:${ref.workAttemptId}`);
      return handles.get(ref.workAttemptId) ?? null;
    },
    async resume(ref: ProviderActionRef, input: ProviderActionSpawn) {
      calls.push(`${provider}:resume:${ref.workAttemptId}`);
      const handle = nativeHandle(provider, input.workAttemptId, ref.providerContinuationId, ++nextPid);
      handles.set(input.workAttemptId, handle);
      return handle;
    },
    async poke(handle, message) { calls.push(`${provider}:poke:${handle.workAttemptId}:${message}`); },
    async controlTurn(handle, correction, options) {
      await options?.markDispatched?.();
      calls.push(`${provider}:control:${handle.workAttemptId}:${correction ?? "stop"}`);
      return { capability: "native_interrupt", interrupted: true, resumed: Boolean(correction), state: correction ? "working" : "idle" };
    },
    async runRoomTurn(handle, request, options) {
      await options?.beforeNativeDispatch?.();
      calls.push(`${provider}:room-turn:${handle.workAttemptId}:${request.inboxItemId}`);
      return { turnId: `turn:${request.inboxItemId}`, outcome: "reply", text: "bounded reply" };
    },
    async stop(handle): Promise<ProviderActionTerminal> {
      calls.push(`${provider}:stop:${handle.workAttemptId}`);
      return { endedAt: "2026-07-15T00:00:00.000Z", exitCode: 0, signal: "SIGTERM", terminalCause: "stopped", providerContinuationId: handle.providerContinuationId };
    },
    onExit: () => () => {},
    onStream: () => () => {},
  };
}

function nativeHandle(
  provider: FakeProvider,
  workAttemptId: string,
  providerContinuationId: string,
  pid = provider === "codex" ? 101 : provider === "claude-code" ? 202 : provider === "antigravity" ? 404 : 303,
) {
  return {
    workAttemptId,
    pid,
    providerContinuationId,
    providerConnection: provider === "codex"
      ? { kind: "codex_app_server" as const, url: `ws://127.0.0.1:${pid}`, pid, processIdentity: `codex:${pid}` }
      : provider === "open-model"
        ? {
            kind: "opencode_server" as const,
            url: `http://127.0.0.1:${pid}`,
            pid,
            processIdentity: `opencode:${pid}`,
            serverAuthPath: `/tmp/opencode-${pid}.json`,
          }
        : provider === "antigravity"
          ? { kind: "antigravity_acp" as const, pid, processIdentity: `agy:${pid}` }
          : { kind: "claude_cli" as const, pid, processIdentity: `claude:${pid}` },
    observedState: () => "working" as const,
  };
}

test("provider router prefers exact Codex stopRef over a remembered protocol terminal with no fallback", async () => {
  const calls: string[] = [];
  const seen: ProviderActionRef[] = [];
  const adapter: NativeProviderAdapter = {
    ...fakeAdapter("codex", calls),
    stopRef: async (ref) => {
      seen.push(ref);
      return { endedAt: "2026-08-31T00:00:00.000Z", exitCode: null, signal: null, terminalCause: "stopped", providerContinuationId: ref.providerContinuationId };
    },
  };
  const router = new ProviderActionPortRouter({ codex: async () => adapter });
  const handle = await router.spawn({ provider: "codex", workAttemptId: "exact-stop", roomId: "room", cwd: "/tmp/exact-stop", launchPolicy: {} });
  const ref: ProviderActionRef = { provider: "codex", workAttemptId: handle.workAttemptId, providerContinuationId: handle.providerContinuationId!, providerConnection: { ...handle.providerConnection! } };
  const original = structuredClone(ref);
  const stopped = router.stopRef(ref, { actionId: "stop-exact-birth" });
  ref.providerContinuationId = "mutated";
  ref.providerConnection!.pid = 9999;
  await stopped;
  assert.deepEqual(seen, [original], "exact reference is snapshotted before loading the adapter");
  assert.equal((await router.attachAction("stop-exact-birth", original.workAttemptId)).state, "attached");
  await new ProviderActionPortRouter({ codex: async () => adapter }).stopRef(original);
  assert.equal(seen.length, 2, "restart recovery does not need a remembered handle");
  await assert.rejects(router.stopRef({ ...original, provider: "cursor" }), /Conflicting provider identities/);
  await assert.rejects(router.stopRef({ ...original, providerConnection: { kind: "cursor_cli", pid: 101, processIdentity: "codex:101" } }), /Conflicting provider identities/);
  adapter.stopRef = async () => { throw new Error("process identity is unknown"); };
  await assert.rejects(router.stopRef(original), /process identity is unknown/);
  assert.deepEqual(calls, ["codex:spawn:exact-stop"], "refusal must not fall back to cached ordinary stop");
});

test("provider router preserves Cursor's remembered-stop path", async () => {
  const calls: string[] = [];
  const adapter: NativeProviderAdapter = {
    ...fakeAdapter("claude-code", calls),
    spawn: async (input) => ({ ...nativeHandle("claude-code", input.workAttemptId, "cursor-session", 202), providerConnection: { kind: "cursor_cli", pid: 202, processIdentity: "cursor:202" } }),
    stopRef: async () => { throw new Error("cached Cursor stop must retain its existing behavior"); },
  };
  const router = new ProviderActionPortRouter({ cursor: async () => adapter });
  const handle = await router.spawn({ provider: "cursor", workAttemptId: "cursor-stop", roomId: "room", cwd: "/tmp/cursor", launchPolicy: {} });
  await router.stopRef({ provider: "cursor", workAttemptId: handle.workAttemptId, providerContinuationId: handle.providerContinuationId!, providerConnection: handle.providerConnection });
  assert.deepEqual(calls, ["claude-code:stop:cursor-stop"]);
});

test("provider router routes Open Model exact stopRef past a retired cached handle and preserves birth checks", async () => {
  const root = await mkdtemp(join(tmpdir(), "letagents-router-open-model-retired-"));
  try {
    const pid = 9401;
    const birth = `opencode-birth-${pid}`;
    let identityState: string | null | undefined = birth;
    let identityReads = 0;
    let resolveExit!: (exit: ProviderProcessExit) => void;
    const exited = new Promise<ProviderProcessExit>((resolve) => { resolveExit = resolve; });
    const signals: Array<{ pid: number; signal: NodeJS.Signals; identity: string | null | undefined }> = [];
    const adapter = new OpenModelProviderAdapter({
      binary: "/opt/letagents/opencode",
      runtimeRoot: join(root, "opencode-runtime"),
      stopGraceMs: 25,
      startTimeoutMs: 10_000,
      dependencies: {
        resolveMcpRuntime: () => ({ entryPath: join(root, "letagents-mcp-entry.js"), readRoots: [] }),
        launch: () => {
          const child = new EventEmitter() as ReturnType<OpenModelProviderAdapterDependencies["launch"]>["child"];
          Object.assign(child, { pid, unref() {} });
          return { child, exited };
        },
        getProcessIdentity: (candidatePid) => {
          if (candidatePid !== pid) return null;
          identityReads += 1;
          return identityState;
        },
        observeProcessExit: () => exited,
        signalProcess: (candidatePid, signal, identity) => {
          signals.push({ pid: candidatePid, signal, identity });
        },
        allocatePort: async () => 44881,
        discoverRuntimeConnection: async () => null,
        probeGit: async () => null,
        fetch: async (input, init) => {
          const url = new URL(input);
          if (url.pathname.endsWith("/models")) {
            return new Response(JSON.stringify({ data: [{ id: "qwen/qwen3-coder", context_length: 262144 }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url.pathname === "/global/health") {
            return new Response(JSON.stringify({ healthy: true, version: "1.18.20" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url.pathname === "/session" && init?.method === "POST") {
            return new Response(JSON.stringify({ id: "ses-retired-cached" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
        },
      },
    });
    const router = new ProviderActionPortRouter({ "open-model": async () => adapter });
    const cwd = join(root, "workspace");
    await mkdir(cwd, { recursive: true });
    const handle = await router.spawn({
      provider: "open-model",
      workAttemptId: "wa-retired-cached",
      roomId: "room-1",
      cwd,
      workspaceKind: "git_worktree",
      deliveryMode: "daemon_inbox",
      lifecycleAuthorityMode: "typed",
      permissionProfileId: "full_access",
      launchPolicy: { permission: { "*": "allow" } },
      configurationRevision: 1,
      supervisorEntryId: "entry-retired-cached",
      supervisorSocketPath: join(root, "daemon.sock"),
      supervisorExecutionGenerationId: "gen-retired-cached",
      supervisorWorkerSession: { agentSessionId: "session-retired-cached", roomCursor: null },
      providerCredential: {
        apiKey: "test-key",
        baseUrl: "https://models.example.test/v1",
        model: "qwen/qwen3-coder",
      },
    });
    const ref: ProviderActionRef = {
      provider: "open-model",
      workAttemptId: handle.workAttemptId,
      providerContinuationId: handle.providerContinuationId!,
      providerConnection: structuredClone(handle.providerConnection),
    };

    // Process exits -> OpenModelProviderAdapter.finish() deletes the handle from adapter.handles,
    // while ProviderActionPortRouter retains the retired handle entry for custody.
    const exitedObserved = new Promise<void>((resolve) => {
      void router.onExit(handle, () => resolve());
    });
    identityState = null;
    resolveExit({ type: "exit", code: 0, signal: "SIGTERM" });
    await exitedObserved;

    // 1. Unverifiable birth still fails closed through adapter.stopRef (never stale adapter.stop).
    identityReads = 0;
    identityState = undefined;
    await assert.rejects(
      router.stopRef(ref, { graceMs: 20 }),
      /process birth cannot be verified/,
    );
    assert.ok(identityReads >= 1);
    assert.equal(signals.length, 0);

    // 2. Confirmed absence settles cleanly via adapter.stopRef without "handle is stale or foreign".
    identityReads = 0;
    identityState = null;
    const terminal = await router.stopRef(ref, { graceMs: 20, actionId: "stop-retired-om" });
    assert.ok(identityReads >= 1);
    assert.equal(terminal.terminalCause, "stopped");
    assert.equal(terminal.providerContinuationId, "ses-retired-cached");
    assert.equal(signals.length, 0);
  } finally {
    await removeTestDirectory(root);
  }
});

test("provider router reports an Open Model exit that happened before the adapter returned its handle, once, and never attaches it", async () => {
  const root = await mkdtemp(join(tmpdir(), "letagents-router-open-model-early-exit-"));
  try {
    const pid = 9402;
    let identity: string | null = `opencode-birth-${pid}`;
    let resolveExit!: (exit: ProviderProcessExit) => void;
    const exited = new Promise<ProviderProcessExit>((resolve) => { resolveExit = resolve; });
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    const adapter = new OpenModelProviderAdapter({
      binary: "/opt/letagents/opencode",
      runtimeRoot: join(root, "opencode-runtime"),
      stopGraceMs: 25,
      startTimeoutMs: 10_000,
      dependencies: {
        resolveMcpRuntime: () => ({ entryPath: join(root, "letagents-mcp-entry.js"), readRoots: [] }),
        launch: () => {
          const child = new EventEmitter() as ReturnType<OpenModelProviderAdapterDependencies["launch"]>["child"];
          Object.assign(child, { pid, unref() {} });
          return { child, exited };
        },
        getProcessIdentity: (candidatePid) => candidatePid === pid ? identity : null,
        observeProcessExit: () => exited,
        signalProcess: () => { throw new Error("an exited process is never signalled"); },
        allocatePort: async () => 44882,
        discoverRuntimeConnection: async () => null,
        probeGit: async () => null,
        fetch: async (input, init) => {
          const url = new URL(input);
          if (url.pathname.endsWith("/models")) return json({ data: [{ id: "qwen/qwen3-coder", context_length: 262144 }] });
          if (url.pathname === "/global/health") return json({ healthy: true, version: "1.18.20" });
          if (url.pathname === "/session" && init?.method === "POST") {
            // The process ends right after it answered; the adapter still has its connection to save.
            identity = null;
            resolveExit({ type: "exit", code: 1, signal: null });
            return json({ id: "ses-early-exit" });
          }
          return json({});
        },
      },
    });
    const router = new ProviderActionPortRouter({ "open-model": async () => adapter });
    const cwd = join(root, "workspace");
    await mkdir(cwd, { recursive: true });
    const handle = await router.spawn({
      provider: "open-model",
      workAttemptId: "wa-early-exit",
      roomId: "room-1",
      cwd,
      workspaceKind: "git_worktree",
      deliveryMode: "daemon_inbox",
      lifecycleAuthorityMode: "typed",
      permissionProfileId: "full_access",
      launchPolicy: { permission: { "*": "allow" } },
      configurationRevision: 1,
      supervisorEntryId: "entry-early-exit",
      supervisorSocketPath: join(root, "daemon.sock"),
      supervisorExecutionGenerationId: "gen-early-exit",
      supervisorWorkerSession: { agentSessionId: "session-early-exit", roomCursor: null },
      providerCredential: { apiKey: "test-key", baseUrl: "https://models.example.test/v1", model: "qwen/qwen3-coder" },
    });

    const attached = await router.attach({
      provider: "open-model",
      workAttemptId: handle.workAttemptId,
      providerContinuationId: handle.providerContinuationId!,
      providerConnection: structuredClone(handle.providerConnection),
    });
    assert.ok(attached && "state" in attached, "an exited runtime is answered with its end, not with a handle");
    assert.equal(attached.state, "terminal");

    // The lifecycle subscribes only now, as it does after it saved the birth.
    const exits: ProviderActionTerminal[] = [];
    await router.onExit(handle, (terminal) => exits.push(terminal));
    const facts: NativeExecutionObservation[] = [];
    await router.onExecution(handle, (event) => facts.push(event));
    await router.onStream(handle, () => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(exits.map(({ exitCode, terminalCause, providerContinuationId }) => ({ exitCode, terminalCause, providerContinuationId })),
      [{ exitCode: 1, terminalCause: "crashed", providerContinuationId: "ses-early-exit" }]);
    assert.ok(facts.some(({ fact }) => fact.domain === "runtime" && fact.kind === "state_changed" && fact.state === "exited"));
  } finally {
    await removeTestDirectory(root);
  }
});

test("provider router asks the adapter, not its memory, for a runtime whose exit it cannot watch", async () => {
  const calls: string[] = [];
  const terminal: ProviderActionTerminal = { endedAt: "2026-12-25T00:00:00.000Z", exitCode: 1, signal: null, terminalCause: "crashed", providerContinuationId: "unwatched-session" };
  const adapter: NativeProviderAdapter = {
    ...fakeAdapter("codex", calls),
    spawn: async (input) => nativeHandle("codex", input.workAttemptId, "unwatched-session", 203),
    onExit: () => { throw new Error("handle is stale"); },
    attach: async () => ({ state: "terminal", terminal }),
  };
  const router = new ProviderActionPortRouter({ codex: async () => adapter });
  const handle = await router.spawn({ provider: "codex", workAttemptId: "unwatched", roomId: "room", cwd: "/tmp/unwatched", launchPolicy: {} });
  assert.deepEqual(await router.attach({ provider: "codex", workAttemptId: "unwatched", providerContinuationId: "unwatched-session", providerConnection: handle.providerConnection }),
    { state: "terminal", terminal });
});

test("provider router carries native shadow facts and probes without invoking legacy actions", async () => {
  const calls: string[] = [];
  let listener: ((event: NativeExecutionObservation) => void) | undefined;
  let latestSequence = 0;
  const subscription = {
    sourceId: "opaque-observer-source",
    position: () => ({ firstRetainedSequence: 1, latestSequence }),
    dispose: () => { listener = undefined; },
  };
  const native = fakeAdapter("codex", calls);
  const adapter: NativeProviderAdapter = {
    ...native,
    onExecution: (_handle, next) => { listener = next; return subscription; },
    probeControl: async () => ({ state: "degraded" }),
  };
  const router = new ProviderActionPortRouter({ codex: async () => adapter, "claude-code": async () => fakeAdapter("claude-code", calls) });
  const request: ProviderActionSpawn = { provider: "codex", workAttemptId: "shadow", roomId: "room", cwd: "/tmp/shadow", launchPolicy: {} };
  const handle = await router.spawn(request);
  const received: NativeExecutionObservation[] = [];
  const observed = await router.onExecution(handle, (event) => received.push(event));
  // The adapter's subscription object stays behind the boundary. The daemon gets the same identity and
  // positions as data, with no value that the router made up.
  assert.notEqual(observed, subscription);
  assert.equal(observed.sourceId, subscription.sourceId);
  assert.deepEqual(observed.position(), subscription.position());
  assert.equal(observed.sourceId, "opaque-observer-source");
  assert.deepEqual(observed.position(), { firstRetainedSequence: 1, latestSequence: 0 });
  const observation: NativeExecutionObservation = {
    sourceId: subscription.sourceId, sequence: 1, observedAtMs: 1, nativeProcessIdentity: "codex:101",
    fact: { domain: "control", kind: "state_changed", state: "degraded", sideEffects: "none" },
  };
  latestSequence = 1;
  listener!(observation);
  assert.deepEqual(received, [observation]);
  assert.deepEqual(observed.position(), { firstRetainedSequence: 1, latestSequence: 1 });
  assert.deepEqual(await router.probeControl(handle), { state: "degraded" });
  assert.deepEqual(calls, ["codex:spawn:shadow"], "no stop, poke, turn, or restart effect from observation/probe");
  observed.dispose();
  assert.equal(listener, undefined);
  const unprobeable = await router.spawn({ ...request, provider: "claude-code", workAttemptId: "unprobeable" });
  assert.deepEqual(await router.probeControl(unprobeable), { state: "unprobeable" });
  await assert.rejects(router.onExecution(unprobeable, () => {}), /does not expose native execution observations/);
  const stale = { ...handle, providerContinuationId: "stale" };
  await assert.rejects(router.probeControl(stale), /not owned/);
  await assert.rejects(router.onExecution(stale, () => {}), /not owned/);
});

test("provider router forwards exact turn-boundary snapshots and rejects mismatched native authority", async () => {
  const calls: string[] = [];
  const native = nativeHandle("codex", "boundary", "thread-boundary");
  let inspected = 0;
  let result: NativeTurnBoundary = { state: "idle", providerContinuationId: native.providerContinuationId,
    nativeProcessIdentity: native.providerConnection.processIdentity, latestProviderTurnId: null };
  const adapter: NativeProviderAdapter = { ...fakeAdapter("codex", calls), spawn: async () => native,
    inspectTurnBoundary: async exact => { assert.equal(exact, native); inspected++; return result; } };
  const router = new ProviderActionPortRouter({ codex: async () => adapter, "claude-code": async () => fakeAdapter("claude-code", calls) });
  const request: ProviderActionSpawn = { provider: "codex", workAttemptId: native.workAttemptId, roomId: "room", cwd: "/tmp/boundary", launchPolicy: {} };
  const handle = await router.spawn(request);
  assert.deepEqual(await router.inspectTurnBoundary(handle), result);
  result = { state: "active", providerContinuationId: native.providerContinuationId,
    nativeProcessIdentity: native.providerConnection.processIdentity, providerTurnId: "active-turn" };
  assert.deepEqual(await router.inspectTurnBoundary(handle), result);
  for (const mismatch of ["continuation", "process_birth"] as const) {
    result = { state: "idle", providerContinuationId: mismatch === "continuation" ? "wrong-thread" : native.providerContinuationId,
      nativeProcessIdentity: mismatch === "process_birth" ? "forged-birth" : native.providerConnection.processIdentity, latestProviderTurnId: null };
    assert.deepEqual(await router.inspectTurnBoundary(handle), { state: "unknown" }, mismatch);
  }
  const inspectedBefore = inspected;
  for (const connection of [null, { ...native.providerConnection, processIdentity: "fabricated-birth" }, { ...native.providerConnection, processIdentity: "" }]) {
    assert.deepEqual(await router.inspectTurnBoundary({ ...handle, providerConnection: connection }), { state: "unknown" });
  }
  await assert.rejects(router.inspectTurnBoundary({ ...handle, providerContinuationId: "stale-thread" }), /not owned/);
  assert.equal(inspected, inspectedBefore, "unfenced handles never reach the adapter");
  const unsupported = await router.spawn({ ...request, provider: "claude-code", workAttemptId: "unsupported" });
  assert.deepEqual(await router.inspectTurnBoundary(unsupported), { state: "unknown" });
  assert.deepEqual(calls, ["claude-code:spawn:unsupported"], "boundary inspection invokes no turn, stop, or launch action");
});

for (const race of ["process_birth", "continuation", "owned_handle"] as const) {
  test(`provider router discards a turn-boundary result after ${race} changes during inspection`, async () => {
    let native = nativeHandle("codex", "raced-boundary", "thread-boundary");
    const original = native;
    const calls: string[] = [];
    let release!: () => void; let markReading!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { markReading = resolve; });
    const adapter: NativeProviderAdapter = { ...fakeAdapter("codex", calls), spawn: async () => native,
      inspectTurnBoundary: async exact => {
        assert.equal(exact, original);
        const result: NativeTurnBoundary = { state: "idle", providerContinuationId: exact.providerContinuationId!,
          nativeProcessIdentity: exact.providerConnection!.processIdentity!, latestProviderTurnId: "completed-turn" };
        markReading(); await waiting; return result;
      } };
    const router = new ProviderActionPortRouter({ codex: async () => adapter });
    const request: ProviderActionSpawn = { provider: "codex", workAttemptId: native.workAttemptId, roomId: "room", cwd: "/tmp/boundary", launchPolicy: {} };
    const handle = await router.spawn(request);
    const pending = router.inspectTurnBoundary(handle);
    await reading;
    if (race === "process_birth") native.providerConnection.processIdentity += "-replaced";
    else if (race === "continuation") native.providerContinuationId = "thread-replaced";
    else {
      native = nativeHandle("codex", original.workAttemptId, original.providerContinuationId, original.pid);
      await router.spawn(request); // Different owned handle with the same apparent native identity.
    }
    release();
    assert.deepEqual(await pending, { state: "unknown" });
    assert.deepEqual(calls, [], "observation does not dispatch control actions while ownership changes");
  });
}

test("provider router selects the native adapter by manifest provider and fences stale handles", async () => {
  const calls: string[] = [];
  const router = new ProviderActionPortRouter({
    codex: async () => fakeAdapter("codex", calls),
    "claude-code": async () => fakeAdapter("claude-code", calls),
    cursor: async () => {
      const adapter = fakeAdapter("claude-code", calls);
      return {
        ...adapter,
        async spawn(input) {
          if (!input.agentDisplayName?.trim()) throw new Error("Cursor requires the durable agent display name.");
          return adapter.spawn(input);
        },
      };
    },
  });
  const claudeSpawn: ProviderActionSpawn = {
    provider: "claude-code", workAttemptId: "claude-attempt", roomId: "room", cwd: "/tmp/claude", launchPolicy: { permissionMode: "acceptEdits" }, actionId: "launch-claude",
  };

  assert.deepEqual(await router.capabilities("claude-attempt", "claude-code"), {
    exactProcessStop: false,
    resume: true, midTurnInjection: false, transcriptAccess: true, permissionPromptBridging: false, survivesRestart: false, turnControl: "native_interrupt",
  });
  const handle = await router.spawn(claudeSpawn);
  assert.equal(handle.providerConnection?.kind, "claude_cli");
  await assert.rejects(
    router.capabilities("claude-attempt", "codex"),
    /Conflicting provider identities/,
  );
  assert.deepEqual(await router.attachAction("launch-claude", "claude-attempt"), { state: "attached", handle });

  const resumed = await router.resume(
    { workAttemptId: "claude-attempt", provider: "claude-code", providerContinuationId: "continuation:claude-attempt", providerConnection: handle.providerConnection },
    { ...claudeSpawn, actionId: "resume-claude" },
  );
  await router.poke(resumed, "continue", { actionId: "poke-claude" });
  assert.deepEqual(await router.controlTurn(resumed, "redirect", { actionId: "control-claude" }), {
    capability: "native_interrupt", interrupted: true, resumed: true, state: "working",
  });
  let dispatchPersisted = false;
  assert.deepEqual(await router.runRoomTurn(resumed, {
    inboxItemId: "inbox-1", sourceMessage: { id: "msg-1", text: "hello" },
    activation: { for_current_agent: true }, actionId: "room-action-1",
  }, { markDispatched: async () => { dispatchPersisted = true; } }), {
    turnId: "turn:inbox-1", outcome: "reply", text: "bounded reply",
  });
  assert.equal(dispatchPersisted, true);
  assert.deepEqual(calls, [
    "claude-code:spawn:claude-attempt",
    "claude-code:resume:claude-attempt",
    "claude-code:poke:claude-attempt:continue",
    "claude-code:control:claude-attempt:redirect",
    "claude-code:room-turn:claude-attempt:inbox-1",
  ]);

  await assert.rejects(
    router.stop({ ...resumed, pid: 999 }),
    /not owned by the current daemon generation/,
  );
  await assert.rejects(
    router.attach({
      workAttemptId: "claude-attempt",
      provider: "codex",
      providerContinuationId: "continuation:claude-attempt",
      providerConnection: handle.providerConnection,
    }),
    /Conflicting provider identities/,
  );
  await assert.rejects(
    router.resume(
      { workAttemptId: "claude-attempt", provider: "claude-code", providerContinuationId: "continuation:claude-attempt", providerConnection: handle.providerConnection },
      { ...claudeSpawn, provider: "codex" },
    ),
    /Conflicting provider identities/,
  );
  await assert.rejects(
    router.spawn({ ...claudeSpawn, provider: "cursor", workAttemptId: "cursor-attempt" }),
    /requires the durable agent display name/,
  );
  const cursor = await router.spawn({
    ...claudeSpawn,
    provider: "cursor",
    workAttemptId: "cursor-attempt",
    agentDisplayName: "Durable Cursor Agent",
  });
  assert.equal(cursor.providerContinuationId, "continuation:cursor-attempt");
});

test("Cursor router ownership remains stable while its per-turn PID changes", async () => {
  let pid: number | null = null;
  let resolveTurn!: () => void;
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  const turnGate = new Promise<void>((resolve) => { resolveTurn = resolve; });
  const calls: string[] = [];
  const native = {
    workAttemptId: "cursor-dynamic",
    get pid() { return pid; },
    providerContinuationId: "cursor-session",
    get providerConnection() {
      return { kind: "cursor_cli" as const, pid, processIdentity: pid === null ? null : `cursor:${pid}` };
    },
    observedState: () => pid === null ? "idle" as const : "working" as const,
  };
  const adapter: NativeProviderAdapter = {
    capabilities: () => ({ resume: true, midTurnInjection: false, transcriptAccess: true, permissionPromptBridging: false, survivesRestart: false, turnControl: "restart_resume" }),
    async spawn() { return native; },
    async attach() { return native; },
    async resume() { return native; },
    async poke() {},
    async controlTurn() { calls.push("control"); return { capability: "restart_resume", interrupted: true, resumed: false, state: "idle" }; },
    async runRoomTurn() {
      pid = 8181;
      signalStarted();
      await turnGate;
      pid = null;
      return { turnId: "cursor:dynamic", outcome: "reply", text: "done" };
    },
    async stop(handle) {
      calls.push(`stop:${handle.pid}`);
      return { endedAt: new Date(0).toISOString(), exitCode: 0, signal: null, terminalCause: "stopped", providerContinuationId: handle.providerContinuationId };
    },
    onExit: () => () => {},
    onStream: () => () => {},
  };
  const router = new ProviderActionPortRouter({ cursor: async () => adapter });
  const handle = await router.spawn({
    provider: "cursor", workAttemptId: "cursor-dynamic", roomId: "room", cwd: "/tmp/cursor",
    launchPolicy: { mode: "ask", force: false }, agentDisplayName: "DynamicCursor",
  });
  const usage = { providerContinuationId: "cursor-session", compaction: null,
    account: { state: "available" as const, windows: [{ id: "monthly", label: "Monthly", usedPercent: 20,
      resetsAt: null, observedAt: "2026-10-11T00:00:00.000Z" }] },
    context: { usedTokens: 74_514, capacityTokens: 256_000, observedAt: "2026-10-11T00:00:00.000Z" } };
  adapter.readUsage = async exact => { assert.equal(exact, native); return usage; };
  assert.equal(handle.pid, null);
  assert.deepEqual(await router.readUsage(handle), usage, "idle Cursor still reports account and context readings");
  assert.equal(await router.readUsage({ ...handle, providerConnection: null }), null);
  assert.equal(await router.readUsage({ ...handle, providerConnection: { kind: "cursor_cli", pid: null, processIdentity: "stale-birth" } }), null);
  const turn = router.runRoomTurn(handle, {
    inboxItemId: "inbox", sourceMessage: {}, activation: {}, actionId: "action",
  });
  await started;
  assert.equal(handle.pid, 8181, "public handle proxies the native per-turn PID");
  assert.deepEqual(await router.readUsage(handle), usage, "running Cursor still reads through the same lane");
  assert.equal(await router.readUsage({ ...handle, providerConnection: { ...handle.providerConnection!, processIdentity: "wrong-birth" } }), null);
  await router.controlTurn(handle);
  await router.stop(handle);
  assert.deepEqual(calls, ["control", "stop:8181"]);
  resolveTurn();
  await turn;
  assert.equal(handle.pid, null);
  assert.deepEqual(await router.readUsage(handle), usage, "readings remain available after the turn finishes");
});

test("provider router accepts a missing connection only for the exact remembered Codex birth authority", async () => {
  const calls: string[] = [];
  const adapter = fakeAdapter("codex", calls);
  const router = new ProviderActionPortRouter({ codex: async () => adapter });
  const alpha = await router.spawn({
    provider: "codex", workAttemptId: "alpha-attempt", roomId: "room", cwd: "/tmp/alpha", launchPolicy: {},
    deliveryMode: "daemon_inbox", lifecycleAuthorityMode: "typed",
  });
  const bravo = await router.spawn({
    provider: "codex", workAttemptId: "bravo-attempt", roomId: "room", cwd: "/tmp/bravo", launchPolicy: {},
  });
  const alphaRef: ProviderActionRef = {
    workAttemptId: alpha.workAttemptId,
    provider: "codex",
    providerContinuationId: alpha.providerContinuationId!,
    providerConnection: alpha.providerConnection,
    lifecycleAuthorityMode: "typed",
  };

  assert.deepEqual(await router.attach(alphaRef), alpha);
  const policy = { approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly", networkAccess: false } };
  const nativeAttach = adapter.attach.bind(adapter);
  let forwardedPolicy: unknown;
  let forwardedConnection: unknown;
  adapter.attach = async ref => { forwardedPolicy = ref.launchPolicy; forwardedConnection = ref.providerConnection; return nativeAttach(ref); };
  assert.deepEqual(await router.attach({ ...alphaRef, launchPolicy: policy }), alpha);
  assert.deepEqual(forwardedPolicy, policy, "cached port handles must forward recovered permission authority to the native adapter");
  assert.deepEqual(await router.attach({ ...alphaRef, providerConnection: null, launchPolicy: policy }), alpha);
  assert.deepEqual(forwardedConnection, alpha.providerConnection, "verified policy preserves repair from the exact cached connection");
  assert.equal(await router.attach({ ...alphaRef, providerContinuationId: bravo.providerContinuationId! }), null);
  assert.equal(await router.attach({ ...alphaRef, providerConnection: bravo.providerConnection }), null);
  assert.deepEqual(
    await router.attach({ ...alphaRef, providerConnection: null }),
    alpha,
    "the exact Electron-owned handle repairs a predecessor daemon's missing connection evidence",
  );
  assert.ok(alpha.providerConnection?.kind === "codex_app_server");
  const mismatchedConnections: ProviderActionConnectionRef[] = [
    { ...alpha.providerConnection, url: "ws://127.0.0.1:9999" },
    { ...alpha.providerConnection, url: "" },
    { ...alpha.providerConnection, pid: alpha.providerConnection.pid! + 1 },
    { ...alpha.providerConnection, pid: null },
    { ...alpha.providerConnection, processIdentity: "another-process-birth" },
    { ...alpha.providerConnection, processIdentity: null },
  ];
  for (const providerConnection of mismatchedConnections) {
    assert.equal(await router.attach({ ...alphaRef, providerConnection }), null);
  }
  await assert.rejects(router.attach({
    ...alphaRef,
    providerConnection: { kind: "claude_cli", pid: alpha.providerConnection.pid, processIdentity: alpha.providerConnection.processIdentity },
  }), /Conflicting provider identities/);
  assert.deepEqual(calls, [
    "codex:spawn:alpha-attempt",
    "codex:spawn:bravo-attempt",
    "codex:attach:alpha-attempt",
    "codex:attach:alpha-attempt",
  ], "connection mismatches are rejected by the router instead of delegated to an adapter");
});

test("provider router answers with the adapter's proof when the adapter stops a remembered Codex as its policy is bound", async () => {
  const adapter = fakeAdapter("codex", []);
  const router = new ProviderActionPortRouter({ codex: async () => adapter });
  const alpha = await router.spawn({ provider: "codex", workAttemptId: "alpha-attempt", roomId: "room", cwd: "/tmp/alpha", launchPolicy: {} });
  const ref: ProviderActionRef = { workAttemptId: alpha.workAttemptId, provider: "codex",
    providerContinuationId: alpha.providerContinuationId!, providerConnection: alpha.providerConnection };
  const policy = { approvalPolicy: "never", sandboxPolicy: { type: "readOnly", networkAccess: false } };
  const stopped = { state: "terminal" as const, notices: ["Codex reported another policy, so LetAgents stopped the agent."], terminal: {
    endedAt: "2026-08-31T08:00:05.000Z", exitCode: null, signal: "SIGTERM", terminalCause: "stopped" as const, providerContinuationId: alpha.providerContinuationId,
    nativeRuntimeDeath: { kind: "codex_app_server" as const, pid: alpha.pid!, processIdentity: alpha.providerConnection!.processIdentity! },
  } };
  const nativeAttach = adapter.attach.bind(adapter);
  // Without a policy the adapter is not asked again, and the remembered runtime is the answer.
  assert.deepEqual(await router.attach(ref), alpha);
  // With the policy the adapter binds it, and here it stops the runtime: its proof and its line are the answer, whole.
  adapter.attach = async () => stopped;
  assert.deepEqual(await router.attach({ ...ref, launchPolicy: policy }), stopped);
  // An adapter that answers with another runtime, or with none, still attaches nothing.
  adapter.attach = async () => null;
  assert.equal(await router.attach({ ...ref, launchPolicy: policy }), null);
  adapter.attach = async (input) => ({ ...(await nativeAttach(input))! });
  assert.equal(await router.attach({ ...ref, launchPolicy: policy }), null);
});

test("provider router selects Open Model from an exact OpenCode connection", async () => {
  const calls: string[] = [];
  const adapter = fakeAdapter("open-model", calls);
  const router = new ProviderActionPortRouter({ "open-model": async () => adapter });
  const spawned = await router.spawn({
    provider: "open-model",
    workAttemptId: "open-model-attempt",
    roomId: "room",
    cwd: "/tmp/open-model",
    launchPolicy: { permission: { "*": "allow" } },
    providerCredential: {
      apiKey: "provider-secret",
      baseUrl: "https://models.example.test/v1",
      model: "open-model/test",
    },
  });
  assert.equal(spawned.providerConnection?.kind, "opencode_server");

  const freshRouter = new ProviderActionPortRouter({ "open-model": async () => adapter });
  assert.deepEqual(await freshRouter.attach({
    workAttemptId: spawned.workAttemptId,
    providerContinuationId: spawned.providerContinuationId!,
    providerConnection: spawned.providerConnection,
  }), spawned);
  assert.deepEqual(calls, [
    "open-model:spawn:open-model-attempt",
    "open-model:attach:open-model-attempt",
  ]);
});

test("each durable connection kind names exactly one provider", () => {
  assert.equal(providerFromConnection({ kind: "codex_app_server", url: "ws://127.0.0.1:1", pid: 1, processIdentity: "codex:1" }), "codex");
  assert.equal(providerFromConnection({ kind: "claude_cli", pid: 1, processIdentity: "claude:1" }), "claude-code");
  assert.equal(providerFromConnection({ kind: "cursor_cli", pid: null, processIdentity: null }), "cursor");
  assert.equal(providerFromConnection({ kind: "opencode_server", url: "http://127.0.0.1:1", pid: 1, processIdentity: "opencode:1",
    serverAuthPath: "/tmp/opencode.json" }), "open-model");
  assert.equal(providerFromConnection({ kind: "antigravity_acp", pid: 1, processIdentity: "agy:1" }), "antigravity");
  assert.equal(providerFromConnection({ kind: "antigravity_acp", pid: null, processIdentity: null }), "antigravity");
  assert.equal(providerFromConnection(null), null);
  assert.equal(providerFromConnection(undefined), null);
  assert.equal(providerFromConnection({ kind: "gemini_cli" } as unknown as ProviderActionConnectionRef), null);
});

test("provider router selects Antigravity from an exact ACP connection and refuses a conflicting provider", async () => {
  const calls: string[] = [];
  const adapter = fakeAdapter("antigravity", calls);
  const router = new ProviderActionPortRouter({ antigravity: async () => adapter });
  const spawned = await router.spawn({
    provider: "antigravity", workAttemptId: "antigravity-attempt", roomId: "room", cwd: "/tmp/antigravity",
    launchPolicy: { agentMode: "default", dangerouslySkipPermissions: false, hostDecision: "reject" },
    deliveryMode: "daemon_inbox", lifecycleAuthorityMode: "typed",
  });
  assert.equal(spawned.providerConnection?.kind, "antigravity_acp");

  const freshRouter = new ProviderActionPortRouter({ antigravity: async () => adapter });
  const ref = {
    workAttemptId: spawned.workAttemptId,
    providerContinuationId: spawned.providerContinuationId!,
    providerConnection: spawned.providerConnection,
    lifecycleAuthorityMode: "typed" as const,
  };
  assert.deepEqual(await freshRouter.attach(ref), spawned, "the connection kind alone selects the Antigravity adapter");
  const conflicting = new ProviderActionPortRouter({ antigravity: async () => adapter });
  await assert.rejects(conflicting.attach({ ...ref, provider: "claude-code" }),
    /Conflicting provider identities for supervised lifecycle control: claude-code, antigravity/);
  assert.deepEqual(calls, [
    "antigravity:spawn:antigravity-attempt",
    "antigravity:attach:antigravity-attempt",
  ]);
});

test("devMcpServerEntryFromEnv returns path only when both env gates are set", () => {
  assert.equal(devMcpServerEntryFromEnv({}), null, "both absent → null");
  assert.equal(devMcpServerEntryFromEnv({ LETAGENTS_DESKTOP_DEV_SERVER_URL: "http://localhost:3000" }), null, "entry absent → null");
  assert.equal(devMcpServerEntryFromEnv({ LETAGENTS_DEV_MCP_SERVER_ENTRY: "/abs/server.js" }), null, "dev-url absent → null");
  assert.equal(devMcpServerEntryFromEnv({ LETAGENTS_DESKTOP_DEV_SERVER_URL: "  " }), null, "whitespace-only dev-url → null");
  assert.equal(devMcpServerEntryFromEnv({ LETAGENTS_DESKTOP_DEV_SERVER_URL: "http://localhost:3000", LETAGENTS_DEV_MCP_SERVER_ENTRY: "relative/path.js" }), null, "relative entry → null");
  assert.equal(
    devMcpServerEntryFromEnv({ LETAGENTS_DESKTOP_DEV_SERVER_URL: "http://localhost:3000", LETAGENTS_DEV_MCP_SERVER_ENTRY: "/absolute/path/server.js" }),
    "/absolute/path/server.js",
    "both gates set with absolute path → path",
  );
});

test("daemon spawn gates the local MCP entry to supported providers and explicit development", async () => {
  const root = await mkdtemp(join(tmpdir(), "letagents-dev-spawn-gate-"));
  const source = join(root, "source");
  await mkdir(source);
  await execFileAsync("git", ["init", source]);
  await execFileAsync("git", ["-C", source, "config", "user.email", "devgate@example.invalid"]);
  await execFileAsync("git", ["-C", source, "config", "user.name", "Dev Gate Test"]);
  await writeFile(join(source, "README.md"), "dev gate\n");
  await execFileAsync("git", ["-C", source, "add", "README.md"]);
  await execFileAsync("git", ["-C", source, "commit", "-m", "fixture"]);
  await execFileAsync("git", ["-C", source, "remote", "add", "origin", source]);

  const capturedSpawns: ProviderActionSpawn[] = [];
  const exitListeners3 = new Map<string, Set<(t: ProviderActionTerminal) => void>>();
  let nextDevPid = 7000;
  function devHandle(workAttemptId: string, provider: "codex" | "claude-code" | "cursor") {
    const pid = nextDevPid++;
    const processIdentity = `dev:${provider}:${pid}`;
    const providerConnection = provider === "codex"
      ? { kind: "codex_app_server" as const, url: `ws://127.0.0.1:${pid}`, pid, processIdentity }
      : provider === "cursor"
        ? { kind: "cursor_cli" as const, pid, processIdentity }
        : { kind: "claude_cli" as const, pid, processIdentity };
    return { workAttemptId, pid, providerContinuationId: "dev-thread", providerConnection, observedState: () => "working" as const };
  }
  function makeDevAdapter(provider: "codex" | "claude-code" | "cursor"): NativeProviderAdapter {
    return {
      capabilities: () => ({ resume: false, midTurnInjection: false, transcriptAccess: false, permissionPromptBridging: false, survivesRestart: false }),
      async spawn(input) { capturedSpawns.push(input); return devHandle(input.workAttemptId, provider); },
      async attach() { return null; },
      async resume(_ref, input) { return devHandle(input.workAttemptId, provider); },
      async poke() {},
      async stop(handle) {
        const terminal = { endedAt: new Date().toISOString(), exitCode: 0, signal: "SIGTERM", terminalCause: "stopped" as const, providerContinuationId: handle.providerContinuationId };
        queueMicrotask(() => exitListeners3.get(handle.workAttemptId)?.forEach((l) => l(terminal)));
        return terminal;
      },
      onExit(handle, listener) {
        const set = exitListeners3.get(handle.workAttemptId) ?? new Set();
        set.add(listener);
        exitListeners3.set(handle.workAttemptId, set);
        return () => set.delete(listener);
      },
      onStream: () => () => {},
      onExecution: (handle, listener) => runtimeReadySubscription(handle, listener),
    };
  }

  const savedUrl = process.env.LETAGENTS_DESKTOP_DEV_SERVER_URL;
  const savedEntry = process.env.LETAGENTS_DEV_MCP_SERVER_ENTRY;
  try {
    // Case 1: both env gates set + codex provider → field present
    process.env.LETAGENTS_DESKTOP_DEV_SERVER_URL = "http://localhost:3000";
    process.env.LETAGENTS_DEV_MCP_SERVER_ENTRY = "/absolute/dist/mcp/server.js";
    capturedSpawns.length = 0;
    const paths1 = {
      lockPath: join(root, "d1.lock"), ...testNamedDaemonEndpoint(root, "d1"), manifestPath: join(root, "manifest1.json"), auditPath: join(root, "audit1.jsonl"),
      attemptsPath: join(root, "attempts1.json"), attemptsRoot: join(root, "attempts1"), workspaceRoot: root,
    };
    const codexEntry: DaemonManifestEntry = {
      id: "dev_gate_codex", room_id: "room", display_name: "CodexAgent", provider: "codex", model: null, charter: "poll", desired_state: "running", observed_state: "absent", condition: "none",
      permission_profile_id: "full_access", provider_launch_policy: { promptForInstallation: false }, created_by: "test", created_at: new Date().toISOString(), source_repo_path: source,
    };
    const daemon1 = new SupervisorDaemon(paths1, "darwin", new ProviderActionPortRouter({ codex: async () => makeDevAdapter("codex") }), true, 15_000, undefined, {}, ownedTestDeliveryHttp, ownedTestGrantHttp);
    try {
      await daemon1.start();
      assert.equal((await daemonRequest(paths1.socketPath, "manifest.put", { entry: codexEntry })).ok, true);
      await installOwnedTestGrant(paths1.socketPath, codexEntry.id, codexEntry.room_id);
      await eventually(async () => ((await daemonRequest(paths1.socketPath, "manifest.list")).result as DaemonManifestEntry[])[0]?.observed_state === "idle", "codex dev-gate spawn");
      assert.equal(capturedSpawns[0]?.devMcpServerEntryPath, "/absolute/dist/mcp/server.js", "codex + both gates: devMcpServerEntryPath must reach adapter");
    } finally {
      await daemon1.stop();
    }

    capturedSpawns.length = 0;
    const cursorPaths = {
      lockPath: join(root, "dc.lock"), ...testNamedDaemonEndpoint(root, "dc"), manifestPath: join(root, "manifestc.json"), auditPath: join(root, "auditc.jsonl"),
      attemptsPath: join(root, "attemptsc.json"), attemptsRoot: join(root, "attemptsc"), workspaceRoot: root,
    };
    const cursorEntry: DaemonManifestEntry = {
      ...codexEntry,
      id: "dev_gate_cursor",
      display_name: "CursorAgent",
      provider: "cursor",
      permission_profile_id: "read_only",
      provider_launch_policy: { mode: "ask", force: false },
    };
    const cursorDaemon = new SupervisorDaemon(
      cursorPaths,
      "darwin",
      new ProviderActionPortRouter({ cursor: async () => makeDevAdapter("cursor") }),
      true,
      15_000,
      undefined,
      {},
      ownedTestDeliveryHttp,
      ownedTestGrantHttp,
    );
    try {
      await cursorDaemon.start();
      assert.equal((await daemonRequest(cursorPaths.socketPath, "manifest.put", { entry: cursorEntry })).ok, true);
      await installOwnedTestGrant(cursorPaths.socketPath, cursorEntry.id, cursorEntry.room_id);
      await eventually(async () => ((await daemonRequest(cursorPaths.socketPath, "manifest.list")).result as DaemonManifestEntry[])[0]?.observed_state === "idle", "Cursor dev-gate spawn");
      assert.equal(capturedSpawns[0]?.devMcpServerEntryPath, "/absolute/dist/mcp/server.js");
    } finally {
      await cursorDaemon.stop();
    }

    // Case 2: a stale generic Claude policy is narrowed to the selected supervised approval profile.
    capturedSpawns.length = 0;
    const paths2 = {
      lockPath: join(root, "d2.lock"), ...testNamedDaemonEndpoint(root, "d2"), manifestPath: join(root, "manifest2.json"), auditPath: join(root, "audit2.jsonl"),
      attemptsPath: join(root, "attempts2.json"), attemptsRoot: join(root, "attempts2"), workspaceRoot: root,
    };
    const claudeEntry: DaemonManifestEntry = {
      id: "dev_gate_claude", room_id: "room", display_name: "ClaudeAgent", provider: "claude-code", model: null, charter: "poll", desired_state: "running", observed_state: "absent", condition: "none",
      permission_profile_id: "ask_before_write", provider_launch_policy: { permissionMode: "acceptEdits" }, created_by: "test", created_at: new Date().toISOString(), source_repo_path: source,
    };
    const daemon2 = new SupervisorDaemon(paths2, "darwin", new ProviderActionPortRouter({ "claude-code": async () => makeDevAdapter("claude-code") }), true, 15_000, undefined, {}, ownedTestDeliveryHttp, ownedTestGrantHttp);
    try {
      await daemon2.start();
      assert.equal((await daemonRequest(paths2.socketPath, "manifest.put", { entry: claudeEntry })).ok, true);
      await installOwnedTestGrant(paths2.socketPath, claudeEntry.id, claudeEntry.room_id);
      await eventually(async () => capturedSpawns.length === 1, "Claude approval-profile spawn");
      assert.equal(capturedSpawns.length, 1);
      assert.equal((capturedSpawns[0]!.launchPolicy as Record<string, unknown>).permissionMode, "default");
      assert.equal((capturedSpawns[0]!.launchPolicy as Record<string, unknown>).settingSources, "");
    } finally {
      await daemon2.stop();
    }

    // Case 3: a missing legacy Claude profile uses the supervised default,
    // not the interactive-worker generic ask-before-write default.
    capturedSpawns.length = 0;
    const paths3 = {
      lockPath: join(root, "d3.lock"), ...testNamedDaemonEndpoint(root, "d3"), manifestPath: join(root, "manifest3.json"), auditPath: join(root, "audit3.jsonl"),
      attemptsPath: join(root, "attempts3.json"), attemptsRoot: join(root, "attempts3"), workspaceRoot: root,
    };
    const daemon3 = new SupervisorDaemon(paths3, "darwin", new ProviderActionPortRouter({ "claude-code": async () => makeDevAdapter("claude-code") }), true, 15_000, undefined, {}, ownedTestDeliveryHttp, ownedTestGrantHttp);
    try {
      await daemon3.start();
      assert.equal((await daemonRequest(paths3.socketPath, "manifest.put", { entry: {
        ...claudeEntry,
        id: "dev_gate_claude_legacy_default",
        permission_profile_id: null,
        provider_launch_policy: { permissionMode: "acceptEdits" },
      } })).ok, true);
      await installOwnedTestGrant(paths3.socketPath, "dev_gate_claude_legacy_default", claudeEntry.room_id);
      await eventually(async () => ((await daemonRequest(paths3.socketPath, "manifest.list")).result as DaemonManifestEntry[])[0]?.observed_state === "idle", "Claude supervised default spawn");
      assert.equal(capturedSpawns[0]?.permissionProfileId, "read_only");
      assert.deepEqual(capturedSpawns[0]?.launchPolicy, {
        permissionMode: "dontAsk",
        dangerouslySkipPermissions: false,
        tools: ["Read", "Glob", "Grep"],
        allowedTools: ["mcp__letagents__*"],
        settingSources: "",
      });
      assert.equal(capturedSpawns[0]?.devMcpServerEntryPath, "/absolute/dist/mcp/server.js", "Claude uses the same explicitly gated local MCP runtime");
    } finally {
      await daemon3.stop();
    }

    // Case 4: dev-url gate absent + codex provider → field absent (env gate)
    delete process.env.LETAGENTS_DESKTOP_DEV_SERVER_URL;
    capturedSpawns.length = 0;
    const paths4 = {
      lockPath: join(root, "d4.lock"), ...testNamedDaemonEndpoint(root, "d4"), manifestPath: join(root, "manifest4.json"), auditPath: join(root, "audit4.jsonl"),
      attemptsPath: join(root, "attempts4.json"), attemptsRoot: join(root, "attempts4"), workspaceRoot: root,
    };
    const daemon4 = new SupervisorDaemon(paths4, "darwin", new ProviderActionPortRouter({ codex: async () => makeDevAdapter("codex") }), true, 15_000, undefined, {}, ownedTestDeliveryHttp, ownedTestGrantHttp);
    try {
      await daemon4.start();
      assert.equal((await daemonRequest(paths4.socketPath, "manifest.put", { entry: { ...codexEntry, id: "dev_gate_codex_nourl" } })).ok, true);
      await installOwnedTestGrant(paths4.socketPath, "dev_gate_codex_nourl", codexEntry.room_id);
      await eventually(async () => ((await daemonRequest(paths4.socketPath, "manifest.list")).result as DaemonManifestEntry[])[0]?.observed_state === "idle", "codex no-dev-url spawn");
      assert.equal(capturedSpawns[0]?.devMcpServerEntryPath, undefined, "codex + missing dev-url: devMcpServerEntryPath must be absent");
    } finally {
      await daemon4.stop();
    }
  } finally {
    if (savedUrl === undefined) delete process.env.LETAGENTS_DESKTOP_DEV_SERVER_URL;
    else process.env.LETAGENTS_DESKTOP_DEV_SERVER_URL = savedUrl;
    if (savedEntry === undefined) delete process.env.LETAGENTS_DEV_MCP_SERVER_ENTRY;
    else process.env.LETAGENTS_DEV_MCP_SERVER_ENTRY = savedEntry;
    await removeTestDirectory(root);
  }
});

test("provider router exposes retained native custody synchronously without acquiring a connection", async () => {
  const calls: string[] = [];
  const adapter = fakeAdapter("claude-code", calls);
  const router = new ProviderActionPortRouter({ "claude-code": async () => adapter });
  assert.deepEqual(router.runtimeCustody("attempt-custody", "claude-code"), { state: "absent" });
  assert.deepEqual(calls, []);
  const handle = await router.spawn({ provider: "claude-code", workAttemptId: "attempt-custody", roomId: "room", cwd: "/repo", launchPolicy: {} });
  const before = [...calls];
  const custody = router.runtimeCustody("attempt-custody", "claude-code");
  assert.equal(custody.state, "owned");
  if (custody.state === "owned") {
    assert.equal(custody.handle.providerContinuationId, handle.providerContinuationId);
    assert.deepEqual(custody.handle.providerConnection, handle.providerConnection);
  }
  assert.deepEqual(router.runtimeCustody("attempt-custody", "cursor"), { state: "unknown" });
  assert.deepEqual(calls, before, "inspection makes no adapter call");
});

test("provider router keeps rejected acquisitions unknown until the native owner proves retirement", async () => {
  const adapter = fakeAdapter("claude-code", []);
  const originalSpawn = adapter.spawn;
  let custody: "unknown" | "owned" | "absent" = "unknown";
  let expected: unknown;
  adapter.runtimeCustody = (_attempt, handle) => {
    assert.equal(handle, expected, "the adapter receives the exact cached native handle");
    return custody;
  };
  adapter.spawn = async () => { throw new Error("bootstrap cleanup failed"); };
  const router = new ProviderActionPortRouter({ "claude-code": async () => adapter });
  const request = { provider: "claude-code", workAttemptId: "failed-native", roomId: "room", cwd: "/repo", launchPolicy: {} };
  await assert.rejects(router.spawn(request), /bootstrap cleanup failed/);
  assert.deepEqual(router.runtimeCustody(request.workAttemptId, request.provider), { state: "unknown" });
  await assert.rejects(router.spawn({ ...request, provider: "cursor" }), /Conflicting provider identities/);
  assert.deepEqual(router.runtimeCustody(request.workAttemptId, request.provider), { state: "unknown" }, "cross-provider reuse preserves the failed native owner");
  adapter.spawn = async input => { expected = await originalSpawn(input); return expected as Awaited<ReturnType<typeof originalSpawn>>; };
  const handle = await router.spawn(request);
  assert.deepEqual(router.runtimeCustody(request.workAttemptId, request.provider), { state: "unknown" }, "earlier failed birth is still owned");
  custody = "owned";
  assert.equal(router.runtimeCustody(request.workAttemptId, request.provider).state, "owned");
  custody = "absent";
  const retired = router.runtimeCustody(request.workAttemptId, request.provider);
  assert.equal(retired.state, "retired");
  if (retired.state === "retired") assert.equal(retired.handle.providerContinuationId, handle.providerContinuationId);
});

test("provider router public handle reads the native observed state live", async () => {
  let observedState: "working" | "idle" | "failed" = "working";
  const calls: string[] = [];
  const adapter = fakeAdapter("claude-code", calls);
  adapter.spawn = async (input) => ({
    ...nativeHandle("claude-code", input.workAttemptId, "continuation-live"),
    observedState: () => observedState,
  });
  const router = new ProviderActionPortRouter({ "claude-code": async () => adapter });
  const handle = await router.spawn({
    provider: "claude-code",
    workAttemptId: "attempt-live",
    roomId: "focus_37",
    cwd: "/tmp/attempt-live",
    launchPolicy: {},
  });
  assert.equal(handle.observedState, "working");
  observedState = "idle";
  assert.equal(handle.observedState, "idle", "the same daemon handle sees native result completion");
  observedState = "failed";
  assert.equal(handle.observedState, "failed", "the same daemon handle sees native terminal failure");
});

test("daemon convergence drives Claude through the router across stop and same-attempt resume", async () => {
  const root = await mkdtemp(join(tmpdir(), "letagents-router-daemon-"));
  const source = join(root, "source");
  await mkdir(source);
  await execFileAsync("git", ["init", source]);
  await execFileAsync("git", ["-C", source, "config", "user.email", "router@example.invalid"]);
  await execFileAsync("git", ["-C", source, "config", "user.name", "Router Test"]);
  await writeFile(join(source, "README.md"), "router\n");
  await execFileAsync("git", ["-C", source, "add", "README.md"]);
  await execFileAsync("git", ["-C", source, "commit", "-m", "fixture"]);
  await execFileAsync("git", ["-C", source, "remote", "add", "origin", source]);

  const calls: string[] = [];
  let nextPid = 5000;
  let continuation = "claude-continuation";
  let rejectControlAfterDispatch = false;
  let proveControlNotApplied = false;
  let reportEffectWithoutDispatchMarker = false;
  let controlGate: Promise<void> | null = null;
  let sawAcceptedControlBeforeProvider = false;
  let nativeTurnSequence = 0;
  const checkpointedControlTargets: string[] = [];
  const adapter: NativeProviderAdapter = {
    // This fake models a native interrupt+resume provider (its controlTurn
    // resumes on a correction), so it declares midTurnCorrection — the daemon
    // routes corrections natively rather than via stop-then-resend.
    capabilities: () => ({ resume: true, midTurnInjection: false, midTurnCorrection: true, transcriptAccess: true, permissionPromptBridging: false, survivesRestart: false, turnControl: "native_interrupt" }),
    async spawn(input) { calls.push(`spawn:${input.workAttemptId}`); return lifecycleHandle(input.workAttemptId); },
    async attach() { calls.push("attach"); return null; },
    async resume(ref, input) { calls.push(`resume:${ref.workAttemptId}`); return lifecycleHandle(input.workAttemptId); },
    async poke() { throw new Error("Claude poke is intentionally unavailable"); },
    async controlTurn(handle, correction, options) {
      const exactTarget = options?.targetTurnId ?? `native-turn-${++nativeTurnSequence}`;
      await options?.checkpointTurnStarted?.(exactTarget);
      checkpointedControlTargets.push(exactTarget);
      if (!reportEffectWithoutDispatchMarker) await options?.markDispatched?.();
      calls.push(`control:${handle.workAttemptId}:${correction ?? "stop"}`);
      await controlGate;
      const current = (await new ManifestStore(paths.manifestPath).load()).entries.find((candidate) => candidate.id === entry.id);
      sawAcceptedControlBeforeProvider = current?.turn_control?.status === "dispatching"
        && current.turn_control.stages.length === 0;
      if (proveControlNotApplied) {
        throw Object.assign(new Error("provider proved the native effect was not applied"), {
          turnControlOutcome: "not_applied" as const,
        });
      }
      if (rejectControlAfterDispatch) throw new Error("injected ambiguous provider outcome");
      return { capability: "native_interrupt", interrupted: true, resumed: Boolean(correction), state: correction ? "working" : "idle" };
    },
    async stop(handle) {
      calls.push(`stop:${handle.workAttemptId}`);
      const terminal = { endedAt: new Date().toISOString(), exitCode: 0, signal: "SIGTERM", terminalCause: "stopped" as const, providerContinuationId: handle.providerContinuationId };
      queueMicrotask(() => exitListeners.get(handle.workAttemptId)?.forEach((listener) => listener(terminal)));
      return terminal;
    },
    onExit(handle, listener) {
      const listeners = exitListeners.get(handle.workAttemptId) ?? new Set<(terminal: ProviderActionTerminal) => void>();
      listeners.add(listener);
      exitListeners.set(handle.workAttemptId, listeners);
      return () => listeners.delete(listener);
    },
    onStream: () => () => {},
    onExecution: (handle, listener) => runtimeReadySubscription(handle, listener),
  };
  const exitListeners = new Map<string, Set<(terminal: ProviderActionTerminal) => void>>();
  function lifecycleHandle(workAttemptId: string) {
    const pid = ++nextPid;
    return {
      workAttemptId,
      pid,
      providerContinuationId: continuation,
      providerConnection: { kind: "claude_cli" as const, pid, processIdentity: `claude:${pid}` },
      observedState: () => "working" as const,
    };
  }
  const router = new ProviderActionPortRouter({ "claude-code": async () => adapter });
  const paths = {
    lockPath: join(root, "daemon.lock"), ...testDaemonEndpoint(root), manifestPath: join(root, "manifest.json"), auditPath: join(root, "audit.jsonl"),
    attemptsPath: join(root, "attempts.json"), attemptsRoot: join(root, "attempt-data"), workspaceRoot: root,
    workerBindingsPath: join(root, "worker-bindings.json"),
  };
  const daemon = new SupervisorDaemon(paths, "darwin", router, true, 15_000, undefined, {}, ownedTestDeliveryHttp, ownedTestGrantHttp);
  const entry: DaemonManifestEntry = {
    id: "claude_supervised", room_id: "room", display_name: "Claude", provider: "claude-code", model: null, charter: "poll", desired_state: "running", observed_state: "absent", condition: "none",
    permission_profile_id: "full_access", provider_launch_policy: { permissionMode: "acceptEdits" }, created_by: "test", created_at: new Date().toISOString(), source_repo_path: source,
  };
  try {
    await daemon.start();
    assert.equal((await daemonRequest(paths.socketPath, "manifest.put", { entry })).ok, true);
    await installOwnedTestGrant(paths.socketPath, entry.id, entry.room_id);
    await eventually(async () => {
      const current = ((await daemonRequest(paths.socketPath, "manifest.list")).result as Array<DaemonManifestEntry & {
        worker_binding?: { execution_generation_id: string } | null;
      }>)[0];
      return current?.observed_state === "idle"
        && current.condition === "none"
        && Boolean(current.provider_ref?.execution_generation_id)
        && current.worker_binding?.execution_generation_id === current.provider_ref?.execution_generation_id;
    }, "Claude router start");
    const first = ((await daemonRequest(paths.socketPath, "manifest.list")).result as DaemonManifestEntry[])[0]!;
    assert.equal(first.provider_ref?.provider_connection?.kind, "claude_cli");
    assert.ok(first.work_attempt_id);
    const firstGeneration = first.provider_ref?.execution_generation_id;
    assert.ok(firstGeneration);
    const controlParams = {
      id: entry.id,
      daemon_generation: ((await daemonRequest(paths.socketPath, "daemon.status")).result as { generation: number }).generation,
      room_id: entry.room_id,
      work_attempt_id: first.work_attempt_id,
      execution_generation_id: firstGeneration,
      provider_continuation_id: continuation,
      provider_turn_id: "not-an-admitted-turn",
      inbox_item_id: "not-an-admitted-inbox",
      source_message_id: "not-an-admitted-message",
      action_id: "human-control-1",
      action_sequence: 1,
      correction: "Use the revised direction",
    };
    for (const actionId of ["x".repeat(257), "human control with spaces"]) {
      const invalidAction = await daemonRequest(paths.socketPath, "manifest.control_turn", { ...controlParams, action_id: actionId });
      assert.equal(invalidAction.ok, false);
      assert.match(invalidAction.error ?? "", /at most 256 UTF-8 bytes|contain only/i);
    }
    assert.equal(calls.some((call) => call.startsWith("control:")), false, "malformed action ids are rejected before provider dispatch");
    const oversized = await daemonRequest(paths.socketPath, "manifest.control_turn", {
      ...controlParams,
      action_id: "human-control-oversized",
      correction: "x".repeat(32 * 1024 + 1),
    });
    assert.equal(oversized.ok, false);
    assert.match(oversized.error ?? "", /32 KiB durable payload limit/i);
    assert.equal(calls.some((call) => call.startsWith("control:")), false, "oversized durable input is rejected before provider dispatch");
    const unowned = await daemonRequest(paths.socketPath, "manifest.control_turn", controlParams);
    assert.equal(unowned.ok, false);
    assert.match(unowned.error ?? "", /exact room message|exact room turn|durable authority binding/i);
    assert.equal(calls.some((call) => call.startsWith("control:")), false,
      "session-level provider control is never dispatched without an exact daemon-owned room turn");
    const fenceDirectory = join(dirname(first.workspace_path!), ".letagents-supervisor-workspace.fences");
    assert.equal((await daemonRequest(paths.socketPath, "manifest.set_desired_state", { id: entry.id, desired_state: "stopped" })).ok, true);
    await eventually(async () => ((await daemonRequest(paths.socketPath, "manifest.list")).result as DaemonManifestEntry[])[0]?.observed_state === "stopped", "Claude router stop");
    assert.equal((await readdir(fenceDirectory)).some((name) => name.startsWith("shared-")), false, "intentional Stop releases terminal workspace authority");
    assert.equal((await daemonRequest(paths.socketPath, "manifest.set_desired_state", { id: entry.id, desired_state: "running" })).ok, true);
    await eventually(async () => {
      const resumed = ((await daemonRequest(paths.socketPath, "manifest.list")).result as DaemonManifestEntry[])[0]!;
      return resumed.observed_state === "idle" && resumed.provider_ref?.execution_generation_id !== firstGeneration;
    }, "Claude router same-attempt resume");
    const resumed = ((await daemonRequest(paths.socketPath, "manifest.list")).result as DaemonManifestEntry[])[0]!;
    assert.equal(resumed.work_attempt_id, first.work_attempt_id);
    assert.equal(resumed.provider_ref?.provider_continuation_id, continuation);
    assert.equal((await readdir(fenceDirectory)).filter((name) => name.startsWith("shared-")).length, 1, "same-attempt resume reacquires exactly one shared fence");
    assert.ok(calls.some((call) => call.startsWith("spawn:")));
    assert.ok(calls.some((call) => call.startsWith("stop:")));
    assert.ok(calls.some((call) => call.startsWith("resume:")));
  } finally {
    await daemon.stop();
    await removeTestDirectory(root);
  }
});

test("daemon restart quarantines pre-target turn controls for explicit resolution", async () => {
  const root = await mkdtemp(join(tmpdir(), "letagents-control-restart-"));
  const calls: string[] = [];
  const adapter = fakeAdapter("claude-code", calls);
  const router = new ProviderActionPortRouter({ "claude-code": async () => adapter });
  const paths = {
    lockPath: join(root, "daemon.lock"), ...testDaemonEndpoint(root), manifestPath: join(root, "manifest.json"), auditPath: join(root, "audit.jsonl"),
    attemptsPath: join(root, "attempts.json"), attemptsRoot: join(root, "attempt-data"), workspaceRoot: root,
    workerBindingsPath: join(root, "worker-bindings.json"),
  };
  const daemon = new SupervisorDaemon(paths, "darwin", router, false);
  const recordedAt = new Date().toISOString();
  const entry: DaemonManifestEntry = {
    id: "restart_control", room_id: "room", display_name: "Claude", provider: "claude-code", model: null, charter: "poll", desired_state: "running", observed_state: "working", condition: "none",
    permission_profile_id: "full_access", created_by: "test", created_at: recordedAt,
    work_attempt_id: "attempt_exact",
    provider_ref: {
      work_attempt_id: "attempt_exact",
      provider_continuation_id: "session_exact",
      execution_generation_id: "generation_exact",
      provider_connection: { kind: "claude_cli", pid: 4242, processIdentity: "claude:4242" },
    },
    last_turn_control_sequence: 1,
    turn_control: {
      action_id: "action_dispatching_before_crash",
      action_sequence: 1,
      work_attempt_id: "attempt_exact",
      execution_generation_id: "generation_exact",
      has_correction: true,
      correction_text: "one correction",
      correction_strategy: "native",
      status: "dispatching",
      capability: "native_interrupt",
      interrupted: null,
      resumed: null,
      state: null,
      stages: [],
      error: null,
      recorded_at: recordedAt,
      updated_at: recordedAt,
    },
  };
  const preparedEntry: DaemonManifestEntry = {
    ...entry,
    id: "restart_prepared_control",
    room_id: "room-prepared-control",
    turn_control: {
      ...entry.turn_control!,
      action_id: "action_prepared_before_crash",
      status: "prepared",
    },
  };
  const appliedEntry: DaemonManifestEntry = {
    ...entry,
    id: "restart_applied_control",
    room_id: "room-applied-control",
    turn_control: {
      ...entry.turn_control!,
      action_id: "action_operator_verified_applied",
    },
  };
  const historicalActionId = "historical-control-that-must-never-return";
  const historicalEntry: DaemonManifestEntry = {
    ...entry,
    id: "restart_historical_control",
    room_id: "room-historical-control",
    turn_control: {
      ...entry.turn_control!,
      action_id: "newer-completed-control",
      status: "completed",
      interrupted: false,
      resumed: false,
      state: "working",
      stages: ["applied"],
    },
    reconciliation: {
      exit_timestamps_ms: [], consecutive_action_failures: 0, last_observed_state: "working",
      next_restart_at_ms: null,
      completed_action_ids: [historicalActionId, ...Array.from({ length: 79 }, (_, index) => `later-control-${index}`)],
      last_action_sequence: 0, pending_action: null,
    },
  };
  try {
    await new ManifestStore(paths.manifestPath).write([entry, preparedEntry, appliedEntry, historicalEntry]);
    await daemon.start();
    const recoveredEntries = (await daemonRequest(paths.socketPath, "manifest.list")).result as DaemonManifestEntry[];
    const recovered = recoveredEntries.find((candidate) => candidate.id === entry.id)?.turn_control;
    const prepared = recoveredEntries.find((candidate) => candidate.id === preparedEntry.id)?.turn_control;
    assert.equal(recovered?.status, "uncertain");
    assert.match(recovered?.error ?? "", /predates exact causal target fencing/i);
    assert.equal(prepared?.status, "uncertain");
    assert.match(prepared?.error ?? "", /predates exact causal target fencing/i);
    const historicalReplay = await daemonRequest(paths.socketPath, "manifest.control_turn", {
      id: historicalEntry.id,
      work_attempt_id: "attempt_exact",
      execution_generation_id: "generation_exact",
      action_id: historicalActionId,
      action_sequence: 1,
      correction: null,
    });
    assert.equal(historicalReplay.ok, false);
    assert.match(historicalReplay.error ?? "", /room_id is required|causal target/i);
    const replay = await daemonRequest(paths.socketPath, "manifest.control_turn", {
      id: entry.id,
      work_attempt_id: "attempt_exact",
      execution_generation_id: "generation_exact",
      action_id: "action_dispatching_before_crash",
      action_sequence: 1,
      correction: "one correction",
    });
    assert.equal(replay.ok, false);
    assert.match(replay.error ?? "", /room_id is required|causal target/i);
    assert.equal(calls.some((call) => call.includes(":control:")), false);
    const resolved = await daemonRequest(paths.socketPath, "manifest.resolve_turn_control", {
      id: entry.id,
      work_attempt_id: "attempt_exact",
      execution_generation_id: "generation_exact",
      action_id: "action_dispatching_before_crash",
      resolution: "not_applied",
    });
    assert.equal(resolved.ok, true);
    const resolvedEntry = resolved.result as DaemonManifestEntry;
    assert.equal(resolvedEntry.turn_control?.status, "completed");
    assert.equal(resolvedEntry.turn_control?.interrupted, false);
    assert.equal(resolvedEntry.activity?.at(-1)?.method, "supervisor/resolve-turn-control");
    assert.deepEqual(resolvedEntry.activity?.at(-1)?.payload, {
      action_id: "action_dispatching_before_crash",
      resolution: "not_applied",
    });
    const oppositeResolution = await daemonRequest(paths.socketPath, "manifest.resolve_turn_control", {
      id: entry.id,
      work_attempt_id: "attempt_exact",
      execution_generation_id: "generation_exact",
      action_id: "action_dispatching_before_crash",
      resolution: "applied",
    });
    assert.equal(oppositeResolution.ok, false);
    assert.match(oppositeResolution.error ?? "", /already completed with a different operator resolution/i);
    const notAppliedDuplicate = await daemonRequest(paths.socketPath, "manifest.control_turn", {
      id: entry.id,
      work_attempt_id: "attempt_exact",
      execution_generation_id: "generation_exact",
      action_id: "action_dispatching_before_crash",
      action_sequence: 1,
      correction: "one correction",
    });
    assert.equal(notAppliedDuplicate.ok, false);
    assert.match(notAppliedDuplicate.error ?? "", /room_id is required|causal target/i,
      "a completed legacy action without a causal target cannot regain session-wide control authority");
    const appliedResolution = await daemonRequest(paths.socketPath, "manifest.resolve_turn_control", {
      id: appliedEntry.id,
      work_attempt_id: "attempt_exact",
      execution_generation_id: "generation_exact",
      action_id: "action_operator_verified_applied",
      resolution: "applied",
    });
    assert.equal(appliedResolution.ok, true);
    const operatorApplied = appliedResolution.result as DaemonManifestEntry;
    assert.equal(operatorApplied.turn_control?.status, "completed");
    assert.deepEqual(operatorApplied.turn_control?.stages, ["already_applied"]);
    assert.equal(operatorApplied.activity?.at(-1)?.method, "supervisor/resolve-turn-control");
    const appliedDuplicate = await daemonRequest(paths.socketPath, "manifest.control_turn", {
      id: appliedEntry.id,
      work_attempt_id: "attempt_exact",
      execution_generation_id: "generation_exact",
      action_id: "action_operator_verified_applied",
      action_sequence: 1,
      correction: "one correction",
    });
    assert.equal(appliedDuplicate.ok, false);
    assert.match(appliedDuplicate.error ?? "", /room_id is required|causal target/i);
  } finally {
    await daemon.stop();
    await removeTestDirectory(root);
  }
});

test("operator-applied legacy native correction settles its interrupted FIFO row instead of retrying it", async () => {
  const root = await mkdtemp(join(tmpdir(), "la-ncr-"));
  const paths = {
    lockPath: join(root, "daemon.lock"), ...testDaemonEndpoint(root), manifestPath: join(root, "manifest.json"), auditPath: join(root, "audit.jsonl"),
    attemptsPath: join(root, "attempts.json"), attemptsRoot: join(root, "attempt-data"), workspaceRoot: root,
    workerBindingsPath: join(root, "worker-bindings.json"),
  };
  const recordedAt = "2026-08-05T13:00:00.000Z";
  const seeded: DaemonManifestEntry = {
    id: "native-correction-resolution", room_id: "room-native-resolution", display_name: "Codex", provider: "codex", model: null, charter: "poll",
    desired_state: "running", observed_state: "working", condition: "none", delivery_mode: "daemon_inbox",
    permission_profile_id: "workspace-write", created_by: "test", created_at: recordedAt,
    work_attempt_id: "attempt-native-resolution",
    provider_ref: {
      work_attempt_id: "attempt-native-resolution", provider_continuation_id: "thread-native-resolution",
      execution_generation_id: "generation-native-resolution",
      provider_connection: { kind: "codex_app_server", url: "http://127.0.0.1:9999", pid: 9999, processIdentity: "codex:9999" },
    },
    last_turn_control_sequence: 1,
    turn_control: {
      action_id: "native-correction-action", action_sequence: 1, work_attempt_id: "attempt-native-resolution", execution_generation_id: "generation-native-resolution",
      inbox_item_id: null, provider_turn_id: null, has_correction: true, correction_text: "keep the same turn, but revise it",
      correction_strategy: "native", status: "uncertain", capability: "native_interrupt", interrupted: null, resumed: null,
      state: null, stages: [], error: "native correction outcome unknown", recorded_at: recordedAt, updated_at: recordedAt,
    },
  };
  const store = new ManifestStore(paths.manifestPath);
  const inbox = new SupervisedAgentInboxStore(paths.manifestPath);
  const router = new ProviderActionPortRouter({ codex: async () => fakeAdapter("codex", []) });
  let daemon: SupervisorDaemon | null = null;
  try {
    await store.write([{ ...seeded, turn_control: undefined }]);
    const row = await inbox.enqueueCorrection({
      agent_id: seeded.id, room_id: seeded.room_id, source_message_id: "native-A",
      source_message: { text: "A" }, activation: { decision: "activate" },
    });
    await inbox.claimHead(seeded.id);
    await inbox.checkpointTurnStarted(row.inbox_item_id, "turn-native-A", TEST_PROVIDER_TURN_AUTHORITY);
    await store.replaceEntry(1, {
      ...(await store.getEntry(seeded.id))!,
      turn_control: { ...seeded.turn_control!, inbox_item_id: row.inbox_item_id, provider_turn_id: "turn-native-A" },
    });
    await store.close();
    await inbox.close();

    daemon = new SupervisorDaemon(paths, "darwin", router, false);
    await daemon.start();
    const resolved = await daemonRequest(paths.socketPath, "manifest.resolve_turn_control", {
      id: seeded.id,
      work_attempt_id: "attempt-native-resolution",
      execution_generation_id: "generation-native-resolution",
      action_id: "native-correction-action",
      resolution: "applied",
    });
    assert.equal(resolved.ok, true, resolved.error ?? "native correction resolution failed");
    const receiptStore = new SupervisedAgentInboxStore(paths.manifestPath);
    try {
      const settled = await receiptStore.get(row.inbox_item_id);
      assert.equal(settled?.state, "cancelled_by_user", "the interrupted pre-correction turn is never recovered or rerun");
      assert.equal(settled?.provider_turn_id, "turn-native-A");
    } finally { await receiptStore.close(); }
    const completed = resolved.result as DaemonManifestEntry;
    assert.equal(completed.turn_control?.status, "completed");
    assert.equal(completed.turn_control?.resumed, true);
  } finally {
    await daemon?.stop().catch(() => undefined);
    await store.close().catch(() => undefined);
    await inbox.close().catch(() => undefined);
    await removeTestDirectory(root);
  }
});

test("operator resolution remains available after the controlled runtime is detached or replaced", async () => {
  const root = await mkdtemp(join(tmpdir(), "la-historical-control-"));
  const paths = {
    lockPath: join(root, "daemon.lock"), ...testDaemonEndpoint(root),
    manifestPath: join(root, "daemon-state.sqlite"), auditPath: join(root, "audit.jsonl"),
  };
  const workAttemptId = "11111111-1111-4111-8111-111111111111";
  const controlledGenerationId = "22222222-2222-4222-8222-222222222222";
  const successorGenerationId = "33333333-3333-4333-8333-333333333333";
  const recordedAt = "2026-08-05T14:00:00.000Z";
  const historical = (id: string, providerRef: DaemonManifestEntry["provider_ref"]): DaemonManifestEntry => ({
    id, room_id: `room-${id}`, display_name: "Historical Codex", provider: "codex", model: null, charter: "recover exactly",
    desired_state: "stopped", observed_state: "failed", condition: "coordination_blocked", delivery_mode: "daemon_inbox",
    permission_profile_id: "workspace-write", created_by: "test", created_at: recordedAt,
    work_attempt_id: workAttemptId, provider_ref: providerRef,
    last_turn_control_sequence: 1,
    turn_control: {
      action_id: `action-${id}`, action_sequence: 1, work_attempt_id: workAttemptId, execution_generation_id: controlledGenerationId,
      inbox_item_id: null, provider_turn_id: "turn-old-A", has_correction: false,
      correction_text: null, correction_strategy: null, status: "uncertain", capability: "native_interrupt",
      interrupted: null, resumed: null, state: null, stages: [], error: "native response was lost",
      recorded_at: recordedAt, updated_at: recordedAt,
    },
  });
  const detached = historical("detached-control", null);
  const replaced = historical("replaced-control", {
    work_attempt_id: workAttemptId,
    execution_generation_id: successorGenerationId,
    provider_continuation_id: "thread-successor-B",
    provider_connection: {
      kind: "codex_app_server", url: "http://127.0.0.1:48888", pid: 48888,
      processIdentity: "codex-successor-birth",
    },
  });
  const store = new ManifestStore(paths.manifestPath);
  let daemon: SupervisorDaemon | null = null;
  try {
    await store.write([detached, replaced]);
    await store.close();
    const database = new DatabaseSync(paths.manifestPath);
    database.prepare(`INSERT INTO work_attempts
      (work_attempt_id,task_id,lease_id,current_lease_epoch,workspace_path,workspace_repo,workspace_remote_url,workspace_resolved_revision,workspace_bare_path,state,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      workAttemptId, "task-historical", "lease-historical", 1, join(root, "workspace"), "repo",
      "https://example.test/repo.git", "a".repeat(40), join(root, "bare.git"), "active", recordedAt,
    );
    database.prepare(`INSERT INTO work_attempt_lease_epochs
      (work_attempt_id,sort_order,lease_id,epoch,recorded_at) VALUES (?,?,?,?,?)`).run(
      workAttemptId, 0, "lease-historical", 1, recordedAt,
    );
    database.prepare(`INSERT INTO work_attempt_executions
      (execution_generation_id,work_attempt_id,started_at,actor,generation,terminal_json)
      VALUES (?,?,?,?,?,?)`).run(
      controlledGenerationId, workAttemptId, recordedAt, "provider", 1, JSON.stringify({
        ended_at: "2026-08-05T14:01:00.000Z", exit_code: 1, signal: null,
        stdio_archive_ref: null, stdio_tail: "controlled runtime ended", terminal_cause: "process_exit",
        actor: "provider", generation: 1, provider_continuation_id: "thread-old-A",
      }),
    );
    database.close();

    daemon = new SupervisorDaemon(paths, "darwin", undefined, false);
    await daemon.start();
    for (const candidate of [detached, replaced]) {
      const resolved = await daemonRequest(paths.socketPath, "manifest.resolve_turn_control", {
        id: candidate.id, work_attempt_id: workAttemptId, execution_generation_id: controlledGenerationId,
        action_id: candidate.turn_control!.action_id, resolution: "applied",
      });
      assert.equal(resolved.ok, true, resolved.error ?? `${candidate.id} historical resolution failed`);
      const completed = resolved.result as DaemonManifestEntry;
      assert.equal(completed.turn_control?.status, "completed");
      assert.equal(completed.turn_control?.operator_resolution, "applied");
      assert.deepEqual(completed.turn_control?.stages, ["already_applied"]);
      if (candidate.id === detached.id) assert.equal(completed.provider_ref ?? null, null);
      else assert.equal(completed.provider_ref?.execution_generation_id, successorGenerationId, "resolution cannot rewrite successor B");
    }
  } finally {
    await daemon?.stop().catch(() => undefined);
    await store.close().catch(() => undefined);
    await removeTestDirectory(root);
  }
});

test("Claude permissions route exact native turn evidence and one-shot dispatch", async () => {
  const calls: string[] = [];
  const adapter = fakeAdapter("claude-code", calls);
  const router = new ProviderActionPortRouter({ "claude-code": async () => adapter });
  const handle = await router.spawn({ provider: "claude-code", workAttemptId: "permission", roomId: "room", cwd: "/repo", launchPolicy: {} });
  const native = { id: "request", request: { subtype: "can_use_tool" as const, tool_name: "Write", tool_use_id: "tool", input: { file_path: "/repo/a", content: "text" } } };
  const request = { provider: "claude-code" as const, native };
  adapter.observePermissions = async (_handle, listener) => { listener({ type: "snapshot", requests: [native] }); };
  await router.observePermissions(handle, event => {
    assert.equal(event.type, "snapshot");
    if (event.type === "snapshot") { assert.deepEqual(event.requests, [request]); assert.notEqual(event.requests[0]!.native, native); assert.ok(event.connectionId); }
  }, new AbortController().signal);
  adapter.correlatePermissionTurn = async (_handle, expected) => {
    assert.deepEqual(expected, native);
    return { outcome: "correlated", providerContinuationId: handle.providerContinuationId!, providerTurnId: "turn" };
  };
  assert.deepEqual(await router.correlatePermissionTurn(handle, request), { outcome: "correlated", providerContinuationId: handle.providerContinuationId, providerTurnId: "turn", kind: "command" });
  adapter.replyPermission = async (_handle, expected, reply, options) => {
    assert.deepEqual(expected, native); assert.equal(reply, "reject");
    await options!.beforeNativeDispatch(); options!.assertNativeDispatch!(); calls.push("send");
    return { outcome: "sent", scope: "request" };
  };
  assert.deepEqual(await router.replyPermission(handle, request, "reject", { beforeNativeDispatch: async () => {} }), { outcome: "sent_unacknowledged", nativeScope: "request" });
  await assert.rejects(router.replyPermission(handle, request, "reject", { beforeNativeDispatch: async () => {
    await router.spawn({ provider: "claude-code", workAttemptId: "permission", roomId: "room", cwd: "/repo", launchPolicy: {} });
  } }), /binding changed/);
  assert.equal(calls.filter(value => value === "send").length, 1);
});

test("a provider's launch notices reach the daemon with its handle", async () => {
  const adapter = fakeAdapter("codex", []);
  const spawn = adapter.spawn.bind(adapter);
  adapter.spawn = async (request) => Object.assign(await spawn(request), { launchNotices: ["Plugin boundary not in effect: no git."] });
  const router = new ProviderActionPortRouter({ codex: async () => adapter });
  const handle = await router.spawn({ provider: "codex", workAttemptId: "notice", roomId: "room", cwd: "/repo", launchPolicy: {} });
  assert.deepEqual(handle.launchNotices, ["Plugin boundary not in effect: no git."]);
  const quiet = await new ProviderActionPortRouter({ codex: async () => fakeAdapter("codex", []) })
    .spawn({ provider: "codex", workAttemptId: "quiet", roomId: "room", cwd: "/repo", launchPolicy: {} });
  assert.equal(quiet.launchNotices, undefined);
});

test("a handle says its process was started with the owner's setup exactly when the provider's own handle does, and the record on a reference reaches the provider", async () => {
  const adapter = fakeAdapter("codex", []);
  const spawn = adapter.spawn.bind(adapter);
  adapter.spawn = async (request) => Object.assign(await spawn(request), { ownerSetup: request.homeHarness === true });
  const attached: Array<boolean | undefined> = [];
  const attach = adapter.attach.bind(adapter);
  adapter.attach = async (ref) => { attached.push(ref.ownerSetup); return attach(ref); };
  const router = new ProviderActionPortRouter({ codex: async () => adapter });
  const withSetup = await router.spawn({ provider: "codex", workAttemptId: "owner", roomId: "room", cwd: "/repo", launchPolicy: {}, homeHarness: true });
  assert.equal(withSetup.ownerSetup, true);
  // Every later view of the same process says the same, a re-attach included.
  assert.equal((await router.attachAction("none", "owner")).state, "absent");
  const again = await router.attach({ workAttemptId: "owner", providerContinuationId: "continuation:owner", provider: "codex", ownerSetup: true });
  assert.ok(again && !("state" in again));
  assert.equal(again.ownerSetup, true);

  const without = await router.spawn({ provider: "codex", workAttemptId: "plain", roomId: "room", cwd: "/repo", launchPolicy: {} });
  assert.equal(Object.hasOwn(without, "ownerSetup"), false, "an agent without the setup carries no such key at all");

  // A process the router does not hold yet: the daemon's record goes to the provider with the reference, as it is.
  const fresh = new ProviderActionPortRouter({ codex: async () => adapter });
  await fresh.attach({ workAttemptId: "owner", providerContinuationId: "continuation:owner", provider: "codex", ownerSetup: true });
  await fresh.attach({ workAttemptId: "plain", providerContinuationId: "continuation:plain", provider: "codex" });
  assert.deepEqual(attached, [true, undefined]);
});

test("the router asks the adapter how the current handle takes images, and answers none for any other handle", async () => {
  const adapter = fakeAdapter("open-model", []);
  const asked: Array<{ workAttemptId: string; pid: number | null }> = [];
  adapter.roomTurnImageDelivery = (nativeHandle) => {
    asked.push({ workAttemptId: nativeHandle.workAttemptId, pid: nativeHandle.pid });
    return "file";
  };
  const router = new ProviderActionPortRouter({ "open-model": async () => adapter });
  const spawn = { provider: "open-model", workAttemptId: "images", roomId: "room", cwd: "/repo", launchPolicy: {} };
  const handle = await router.spawn(spawn);

  assert.equal(await router.roomTurnImageDelivery(handle), "file", "the adapter's answer is passed through");
  assert.deepEqual(asked, [{ workAttemptId: "images", pid: handle.pid }], "the adapter is asked once, about the native handle");
  adapter.roomTurnImageDelivery = () => "memory";
  assert.equal(await router.roomTurnImageDelivery(handle), "memory", "every turn is asked afresh");
  adapter.roomTurnImageDelivery = () => null;
  assert.equal(await router.roomTurnImageDelivery(handle), null, "an adapter can say it takes none");

  adapter.roomTurnImageDelivery = (nativeHandle) => { asked.push({ workAttemptId: nativeHandle.workAttemptId, pid: nativeHandle.pid }); return "file"; };
  asked.length = 0;
  const neverSpawned = { ...handle, workAttemptId: "never-spawned" };
  assert.equal(await router.roomTurnImageDelivery(neverSpawned), null, "a handle the router never held");
  assert.equal(await router.roomTurnImageDelivery({ ...handle, providerContinuationId: "forged" }), null, "a handle with another continuation");
  assert.equal(await router.roomTurnImageDelivery({ ...handle, pid: (handle.pid ?? 0) + 1 }), null, "a handle with another process");
  assert.deepEqual(asked, [], "the adapter is never asked about a handle the router does not own");

  const replacement = await router.spawn(spawn);
  assert.notEqual(replacement.pid, handle.pid, "the same attempt now has a new process");
  assert.equal(await router.roomTurnImageDelivery(handle), null, "the replaced handle");
  assert.equal(await router.roomTurnImageDelivery(replacement), "file", "the current handle");
  assert.deepEqual(asked, [{ workAttemptId: "images", pid: replacement.pid }]);
});

test("the router asks the adapter which files the current handle opens, and answers none for any other handle", async () => {
  const adapter = fakeAdapter("open-model", []);
  const router = new ProviderActionPortRouter({ "open-model": async () => adapter });
  const spawn = { provider: "open-model", workAttemptId: "files", roomId: "room", cwd: "/repo", launchPolicy: {} };
  const handle = await router.spawn(spawn);
  assert.equal(await router.roomTurnFileAccess(handle), null, "an adapter without the question opens none");
  adapter.roomTurnFileAccess = () => ({ text: true, pdf: false });
  assert.deepEqual(await router.roomTurnFileAccess(handle), { text: true, pdf: false });
  assert.equal(await router.roomTurnFileAccess({ ...handle, workAttemptId: "never-spawned" }), null, "a handle the router never held");
  assert.equal(await router.roomTurnFileAccess({ ...handle, pid: (handle.pid ?? 0) + 1 }), null, "a handle with another process");
  const replacement = await router.spawn(spawn);
  assert.equal(await router.roomTurnFileAccess(handle), null, "the replaced handle");
  assert.deepEqual(await router.roomTurnFileAccess(replacement), { text: true, pdf: false });
});

test("the router answers no image delivery when the adapter has no such question", async () => {
  const adapter = fakeAdapter("codex", []);
  assert.equal(Object.hasOwn(adapter, "roomTurnImageDelivery"), false);
  const router = new ProviderActionPortRouter({ codex: async () => adapter });
  const handle = await router.spawn({ provider: "codex", workAttemptId: "plain", roomId: "room", cwd: "/repo", launchPolicy: {} });
  assert.equal(await router.roomTurnImageDelivery(handle), null);
});

test("usage reads use the acquired native connection and discard replacement responses", async () => {
  const adapter = fakeAdapter("codex", []);
  const router = new ProviderActionPortRouter({ codex: async () => adapter });
  const request = { provider: "codex", workAttemptId: "usage", roomId: "room", cwd: "/repo", launchPolicy: {} };
  const handle = await router.spawn(request);
  const usage = { providerContinuationId: handle.providerContinuationId!, account: { state: "available" as const, windows: [] }, context: null, compaction: null };
  adapter.readUsage = async () => usage;
  assert.deepEqual(await router.readUsage(handle), usage);
  assert.equal(await router.readUsage({ ...handle, providerConnection: { ...handle.providerConnection!, processIdentity: "different-birth" } }), null);
  let resolve!: (value: typeof usage) => void;
  adapter.readUsage = () => new Promise(done => { resolve = done; });
  const reading = router.readUsage(handle);
  await router.spawn(request);
  resolve(usage);
  assert.equal(await reading, null);
});

test("the inspector detail request passes the Overview's refresh flag, and only a true one", async () => {
  const { createDaemonControlRequestHandler } = await import("../control-request-router.js");
  const { DAEMON_PROTOCOL_VERSION } = await import("#daemon-contract/index.js");
  const calls: unknown[][] = [];
  const operations = new Proxy({}, { get: (_target, name) => name === "getAgentInspectorDetail"
    ? (...args: unknown[]) => { calls.push(args); return { ok: true }; } : undefined }) as any;
  const handle = createDaemonControlRequestHandler({ assertCurrent: async () => {}, currentGeneration: () => 1, isHandoffScheduled: () => false }, operations);
  const request = (params: Record<string, unknown>) => handle({ version: DAEMON_PROTOCOL_VERSION, id: "1", method: "supervisor.get_agent_inspector_detail", params } as any);
  await request({ entry_id: "agent", room_id: "room", source_message_id: null });
  await request({ entry_id: "agent", room_id: "room", source_message_id: "msg", refresh_account_usage: true });
  await request({ entry_id: "agent", room_id: "room", source_message_id: null, refresh_account_usage: false });
  assert.deepEqual(calls, [["agent", "room", null, false], ["agent", "room", "msg", true], ["agent", "room", null, false]]);
  await assert.rejects(request({ entry_id: "agent", room_id: "room", source_message_id: null, refresh_account_usage: "yes" }));
});

test("a usage read may refresh the account's limits only when its caller asks", async () => {
  const adapter = fakeAdapter("codex", []);
  const router = new ProviderActionPortRouter({ codex: async () => adapter });
  const handle = await router.spawn({ provider: "codex", workAttemptId: "usage-refresh", roomId: "room", cwd: "/repo", launchPolicy: {} });
  const usage = { providerContinuationId: handle.providerContinuationId!, account: { state: "available" as const, windows: [] }, context: null, compaction: null };
  const seen: unknown[] = [];
  adapter.readUsage = async (_handle: unknown, options?: unknown) => { seen.push(options); return usage; };
  await router.readUsage(handle);
  await router.readUsage(handle, { refreshAccount: true });
  await router.readUsage(handle, { refreshAccount: false });
  assert.deepEqual(seen, [{ refreshAccount: false }, { refreshAccount: true }, { refreshAccount: false }]);
});

for (const race of ["turn_started", "turn_finished", "continuation", "owned_handle", "exit"] as const) {
  test(`Cursor usage discards a reading after ${race} changes during inspection`, async () => {
    let pid: number | null = race === "turn_finished" ? 123 : null;
    const makeNative = () => ({ workAttemptId: "cursor-usage-race", providerContinuationId: "cursor-session",
      get pid() { return pid; },
      get providerConnection() { return { kind: "cursor_cli" as const, pid, processIdentity: pid === null ? null : `cursor:${pid}` }; },
      observedState: () => pid === null ? "idle" as const : "working" as const });
    let native = makeNative();
    let release!: () => void;
    let exit!: (terminal: ProviderActionTerminal) => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reads = 0;
    const adapter: NativeProviderAdapter = { ...fakeAdapter("claude-code", []), spawn: async () => native,
      onExit: (_handle, listener) => { exit = listener; return () => {}; },
      readUsage: async () => { reads++; await gate; return { providerContinuationId: "cursor-session",
        account: { state: "unavailable", windows: [] }, context: null, compaction: null }; } };
    const router = new ProviderActionPortRouter({ cursor: async () => adapter });
    const request = { provider: "cursor", workAttemptId: native.workAttemptId, roomId: "room", cwd: "/repo", launchPolicy: {} };
    const handle = await router.spawn(request);
    const pending = router.readUsage(handle);
    assert.equal(reads, 1, "the exact idle or working lane reaches the reader");
    if (race === "turn_started") pid = 456;
    else if (race === "turn_finished") pid = null;
    else if (race === "continuation") native.providerContinuationId = "new-session";
    else if (race === "owned_handle") { native = makeNative(); await router.spawn(request); }
    else exit({ endedAt: "2026-10-11T00:00:00.000Z", exitCode: 0, signal: null, terminalCause: "stopped", providerContinuationId: "cursor-session" });
    release();
    assert.equal(await pending, null);
  });
}

test("usage does not accept a missing process identity outside the exact idle Cursor lane", async () => {
  for (const provider of ["codex", "claude-code", "open-model"] as const) {
    const base = nativeHandle(provider, "usage-no-process", "session");
    const native = { ...base, pid: null, providerConnection: { ...base.providerConnection, pid: null, processIdentity: null } };
    let reads = 0;
    const adapter: NativeProviderAdapter = { ...fakeAdapter(provider, []), spawn: async () => native,
      readUsage: async () => { reads++; return null; } };
    const router = new ProviderActionPortRouter({ [provider]: async () => adapter });
    const handle = await router.spawn({ provider, workAttemptId: native.workAttemptId, roomId: "room", cwd: "/repo", launchPolicy: {} });
    assert.equal(await router.readUsage(handle), null);
    assert.equal(reads, 0);
  }
});

test("the router's bundled runtime check runs the injected verifier once per call and has nothing to verify without a build", async () => {
  let calls = 0;
  const router = new ProviderActionPortRouter({}, async () => { calls += 1; });
  await router.verifyBundledRuntime();
  await router.verifyBundledRuntime();
  assert.equal(calls, 2, "the verifier itself decides what is cached");
  await assert.rejects(new ProviderActionPortRouter({}, async () => { throw new Error("tree mismatch"); }).verifyBundledRuntime(), /tree mismatch/);
  // The default verifier imports the Electron build tree; with no bundled runtime in this process it resolves.
  await new ProviderActionPortRouter().verifyBundledRuntime();
});
