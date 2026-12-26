import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import type { Server } from "node:net";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import test from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { protectOwnerPrivate } from "../../../../shared/owner-private-fs.mjs";
import {
  SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
  SUPERVISOR_DAEMON_PROTOCOL_VERSION,
  SupervisorDaemonClient,
} from "../main/supervisor-daemon.js";
import { createStateRecoveryKey, prepareSupervisorState } from "../main/supervisor-state-recovery.js";
import { loadHostApprovalSigner } from "../main/host-approval-auth.js";
import { PIPE_ALLOWANCE_MS } from "./platform.js";
import {
  daemonScriptPath,
  approvalStorage,
  fixture,
  fakeDaemonProcessIdentity,
  startWireDaemon,
  closeServer,
} from "./supervisor-daemon.fixture.js";

test("current-schema child privately enrolls host approval verifier before readiness; unavailable signing is nonfatal", async () => {
  const env = await fixture(); const signer = await loadHostApprovalSigner(join(env.root, "signing-key.sealed"), approvalStorage());
  const keyModule = new URL("../../daemon/state-recovery-key.ts", import.meta.url).href;
  const verifierModule = new URL("../../daemon/host-approval-auth.ts", import.meta.url).href;
  const schemaModule = new URL("../../daemon/daemon-state-database.ts", import.meta.url).href;
  try {
    for (const mode of ["available", "locked", "unresponsive"] as const) {
      const available = mode === "available";
      const script = `
        import assert from 'node:assert/strict';
        import { DatabaseSync } from 'node:sqlite';
        import { requestHostApprovalVerifier, withProtectedStateUpgrade, reportStateRecoveryReady } from ${JSON.stringify(keyModule)};
        import { HostApprovalVerifier } from ${JSON.stringify(verifierModule)};
        import { DaemonStateSchema } from ${JSON.stringify(schemaModule)};
        const path = ${JSON.stringify(join(env.root, "current.sqlite"))};
        const database = new DatabaseSync(path); new DaemonStateSchema().createSchema(database); database.close();
        const publicKey = await requestHostApprovalVerifier();
        const verifier = new HostApprovalVerifier(9, publicKey);
        assert.equal(Boolean(verifier.challenge()), ${available});
        if (${available}) {
          const response = new Promise(resolve => process.once('message', resolve));
          process.send({ type: 'host_approval_test_challenge', challenge: verifier.challenge() });
          assert.deepEqual(verifier.verify(await response), { operation: 'decide', input: { requestId: 1 } });
        }
        await withProtectedStateUpgrade(path, async () => {}, {
          getBackupKey: async () => { throw Error('current schema must not request backup key'); },
          onPrepared: reportStateRecoveryReady,
        });
        assert.equal(process.connected, false);
      `;
      const child = spawn(process.execPath, ["--conditions=letagents-source", "--import", "tsx", "--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      let output = ""; child.stdout!.on("data", data => { output += data; }); child.stderr!.on("data", data => { output += data; });
      const exit = new Promise<number | null>(resolve => child.once("exit", resolve));
      child.on("message", (message: unknown) => {
        const value = message as { type?: string; challenge?: Parameters<typeof signer.sign>[0] };
        if (value.type === "host_approval_test_challenge") child.send(signer.sign(value.challenge!, "decide", { requestId: 1 }));
      });
      let requests = 0;
      await prepareSupervisorState(child, () => { throw new Error("unexpected backup request"); }, 30_000, async () => {
        requests += 1;
        if (mode === "unresponsive") return new Promise<string>(() => {});
        if (!available) throw new Error("private-keychain-exception");
        return signer.publicKey;
      });
      assert.equal(await exit, 0, output); assert.equal(requests, 1);
      assert.equal(output.includes("private-keychain-exception"), false);
      for (const event of ["error", "disconnect"]) assert.equal(child.listenerCount(event), 0);
    }
  } finally { await env.cleanup(); }
});

test("recovery keys require functioning OS storage and reject plaintext backend", () => {
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`sealed:${value}`),
    decryptString: (value: Buffer) => value.toString().slice(7),
  };
  const material = createStateRecoveryKey(storage);
  assert.equal(material.key.length, 32);
  assert.equal(storage.decryptString(Buffer.from(material.sealedKey, "base64")), material.key.toString("base64"));
  material.key.fill(0);
  assert.throws(() => createStateRecoveryKey({ ...storage, isEncryptionAvailable: () => false }), /OS-backed/);
  assert.throws(() => createStateRecoveryKey({ ...storage, getSelectedStorageBackend: () => "basic_text" }), /OS-backed/);
  assert.throws(() => createStateRecoveryKey({ ...storage, decryptString: () => "different" }), /could not protect/);
  assert.throws(() => createStateRecoveryKey({ ...storage, encryptString: () => { throw new Error("sensitive provider message"); } }), (error: unknown) => {
    assert.equal((error as Error).message.includes("sensitive"), false);
    return true;
  });
});

test("readiness without a verifier request does not touch recovery storage; bootstrap listeners are removed", async () => {
  const child = new EventEmitter() as ChildProcess;
  child.send = (() => true) as ChildProcess["send"];
  const prepared = prepareSupervisorState(child, () => { throw new Error("Keychain must not be touched"); });
  child.emit("message", { type: "state_recovery_ready" });
  await prepared;
  for (const event of ["message", "error", "exit", "disconnect"]) assert.equal(child.listenerCount(event), 0);
});

test("secure bootstrap key is one-shot and parent disconnect fails closed", async () => {
  const child = new EventEmitter() as ChildProcess;
  Object.defineProperty(child, "connected", { value: true });
  const sent: unknown[] = [];
  child.send = ((message: unknown, callback: (error: Error | null) => void) => { sent.push(message); callback(null); return true; }) as ChildProcess["send"];
  const key = Buffer.alloc(32, 12);
  const prepared = prepareSupervisorState(child, () => ({ key, sealedKey: "sealed" }));
  const request = { type: "state_recovery_key_request", id: "00000000-0000-4000-8000-000000000000" };
  child.emit("message", request);
  child.emit("message", request);
  assert.equal(sent.length, 1);
  assert.equal(key.equals(Buffer.alloc(32)), true, "parent clears the raw key after handoff");
  child.emit("disconnect");
  await assert.rejects(prepared, /could not prepare/);
});

test("secure-storage failure reaches bootstrap caller without leaking original exception", async () => {
  const child = new EventEmitter() as ChildProcess;
  Object.defineProperty(child, "connected", { value: true });
  const sent: Array<Record<string, unknown>> = [];
  child.send = ((message: Record<string, unknown>, callback: () => void) => { sent.push(message); callback(); return true; }) as ChildProcess["send"];
  const prepared = prepareSupervisorState(child, () => { throw new Error("private material"); });
  child.emit("message", { type: "state_recovery_key_request", id: "00000000-0000-4000-8000-000000000000" });
  assert.equal(sent[0]?.error, "secure_storage_unavailable");
  assert.equal(JSON.stringify(sent).includes("private material"), false);
  // No acknowledgement from the child is needed to unblock the caller.
  await assert.rejects(prepared, /Unlock it/);
});

test("a caller deadline keeps serving the original child's late one-time key request", async () => {
  const child = new EventEmitter() as ChildProcess;
  Object.defineProperty(child, "connected", { value: true });
  const replies: Array<{ type: string }> = [];
  child.send = ((message: { type: string }, callback: () => void) => {
    replies.push(message); callback(); return true;
  }) as ChildProcess["send"];
  child.kill = () => { assert.fail("a caller deadline cannot terminate migration"); };
  const key = Buffer.alloc(32, 3);
  const prepared = prepareSupervisorState(child, () => ({ key, sealedKey: "sealed" }), 5);
  await assert.rejects(prepared, /may still be preparing.*has not been cancelled/);
  const request = { type: "state_recovery_key_request", id: "00000000-0000-4000-8000-000000000000" };
  child.emit("message", request);
  child.emit("message", request);
  assert.deepEqual(replies.map(reply => reply.type), ["state_recovery_key"]);
  assert.ok(key.equals(Buffer.alloc(32)));
  child.emit("message", { type: "state_recovery_ready" });
  for (const event of ["message", "error", "exit", "disconnect"]) assert.equal(child.listenerCount(event), 0);
});

test("a silent bootstrap retains child ownership across caller timeouts until later readiness", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  let server: Server | null = null;
  let spawns = 0;
  let spawned!: () => void;
  const didSpawn = new Promise<void>((resolve) => { spawned = resolve; });
  const child = new EventEmitter() as ChildProcess;
  child.send = (() => true) as ChildProcess["send"];
  child.kill = () => { assert.fail("slow preparation must continue under its singleton"); };
  const client = new SupervisorDaemonClient({
    stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, statePreparationWaitMs: 25, startTimeoutMs: 25,
    spawnDaemon: () => { spawns++; spawned(); return child; },
    signalDaemon: () => { assert.fail("slow preparation must not be signalled"); },
  });
  try {
    const start = client.ensureRunning();
    const startCheck = assert.rejects(start, /has not confirmed database preparation/);
    await didSpawn;
    const updateCheck = assert.rejects(client.prepareForApplicationUpdate(), /has not confirmed database preparation/);
    await Promise.all([startCheck, updateCheck]);
    await assert.rejects(client.isRuntimeEnvironmentCurrent(), /not confirmed database preparation/);
    // IPC disconnection is not process exit. Retrying before the socket opens
    // must not launch a contender or let an update bypass the live child.
    child.emit("disconnect");
    const retry = client.ensureRunning();
    assert.equal(client.ensureRunning(), retry, "concurrent callers share one bounded readiness wait");
    await assert.rejects(retry, /Timed out waiting|has not confirmed database preparation/);
    assert.equal(spawns, 1, "caller timeout must not release ownership of a living child");
    await assert.rejects(client.prepareForApplicationUpdate(), /Timed out waiting/);
    // Simulate the original child's slow migration finishing after the UI wait.
    const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 42);
    server = wire.server;
    child.emit("message", { type: "state_recovery_ready" });
    assert.equal((await client.ensureRunning()).generation, 42);
    assert.equal(spawns, 1, "retry attaches to the original now-ready daemon");
  } finally {
    await closeServer(server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("application update waits for post-database recovery beyond the old socket startup deadline", { timeout: 15_000 }, async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  let server: Server | null = null;
  let spawns = 0;
  let retiredAlive = true;
  let spawned!: () => void;
  const didSpawn = new Promise<void>((resolve) => { spawned = resolve; });
  const child = new EventEmitter() as ChildProcess;
  child.send = (() => true) as ChildProcess["send"];
  const client = new SupervisorDaemonClient({
    stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath,
    spawnDaemon: () => { spawns++; spawned(); return child; },
    inspectDaemonProcess: () => retiredAlive ? fakeDaemonProcessIdentity() : null,
    signalDaemon: () => { assert.fail("slow recovery must finish without signalling the daemon"); },
  });
  const start = client.ensureRunning();
  void start.catch(() => undefined);
  let update: Promise<void> | undefined;
  try {
    await didSpawn;
    // Database preparation finishes before interrupted-work recovery opens the
    // socket. The update must wait for that recovery, then retire this child.
    child.emit("message", { type: "state_recovery_ready" });
    child.emit("disconnect");
    update = client.prepareForApplicationUpdate();
    void update.catch(() => undefined);
    await assert.rejects(client.ensureRunning(), /startup is paused/);
    await new Promise(resolve => setTimeout(resolve, 9_000));
    const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 42, () => {
      retiredAlive = false;
      void closeServer(server, env.socketPath);
    });
    server = wire.server;
    assert.equal((await start).generation, 42);
    await update;
    assert.equal(spawns, 1, "one child completes recovery and is handed off without a replacement");
    assert.equal(retiredAlive, false, "installation waits for the serving daemon to retire");
    assert.equal(wire.requests.filter(request => request.method === "daemon.prepare_handoff").length, 1);
    await assert.rejects(client.ensureRunning(), /startup is paused/);
  } finally {
    await Promise.allSettled([start, update]);
    await closeServer(server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("socket readiness timeout preserves the original child and releases it only on exit", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  let server: Server | null = null;
  const children: ChildProcess[] = [];
  const client = new SupervisorDaemonClient({
    stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, startTimeoutMs: 25, readyStatusTtlMs: 0, // this test checks every negotiation
    spawnDaemon: () => {
      const child = new EventEmitter() as ChildProcess;
      children.push(child);
      return child;
    },
    signalDaemon: () => { assert.fail("readiness timeout must not signal a daemon"); },
  });
  try {
    await assert.rejects(client.ensureRunning(), /Timed out waiting/);
    await assert.rejects(client.ensureRunning(), /Timed out waiting/);
    assert.equal(children.length, 1, "socket delay is not permission to spawn another child");
    children[0]!.emit("exit", 1, null);
    await assert.rejects(client.ensureRunning(), /Timed out waiting/);
    assert.equal(children.length, 2, "an exited startup child permits one replacement");
    // A late event from the predecessor cannot release its replacement.
    children[0]!.emit("error", new Error("late predecessor error"));
    await assert.rejects(client.ensureRunning(), /Timed out waiting/);
    assert.equal(children.length, 2);
    const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 42);
    server = wire.server;
    assert.equal((await client.ensureRunning()).generation, 42);
    assert.equal(children.length, 2);
    await closeServer(server, env.socketPath);
    server = null;
    await assert.rejects(client.ensureRunning(), { code: /^(?:ENOENT|ECONNREFUSED)$/ });
    await assert.rejects(client.prepareForApplicationUpdate(), { code: /^(?:ENOENT|ECONNREFUSED)$/ });
    assert.equal(children.length, 2, "losing a ready child's socket still does not prove process exit");
  } finally {
    await closeServer(server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("a ready daemon answers repeated ensureRunning calls from a short cache that failures and expiry clear", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 51);
  const negotiations = () => wire.requests.filter(request => request.method === "daemon.negotiate").length;
  const spawnDaemon = () => { throw new Error("healthy daemon must be reused"); };
  let wireOpen = true;
  try {
    const uncached = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, readyStatusTtlMs: 0, spawnDaemon });
    for (let index = 0; index < 10; index += 1) await uncached.ensureRunning();
    const before = negotiations();
    console.log(`item4 per 10 ensureRunning calls: negotiations before cache=${before}`);
    assert.equal(before, 10);

    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, readyStatusTtlMs: 200, spawnDaemon });
    const first = await client.ensureRunning();
    const afterFirst = negotiations();
    for (let index = 0; index < 9; index += 1) assert.equal((await client.ensureRunning()).generation, first.generation);
    console.log(`item4 per 10 ensureRunning calls: negotiations with cache=${negotiations() - afterFirst + 1}`);
    assert.equal(negotiations(), afterFirst, "nine calls inside the window cost no negotiation");

    await new Promise(resolve => setTimeout(resolve, 250));
    await client.ensureRunning();
    assert.equal(negotiations(), afterFirst + 1, "an expired entry negotiates again");

    await closeServer(wire.server, env.socketPath);
    wireOpen = false;
    await assert.rejects(client.list(), { code: /^(?:ENOENT|ECONNREFUSED)$/ }, "the lost connection reaches the caller");
    await assert.rejects(client.ensureRunning(), /healthy daemon must be reused/, "the failure cleared the cached ready status");
  } finally {
    if (wireOpen) await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("a stale-generation answer or a capability rejection clears the cached ready status, even with no connection error", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const spawnDaemon = () => { throw new Error("healthy daemon must be reused"); };
  let wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 61);
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, readyStatusTtlMs: 60_000, spawnDaemon });
    assert.equal((await client.ensureRunning()).generation, 61);
    // Another party replaces the daemon. Each request opens a new socket, so no connection error is raised.
    await closeServer(wire.server, env.socketPath);
    wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 62);
    assert.equal((await client.ensureRunning()).generation, 61, "the cache still answers");
    assert.equal(await client.bootstrapRoomIngress("entry-1", 62), "stale", "the caller sees the generation mismatch");
    assert.equal((await client.ensureRunning()).generation, 62, "and the mismatch cleared the cache");

    // Capability rejection from a cached status of an older daemon.
    await closeServer(wire.server, env.socketPath);
    wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 63, undefined, undefined, 0, false, false);
    const old = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, readyStatusTtlMs: 60_000, spawnDaemon });
    assert.equal((await old.ensureRunning()).capabilities.agentLifecycle, false);
    await closeServer(wire.server, env.socketPath);
    wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 64);
    await assert.rejects(old.setDesiredState("entry-1", "paused"), /too old/);
    const refreshed = await old.ensureRunning();
    assert.equal(refreshed.capabilities.agentLifecycle, true, "the rejection cleared the cache");
    assert.equal(refreshed.generation, 64);
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("an error reply from the daemon clears the cached ready status", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const spawnDaemon = () => { throw new Error("healthy daemon must be reused"); };
  let wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 71);
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, readyStatusTtlMs: 60_000, spawnDaemon });
    assert.equal((await client.ensureRunning()).generation, 71);
    await closeServer(wire.server, env.socketPath);
    wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 72);
    assert.equal((await client.ensureRunning()).generation, 71, "the cache answers until something fails");
    // This wire daemon answers the method with an error reply, as the real one does for a generation fence.
    await assert.rejects(client.setDisplayName("entry-1", "Renamed"), /unsupported/);
    assert.equal((await client.ensureRunning()).generation, 72, "the error reply cleared the cache");
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("a failed spawn without a PID releases startup ownership for a later retry", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  let spawns = 0;
  const client = new SupervisorDaemonClient({
    stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, startTimeoutMs: 25,
    spawnDaemon: () => {
      spawns += 1;
      const child = new EventEmitter() as ChildProcess;
      queueMicrotask(() => child.emit("error", new Error("spawn ENOENT")));
      return child;
    },
  });
  try {
    await assert.rejects(client.ensureRunning(), /Timed out waiting/);
    await assert.rejects(client.ensureRunning(), /Timed out waiting/);
    assert.equal(spawns, 2);
  } finally {
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("real child requests its recovery key over private IPC and disconnects after preparation", async () => {
  const keyModule = new URL("../../daemon/state-recovery-key.ts", import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { requestStateRecoveryKey, reportStateRecoveryReady } from ${JSON.stringify(keyModule)};
    const material = await requestStateRecoveryKey();
    assert.equal(material.key.length, 32);
    assert.equal(material.sealedKey, 'test-sealed-key');
    material.key.fill(0);
    await reportStateRecoveryReady();
    assert.equal(process.connected, false);
  `;
  const child = spawn(process.execPath, ["--conditions=letagents-source", "--import", "tsx", "--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  child.stdout!.on("data", (data) => { output += data; });
  child.stderr!.on("data", (data) => { output += data; });
  const exit = new Promise<number | null>((resolve) => child.once("exit", resolve));
  await prepareSupervisorState(child, () => ({ key: Buffer.alloc(32, 17), sealedKey: "test-sealed-key" }));
  assert.equal(await exit, 0, output);
  assert.equal(output.includes("test-sealed-key"), false);
});

test("real supervisor moves aside a legacy database intact and boots cleanly on schema v1 before socket admission", async () => {
  const env = await fixture();
  const statePath = join(env.root, "daemon-state.sqlite");
  // Source-run contract test across the separately compiled Electron/daemon roots.
  const schemaModule = await import(new URL("../../daemon/daemon-state-database.ts", import.meta.url).href);
  const database = new DatabaseSync(statePath);
  database.exec(`
    PRAGMA application_id = 0;
    PRAGMA user_version = 52;
    CREATE TABLE legacy_canary (note TEXT NOT NULL);
    INSERT INTO legacy_canary VALUES ('preserved-before-clean-v1');
  `);
  database.close();
  await protectOwnerPrivate(statePath, "file", { force: true });
  const mainModule = new URL("../../daemon/main.ts", import.meta.url).href;
  const keyModule = new URL("../../daemon/state-recovery-key.ts", import.meta.url).href;
  const script = `
    import { SupervisorDaemon } from ${JSON.stringify(mainModule)};
    import { reportStateRecoveryReady } from ${JSON.stringify(keyModule)};
    const daemon = new SupervisorDaemon(${JSON.stringify({
      manifestPath: statePath, stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      lockPath: join(env.root, "daemon.lock"), auditPath: join(env.root, "audit.jsonl"),
    })}, 'darwin');
    try { await daemon.start({ onPrepared: reportStateRecoveryReady }); }
    finally { await daemon.stop(); }
  `;
  let child: ChildProcess | undefined;
  try {
    child = spawn(process.execPath, ["--conditions=letagents-source", "--import", "tsx", "--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let output = "";
    child.stdout!.on("data", (data) => { output += data; });
    child.stderr!.on("data", (data) => { output += data; });
    const exited = new Promise<number | null>((resolve) => child!.once("exit", resolve));
    let keyRequests = 0;
    try {
      await prepareSupervisorState(child, () => {
        keyRequests++;
        return { key: Buffer.alloc(32, 17), sealedKey: "test-sealed-key" };
      });
    } catch (error) {
      await exited;
      assert.fail(`${String(error)}\n${output}`);
    }
    assert.equal(await exited, 0, output);
    assert.equal(keyRequests, 0, "legacy move-aside preserves the original file directly without an encrypted upgrade snapshot");
    const current = new DatabaseSync(statePath, { readOnly: true });
    try {
      assert.equal(current.prepare("PRAGMA application_id").get()!.application_id, schemaModule.DAEMON_STATE_APPLICATION_ID);
      assert.equal(current.prepare("PRAGMA user_version").get()!.user_version, schemaModule.DAEMON_STATE_USER_VERSION);
      assert.equal(Number(current.prepare("SELECT COUNT(*) AS count FROM agents").get()!.count), 0);
    } finally { current.close(); }
    const legacyFiles = (await readdir(env.root)).filter((name) => /^daemon-state\.sqlite\.legacy-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-\d+)?$/.test(name));
    assert.equal(legacyFiles.length, 1);
    const archived = new DatabaseSync(join(env.root, legacyFiles[0]!), { readOnly: true });
    try {
      assert.equal(archived.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
      assert.equal(archived.prepare("PRAGMA user_version").get()!.user_version, 52);
      assert.equal(archived.prepare("SELECT note FROM legacy_canary").get()!.note, "preserved-before-clean-v1");
    } finally { archived.close(); }
    assert.equal(output.includes("test-sealed-key"), false);
  } finally {
    if (child?.exitCode === null) child.kill();
    await env.cleanup();
  }
});

test("startup retries only a timed-out negotiation and validates the fresh daemon response", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 23);
  wire.negotiation.delayMs = 60;
  const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, requestTimeoutMs: 20,
    spawnDaemon: () => assert.fail("a slow existing daemon must never permit another spawn") });
  try {
    const status = await client.ensureRunning();
    assert.equal(status.generation, 23);
    assert.equal(status.implementationVersion, SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION);
    assert.deepEqual(wire.requests.map(request => request.method), ["daemon.negotiate", "daemon.negotiate"]);
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("a daemon error that resembles a negotiation timeout is not retried", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 23);
  wire.negotiation.error = "Supervisor daemon request timed out: daemon.negotiate";
  const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath,
    spawnDaemon: () => assert.fail("an unsuccessful negotiation is not permission to spawn") });
  try {
    await assert.rejects(client.ensureRunning(), /request timed out: daemon.negotiate/);
    assert.deepEqual(wire.requests.map(request => request.method), ["daemon.negotiate"]);
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("startup gives up after one bounded negotiation retry without spawning or mutating", { timeout: 18_000 }, async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 23);
  wire.maintenance.unresponsive = true;
  const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, requestTimeoutMs: 20 + PIPE_ALLOWANCE_MS,
    spawnDaemon: () => assert.fail("timeout cannot authorize another spawn") });
  try {
    await assert.rejects(client.ensureRunning(), /request timed out: daemon.negotiate/);
    assert.deepEqual(wire.requests.map(request => request.method), ["daemon.negotiate", "daemon.negotiate"]);
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});
