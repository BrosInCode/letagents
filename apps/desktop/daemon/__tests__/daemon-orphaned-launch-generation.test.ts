import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { WorkDurabilityStore } from "../durability-store.js";
import type { ManifestStore } from "../manifest-store.js";
import type { ProviderActionPort } from "../provider-action-port.js";
import type { DaemonManifestEntry } from "../types.js";
import { WorkerBindingStore } from "../worker-binding-store.js";
import {
  admitDaemonInboxForProviderTest,
  daemonRequest,
  entry,
  eventually,
  fixture,
  noWorkLeaseHttp,
  provisionedWorkspace,
  runtimeReadySubscription,
  SupervisorDaemon,
  TEST_SUPERVISOR,
  testDaemonEndpoint,
} from "./helpers/daemon-fixture.js";

const id = "orphaned_launch";
const BLOCKED = "durable execution generation remains live without an attachable provider handle";

type Internals = { store: ManifestStore; durability: WorkDurabilityStore };

/** A real daemon on a real database, with a provider that only counts its starts. */
async function world() {
  const env = await fixture();
  const paths = {
    lockPath: join(env.root, "daemon.lock"), ...testDaemonEndpoint(env.root),
    manifestPath: join(env.root, "daemon-state.sqlite"), auditPath: join(env.root, "audit.jsonl"),
    attemptsPath: join(env.root, "attempts.json"), attemptsRoot: join(env.root, "attempt-data"), workspaceRoot: env.root,
  };
  const workspace = await provisionedWorkspace(env.root, id);
  const seed = new WorkDurabilityStore(paths.attemptsPath, paths.attemptsRoot, undefined, join(env.root, "worktrees"),
    undefined, undefined, undefined, TEST_SUPERVISOR);
  const attempt = await seed.createAttempt({ taskId: id, leaseId: id, leaseEpoch: 0, workspacePath: workspace.path, workAttemptId: workspace.id });
  await seed.close();
  const starts = { count: 0 };
  const handle = { workAttemptId: attempt.work_attempt_id, pid: 4301, providerContinuationId: "continuation", observedState: "working" as const };
  const start = async () => { starts.count += 1; return handle; };
  const port: ProviderActionPort = {
    capabilities: async () => ({ resume: true, midTurnInjection: false, transcriptAccess: true, permissionPromptBridging: false, survivesRestart: true }),
    spawn: start, resume: start, attach: async () => null, attachAction: async () => ({ state: "absent" }), poke: async () => {},
    stop: async () => ({ endedAt: new Date().toISOString(), exitCode: 0, signal: null, terminalCause: "stopped", providerContinuationId: handle.providerContinuationId }),
    onExit: async () => () => {}, onStream: async () => () => {},
    onExecution: (current, listener) => runtimeReadySubscription(current, listener),
  };
  const daemons: SupervisorDaemon[] = [];
  const boot = async () => {
    const daemon = new SupervisorDaemon(paths, "darwin", port, true, 15_000, undefined, {}, {
      latest: async () => ({ messages: [] }),
      poll: ({ signal }: { signal: AbortSignal }) => new Promise<{ messages: never[] }>((resolve) => {
        if (signal.aborted) resolve({ messages: [] });
        else signal.addEventListener("abort", () => resolve({ messages: [] }), { once: true });
      }),
      publish: async () => {},
    }, {
      ...noWorkLeaseHttp,
      createWorkerSession: async () => ({ sessionId: "session", bearer: "bearer", bearerId: "bearer-id", expiresAt: "2099-01-01T00:00:00.000Z" }),
    });
    daemons.push(daemon);
    await daemon.start();
    return { daemon, internals: daemon as unknown as Internals };
  };
  const put = async (over: Partial<DaemonManifestEntry> = {}) => {
    const saved = await daemonRequest(paths.socketPath, "manifest.put", { entry: {
      ...entry, id, provider: "claude-code", delivery_mode: "daemon_inbox", observed_state: "absent",
      workspace_path: attempt.workspace_path, work_attempt_id: attempt.work_attempt_id, last_worker_binding: null, ...over,
    } });
    assert.equal(saved.ok, true, saved.error);
  };
  const grant = async () => {
    const generation = ((await daemonRequest(paths.socketPath, "daemon.status")).result as { generation: number }).generation;
    const installed = await daemonRequest(paths.socketPath, "supervisor.install_host_grant", {
      entry_id: id, room_id: entry.room_id, agent_key: `owner/${id}`, grant_id: `grant-${generation}`, supervisor_grant: "secret",
      grant_generation: generation, api_url: "http://127.0.0.1:9", daemon_generation: generation, host_id: "host",
      installation_id: "installation", grant_expires_at: "2099-01-01T00:00:00.000Z",
    });
    assert.equal(installed.ok, true, installed.error);
  };
  const desire = async (desired_state: string) => {
    const changed = await daemonRequest(paths.socketPath, "manifest.set_desired_state", { id, desired_state });
    assert.equal(changed.ok, true, changed.error);
  };
  const generations = () => {
    const database = new DatabaseSync(paths.manifestPath);
    try {
      return database.prepare("SELECT generation,terminal_json FROM work_attempt_executions ORDER BY generation").all()
        .map((row) => ({ generation: Number(row.generation), cause: row.terminal_json === null ? null
          : (JSON.parse(String(row.terminal_json)) as { terminal_cause: string }).terminal_cause }));
    } finally { database.close(); }
  };
  /** The start and the end of the first generation. */
  const times = () => {
    const database = new DatabaseSync(paths.manifestPath);
    try {
      const row = database.prepare("SELECT started_at,json_extract(terminal_json,'$.ended_at') AS ended_at FROM work_attempt_executions WHERE generation=1").get();
      return [row?.started_at, row?.ended_at];
    } finally { database.close(); }
  };
  const reopen = () => {
    const database = new DatabaseSync(paths.manifestPath);
    try { database.exec("UPDATE work_attempt_executions SET terminal_json=NULL"); } finally { database.close(); }
  };
  /** What a daemon that was killed inside a launch leaves: an open generation, with or without its worker receipt. */
  const leaveOpenGeneration = async (receipt: boolean, startedAt = new Date().toISOString()) => {
    const killed = new WorkDurabilityStore(paths.attemptsPath, paths.attemptsRoot, () => startedAt, join(env.root, "worktrees"),
      undefined, undefined, undefined, TEST_SUPERVISOR);
    const open = await killed.startGeneration(attempt.work_attempt_id, "daemon-provider", 1);
    await killed.close();
    if (!receipt) return;
    const database = new DatabaseSync(paths.manifestPath);
    const bindings = new WorkerBindingStore(join(env.root, "worker-bindings.json"));
    bindings.attachDatabase(database);
    try {
      await bindings.recordExecutionBinding({ entry_id: id, room_id: entry.room_id, api_url: "http://127.0.0.1:9", grant_id: "grant-0",
        agent_key: `owner/${id}`, work_attempt_id: attempt.work_attempt_id, execution_generation_id: open.execution_generation_id, agent_session_id: "session" });
    } finally { database.close(); }
  };
  return { boot, put, grant, desire, generations, times, reopen, leaveOpenGeneration, starts,
    cleanup: async () => { for (const daemon of daemons) await daemon.stop().catch(() => undefined); await env.cleanup(); } };
}

/** The first read of the agent after its generation is saved fails, and so do the first `closingWrites` attempts to close it. */
function failLaunchAfterGeneration({ store, durability }: Internals, closingWrites: number): void {
  const read = store.getEntryWithVersion.bind(store);
  const startGeneration = durability.startGeneration.bind(durability);
  const recordTerminal = durability.recordTerminal.bind(durability);
  let failRead = false;
  let armed = true;
  durability.startGeneration = async (...args) => {
    const execution = await startGeneration(...args);
    failRead = armed;
    armed = false;
    return execution;
  };
  store.getEntryWithVersion = async (...args) => {
    if (failRead) { failRead = false; throw new Error("database is locked"); }
    return read(...args);
  };
  durability.recordTerminal = async (...args) => {
    if (closingWrites > 0) { closingWrites -= 1; throw new Error("closing write failed"); }
    return recordTerminal(...args);
  };
}

for (const closingWrites of [0, 1]) {
  test(`a read that fails after the generation is saved ${closingWrites ? "and a closing write that fails too do" : "does"} not block the agent`, async () => {
    const w = await world();
    try {
      const { daemon, internals } = await w.boot();
      failLaunchAfterGeneration(internals, closingWrites);
      await w.put();
      await admitDaemonInboxForProviderTest(daemon, id, entry.room_id);
      await w.grant();
      await eventually(async () => /scheduler failure/.test((await internals.store.getEntry(id))?.last_error ?? ""), "failed launch is reported", 10_000);
      assert.equal((await internals.store.getEntry(id))?.last_error, "convergence scheduler failure: database is locked", "the launch's own error is reported");
      assert.equal(w.starts.count, 0);
      assert.deepEqual(w.generations(), [{ generation: 1, cause: closingWrites ? null : "stopped" }]);

      await w.desire("stopped");
      await eventually(async () => (await internals.store.getEntry(id))?.observed_state === "stopped", "stop", 10_000);
      assert.deepEqual(w.generations(), [{ generation: 1, cause: "stopped" }], "nothing is left for purge to refuse");
      await w.desire("running");
      await eventually(async () => w.starts.count === 1, "the next Start launches", 10_000);
      assert.deepEqual(w.generations(), [{ generation: 1, cause: "stopped" }, { generation: 2, cause: null }]);
    } finally { await w.cleanup(); }
  });
}

for (const desired of ["running", "stopped"] as const) {
  test(`a restart repairs a ${desired} agent whose daemon was killed before the launch reached its provider`, async () => {
    const w = await world();
    try {
      const first = await w.boot();
      await w.put({ desired_state: desired, observed_state: desired === "running" ? "recovering" : "stopped",
        ...(desired === "running" ? { condition: "coordination_blocked", last_error: BLOCKED } : {}) });
      await admitDaemonInboxForProviderTest(first.daemon, id, entry.room_id);
      await first.daemon.stop();
      await w.leaveOpenGeneration(false);

      await w.boot();
      await eventually(async () => w.generations()[0]?.cause === "stopped", "startup closes the generation", 10_000);
      assert.equal(w.starts.count, 0);
      if (desired === "stopped") return;
      await w.grant();
      await eventually(async () => w.starts.count === 1, "the agent starts again", 10_000);
      assert.equal(w.generations().length, 2);
    } finally { await w.cleanup(); }
  });
}

test("an open generation whose launch may have reached its provider stays open and starts no second process", async () => {
  const w = await world();
  try {
    const first = await w.boot();
    await w.put();
    await admitDaemonInboxForProviderTest(first.daemon, id, entry.room_id);
    await first.daemon.stop();
    await w.leaveOpenGeneration(true);

    const { internals } = await w.boot();
    await w.grant();
    await eventually(async () => (await internals.store.getEntry(id))?.last_error === BLOCKED, "the agent is blocked", 10_000);
    await w.desire("stopped");
    await eventually(async () => (await internals.store.getEntry(id))?.observed_state === "stopped", "stop", 10_000);
    await w.desire("running");
    await eventually(async () => (await internals.store.getEntry(id))?.last_error === BLOCKED, "Start does not get past it", 10_000);
    assert.equal(w.starts.count, 0);
    assert.deepEqual(w.generations(), [{ generation: 1, cause: null }]);
  } finally { await w.cleanup(); }
});

const inOneHour = () => new Date(Date.now() + 3_600_000).toISOString();

for (const repair of ["succeeds", "fails"] as const) {
  test(`Stop finishes when the clock moved back and the repair ${repair}`, async () => {
    const w = await world();
    try {
      const first = await w.boot();
      await w.put({ observed_state: "recovering", condition: "coordination_blocked", last_error: BLOCKED });
      await admitDaemonInboxForProviderTest(first.daemon, id, entry.room_id);
      await first.daemon.stop();
      const startedAt = inOneHour();
      await w.leaveOpenGeneration(false, startedAt);

      const { internals } = await w.boot();
      if (repair === "fails") {
        // Reopen what startup closed, and refuse every closing write from here on.
        await eventually(async () => w.generations()[0]?.cause === "stopped", "startup repair", 10_000);
        internals.durability.recordTerminal = async () => { throw new Error("closing write failed"); };
        w.reopen();
      }
      await w.desire("stopped");
      await eventually(async () => (await internals.store.getEntry(id))?.observed_state === "stopped", "stop", 10_000);
      assert.equal((await internals.store.getEntry(id))?.last_error ?? null, null);
      assert.equal(w.starts.count, 0);
      if (repair === "fails") assert.deepEqual(w.generations(), [{ generation: 1, cause: null }]);
      else assert.deepEqual(w.times(), [startedAt, startedAt], "it ends no earlier than it started");
    } finally { await w.cleanup(); }
  });
}

test("a launch whose read fails after the clock moved back closes its generation and reports the read's error", async () => {
  const w = await world();
  try {
    const { daemon, internals } = await w.boot();
    failLaunchAfterGeneration(internals, 0);
    const startedAt = inOneHour();
    const clock = internals.durability as unknown as { now: () => string };
    clock.now = () => startedAt;
    await w.put();
    await admitDaemonInboxForProviderTest(daemon, id, entry.room_id);
    await w.grant();
    await eventually(async () => /scheduler failure/.test((await internals.store.getEntry(id))?.last_error ?? ""), "failed launch is reported", 10_000);
    assert.equal((await internals.store.getEntry(id))?.last_error, "convergence scheduler failure: database is locked");
    assert.deepEqual(w.times(), [startedAt, startedAt]);
  } finally { await w.cleanup(); }
});
