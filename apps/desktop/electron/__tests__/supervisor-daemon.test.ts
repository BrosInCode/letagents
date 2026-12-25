import { createDaemonMaintenance, readDaemonMaintenance, daemonMaintenancePath } from "../../../../shared/daemon-maintenance.mjs";
import { DAEMON_IMPLEMENTATION_VERSION, DAEMON_PROTOCOL_VERSION } from "#daemon-contract/index.js";
import assert from "node:assert/strict";
import { readFile, readdir, stat } from "node:fs/promises";
import type { Server } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { spawn } from "node:child_process";
import {
  SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
  SUPERVISOR_DAEMON_PROTOCOL_VERSION,
  type DaemonHandoffDiagnostic,
  type DaemonProcessIdentity,
  SupervisorDaemonClient,
} from "../main/supervisor-daemon.js";
import { loadHostApprovalSigner } from "../main/host-approval-auth.js";
import { OS_BIRTH, PIPE_ALLOWANCE_MS } from "./platform.js";
import {
  daemonScriptPath,
  daemonClientPath,
  approvalStorage,
  hostApprovalCandidate,
  fixture,
  fakeChild,
  fakeDaemonProcessIdentity,
  startWireDaemon,
  closeServer,
} from "./supervisor-daemon.fixture.js";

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
