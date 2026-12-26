import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { Server } from "node:net";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import test from "node:test";
import type { ChildProcess } from "node:child_process";
import { SUPERVISOR_DAEMON_PROTOCOL_VERSION, SupervisorDaemonClient } from "../main/supervisor-daemon.js";
import type { SupervisorDaemonLifecycleOptions } from "../main/supervisor-daemon/types.js";
import {
  daemonScriptPath,
  fixture,
  fakeDaemonProcessIdentity,
  startWireDaemon,
  closeServer,
} from "./supervisor-daemon.fixture.js";

test("desktop records the exact exit of a spawned daemon", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const lifecycleLogPath = join(env.root, "daemon-lifecycle.jsonl");
  let wireServer: Server | null = null;
  const child = new EventEmitter() as ChildProcess;
  Object.defineProperty(child, "pid", { value: 77 });
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      lifecycleLogPath,
      respawn: { enabled: false }, // this test records the exit itself
      spawnDaemon: () => {
        void startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 24)
          .then((started) => { wireServer = started.server; });
        return child;
      },
    });
    assert.equal((await client.ensureRunning()).generation, 24);
    assert.equal((await client.ensureRunning()).generation, 24);
    child.emit("exit", null, "SIGKILL");
    await closeServer(wireServer, env.socketPath);
    wireServer = null;
    assert.equal(await client.connectIfRunning(), null);

    const deadline = Date.now() + 1_000;
    let recorded = "";
    while (Date.now() < deadline) {
      recorded = await readFile(lifecycleLogPath, "utf8").catch(() => "");
      if (recorded.includes('"event":"daemon_exited"')) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.match(recorded, /"event":"daemon_spawned"/);
    assert.match(recorded, /"event":"daemon_exited"/);
    assert.match(recorded, /"pid":77/);
    assert.match(recorded, /"signal":"SIGKILL"/);
    assert.doesNotMatch(recorded, /"event":"daemon_disappeared"/);
  } finally {
    await closeServer(wireServer, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("a passive relaunched desktop records when its negotiated daemon abruptly disappears", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const lifecycleLogPath = join(env.root, "daemon-lifecycle.jsonl");
  let wire: Awaited<ReturnType<typeof startWireDaemon>> | null = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 25);
  let inspected: ReturnType<typeof fakeDaemonProcessIdentity> | null = fakeDaemonProcessIdentity();
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      lifecycleLogPath,
      respawn: { enabled: false }, // this test records the loss itself
      inspectDaemonProcess: () => inspected,
      spawnDaemon: () => { throw new Error("an existing daemon must not be replaced"); },
    });
    assert.equal((await client.connectIfRunning())?.generation, 25);
    inspected = null;
    await closeServer(wire.server, env.socketPath);
    wire = null;
    assert.equal(await client.connectIfRunning(), null);

    const deadline = Date.now() + 1_000;
    let recorded = "";
    while (Date.now() < deadline) {
      recorded = await readFile(lifecycleLogPath, "utf8").catch(() => "");
      if (recorded.includes('"event":"daemon_disappeared"')) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.match(recorded, /"event":"daemon_disappeared"/);
    assert.match(recorded, /"pid":77/);
    assert.match(recorded, /"generation":25/);
  } finally {
    await closeServer(wire?.server ?? null, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

/** A scripted daemon: each spawn is a fake child that serves a wire daemon on the shared socket. */
async function respawnHarness(options: { respawn?: SupervisorDaemonLifecycleOptions["respawn"]; onPrepare?: () => void } = {}) {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const lifecycleLogPath = join(env.root, "daemon-lifecycle.jsonl");
  const harness = {
    env, lifecycleLogPath,
    servers: [] as Server[],
    /** Wire daemons still starting: teardown must close them too, or a listening socket keeps the process alive. */
    starting: [] as Array<Promise<unknown>>,
    children: [] as ChildProcess[],
    spawnTimes: [] as number[],
    serve: true,
    alive: true,
    childExit: (index: number) => { harness.alive = false; void closeServer(harness.servers[index] ?? null, env.socketPath); harness.children[index]!.emit("exit", null, "SIGKILL"); },
    client: null as unknown as SupervisorDaemonClient,
    cleanup: async () => {
      harness.client.stopAutoRespawn();
      await Promise.allSettled(harness.starting);
      await Promise.allSettled([(harness.client as unknown as { ensureOperation: Promise<unknown> | null }).ensureOperation]);
      for (const server of harness.servers) await closeServer(server, env.socketPath);
      if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
      else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
      await env.cleanup();
    },
  };
  harness.client = new SupervisorDaemonClient({
    stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, lifecycleLogPath,
    respawn: options.respawn,
    inspectDaemonProcess: () => harness.alive ? fakeDaemonProcessIdentity() : null,
    spawnDaemon: () => {
      const child = new EventEmitter() as ChildProcess;
      Object.defineProperty(child, "pid", { value: 900 + harness.children.length });
      harness.children.push(child);
      harness.spawnTimes.push(Date.now());
      if (harness.serve) {
        harness.starting.push(startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 10 + harness.children.length, options.onPrepare)
          .then((started) => { harness.servers.push(started.server); }));
      }
      return child;
    },
  });
  return harness;
}

async function until(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return condition();
}

test("an unexpected exit of the ready daemon respawns it promptly", async () => {
  const h = await respawnHarness();
  try {
    await h.client.ensureRunning();
    assert.equal(h.children.length, 1);
    const exitedAt = Date.now();
    h.childExit(0);
    assert.ok(await until(() => h.children.length === 2, 1_500), "the daemon starts again without any caller");
    assert.ok(h.spawnTimes[1]! - exitedAt < 1_000, "the new daemon starts within one second");
    const recorded = await readFile(h.lifecycleLogPath, "utf8");
    assert.match(recorded, /"event":"daemon_respawn_scheduled"/);
  } finally { await h.cleanup(); }
});

test("an intentional exit during handoff, and an app quit, never respawn the daemon", async () => {
  let exit: () => void = () => undefined;
  const h = await respawnHarness({ onPrepare: () => exit() });
  try {
    await h.client.ensureRunning();
    exit = () => h.childExit(0);
    await h.client.prepareForApplicationUpdate();
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(h.children.length, 1, "a drained daemon is replaced by the next version, not by this client");
  } finally { await h.cleanup(); }

  const quit = await respawnHarness();
  try {
    await quit.client.ensureRunning();
    quit.client.stopAutoRespawn();
    quit.childExit(0);
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(quit.children.length, 1, "no daemon starts after the app began to quit");
  } finally { await quit.cleanup(); }
});

test("a crash loop backs off and then stops respawning", async () => {
  const h = await respawnHarness({ respawn: { baseDelayMs: 40, maxDelayMs: 160, maxQuickFailures: 3, stableMs: 60_000 } });
  try {
    await h.client.ensureRunning();
    h.childExit(0);
    assert.ok(await until(() => h.children.length === 2 && h.servers.length === 2, 1_500));
    await h.client.ensureRunning(); // a respawned daemon counts as a crash only once it served
    h.childExit(1);
    assert.ok(await until(() => h.children.length === 3 && h.servers.length === 3, 1_500));
    await h.client.ensureRunning(); // a respawned daemon counts as a crash only once it served
    h.childExit(2);
    assert.ok(await until(() => h.children.length === 4 && h.servers.length === 4, 1_500));
    await h.client.ensureRunning(); // a respawned daemon counts as a crash only once it served
    // Delays double: 40, 80, 160 ms between each exit and the next spawn.
    h.childExit(3);
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(h.children.length, 4, "after the failure limit no further daemon starts");
    const recorded = await readFile(h.lifecycleLogPath, "utf8");
    assert.match(recorded, /"event":"daemon_respawn_gave_up"/);
    assert.equal((recorded.match(/"event":"daemon_respawn_scheduled"/g) ?? []).length, 3);
    assert.match(recorded, /Restarting the service in 40 ms/);
    assert.match(recorded, /Restarting the service in 80 ms/);
    assert.match(recorded, /Restarting the service in 160 ms/);
  } finally { await h.cleanup(); }
});

test("an attached daemon that dies unexpectedly is respawned; an intentional retire is not", async () => {
  for (const intentional of [false, true]) {
    const env = await fixture();
    const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
    const wires: Array<Awaited<ReturnType<typeof startWireDaemon>>> = [];
    const starting: Array<Promise<unknown>> = [];
    let alive = true;
    let spawns = 0;
    let retire: () => void = () => undefined;
    const attached = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 25, () => retire());
    wires.push(attached);
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath,
      lifecycleLogPath: join(env.root, "daemon-lifecycle.jsonl"),
      inspectDaemonProcess: () => alive ? fakeDaemonProcessIdentity() : null,
      spawnDaemon: () => {
        spawns++;
        const child = new EventEmitter() as ChildProcess;
        Object.defineProperty(child, "pid", { value: 901 });
        starting.push(startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 26).then((w) => { wires.push(w); }));
        return child;
      },
    });
    try {
      assert.equal((await client.connectIfRunning())?.generation, 25, "attached, not spawned");
      assert.equal(spawns, 0);
      const lose = async () => { alive = false; await closeServer(attached.server, env.socketPath); };
      if (intentional) {
        retire = () => { void lose(); };
        await client.prepareForApplicationUpdate();
        assert.equal(await client.connectIfRunning(), null); // the watch sees the daemon gone
        await new Promise((resolve) => setTimeout(resolve, 700));
        assert.equal(spawns, 0, "a retired attached daemon is not respawned");
      } else {
        await lose();
        const lostAt = Date.now();
        assert.equal(await client.connectIfRunning(), null); // the state watch notices the closed connection
        assert.ok(await until(() => spawns === 1, 1_500), "a lost attached daemon is respawned");
        assert.ok(Date.now() - lostAt < 1_000);
      }
    } finally {
      client.stopAutoRespawn();
      await Promise.allSettled(starting);
      await Promise.allSettled([(client as unknown as { ensureOperation: Promise<unknown> | null }).ensureOperation]);
      for (const w of wires) await closeServer(w.server, env.socketPath);
      if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
      else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
      await env.cleanup();
    }
  }
});

test("a respawn that fails is retried with backoff until the limit", async () => {
  const h = await respawnHarness({ respawn: { baseDelayMs: 30, maxDelayMs: 120, maxQuickFailures: 3, stableMs: 60_000 } });
  try {
    await h.client.ensureRunning();
    h.serve = false;
    const real = (h.client as unknown as { spawnDaemon: unknown });
    let attempts = 0;
    real.spawnDaemon = () => { attempts++; throw new Error("spawn failed"); };
    h.childExit(0);
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(attempts, 3, "each failed respawn schedules the next one, up to the limit");
    const recorded = await readFile(h.lifecycleLogPath, "utf8");
    assert.match(recorded, /"event":"daemon_respawn_gave_up"/);
    for (const ms of [30, 60, 120]) assert.match(recorded, new RegExp(`Restarting the service in ${ms} ms`));
  } finally { await h.cleanup(); }
});

test("daemon client emits one nonrecursive ready event per observed generation", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 38);
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, spawnDaemon: () => { throw new Error("healthy daemon must be reused"); } });
    const observed: number[] = [];
    const unsubscribe = client.onGeneration((status) => observed.push(status.generation));
    await client.ensureRunning();
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await client.ensureRunning();
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    unsubscribe();
    assert.deepEqual(observed, [38]);
  } finally {
    await closeServer(wire.server, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});
