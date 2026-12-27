import "../../electron/__tests__/isolated-home.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { advanceReconciliationState } from "../reconciler-state.js";
import { SupervisedAgentDelivery, SupervisedRoomAuthorizationError } from "../supervised-agent-delivery.js";
import { SupervisedAgentInboxStore } from "../supervised-agent-inbox-store.js";
import {
  ProviderExecutionCoordinator,
  RETIREMENT_SETTLEMENT_WAIT_MS,
  type ProviderExecutionCoordinatorOptions,
} from "../provider-execution-coordinator.js";
import type { ProviderActionHandle, ProviderActionPort } from "../provider-action-port.js";
import type { DaemonManifestEntry } from "../types.js";
import type { WorkerSessionBinding } from "../worker-binding-store.js";
import type { InstalledHostGrant } from "../worker-runtime-custody.js";
import {
  baseEntry,
  returnedHandle,
  openModelHandle,
  claudeHandle,
  terminal,
  provider,
  harness,
} from "./provider-execution-coordinator.fixture.js";

test("typed durable terminal authority fences a stale live handle without reopening delivery", async () => {
  let runtime!: ReturnType<typeof harness>;
  let stopCalls = 0;
  let deliveryStarts = 0;
  const current = {
    ...baseEntry(),
    delivery_mode: "daemon_inbox" as const,
    observed_state: "failed" as const,
    provider_ref: {
      work_attempt_id: "attempt-1",
      execution_generation_id: "generation-1",
      provider_continuation_id: "continuation-1",
      provider_connection: returnedHandle.providerConnection,
    },
  };
  runtime = harness({
    entry: current,
    frozenAuthorityMode: "typed",
    provider: provider({
      stop: async currentHandle => {
        stopCalls += 1;
        return terminal(currentHandle);
      },
    }),
    currentInstallation: () => ({
      nonce: Symbol("installation"),
      listenerLeaseNonce: Symbol("lease"),
      entryId: "agent-1",
      handle: returnedHandle,
      executionGenerationId: "generation-1",
      workAttemptId: "attempt-1",
      providerContinuationId: "continuation-1",
      providerConnection: returnedHandle.providerConnection!,
      configurationRevision: 1,
      authorityMode: "typed",
    }),
  });
  runtime.liveHandles.set("agent-1", returnedHandle);
  runtime.executionGenerations.push({
    execution_generation_id: "generation-1",
    work_attempt_id: "attempt-1",
    started_at: "2026-08-26T00:00:00.000Z",
    actor: "test",
    generation: 1,
    terminal: null,
  });
  runtime.options.delivery.start = async () => { deliveryStarts += 1; };

  await runtime.coordinator.converge("agent-1");

  assert.equal(stopCalls, 1);
  assert.equal(deliveryStarts, 0);
  assert.equal(runtime.entry().observed_state, "failed",
    "raw handle state cannot overwrite durable typed terminal authority");
});

function typedLaneHarness(input: {
  handle: ProviderActionHandle;
  provider?: DaemonManifestEntry["provider"];
  port?: Partial<ProviderActionPort>;
  /** A runtime born before typed lifecycle keeps the mode it was born with. */
  authorityMode?: "typed" | "typed_shadow";
}) {
  const runtime = harness({
    entry: {
      ...baseEntry(),
      provider: input.provider ?? "codex",
      delivery_mode: "daemon_inbox" as const,
      // No execution fact reported the failure: the entry still looks alive.
      observed_state: "working" as const,
      provider_ref: {
        work_attempt_id: "attempt-1",
        execution_generation_id: "generation-1",
        provider_continuation_id: "continuation-1",
        provider_connection: input.handle.providerConnection,
      },
    },
    frozenAuthorityMode: input.authorityMode ?? "typed",
    provider: provider(input.port),
    currentInstallation: () => {
      const current = runtime.liveHandles.get("agent-1");
      return current ? {
        nonce: Symbol("installation"),
        listenerLeaseNonce: Symbol("lease"),
        entryId: "agent-1",
        handle: current,
        executionGenerationId: runtime.entry().provider_ref!.execution_generation_id,
        workAttemptId: "attempt-1",
        providerContinuationId: "continuation-1",
        providerConnection: current.providerConnection!,
        configurationRevision: 1,
        authorityMode: input.authorityMode ?? "typed",
      } : undefined;
    },
  });
  runtime.liveHandles.set("agent-1", input.handle);
  runtime.executionGenerations.push({
    execution_generation_id: "generation-1",
    work_attempt_id: "attempt-1",
    started_at: "2026-08-26T00:00:00.000Z",
    actor: "test",
    generation: 1,
    terminal: null,
  });
  return runtime;
}

test("a typed lane whose live handle reports failure is fenced even though no fact failed its entry", async () => {
  for (const [provider, live] of [["codex", returnedHandle], ["claude-code", claudeHandle], ["open-model", openModelHandle]] as const) {
    for (const observedState of ["failed", "stopped"] as const) {
      let stopCalls = 0;
      let deliveryStarts = 0;
      const runtime = typedLaneHarness({
        handle: { ...live, observedState },
        provider,
        port: { stop: async current => { stopCalls += 1; return terminal(current); } },
      });
      runtime.options.delivery.start = async () => { deliveryStarts += 1; };

      await runtime.coordinator.converge("agent-1");

      const label = `${provider} ${observedState}`;
      assert.equal(stopCalls, 1, `${label}: the unusable runtime is stopped so the reconciler can replace it`);
      assert.equal(deliveryStarts, 0, `${label}: delivery is not reopened on a runtime no turn can use`);
      assert.equal(runtime.entry().observed_state, "working",
        `${label}: the entry changes only when the exit is observed, as for any other terminal`);
    }
  }
});

function boundTypedLaneHarness(handle: ProviderActionHandle, authorityMode: "typed" | "typed_shadow" = "typed") {
  let stopCalls = 0;
  let mintCalls = 0;
  let deliveryStarts = 0;
  const runtime = typedLaneHarness({ handle, authorityMode, port: { stop: async current => { stopCalls += 1; return terminal(current); } } });
  const grant: InstalledHostGrant = {
    entryId: "agent-1", roomId: "room-1", agentKey: "owner/agent-1",
    grantId: "grant-1", supervisorGrant: "supervisor-secret", grantGeneration: 1,
    apiUrl: "https://letagents.test", daemonGeneration: 7, hostId: "host-1",
    installationId: "installation-1", expiresAt: "2099-01-01T00:00:00.000Z",
  };
  // The agent's room binding is exact and its bearer is not due for rotation.
  const binding: WorkerSessionBinding = {
    entry_id: "agent-1", room_id: "room-1", work_attempt_id: "attempt-1",
    execution_generation_id: "generation-1", agent_session_id: "session-1",
    credential_ref: "bearer-id", api_url: grant.apiUrl, room_cursor: null,
    last_sequence: 0, last_observed_at_ms: 0, updated_at: "2026-08-26T00:00:00.000Z",
  };
  runtime.options.bindings = {
    get: async () => binding,
    credentialFor: async () => "bearer-secret",
    supervisedWorkerSession: async () => null, openExecutionWithoutBinding: async () => null,
  };
  runtime.options.host = {
    ...runtime.options.host,
    requiresGrant: () => true,
    currentGrant: () => grant,
    ensureGrantFresh: async () => grant,
    bearerNeedsRotation: async () => false,
    mintSession: async () => { mintCalls += 1; throw new Error("no session may be minted here"); },
  };
  runtime.options.delivery.start = async () => { deliveryStarts += 1; };
  return { runtime, counts: () => ({ stopCalls, mintCalls, deliveryStarts }) };
}

test("convergence never mints a session for a bearer that is bound and not due for rotation", async () => {
  // Whatever woke it: the room may have ended the session on purpose, and
  // nothing here is allowed to mint the agent back in.
  const refused = boundTypedLaneHarness({ ...returnedHandle, observedState: "idle" });
  refused.runtime.options.delivery.roomRefusesAccess = () => true;
  await refused.runtime.coordinator.converge("agent-1");
  assert.deepEqual(refused.counts(), { stopCalls: 0, mintCalls: 0, deliveryStarts: 1 });

  // Handed off by the heartbeat because the runtime ended: fenced, not minted.
  const ended = boundTypedLaneHarness({ ...returnedHandle, observedState: "failed" });
  await ended.runtime.coordinator.converge("agent-1");
  assert.deepEqual(ended.counts(), { stopCalls: 1, mintCalls: 0, deliveryStarts: 0 });
});

test("while the room refuses the agent's bearer, a handle that ended without its entry ending is neither replaced nor minted for", async () => {
  // What the daemon sees after a room admin disconnects the agent: its bearer
  // is refused while its grant could still mint. The runtime then ends without
  // a fact reaching its entry, which is the case this change newly recovers.
  let roomRefuses = true;
  const ended = boundTypedLaneHarness({ ...returnedHandle, observedState: "failed" });
  ended.runtime.options.delivery.roomRefusesAccess = () => roomRefuses;
  for (let pass = 0; pass < 3; pass += 1) await ended.runtime.coordinator.converge("agent-1");
  assert.deepEqual(ended.counts(), { stopCalls: 0, mintCalls: 0, deliveryStarts: 0 },
    "the ended runtime is left as it is: replacing it would mint the agent back into the room");
  assert.equal(ended.runtime.liveHandles.size, 1);

  // The room accepts the agent again (a bearer rotated on schedule, or the
  // owner restarted it): the ended runtime is retired as usual.
  roomRefuses = false;
  await ended.runtime.coordinator.converge("agent-1");
  assert.deepEqual(ended.counts(), { stopCalls: 1, mintCalls: 0, deliveryStarts: 0 });

  // An entry that itself ended was retired before this change, refused or
  // not. That is not this change's to alter.
  const entryEnded = boundTypedLaneHarness({ ...returnedHandle, observedState: "failed" });
  entryEnded.runtime.setEntry({ ...entryEnded.runtime.entry(), observed_state: "failed" });
  entryEnded.runtime.options.delivery.roomRefusesAccess = () => true;
  await entryEnded.runtime.coordinator.converge("agent-1");
  assert.deepEqual(entryEnded.counts(), { stopCalls: 1, mintCalls: 0, deliveryStarts: 0 });

  // So was the ended handle of a lane born before typed lifecycle.
  const bornEarlier = boundTypedLaneHarness({ ...returnedHandle, observedState: "failed" }, "typed_shadow");
  bornEarlier.runtime.options.delivery.roomRefusesAccess = () => true;
  await bornEarlier.runtime.coordinator.converge("agent-1");
  assert.deepEqual(bornEarlier.counts(), { stopCalls: 1, mintCalls: 0, deliveryStarts: 0 });
});

test("a runtime that ended while its room refused the agent is replaced in the one pass the end of the refusal asks for", async () => {
  const root = mkdtempSync(join(tmpdir(), "letagents-refusal-ends-"));
  const inbox = new SupervisedAgentInboxStore(join(root, "daemon.sqlite"));
  const live = { ...returnedHandle, observedState: "idle" } as ProviderActionHandle & { observedState: ProviderActionHandle["observedState"] };
  const lane = boundTypedLaneHarness(live);
  let roomAccepts = false;
  let polls = 0;
  /** Each wake is one convergence pass, as the daemon wires it. */
  const passes: Array<Promise<void>> = [];
  const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
  const delivery = new SupervisedAgentDelivery(inbox, provider(), {
    poll: async ({ signal }) => {
      polls += 1;
      if (!roomAccepts) throw new SupervisedRoomAuthorizationError("Supervised room poll failed with HTTP 401.", 401);
      await pause(5, signal);
      return {};
    },
    publish: async () => { throw new Error("not used"); },
  }, async () => true, 10, undefined, (_delayMs, signal) => pause(2, signal),
  undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
  (agentId) => { passes.push(lane.runtime.coordinator.converge(agentId)); });
  lane.runtime.options.delivery.roomRefusesAccess = (entryId) => delivery.roomRefusesAccess(entryId);
  const until = async (check: () => boolean, label: string) => {
    for (let waited = 0; !check(); waited += 5) {
      assert.ok(waited < 3_000, label);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  try {
    await inbox.bootstrapCursor({ agent_id: "agent-1", room_id: "room-1", last_observed_message_id: "0" });
    await delivery.start({
      agentId: "agent-1", roomId: "room-1", provider: "codex", deliveryMode: "daemon_inbox", apiUrl: "https://letagents.test",
      agentSessionId: "session-1", bearer: "bearer-secret", executionGenerationId: "generation-1", daemonGeneration: 7, handle: live,
      workAttemptId: "attempt-1", providerContinuationId: "continuation-1", providerConnection: live.providerConnection ?? null,
    });
    await until(() => delivery.roomRefusesAccess("agent-1"), "the room refuses the agent");

    // The runtime ends while the refusal stands. A heartbeat hand-off finds it held.
    live.observedState = "failed";
    await lane.runtime.coordinator.converge("agent-1");
    assert.deepEqual(lane.counts(), { stopCalls: 0, mintCalls: 0, deliveryStarts: 0 });
    assert.equal(passes.length, 0, "the refusal itself asked for nothing");

    // The room accepts a poll again.
    roomAccepts = true;
    await until(() => passes.length > 0, "the end of the refusal wakes convergence");
    await Promise.all(passes);
    assert.deepEqual(lane.counts(), { stopCalls: 1, mintCalls: 0, deliveryStarts: 0 },
      "that one pass retires the ended runtime; it does not wait for a later heartbeat");
    const accepted = polls;
    await until(() => polls >= accepted + 5, "the room keeps accepting polls");
    assert.equal(passes.length, 1, "exactly one wake: the accepted polls that follow ask for nothing");
  } finally {
    await delivery.fenceAndDrain().catch(() => undefined);
    await inbox.close();
    rmSync(root, { recursive: true, force: true });
  }
});

/** An inbox head: by default a message with a turn started and no result saved. */
const inboxHead = (state: string, turn: { provider_turn_id: string | null; outcome: string | null } = { provider_turn_id: "turn-1", outcome: null }) =>
  (async () => ({ state, source_message_id: "1", ...turn })) as unknown as ProviderExecutionCoordinatorOptions["inbox"]["head"];

test("an ended runtime is retired only once its in-flight message is recorded, or its bounded wait has run out", async () => {
  // A typed lane whose entry no fact told (`working`), one whose entry a fact
  // did tell (`failed`), and a lane born before typed lifecycle, which takes
  // its state from the handle. In each a stop now would land before the
  // provider's result for the turn is saved.
  for (const [authorityMode, entryState] of [["typed", "working"], ["typed", "failed"], ["typed_shadow", "working"]] as const) {
    for (const ending of ["the turn is recorded", "the result never comes"] as const) {
      const label = `${authorityMode} lane, ${entryState} entry, ${ending}`;
      let nowMs = 10_000_000;
      let stopCalls = 0;
      let head = inboxHead("awaiting_result");
      const delays: number[] = [];
      const runtime = typedLaneHarness({
        handle: { ...returnedHandle, observedState: "failed" },
        port: { stop: async current => { stopCalls += 1; return terminal(current); } },
        authorityMode,
      });
      runtime.setEntry({ ...runtime.entry(), observed_state: entryState });
      const coordinator = new ProviderExecutionCoordinator({ ...runtime.options,
        nowMs: () => nowMs,
        inbox: { ...runtime.options.inbox, head: (entryId) => head(entryId) },
        setTimeout: ((_callback: () => void, delay: number) => { delays.push(delay); return { unref() {} }; }) as unknown as typeof setTimeout,
        clearTimeout: (() => {}) as typeof clearTimeout,
      });

      await coordinator.converge("agent-1");
      assert.equal(stopCalls, 0, `${label}: the runtime is left while its turn is not recorded`);
      assert.deepEqual(delays, [RETIREMENT_SETTLEMENT_WAIT_MS], `${label}: convergence comes back when the wait runs out`);

      // A pass inside the wait, as each heartbeat hand-off is, extends nothing.
      nowMs += RETIREMENT_SETTLEMENT_WAIT_MS - 1;
      await coordinator.converge("agent-1");
      assert.equal(stopCalls, 0, `${label}: still inside the one wait`);

      // Recorded: the failed message is settled and the next one is at the head.
      if (ending === "the turn is recorded") head = inboxHead("pending", { provider_turn_id: null, outcome: null });
      else nowMs += 1;
      await coordinator.converge("agent-1");
      assert.equal(stopCalls, 1, `${label}: the runtime is retired`);
    }
  }
});

test("only a message whose turn has no saved result holds an ended runtime", async () => {
  const started = { provider_turn_id: "turn-1", outcome: null };
  const untouched = { provider_turn_id: null, outcome: null };
  for (const [label, head, held] of [
    ["dispatching", inboxHead("dispatching", started), true],
    ["dispatching, its turn id not saved yet", inboxHead("dispatching", untouched), true],
    ["awaiting its result", inboxHead("awaiting_result", started), true],
    ["recovering its result", inboxHead("result_recovery", started), true],
    // A delivery lane torn down under its turn hands the started turn back.
    ["pending with a started turn", inboxHead("pending", started), true],
    ["pending, never started", inboxHead("pending", untouched), false],
    ["pending with its result saved", inboxHead("pending", { provider_turn_id: "turn-1", outcome: "reply" }), false],
    // Its result is saved; only the reply is still to be posted.
    ["publishing", inboxHead("publishing", { provider_turn_id: "turn-1", outcome: "reply" }), false],
    // Waiting for its owner, with nothing coming.
    ["blocked with a started turn", inboxHead("blocked", started), false],
    ["retryable", inboxHead("retryable", untouched), false],
    ["an empty inbox", (async () => null) as ProviderExecutionCoordinatorOptions["inbox"]["head"], false],
  ] as const) {
    let stopCalls = 0;
    const runtime = typedLaneHarness({
      handle: { ...returnedHandle, observedState: "failed" },
      port: { stop: async current => { stopCalls += 1; return terminal(current); } },
    });
    runtime.options.inbox.head = head;
    await runtime.coordinator.converge("agent-1");
    assert.equal(stopCalls, held ? 0 : 1, label);
  }
});

test("the wait for an ended runtime's turn belongs to that runtime, not to its agent", async () => {
  let nowMs = 10_000_000;
  let stopCalls = 0;
  const runtime = typedLaneHarness({
    handle: { ...returnedHandle, observedState: "failed" },
    port: { stop: async current => { stopCalls += 1; return terminal(current); } },
  });
  const coordinator = new ProviderExecutionCoordinator({ ...runtime.options,
    nowMs: () => nowMs,
    inbox: { ...runtime.options.inbox, head: inboxHead("dispatching") },
    setTimeout: (() => ({ unref() {} })) as unknown as typeof setTimeout,
    clearTimeout: (() => {}) as typeof clearTimeout,
  });
  await coordinator.converge("agent-1");
  nowMs += RETIREMENT_SETTLEMENT_WAIT_MS;
  await coordinator.converge("agent-1");
  assert.equal(stopCalls, 1, "the first runtime's wait ran out");

  // Its replacement ends too, much later, again while holding a turn.
  runtime.liveHandles.set("agent-1", { ...returnedHandle, observedState: "failed" });
  nowMs += 10 * RETIREMENT_SETTLEMENT_WAIT_MS;
  await coordinator.converge("agent-1");
  assert.equal(stopCalls, 1, "it gets its own wait, not the one that already ran out");
  nowMs += RETIREMENT_SETTLEMENT_WAIT_MS;
  await coordinator.converge("agent-1");
  assert.equal(stopCalls, 2, "and is retired when that one runs out");
});

test("a typed lane keeps a live handle that works, and Cursor's ended handle stays with its exit path", async () => {
  for (const candidate of [
    { name: "working Codex", provider: "codex" as const, handle: { ...returnedHandle, observedState: "working" as const } },
    { name: "idle Codex", provider: "codex" as const, handle: { ...returnedHandle, observedState: "idle" as const } },
    { name: "stopping Codex", provider: "codex" as const, handle: { ...returnedHandle, observedState: "stopping" as const } },
    { name: "failed Cursor", provider: "cursor" as const, handle: {
      ...returnedHandle, observedState: "failed" as const,
      providerConnection: { kind: "cursor_cli" as const, pid: 4242, processIdentity: "birth-4242" },
    } },
  ]) {
    let stopCalls = 0;
    let deliveryStarts = 0;
    const runtime = typedLaneHarness({
      handle: candidate.handle,
      provider: candidate.provider,
      port: { stop: async current => { stopCalls += 1; return terminal(current); } },
    });
    runtime.options.delivery.start = async () => { deliveryStarts += 1; };

    await runtime.coordinator.converge("agent-1");

    assert.equal(stopCalls, 0, candidate.name);
    assert.equal(deliveryStarts, 1, candidate.name);
  }
});

// Coordinator rules only: this harness has no execution capture. With real
// capture a replacement can stop earlier, visibly blocked on its readiness
// evidence. A provider that merely refuses a turn never comes here at all;
// its runtime does not end.
test("a typed runtime that keeps ending is replaced once per ending, after its backoff, until the crash-loop limit", async () => {
  let nowMs = 10_000_000;
  let stopCalls = 0;
  let launches = 0;
  const birth = (n: number): ProviderActionHandle => ({
    ...returnedHandle, pid: 5000 + n, observedState: "idle",
    providerConnection: { kind: "codex_app_server", url: `http://127.0.0.1:${5000 + n}`, pid: 5000 + n, processIdentity: `birth-${5000 + n}` },
  });
  const launch = async () => { launches += 1; return birth(launches); };
  const runtime = typedLaneHarness({
    handle: birth(0),
    port: {
      capabilities: async () => ({ deliveryModes: ["daemon_inbox"], resume: true, midTurnInjection: false,
        transcriptAccess: true, permissionPromptBridging: false, survivesRestart: true }),
      attach: async () => null,
      stop: async current => { stopCalls += 1; return terminal(current); },
      resume: launch,
      spawn: launch,
    },
  });
  runtime.options.nowMs = () => nowMs;
  runtime.setEntry({ ...runtime.entry(), observed_state: "idle" });

  // Each round is one ended runtime: its handle reports failed with no fact
  // reaching the entry, convergence fences it, and its exit is observed as a
  // failed edge the same way the terminal coordinator records one.
  for (let ending = 1; ending <= 5; ending += 1) {
    const live = runtime.liveHandles.get("agent-1")!;
    (live as { observedState: ProviderActionHandle["observedState"] }).observedState = "failed";
    await runtime.coordinator.converge("agent-1");
    assert.equal(stopCalls, ending, "each failed runtime is stopped exactly once");
    runtime.liveHandles.delete("agent-1");
    for (const generation of runtime.executionGenerations) {
      generation.terminal ??= runtime.options.terminalPayload(terminal(live), "test");
    }
    runtime.setEntry({ ...runtime.entry(), observed_state: "failed",
      reconciliation: advanceReconciliationState(runtime.entry().reconciliation, "failed", nowMs) });

    await runtime.coordinator.converge("agent-1");
    assert.equal(launches, ending - 1, "no replacement starts before the restart backoff elapses");

    nowMs += 10_000;
    await runtime.coordinator.converge("agent-1");
    if (ending < 5) {
      assert.equal(launches, ending, "one replacement per failed runtime");
      assert.equal(runtime.liveHandles.get("agent-1")?.pid, 5000 + ending);
      runtime.setEntry({ ...runtime.entry(), observed_state: "idle",
        reconciliation: advanceReconciliationState(runtime.entry().reconciliation, "idle", nowMs) });
    }
  }

  assert.equal(launches, 4, "the fifth failure inside the window starts nothing");
  assert.equal(runtime.liveHandles.size, 0);
  assert.equal(runtime.entry().observed_state, "failed");
  assert.equal(runtime.entry().condition, "quarantined", "the owner sees a failed, quarantined agent");
  nowMs += 60_000;
  await runtime.coordinator.converge("agent-1");
  assert.equal(launches, 4, "a quarantined agent is not restarted again");
  assert.equal(stopCalls, 5);
});
