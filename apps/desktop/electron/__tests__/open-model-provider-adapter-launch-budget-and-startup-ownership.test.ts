import "./isolated-home.js";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  OpenModelProviderAdapter,
  type OpenModelProviderAdapterDependencies,
} from "#provider-runtime/agents/open-model-provider-adapter.js";
import {
  terminateFreshLaunch,
  type ProviderProcessExit,
} from "#provider-runtime/agents/provider-evidence.js";
import { ProviderInstallError } from "../../../../shared/provider-executable.mjs";
import {
  testMcpRuntime,
  json,
  LAUNCH_BUDGET_MS,
  createHarness,
  spawnRequest,
} from "./open-model-provider-adapter.fixture.js";

test("Open Model launch honors its startup budget even when a health request hangs forever", async () => {
  const harness = createHarness();
  const hangingFetch = harness.dependencies.fetch;
  let exitLaunch!: (exit: ProviderProcessExit) => void;
  const launchExited = new Promise<ProviderProcessExit>((resolve) => { exitLaunch = resolve; });
  const signals: Array<NodeJS.Signals> = [];
  const adapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-opencode-hung-health-")),
    dependencies: {
      ...harness.dependencies,
      launch(input) {
        void hangingFetch;
        void input;
        const child = new EventEmitter() as ReturnType<OpenModelProviderAdapterDependencies["launch"]>["child"];
        Object.assign(child, { pid: 6102, unref() {} });
        return { child, exited: launchExited };
      },
      getProcessIdentity: (pid) => (pid === 6102 ? "opencode-birth-6102" : null),
      signalProcess(_pid, signal) {
        signals.push(signal);
        if (signal === "SIGKILL" || signal === "SIGTERM") {
          exitLaunch({ type: "exit", code: null, signal });
        }
      },
      // OpenCode can accept a startup-era connection and never answer it. A
      // hung request must not stretch the 100ms launch budget to minutes.
      fetch: () => new Promise<Response>(() => undefined),
    },
    startTimeoutMs: 100,
    turnTimeoutMs: 100,
    stopGraceMs: 5,
  });

  const startedAt = Date.now();
  const keepAlive = setInterval(() => undefined, 25);
  await assert.rejects(
    adapter.spawn(spawnRequest()),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "Timed out waiting for the supervised OpenCode server.");
      assert.equal((error as Error & { phase?: string }).phase, "health");
      assert.equal(
        (error as Error & { transientProviderStart?: boolean }).transientProviderStart,
        true,
        "a launch timeout must be marked transient so the daemon can retry it",
      );
      return true;
    },
  ).finally(() => clearInterval(keepAlive));
  assert.ok(
    Date.now() - startedAt < 5_000,
    "the launch budget stays authoritative despite the hung health request",
  );
  assert.ok(signals.length > 0, "the unhealthy launch is terminated");
});

test("Open Model terminates and retries a fresh server when session creation times out", async () => {
  const harness = createHarness();
  const baseFetch = harness.dependencies.fetch;
  let exitLaunch!: (exit: ProviderProcessExit) => void;
  const launchExited = new Promise<ProviderProcessExit>((resolve) => { exitLaunch = resolve; });
  const signals: Array<NodeJS.Signals> = [];
  let identityChecks = 0;
  const adapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-opencode-session-timeout-")),
    dependencies: {
      ...harness.dependencies,
      launch() {
        const child = new EventEmitter() as ReturnType<OpenModelProviderAdapterDependencies["launch"]>["child"];
        Object.assign(child, { pid: 6103, unref() {} });
        return { child, exited: launchExited };
      },
      getProcessIdentity: (pid) => {
        identityChecks += 1;
        return pid === 6103 ? "opencode-birth-6103" : null;
      },
      signalProcess(_pid, signal) {
        signals.push(signal);
        exitLaunch({ type: "exit", code: null, signal });
      },
      async fetch(input, init) {
        const url = new URL(input);
        if (url.pathname === "/session" && init?.method === "POST") {
          throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
        }
        return baseFetch(input, init);
      },
    },
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
    stopGraceMs: 5,
  });

  await assert.rejects(
    adapter.spawn(spawnRequest()),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(
        (error as Error & { transientProviderStart?: boolean }).transientProviderStart,
        true,
        "a session-control timeout must be retried as a clean provider start",
      );
      return true;
    },
  );
  assert.deepEqual(signals, ["SIGTERM"], "the ambiguous fresh runtime is fenced before retry");
  assert.equal(identityChecks, 2, "cleanup re-verifies the captured process birth before signaling");
});

test("Open Model bounds first-session bootstrap by the launch budget and names the phase", async (t) => {
  // The adapter reads the clock to see what is left of the budget. Holding
  // the clock still leaves the whole budget to the first session however
  // long the file writes before it take, so the phase does not depend on the
  // speed of the machine. The request's own deadline is a real timer.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const harness = createHarness();
  const baseFetch = harness.dependencies.fetch;
  let exitLaunch!: (exit: ProviderProcessExit) => void;
  const launchExited = new Promise<ProviderProcessExit>((resolve) => { exitLaunch = resolve; });
  let sessionSignal: AbortSignal | null = null;
  let sessionRequestedAt = 0;
  const adapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-opencode-session-budget-")),
    dependencies: {
      ...harness.dependencies,
      launch() {
        const child = new EventEmitter() as ReturnType<OpenModelProviderAdapterDependencies["launch"]>["child"];
        Object.assign(child, { pid: 6104, unref() {} });
        return { child, exited: launchExited };
      },
      getProcessIdentity: (pid) => (pid === 6104 ? "opencode-birth-6104" : null),
      signalProcess(_pid, signal) {
        exitLaunch({ type: "exit", code: null, signal });
      },
      fetch(input, init) {
        const url = new URL(input);
        if (url.pathname !== "/session" || init?.method !== "POST") return baseFetch(input, init);
        // A healthy server whose instance bootstrap never finishes: only the
        // request's own deadline can end this wait.
        sessionSignal = init.signal ?? null;
        sessionRequestedAt = performance.now();
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        });
      },
    },
    startTimeoutMs: 200,
    turnTimeoutMs: 100,
    stopGraceMs: 5,
  });

  // AbortSignal.timeout does not hold the event loop open by itself.
  const keepAlive = setInterval(() => undefined, 25);
  await assert.rejects(
    adapter.spawn(spawnRequest()),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "OpenCodeStartTimeoutError");
      assert.equal((error as Error & { phase?: string }).phase, "session");
      assert.match(error.message, /prepare its first session/);
      assert.equal(
        (error as Error & { transientProviderStart?: boolean }).transientProviderStart,
        true,
      );
      return true;
    },
  ).finally(() => clearInterval(keepAlive));
  assert.ok(sessionSignal, "first-session bootstrap carries an explicit deadline");
  assert.ok(
    performance.now() - sessionRequestedAt < 5_000,
    "the launch budget, not the 15s steady-state control deadline, ends the wait",
  );
  assert.ok(
    performance.now() - sessionRequestedAt >= 150,
    "the 200ms launch budget, not the 100ms turn budget, sets the deadline",
  );
});

test("Open Model gives the first session only what the health wait left of the launch budget", async () => {
  const startTimeoutMs = 2_500;
  // Returns how long after launch the first-session request was aborted,
  // for a server that stays unhealthy for `healthDelayMs` and then never
  // finishes its first session.
  const sessionAbortedAfterMs = async (healthDelayMs: number, pid: number): Promise<number> => {
    const harness = createHarness();
    const baseFetch = harness.dependencies.fetch;
    let exitLaunch!: (exit: ProviderProcessExit) => void;
    const launchExited = new Promise<ProviderProcessExit>((resolve) => { exitLaunch = resolve; });
    let startedAt = 0;
    let abortedAt = 0;
    const adapter = new OpenModelProviderAdapter({
      binary: "/opt/letagents/opencode",
      runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-opencode-shared-budget-")),
      dependencies: {
        ...harness.dependencies,
        launch() {
          const child = new EventEmitter() as ReturnType<OpenModelProviderAdapterDependencies["launch"]>["child"];
          Object.assign(child, { pid, unref() {} });
          return { child, exited: launchExited };
        },
        getProcessIdentity: (candidate) => (candidate === pid ? `opencode-birth-${pid}` : null),
        signalProcess(_pid, signal) {
          exitLaunch({ type: "exit", code: null, signal });
        },
        fetch(input, init) {
          const url = new URL(input);
          if (url.pathname === "/global/health" && Date.now() - startedAt < healthDelayMs) {
            return Promise.resolve(json({ healthy: false }, 503));
          }
          if (url.pathname !== "/session" || init?.method !== "POST") return baseFetch(input, init);
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              abortedAt = Date.now();
              reject(init.signal?.reason);
            }, { once: true });
          });
        },
      },
      startTimeoutMs,
      turnTimeoutMs: 100,
      stopGraceMs: 5,
    });
    const keepAlive = setInterval(() => undefined, 25);
    startedAt = Date.now();
    await assert.rejects(
      adapter.spawn(spawnRequest()),
      (error: unknown) => (error as Error & { phase?: string }).phase === "session",
    ).finally(() => clearInterval(keepAlive));
    return abortedAt - startedAt;
  };

  const afterShortHealthWait = await sessionAbortedAfterMs(200, 6105);
  const afterLongHealthWait = await sessionAbortedAfterMs(1_200, 6106);

  // A shared deadline ends both launches at the same moment. Any budget the
  // session owned for itself would move the second one a second later.
  assert.ok(
    Math.abs(afterLongHealthWait - afterShortHealthWait) < 500,
    `the launch deadline must not move with the health wait (${afterShortHealthWait}ms, ${afterLongHealthWait}ms)`,
  );
  assert.ok(afterShortHealthWait >= startTimeoutMs - 50, "the first session may use the whole remainder");
  assert.ok(
    afterShortHealthWait < startTimeoutMs + 1_000,
    `a shared deadline that lands late is still wrong (${afterShortHealthWait}ms)`,
  );
});

test("Open Model durably fences the crash window between detached launch and PID capture", async (t) => {
  const harness = createHarness();
  const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-opencode-startup-intent-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const authPath = join(runtimeRoot, "work-attempt-open-model-1", "server-auth.json");
  let launches = 0;
  const dependencies: OpenModelProviderAdapterDependencies = {
    resolveMcpRuntime: testMcpRuntime,
    ...harness.dependencies,
    launch() {
      launches += 1;
      assert.deepEqual(
        (JSON.parse(readFileSync(authPath, "utf8")) as { startupIntent?: unknown }).startupIntent,
        { url: "http://127.0.0.1:43821" },
        "the intent is durable before a detached process can start",
      );
      // Model a launcher that has detached the process but fails before it can
      // return the PID needed for exact birth evidence.
      throw new Error("simulated crash after detached OpenCode launch");
    },
  };
  const createAdapter = () => new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });

  await assert.rejects(
    createAdapter().spawn(spawnRequest()),
    /simulated crash after detached OpenCode launch/,
  );
  assert.deepEqual(
    (JSON.parse(await readFile(authPath, "utf8")) as { startupIntent?: unknown }).startupIntent,
    { url: "http://127.0.0.1:43821" },
    "the unresolved launch remains durable without invented PID evidence",
  );

  await assert.rejects(
    createAdapter().spawn(spawnRequest()),
    /startup intent has no durable process identity; refusing to start a competing runtime/,
  );
  assert.equal(launches, 1, "intent-only recovery must not launch a replacement");
});

test("Open Model clears its exact intent when the launch is refused before any process starts", async (t) => {
  const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-opencode-refused-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const request = spawnRequest({ cwd: runtimeRoot });
  const refusal = new ProviderInstallError("opencode.cmd", "its program is missing.");
  const refusedAdapter = () => new OpenModelProviderAdapter({
    binary: "opencode",
    runtimeRoot,
    dependencies: {
      resolveMcpRuntime: testMcpRuntime,
      allocatePort: async () => 43822,
      launch: () => { throw refusal; },
    },
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });

  await assert.rejects(refusedAdapter().spawn(request), (error) => error === refusal);
  const authPath = join(runtimeRoot, "work-attempt-open-model-1", "server-auth.json");
  assert.equal((JSON.parse(await readFile(authPath, "utf8")) as { startupIntent?: unknown }).startupIntent, undefined);
  // The next try gives the same reason, not "an operator must verify the prior runtime is gone".
  await assert.rejects(refusedAdapter().spawn(request), (error) => error === refusal);
});

test("Open Model clears its exact intent after a real no-pid launch failure", async (t) => {
  const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-opencode-no-pid-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const request = spawnRequest({ cwd: runtimeRoot });
  const missingBinaryAdapter = new OpenModelProviderAdapter({
    binary: join(runtimeRoot, "missing-opencode"),
    runtimeRoot,
    dependencies: { resolveMcpRuntime: testMcpRuntime, allocatePort: async () => 43821 },
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });

  await assert.rejects(
    missingBinaryAdapter.spawn(request),
    /OpenCode launch did not expose a process id/,
  );
  const authPath = join(runtimeRoot, "work-attempt-open-model-1", "server-auth.json");
  const clearedControl = JSON.parse(await readFile(authPath, "utf8")) as {
    startupIntent?: unknown;
    startupProcess?: unknown;
    connection?: unknown;
  };
  assert.equal(clearedControl.startupIntent, undefined);
  assert.equal(clearedControl.startupProcess, undefined);
  assert.equal(clearedControl.connection, undefined);

  const harness = createHarness();
  const recoveredAdapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });
  const handle = await recoveredAdapter.spawn(request);
  assert.equal(handle.pid, 6101);
  assert.equal(harness.launches.length, 1, "a fixed environment can retry after conclusive no-pid failure");
});

test("Open Model serializes A/B startup ownership for the same runtime path", async (t) => {
  const harness = createHarness();
  const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-opencode-startup-owner-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  let launches = 0;
  let markFirstLaunch!: () => void;
  const firstLaunchStarted = new Promise<void>((resolve) => { markFirstLaunch = resolve; });
  let settleFirstExit!: (exit: ProviderProcessExit) => void;
  const firstExited = new Promise<ProviderProcessExit>((resolve) => { settleFirstExit = resolve; });
  const adapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: {
      resolveMcpRuntime: testMcpRuntime,
      ...harness.dependencies,
      launch(input) {
        launches += 1;
        if (launches === 1) {
          const child = new EventEmitter() as ReturnType<OpenModelProviderAdapterDependencies["launch"]>["child"];
          Object.assign(child, { pid: undefined, unref() {} });
          markFirstLaunch();
          return { child, exited: firstExited };
        }
        return harness.dependencies.launch(input);
      },
    },
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });

  const launchA = adapter.spawn(spawnRequest());
  await firstLaunchStarted;
  const launchB = adapter.spawn(spawnRequest());
  let launchBSettled = false;
  void launchB.then(
    () => { launchBSettled = true; },
    () => { launchBSettled = true; },
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(launches, 1, "B cannot enter launch while A still owns the runtime");
  assert.equal(launchBSettled, false, "B remains queued behind A's complete cleanup");

  settleFirstExit({ type: "error", error: new Error("missing binary") });
  await assert.rejects(launchA, /OpenCode launch did not expose a process id/);
  const recovered = await launchB;
  assert.equal(recovered.pid, 6101);
  assert.equal(launches, 2);
  const connection = recovered.providerConnection;
  assert.ok(connection?.kind === "opencode_server");
  const control = JSON.parse(await readFile(connection.serverAuthPath, "utf8")) as {
    startupIntent?: unknown;
    connection?: { pid?: number; processIdentity?: string };
  };
  assert.equal(control.startupIntent, undefined);
  assert.deepEqual(control.connection, {
    url: "http://127.0.0.1:43821",
    pid: 6101,
    processIdentity: "opencode-birth-6101",
  }, "A cannot clear or overwrite B's promoted connection");
});

test("Open Model persists an ambiguous startup birth and fences replacement until it is gone", async (t) => {
  const harness = createHarness();
  const baseFetch = harness.dependencies.fetch;
  const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-opencode-startup-fence-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const neverExits = new Promise<ProviderProcessExit>(() => {});
  let launches = 0;
  let priorIdentity: string | null | undefined = "opencode-birth-6104";
  let failSessionCreation = true;
  const dependencies: OpenModelProviderAdapterDependencies = {
    resolveMcpRuntime: testMcpRuntime,
    ...harness.dependencies,
    launch() {
      launches += 1;
      const child = new EventEmitter() as ReturnType<OpenModelProviderAdapterDependencies["launch"]>["child"];
      Object.assign(child, { pid: launches === 1 ? 6104 : 6105, unref() {} });
      return { child, exited: neverExits };
    },
    getProcessIdentity(pid) {
      if (pid === 6104) return priorIdentity;
      return pid === 6105 ? "opencode-birth-6105" : null;
    },
    signalProcess() {
      assert.fail("an unverifiable or recycled startup birth must never be signaled");
    },
    async fetch(input, init) {
      const url = new URL(input);
      if (failSessionCreation && url.pathname === "/session" && init?.method === "POST") {
        priorIdentity = undefined;
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return baseFetch(input, init);
    },
  };
  const createAdapter = () => new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
    stopGraceMs: 5,
  });

  await assert.rejects(
    createAdapter().spawn(spawnRequest()),
    /process identity could not be verified during cleanup/,
  );
  const authPath = join(runtimeRoot, "work-attempt-open-model-1", "server-auth.json");
  assert.deepEqual(
    (JSON.parse(await readFile(authPath, "utf8")) as { startupProcess?: unknown }).startupProcess,
    {
      url: "http://127.0.0.1:43821",
      pid: 6104,
      processIdentity: "opencode-birth-6104",
    },
    "the exact startup birth is durable before cleanup can become ambiguous",
  );

  const replacement = createAdapter();
  await assert.rejects(
    replacement.spawn(spawnRequest()),
    /previous OpenCode startup process identity could not be verified/,
  );
  priorIdentity = "opencode-birth-6104";
  await assert.rejects(
    replacement.spawn(spawnRequest()),
    /previous OpenCode startup process is still running/,
  );
  assert.equal(launches, 1, "explicit recovery cannot launch while the exact prior birth is possible");

  priorIdentity = "recycled-birth-6104";
  failSessionCreation = false;
  const handle = await replacement.spawn(spawnRequest());
  assert.equal(launches, 2, "a replacement may launch after the exact prior birth is conclusively gone");
  assert.equal(handle.pid, 6105);
  const recoveredControl = JSON.parse(await readFile(authPath, "utf8")) as {
    startupProcess?: unknown;
    connection?: { pid?: number; processIdentity?: string };
  };
  assert.equal(recoveredControl.startupProcess, undefined);
  assert.deepEqual(recoveredControl.connection, {
    url: "http://127.0.0.1:43821",
    pid: 6105,
    processIdentity: "opencode-birth-6105",
  });

  await assert.rejects(
    createAdapter().spawn(spawnRequest()),
    /previous OpenCode startup process is still running/,
  );
  assert.equal(launches, 2, "connection-only crash recovery cannot launch beside the live runtime birth");
});

test("Open Model persists and fences a fresh pid whose birth is initially unverifiable", async (t) => {
  const harness = createHarness();
  const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-opencode-unknown-startup-birth-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const neverExits = new Promise<ProviderProcessExit>(() => {});
  let launches = 0;
  let firstIdentity: string | null | undefined;
  const dependencies: OpenModelProviderAdapterDependencies = {
    resolveMcpRuntime: testMcpRuntime,
    ...harness.dependencies,
    launch() {
      launches += 1;
      const child = new EventEmitter() as ReturnType<OpenModelProviderAdapterDependencies["launch"]>["child"];
      Object.assign(child, { pid: launches === 1 ? 6106 : 6107, unref() {} });
      return { child, exited: neverExits };
    },
    getProcessIdentity(pid) {
      return pid === 6106 ? firstIdentity : "opencode-birth-6107";
    },
    signalProcess() {
      assert.fail("a pid without a captured birth identity must never be signaled");
    },
  };
  const createAdapter = () => new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
    stopGraceMs: 5,
  });

  await assert.rejects(
    createAdapter().spawn(spawnRequest()),
    /OpenCode process identity could not be verified/,
  );
  const authPath = join(runtimeRoot, "work-attempt-open-model-1", "server-auth.json");
  assert.deepEqual(
    (JSON.parse(await readFile(authPath, "utf8")) as { startupProcess?: unknown }).startupProcess,
    {
      url: "http://127.0.0.1:43821",
      pid: 6106,
      processIdentity: null,
    },
    "the sidecar durably records startup ambiguity before identity capture",
  );

  firstIdentity = "some-live-birth";
  await assert.rejects(
    createAdapter().spawn(spawnRequest()),
    /previous OpenCode startup process identity could not be verified/,
  );
  assert.equal(launches, 1, "a later identity cannot be attributed to the uncaptured startup birth");

  firstIdentity = null;
  const recovered = await createAdapter().spawn(spawnRequest());
  assert.equal(launches, 2, "replacement waits until the ambiguous pid is conclusively absent");
  assert.equal(recovered.pid, 6107);
});

test("fresh launch cleanup never signals a recycled or unverifiable pid", async () => {
  const exited = new Promise<ProviderProcessExit>(() => {});
  const signals: Array<NodeJS.Signals> = [];
  const dependencies = {
    resolveMcpRuntime: testMcpRuntime,
    getProcessIdentity: () => "replacement-birth",
    signalProcess: (_pid: number, signal: NodeJS.Signals) => { signals.push(signal); },
  };

  await terminateFreshLaunch(
    { pid: 6103, exited, processIdentity: "opencode-birth-6103" },
    dependencies,
    1,
  );
  assert.deepEqual(signals, [], "a recycled pid is treated as the original process already being gone");

  await assert.rejects(
    terminateFreshLaunch(
      { pid: 6103, exited, processIdentity: "opencode-birth-6103" },
      { ...dependencies, getProcessIdentity: () => undefined },
      1,
    ),
    /process identity could not be verified during cleanup/,
  );
  assert.deepEqual(signals, [], "an unverifiable pid remains ambiguous and is never signaled");
});

test("fresh launch cleanup rechecks process birth before kill escalation", async () => {
  const exited = new Promise<ProviderProcessExit>(() => {});
  const signals: Array<NodeJS.Signals> = [];
  let identity = "opencode-birth-6103";
  const keepAlive = setInterval(() => undefined, 25);

  try {
    await terminateFreshLaunch(
      { pid: 6103, exited, processIdentity: "opencode-birth-6103" },
      {
        getProcessIdentity: () => identity,
        signalProcess: (_pid, signal) => {
          signals.push(signal);
          if (signal === "SIGTERM") identity = "replacement-birth";
        },
      },
      1,
    );
  } finally {
    clearInterval(keepAlive);
  }

  assert.deepEqual(signals, ["SIGTERM"], "a recycled pid is not killed after the grace period");
});
