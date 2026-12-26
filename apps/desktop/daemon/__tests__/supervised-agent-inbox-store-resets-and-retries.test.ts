import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SupervisedAgentInboxStore } from "../supervised-agent-inbox-store.js";
import { executionRuntimeStorageIdentity } from "../execution-shadow-store.js";
import { seedBoundedMcpEffectRow } from "./helpers/bounded-effect-seed.js";
import {
  TEST_PROVIDER_TURN_AUTHORITY,
  fixture,
} from "./supervised-agent-inbox-store.fixture.js";

test("an exact never-dispatched provider turn can be atomically reset without consuming an attempt", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-02T00:00:00.000Z");
    const [item] = await store.ingestPoll({
      agent_id: "cursor-agent", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "hello" }, activation: {} }],
    });
    await store.claimHead("cursor-agent");
    await store.checkpointDispatchIntent(item!.inbox_item_id);
    const started = await store.checkpointTurnStarted(item!.inbox_item_id, "cursor:prepared-only", TEST_PROVIDER_TURN_AUTHORITY);
    assert.equal(started.attempt_count, 1);
    assert.deepEqual(await store.providerTurnBinding(item!.inbox_item_id), {
      inbox_item_id: item!.inbox_item_id,
      agent_id: "cursor-agent",
      room_id: "room",
      provider_turn_id: "cursor:prepared-only",
      ...TEST_PROVIDER_TURN_AUTHORITY,
    });
    const idempotent = await store.checkpointTurnStarted(item!.inbox_item_id, "cursor:prepared-only", TEST_PROVIDER_TURN_AUTHORITY);
    assert.equal(idempotent.attempt_count, 1, "an exact checkpoint retry never consumes another attempt");
    await assert.rejects(() => store.checkpointTurnStarted(item!.inbox_item_id, "cursor:prepared-only", {
      ...TEST_PROVIDER_TURN_AUTHORITY,
      provider_continuation_id: "different-continuation",
    }), /durable authority binding/);

    const { item: reset, attempt } = await store.recordRetryFailure(item!.inbox_item_id, {
      domain: "pre_dispatch", error: "wrapper never started", resetUndispatchedTurnId: "cursor:prepared-only",
    });
    assert.equal(attempt, 1);
    assert.equal(reset.state, "pending");
    assert.equal(reset.provider_turn_id, null);
    assert.equal(reset.attempt_count, 0);
    assert.equal(await store.providerTurnBinding(item!.inbox_item_id), null, "reset removes the exact recovery authority with the turn id");
    assert.equal((await store.claimHead("cursor-agent"))?.inbox_item_id, item!.inbox_item_id);
    await assert.rejects(
      store.recordRetryFailure(item!.inbox_item_id, { domain: "pre_dispatch", error: "wrong turn", resetUndispatchedTurnId: "cursor:different" }),
      /does not match the exact in-flight provider turn/,
    );
    const timeline = (await store.receipts("cursor-agent"))[0]!.timeline;
    assert.equal(timeline.some((event) => event.phase === "retry_scheduled"), true);
    await store.close();
  } finally { await env.cleanup(); }
});

test("an undispatched reset refuses compact effect evidence without erasing turn authority", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-02T00:00:00.000Z");
    const [item] = await store.ingestPoll({
      agent_id: "cursor-tombstone", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "hello" }, activation: {} }],
    });
    await store.claimHead("cursor-tombstone");
    await store.checkpointDispatchIntent(item!.inbox_item_id);
    await store.checkpointTurnStarted(item!.inbox_item_id, "cursor:compacted-effect", TEST_PROVIDER_TURN_AUTHORITY);

    const evidence = new DatabaseSync(env.database);
    try {
      evidence.prepare(`INSERT INTO effect_tombstones
        (effect_id,agent_id,room_id,execution_generation_id,provider_turn_id,mcp_request_id,
         tool_name,request_sha256,request_bytes,mutation,state,result_json,error,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        "compacted-effect", "cursor-tombstone", "room", TEST_PROVIDER_TURN_AUTHORITY.origin_execution_generation_id,
        "cursor:compacted-effect", "request-1", "send_message", "0".repeat(64), 2, 1, "uncertain", null,
        "The mutating tool may have completed.", "2026-08-02T00:00:00.000Z", "2026-08-02T00:00:00.000Z",
      );
    } finally { evidence.close(); }

    await assert.rejects(
      store.recordRetryFailure(item!.inbox_item_id, { domain: "pre_dispatch", error: "effect exists", resetUndispatchedTurnId: "cursor:compacted-effect" }),
      /terminal or effect evidence/,
    );
    const preserved = await store.inboxForProviderTurn("cursor-tombstone", "cursor:compacted-effect");
    assert.equal(preserved?.state, "dispatching");
    assert.equal(preserved?.attempt_count, 1);
    assert.ok(await store.providerTurnBinding(item!.inbox_item_id),
      "refusing reset preserves exact recovery authority for the evidenced turn");
    await store.close();
  } finally { await env.cleanup(); }
});

test("an undispatched reset ignores compact evidence from an older execution generation", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-02T00:00:00.000Z");
    const [item] = await store.ingestPoll({
      agent_id: "cursor-reused-turn", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "hello" }, activation: {} }],
    });
    await store.claimHead("cursor-reused-turn");
    await store.checkpointDispatchIntent(item!.inbox_item_id);
    const currentAuthority = {
      ...TEST_PROVIDER_TURN_AUTHORITY,
      origin_execution_generation_id: "execution-generation-current",
    };
    await store.checkpointTurnStarted(item!.inbox_item_id, "cursor:reused-turn", currentAuthority);

    const evidence = new DatabaseSync(env.database);
    try {
      evidence.prepare(`INSERT INTO effect_tombstones
        (effect_id,agent_id,room_id,execution_generation_id,provider_turn_id,mcp_request_id,
         tool_name,request_sha256,request_bytes,mutation,state,result_json,error,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        "old-generation-effect", "cursor-reused-turn", "room", "execution-generation-old",
        "cursor:reused-turn", "request-old", "send_message", "0".repeat(64), 2, 1, "uncertain", null,
        "Old generation evidence.", "2026-08-02T00:00:00.000Z", "2026-08-02T00:00:00.000Z",
      );
    } finally { evidence.close(); }

    const { item: reset } = await store.recordRetryFailure(item!.inbox_item_id, {
      domain: "pre_dispatch", error: "wrapper never started", resetUndispatchedTurnId: "cursor:reused-turn",
    });
    assert.equal(reset.state, "pending");
    assert.equal(reset.provider_turn_id, null);
    assert.equal(reset.attempt_count, 0);
    assert.equal(await store.providerTurnBinding(item!.inbox_item_id), null);
    await store.close();
  } finally { await env.cleanup(); }
});

test("undispatched reset atomically archives an exited lost Cursor runtime and rejects every boundary mismatch without altering authority", async () => {
  const at = "2026-08-02T00:00:00.000Z";
  const atMs = Date.parse(at);

  const seedCase = async (options: {
    agentId: string;
    provider?: "cursor" | "codex";
    runtimeState?: "starting" | "ready" | "exited";
    turnState?: "none" | "active" | "terminal" | "lost";
    sideEffects?: "none" | "possible" | "observed";
    runRoomId?: string;
    runGenerationId?: string;
    runContinuationId?: string;
    runWorkspaceId?: string;
    extraRunOnRuntime?: boolean;
    executionFact?: boolean;
    pendingRecovery?: boolean;
    liveAgentPointsToRuntime?: boolean;
    agentProvider?: "cursor" | "codex";
    agentConnectionJson?: string | null;
    agentExecutionGenerationId?: string | null;
    observerSourceId?: string | null;
    omitObserverSourceRow?: boolean;
    observerMaxSequence?: number;
    observerPendingLifecycleFactId?: string | null;
    terminalResult?: boolean;
    effectRow?: boolean;
    tombstoneRow?: boolean;
    itemOutcome?: string | null;
    priorPreDispatchFailures?: number;
  }) => {
    const env = await fixture();
    const store = new SupervisedAgentInboxStore(env.database, () => at);
    const roomId = "room";
    const workAttemptId = TEST_PROVIDER_TURN_AUTHORITY.work_attempt_id;
    const generationId = TEST_PROVIDER_TURN_AUTHORITY.origin_execution_generation_id;
    const continuationId = TEST_PROVIDER_TURN_AUTHORITY.provider_continuation_id;
    const providerTurnId = `cursor:turn:${options.agentId}`;
    const [item] = await store.ingestPoll({
      agent_id: options.agentId,
      room_id: roomId,
      last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "hello" }, activation: {} }],
    });
    assert.ok(item);
    await store.claimHead(options.agentId);
    await store.checkpointDispatchIntent(item.inbox_item_id);
    await store.checkpointTurnStarted(item.inbox_item_id, providerTurnId, TEST_PROVIDER_TURN_AUTHORITY);

    const db = new DatabaseSync(env.database);
    db.exec("PRAGMA foreign_keys=ON");
    const runGen = options.runGenerationId ?? generationId;
    const runRoom = options.runRoomId ?? roomId;
    const runCont = options.runContinuationId ?? continuationId;
    const runWorkspace = options.runWorkspaceId ?? workAttemptId;
    const runtimeProvider = options.provider ?? "cursor";
    const runtimeState = options.runtimeState ?? "exited";
    const turnState = options.turnState ?? "lost";
    const sideEffects = options.sideEffects ?? "none";
    const birth = { kind: "cursor_cli" as const, pid: 7771, processIdentity: `birth-${options.agentId}` };
    const runtimeId = executionRuntimeStorageIdentity(options.agentId, runGen, birth.kind, birth.pid, birth.processIdentity);
    const attemptId = `attempt-${options.agentId}`;
    const turnRowId = `turn-${options.agentId}`;
    try {
      db.prepare("INSERT OR IGNORE INTO execution_generations VALUES(?,?,?)").run(runGen, options.agentId, atMs);
      db.prepare(`INSERT INTO execution_runtime_generations
        (runtime_generation_id,execution_generation_id,agent_id,provider,authority_mode,runtime_state,control_state,continuation_state,config_revision,created_at_ms,ended_at_ms)
        VALUES(?,?,?,?,'typed',?,'lost','available',1,?,?)`)
        .run(runtimeId, runGen, options.agentId, runtimeProvider, runtimeState, atMs, runtimeState === "exited" ? atMs + 10 : null);
      db.prepare(`INSERT INTO execution_message_attempts(attempt_id,agent_id,room_id,source_message_id,state,created_at_ms)
        VALUES(?,?,?,?,'active',?)`).run(attemptId, options.agentId, runRoom, "1", atMs);
      db.prepare("INSERT INTO execution_attempt_generations VALUES(?,?,?,?,?,?)")
        .run(attemptId, options.agentId, runRoom, runGen, runWorkspace, atMs);
      db.prepare(`INSERT INTO runs
        (turn_id,attempt_id,agent_id,room_id,execution_generation_id,runtime_generation_id,provider_continuation_id,provider_turn_id,state,side_effects,created_at_ms,ended_at_ms)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(turnRowId, attemptId, options.agentId, runRoom, runGen, runtimeId, runCont, providerTurnId,
          turnState, sideEffects, atMs, turnState === "terminal" || turnState === "lost" ? atMs + 5 : null);
      const observerSourceId = options.observerSourceId !== undefined ? options.observerSourceId : `src-${options.agentId}`;
      const observerMaxSeq = options.observerMaxSequence ?? 3;
      const pendingLifecycleFactId = options.observerPendingLifecycleFactId ?? null;
      db.prepare(`INSERT INTO execution_observers
        (agent_id,execution_generation_id,runtime_generation_id,observer_execution_generation_id,observer_runtime_generation_id,daemon_generation_id,observer_epoch,last_source_sequence,max_observed_sequence,recovery_turn_id,bound_at_ms,source_id,pending_lifecycle_fact_id)
        VALUES(?,?,?,?,?,?,1,3,?,NULL,?,?,?)`)
        .run(options.agentId, runGen, runtimeId, runGen, runtimeId, "1", observerMaxSeq, atMs, observerSourceId, pendingLifecycleFactId);
      if (observerSourceId !== null && !options.omitObserverSourceRow) {
        db.prepare("INSERT INTO execution_observer_sources(agent_id,source_id) VALUES(?,?)").run(options.agentId, observerSourceId);
      }
      const connectionJson = options.agentConnectionJson !== undefined
        ? options.agentConnectionJson
        : JSON.stringify(options.liveAgentPointsToRuntime
          ? birth
          : { kind: "cursor_cli", pid: null, processIdentity: null });
      const agentExecGen = options.agentExecutionGenerationId !== undefined ? options.agentExecutionGenerationId : generationId;
      db.prepare(`INSERT INTO agents(agent_id,sort_order,version,created_by,created_at,display_name,room_id,provider,charter,config_revision,runtime_configuration_revision,desired_state,observed_state,condition,work_attempt_id,provider_work_attempt_id,provider_continuation_id,provider_execution_generation_id,provider_connection_json)
        VALUES(?,0,1,'owner',?,'Agent',?,?,'charter',1,1,'running','idle','none',?,?,?,?,?)`)
        .run(options.agentId, at, roomId, options.agentProvider ?? "cursor", workAttemptId, workAttemptId, continuationId, agentExecGen, connectionJson);

      if (options.extraRunOnRuntime) {
        const extraAttempt = `attempt-extra-${options.agentId}`;
        db.prepare(`INSERT INTO execution_message_attempts(attempt_id,agent_id,room_id,source_message_id,state,created_at_ms)
          VALUES(?,?,?,?,'active',?)`).run(extraAttempt, options.agentId, runRoom, "2", atMs);
        db.prepare("INSERT INTO execution_attempt_generations VALUES(?,?,?,?,?,?)")
          .run(extraAttempt, options.agentId, runRoom, runGen, runWorkspace, atMs);
        db.prepare(`INSERT INTO runs
          (turn_id,attempt_id,agent_id,room_id,execution_generation_id,runtime_generation_id,provider_continuation_id,provider_turn_id,state,side_effects,created_at_ms,ended_at_ms)
          VALUES(?,?,?,?,?,?,?,?,'terminal','none',?,?)`)
          .run(`turn-extra-${options.agentId}`, extraAttempt, options.agentId, runRoom, runGen, runtimeId, runCont, "cursor:other-turn", atMs, atMs + 2);
      }
      if (options.executionFact) {
        db.prepare(`INSERT INTO execution_facts
          (fact_id,agent_id,execution_generation_id,runtime_generation_id,observer_execution_generation_id,observer_runtime_generation_id,observer_epoch,source_sequence,turn_id,execution_id,domain,kind,operation,side_effects,observed_at_ms)
          VALUES(?,?,?,?,?,?,1,1,?,'exec-1','execution','started','command','none',?)`)
          .run(`fact-${options.agentId}`, options.agentId, runGen, runtimeId, runGen, runtimeId, turnRowId, atMs + 1);
      }
      if (options.pendingRecovery) {
        db.prepare("INSERT INTO agent_runtime_recoveries VALUES(?,?,?,?,?,'resume','prepared',?,NULL,?,?)")
          .run(`pending-${options.agentId}`, options.agentId, roomId, runGen, runtimeId, JSON.stringify({ work_attempt_id: workAttemptId, execution_generation_id: runGen, provider_continuation_id: runCont, provider_connection: null }), at, at);
      }
      if (options.terminalResult) {
        db.prepare(`INSERT INTO supervised_agent_terminal_results
          (inbox_item_id,agent_id,execution_generation_id,provider_turn_id,outcome,normalized_text,evidence_source,terminal_evidence_json,observed_at,updated_at)
          VALUES(?,?,?,?,'no_reply',NULL,'stream','{}',?,?)`)
          .run(item.inbox_item_id, options.agentId, generationId, providerTurnId, at, at);
      }
      if (options.effectRow) {
        seedBoundedMcpEffectRow(db, {
          id: `eff-${options.agentId}`,
          agent_id: options.agentId,
          room_id: roomId,
          execution_generation_id: generationId,
          provider_turn_id: providerTurnId,
          mcp_request_id: "req-1",
          tool_name: "send_message",
          state: "completed",
        });
      }
      if (options.tombstoneRow) {
        db.prepare(`INSERT INTO effect_tombstones
          (effect_id,agent_id,room_id,execution_generation_id,provider_turn_id,mcp_request_id,tool_name,request_sha256,request_bytes,mutation,state,result_json,error,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(`tomb-${options.agentId}`, options.agentId, roomId, generationId, providerTurnId, "req-1", "send_message", "0".repeat(64), 2, 1, "uncertain", null, "uncertain", at, at);
      }
      if (options.itemOutcome) {
        db.prepare("UPDATE inbox_items SET outcome=? WHERE inbox_item_id=?").run(options.itemOutcome, item.inbox_item_id);
      }
      for (let i = 1; i <= (options.priorPreDispatchFailures ?? 0); i += 1) {
        db.prepare(`INSERT INTO supervised_agent_inbox_events(inbox_item_id,event_sequence,idempotency_key,phase,observed_at,detail)
          VALUES(?,?,?,?,?,?)`).run(item.inbox_item_id, 100 + i, `retry_failure:pre_dispatch:${i}`, "retry_scheduled", at, `prior ${i}`);
      }
    } finally {
      db.close();
    }
    return { env, store, item, providerTurnId, runtimeId };
  };

  // 1. Happy path: exact exited lost Cursor runtime is atomically archived with the inbox reset.
  {
    const c = await seedCase({ agentId: "cursor-ok" });
    try {
      const { item: reset, attempt } = await c.store.recordRetryFailure(c.item.inbox_item_id, {
        domain: "pre_dispatch", error: "wrapper not started", resetUndispatchedTurnId: c.providerTurnId,
      });
      assert.equal(attempt, 1);
      assert.equal(reset.state, "pending");
      assert.equal(reset.provider_turn_id, null);
      assert.equal(reset.attempt_count, 0);
      assert.equal(await c.store.providerTurnBinding(c.item.inbox_item_id), null);
      const check = new DatabaseSync(c.env.database);
      try {
        const rec = check.prepare("SELECT phase,mode,runtime_generation_id,observer_json FROM agent_runtime_recoveries WHERE agent_id=?")
          .get("cursor-ok") as { phase: string; mode: string; runtime_generation_id: string; observer_json: string | null };
        assert.equal(rec.phase, "complete");
        assert.equal(rec.mode, "resume");
        assert.equal(rec.runtime_generation_id, c.runtimeId);
        assert.equal((JSON.parse(rec.observer_json!) as { observer_epoch: number }).observer_epoch, 1);
        const obs = check.prepare("SELECT observer_epoch FROM execution_observers WHERE agent_id=?").get("cursor-ok") as { observer_epoch: number };
        assert.equal(obs.observer_epoch, 2);
      } finally { check.close(); }
      await c.store.close();
    } finally { await c.env.cleanup(); }
  }

  // 2. Every fail-closed rejection rolls back the entire transaction and preserves original authority untouched.
  const rejections: Array<{ label: string; opts: Parameters<typeof seedCase>[0]; pattern: RegExp; expectPendingCount?: number }> = [
    { label: "runtime not exited (ready)", opts: { agentId: "rej-ready", runtimeState: "ready" }, pattern: /already recorded as exited/ },
    { label: "runtime not exited (starting)", opts: { agentId: "rej-starting", runtimeState: "starting" }, pattern: /already recorded as exited/ },
    { label: "turn active", opts: { agentId: "rej-active", turnState: "active" }, pattern: /lost turn with no recorded side effects/ },
    { label: "turn terminal", opts: { agentId: "rej-terminal", turnState: "terminal" }, pattern: /lost turn with no recorded side effects/ },
    { label: "turn none", opts: { agentId: "rej-none", turnState: "none" }, pattern: /lost turn with no recorded side effects/ },
    { label: "side effects possible", opts: { agentId: "rej-se-possible", sideEffects: "possible" }, pattern: /lost turn with no recorded side effects/ },
    { label: "side effects observed", opts: { agentId: "rej-se-observed", sideEffects: "observed" }, pattern: /lost turn with no recorded side effects/ },
    { label: "recorded execution activity", opts: { agentId: "rej-exec-fact", executionFact: true }, pattern: /recorded execution activity/ },
    { label: "wrong provider (codex run on cursor agent)", opts: { agentId: "rej-codex", provider: "codex", agentProvider: "cursor" }, pattern: /exact bound turn authority/ },
    { label: "wrong generation", opts: { agentId: "rej-gen", runGenerationId: "other-generation" }, pattern: /exact bound turn authority/ },
    { label: "wrong room", opts: { agentId: "rej-room", runRoomId: "other-room" }, pattern: /exact bound turn authority/ },
    { label: "wrong continuation", opts: { agentId: "rej-cont", runContinuationId: "other-continuation" }, pattern: /exact bound turn authority/ },
    { label: "wrong workspace", opts: { agentId: "rej-ws", runWorkspaceId: "other-attempt" }, pattern: /exact bound turn authority/ },
    { label: "second turn on same runtime", opts: { agentId: "rej-extra-run", extraRunOnRuntime: true }, pattern: /carrying another turn/ },
    { label: "pending runtime recovery", opts: { agentId: "rej-pending-rec", pendingRecovery: true }, pattern: /runtime recovery is pending/, expectPendingCount: 1 },
    { label: "live agent still points to runtime", opts: { agentId: "rej-live-ref", liveAgentPointsToRuntime: true }, pattern: /still referenced by the live agent/ },
    { label: "non-cursor agent row with cursor run", opts: { agentId: "rej-agent-provider", agentProvider: "codex", provider: "cursor" }, pattern: /requires a Cursor agent/ },
    { label: "partial non-idle agent connection json", opts: { agentId: "rej-partial-conn", agentConnectionJson: JSON.stringify({ kind: "cursor_cli", pid: 7771, processIdentity: null }) }, pattern: /could not verify the live agent connection/ },
    { label: "empty object agent connection json", opts: { agentId: "rej-empty-conn", agentConnectionJson: "{}" }, pattern: /could not verify the live agent connection/ },
    { label: "live cursor connection missing execution generation", opts: { agentId: "rej-missing-gen", liveAgentPointsToRuntime: true, agentExecutionGenerationId: null }, pattern: /could not verify the live agent connection/ },
    { label: "non-string processIdentity in agent connection json", opts: { agentId: "rej-bad-identity-type", agentConnectionJson: JSON.stringify({ kind: "cursor_cli", pid: 7771, processIdentity: 123 }) }, pattern: /could not verify the live agent connection/ },
    { label: "gapped execution observer", opts: { agentId: "rej-gapped-obs", observerMaxSequence: 5 }, pattern: /incomplete or unverified observer/ },
    { label: "null source_id execution observer", opts: { agentId: "rej-null-src", observerSourceId: null }, pattern: /incomplete or unverified observer/ },
    { label: "unverified source_id missing from observer sources", opts: { agentId: "rej-unverified-src", omitObserverSourceRow: true }, pattern: /incomplete or unverified observer/ },
    { label: "pending lifecycle projection on observer", opts: { agentId: "rej-pending-lifecycle", observerPendingLifecycleFactId: "fact-pending" }, pattern: /incomplete or unverified observer/ },
    { label: "terminal result present", opts: { agentId: "rej-term-res", terminalResult: true }, pattern: /terminal or effect evidence/ },
    { label: "effect row present", opts: { agentId: "rej-effect", effectRow: true }, pattern: /terminal or effect evidence/ },
    { label: "effect tombstone present", opts: { agentId: "rej-tomb", tombstoneRow: true }, pattern: /terminal or effect evidence/ },
    { label: "inbox outcome present", opts: { agentId: "rej-outcome", itemOutcome: JSON.stringify({ kind: "no_reply" }) }, pattern: /terminal or effect evidence/ },
  ];

  for (const { label, opts, pattern, expectPendingCount = 0 } of rejections) {
    const c = await seedCase(opts);
    try {
      await assert.rejects(
        c.store.recordRetryFailure(c.item.inbox_item_id, {
          domain: "pre_dispatch", error: `reject ${label}`, resetUndispatchedTurnId: c.providerTurnId,
        }),
        pattern,
        label,
      );
      const preserved = await c.store.get(c.item.inbox_item_id);
      assert.equal(preserved?.state, "dispatching", `${label}: inbox state unchanged`);
      assert.equal(preserved?.provider_turn_id, c.providerTurnId, `${label}: provider_turn_id preserved`);
      assert.equal(preserved?.attempt_count, 1, `${label}: attempt_count preserved`);
      assert.ok(await c.store.providerTurnBinding(c.item.inbox_item_id), `${label}: turn binding preserved`);

      const check = new DatabaseSync(c.env.database);
      try {
        const recCount = Number((check.prepare("SELECT COUNT(*) AS n FROM agent_runtime_recoveries WHERE agent_id=?").get(opts.agentId) as { n: number }).n);
        assert.equal(recCount, expectPendingCount, `${label}: no recovery row written`);
        const obsEpoch = Number((check.prepare("SELECT observer_epoch FROM execution_observers WHERE agent_id=?").get(opts.agentId) as { observer_epoch: number }).observer_epoch);
        assert.equal(obsEpoch, 1, `${label}: observer_epoch unchanged`);
        const rtState = String((check.prepare("SELECT runtime_state FROM execution_runtime_generations WHERE runtime_generation_id=?").get(c.runtimeId) as { runtime_state: string }).runtime_state);
        assert.equal(rtState, opts.runtimeState ?? "exited", `${label}: runtime_state never mutated`);
      } finally { check.close(); }
      await c.store.close();
    } finally { await c.env.cleanup(); }
  }

  // 3. Consistent non-Cursor agent + run skips Cursor archival cleanly and still resets to pending.
  {
    const c = await seedCase({
      agentId: "codex-undispatched",
      provider: "codex",
      agentProvider: "codex",
      runtimeState: "ready",
      turnState: "none",
      agentConnectionJson: JSON.stringify({ kind: "codex_app_server", pid: 7771, processIdentity: "birth-codex-undispatched" }),
    });
    try {
      const { item: reset, attempt } = await c.store.recordRetryFailure(c.item.inbox_item_id, {
        domain: "pre_dispatch", error: "codex turn never dispatched", resetUndispatchedTurnId: c.providerTurnId,
      });
      assert.equal(attempt, 1);
      assert.equal(reset.state, "pending");
      assert.equal(reset.provider_turn_id, null);
      assert.equal(reset.attempt_count, 0);
      assert.equal(await c.store.providerTurnBinding(c.item.inbox_item_id), null);
      const check = new DatabaseSync(c.env.database);
      try {
        const recCount = Number((check.prepare("SELECT COUNT(*) AS n FROM agent_runtime_recoveries WHERE agent_id=?").get("codex-undispatched") as { n: number }).n);
        assert.equal(recCount, 0, "non-Cursor reset writes no Cursor recovery boundary");
        const obsEpoch = Number((check.prepare("SELECT observer_epoch FROM execution_observers WHERE agent_id=?").get("codex-undispatched") as { observer_epoch: number }).observer_epoch);
        assert.equal(obsEpoch, 1, "non-Cursor reset leaves observer_epoch untouched");
      } finally { check.close(); }
      await c.store.close();
    } finally { await c.env.cleanup(); }
  }

  // 4. Exhausted 3rd pre-dispatch failure moves to blocked without archiving or deleting the binding.
  {
    const c = await seedCase({ agentId: "cursor-exhausted", priorPreDispatchFailures: 2 });
    try {
      const { item: blocked, attempt } = await c.store.recordRetryFailure(c.item.inbox_item_id, {
        domain: "pre_dispatch", error: "wrapper failed third time", resetUndispatchedTurnId: c.providerTurnId,
      });
      assert.equal(attempt, 3);
      assert.equal(blocked.state, "blocked");
      assert.equal(blocked.provider_turn_id, c.providerTurnId);
      assert.ok(await c.store.providerTurnBinding(c.item.inbox_item_id), "exhausted failure preserves binding");
      const check = new DatabaseSync(c.env.database);
      try {
        const recCount = Number((check.prepare("SELECT COUNT(*) AS n FROM agent_runtime_recoveries WHERE agent_id=?").get("cursor-exhausted") as { n: number }).n);
        assert.equal(recCount, 0, "exhausted failure does not archive without reset");
      } finally { check.close(); }
      await c.store.close();
    } finally { await c.env.cleanup(); }
  }
});

test("pre-dispatch, exact-result recovery, and publication have independent durable retry budgets", async () => {
  const env = await fixture();
  const store = new SupervisedAgentInboxStore(env.database);
  try {
    const [item] = await store.ingestPoll({ agent_id: "domains", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: {}, activation: {} }] });
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await store.claimHead("domains");
      await assert.rejects(store.recordRetryFailure(item!.inbox_item_id, { domain: "result_recovery", error: "no native turn" }), /exact provider-turn authority/);
      await assert.rejects(store.recordRetryFailure(item!.inbox_item_id, { domain: "publication", error: "no saved answer" }), /publishing inbox item with its saved reply/);
      const failure = await store.recordRetryFailure(item!.inbox_item_id, { domain: "pre_dispatch", error: "setup unavailable" });
      assert.equal(failure.attempt, attempt);
      assert.equal(failure.item.state, "retryable");
      assert.equal(failure.item.attempt_count, 0);
      await store.transition(item!.inbox_item_id, "pending");
    }
    await store.claimHead("domains");
    await store.checkpointTurnStarted(item!.inbox_item_id, "exact-turn", TEST_PROVIDER_TURN_AUTHORITY);
    await assert.rejects(store.recordRetryFailure(item!.inbox_item_id, { domain: "pre_dispatch", error: "must not replay" }), /unstarted dispatch/);
    const binding = await store.providerTurnBinding(item!.inbox_item_id);
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const failure = await store.recordRetryFailure(item!.inbox_item_id, { domain: "result_recovery", error: "read failed" });
      assert.equal(failure.attempt, attempt, "a recovered exact turn can still be in dispatching state");
      assert.equal(failure.item.state, "retryable");
      assert.equal(failure.item.attempt_count, 1);
      assert.deepEqual(await store.providerTurnBinding(item!.inbox_item_id), binding);
      await store.transition(item!.inbox_item_id, "pending");
      await store.claimHead("domains");
    }
    await store.checkpointNormalizedTerminal({ inbox_item_id: item!.inbox_item_id, agent_id: "domains",
      execution_generation_id: TEST_PROVIDER_TURN_AUTHORITY.origin_execution_generation_id,
      provider_turn_id: "exact-turn", outcome: "reply", text: "Saved answer", evidence: "stream", terminal_evidence: {} });
    await assert.rejects(store.recordRetryFailure(item!.inbox_item_id, { domain: "result_recovery", error: "cleanup failed" }), /Accepted terminal completion/);
    const saved = await store.get(item!.inbox_item_id);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await store.transition(item!.inbox_item_id, "awaiting_result");
      await store.transition(item!.inbox_item_id, "publishing");
      const failure = await store.recordRetryFailure(item!.inbox_item_id, { domain: "publication", error: "network unavailable" });
      assert.equal(failure.attempt, attempt);
      assert.equal(failure.item.state, attempt === 3 ? "blocked" : "retryable");
      assert.equal(failure.item.outcome, saved!.outcome);
      assert.equal(failure.item.reply_client_message_id, item!.reply_client_message_id);
      assert.equal(failure.item.attempt_count, 1);
      if (attempt < 3) {
        await store.transition(item!.inbox_item_id, "pending");
        await store.claimHead("domains");
      }
    }
  } finally { await store.close(); await env.cleanup(); }
});

for (const domain of ["pre_dispatch", "result_recovery", "publication"] as const) {
  test(`${domain} retry retains conservative legacy debt without charging other known domains or bookkeeping`, async () => {
    const env = await fixture();
    const store = new SupervisedAgentInboxStore(env.database);
    try {
      const [item] = await store.ingestPoll({ agent_id: "legacy", room_id: "room", last_observed_message_id: "1",
        messages: [{ source_message_id: "1", source_message: {}, activation: {} }] });
      await store.claimHead("legacy");
      if (domain !== "pre_dispatch") {
        await store.checkpointTurnStarted(item!.inbox_item_id, "exact-turn", TEST_PROVIDER_TURN_AUTHORITY);
        await store.transition(item!.inbox_item_id, "awaiting_result", domain === "publication"
          ? { outcome: JSON.stringify({ kind: "reply", text: "Saved legacy reply" }) } : {});
        await store.transition(item!.inbox_item_id, domain === "publication" ? "publishing" : "result_recovery");
      }
      const database = new DatabaseSync(env.database);
      try {
        const insert = database.prepare(`INSERT INTO supervised_agent_inbox_events
          (inbox_item_id,event_sequence,idempotency_key,phase,observed_at,detail) VALUES (?,?,?,'retry_scheduled',?,?)`);
        for (const [index, key] of ["retry_scheduled:1", "undispatched_retry:2:old-turn", "result_recovery_retry:3", "room_move_rollback:op:1"].entries()) {
          insert.run(item!.inbox_item_id, index + 100, key, "2026-08-31T00:00:00.000Z", "Misleading publication prose must not decide the domain.");
        }
        database.prepare(`INSERT INTO supervised_agent_inbox_events
          (inbox_item_id,event_sequence,idempotency_key,phase,observed_at,detail) VALUES (?,200,'handoff_queued:1','queued',?,NULL)`)
          .run(item!.inbox_item_id, "2026-08-31T00:00:00.000Z");
      } finally { database.close(); }
      const failure = await store.recordRetryFailure(item!.inbox_item_id, { domain, error: "unavailable" });
      assert.equal(failure.attempt, domain === "publication" ? 2 : 3);
      assert.equal(failure.item.state, domain === "publication" ? "retryable" : "blocked");
      assert.equal(failure.item.provider_turn_id, domain === "pre_dispatch" ? null : "exact-turn");
    } finally { await store.close(); await env.cleanup(); }
  });
}

test("retry exhaustion rolls back atomically and retains the exact undispatched binding on the third failure", async () => {
  const env = await fixture();
  const store = new SupervisedAgentInboxStore(env.database);
  try {
    const [item] = await store.ingestPoll({ agent_id: "atomic-retry", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: {}, activation: {} }] });
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await store.claimHead("atomic-retry");
      await store.checkpointTurnStarted(item!.inbox_item_id, `wrapper-${attempt}`, TEST_PROVIDER_TURN_AUTHORITY);
      const failure = await store.recordRetryFailure(item!.inbox_item_id, {
        domain: "pre_dispatch", error: "not dispatched", resetUndispatchedTurnId: `wrapper-${attempt}`,
      });
      assert.equal(failure.attempt, attempt);
      assert.equal(failure.item.state, "pending");
      assert.equal(failure.item.attempt_count, 0);
    }
    await store.claimHead("atomic-retry");
    await store.checkpointTurnStarted(item!.inbox_item_id, "wrapper-3", TEST_PROVIDER_TURN_AUTHORITY);
    const before = await store.get(item!.inbox_item_id);
    const binding = await store.providerTurnBinding(item!.inbox_item_id);
    const database = new DatabaseSync(env.database);
    try {
      database.exec(`CREATE TRIGGER reject_retry_exhaustion BEFORE INSERT ON supervised_agent_inbox_events
        WHEN NEW.phase='blocked' BEGIN SELECT RAISE(ABORT, 'injected exhaustion failure'); END`);
      await assert.rejects(store.recordRetryFailure(item!.inbox_item_id, {
        domain: "pre_dispatch", error: "not dispatched", resetUndispatchedTurnId: "wrapper-3",
      }), /injected exhaustion failure/);
      assert.deepEqual(await store.get(item!.inbox_item_id), before);
      assert.deepEqual(await store.providerTurnBinding(item!.inbox_item_id), binding);
      assert.equal((database.prepare(`SELECT COUNT(*) AS count FROM supervised_agent_inbox_events
        WHERE inbox_item_id=? AND idempotency_key GLOB 'retry_failure:pre_dispatch:*'`).get(item!.inbox_item_id) as { count: number }).count, 2);
      database.exec("DROP TRIGGER reject_retry_exhaustion");
    } finally { database.close(); }
    const exhausted = await store.recordRetryFailure(item!.inbox_item_id, {
      domain: "pre_dispatch", error: "not dispatched", resetUndispatchedTurnId: "wrapper-3",
    });
    assert.equal(exhausted.attempt, 3);
    assert.equal(exhausted.item.state, "blocked");
    assert.equal(exhausted.item.provider_turn_id, "wrapper-3");
    assert.equal(exhausted.item.attempt_count, 1);
    assert.deepEqual(await store.providerTurnBinding(item!.inbox_item_id), binding);
    await store.retryBlocked(item!.inbox_item_id);
    await store.claimHead("atomic-retry");
    const manualFailure = await store.recordRetryFailure(item!.inbox_item_id, {
      domain: "pre_dispatch", error: "operator retry also failed", resetUndispatchedTurnId: "wrapper-3",
    });
    assert.equal(manualFailure.attempt, 4, "manual retry permits another real attempt without forgetting prior debt");
    assert.equal(manualFailure.item.state, "blocked");
  } finally { await store.close(); await env.cleanup(); }
});

test("result-recovery debt survives a truncated receipt timeline and database reopen", async () => {
  const env = await fixture();
  const store = new SupervisedAgentInboxStore(env.database);
  let reopened: SupervisedAgentInboxStore | null = null;
  try {
    const [item] = await store.ingestPoll({ agent_id: "retry-history", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: {}, activation: {} }] });
    await store.claimHead("retry-history");
    await store.checkpointTurnStarted(item!.inbox_item_id, "exact-turn", TEST_PROVIDER_TURN_AUTHORITY);
    await store.transition(item!.inbox_item_id, "awaiting_result");
    await store.transition(item!.inbox_item_id, "result_recovery");
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const failure = await store.recordRetryFailure(item!.inbox_item_id, { domain: "result_recovery", error: "read failed" });
      assert.equal(failure.attempt, attempt);
      assert.equal(failure.item.state, "result_recovery");
    }
    const database = new DatabaseSync(env.database);
    try {
      const insert = database.prepare(`INSERT INTO supervised_agent_inbox_events
        (inbox_item_id,event_sequence,idempotency_key,phase,observed_at,detail) VALUES (?,?,?,'conversation_restoring',?,NULL)`);
      for (let index = 0; index < 80; index += 1) {
        insert.run(item!.inbox_item_id, index + 100, `noise:${index}`, "2026-08-31T00:00:00.000Z");
      }
    } finally { database.close(); }
    await store.pruneHistory("retry-history");
    assert.equal((await store.receipts("retry-history"))[0]!.timeline.length, 64);
    assert.equal((await store.receipts("retry-history"))[0]!.timeline.some((event) => event.phase === "retry_scheduled"), false);
    await store.close();
    reopened = new SupervisedAgentInboxStore(env.database);
    await reopened.pruneHistory("retry-history");
    const exhausted = await reopened.recordRetryFailure(item!.inbox_item_id, { domain: "result_recovery", error: "read still failed" });
    assert.equal(exhausted.attempt, 3);
    assert.equal(exhausted.item.state, "blocked");
    assert.equal(exhausted.item.provider_turn_id, "exact-turn");
    assert.equal(exhausted.item.attempt_count, 1);
  } finally { await reopened?.close(); await store.close(); await env.cleanup(); }
});

test("a clean pre-native handoff can atomically restore only an evidence-free dispatch intent", async () => {
  const env = await fixture(); try {
    const store = new SupervisedAgentInboxStore(env.database, () => "2026-08-02T00:00:00.000Z");
    const [item] = await store.ingestPoll({
      agent_id: "cursor-handoff", room_id: "room", last_observed_message_id: "1",
      messages: [{ source_message_id: "1", source_message: { text: "hello" }, activation: {} }],
    });
    await store.claimHead("cursor-handoff");
    await store.checkpointDispatchIntent(item!.inbox_item_id);

    const reset = await store.resetPreNativeHandoff(item!.inbox_item_id);
    assert.equal(reset.state, "pending");
    assert.equal(reset.provider_turn_id, null);
    assert.equal(reset.attempt_count, 0);
    assert.equal((await store.receipts("cursor-handoff"))[0]!.timeline.at(-1)?.phase, "queued");

    await store.claimHead("cursor-handoff");
    await store.transition(item!.inbox_item_id, "retryable", { last_error: "pre-native retry backoff" });
    assert.equal((await store.resetPreNativeHandoff(item!.inbox_item_id)).state, "pending");
    await store.claimHead("cursor-handoff");
    await store.checkpointTurnStarted(item!.inbox_item_id, "cursor:started", TEST_PROVIDER_TURN_AUTHORITY);
    await assert.rejects(
      store.resetPreNativeHandoff(item!.inbox_item_id),
      /exact unstarted dispatch or retry-backoff intent/,
    );
    await store.close();
  } finally { await env.cleanup(); }
});
