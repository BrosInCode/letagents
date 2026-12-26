import "./isolated-home.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  OpenCodeRuntimeGoneError,
  OpenModelProviderAdapter,
} from "#provider-runtime/agents/open-model-provider-adapter.js";
import type { ProviderHandle } from "#provider-runtime/agents/provider-adapter.js";
import type { NativeExecutionObservation } from "../../shared/execution-protocol.js";
import { writePrivateFileAtomically } from "../../../../shared/owner-private-fs.mjs";
import {
  LAUNCH_BUDGET_MS,
  createHarness,
  spawnRequest,
  spawnAdapter,
  userMessage,
  assistantMessage,
} from "./open-model-provider-adapter.fixture.js";

test("a dead Open Model runtime reports terminal evidence on attach", async () => {
  const { handle, harness, runtimeRoot } = await spawnAdapter({ lifecycleAuthorityMode: "typed" });
  const ref = {
    workAttemptId: handle.workAttemptId,
    providerContinuationId: handle.providerContinuationId!,
    providerConnection: handle.providerConnection,
    lifecycleAuthorityMode: "typed" as const,
  };
  const afterDeath = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: { ...harness.dependencies, getProcessIdentity: () => null },
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });

  for (const lifecycleAuthorityMode of ["typed", undefined] as const) {
    const attached = await afterDeath.attach({ ...ref, lifecycleAuthorityMode } as typeof ref);
    assert.ok(attached && "state" in attached && attached.state === "terminal", String(lifecycleAuthorityMode));
    assert.equal(attached.terminal.providerContinuationId, ref.providerContinuationId);
  }
  assert.equal(harness.launches.length, 1, "death evidence never starts a replacement");
});

test("attach finishes a cached handle whose process died before its exit observer fired", async () => {
  const harness = createHarness();
  let alive = true;
  const adapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-opencode-adapter-")),
    dependencies: { ...harness.dependencies,
      getProcessIdentity: (pid) => alive ? harness.dependencies.getProcessIdentity(pid) : null },
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });
  const handle = await adapter.spawn(spawnRequest({ lifecycleAuthorityMode: "typed" }));
  const observations: NativeExecutionObservation[] = [];
  adapter.onExecution(handle, (event) => observations.push(event));
  alive = false;

  const attached = await adapter.attach({
    workAttemptId: handle.workAttemptId,
    providerContinuationId: handle.providerContinuationId!,
    providerConnection: handle.providerConnection,
    lifecycleAuthorityMode: "typed",
  });

  assert.ok(attached && "state" in attached && attached.state === "terminal");
  assert.ok(observations.some(({ fact }) => fact.domain === "runtime" && fact.kind === "state_changed" && fact.state === "exited"),
    "the cached handle's observers learn the runtime exited");
  assert.equal(await adapter.attach({
    workAttemptId: handle.workAttemptId,
    providerContinuationId: handle.providerContinuationId!,
    providerConnection: handle.providerConnection,
    lifecycleAuthorityMode: "typed",
  }).then(value => value && "state" in value ? value.state : "handle"), "terminal", "the dead handle is no longer served from cache");
});

test("resuming a dead runtime reports OpenCodeRuntimeGoneError instead of launching directly", async () => {
  const harness = createHarness();
  let alive = true;
  const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-opencode-adapter-"));
  const dependencies = { ...harness.dependencies,
    getProcessIdentity: (pid: number) => alive ? harness.dependencies.getProcessIdentity(pid) : null };
  const born = new OpenModelProviderAdapter({ binary: "/opt/letagents/opencode", runtimeRoot, dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS, turnTimeoutMs: 100 });
  const handle = await born.spawn(spawnRequest({ lifecycleAuthorityMode: "typed" }));
  const ref = {
    workAttemptId: handle.workAttemptId,
    providerContinuationId: handle.providerContinuationId!,
    providerConnection: handle.providerConnection,
    lifecycleAuthorityMode: "typed" as const,
  };
  alive = false;
  const afterDeath = new OpenModelProviderAdapter({ binary: "/opt/letagents/opencode", runtimeRoot, dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS, turnTimeoutMs: 100 });
  await assert.rejects(afterDeath.resume(ref, spawnRequest({ lifecycleAuthorityMode: "typed" })),
    (error: unknown) => error instanceof OpenCodeRuntimeGoneError);
  assert.equal(harness.launches.length, 1, "resume itself never launches; the daemon replaces the runtime");
});

test("Open Model reattaches from its exact runtime sidecar when a legacy daemon omitted the connection", async () => {
  const { handle, harness, runtimeRoot } = await spawnAdapter();
  assert.ok(handle.providerContinuationId);
  const replacement = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });

  const attached = await replacement.attach({
    workAttemptId: handle.workAttemptId,
    providerContinuationId: handle.providerContinuationId,
    providerConnection: null,
  });

  assert.ok(attached && !("state" in attached));
  assert.deepEqual(attached.providerConnection, handle.providerConnection);
  assert.equal(harness.launches.length, 1, "reattachment must not launch another OpenCode server");
});

test("Open Model discovers and checkpoints a pre-sidecar-metadata runtime exactly once", async () => {
  const { handle, harness, runtimeRoot } = await spawnAdapter();
  assert.ok(handle.providerContinuationId);
  const connection = handle.providerConnection;
  assert.ok(connection?.kind === "opencode_server");
  const legacy = JSON.parse(await readFile(connection.serverAuthPath, "utf8")) as {
    username: string;
    password: string;
  };
  await writeFile(connection.serverAuthPath, `${JSON.stringify({
    username: legacy.username,
    password: legacy.password,
  })}\n`, { mode: 0o600 });
  let discoveries = 0;
  const replacement = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: {
      ...harness.dependencies,
      async discoverRuntimeConnection() {
        discoveries += 1;
        return { pid: 6101, url: "http://127.0.0.1:43821" };
      },
    },
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });

  const attached = await replacement.attach({
    workAttemptId: handle.workAttemptId,
    providerContinuationId: handle.providerContinuationId,
    providerConnection: null,
  });

  assert.ok(attached && !("state" in attached));
  assert.equal(discoveries, 1);
  assert.deepEqual(
    (JSON.parse(await readFile(connection.serverAuthPath, "utf8")) as {
      connection?: unknown;
    }).connection,
    {
      url: "http://127.0.0.1:43821",
      pid: 6101,
      processIdentity: "opencode-birth-6101",
    },
  );
});

test("Open Model refuses to dispatch into a session poisoned by legacy turn ids", async () => {
  const { handle, harness, runtimeRoot } = await spawnAdapter();
  const fresh = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });
  const attached = await fresh.attach({
    workAttemptId: handle.workAttemptId,
    providerContinuationId: handle.providerContinuationId!,
    providerConnection: handle.providerConnection,
  });
  assert.ok(attached && !("state" in attached));
  const legacyTurnId = "msg_supervised-room_supervised_agent-1_67453f71";
  harness.setTranscriptFactories([
    () => [
      userMessage(legacyTurnId),
      assistantMessage(legacyTurnId, "assistant-legacy", 10, "Hi EmmyMay!"),
    ],
  ]);
  const checkpoints: string[] = [];

  await assert.rejects(
    fresh.runRoomTurn(attached, {
      inboxItemId: "inbox-poisoned",
      sourceMessage: { text: "say hi again" },
      activation: { decision: "activate" },
      actionId: "poisoned",
    }, {
      beforeNativeDispatch: async () => { checkpoints.push("dispatch"); },
      checkpointTurnStarted: async (turnId) => { checkpoints.push(`turn:${turnId}`); },
    }),
    (error: unknown) => {
      assert.equal(
        (error as { providerFailureCode?: string }).providerFailureCode,
        "provider_continuation_missing",
      );
      assert.equal(
        (error as { providerContinuationId?: string }).providerContinuationId,
        "session-open-model-1",
      );
      return true;
    },
  );
  assert.equal(harness.promptBodies.length, 0, "no model work may start in a poisoned session");
  assert.deepEqual(checkpoints, [], "the failure lands before the dispatch-intent checkpoint");
});

test("Open Model repair replaces a poisoned session instead of rematerializing it", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  harness.setTranscriptFactories([
    () => [userMessage("msg_supervised-room_supervised_agent-1_52a35257")],
  ]);
  const checkpointed: string[] = [];

  const repaired = await adapter.repairContinuation(handle, {
    workAttemptId: handle.workAttemptId,
    expectedProviderContinuationId: "session-open-model-1",
    cwd: "/tmp/open-model-worktree",
    launchPolicy: {},
  }, {
    checkpointReplacement: async (id) => { checkpointed.push(id); },
  });

  assert.equal(repaired.outcome, "replaced");
  assert.equal(repaired.replacementProviderContinuationId, "session-open-model-2");
  assert.deepEqual(checkpointed, ["session-open-model-2"]);
});

test("a fresh adapter reattaches to the exact OpenCode PID and session", async () => {
  const { handle, harness, runtimeRoot } = await spawnAdapter();
  const fresh = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });

  const attached = await fresh.attach({
    workAttemptId: handle.workAttemptId,
    providerContinuationId: handle.providerContinuationId!,
    providerConnection: handle.providerConnection,
  });

  assert.ok(attached && !("state" in attached));
  assert.equal(attached.pid, handle.pid);
  assert.equal(attached.providerContinuationId, handle.providerContinuationId);
  assert.deepEqual(attached.providerConnection, handle.providerConnection);
  assert.equal(harness.launches.length, 1, "reattachment never launches another OpenCode server");
});

test("Open Model repairs a continuation on the same verified process", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const checkpointed: string[] = [];
  const originalEvents: NativeExecutionObservation[] = [];
  const originalSource = adapter.onExecution(handle, (event) => originalEvents.push(event));
  assert.deepEqual(originalSource.position(), { firstRetainedSequence: 1, latestSequence: 1 });
  await adapter.probeControl(handle);
  assert.equal(originalEvents[0]?.sourceId, originalSource.sourceId);
  assert.deepEqual(originalSource.position(), { firstRetainedSequence: 1, latestSequence: 2 });

  const rematerialized = await adapter.repairContinuation(handle, {
    workAttemptId: handle.workAttemptId,
    expectedProviderContinuationId: "session-open-model-1",
    cwd: "/tmp/open-model-worktree",
    launchPolicy: {},
  }, {
    checkpointReplacement: async (id) => { checkpointed.push(id); },
  });
  assert.equal(rematerialized.outcome, "rematerialized");
  assert.equal(rematerialized.handle.pid, handle.pid);
  assert.equal(rematerialized.replacementProviderContinuationId, "session-open-model-1");
  assert.equal(checkpointed.length, 0);
  const rematerializedSource = adapter.onExecution(rematerialized.handle, () => {});
  assert.equal(rematerializedSource.sourceId, originalSource.sourceId, "reusing the same observer preserves source identity");
  rematerializedSource.dispose();

  const replaced = await adapter.repairContinuation(handle, {
    workAttemptId: handle.workAttemptId,
    expectedProviderContinuationId: "session-open-model-1",
    forceReplacement: true,
    cwd: "/tmp/open-model-worktree",
    launchPolicy: {},
  }, {
    checkpointReplacement: async (id) => { checkpointed.push(id); },
  });
  assert.equal(replaced.outcome, "replaced");
  assert.equal(replaced.handle.pid, handle.pid);
  assert.equal(replaced.replacementProviderContinuationId, "session-open-model-2");
  assert.deepEqual(checkpointed, ["session-open-model-2"]);
  const replacementEvents: NativeExecutionObservation[] = [];
  const replacementSource = adapter.onExecution(replaced.handle, (event) => replacementEvents.push(event));
  assert.notEqual(replacementSource.sourceId, originalSource.sourceId, "withContinuation creates a new observation source, not a continuation of the old sequence");
  assert.deepEqual(replacementSource.position(), { firstRetainedSequence: 1, latestSequence: 1 });
  await adapter.probeControl(replaced.handle);
  assert.equal(replacementEvents[0]?.sourceId, replacementSource.sourceId);
  assert.equal(replacementEvents[0]?.sequence, 1);
  assert.equal(replacementEvents[0]?.nativeProcessIdentity, "opencode-birth-6101");
  assert.equal(replacementEvents[0]?.nativeProcessIdentity, originalEvents[0]?.nativeProcessIdentity,
    "observation source lifetime is independent of the unchanged native process birth");
  assert.equal(originalEvents.length, 2, "replacement observations never enter the old source subscription");
  assert.deepEqual(originalSource.position(), { firstRetainedSequence: 1, latestSequence: 2 });
  assert.equal(harness.launches.length, 1);
  originalSource.dispose();
  replacementSource.dispose();
});

test("Open Model refuses live pre-typed sidecars on attach, proves death or terminates via stopRef, and allows a fresh typed launch afterwards", async () => {
  for (const priorMode of ["legacy", "typed_shadow"] as const) {
    const { handle, harness, runtimeRoot } = await spawnAdapter({
      workAttemptId: `wa-pre-typed-${priorMode}`,
      lifecycleAuthorityMode: "typed",
    });
    const connection = handle.providerConnection;
    assert.ok(connection?.kind === "opencode_server");
    const saved = JSON.parse(await readFile(connection.serverAuthPath, "utf8")) as Record<string, unknown>;
    await writePrivateFileAtomically(
      connection.serverAuthPath,
      `${JSON.stringify({ ...saved, lifecycleAuthorityMode: priorMode })}\n`,
    );
    const ref = {
      workAttemptId: handle.workAttemptId,
      providerContinuationId: handle.providerContinuationId!,
      providerConnection: connection,
    };

    // 1. Live pre-typed runtime: attach refuses admission and resume refuses to spawn a competitor.
    let identityState: string | null | undefined = connection.processIdentity!;
    let identityReads = 0;
    const signals: Array<{ pid: number; signal: NodeJS.Signals; identity: string | null | undefined }> = [];
    let killOnSignal: NodeJS.Signals | null = null;
    const upgraded = new OpenModelProviderAdapter({
      binary: "/opt/letagents/opencode",
      runtimeRoot,
      stopGraceMs: 30,
      startTimeoutMs: LAUNCH_BUDGET_MS,
      turnTimeoutMs: 100,
      dependencies: {
        ...harness.dependencies,
        getProcessIdentity: (pid) => {
          if (pid !== connection.pid) return null;
          identityReads += 1;
          return identityState;
        },
        signalProcess: (pid, signal, identity) => {
          signals.push({ pid, signal, identity });
          if (killOnSignal === signal) identityState = null;
        },
      },
    });
    assert.equal(await upgraded.attach(ref), null, `${priorMode} live sidecar is never admitted to typed delivery`);
    assert.ok(identityReads >= 1);
    await assert.rejects(
      upgraded.resume(ref, spawnRequest({ workAttemptId: handle.workAttemptId, lifecycleAuthorityMode: "typed" })),
      /could not be authenticated/,
    );
    assert.equal(harness.launches.length, 1, `${priorMode} resume never launches a second writer`);

    // 2. Unverifiable birth refuses to signal or report stopped.
    identityState = undefined;
    await assert.rejects(
      upgraded.stopRef(ref, { graceMs: 20 }),
      /process birth cannot be verified/,
    );
    assert.equal(signals.length, 0, `${priorMode} unverifiable birth sends zero signals`);

    // 3. Stubborn surviving process escalates TERM -> KILL and refuses to claim stopped.
    identityState = connection.processIdentity!;
    killOnSignal = null;
    await assert.rejects(
      upgraded.stopRef(ref, { graceMs: 25 }),
      /has not yet proved the recorded process birth is gone/,
    );
    assert.deepEqual(
      signals.map(({ pid, signal, identity }) => ({ pid, signal, identity })),
      [
        { pid: connection.pid!, signal: "SIGTERM", identity: connection.processIdentity! },
        { pid: connection.pid!, signal: "SIGKILL", identity: connection.processIdentity! },
      ],
    );

    // 4. Reused PID (different birth) settles without signaling the unrelated process.
    signals.length = 0;
    identityState = "opencode-birth-reused-9999";
    const reused = await upgraded.stopRef(ref, { graceMs: 25 });
    assert.equal(reused.terminalCause, "stopped");
    assert.equal(reused.providerContinuationId, ref.providerContinuationId);
    assert.equal(signals.length, 0, `${priorMode} reused PID is never signaled`);

    // 5. Already-dead pre-typed sidecar reports terminal on attach().
    identityState = null;
    const deadAttach = await upgraded.attach(ref);
    assert.ok(deadAttach && "state" in deadAttach && deadAttach.state === "terminal");

    // 6. Live pre-typed runtime killed cleanly via stopRef -> subsequent fresh spawn writes typed sidecar.
    identityState = connection.processIdentity!;
    killOnSignal = "SIGTERM";
    const stopped = await upgraded.stopRef(ref, { graceMs: 50 });
    assert.equal(stopped.terminalCause, "stopped");
    assert.equal(stopped.providerContinuationId, ref.providerContinuationId);
    assert.deepEqual(signals, [
      { pid: connection.pid!, signal: "SIGTERM", identity: connection.processIdentity! },
    ]);

    // Fresh spawn now passes assertPriorStartupProcessGone and rewrites server-auth.json as typed.
    let freshPid = 7100;
    const freshLive = new Map<number, string>();
    const freshAdapter = new OpenModelProviderAdapter({
      binary: "/opt/letagents/opencode",
      runtimeRoot,
      startTimeoutMs: LAUNCH_BUDGET_MS,
      turnTimeoutMs: 100,
      dependencies: {
        ...harness.dependencies,
        launch: (input) => {
          const launched = harness.dependencies.launch(input);
          const pid = ++freshPid;
          freshLive.set(pid, `opencode-birth-${pid}`);
          Object.assign(launched.child, { pid });
          return launched;
        },
        getProcessIdentity: (pid) => freshLive.get(pid) ?? null,
      },
    });
    const freshHandle = await freshAdapter.spawn(
      spawnRequest({ workAttemptId: handle.workAttemptId, lifecycleAuthorityMode: "typed" }),
    );
    const freshAuth = JSON.parse(await readFile(connection.serverAuthPath, "utf8")) as {
      lifecycleAuthorityMode?: string;
    };
    assert.equal(freshAuth.lifecycleAuthorityMode, "typed");
    assert.equal((freshHandle as ProviderHandle & { lifecycleAuthorityMode: string }).lifecycleAuthorityMode, "typed");
  }
});
