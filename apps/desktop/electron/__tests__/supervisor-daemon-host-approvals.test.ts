import assert from "node:assert/strict";
import { readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { createHash, createPrivateKey, sign as nativeSign } from "node:crypto";
import { EventEmitter } from "node:events";
import { dirname, join } from "node:path";
import test from "node:test";
import type { ChildProcess } from "node:child_process";
import { protectOwnerPrivate } from "../../../../shared/owner-private-fs.mjs";
import { SUPERVISOR_DAEMON_PROTOCOL_VERSION, SupervisorDaemonClient } from "../main/supervisor-daemon.js";
import { loadHostApprovalSigner } from "../main/host-approval-auth.js";
import type { HostApprovalCandidate, HostApprovalDecision } from "../../shared/host-approvals.js";
import { assertOwnerPrivate, makeReadableByOthers } from "./platform.js";
import {
  daemonScriptPath,
  approvalStorage,
  hostApprovalCandidate,
  fixture,
  startWireDaemon,
  closeServer,
} from "./supervisor-daemon.fixture.js";

test("host approval client authenticates raw presentations and restores exact recorded decisions after reopen and cache expiry", async () => {
  const env = await fixture(); const signer = await loadHostApprovalSigner(join(env.root, "signing-key.sealed"), approvalStorage());
  const { HostApprovalVerifier } = await import(new URL("../../daemon/host-approval-auth.ts", import.meta.url).href);
  const verifier = new HostApprovalVerifier(7, signer.publicKey); const candidate = hostApprovalCandidate();
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 7);
  wire.hostApprovals.challenge = () => verifier.challenge();
  const decisions: HostApprovalDecision[] = []; let loseResponse = true; let loads = 0; let now = Date.now();
  wire.hostApprovals.request = envelope => {
    const authenticated = verifier.verify(envelope); assert.ok(authenticated, "raw presentation reads must also authenticate");
    if (authenticated.operation === "list") { assert.deepEqual(authenticated.input, { roomId: "room_1" }); return [candidate]; }
    const input = authenticated.input as HostApprovalDecision; decisions.push(input);
    candidate.recordedDecision = { decisionId: input.decisionId, actorId: input.actorId,
      decision: input.decision === "allow_always" ? "allow_once" : input.decision, projectionSha256: input.projectionSha256 };
    candidate.status = "decision_recorded";
    if (loseResponse) throw new Error("lost receipt after durable decision");
    return "decision_recorded";
  };
  const options = { stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, now: () => new Date(now),
    loadApprovalSigner: async () => { loads += 1; return signer; },
    spawnDaemon: () => { assert.fail("viewing approvals cannot spawn the daemon"); } };
  try {
    const client = new SupervisorDaemonClient(options);
    const first = await client.listHostApprovals("room_1"); assert.equal(first.available, true);
    const view = first.approvals[0]!;
    assert.deepEqual(Object.keys(view).sort(), ["detail", "dismissKey", "id", "presentation", "requestKey", "retryDecision", "status"]);
    assert.match(view.requestKey ?? "", /^[a-f0-9]{64}$/, "the request identity is opaque");
    assert.equal(view.presentation.details, candidate.presentation.details); assert.equal(view.retryDecision, null);
    assert.equal(view.dismissKey, null, "a live request cannot be dismissed across restarts");
    assert.equal((await client.listHostApprovals("room_1")).approvals[0]!.id, view.id);
    assert.equal(loads, 1, "repeated polling reuses the already-unsealed main-process signer");
    view.presentation.details = "renderer replacement";
    const input = { id: view.id, decision: "allow_once" as const };
    const pending = client.decideHostApproval(input);
    Object.assign(input, { id: "renderer-replaced-id", decision: "deny" });
    await assert.rejects(pending, /Could not confirm/);
    assert.equal(decisions.length, 1); assert.equal(decisions[0]!.decision, "allow_once");
    assert.deepEqual(decisions[0]!.expected, candidate.reference);
    assert.equal(decisions[0]!.projectionSha256, createHash("sha256").update(JSON.stringify(candidate.presentation)).digest("hex"));
    assert.equal(decisions[0]!.actorId, `host-${verifier.challenge()!.keyFingerprint}`);
    await assert.rejects(client.decideHostApproval({ id: view.id, decision: "allow_once" }), /Refresh/);
    const restarted = new SupervisorDaemonClient(options); const restored = await restarted.listHostApprovals("room_1");
    assert.equal(restored.approvals[0]!.retryDecision, "allow_once");
    await assert.rejects(restarted.decideHostApproval({ id: restored.approvals[0]!.id, decision: "deny" }), /Refresh|different decision/);
    loseResponse = false;
    await restarted.decideHostApproval({ id: restored.approvals[0]!.id, decision: "allow_once" });
    assert.equal(decisions[1]!.decisionId, decisions[0]!.decisionId, "Electron restart cannot mint another decision");
    now += 31 * 60 * 1000;
    const expired = await client.listHostApprovals("room_1"); assert.notEqual(expired.approvals[0]!.id, view.id);
    assert.equal(expired.approvals[0]!.requestKey, view.requestKey, "a new presentation of the same request keeps its request identity");
    assert.equal(expired.approvals[0]!.retryDecision, "allow_once");
    await client.decideHostApproval({ id: expired.approvals[0]!.id, decision: "allow_once" });
    assert.equal(decisions[2]!.decisionId, decisions[0]!.decisionId);
    for (const status of ["decision_sent", "uncertain", "resolved", "unavailable"] as const) {
      candidate.status = status;
      const current = await restarted.listHostApprovals("room_1"); assert.equal(current.approvals[0]!.retryDecision, null);
      assert.equal(current.approvals[0]!.dismissKey, null, "a prompt on a live lane keeps its title and must reappear after restart");
      await assert.rejects(restarted.decideHostApproval({ id: current.approvals[0]!.id, decision: "allow_once" }), /Refresh/);
    }
    // Exact structural fallback from HostApprovalBroker.list after the native
    // request disappears: retained dispatch uncertainty is not a new prompt.
    candidate.status = "uncertain";
    candidate.presentation.title = "Approval unavailable";
    candidate.presentation.details = "The native request is no longer available to inspect on this connection.";
    candidate.detail = "A dispatch was recorded. Missing native evidence is not confirmation that the decision was applied.";
    const dismissKeys = new Set<string | null>();
    for (const reader of [restarted, new SupervisorDaemonClient(options)]) {
      for (let refresh = 0; refresh < 2; refresh += 1) {
        const snapshot = await reader.listHostApprovals("room_1");
        assert.equal(snapshot.available, true); assert.equal(snapshot.approvals.length, 1);
        const retained = snapshot.approvals[0]!;
        assert.equal(retained.status, "uncertain"); assert.equal(retained.retryDecision, null);
        assert.equal(retained.presentation.title, "Approval unavailable");
        assert.equal(retained.detail, candidate.detail);
        assert.match(retained.dismissKey ?? "", /^[a-f0-9]{64}$/); dismissKeys.add(retained.dismissKey);
        assert.doesNotMatch(JSON.stringify(snapshot), /private-host-command|recordedDecision|projectionSha256|request_1/);
        for (const decision of ["allow_once", "deny"] as const) {
          await assert.rejects(reader.decideHostApproval({ id: retained.id, decision }), /Refresh/);
        }
      }
    }
    assert.equal(dismissKeys.size, 1, "a dismissed record keeps its identity across Electron restarts");
    candidate.status = "unavailable";
    const changed = (await new SupervisorDaemonClient(options).listHostApprovals("room_1")).approvals[0]!;
    assert.match(changed.dismissKey ?? "", /^[a-f0-9]{64}$/);
    assert.equal(dismissKeys.has(changed.dismissKey), false, "a status change resurfaces a dismissed record");
    assert.equal(decisions.length, 3);
    assert.ok(wire.requests.every(request => request.method.startsWith("supervisor.host_approval_")), "no startup, handoff, configuration, or native action RPCs");
  } finally { await closeServer(wire.server, env.socketPath); await env.cleanup(); }
});

test("host approval client rejects a missing recorded hash, foreign actors, malformed candidates, and renderer authority fields", async () => {
  const env = await fixture(); const signer = await loadHostApprovalSigner(join(env.root, "signing-key.sealed"), approvalStorage());
  const { HostApprovalVerifier } = await import(new URL("../../daemon/host-approval-auth.ts", import.meta.url).href);
  const verifier = new HostApprovalVerifier(7, signer.publicKey); const base = hostApprovalCandidate();
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 7);
  wire.hostApprovals.challenge = () => verifier.challenge(); let candidates: unknown = [base]; let decisions = 0;
  wire.hostApprovals.request = envelope => {
    const request = verifier.verify(envelope); assert.ok(request);
    if (request.operation === "decide") { decisions += 1; return "resolved"; } return candidates;
  };
  const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, loadApprovalSigner: async () => signer });
  try {
    const original = (await client.listHostApprovals("room_1")).approvals[0]!;
    for (const title of ["Grant for this turn", "Run a tool"]) {
      candidates = [{ ...base, presentation: { ...base.presentation, title } }];
      const generic = await client.listHostApprovals("room_1");
      assert.equal(generic.available, true); assert.equal(generic.approvals[0]!.presentation.title, title);
    }
    for (const extra of [{ projectionSha256: "f".repeat(64) }, { expected: base.reference }, { actorId: "renderer" }, { decisionId: "renderer" }, { key: "renderer" }]) {
      await assert.rejects(client.decideHostApproval({ id: original.id, decision: "allow_once", ...extra }), /Invalid approval/);
    }
    const recorded = { decisionId: "durable-decision", actorId: `host-${verifier.challenge()!.keyFingerprint}`,
      decision: "allow_once" as const, projectionSha256: createHash("sha256").update(JSON.stringify(base.presentation)).digest("hex") };
    for (const decision of [null, { ...recorded, projectionSha256: null }, { ...recorded, actorId: "other-host" }]) {
      candidates = [{ ...base, status: "decision_recorded", recordedDecision: decision }];
      const snapshot = await client.listHostApprovals("room_1"); assert.equal(snapshot.available, true);
      assert.equal(snapshot.approvals[0]!.status, "unavailable"); assert.equal(snapshot.approvals[0]!.retryDecision, null);
      assert.equal(snapshot.approvals[0]!.dismissKey, null, "a live decision downgraded to unavailable is not a durable record");
      await assert.rejects(client.decideHostApproval({ id: snapshot.approvals[0]!.id, decision: "allow_once" }), /Refresh/);
    }
    candidates = [{ ...base, reference: null, status: "unavailable", presentation: { ...base.presentation, title: "Approval unavailable" } }];
    const unobserved = await client.listHostApprovals("room_1"); assert.equal(unobserved.available, true);
    assert.equal(unobserved.approvals[0]!.dismissKey, null, "an unobservable lane is a live condition, not a durable record");
    assert.equal(unobserved.approvals[0]!.requestKey, null, "an unobservable lane names no request");
    for (const invalid of [null, {}, { ...base, extra: "field" }, { ...base, status: "dispatching" },
      { ...base, recordedDecision: undefined }, { ...base, recordedDecision: { ...recorded, projectionSha256: "bad" } },
      { ...base, reference: null }, { ...base, reference: { ...base.reference, roomId: "foreign" } },
      { ...base, reference: { ...base.reference, agentId: "foreign" } },
      { ...base, reference: { ...base.reference, nativeRequestId: Number.MAX_SAFE_INTEGER + 1 } },
      { ...base, reference: { ...base.reference, nativeRequestId: true } },
      { ...base, reference: { ...base.reference, requestVersion: 0 } },
      { ...base, presentation: { ...base.presentation, details: 1 } },
      { ...base, presentation: { ...base.presentation, details: "x".repeat(33 * 1024) } },
      { ...base, presentation: { ...base.presentation, title: "Approve everything" } },
      { ...base, presentation: { ...base.presentation, title: "Approval unavailable" } },
      { ...base, status: "uncertain", presentation: { ...base.presentation, title: "Approval unavailable" } },
      { ...base, status: "uncertain", reference: null, recordedDecision: recorded, presentation: { ...base.presentation, title: "Approval unavailable" } },
      { ...base, presentation: { ...base.presentation, denyScope: "session_pending" } },
      { ...base, presentation: { ...base.presentation, provider: "unknown" } }]) {
      candidates = [base]; const prior = (await client.listHostApprovals("room_1")).approvals[0]!;
      candidates = [base, invalid];
      const snapshot = await client.listHostApprovals("room_1"); assert.equal(snapshot.available, false); assert.deepEqual(snapshot.approvals, []);
      await assert.rejects(client.decideHostApproval({ id: prior.id, decision: "allow_once" }), /Refresh/);
    }
    assert.equal(decisions, 0);
  } finally { await closeServer(wire.server, env.socketPath); await env.cleanup(); }
});

test("host approval client retries a recorded choice against the digest it was made on when the card has moved on", async () => {
  const env = await fixture(); const signer = await loadHostApprovalSigner(join(env.root, "signing-key.sealed"), approvalStorage());
  const { HostApprovalVerifier } = await import(new URL("../../daemon/host-approval-auth.ts", import.meta.url).href);
  const verifier = new HostApprovalVerifier(7, signer.publicKey); const candidate = hostApprovalCandidate();
  // A saved mode changes the tool scope inside the card, so its digest is no longer the one the choice was made on.
  const decidedOn = "b".repeat(64);
  assert.notEqual(createHash("sha256").update(JSON.stringify(candidate.presentation)).digest("hex"), decidedOn);
  candidate.status = "decision_recorded";
  candidate.recordedDecision = { decisionId: "durable-decision", actorId: `host-${verifier.challenge()!.keyFingerprint}`,
    decision: "deny", projectionSha256: decidedOn };
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 7);
  wire.hostApprovals.challenge = () => verifier.challenge(); const sent: HostApprovalDecision[] = [];
  wire.hostApprovals.request = envelope => {
    const request = verifier.verify(envelope); assert.ok(request);
    if (request.operation === "list") return [candidate];
    sent.push(request.input as HostApprovalDecision); return "decision_sent";
  };
  const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, loadApprovalSigner: async () => signer });
  try {
    const [view] = (await client.listHostApprovals("room_1")).approvals;
    assert.equal(view!.status, "decision_recorded"); assert.equal(view!.retryDecision, "deny");
    await assert.rejects(client.decideHostApproval({ id: view!.id, decision: "allow_once" }), /Refresh/, "only the recorded choice can be retried");
    assert.equal(sent.length, 0);
    assert.equal(await client.decideHostApproval({ id: view!.id, decision: "deny" }), "decision_sent");
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.decisionId, "durable-decision", "no new decision is made");
    assert.equal(sent[0]!.projectionSha256, decidedOn, "the retry names the digest the choice was made on, not the card's");
    assert.deepEqual(sent[0]!.expected, candidate.reference, "the request is still named exactly");
  } finally { await closeServer(wire.server, env.socketPath); await env.cleanup(); }
});

test("host approval client fences changed daemon challenges and sender revocation after awaits and at socket dispatch", async () => {
  const env = await fixture(); const signer = await loadHostApprovalSigner(join(env.root, "signing-key.sealed"), approvalStorage());
  const { HostApprovalVerifier } = await import(new URL("../../daemon/host-approval-auth.ts", import.meta.url).href);
  let verifier = new HostApprovalVerifier(7, signer.publicKey); const candidate = hostApprovalCandidate();
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 7);
  wire.hostApprovals.challenge = () => verifier.challenge(); let decisions = 0; const signed: string[] = [];
  wire.hostApprovals.request = envelope => {
    const request = verifier.verify(envelope); assert.ok(request);
    if (request.operation === "decide") { decisions += 1; return "resolved"; } return [candidate];
  };
  const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, loadApprovalSigner: async () => ({
    publicKey: signer.publicKey, sign: (...args) => { signed.push(args[1]); return signer.sign(...args); },
  }) });
  try {
    const original = (await client.listHostApprovals("room_1")).approvals[0]!;
    verifier = new HostApprovalVerifier(8, signer.publicKey);
    await assert.rejects(client.decideHostApproval({ id: original.id, decision: "allow_once" }), /background service changed/);
    assert.equal(signed.includes("decide"), false);
    const fresh = (await client.listHostApprovals("room_1")).approvals[0]!;
    let trusted = true; let checks = 0;
    const pending = client.decideHostApproval({ id: fresh.id, decision: "allow_once" }, () => {
      checks += 1; if (!trusted) throw new Error("caller navigated away");
    });
    trusted = false;
    await assert.rejects(pending, /navigated/); assert.equal(checks, 2); assert.equal(signed.includes("decide"), false);
    checks = 0;
    await assert.rejects(client.decideHostApproval({ id: fresh.id, decision: "allow_once" }, () => {
      if (++checks === 3) throw new Error("caller revoked before socket write");
    }), /Could not confirm/);
    assert.equal(checks, 3); assert.equal(signed.filter(operation => operation === "decide").length, 1);
    assert.equal(decisions, 0, "final connect fence prevents signed bytes reaching the daemon");
  } finally { await closeServer(wire.server, env.socketPath); await env.cleanup(); }
});

test("host approval decisions survive unchanged polls but fence changed authority before dispatch", async (t) => {
  const changes: Array<[string, (candidate: HostApprovalCandidate) => HostApprovalCandidate]> = [
    ["unchanged", candidate => structuredClone(candidate)],
    ["equivalent property order", candidate => ({ ...candidate, reference: Object.fromEntries(Object.entries(candidate.reference!).reverse()) as NonNullable<HostApprovalCandidate["reference"]> })],
    ...Object.entries({ requestId: "request_2", requestVersion: 2, requestSha256: "b".repeat(64),
      agentId: "agent_2", roomId: "room_2", executionGenerationId: "execution_2", runtimeGenerationId: "runtime_2",
      turnId: "turn_2", providerContinuationId: "session_2", providerTurnId: "native_turn_2", connectionId: "connection_2", nativeRequestId: 2,
    }).map(([key, value]): [string, (candidate: HostApprovalCandidate) => HostApprovalCandidate] => [key,
      candidate => ({ ...candidate, reference: { ...candidate.reference!, [key]: value } })]),
    ["presentation", candidate => ({ ...candidate, presentation: { ...candidate.presentation, details: "A different command" } })],
    ["resolved", candidate => ({ ...candidate, status: "resolved" })],
    ["uncertain", candidate => ({ ...candidate, status: "uncertain" })],
    ["recorded decision", candidate => ({ ...candidate, recordedDecision: { decisionId: "other-decision", actorId: "other-host", decision: "deny", projectionSha256: "b".repeat(64) } })],
  ];
  for (const stage of ["challenge", "socket dispatch"] as const) {
    for (const [label, change] of changes) {
      await t.test(`${stage}: ${label}`, async () => {
        const env = await fixture();
        const signer = await loadHostApprovalSigner(join(env.root, "signing-key.sealed"), approvalStorage());
        const { HostApprovalVerifier } = await import(new URL("../../daemon/host-approval-auth.ts", import.meta.url).href);
        const verifier = new HostApprovalVerifier(7, signer.publicKey);
        const originalCandidate = hostApprovalCandidate(); let candidate = originalCandidate;
        const decisions: HostApprovalDecision[] = [];
        const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 7);
        wire.hostApprovals.challenge = () => verifier.challenge();
        wire.hostApprovals.request = envelope => {
          const authenticated = verifier.verify(envelope); assert.ok(authenticated);
          if (authenticated.operation === "list") return [candidate];
          decisions.push(authenticated.input as HostApprovalDecision); return "resolved";
        };
        const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, loadApprovalSigner: async () => signer });
        // Hold a real request at its asynchronous boundary, then let the poll
        // complete through the authenticated wire before resuming dispatch.
        type RequestArgs = [method: string, params?: unknown, ...options: unknown[]];
        const transport = client as unknown as { request: (...args: RequestArgs) => Promise<unknown> };
        const request = transport.request.bind(client);
        let release!: () => void; let entered!: () => void; let held = false;
        const paused = new Promise<void>(resolve => { entered = resolve; });
        const gate = new Promise<void>(resolve => { release = resolve; });
        try {
          const view = (await client.listHostApprovals("room_1")).approvals[0]!;
          transport.request = async (...args) => {
            const envelope = args[1] as { payload?: string } | undefined;
            const isDecision = args[0] === "supervisor.host_approval_request"
              && envelope?.payload && JSON.parse(envelope.payload).operation === "decide";
            if (!held && (stage === "challenge" ? args[0] === "supervisor.host_approval_challenge" : isDecision)) {
              held = true; entered(); await gate;
            }
            return request(...args);
          };
          const pending = client.decideHostApproval({ id: view.id, decision: "allow_once" });
          const result = pending.then(status => ({ status }), error => ({ error }));
          await paused;
          candidate = change(originalCandidate);
          const refreshed = await client.listHostApprovals("room_1");
          release();
          const outcome = await result;
          if (label === "unchanged") {
            assert.equal(refreshed.approvals[0]?.id, view.id);
            assert.deepEqual(outcome, { status: "resolved" });
            assert.equal(decisions.length, 1);
            assert.deepEqual(decisions[0]!.expected, originalCandidate.reference);
            assert.equal(decisions[0]!.projectionSha256, createHash("sha256").update(JSON.stringify(originalCandidate.presentation)).digest("hex"));
            await assert.rejects(client.decideHostApproval({ id: view.id, decision: "allow_once" }), /Refresh/);
          } else {
            assert.ok("error" in outcome);
            assert.equal(decisions.length, 0, "changed approval authority must never reach the daemon");
          }
        } finally { release(); transport.request = request; await closeServer(wire.server, env.socketPath); await env.cleanup(); }
      });
    }
  }
});

test("host approval reads wait for scheduled startup preparation and daemon readiness without starting extra work", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const signer = await loadHostApprovalSigner(join(env.root, "signing-key.sealed"), approvalStorage());
  const { HostApprovalVerifier } = await import(new URL("../../daemon/host-approval-auth.ts", import.meta.url).href);
  const verifier = new HostApprovalVerifier(42, signer.publicKey);
  let releasePreparation!: () => void;
  const preparation = new Promise<void>(resolve => { releasePreparation = resolve; });
  let didSpawn!: () => void;
  const spawned = new Promise<void>(resolve => { didSpawn = resolve; });
  const child = new EventEmitter() as ChildProcess;
  child.send = (() => true) as ChildProcess["send"];
  let spawns = 0;
  let signerLoads = 0;
  const client = new SupervisorDaemonClient({
    stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath,
    spawnDaemon: () => { spawns += 1; didSpawn(); return child; },
    loadApprovalSigner: async () => { signerLoads += 1; return signer; },
    signalDaemon: () => { assert.fail("approval reads must not retire a provider"); },
  });
  let wire: Awaited<ReturnType<typeof startWireDaemon>> | null = null;
  const startup = client.ensureRunning(preparation);
  let earlyReadSettled = false;
  const earlyRead = client.listHostApprovals("room_1").then(result => { earlyReadSettled = true; return result; });
  try {
    await new Promise(resolve => setTimeout(resolve, 25));
    const beforePreparation = { settled: earlyReadSettled, spawns, signerLoads };
    releasePreparation();
    await spawned;
    let bootstrapReadSettled = false;
    const bootstrapRead = client.listHostApprovals("room_1").then(result => { bootstrapReadSettled = true; return result; });
    await new Promise(resolve => setTimeout(resolve, 25));
    const beforeReady = { settled: bootstrapReadSettled, spawns, signerLoads };
    wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 42);
    wire.hostApprovals.challenge = () => verifier.challenge();
    wire.hostApprovals.request = envelope => {
      const verified = verifier.verify(envelope);
      assert.equal(verified?.operation, "list");
      assert.deepEqual(verified?.input, { roomId: "room_1" });
      return [hostApprovalCandidate()];
    };
    child.emit("message", { type: "state_recovery_ready" });
    const [status, earlySnapshot, bootstrapSnapshot] = await Promise.all([startup, earlyRead, bootstrapRead]);
    assert.deepEqual(beforePreparation, { settled: false, spawns: 0, signerLoads: 0 });
    assert.deepEqual(beforeReady, { settled: false, spawns: 1, signerLoads: 1 });
    assert.equal(status.generation, 42);
    for (const snapshot of [earlySnapshot, bootstrapSnapshot]) {
      assert.equal(snapshot.available, true);
      assert.equal(snapshot.error, null);
      assert.equal(snapshot.approvals[0]?.status, "pending");
    }
    assert.equal(spawns, 1);
    assert.equal(signerLoads, 1);
    assert.ok(wire.requests.every(request => ["daemon.negotiate", "supervisor.host_approval_challenge", "supervisor.host_approval_request"].includes(request.method)));
  } finally {
    releasePreparation();
    child.emit("message", { type: "state_recovery_ready" });
    await startup.catch(() => undefined);
    await closeServer(wire?.server ?? null, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("host approval reads report failed startup and recover through passive polling", async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  const signer = await loadHostApprovalSigner(join(env.root, "signing-key.sealed"), approvalStorage());
  const { HostApprovalVerifier } = await import(new URL("../../daemon/host-approval-auth.ts", import.meta.url).href);
  const verifier = new HostApprovalVerifier(42, signer.publicKey);
  let rejectPreparation!: (error: Error) => void;
  const preparation = new Promise<void>((_resolve, reject) => { rejectPreparation = reject; });
  let signerLoads = 0;
  const client = new SupervisorDaemonClient({
    stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath,
    spawnDaemon: () => { assert.fail("failed preparation and passive polling must not spawn a daemon"); },
    loadApprovalSigner: async () => { signerLoads += 1; return signer; },
  });
  let wire: Awaited<ReturnType<typeof startWireDaemon>> | null = null;
  try {
    const startup = client.ensureRunning(preparation);
    const failedStartup = assert.rejects(startup, /preparation failed/);
    const pendingRead = client.listHostApprovals("room_1");
    rejectPreparation(new Error("preparation failed: private diagnostic"));
    await failedStartup;
    const failedRead = await pendingRead;
    assert.equal(failedRead.available, false);
    assert.deepEqual(failedRead.approvals, []);
    assert.match(failedRead.error!, /Could not load host approvals/);
    assert.equal(failedRead.error!.includes("private diagnostic"), false);
    assert.equal(signerLoads, 0);

    wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 42);
    wire.hostApprovals.challenge = () => verifier.challenge();
    wire.hostApprovals.request = envelope => {
      assert.equal(verifier.verify(envelope)?.operation, "list");
      return [];
    };
    assert.deepEqual(await client.listHostApprovals("room_1"), { available: true, approvals: [], error: null });
    assert.equal(signerLoads, 1);
    assert.deepEqual(wire.requests.map(request => request.method), ["supervisor.host_approval_challenge", "supervisor.host_approval_request"]);
  } finally {
    await closeServer(wire?.server ?? null, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    await env.cleanup();
  }
});

test("host approval client reports unenrolled or absent daemon without startup or secure-storage side effects", async () => {
  const env = await fixture(); let loads = 0;
  const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
    loadApprovalSigner: async () => { loads += 1; throw new Error("should not load"); },
    spawnDaemon: () => { assert.fail("approval polling is passive"); } });
  let wire: Awaited<ReturnType<typeof startWireDaemon>> | null = null;
  try {
    assert.equal((await client.listHostApprovals("room_1")).available, false);
    wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 7);
    const result = await client.listHostApprovals("room_1"); assert.equal(result.available, false);
    assert.match(result.error!, /not enrolled.*Unlock.*restart/); assert.equal(loads, 0);
    assert.deepEqual(wire.requests.map(request => request.method), ["supervisor.host_approval_challenge"]);
  } finally { await closeServer(wire?.server ?? null, env.socketPath); await env.cleanup(); }
});

test("new daemon births prepare signing before the verifier deadline and keep maintenance fenced", async (t) => {
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  try {
    for (const mode of ["available", "locked", "maintenance"] as const) await t.test(mode, async () => {
      const env = await fixture();
      const signer = await loadHostApprovalSigner(join(env.root, "signing-key.sealed"), approvalStorage());
      let release!: (value: typeof signer) => void;
      let deny!: (error: Error) => void;
      const loading = new Promise<typeof signer>((resolve, reject) => { release = resolve; deny = reject; });
      let entered!: () => void;
      const didLoad = new Promise<void>(resolve => { entered = resolve; });
      let loads = 0; let spawns = 0;
      const retained: { wire: Awaited<ReturnType<typeof startWireDaemon>> | null } = { wire: null };
      const child = new EventEmitter() as ChildProcess;
      Object.defineProperty(child, "connected", { value: true });
      const sent: Array<{ type?: string; publicKey?: string | null }> = [];
      child.send = ((message: typeof sent[number], callback: () => void) => {
        sent.push(message); callback();
        setImmediate(() => child.emit("message", { type: "state_recovery_ready" }));
        return true;
      }) as ChildProcess["send"];
      const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath,
        loadApprovalSigner: async () => { loads++; entered(); return loading; },
        spawnDaemon: () => {
          spawns++;
          void startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 42).then(value => {
            retained.wire = value;
            child.emit("message", { type: "host_approval_verifier_request", id: "00000000-0000-4000-8000-000000000000" });
          });
          return child;
        },
      });
      const startup = client.ensureRunning();
      void startup.catch(() => undefined);
      try {
        await didLoad;
        assert.equal(client.ensureRunning(), startup, "concurrent callers share the same preparation");
        assert.equal(spawns, 0, "secure storage finishes before the child begins its verifier deadline");
        if (mode === "maintenance") await client.stopForMaintenance().catch(() => undefined);
        if (mode === "locked") deny(new Error("private-storage-error")); else release(signer);
        if (mode === "maintenance") {
          await assert.rejects(startup, /restart|paused/i);
          assert.equal(spawns, 0, "maintenance requested during signing prevents a late spawn");
        } else {
          assert.equal((await startup).generation, 42);
          assert.deepEqual(sent, [{ type: "host_approval_verifier", id: "00000000-0000-4000-8000-000000000000",
            publicKey: mode === "available" ? signer.publicKey : null }]);
          assert.equal(spawns, 1); assert.equal(loads, 1);
          assert.doesNotMatch(JSON.stringify(sent), /private-storage-error/);
          await client.ensureRunning();
          assert.equal(loads, 1, "attaching to a compatible daemon does not unseal signing again");
        }
      } finally {
        release(signer);
        child.emit("message", { type: "state_recovery_ready" });
        await startup.catch(() => undefined);
        await closeServer(retained.wire?.server ?? null, env.socketPath);
        await env.cleanup();
      }
    });
  } finally {
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
  }
});

test("host approval identity is OS-sealed, private, exclusive across creators, and stable on reopen", async () => {
  const env = await fixture(); const path = join(env.root, "approval", "signing-key.sealed"); const storage = approvalStorage();
  try {
    const signers = await Promise.all(Array.from({ length: 8 }, () => loadHostApprovalSigner(path, storage)));
    assert.equal(new Set(signers.map(signer => signer.publicKey)).size, 1);
    assert.deepEqual(await readdir(dirname(path)), ["signing-key.sealed"]);
    await assertOwnerPrivate(path, "file");
    await assertOwnerPrivate(dirname(path), "directory");
    const saved = await readFile(path, "utf8");
    const plaintext = storage.decryptString(Buffer.from(JSON.parse(saved).sealedKey, "base64"));
    assert.equal(saved.includes(plaintext), false); assert.doesNotMatch(saved, /PRIVATE KEY/);
    const reopened = await loadHostApprovalSigner(path, storage);
    assert.equal(reopened.publicKey, signers[0]!.publicKey);
    assert.equal(await readFile(path, "utf8"), saved, "reading/signing never rewrites the enrolled identity");
  } finally { await env.cleanup(); }
});

test("host approval key corruption, locked storage, unsafe paths, and plaintext backends never regenerate identity", async () => {
  const env = await fixture(); const path = join(env.root, "signing-key.sealed"); const storage = approvalStorage();
  try {
    for (const unavailable of [
      { ...storage, isEncryptionAvailable: () => false },
      { ...storage, getSelectedStorageBackend: () => "basic_text" },
      { ...storage, encryptString: () => { throw new Error("private-native-error"); } },
      { ...storage, decryptString: () => "wrong-roundtrip" },
    ]) {
      await assert.rejects(loadHostApprovalSigner(path, unavailable), error => {
        assert.doesNotMatch(String(error), /private-native-error/); return true;
      });
      await assert.rejects(stat(path), { code: "ENOENT" });
    }
    const signer = await loadHostApprovalSigner(path, storage); const saved = await readFile(path, "utf8");
    await assert.rejects(loadHostApprovalSigner(path, { ...storage, decryptString: () => { throw new Error("locked"); } }), /unavailable/);
    assert.equal(await readFile(path, "utf8"), saved);
    makeReadableByOthers(path);
    await assert.rejects(loadHostApprovalSigner(path, storage), /unavailable/);
    await protectOwnerPrivate(path, "file", { force: true });
    for (const invalid of ["broken-json", JSON.stringify({ version: 1, sealedKey: "invalid" }),
      JSON.stringify({ version: 1, sealedKey: storage.encryptString("not-an-ed25519-key").toString("base64") })]) {
      await writeFile(path, invalid);
      await assert.rejects(loadHostApprovalSigner(path, storage), /unavailable/);
      assert.equal(await readFile(path, "utf8"), invalid);
    }
    await writeFile(path, saved);
    assert.equal((await loadHostApprovalSigner(path, storage)).publicKey, signer.publicKey);
    const symbolic = join(env.root, "symbolic-key"); await symlink(path, symbolic);
    await assert.rejects(loadHostApprovalSigner(symbolic, storage), /unavailable/);
    const directoryLink = join(env.root, "symbolic-directory"); await symlink(env.root, directoryLink);
    await assert.rejects(loadHostApprovalSigner(join(directoryLink, "new-key"), storage), /unavailable/);
    await assert.rejects(stat(join(env.root, "new-key")), { code: "ENOENT" });
  } finally { await env.cleanup(); }
});

test("host approval signatures bind closed operations and exact daemon birth without changing native ID types", async () => {
  const env = await fixture(); const path = join(env.root, "signing-key.sealed"); const storage = approvalStorage();
  const { HostApprovalVerifier } = await import(new URL("../../daemon/host-approval-auth.ts", import.meta.url).href);
  try {
    const signer = await loadHostApprovalSigner(path, storage); const verifier = new HostApprovalVerifier(7, signer.publicKey);
    const challenge = verifier.challenge()!; const now = 1_000_000;
    for (const operation of ["list", "decide"] as const) {
      for (const requestId of [1, "1"]) {
        const input = { requestId, agentId: "agent_1", decision: "allow_once" };
        const envelope = signer.sign(challenge, operation, input, now);
        assert.deepEqual(verifier.verify(envelope, now), { operation, input });
        assert.equal(verifier.verify(envelope, now - 1_001), null, "future requests are not valid yet");
        assert.equal(verifier.verify(envelope, now + 30_000), null);
        assert.equal(new HostApprovalVerifier(7, signer.publicKey).verify(envelope, now), null, "same generation, different boot");
        assert.equal(new HostApprovalVerifier(8, signer.publicKey).verify(envelope, now), null);
        assert.equal(verifier.verify({ ...envelope, input: { requestId: "replacement" } }, now), null);
        assert.equal(verifier.verify({ ...envelope, payload: envelope.payload.replace("agent_1", "agent_2") }, now), null);
        assert.equal(verifier.verify({ ...envelope, signature: Buffer.alloc(64).toString("base64") }, now), null);
        assert.equal(verifier.verify(JSON.parse(envelope.payload), now), null, "unsigned request is not authority");
      }
    }
    assert.equal(new HostApprovalVerifier(7, null).challenge(), null);
    assert.equal(new HostApprovalVerifier(7, "malformed-key").challenge(), null);
    assert.throws(() => signer.sign({ ...challenge, keyFingerprint: "different" }, "list", {}, now), /unavailable/);
    assert.throws(() => signer.sign(challenge, "execute" as "list", {}, now), /unavailable/);
    const stored = JSON.parse(await readFile(path, "utf8"));
    const privateKey = createPrivateKey({ key: Buffer.from(storage.decryptString(Buffer.from(stored.sealedKey, "base64")), "base64"), format: "der", type: "pkcs8" });
    const base = JSON.parse(signer.sign(challenge, "list", {}, now).payload);
    for (const mutation of [{ operation: "execute" }, { domain: "another-protocol" }, { version: 2 },
      { expiresAt: now + 30_001 }, { issuedAt: now + 1_001 }, { unexpected: "extra" }, { input: undefined }]) {
      const payload = JSON.stringify({ ...base, ...mutation });
      assert.equal(verifier.verify({ payload, signature: nativeSign(null, Buffer.from(payload), privateKey).toString("base64") }, now), null);
    }
    // Signer and verifier are two processes: on a Windows runner a child's clock read 1 ms behind a time its parent had sent.
    for (const ahead of [1, 1_000]) {
      assert.deepEqual(verifier.verify(signer.sign(challenge, "list", {}, now + ahead), now), { operation: "list", input: {} }, `${ahead} ms ahead`);
    }
  } finally { await env.cleanup(); }
});

test("saved permission list and revoke use the real enrolled signer", async () => {
  const env = await fixture();
  const signer = await loadHostApprovalSigner(join(env.root, "signing-key.sealed"), approvalStorage());
  const { HostApprovalVerifier } = await import(new URL("../../daemon/host-approval-auth.ts", import.meta.url).href);
  const verifier = new HostApprovalVerifier(7, signer.publicKey);
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 7);
  const scope = { kind: "room_workspace" as const, version: 1 as const, agentId: "agent", accountId: "owner", roomId: "room",
    workAttemptId: "5bff98b0-2ab1-41d7-88c4-e0eb62dff36a", workspacePath: "/private/workspace", canonicalWorkspacePath: "/private/workspace",
    provider: "claude-code" as const, toolId: "claude:Write", toolLabel: "Write", policySha256: "b".repeat(64) };
  const rule = { id: "rule", revision: 1, ownerId: `host-${verifier.challenge().keyFingerprint}`, scope, createdAtMs: 1 };
  const operations: unknown[] = [];
  wire.hostApprovals.challenge = () => verifier.challenge();
  wire.hostApprovals.request = envelope => {
    const authenticated = verifier.verify(envelope);
    assert.ok(authenticated);
    operations.push(authenticated);
    if (authenticated.operation === "list_tool_rules") return [rule];
    assert.equal(authenticated.operation, "revoke_tool_rule");
    return null;
  };
  const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, loadApprovalSigner: async () => signer });
  try {
    assert.deepEqual(await client.listHostToolRules("agent"), [rule]);
    await client.revokeHostToolRule({ agentId: "agent", ruleId: "rule", revision: 1 });
    assert.deepEqual(operations, [
      { operation: "list_tool_rules", input: { agentId: "agent" } },
      { operation: "revoke_tool_rule", input: { agentId: "agent", ruleId: "rule", revision: 1 } },
    ]);
    await assert.rejects(client.revokeHostToolRule({ agentId: "agent", ruleId: "rule", revision: 1 }, () => { throw new Error("Sender changed"); }), /Sender changed/);
    assert.equal(operations.length, 2);
  } finally { await closeServer(wire.server, env.socketPath); await env.cleanup(); }
});
