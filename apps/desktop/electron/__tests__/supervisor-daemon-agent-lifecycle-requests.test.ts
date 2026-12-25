import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
  SUPERVISOR_DAEMON_PROTOCOL_VERSION,
  SupervisorDaemonClient,
  supervisorDaemonSpawnEnvironment,
} from "../main/supervisor-daemon.js";
import { SupervisorDaemonRequestTimeoutError } from "../main/supervisor-daemon/errors.js";
import {
  readDesktopSupervisorGrantForAgent,
  replaceDesktopSupervisorGrantForAgent,
  revokeDesktopSupervisorGrantForEntryWithoutWorkerSession,
} from "../main/supervisor-grant.js";
import { apiUrl as configuredApiUrl } from "#provider-runtime/paths.js";
import { PIPE_ALLOWANCE_MS } from "./platform.js";
import {
  daemonScriptPath,
  wireEntryWithCausalProjection,
  fixture,
  startWireDaemon,
  closeServer,
} from "./supervisor-daemon.fixture.js";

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
