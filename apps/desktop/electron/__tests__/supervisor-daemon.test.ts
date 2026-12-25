import { createDaemonMaintenance, readDaemonMaintenance, daemonMaintenancePath } from "../../../../shared/daemon-maintenance.mjs";
import { DAEMON_IMPLEMENTATION_VERSION, DAEMON_PROTOCOL_VERSION } from "#daemon-contract/index.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import {
  SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
  SUPERVISOR_DAEMON_PROTOCOL_VERSION,
  type DaemonHandoffDiagnostic,
  type DaemonProcessIdentity,
  SupervisorDaemonClient,
  supervisorDaemonSpawnArguments,
  supervisorDaemonSpawnEnvironment,
  supervisorRuntimeEnvironmentFingerprint,
  supervisorCompatibilityFingerprint,
} from "../main/supervisor-daemon.js";
import { SupervisorDaemonRequestTimeoutError } from "../main/supervisor-daemon/errors.js";
import {
  readDesktopSupervisorGrantForAgent,
  replaceDesktopSupervisorGrantForAgent,
  revokeDesktopSupervisorGrantForEntryWithoutWorkerSession,
} from "../main/supervisor-grant.js";
import { apiUrl as configuredApiUrl } from "#provider-runtime/paths.js";
import { loadHostApprovalSigner } from "../main/host-approval-auth.js";
import type { HostApprovalDecision } from "../../shared/host-approvals.js";
import { OS_BIRTH, PIPE_ALLOWANCE_MS } from "./platform.js";
import {
  daemonScriptPath,
  daemonClientPath,
  approvalStorage,
  hostApprovalCandidate,
  wireEntryWithCausalProjection,
  fixture,
  fakeChild,
  fakeDaemonProcessIdentity,
  startWireDaemon,
  closeServer,
} from "./supervisor-daemon.fixture.js";

const daemonTypesPath = join(dirname(fileURLToPath(import.meta.url)), "../../daemon/types.ts");
const desktopPackagePath = join(dirname(fileURLToPath(import.meta.url)), "../../package.json");

const daemonClientDirectory = join(dirname(fileURLToPath(import.meta.url)), "../main/supervisor-daemon");

async function runReleasedSocketHandoffScenario(input: {
  inspectAfterPrepare: (context: { signals: Array<"SIGTERM" | "SIGKILL">; inspection: number }) => Omit<DaemonProcessIdentity, "expectedScriptPath"> | null | undefined;
  implementationVersion?: string;
  initialIdentity?: Omit<DaemonProcessIdentity, "expectedScriptPath">;
}) {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  let oldServer: Server | null = null;
  let replacementServer: Server | null = null;
  let prepared = false;
  let inspection = 0;
  const signals: Array<"SIGTERM" | "SIGKILL"> = [];
  const diagnostics: DaemonHandoffDiagnostic[] = [];
  const old = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    41,
    () => {
      void closeServer(oldServer, env.socketPath).then(() => { prepared = true; });
    },
    input.implementationVersion ?? "2.0.25",
  );
  oldServer = old.server;
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      handoffTimeoutMs: 50,
      terminateTimeoutMs: 0,
      killTimeoutMs: 0,
      processPollIntervalMs: 1,
      inspectDaemonProcess: () => {
        if (!prepared) return input.initialIdentity ?? fakeDaemonProcessIdentity();
        inspection += 1;
        return input.inspectAfterPrepare({ signals, inspection });
      },
      signalDaemon: (pid, signal) => {
        assert.equal(pid, 77);
        assert.ok(pid > 0, "daemon handoff signals only the positive daemon PID");
        signals.push(signal);
      },
      reportHandoffDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      spawnDaemon: () => {
        void startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 42)
          .then((wire) => { replacementServer = wire.server; });
        return fakeChild();
      },
    });
    const status = await client.ensureRunning();
    return { status, signals, diagnostics };
  } finally {
    await closeServer(replacementServer, env.socketPath);
    await closeServer(oldServer, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
}

test("agent lifecycle RPCs are negotiated before any mutation is sent", async () => {
  const env = await fixture(); const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    40,
    undefined,
    SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
    0,
    false,
    false,
  );
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, spawnDaemon: () => { throw new Error("healthy daemon must be reused"); } });
    await assert.rejects(() => client.setDesiredState("agent_1", "stopped"), /too old for durable agent lifecycle/);
    await assert.rejects(() => client.retireAgent("agent_1", 40), /too old for durable agent lifecycle/);
    await assert.rejects(() => client.purgeAgent("agent_1", 40), /too old for durable agent lifecycle/);
    assert.equal(wire.requests.some((request) => ["manifest.set_desired_state", "supervisor.retire_agent", "supervisor.purge_agent"].includes(request.method)), false);
  } finally { await closeServer(wire.server, env.socketPath); if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; await env.cleanup(); }
});

test("runtime recovery sends exact daemon authority and returns the durable replacement state", async () => {
  const env = await fixture(); const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 40);
  wire.entries.push({
    ...wireEntryWithCausalProjection(),
    id: "agent_dead",
    observed_state: "failed",
    condition: "coordination_blocked",
    provider_ref: {
      work_attempt_id: "attempt_1",
      provider_continuation_id: "session_dead",
      provider_connection: null,
      execution_generation_id: "execution_1",
    },
    workplace_liveness: { state: "unknown", observed_at: null, detail: null },
    native_liveness: { state: "terminal", observed_at: null, detail: "Agent app stopped." },
    activity: [],
  });
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, readyStatusTtlMs: 0, spawnDaemon: () => { throw new Error("healthy daemon must be reused"); } });
    const recovered = await client.recoverAgentRuntime("agent_dead");
    assert.equal(recovered.id, "agent_dead");
    assert.equal(recovered.observedState, "starting");
    assert.equal(recovered.providerContinuationId, null);
    assert.deepEqual(wire.requests.find((request) => request.method === "supervisor.recover_agent_runtime")?.params, {
      entry_id: "agent_dead",
      daemon_generation: 40,
    });
    for (const mode of ["reconnect", "resume", "fresh"] as const) {
      await client.recoverAgentRuntime("agent_dead", { mode, operationId: `operation-${mode}`, roomId: "room_1",
        executionGenerationId: "execution_1", runtimeGenerationId: "runtime_1" });
      assert.deepEqual(wire.requests.filter(request => request.method === "supervisor.recover_agent_runtime").at(-1)?.params, {
        entry_id: "agent_dead", daemon_generation: 40, mode, operation_id: `operation-${mode}`,
        room_id: "room_1", execution_generation_id: "execution_1", runtime_generation_id: "runtime_1",
      });
    }
    wire.runtimeRecoveryCapability.v2 = false;
    const requestsBefore = wire.requests.filter(request => request.method === "supervisor.recover_agent_runtime").length;
    await assert.rejects(() => client.recoverAgentRuntime("agent_dead", { mode: "fresh", operationId: "too-old", roomId: "room_1",
      executionGenerationId: "execution_1", runtimeGenerationId: "runtime_1" }), /Update the background service/);
    assert.equal(wire.requests.filter(request => request.method === "supervisor.recover_agent_runtime").length, requestsBefore);
    await assert.rejects(() => client.recoverAgentRuntime(" agent_dead"), /exact/);
  } finally { await closeServer(wire.server, env.socketPath); if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; await env.cleanup(); }
});

test("retirement RPC preserves exact worker-session and uncertain-mint grant revocation modes", async () => {
  const env = await fixture(); const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 40);
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, spawnDaemon: () => { throw new Error("healthy daemon must be reused"); } });
    assert.deepEqual(await client.retireAgent("agent_exact", 40), {
      outcome: "revocation_required", revocationKind: "worker_session", agentSessionId: "session_exact",
    });
    assert.deepEqual(await client.retireAgent("agent_grant_only", 40), {
      outcome: "revocation_required", revocationKind: "grant_only",
    });
    assert.deepEqual(await client.retireAgent("agent_exact", 40, "session_exact"), { outcome: "retired" });
    assert.deepEqual(await client.retireAgent("agent_grant_only", 40, null, true), { outcome: "retired" });
    assert.deepEqual(wire.requests.filter((request) => request.method === "supervisor.retire_agent").map((request) => request.params), [
      { entry_id: "agent_exact", daemon_generation: 40, revoked_agent_session_id: null, grant_revoked_without_worker_session: false },
      { entry_id: "agent_grant_only", daemon_generation: 40, revoked_agent_session_id: null, grant_revoked_without_worker_session: false },
      { entry_id: "agent_exact", daemon_generation: 40, revoked_agent_session_id: "session_exact", grant_revoked_without_worker_session: false },
      { entry_id: "agent_grant_only", daemon_generation: 40, revoked_agent_session_id: null, grant_revoked_without_worker_session: true },
    ]);
    await assert.rejects(() => client.retireAgent("agent_exact", 40, "session_exact", true), /exact typed coordinates/);
  } finally { await closeServer(wire.server, env.socketPath); if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; await env.cleanup(); }
});

test("retirement completion is not bound to the three-second control-request deadline", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    40,
    undefined,
    SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
    0,
    false,
    true,
    0,
    undefined,
    0,
    45 + PIPE_ALLOWANCE_MS,
  );
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      requestTimeoutMs: 15 + PIPE_ALLOWANCE_MS,
      spawnDaemon: () => { throw new Error("healthy daemon must be reused"); },
    });
    assert.deepEqual(await client.retireAgent("agent_exact", 40), {
      outcome: "revocation_required", revocationKind: "worker_session", agentSessionId: "session_exact",
    });
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("async RPC methods bound socket acknowledgement to requestTimeoutMs and surface failed/uncertain watch outcomes", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 40);
  wire.entries.push({ ...wireEntryWithCausalProjection(), id: "agent_dead", observed_state: "failed", condition: "coordination_blocked", workplace_liveness: { state: "unknown", observed_at: null, detail: null }, native_liveness: { state: "terminal", observed_at: null, detail: null }, activity: [] });
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root,
      socketPath: env.socketPath,
      peerProofPath: env.peerProofPath,
      daemonScriptPath,
      requestTimeoutMs: 35 + PIPE_ALLOWANCE_MS,
      readyStatusTtlMs: 60_000,
      spawnDaemon: () => { throw new Error("healthy daemon must be reused"); },
    });
    // Prime ready status first before stalling async ACK frames.
    await client.ensureRunning();

    // Every converted async RPC uses the short default socket timeout (no 30s/45s/60s/unlimited blocking wait).
    for (const method of [
      "supervisor.apply_agent_configuration",
      "supervisor.recover_agent_runtime",
      "supervisor.bootstrap_room_ingress",
      "supervisor.install_host_grant",
      "supervisor.retire_agent",
    ] as const) {
      wire.stallAsyncAck.clear();
      wire.stallAsyncAck.add(method);
      const startedAt = Date.now();
      let callPromise: Promise<unknown>;
      if (method === "supervisor.apply_agent_configuration") {
        callPromise = client.applyAgentConfiguration({ entryId: "agent_dead", daemonGeneration: 40, expectedConfigurationRevision: 2 });
      } else if (method === "supervisor.recover_agent_runtime") {
        callPromise = client.recoverAgentRuntime("agent_dead");
      } else if (method === "supervisor.bootstrap_room_ingress") {
        callPromise = client.bootstrapRoomIngress("agent_dead", 40);
      } else if (method === "supervisor.install_host_grant") {
        callPromise = client.installHostGrant({
          entryId: "agent_dead", roomId: "room_1", agentKey: "owner/agent", grantId: "g1", supervisorGrant: "secret",
          grantGeneration: 1, daemonGeneration: 40, hostId: "h1", installationId: "i1", ownerAccountId: null, scopeKey: null,
          expiresAt: "2099-01-01T00:00:00.000Z", apiUrl: "https://letagents.example",
        });
      } else {
        callPromise = client.retireAgent("agent_dead", 40);
      }
      await assert.rejects(callPromise, (error: unknown) =>
        error instanceof SupervisorDaemonRequestTimeoutError && error.message.includes(method));
      assert.ok(Date.now() - startedAt < 1_000 + PIPE_ALLOWANCE_MS, `${method} stalled ACK must time out at requestTimeoutMs`);
    }

    wire.stallAsyncAck.clear();
    // Terminal failed and uncertain outcomes delivered over manifest.watch_state reject with exact error text.
    wire.asyncEffectOverride.value = { state: "failed", error: "provider rejected configuration restart" };
    await assert.rejects(
      () => client.applyAgentConfiguration({ entryId: "agent_dead", daemonGeneration: 40, expectedConfigurationRevision: 2 }),
      /provider rejected configuration restart/,
    );
    wire.asyncEffectOverride.value = { state: "uncertain", error: "Daemon stopped or handed off while this operation was in flight." };
    await assert.rejects(
      () => client.retireAgent("agent_dead", 40),
      /Daemon stopped or handed off/,
    );
    wire.asyncEffectOverride.value = null;
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("purge RPC preserves exact worker-session and grant-only acknowledgement modes", async () => {
  const env = await fixture(); const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 40);
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, spawnDaemon: () => { throw new Error("healthy daemon must be reused"); } });
    assert.deepEqual(await client.purgeAgent("agent_exact", 40), {
      outcome: "revocation_required",
      operationId: "purge:agent_exact",
      revocationKind: "worker_session",
      agentSessionId: "session_exact",
    });
    assert.deepEqual(await client.purgeAgent("agent_grant_only", 40), {
      outcome: "revocation_required",
      operationId: "purge:agent_grant_only",
      revocationKind: "grant_only",
    });
    assert.deepEqual(await client.purgeAgent("agent_exact", 40, "session_exact", false, true), {
      outcome: "purged",
      purgedWorkAttemptId: "attempt-cleanup",
    });
    assert.deepEqual(await client.purgeAgent("agent_grant_only", 40, null, true), { outcome: "purged" });
    const purgeRequests = wire.requests.filter((request) => request.method === "supervisor.purge_agent");
    assert.deepEqual(purgeRequests.map((request) => request.params), [
      { entry_id: "agent_exact", daemon_generation: 40, revoked_agent_session_id: null, grant_revoked_without_worker_session: false },
      { entry_id: "agent_grant_only", daemon_generation: 40, revoked_agent_session_id: null, grant_revoked_without_worker_session: false },
      { entry_id: "agent_exact", daemon_generation: 40, revoked_agent_session_id: "session_exact", grant_revoked_without_worker_session: false },
      { entry_id: "agent_grant_only", daemon_generation: 40, revoked_agent_session_id: null, grant_revoked_without_worker_session: true },
    ]);
    await assert.rejects(() => client.purgeAgent("agent_exact", 40, "session_exact", true), /exact typed coordinates/);
  } finally { await closeServer(wire.server, env.socketPath); if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; await env.cleanup(); }
});

test("production create durably proves no mint, grant-only purge survives restart, and its identity tombstone is permanent", async () => {
  const env = await fixture();
  const previousPlatformOverride = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  const previousGrantStore = process.env.LETAGENTS_SUPERVISOR_GRANT_STORE_PATH;
  const previousRuntimeFingerprint = process.env.LETAGENTS_SUPERVISOR_RUNTIME_ENVIRONMENT_FINGERPRINT;
  const previousCompatibilityFingerprint = process.env.LETAGENTS_SUPERVISOR_COMPATIBILITY_FINGERPRINT;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  process.env.LETAGENTS_SUPERVISOR_GRANT_STORE_PATH = join(env.root, "supervisor-grants.json");
  process.env.LETAGENTS_SUPERVISOR_RUNTIME_ENVIRONMENT_FINGERPRINT =
    supervisorDaemonSpawnEnvironment().LETAGENTS_SUPERVISOR_RUNTIME_ENVIRONMENT_FINGERPRINT;
  process.env.LETAGENTS_SUPERVISOR_COMPATIBILITY_FINGERPRINT =
    supervisorDaemonSpawnEnvironment().LETAGENTS_SUPERVISOR_COMPATIBILITY_FINGERPRINT;
  const paths = {
    lockPath: join(env.root, "daemon.lock"),
    stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
    manifestPath: join(env.root, "daemon-state.sqlite"),
    auditPath: join(env.root, "audit.jsonl"),
  };
  const daemonModulePath = ["..", "..", "daemon", "main.js"].join("/");
  const { SupervisorDaemon: InProcessSupervisorDaemon } = await import(daemonModulePath) as {
    SupervisorDaemon: new (
      daemonPaths: typeof paths,
      platform: NodeJS.Platform,
    ) => { start(): Promise<void>; stop(): Promise<void> };
  };
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`keychain:${value}`),
    decryptString: (value: Buffer) => value.toString("utf8").replace("keychain:", ""),
  };
  let daemon = new InProcessSupervisorDaemon(paths, "darwin");
  try {
    await daemon.start();
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath, readyStatusTtlMs: 0, // the test restarts the daemon behind the client
      spawnDaemon: () => { throw new Error("the real in-process daemon must be reused"); },
    });
    const createInput = {
      creationRequestId: "production_never_minted",
      roomIdentifier: "room_production_never_minted",
      displayName: "Production never minted",
      providerId: "codex" as const,
      charter: "Remain paused until explicitly activated.",
      repoRootPath: env.root,
    };
    const created = await client.create(createInput);
    assert.equal(created.id, "supervised_production_never_minted");
    const createdDatabase = new DatabaseSync(paths.manifestPath);
    try {
      const mintState = createdDatabase.prepare("SELECT phase,agent_session_id FROM supervised_worker_mint_states WHERE agent_id=?")
        .get(created.id) as { phase: string; agent_session_id: string | null };
      assert.equal(mintState.phase, "never_minted");
      assert.equal(mintState.agent_session_id, null);
    } finally { createdDatabase.close(); }
    assert.equal((await client.setDesiredState(created.id, "stopped")).desiredState, "stopped");

    const agentKey = "owner/production-never-minted";
    await replaceDesktopSupervisorGrantForAgent({
      agentKey,
      metadata: {
        grantId: "grant_production_never_minted",
        hostId: "desktop_host",
        installationId: "installation_production_never_minted",
        allowedRoomIds: [created.roomId],
        allowedAgentKeys: [agentKey],
        generation: 1,
        expiresAt: "2026-08-01T00:00:00.000Z",
      },
      token: "lashg_production_never_minted",
      entryId: created.id,
    }, { storage });

    const generation = (await client.ensureRunning()).generation;
    assert.deepEqual(await client.purgeAgent(created.id, generation), {
      outcome: "revocation_required",
      operationId: `purge:${created.id}`,
      revocationKind: "grant_only",
    });
    const database = new DatabaseSync(paths.manifestPath);
    try {
      const purge = database.prepare("SELECT phase,worker_session_attestation,agent_session_id FROM agent_purge_operations WHERE operation_id=?")
        .get(`purge:${created.id}`) as { phase: string; worker_session_attestation: string; agent_session_id: string | null };
      assert.equal(purge.phase, "revoking_credentials");
      assert.equal(purge.worker_session_attestation, "none");
      assert.equal(purge.agent_session_id, null);
    } finally { database.close(); }

    const requests: string[] = [];
    await revokeDesktopSupervisorGrantForEntryWithoutWorkerSession(created.id, {
      storage,
      apiFetch: (async <T>(requestPath: string) => {
        requests.push(requestPath);
        return {} as T;
      }) as never,
    });
    assert.deepEqual(requests, ["/supervisor-host-grants/grant_production_never_minted"]);
    assert.equal(requests.some((requestPath) => requestPath.includes("/worker-sessions/") || requestPath.endsWith("/end")), false);
    assert.equal(await readDesktopSupervisorGrantForAgent(agentKey, { storage }), null);

    await daemon.stop();
    daemon = new InProcessSupervisorDaemon(paths, "darwin");
    await daemon.start();
    await revokeDesktopSupervisorGrantForEntryWithoutWorkerSession(created.id, {
      storage,
      apiFetch: (async () => { throw new Error("durable grant-only receipt must suppress a repeated remote revoke"); }) as never,
    });
    assert.deepEqual(requests, ["/supervisor-host-grants/grant_production_never_minted"]);
    const restartedGeneration = (await client.ensureRunning()).generation;
    assert.deepEqual(await client.purgeAgent(created.id, restartedGeneration, null, true), { outcome: "purged" });
    await assert.rejects(
      () => client.create(createInput),
      /permanently purged.*new creation request id/,
    );
    const tombstoneDatabase = new DatabaseSync(paths.manifestPath);
    try {
      assert.equal(
        (tombstoneDatabase.prepare("SELECT phase FROM agent_purge_operations WHERE operation_id=?")
          .get(`purge:${created.id}`) as { phase: string }).phase,
        "complete",
      );
      assert.equal(
        Number((tombstoneDatabase.prepare("SELECT COUNT(*) AS count FROM agents WHERE agent_id=?")
          .get(created.id) as { count: number }).count),
        0,
      );
      assert.equal(
        Number((tombstoneDatabase.prepare("SELECT COUNT(*) AS count FROM supervised_worker_mint_states WHERE agent_id=?")
          .get(created.id) as { count: number }).count),
        0,
        "the permanent purge tombstone survives while all per-agent mint state is removed",
      );
    } finally { tombstoneDatabase.close(); }
    const distinct = await client.create({
      ...createInput,
      creationRequestId: "production_new_identity",
      displayName: "Production new identity",
    });
    assert.equal(distinct.id, "supervised_production_new_identity");
  } finally {
    await daemon.stop().catch(() => undefined);
    if (previousPlatformOverride === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previousPlatformOverride;
    if (previousGrantStore === undefined) delete process.env.LETAGENTS_SUPERVISOR_GRANT_STORE_PATH;
    else process.env.LETAGENTS_SUPERVISOR_GRANT_STORE_PATH = previousGrantStore;
    if (previousCompatibilityFingerprint === undefined) delete process.env.LETAGENTS_SUPERVISOR_COMPATIBILITY_FINGERPRINT;
    else process.env.LETAGENTS_SUPERVISOR_COMPATIBILITY_FINGERPRINT = previousCompatibilityFingerprint;
    if (previousRuntimeFingerprint === undefined) delete process.env.LETAGENTS_SUPERVISOR_RUNTIME_ENVIRONMENT_FINGERPRINT;
    else process.env.LETAGENTS_SUPERVISOR_RUNTIME_ENVIRONMENT_FINGERPRINT = previousRuntimeFingerprint;
    await env.cleanup();
  }
});

test("room delivery retry is capability-negotiated and carries the exact current daemon generation", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 37);
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, spawnDaemon: () => { throw new Error("healthy daemon must be reused"); } });
    await client.retryRoomDelivery({
      entryId: "agent_1", roomId: "room_1", sourceMessageId: "msg_1", workAttemptId: "attempt_1",
      executionGenerationId: "execution_1", agentSessionId: "session_1",
    });
    assert.deepEqual(wire.requests.find((request) => request.method === "supervisor.retry_room_delivery")?.params, {
      entry_id: "agent_1", room_id: "room_1", source_message_id: "msg_1", work_attempt_id: "attempt_1",
      execution_generation_id: "execution_1", agent_session_id: "session_1", daemon_generation: 37,
    });
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("host grant install carries renewal ownership and expiry metadata to the exact daemon generation", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 39);
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, spawnDaemon: () => { throw new Error("healthy daemon must be reused"); } });
    assert.equal(await client.installHostGrant({
      entryId: "entry-1", roomId: "room-1", agentKey: "owner/agent", grantId: "grant-1",
      supervisorGrant: "secret-parent", grantGeneration: 4, daemonGeneration: 39,
      hostId: "host-1", installationId: "installation-1", expiresAt: "2026-07-22T12:00:00.000Z",
      ownerAccountId: "account-1", scopeKey: "owner",
    }), "installed");
    assert.deepEqual(wire.requests.find((request) => request.method === "supervisor.install_host_grant")?.params, {
      entry_id: "entry-1", room_id: "room-1", agent_key: "owner/agent", grant_id: "grant-1",
      supervisor_grant: "secret-parent", grant_generation: 4,
      host_id: "host-1", installation_id: "installation-1", owner_account_id: "account-1", scope_key: "owner",
      grant_expires_at: "2026-07-22T12:00:00.000Z",
      api_url: configuredApiUrl, daemon_generation: 39, credential_only: false,
    });
    assert.equal(await client.syncExecutionDelegations("room-1"), "queued");
    assert.deepEqual(wire.requests.find((request) => request.method === "supervisor.sync_execution_delegations")?.params, {
      room_id: "room-1", daemon_generation: 39,
    });
    assert.equal(await client.bootstrapRoomIngress("entry-1", 39, "join the room and say hi"), "bootstrapped");
    assert.deepEqual(wire.requests.find((request) => request.method === "supervisor.bootstrap_room_ingress")?.params, {
      entry_id: "entry-1", daemon_generation: 39, initial_message: "join the room and say hi",
    });
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("Open Model credential handoff is fenced to one daemon generation", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 40);
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      spawnDaemon: () => { throw new Error("healthy daemon must be reused"); },
    });
    assert.equal(await client.installOpenModelCredential({
      entryId: "entry-open",
      apiKey: "provider-secret",
      baseUrl: "https://models.example.test/v1/",
      model: "open-model/test",
      daemonGeneration: 40,
    }), "installed");
    assert.deepEqual(wire.requests.find(
      (request) => request.method === "supervisor.install_open_model_credential",
    )?.params, {
      entry_id: "entry-open",
      api_key: "provider-secret",
      base_url: "https://models.example.test/v1/",
      model: "open-model/test",
      daemon_generation: 40,
    });
    assert.equal(await client.installOpenModelCredential({
      entryId: "entry-open",
      apiKey: "provider-secret",
      baseUrl: "https://models.example.test/v1",
      model: "open-model/test",
      daemonGeneration: 39,
    }), "stale");
    assert.equal(wire.requests.filter(
      (request) => request.method === "supervisor.install_open_model_credential",
    ).length, 1, "a stale caller never sends its provider key to the successor daemon");
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("turn control keeps the client socket alive beyond the generic request timeout", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    3,
    undefined,
    SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
    50,
  );
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      requestTimeoutMs: 20,
      turnControlRequestTimeoutMs: 100,
      spawnDaemon: () => { throw new Error("healthy daemon must be reused"); },
    });
    const result = await client.controlTurn({
      entryId: "entry_exact",
      daemonGeneration: 3,
      roomId: "room_exact",
      workAttemptId: "attempt_exact",
      executionGenerationId: "generation_exact",
      providerContinuationId: "continuation_exact",
      providerTurnId: "turn_exact",
      inboxItemId: "inbox_exact",
      sourceMessageId: "message_exact",
      actionId: "action_exact",
      actionSequence: 1,
      correction: "Use the corrected direction",
    });
    assert.equal(result.actionId, "action_exact");
    assert.deepEqual(result.stages, ["delivered", "interrupting", "applied", "resumed"]);
    const requestCount = wire.requests.length;
    await assert.rejects(() => client.controlTurn({
      entryId: "entry_exact", daemonGeneration: 3, roomId: "room_exact", workAttemptId: "attempt_exact", executionGenerationId: "generation_exact",
      providerContinuationId: "continuation_exact", providerTurnId: "turn_exact", inboxItemId: "inbox_exact", sourceMessageId: "message_exact",
      actionId: "x".repeat(257), actionSequence: 1, correction: null,
    }), /bounded action id/i);
    await assert.rejects(() => client.controlTurn({
      entryId: "entry_exact", daemonGeneration: 3, roomId: "room_exact", workAttemptId: "attempt_exact", executionGenerationId: "generation_exact",
      providerContinuationId: "continuation_exact", providerTurnId: "turn_exact", inboxItemId: "inbox_exact", sourceMessageId: "message_exact",
      actionId: "bad action id", actionSequence: 1, correction: null,
    }), /bounded action id/i);
    assert.equal(wire.requests.length, requestCount, "malformed renderer input is rejected before daemon transport");
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("manifest list allows a cold rich projection beyond the generic control timeout", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    3,
    undefined,
    SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
    0,
    false,
    true,
    50,
  );
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      requestTimeoutMs: 20,
      spawnDaemon: () => { throw new Error("healthy daemon must be reused"); },
    });
    assert.deepEqual(await client.list(), []);
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("Electron client uses a healthy daemon and maps manifest/attempt data", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 3);
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, spawnDaemon: () => { throw new Error("healthy daemon must be reused"); } });
    const status = await client.ensureRunning();
    assert.equal(status.generation, 3);
    const createInput = { creationRequestId: "request_alpha", roomIdentifier: "git-room:github.com:owner/repo", displayName: "Durable Codex", providerId: "codex" as const, charter: "Keep polling.", repoRootPath: "/tmp/work" };
    const created = await client.create(createInput);
    assert.deepEqual([created.desiredState, created.observedState, created.condition], ["running", "absent", "none"]);
    assert.equal(created.deliveryMode, "daemon_inbox");
    assert.equal(created.runtimeGenerationId, null);
    wire.entries[0]!.runtime_generation_id = "opaque-birth";
    assert.equal((await client.list(created.roomId)).find(candidate => candidate.id === created.id)?.runtimeGenerationId, "opaque-birth");
    assert.equal(wire.entries[0]?.last_worker_binding, null, "production creation durably attests that no worker session exists yet");
    const retried = await client.create(createInput);
    assert.equal(retried.id, created.id, "one Start request is idempotent across retries");
    const second = await client.create({ ...createInput, creationRequestId: "request_bravo", displayName: "Second durable Codex" });
    assert.notEqual(second.id, created.id, "a new Start request creates an independent same-provider agent");
    assert.equal(wire.entries.length, 2);
    const activityCanary = "canary-not-a-real-renderer-secret-123456789";
    wire.entries[0]!.activity = [{
      observed_at: "2026-01-01T00:00:01.000Z",
      sequence: 1,
      provider: "claude-code",
      kind: "tool_result",
      method: `tool Authorization: Bearer ${activityCanary}`,
      summary: `LETAGENTS_TOKEN=${activityCanary}`,
      status: "working",
      payload: { output: JSON.stringify({ LETAGENTS_TOKEN: activityCanary }) },
      payload_truncated: false,
      payload_redacted: false,
      durable_payload_ref: null,
    }];
    const rendererSafe = (await client.list(created.roomId)).find((candidate) => candidate.id === created.id)!;
    assert.doesNotMatch(JSON.stringify(rendererSafe.activity), new RegExp(activityCanary));
    assert.equal(rendererSafe.activity[0]?.payloadRedacted, true);
    Object.assign(wire.entries[0], {
      work_attempt_id: "attempt_alpha",
      provider_ref: {
        provider_continuation_id: "continuation_alpha",
        execution_generation_id: "generation_alpha",
        provider_connection: { kind: "codex_app_server", pid: 4242 },
      },
      worker_binding: {
        agent_session_id: "agent_session_rebound",
        work_attempt_id: "attempt_alpha",
        execution_generation_id: "generation_alpha",
        updated_at: "2026-07-15T18:00:00.000Z",
      },
      turn_control: {
        action_id: "action_persisted",
        work_attempt_id: "attempt_alpha",
        execution_generation_id: "generation_alpha",
        status: "completed",
        capability: "native_interrupt",
        interrupted: true,
        resumed: true,
        state: "working",
        stages: ["delivered", "interrupting", "applied", "resumed"],
        error: null,
        recorded_at: "2026-07-15T18:00:01.000Z",
        updated_at: "2026-07-15T18:00:02.000Z",
      },
    });
    const rebound = (await client.list(created.roomId)).find((entry) => entry.id === created.id)!;
    assert.equal(rebound.agentSessionId, "agent_session_rebound");
    assert.equal(rebound.agentSessionBindingState, "active");
    assert.equal(rebound.executionGenerationId, "generation_alpha");
    assert.equal(rebound.providerContinuationId, "continuation_alpha");
    assert.equal(rebound.providerPid, 4242);
    assert.equal(rebound.turnControl?.actionId, "action_persisted");
    assert.deepEqual(rebound.turnControl?.stages, ["delivered", "interrupting", "applied", "resumed"]);
    Object.assign(wire.entries[0], {
      worker_binding: null,
      last_worker_binding: {
        agent_session_id: "agent_session_rebound",
        work_attempt_id: "attempt_alpha",
        execution_generation_id: "generation_alpha",
        updated_at: "2026-07-15T18:00:00.000Z",
      },
    });
    const temporarilyUnbound = (await client.list(created.roomId)).find((entry) => entry.id === created.id)!;
    assert.equal(temporarilyUnbound.agentSessionId, "agent_session_rebound", "identity-only history keeps exact controls routed after live credentials unbind");
    assert.equal(temporarilyUnbound.agentSessionBindingState, "historical", "historical control identity never masquerades as an active room binding");
    assert.equal((await client.setDesiredState(created.id, "running")).desiredState, "running");
    assert.equal(await client.compareAndSetDesiredState(created.id, "paused", "stopped"), null);
    assert.equal((await client.setDesiredState(second.id, "running")).desiredState, "running");
    assert.equal((await client.setDesiredState(created.id, "stopped")).desiredState, "stopped");
    const listed = await client.list(created.roomId);
    assert.equal(listed.find((entry) => entry.id === second.id)?.desiredState, "running", "stopping one same-provider agent does not affect its peer");
    assert.equal((await client.readAttempt(created.id)).workspacePath, null);
    const claude = await client.create({
      roomIdentifier: "git-room:github.com:owner/claude-repo",
      displayName: "Durable Claude",
      providerId: "claude-code",
      charter: "Keep polling.",
      repoRootPath: "/tmp/claude-work",
      launchPolicy: { permissionMode: "acceptEdits", model: "sonnet" },
    });
    assert.equal(claude.deliveryMode, "daemon_inbox");
    assert.deepEqual(
      wire.entries.find((candidate) => candidate.provider === "claude-code")?.provider_launch_policy,
      { permissionMode: "acceptEdits", model: "sonnet" },
    );
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("a supervised launch is saved running unless the caller asks for a paused rental entry", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 3);
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, spawnDaemon: () => { throw new Error("healthy daemon must be reused"); } });
    const input = { creationRequestId: "request_default", roomIdentifier: "git-room:github.com:owner/repo", displayName: "Default Codex", providerId: "codex" as const, charter: "Keep polling.", repoRootPath: "/tmp/work" };
    const normal = await client.create(input);
    assert.equal(normal.desiredState, "running", "a normal launch has no paused claim step");
    const rental = await client.create(
      { ...input, creationRequestId: "request_rental", displayName: "Rental Codex" },
      { desiredState: "paused" },
    );
    assert.equal(rental.desiredState, "paused", "a rental launch waits paused for the rental server to acknowledge it");
    assert.deepEqual(
      wire.requests.filter((request) => request.method === "manifest.put").map((request) => request.params?.entry.desired_state),
      ["running", "paused"],
    );
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("desktop and daemon implementation identities stay in lockstep", async () => {
  const daemonTypes = await readFile(daemonTypesPath, "utf8");
  assert.ok(daemonTypes.includes('from "#daemon-contract/index.js"'));
  assert.match(daemonTypes, /\bDAEMON_IMPLEMENTATION_VERSION\b/);
  assert.doesNotMatch(daemonTypes, /DAEMON_IMPLEMENTATION_VERSION\s*=\s*"/);
  assert.equal(SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION, DAEMON_IMPLEMENTATION_VERSION);
});

test("desktop dev daemon uses the exact rebuilt repo MCP and packaged launches ignore inherited overrides", () => {
  const sourceRoot = '/tmp/LetAgents source "quoted"';
  const inherited = {
    LETAGENTS_API_URL: "https://letagents.chat",
    LETAGENTS_DEV_MCP_SERVER_ENTRY: "/tmp/unrelated-cwd/stale-cache/server.js",
    LETAGENTS_MCP_DAEMON_EXECUTOR_ENTRY: "/tmp/untrusted/daemon-tool-executor.js",
    LETAGENTS_MCP_DAEMON_EXECUTOR_TREE_SHA256: "untrusted",
    LETAGENTS_MCP_DAEMON_EXECUTOR_UNSEALED_DEV: "1",
  };

  const packaged = supervisorDaemonSpawnEnvironment(inherited, sourceRoot);
  assert.equal(packaged.LETAGENTS_DEV_MCP_SERVER_ENTRY, undefined, "packaged launch keeps the installed MCP fallback");
  assert.notEqual(packaged.LETAGENTS_MCP_DAEMON_EXECUTOR_ENTRY, inherited.LETAGENTS_MCP_DAEMON_EXECUTOR_ENTRY,
    "packaged launch never trusts a caller-selected daemon executor");
  assert.notEqual(packaged.LETAGENTS_MCP_DAEMON_EXECUTOR_TREE_SHA256, inherited.LETAGENTS_MCP_DAEMON_EXECUTOR_TREE_SHA256,
    "daemon handoff fingerprints the Desktop-sealed runtime tree");
  assert.equal(packaged.LETAGENTS_MCP_DAEMON_EXECUTOR_UNSEALED_DEV, undefined,
    "a caller cannot disable the packaged runtime seal");
  assert.equal(packaged.LETAGENTS_API_URL, inherited.LETAGENTS_API_URL, "unrelated auth/runtime environment is preserved");
  assert.equal(
    packaged.LETAGENTS_SUPERVISOR_RUNTIME_ENVIRONMENT_FINGERPRINT,
    supervisorRuntimeEnvironmentFingerprint(packaged),
    "the daemon carries an opaque proof of the executable-selection environment it inherited",
  );

  const development = supervisorDaemonSpawnEnvironment({
    ...inherited,
    LETAGENTS_DESKTOP_DEV_SERVER_URL: "http://127.0.0.1:5174",
  }, sourceRoot);
  assert.equal(
    development.LETAGENTS_DEV_MCP_SERVER_ENTRY,
    join(sourceRoot, "dist", "mcp", "server.js"),
    "dev launch derives the exact repo build instead of trusting inherited cwd or cache state",
  );
  assert.equal(
    development.LETAGENTS_MCP_DAEMON_EXECUTOR_ENTRY,
    join(sourceRoot, "dist", "mcp", "server", "daemon-tool-executor.js"),
    "dev daemon execution uses the same exact rebuilt MCP runtime",
  );
  assert.equal(development.LETAGENTS_MCP_DAEMON_EXECUTOR_UNSEALED_DEV, "1",
    "only the Desktop-derived development runtime is explicitly unsealed");
  assert.equal(development.ELECTRON_RUN_AS_NODE, "1");
});

test("the daemon starts with SIGUSR1 debugging off and still sees its own entry script", { skip: process.platform === "win32" }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "letagents-daemon-arguments-"));
  try {
    const script = join(directory, "entry.mjs");
    await writeFile(script, "console.log(JSON.stringify({ script: process.argv[1], execArgv: process.execArgv }));\nsetInterval(() => {}, 1000);\n");
    const args = supervisorDaemonSpawnArguments(script);
    assert.equal(args.at(-1), script, "the daemon identity check expects the command to end with the script path");
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    try {
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      const [line] = await new Promise<[Buffer]>((resolve, reject) => {
        child.stdout.once("data", (chunk: Buffer) => resolve([chunk]));
        child.once("exit", (code) => reject(new Error(`the entry exited (${code}) before it started: ${stderr}`)));
      });
      assert.deepEqual(JSON.parse(line.toString()), { script, execArgv: ["--disable-sigusr1"] },
        "daemon/main.ts reads process.argv[1] to decide that it is the entry point");
      child.kill("SIGUSR1");
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(child.exitCode, null, "SIGUSR1 does not stop the daemon");
      assert.doesNotMatch(stderr, /Debugger listening/, "SIGUSR1 opens no debugger");
    } finally {
      child.kill("SIGKILL");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the client's own daemon start puts the Node flags before the daemon script", async (t) => {
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  t.after(() => { if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; });
  const env = await fixture();
  try {
    const report = join(env.root, "started.json");
    const script = join(env.root, "entry.mjs");
    await writeFile(script, [
      "import { writeFileSync } from \"node:fs\";",
      `writeFileSync(${JSON.stringify(report)}, JSON.stringify({ script: process.argv[1], execArgv: process.execArgv }));`,
      "process.exit(0);",
      "",
    ].join("\n"));
    // No spawnDaemon option: this runs the client's default start, as the app does.
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath: script });
    const { spawnDaemon } = client as unknown as { spawnDaemon: (scriptPath: string, cwd: string, env: NodeJS.ProcessEnv) => ChildProcess };
    spawnDaemon(script, env.root, { ...process.env });
    let started: unknown = null;
    for (let attempt = 0; attempt < 400 && started === null; attempt += 1) {
      started = await readFile(report, "utf8").then((text) => JSON.parse(text) as unknown, () => null);
      if (started === null) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.deepEqual(started, { script, execArgv: ["--disable-sigusr1"] },
      "the daemon starts without SIGUSR1 debugging and still sees its script as argv[1]");
  } finally {
    await env.cleanup();
  }
});

test("desktop development watches daemon builds and rejects a stale replacement implementation", async () => {
  const desktopPackage = JSON.parse(await readFile(desktopPackagePath, "utf8")) as { scripts?: Record<string, string> };
  assert.match(desktopPackage.scripts?.dev ?? "", /npm:watch:daemon/);
  assert.match(desktopPackage.scripts?.["watch:daemon"] ?? "", /tsconfig\.daemon\.json --watch/);
  const clientSource = await readFile(daemonClientPath, "utf8");
  const healthCheck = clientSource.slice(
    clientSource.indexOf("private async waitForHealthy"),
    clientSource.indexOf("private captureRetiredDaemon"),
  );
  assert.match(healthCheck, /status\.implementationVersion !== SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION/);
  assert.match(healthCheck, /Rebuild the desktop daemon and try again/);
});

test("ordinary reopen preserves a compatible daemon and pending approval across provider environment changes", async (t) => {
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  t.after(() => { if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; });
  const env = await fixture();
  const signer = await loadHostApprovalSigner(join(env.root, "signing-key.sealed"), approvalStorage());
  const { HostApprovalVerifier } = await import(new URL("../../daemon/host-approval-auth.ts", import.meta.url).href);
  const verifier = new HostApprovalVerifier(7, signer.publicKey);
  const candidate = hostApprovalCandidate();
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 7,
    () => assert.fail("passive reopen cannot hand off a compatible daemon"),
    SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION, 0, false, true, 0, "earlier-provider-environment");
  wire.hostApprovals.challenge = () => verifier.challenge();
  let decisions = 0;
  wire.hostApprovals.request = envelope => {
    const authenticated = verifier.verify(envelope); assert.ok(authenticated);
    if (authenticated.operation === "list") return [candidate];
    decisions += 1;
    assert.deepEqual((authenticated.input as HostApprovalDecision).expected, candidate.reference);
    return "resolved";
  };
  const options = { stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, loadApprovalSigner: async () => signer,
    inspectDaemonProcess: () => fakeDaemonProcessIdentity(),
    spawnDaemon: () => { assert.fail("provider environment drift cannot spawn a replacement"); } };
  try {
    const first = new SupervisorDaemonClient(options);
    const before = await first.ensureRunning();
    assert.equal((await first.listHostApprovals("room_1")).approvals[0]?.status, "pending");
    const reopened = new SupervisorDaemonClient(options);
    const after = await reopened.ensureRunning();
    assert.equal(after.pid, before.pid);
    assert.equal(after.generation, before.generation);
    assert.equal(await reopened.isRuntimeEnvironmentCurrent(), false, "setup must report the retained older environment");
    const approval = (await reopened.listHostApprovals("room_1")).approvals[0]!;
    assert.equal(approval.status, "pending");
    await reopened.decideHostApproval({ id: approval.id, decision: "allow_once" });
    assert.equal(decisions, 1);
    assert.ok(wire.requests.every(request => request.method !== "daemon.prepare_handoff"));
  } finally { await closeServer(wire.server, env.socketPath); await env.cleanup(); }
});

test("compatibility distinguishes storage and sealed runtime identity from provider resolution", () => {
  const base = supervisorDaemonSpawnEnvironment();
  const expected = supervisorCompatibilityFingerprint(base);
  for (const key of ["PATH", "CODEX_INSTALL_DIR", "LETAGENTS_CODEX_BIN", "LETAGENTS_CLAUDE_BIN", "LETAGENTS_CLAUDE_CODE_BIN", "LETAGENTS_CURSOR_AGENT_BIN", "LETAGENTS_OPENCODE_BIN"]) {
    const changed = { ...base, [key]: "changed" };
    assert.equal(supervisorCompatibilityFingerprint(changed), expected, key);
    assert.notEqual(supervisorRuntimeEnvironmentFingerprint(changed), supervisorRuntimeEnvironmentFingerprint(base), key);
  }
  for (const key of ["HOME", "LETAGENTS_API_URL", "LETAGENTS_STATE_PATH", "LETAGENTS_LOCAL_CHAT_DB", "LETAGENTS_LOCAL_FILES_DIR", "LETAGENTS_LOCAL_PROFILE_PATH", "LETAGENTS_CHAT_STORAGE_SETTINGS_PATH", "LETAGENTS_MCP_DAEMON_EXECUTOR_ENTRY", "LETAGENTS_MCP_DAEMON_EXECUTOR_TREE_SHA256", "LETAGENTS_MCP_DAEMON_EXECUTOR_UNSEALED_DEV"]) {
    assert.notEqual(supervisorCompatibilityFingerprint({ ...base, [key]: "changed" }), expected, key);
  }
  const defaults = { HOME: "/users/test" };
  // The default paths are built with the platform's separator, so the explicit ones are too.
  const underHome = (name: string) => join(defaults.HOME, ".letagents", name);
  const explicit = {
    ...defaults,
    LETAGENTS_API_URL: " https://letagents.chat ",
    LETAGENTS_STATE_PATH: underHome("mcp-state.json"),
    LETAGENTS_LOCAL_CHAT_DB: underHome("local-chat.sqlite"),
    LETAGENTS_LOCAL_FILES_DIR: underHome("local-files"),
    LETAGENTS_LOCAL_PROFILE_PATH: underHome("local-profile.json"),
    LETAGENTS_CHAT_STORAGE_SETTINGS_PATH: underHome("chat-storage.json"),
  };
  assert.equal(supervisorCompatibilityFingerprint(defaults), supervisorCompatibilityFingerprint(explicit));
  assert.equal(supervisorRuntimeEnvironmentFingerprint(defaults), supervisorRuntimeEnvironmentFingerprint(explicit));
  assert.notEqual(supervisorCompatibilityFingerprint(explicit),
    supervisorCompatibilityFingerprint({ ...explicit, LETAGENTS_STATE_PATH: ` ${explicit.LETAGENTS_STATE_PATH} ` }),
    "MCP reads a nonempty state path verbatim; whitespace is a different state identity");
});

test("explicit environment refresh is idempotent when the service already has the current environment", async (t) => {
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  t.after(() => { if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; });
  const env = await fixture();
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 7);
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath,
      spawnDaemon: () => { assert.fail("current environment must not replace the daemon"); } });
    const refresh = client.restartForEnvironmentRefresh();
    assert.equal(client.restartForEnvironmentRefresh(), refresh);
    assert.equal(client.ensureRunning(), refresh, "ordinary startup joins the explicit refresh");
    assert.equal((await refresh).generation, 7);
    await client.restartForEnvironmentRefresh();
    assert.equal(await client.isRuntimeEnvironmentCurrent(), true);
    assert.ok(wire.requests.every(request => request.method === "daemon.negotiate"));
  } finally { await closeServer(wire.server, env.socketPath); await env.cleanup(); }
});

for (const reason of ["explicit provider refresh", "incompatible runtime", "missing compatibility proof"] as const)
test(`desktop safely replaces a same-version daemon for ${reason}`, async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  const previousInstallDirectory = process.env.CODEX_INSTALL_DIR;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  process.env.CODEX_INSTALL_DIR = "/runtime/captured-before-handoff";
  let oldServer: Server | null = null;
  let replacementServer: Server | null = null;
  let retiredAlive = true;
  let spawns = 0;
  const old = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    61,
    () => {
      process.env.CODEX_INSTALL_DIR = "/runtime/refreshed-during-handoff";
      retiredAlive = false;
      void closeServer(oldServer, env.socketPath);
    },
    SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
    0,
    false,
    true,
    0,
    "stale-provider-runtime-environment",
  );
  oldServer = old.server;
  if (reason !== "explicit provider refresh") {
    old.compatibilityFingerprint.value = reason === "incompatible runtime" ? "other-runtime" : null;
  }
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      inspectDaemonProcess: () => retiredAlive ? fakeDaemonProcessIdentity() : null,
      handoffTimeoutMs: 50,
      spawnDaemon: (_scriptPath, _cwd, spawnEnvironment) => {
        spawns += 1;
        assert.equal(spawnEnvironment.CODEX_INSTALL_DIR, "/runtime/captured-before-handoff");
        const capturedFingerprint = spawnEnvironment.LETAGENTS_SUPERVISOR_RUNTIME_ENVIRONMENT_FINGERPRINT;
        void startWireDaemon(
          env.socketPath,
          SUPERVISOR_DAEMON_PROTOCOL_VERSION,
          62,
          undefined,
          SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
          0,
          false,
          true,
          0,
          capturedFingerprint,
        )
          .then((wire) => { replacementServer = wire.server; });
        return fakeChild();
      },
    });

    const status = await (reason === "explicit provider refresh" ? client.restartForEnvironmentRefresh() : client.ensureRunning());

    assert.equal(spawns, 1);
    assert.equal(status.generation, 62);
    assert.deepEqual(old.requests.slice(0, 2).map((request) => request.method), [
      "daemon.negotiate",
      "daemon.prepare_handoff",
    ]);
  } finally {
    await closeServer(replacementServer, env.socketPath);
    await closeServer(oldServer, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    if (previousInstallDirectory === undefined) delete process.env.CODEX_INSTALL_DIR;
    else process.env.CODEX_INSTALL_DIR = previousInstallDirectory;
    await env.cleanup();
  }
});

test("cross-install daemon that does not retire is never signalled or raced by a replacement", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  let prepared = false;
  let spawns = 0;
  const signals: Array<"SIGTERM" | "SIGKILL"> = [];
  const old = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    81,
    () => { prepared = true; },
    "2.0.101",
  );
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      handoffTimeoutMs: 10,
      processPollIntervalMs: 1,
      inspectDaemonProcess: () => fakeDaemonProcessIdentity({
        command: `${process.execPath} /another/LetAgents.app/dist-daemon/main.js`,
      }),
      signalDaemon: (_pid, signal) => signals.push(signal),
      spawnDaemon: () => { spawns += 1; return fakeChild(); },
    });

    await assert.rejects(client.ensureRunning(), /another installation did not retire/i);
    assert.equal(prepared, true, "the existing LetAgents daemon receives the graceful handoff request");
    assert.equal(spawns, 0, "the replacement never races an owner that retained the socket");
    assert.deepEqual(signals, [], "a daemon at an unexpected path is never force-signalled");
  } finally {
    await closeServer(old.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("vN desktop performs negotiated handoff before spawning vN+1 daemon", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  let oldServer: Server | null = null;
  let replacementServer: Server | null = null;
  let spawns = 0;
  let retiredAlive = true;
  const old = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION - 1, 7, () => {
    retiredAlive = false;
    void closeServer(oldServer, env.socketPath);
  });
  oldServer = old.server;
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      inspectDaemonProcess: () => retiredAlive ? fakeDaemonProcessIdentity() : null,
      handoffTimeoutMs: 50,
      spawnDaemon: () => {
        spawns += 1;
        void startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 8).then((wire) => { replacementServer = wire.server; });
        return fakeChild();
      },
    });
    const status = await client.ensureRunning();
    assert.equal(spawns, 1);
    assert.equal(status.protocolVersion, SUPERVISOR_DAEMON_PROTOCOL_VERSION);
    assert.equal(status.generation, 8);
  } finally {
    await closeServer(replacementServer, env.socketPath);
    await closeServer(oldServer, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("application update handoff retires only the serving daemon and prevents resurrection", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  let server: Server | null = null;
  let replacementServer: Server | null = null;
  let retiredAlive = true;
  let spawns = 0;
  const wire = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    31,
    () => {
      retiredAlive = false;
      void closeServer(server, env.socketPath);
    },
  );
  server = wire.server;
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      inspectDaemonProcess: () => retiredAlive ? fakeDaemonProcessIdentity() : null,
      handoffTimeoutMs: 50,
      spawnDaemon: () => {
        spawns += 1;
        return fakeChild();
      },
    });
    await client.prepareForApplicationUpdate();
    assert.equal(spawns, 0, "application update handoff must not start a replacement from the old app");
    assert.deepEqual(wire.requests.slice(0, 2).map((request) => request.method), [
      "daemon.negotiate",
      "daemon.prepare_handoff",
    ]);
    await assert.rejects(
      client.ensureRunning(),
      /startup is paused while LetAgents installs an application update/,
    );
    const replacement = await startWireDaemon(
      env.socketPath,
      SUPERVISOR_DAEMON_PROTOCOL_VERSION,
      32,
    );
    replacementServer = replacement.server;
    assert.equal((await client.resumeAfterApplicationUpdateFailure()).generation, 32);
    assert.equal(spawns, 0);
  } finally {
    await closeServer(replacementServer, env.socketPath);
    await closeServer(server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("handoff drain is not abandoned at the ordinary control-request deadline", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  let server: Server | null = null;
  let retiredAlive = true;
  const wire = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    35,
    () => {
      retiredAlive = false;
      void closeServer(server, env.socketPath);
    },
    SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
    0,
    false,
    true,
    0,
    undefined,
    40 + PIPE_ALLOWANCE_MS,
  );
  server = wire.server;
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      requestTimeoutMs: 5 + PIPE_ALLOWANCE_MS,
      handoffTimeoutMs: 100 + PIPE_ALLOWANCE_MS,
      processPollIntervalMs: 1,
      inspectDaemonProcess: () => retiredAlive ? fakeDaemonProcessIdentity() : null,
      spawnDaemon: () => { throw new Error("application update must not spawn a replacement"); },
    });
    const startedAt = Date.now();
    await client.prepareForApplicationUpdate();
    assert.ok(Date.now() - startedAt >= 35, "handoff waits beyond the injected ordinary request deadline");
    assert.deepEqual(wire.requests.slice(0, 2).map((request) => request.method), [
      "daemon.negotiate",
      "daemon.prepare_handoff",
    ]);
  } finally {
    await closeServer(server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("application update proceeds when no supervisor daemon owns the socket", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  let spawns = 0;
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      spawnDaemon: () => {
        spawns += 1;
        return fakeChild();
      },
    });
    await client.prepareForApplicationUpdate();
    assert.equal(spawns, 0, "an absent daemon leaves nothing for the old app to hand off or restart");
    await assert.rejects(
      client.ensureRunning(),
      /startup is paused while LetAgents installs an application update/,
    );
  } finally {
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("desktop replaces the pre-avatar implementation and accepts only the new exact implementation", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  let oldServer: Server | null = null;
  let replacementServer: Server | null = null;
  let handoffPrepared = false;
  let retiredAlive = true;
  let spawnedCwd: string | null = null;
  const stableCwd = join(env.root, "stable-daemon-cwd");
  const old = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    11,
    () => {
      handoffPrepared = true;
      retiredAlive = false;
      void closeServer(oldServer, env.socketPath);
    },
    // The daemon of the build before the adapters moved. It loads each adapter
    // from dist-electron/main/agents at the first use of a provider, and those
    // files are gone after an update at the same install path. So this app
    // must replace it, and that needs a different implementation version.
    "2.0.284-modern.1",
  );
  oldServer = old.server;
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      daemonWorkingDirectory: stableCwd,
      inspectDaemonProcess: () => retiredAlive ? fakeDaemonProcessIdentity() : null,
      handoffTimeoutMs: 50,
      spawnDaemon: (_scriptPath, cwd) => {
        spawnedCwd = cwd;
        void startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 12)
          .then((wire) => { replacementServer = wire.server; });
        return fakeChild();
      },
    });
    const status = await client.ensureRunning();
    assert.equal(handoffPrepared, true, "implementation mismatch must prepare the running generation for handoff");
    assert.equal(status.generation, 12);
    assert.equal(status.protocolVersion, DAEMON_PROTOCOL_VERSION);
    assert.equal(status.implementationVersion, SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION);
    assert.equal(status.implementationVersion, DAEMON_IMPLEMENTATION_VERSION);
    assert.equal(spawnedCwd, stableCwd);
    assert.equal((await stat(stableCwd)).isDirectory(), true);
  } finally {
    await closeServer(replacementServer, env.socketPath);
    await closeServer(oldServer, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("desktop safely terminates a wedged negotiated daemon while preserving provider work", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  let oldServer: Server | null = null;
  let replacementServer: Server | null = null;
  let terminatedPid: number | null = null;
  let retiredAlive = true;
  const provider = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const old = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    21,
    undefined,
    "2.0.6-wedged",
  );
  oldServer = old.server;
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      handoffTimeoutMs: 50,
      terminateTimeoutMs: 50,
      killTimeoutMs: 25,
      processPollIntervalMs: 1,
      inspectDaemonProcess: () => retiredAlive ? fakeDaemonProcessIdentity() : null,
      terminateDaemon: (pid) => {
        terminatedPid = pid;
        retiredAlive = false;
        void closeServer(oldServer, env.socketPath);
      },
      spawnDaemon: () => {
        void startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 22)
          .then((wire) => { replacementServer = wire.server; });
        return fakeChild();
      },
    });
    const status = await client.ensureRunning();
    assert.equal(terminatedPid, 77, "only the re-negotiated exact daemon PID is terminated");
    assert.equal(status.generation, 22);
    assert.doesNotThrow(() => process.kill(provider.pid!, 0), "daemon recovery does not kill detached provider work");
  } finally {
    await closeServer(replacementServer, env.socketPath);
    await closeServer(oldServer, env.socketPath);
    provider.kill("SIGKILL");
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("acknowledged but unresponsive socket still enters exact-PID bounded enforcement", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  let oldServer: Server | null = null;
  let replacementServer: Server | null = null;
  let retiredAlive = true;
  const signals: Array<"SIGTERM" | "SIGKILL"> = [];
  const old = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    31,
    undefined,
    "2.0.25",
    0,
    true,
  );
  oldServer = old.server;
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      handoffTimeoutMs: 0,
      terminateTimeoutMs: 100,
      killTimeoutMs: 25,
      processPollIntervalMs: 1,
      requestTimeoutMs: 10 + PIPE_ALLOWANCE_MS,
      inspectDaemonProcess: () => retiredAlive ? fakeDaemonProcessIdentity() : null,
      signalDaemon: (pid, signal) => {
        assert.equal(pid, 77);
        signals.push(signal);
        if (signal === "SIGTERM") {
          void closeServer(oldServer, env.socketPath).then(() => { retiredAlive = false; });
        }
      },
      spawnDaemon: () => {
        void startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 32)
          .then((wire) => { replacementServer = wire.server; });
        return fakeChild();
      },
    });
    const status = await client.ensureRunning();
    assert.deepEqual(signals, ["SIGTERM"], "the verified predecessor is retired even when its socket stops answering");
    assert.equal(status.generation, 32);
  } finally {
    await closeServer(replacementServer, env.socketPath);
    await closeServer(oldServer, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("a retired daemon the Windows helper reports unkillable is still observed, and its exit continues the handoff", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  let oldServer: Server | null = null;
  let replacementServer: Server | null = null;
  let retiredAlive = true;
  const signals: Array<"SIGTERM" | "SIGKILL"> = [];
  const old = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    31,
    undefined,
    "2.0.25",
    0,
    true,
  );
  oldServer = old.server;
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      handoffTimeoutMs: 0,
      terminateTimeoutMs: 100,
      killTimeoutMs: 25,
      processPollIntervalMs: 1,
      requestTimeoutMs: 10 + PIPE_ALLOWANCE_MS,
      inspectDaemonProcess: () => retiredAlive ? fakeDaemonProcessIdentity() : null,
      signalDaemon: (pid, signal) => {
        assert.equal(pid, 77);
        signals.push(signal);
        if (signal === "SIGTERM") {
          // Ended, but not exited within the helper's wait; it exits a moment later.
          void closeServer(oldServer, env.socketPath).then(() => { retiredAlive = false; });
          throw Object.assign(new Error("not exited within the helper's wait"), { code: "EUNKILLABLE" });
        }
      },
      spawnDaemon: () => {
        void startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 32)
          .then((wire) => { replacementServer = wire.server; });
        return fakeChild();
      },
    });
    const status = await client.ensureRunning();
    assert.deepEqual(signals, ["SIGTERM"], "EUNKILLABLE is a delivered signal: the bounded observation saw the exit");
    assert.equal(status.generation, 32);
  } finally {
    await closeServer(replacementServer, env.socketPath);
    await closeServer(oldServer, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("live socket plus unverifiable PID leaves the existing daemon serving", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  let prepared = false;
  let spawns = 0;
  const signals: NodeJS.Signals[] = [];
  const old = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    51,
    () => { prepared = true; },
    "2.0.25",
  );
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      handoffTimeoutMs: 10,
      processPollIntervalMs: 1,
      inspectDaemonProcess: () => prepared ? undefined : fakeDaemonProcessIdentity(),
      signalDaemon: (_pid, signal) => signals.push(signal),
      spawnDaemon: () => { spawns += 1; return fakeChild(); },
    });
    await assert.rejects(client.ensureRunning(), /still owns its socket.*unverifiable/i);
    assert.equal(spawns, 0, "a competing daemon is not spawned while authority is still live");
    assert.deepEqual(signals, [], "an unverifiable PID is never signalled");
    assert.equal(old.server.listening, true, "the existing daemon remains available after the aborted upgrade");
  } finally {
    await closeServer(old.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("free socket plus unverifiable PID proceeds with a loud diagnostic", async () => {
  const result = await runReleasedSocketHandoffScenario({ inspectAfterPrepare: () => undefined });
  assert.equal(result.status.generation, 42);
  assert.deepEqual(result.signals, []);
  assert.equal(result.diagnostics.some((entry) => entry.outcome === "unverifiable" && entry.authorityReleased), true);
});

test("packaged desktop accepts a graceful handoff from a daemon launched by another installation", async () => {
  const result = await runReleasedSocketHandoffScenario({
    initialIdentity: fakeDaemonProcessIdentity({ command: `${process.execPath} /another/LetAgents.app/dist-daemon/main.js` }),
    inspectAfterPrepare: () => null,
  });
  assert.equal(result.status.generation, 42);
  assert.deepEqual(result.signals, [], "a cross-install daemon retires itself and is never signalled");
});

test("daemon signal guard refuses PID reuse before TERM", async () => {
  const result = await runReleasedSocketHandoffScenario({
    inspectAfterPrepare: () => fakeDaemonProcessIdentity({ kernelStartTime: OS_BIRTH.second }),
  });
  assert.deepEqual(result.signals, []);
  assert.equal(result.diagnostics.some((entry) => entry.outcome === "changed" && /PID reuse/.test(entry.detail)), true);
});

test("daemon signal guard re-verifies PID reuse immediately before KILL", async () => {
  let postTermInspections = 0;
  const result = await runReleasedSocketHandoffScenario({
    inspectAfterPrepare: ({ signals }) => {
      if (signals.length === 0) return fakeDaemonProcessIdentity();
      postTermInspections += 1;
      if (postTermInspections === 1) return fakeDaemonProcessIdentity();
      return fakeDaemonProcessIdentity({ kernelStartTime: OS_BIRTH.second });
    },
  });
  assert.deepEqual(result.signals, ["SIGTERM"], "SIGKILL is withheld after the PID birth identity changes");
  assert.equal(result.diagnostics.some((entry) => entry.outcome === "changed"), true);
});

test("daemon signal guard refuses a changed command", async () => {
  const result = await runReleasedSocketHandoffScenario({
    inspectAfterPrepare: () => fakeDaemonProcessIdentity({ command: `${process.execPath} /tmp/not-the-daemon.js` }),
  });
  assert.deepEqual(result.signals, []);
  assert.equal(result.diagnostics.some((entry) => entry.outcome === "changed" && /command changed/.test(entry.detail)), true);
});

test("zombie after SIGKILL does not block replacement after authority release", async () => {
  const result = await runReleasedSocketHandoffScenario({
    inspectAfterPrepare: ({ signals }) => signals.at(-1) === "SIGKILL"
      ? fakeDaemonProcessIdentity({ state: "zombie" })
      : fakeDaemonProcessIdentity(),
  });
  assert.deepEqual(result.signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(result.status.generation, 42);
  assert.equal(result.diagnostics.some((entry) => entry.outcome === "zombie_after_sigkill"), true);
});

test("non-zombie SIGKILL survivor is diagnosed but cannot retain transferred authority", async () => {
  const result = await runReleasedSocketHandoffScenario({ inspectAfterPrepare: () => fakeDaemonProcessIdentity() });
  assert.deepEqual(result.signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(result.status.generation, 42);
  assert.equal(result.diagnostics.some((entry) => entry.outcome === "non_zombie_survived_sigkill"), true);
});

test("replacement cannot report healthy without acquiring a newer singleton generation", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  let oldServer: Server | null = null;
  let replacementServer: Server | null = null;
  let retiredAlive = true;
  const old = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    61,
    () => { void closeServer(oldServer, env.socketPath).then(() => { retiredAlive = false; }); },
    "2.0.25",
  );
  oldServer = old.server;
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      handoffTimeoutMs: 10,
      startTimeoutMs: 200,
      processPollIntervalMs: 1,
      inspectDaemonProcess: () => retiredAlive ? fakeDaemonProcessIdentity() : null,
      spawnDaemon: () => {
        void startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 61)
          .then((wire) => { replacementServer = wire.server; });
        return fakeChild();
      },
    });
    await assert.rejects(client.ensureRunning(), /did not acquire a newer singleton generation/i);
    await assert.rejects(client.ensureRunning(), /did not acquire a newer singleton generation/i,
      "retry must retain the original launch's generation fence");
  } finally {
    await closeServer(replacementServer, env.socketPath);
    await closeServer(oldServer, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("every daemon termination signal is identity-guarded and positive-PID only", async () => {
  const clientFiles = (await readdir(daemonClientDirectory)).filter((name) => name.endsWith(".ts")).sort();
  const allSource = (await Promise.all(clientFiles.map((name) => readFile(join(daemonClientDirectory, name), "utf8")))).join("\n");
  const signalCalls = [...allSource.matchAll(/this\.signalDaemon\(([^;]+)\);/g)].map((match) => match[1]);
  assert.deepEqual(signalCalls, ["retired.pid, signal, retired.kernelStartTime"], "all injected daemon signalling is centralized in the guarded helper");
  const source = await readFile(daemonClientPath, "utf8");
  const helper = source.slice(
    source.indexOf("private guardedSignalRetiredDaemon"),
    source.indexOf("private async waitForRetiredProcessChange"),
  );
  assert.match(helper, /observeRetiredDaemon\(retired\)/);
  assert.match(helper, /retired\.pid <= 1/);
  assert.doesNotMatch(helper, /-retired\.pid|process\.kill\(-/);
});

for (const takeover of [false, true]) test(`provider-aware ${takeover ? "startup takeover" : "application update"} keeps approvals available and honors deferred handoff`, { timeout: 10_000 }, async (t) => {
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  t.after(() => { if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; });
  const env = await fixture();
  const signer = await loadHostApprovalSigner(join(env.root, "signing-key.sealed"), approvalStorage());
  const { HostApprovalVerifier } = await import(new URL("../../daemon/host-approval-auth.ts", import.meta.url).href);
  const verifier = new HostApprovalVerifier(7, signer.publicKey);
  const candidate = hostApprovalCandidate();
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 7,
    undefined, takeover ? "older-implementation" : SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION);
  let entered!: () => void;
  const draining = new Promise<void>(resolve => { entered = resolve; });
  let defer!: () => void;
  const timeout = new Promise<void>(resolve => { defer = resolve; });
  wire.handoff.prepare = async () => { entered(); await timeout; throw new Error("Update deferred: current work has not completed."); };
  wire.hostApprovals.challenge = () => verifier.challenge();
  let decisions = 0;
  wire.hostApprovals.request = envelope => {
    const authenticated = verifier.verify(envelope); assert.ok(authenticated);
    if (authenticated.operation === "list") return [candidate];
    assert.equal(authenticated.operation, "decide");
    decisions += 1;
    return "resolved";
  };
  const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath,
    loadApprovalSigner: async () => signer, inspectDaemonProcess: () => fakeDaemonProcessIdentity(),
    signalDaemon: () => assert.fail("deferred handoff must not signal the daemon"),
    spawnDaemon: () => { throw new Error("deferred handoff must not spawn a replacement"); } });
  try {
    if (!takeover) await client.ensureRunning();
    const observation = (client as unknown as { attachedDaemonObservation: unknown }).attachedDaemonObservation;
    let releaseStartup!: () => void;
    const startup = new Promise<void>(resolve => { releaseStartup = resolve; });
    const updating = assert.rejects(takeover ? client.ensureRunning(startup) : client.prepareForApplicationUpdate(), /Update deferred/);
    const reading = client.listHostApprovals("room_1");
    releaseStartup();
    await draining;
    const snapshot = await reading;
    assert.equal(snapshot.available, true);
    assert.equal(snapshot.approvals[0]?.status, "pending");
    await client.decideHostApproval({ id: snapshot.approvals[0]!.id, decision: "allow_once" });
    assert.equal(decisions, 1);
    if (!takeover) assert.equal((client as unknown as { attachedDaemonObservation: unknown }).attachedDaemonObservation, observation,
      "live observation remains attached while the current provider finishes");
    defer();
    await updating;
    assert.equal((await client.listHostApprovals("room_1")).available, true);
    assert.equal(wire.requests.filter(request => request.method === "daemon.prepare_handoff").length, 1);
    if (!takeover) assert.equal((await client.ensureRunning()).generation, 7, "deferral restores the original daemon's admission");
  } finally { defer(); await closeServer(wire.server, env.socketPath); await env.cleanup(); }
});

for (const scenario of ["refused", "unresponsive", "pending_handoff"] as const) test(`force maintenance restart handles ${scenario} without replay or duplicate spawn`, async (t) => {
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  t.after(() => { if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; });
  const env = await fixture(); const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 19);
  let dead = false; const signals: string[] = [];
  const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath,
    inspectDaemonProcess: () => dead ? null : fakeDaemonProcessIdentity(),
    signalDaemon: (pid, signal) => { assert.equal(pid, 77); signals.push(signal);
      void closeServer(wire.server, env.socketPath).then(() => { dead = true; }); },
    spawnDaemon: () => { throw new Error("force-stop must relaunch Electron, not spawn under old producers"); },
    requestTimeoutMs: 30 + PIPE_ALLOWANCE_MS, terminateTimeoutMs: 100, killTimeoutMs: 100, processPollIntervalMs: 1 });
  try {
    await client.connectIfRunning();
    if (scenario === "refused") {
      wire.handoff.prepare = async () => { throw new Error("custody retired"); };
      await assert.rejects(client.prepareForApplicationUpdate(), /custody retired/);
    }
    let old: Promise<unknown> | undefined;
    if (scenario === "pending_handoff") {
      wire.handoff.prepare = () => new Promise(() => {});
      old = client.prepareForApplicationUpdate(); void old.catch(() => undefined);
      while (!wire.requests.some(r => r.method === "daemon.prepare_handoff")) await new Promise(r => setTimeout(r, 1));
    }
    if (scenario === "unresponsive") wire.maintenance.unresponsive = true;
    const one = client.stopForMaintenance(); const two = client.stopForMaintenance(); assert.equal(one, two);
    await assert.rejects(client.ensureRunning(), /maintenance/);
    await one; if (old) await assert.rejects(old, /maintenance/);
    assert.deepEqual(signals, ["SIGTERM"]);
    assert.ok(await readDaemonMaintenance(daemonMaintenancePath(env.root)));
    assert.equal(wire.requests.filter(r => r.method === "daemon.prepare_handoff").length, scenario === "unresponsive" ? 0 : 1);
  } finally { if (!dead) await closeServer(wire.server, env.socketPath); await env.cleanup(); }
});

test("force maintenance resume requires the exact held service and preserves a mismatched hold", async (t) => {
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  t.after(() => { if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; });
  const env = await fixture(); const hold = await createDaemonMaintenance(daemonMaintenancePath(env.root));
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 20);
  const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath,
    inspectDaemonProcess: () => fakeDaemonProcessIdentity(), signalDaemon: () => assert.fail("must not signal for resume"),
    spawnDaemon: () => assert.fail("must not spawn for resume") });
  try {
    assert.deepEqual(await client.getMaintenanceStatus(), { held: true, ready: false });
    await assert.rejects(client.stopForMaintenance(true), /Force restart/);
    assert.deepEqual(await readDaemonMaintenance(daemonMaintenancePath(env.root)), hold);
    assert.equal(wire.requests.some(r => r.method === "daemon.prepare_handoff"), false);
  } finally { await closeServer(wire.server, env.socketPath); await env.cleanup(); }
});

test("force maintenance held service suppresses ordinary generation wakes and resumes only after exit", async (t) => {
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  t.after(() => { if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; });
  const env = await fixture(); const hold = await createDaemonMaintenance(daemonMaintenancePath(env.root));
  let dead = false; let generationWakes = 0;
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 20,
    () => { void closeServer(wire.server, env.socketPath).then(() => { dead = true; }); });
  wire.maintenance.id = hold.id;
  const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath,
    inspectDaemonProcess: () => dead ? null : fakeDaemonProcessIdentity(),
    signalDaemon: () => assert.fail("held service shutdown must not signal"), terminateTimeoutMs: 100,
    spawnDaemon: () => assert.fail("held service is already running") });
  client.onGeneration(() => { generationWakes++; });
  try {
    assert.equal((await client.ensureRunning()).maintenanceHoldId, hold.id);
    await Promise.resolve(); assert.equal(generationWakes, 0);
    assert.deepEqual(await client.getMaintenanceStatus(), { held: true, ready: true });
    await client.stopForMaintenance(true);
    assert.equal(dead, true); assert.equal(await readDaemonMaintenance(daemonMaintenancePath(env.root)), null);
    await assert.rejects(client.ensureRunning(), /maintenance/, "old Electron stays fenced until relaunch");
  } finally { if (!dead) await closeServer(wire.server, env.socketPath); await env.cleanup(); }
});

for (const transient of ["unverifiable", "changed"] as const) {
  test(`maintenance resume waits through ${transient} identity until confirmed absence`, async () => {
    const env = await fixture();
    const hold = await createDaemonMaintenance(daemonMaintenancePath(env.root));
    const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 20);
    wire.maintenance.id = hold.id;
    let prepared = false; let dead = false; let observations = 0;
    let closing: Promise<void> | undefined;
    wire.handoff.prepare = async () => { prepared = true; };
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath,
      inspectDaemonProcess: () => {
        if (!prepared) return fakeDaemonProcessIdentity();
        if (dead) return null;
        observations++;
        if (observations === 2) closing = closeServer(wire.server, env.socketPath).then(() => { dead = true; });
        return transient === "unverifiable" ? undefined : { ...fakeDaemonProcessIdentity(), command: "exiting" };
      },
      signalDaemon: () => assert.fail("resume cannot signal any process"),
      spawnDaemon: () => assert.fail("resume cannot start a replacement"),
      terminateTimeoutMs: 1_000, processPollIntervalMs: 5 });
    try {
      await client.stopForMaintenance(true);
      assert.ok(observations >= 2, "transient identity loss must not end the wait");
      assert.equal(dead, true);
      assert.equal(await readDaemonMaintenance(daemonMaintenancePath(env.root)), null);
      assert.ok(wire.requests.every(r => ["daemon.negotiate", "daemon.prepare_handoff"].includes(r.method)));
    } finally { if (closing) await closing; else await closeServer(wire.server, env.socketPath); await env.cleanup(); }
  });
}

for (const outcome of ["live", "unverifiable", "changed", "match-after-loss", "zombie-after-loss", "socket-owned"] as const) {
  test(`maintenance resume keeps its hold when exit proof is ${outcome}`, async () => {
    const env = await fixture();
    const hold = await createDaemonMaintenance(daemonMaintenancePath(env.root));
    const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 20);
    wire.maintenance.id = hold.id;
    let prepared = false; let observations = 0;
    wire.handoff.prepare = async () => { prepared = true; };
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath,
      inspectDaemonProcess: () => {
        if (!prepared) return fakeDaemonProcessIdentity();
        observations++;
        if (outcome === "socket-owned") return null;
        if (outcome === "unverifiable" || (outcome.endsWith("after-loss") && observations === 1)) return undefined;
        if (outcome === "changed") return { ...fakeDaemonProcessIdentity(), command: "different" };
        if (outcome === "zombie-after-loss") return { ...fakeDaemonProcessIdentity(), state: "zombie" };
        return fakeDaemonProcessIdentity();
      },
      signalDaemon: () => assert.fail("uncertain resume cannot signal any process"),
      spawnDaemon: () => assert.fail("uncertain resume cannot start a replacement"),
      terminateTimeoutMs: 60, processPollIntervalMs: 5 });
    try {
      await assert.rejects(client.stopForMaintenance(true), /maintenance service has not stopped/);
      assert.equal((await readDaemonMaintenance(daemonMaintenancePath(env.root)))?.id, hold.id);
      assert.ok(wire.requests.every(r => ["daemon.negotiate", "daemon.prepare_handoff"].includes(r.method)));
    } finally { await closeServer(wire.server, env.socketPath); await env.cleanup(); }
  });
}
