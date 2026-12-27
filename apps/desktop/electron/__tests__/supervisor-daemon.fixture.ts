// Shared fixtures for the supervisor-daemon tests, split out of supervisor-daemon.test.ts.
// It is not a test file: the *.test.ts glob does not match it.
import { mkdtemp, mkdir, rm, unlink } from "node:fs/promises";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { protectOwnerPrivate } from "../../../../shared/owner-private-fs.mjs";
import {
  SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
  type DaemonProcessIdentity,
  mapEntry,
  supervisorDaemonSpawnEnvironment,
} from "../main/supervisor-daemon.js";
import type { HostApprovalCandidate } from "../../shared/host-approvals.js";
import { OS_BIRTH, createTestDaemonServer, testDaemonEndpoint } from "./platform.js";

export const daemonScriptPath = join(dirname(fileURLToPath(import.meta.url)), "../../daemon/main.ts");

export const daemonClientPath = join(dirname(fileURLToPath(import.meta.url)), "../main/supervisor-daemon/client-lifecycle.ts");

export function approvalStorage() {
  const key = randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    encryptString(value: string) {
      const nonce = randomBytes(12); const cipher = createCipheriv("aes-256-gcm", key, nonce);
      const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
    },
    decryptString(value: Buffer) {
      const cipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString("utf8");
    },
  };
}

export function hostApprovalCandidate(): HostApprovalCandidate {
  return { reference: { requestId: "request_1", requestVersion: 1, requestSha256: "a".repeat(64),
    agentId: "agent_1", roomId: "room_1", executionGenerationId: "execution_1", runtimeGenerationId: "runtime_1",
    turnId: "turn_1", providerContinuationId: "session_1", providerTurnId: "native_turn_1", connectionId: "connection_1", nativeRequestId: 1 },
    presentation: { agentId: "agent_1", displayName: "GardenPoint", provider: "codex", title: "Run a command",
      details: '{"command":"private-host-command"}', denyScope: "request" },
    status: "pending", detail: null, recordedDecision: null };
}

export function wireEntryWithCausalProjection(): Parameters<typeof mapEntry>[0] {
  return {
    id: "agent_1", room_id: "room_1", display_name: "Aster", provider: "codex", model: null, charter: "help",
    desired_state: "running", observed_state: "working", condition: "none", permission_profile_id: null,
    created_by: "user", created_at: "2026-01-01T00:00:00.000Z",
    room_agent_state: {
      connection: { state: "connected", observed_at: "2026-01-01T00:00:00.000Z", detail: null },
      ingress: { state: "observing", observed_at: "2026-01-01T00:00:00.000Z", detail: null },
      inbox: { state: "blocked", pending_count: 2, blocked_by_message_id: "msg_1", detail: null },
      turn: { state: "idle", inbox_item_id: null, source_message_id: null, provider_turn_id: null, detail: null },
      task: { state: "none", task_id: null, title: null },
    },
    delivery_receipts: [{
      inbox_item_id: "inbox_1", source_message_id: "msg_1", fifo_sequence: 7, state: "blocked", attempt_count: 3,
      canonical_message_id: "msg_reply_1",
      reply_client_message_id: "supervised-room:agent_1:msg_1:reply:v1",
      provider_turn_id: null, blocked_by_message_id: null, error: "failed", failure_code: null, terminal_reason: null, updated_at: "2026-01-01T00:00:00.000Z",
      timeline: [{ event_sequence: 1, phase: "blocked", observed_at: "2026-01-01T00:00:00.000Z", detail: "failed" }],
    }],
  };
}

export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "letagents-electron-supervisor-"));
  await protectOwnerPrivate(root, "directory", { force: true });
  return { root, ...testDaemonEndpoint(root), cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) };
}

export function fakeChild(): ChildProcess {
  const child = { once() { return child; }, unref() { return child; } };
  return child as unknown as ChildProcess;
}

export function fakeDaemonProcessIdentity(
  overrides: Partial<Omit<DaemonProcessIdentity, "expectedScriptPath">> = {},
): Omit<DaemonProcessIdentity, "expectedScriptPath"> {
  return {
    pid: 77,
    kernelStartTime: OS_BIRTH.first,
    command: `${process.execPath} ${daemonScriptPath}`,
    state: "live",
    ...overrides,
  };
}

export async function startWireDaemon(
  socketPath: string,
  version: number,
  generation: number,
  onPrepare?: () => void,
  implementationVersion = SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
  controlTurnDelayMs = 0,
  unresponsiveAfterPrepare = false,
  agentLifecycleCapability = true,
  manifestListDelayMs = 0,
  runtimeEnvironmentFingerprint?: string,
  prepareHandoffResponseDelayMs = 0,
  retireResponseDelayMs = 0,
  configurationApplyResponseDelayMs = 0,
) {
  const entries: Array<Record<string, any>> = [];
  const requests: Array<{ method: string; params: Record<string, any> | undefined }> = [];
  const statusRecoveryDiagnostics: { value: unknown } = { value: undefined };
  const runtimeRecoveryCapability = { v2: true };
  const maintenance = { unresponsive: false, id: null as string | null };
  const negotiation = { delayMs: 0, error: null as string | null };
  // What a changes-only state watch is answered with once it holds a state; null answers with the whole state.
  const stateChanges: { value: null | { entries: Array<Record<string, any>>; removed_entry_ids: string[]; entry_order: string[] } } = { value: null };
  const hostApprovals = { challenge: (): unknown => null, request: (_params: unknown): unknown => { throw new Error("unsupported"); } };
  // Extra wire fields a test wants the configuration replies to carry, such as an agent app that asks for image input.
  const configurationExtras: { value: Record<string, unknown> } = { value: {} };
  const capturedEnvironment = supervisorDaemonSpawnEnvironment();
  const compatibilityFingerprint: { value: string | null } = {
    value: capturedEnvironment.LETAGENTS_SUPERVISOR_COMPATIBILITY_FINGERPRINT!,
  };
  let handoffPrepared = false;
  const handoff = { prepare: null as null | (() => Promise<void>) };
  const rpcEffects: Array<{
    effect_id: string;
    agent_id: string;
    kind: string;
    daemon_generation: number;
    state: "prepared" | "executing" | "completed" | "failed" | "uncertain";
    result?: unknown;
    error?: string | null;
    updated_at: string;
  }> = [];
  let rpcEffectCounter = 0;
  let watchSequence = 7;
  const watchWaiters = new Set<() => void>();
  const wakeWatchWaiters = () => {
    for (const wake of watchWaiters) wake();
    watchWaiters.clear();
  };
  const stallAsyncAck = new Set<string>();
  const asyncEffectOverride: { value: null | { state: "failed" | "uncertain"; error: string } } = { value: null };
  const scheduleAsyncRpcEffect = (
    kind: string,
    agentId: string,
    delayMs: number,
    computeOutcome: () => unknown,
  ) => {
    const effectId = `rpc:${kind}:${++rpcEffectCounter}`;
    const settleView = () => {
      const override = asyncEffectOverride.value;
      if (override) {
        return {
          effect_id: effectId,
          agent_id: agentId,
          kind,
          daemon_generation: generation,
          state: override.state,
          error: override.error,
          updated_at: "2026-01-01T00:00:01.000Z",
        };
      }
      return {
        effect_id: effectId,
        agent_id: agentId,
        kind,
        daemon_generation: generation,
        state: "completed" as const,
        result: computeOutcome(),
        updated_at: "2026-01-01T00:00:01.000Z",
      };
    };
    if (delayMs > 0) {
      const pending = {
        effect_id: effectId,
        agent_id: agentId,
        kind,
        daemon_generation: generation,
        state: "executing" as const,
        updated_at: "2026-01-01T00:00:00.000Z",
      };
      rpcEffects.push(pending);
      watchSequence += 1;
      wakeWatchWaiters();
      setTimeout(() => {
        const index = rpcEffects.findIndex((item) => item.effect_id === effectId);
        if (index >= 0) rpcEffects[index] = settleView();
        watchSequence += 1;
        wakeWatchWaiters();
      }, delayMs).unref?.();
    } else {
      rpcEffects.push(settleView());
      watchSequence += 1;
      wakeWatchWaiters();
    }
    return { effect_id: effectId, daemon_generation: generation };
  };
  const server = createTestDaemonServer(socketPath, (socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      const request = JSON.parse(buffer.slice(0, buffer.indexOf("\n"))) as { id: string; method: string; params?: Record<string, any> };
      requests.push({ method: request.method, params: request.params });
      if (unresponsiveAfterPrepare && handoffPrepared && (request.method === "daemon.negotiate" || request.method === "daemon.status")) return;
      if (stallAsyncAck.has(request.method)) return;
      let result: unknown;
      let responseDelayMs = 0;
      if (request.method === "daemon.negotiate" || request.method === "daemon.status") {
        if (maintenance.unresponsive) return;
        if (request.method === "daemon.negotiate") {
          if (negotiation.error) {
            socket.end(`${JSON.stringify({ version, id: request.id, ok: false, error: negotiation.error })}\n`);
            return;
          }
          responseDelayMs = negotiation.delayMs;
        }
        result = { maintenance_hold_id: maintenance.id, healthy: true, protocol_version: version, implementation_version: implementationVersion, runtime_environment_fingerprint: runtimeEnvironmentFingerprint ?? capturedEnvironment.LETAGENTS_SUPERVISOR_RUNTIME_ENVIRONMENT_FINGERPRINT, compatibility_fingerprint: compatibilityFingerprint.value, capabilities: { room_delivery_retry: true, agent_inspector_detail_v1: true, agent_inspector_settings_v1: true, agent_room_move_v1: true, agent_lifecycle_v1: agentLifecycleCapability, agent_runtime_recovery_v1: true, agent_runtime_recovery_v2: runtimeRecoveryCapability.v2, agent_state_subscription_v1: true, async_rpc_effects_v1: true }, generation, pid: 77, started_at: "2026-01-01T00:00:00.000Z",
          ...(statusRecoveryDiagnostics.value === undefined ? {} : { recovery_diagnostics: statusRecoveryDiagnostics.value }) };
      } else if (request.method === "daemon.prepare_handoff") {
        if (handoff.prepare) {
          void handoff.prepare().then(
            () => socket.end(`${JSON.stringify({ version, id: request.id, ok: true, result: { accepted: true } })}\n`),
            error => socket.end(`${JSON.stringify({ version, id: request.id, ok: false, error: String(error) })}\n`),
          );
          return;
        }
        result = { accepted: true };
        handoffPrepared = true;
        responseDelayMs = prepareHandoffResponseDelayMs;
        setTimeout(() => onPrepare?.(), prepareHandoffResponseDelayMs + 5);
      } else if (request.method === "manifest.list") {
        result = entries;
        responseDelayMs = manifestListDelayMs;
      } else if (request.method === "manifest.get_entry") {
        result = entries.find((candidate) => candidate.id === request.params?.entry_id) ?? null;
        responseDelayMs = manifestListDelayMs;
      } else if (request.method === "manifest.watch_state") {
        const replyWatch = () => {
          if (socket.destroyed) return;
          const payload = request.params?.changed_only === true && Number(request.params.after_sequence) > 0 && stateChanges.value
            ? { daemon_generation: generation, sequence: 8, complete: false, ...stateChanges.value, ...(rpcEffects.length > 0 ? { rpc_effects: rpcEffects.map((item) => ({ ...item })) } : {}) }
            : request.params?.changed_only === true && Number(request.params.after_sequence) > 0 && rpcEffects.length > 0
              ? { daemon_generation: generation, sequence: watchSequence, complete: false, entries: [], removed_entry_ids: [], entry_order: entries.map((item) => item.id), rpc_effects: rpcEffects.map((item) => ({ ...item })) }
              : { daemon_generation: generation, sequence: watchSequence, entries, ...(rpcEffects.length > 0 ? { rpc_effects: rpcEffects.map((item) => ({ ...item })) } : {}) };
          socket.end(`${JSON.stringify({ version, id: request.id, ok: true, result: payload })}\n`);
        };
        const afterGen = Number(request.params?.after_daemon_generation ?? 0);
        const afterSeq = Number(request.params?.after_sequence ?? 0);
        const waitMs = Number(request.params?.wait_ms ?? 0);
        if (afterGen === generation && afterSeq >= watchSequence && waitMs > 0 && !stateChanges.value) {
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            watchWaiters.delete(finish);
            replyWatch();
          };
          const timer = setTimeout(finish, Math.min(waitMs, 5_000));
          timer.unref?.();
          watchWaiters.add(finish);
          socket.once("close", () => {
            clearTimeout(timer);
            watchWaiters.delete(finish);
          });
          return;
        }
        replyWatch();
        return;
      } else if (request.method === "manifest.put") {
        const next = { ...request.params!.entry, workplace_liveness: { state: "unknown", observed_at: null, detail: null }, native_liveness: { state: "unknown", observed_at: null, detail: null }, activity: [] };
        const existing = entries.find((candidate) => candidate.id === next.id);
        if (!existing) entries.push(next);
        result = existing ?? next;
      } else if (request.method === "manifest.set_desired_state") {
        const entry = entries.find((candidate) => candidate.id === request.params!.id)!;
        entry.desired_state = request.params!.desired_state;
        result = entry;
      } else if (request.method === "manifest.compare_and_set_desired_state") {
        const entry = entries.find((candidate) => candidate.id === request.params!.id)!;
        const applied = entry.desired_state === request.params!.expected_desired_state;
        if (applied) entry.desired_state = request.params!.desired_state;
        result = { applied, entry };
      } else if (request.method === "supervisor.recover_agent_runtime") {
        result = scheduleAsyncRpcEffect("rpc_recover_agent_runtime", String(request.params!.entry_id), 0, () => {
          const entry = entries.find((candidate) => candidate.id === request.params!.entry_id)!;
          entry.observed_state = "starting";
          entry.condition = "none";
          entry.provider_ref = null;
          return { outcome: "recovering", entry };
        });
      } else if (request.method === "manifest.control_turn") {
        responseDelayMs = controlTurnDelayMs;
        result = {
          entryId: request.params!.id,
          workAttemptId: request.params!.work_attempt_id,
          executionGenerationId: request.params!.execution_generation_id,
          actionId: request.params!.action_id,
          capability: "native_interrupt",
          interrupted: true,
          resumed: Boolean(request.params!.correction),
          state: request.params!.correction ? "working" : "idle",
          duplicate: false,
          stages: ["delivered", "interrupting", "applied", "resumed"],
        };
      } else if (request.method === "supervisor.get_agent_inspector_detail") {
        result = { availability: "not_loaded", entry_id: request.params!.entry_id, room_id: request.params!.room_id, requested_source_message_id: request.params!.source_message_id, inbox_item_id: null, source_message: null, receipt: null, terminal: null, publication: null, timeline: [], items: [], history_boundary: null };
      } else if (request.method === "supervisor.get_agent_configuration") {
        result = { entry_id: request.params!.entry_id, daemon_generation: request.params!.daemon_generation, provider: "codex", model: null, reasoning_effort: null, charter: "help", permission_profile_id: null, supervised_permission_profiles: [{ id: "full_access", label: "Full access", description: "Trusted local access.", status: "available", risk: "high", detail: null, isDefault: true }], provider_launch_policy: {}, config_revision: 1, runtime_configuration_revision: 1, ...configurationExtras.value };
      } else if (request.method === "supervisor.update_agent_configuration") {
        result = { outcome: "updated", configuration: { entry_id: request.params!.entry_id, daemon_generation: request.params!.daemon_generation, provider: "codex", model: request.params!.configuration?.model ?? null, reasoning_effort: request.params!.configuration?.reasoning_effort ?? null, charter: request.params!.configuration?.charter ?? "help", permission_profile_id: request.params!.configuration?.permission_profile_id ?? null, supervised_permission_profiles: [{ id: "full_access", label: "Full access", description: "Trusted local access.", status: "available", risk: "high", detail: null, isDefault: true }], provider_launch_policy: {}, config_revision: Number(request.params!.expected_revision) + 1, runtime_configuration_revision: 1, ...configurationExtras.value } };
      } else if (request.method === "supervisor.apply_agent_configuration") {
        result = scheduleAsyncRpcEffect(
          "rpc_apply_agent_configuration",
          String(request.params!.entry_id),
          configurationApplyResponseDelayMs,
          () => ({ outcome: request.params!.entry_id === "agent_invalid" ? "invented" : "restarting" }),
        );
      } else if (request.method === "supervisor.retire_agent") {
        result = scheduleAsyncRpcEffect(
          "rpc_retire_agent",
          String(request.params!.entry_id),
          retireResponseDelayMs,
          () => (request.params!.grant_revoked_without_worker_session === true || typeof request.params!.revoked_agent_session_id === "string"
            ? { outcome: "retired" }
            : request.params!.entry_id === "agent_grant_only"
              ? { outcome: "revocation_required", revocation_kind: "grant_only" }
              : { outcome: "revocation_required", revocation_kind: "worker_session", agent_session_id: "session_exact" }),
        );
      } else if (request.method === "supervisor.purge_agent") {
        result = request.params!.grant_revoked_without_worker_session === true || typeof request.params!.revoked_agent_session_id === "string"
          ? { outcome: "purged", purged_work_attempt_id: "attempt-cleanup" }
          : request.params!.entry_id === "agent_grant_only"
            ? { outcome: "revocation_required", operation_id: "purge:agent_grant_only", revocation_kind: "grant_only" }
            : { outcome: "revocation_required", operation_id: `purge:${request.params!.entry_id}`, revocation_kind: "worker_session", agent_session_id: "session_exact" };
      } else if (request.method === "supervisor.get_current_room_move" && request.params!.entry_id === "agent_none") {
        result = null;
      } else if (request.method === "supervisor.get_rpc_effect") {
        const match = rpcEffects.find(
          (item) => item.effect_id === request.params?.effect_id && item.daemon_generation === request.params?.daemon_generation,
        );
        result = match ? { ...match } : null;
      } else if (["supervisor.prepare_room_move", "supervisor.commit_room_move", "supervisor.get_room_move", "supervisor.get_current_room_move", "supervisor.acknowledge_room_move_source_revocation", "supervisor.rollback_room_move"].includes(request.method)) {
        result = { operation_id: request.params!.operation_id ?? `inspector-room-move:${request.params!.entry_id}:${request.params!.request_id}`, request_id: request.params!.request_id ? `inspector:${request.params!.request_id}` : "inspector:request_1", agent_id: request.params!.entry_id, source_room_id: "room_1", destination_room_id: "room_2", daemon_generation: request.params!.daemon_generation, work_attempt_id: "attempt_1", execution_generation_id: "execution_1", agent_session_id: "session_1", phase: request.method === "supervisor.prepare_room_move" ? "prepared" : "bootstrapping_destination_tail", remote_room_id: request.method === "supervisor.prepare_room_move" ? null : "room_2", destination_cursor: null, source_credentials_revoked: request.method !== "supervisor.prepare_room_move", error: null, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:01.000Z" };
      } else if (request.method === "attempt.read") {
        const entry = entries.find((candidate) => candidate.id === request.params!.id)!;
        result = { entry_id: entry.id, work_attempt_id: null, workspace_path: entry.workspace_path, last_terminal: null, restart_count: 0, activity: entry.activity };
      } else if (request.method === "supervisor.retry_room_delivery") {
        result = { accepted: true };
      } else if (request.method === "supervisor.install_host_grant") {
        result = scheduleAsyncRpcEffect(
          "rpc_install_host_grant",
          String(request.params!.entry_id),
          0,
          () => ({ status: "installed" }),
        );
      } else if (request.method === "supervisor.sync_execution_delegations") {
        result = { status: "queued" };
      } else if (request.method === "supervisor.install_open_model_credential") {
        result = { status: "installed" };
      } else if (request.method === "supervisor.bootstrap_room_ingress") {
        result = scheduleAsyncRpcEffect(
          "rpc_bootstrap_room_ingress",
          String(request.params!.entry_id),
          0,
          () => ({ status: "bootstrapped", last_observed_message_id: null }),
        );
      } else if (request.method === "supervisor.host_approval_challenge") {
        result = hostApprovals.challenge();
      } else if (request.method === "supervisor.host_approval_request") {
        try { result = hostApprovals.request(request.params); }
        catch (error) { socket.end(`${JSON.stringify({ version, id: request.id, ok: false, error: String(error) })}\n`); return; }
      } else {
        socket.end(`${JSON.stringify({ version, id: request.id, ok: false, error: "unsupported" })}\n`);
        return;
      }
      const response = `${JSON.stringify({ version, id: request.id, ok: true, result })}\n`;
      if (responseDelayMs) setTimeout(() => { if (!socket.destroyed) socket.end(response); }, responseDelayMs);
      else socket.end(response);
    });
  });
  await mkdir(dirname(socketPath), { recursive: true });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
  return { server, entries, requests, hostApprovals, configurationExtras, handoff, statusRecoveryDiagnostics, runtimeRecoveryCapability, compatibilityFingerprint, maintenance, negotiation, stateChanges, stallAsyncAck, asyncEffectOverride };
}

export async function closeServer(server: Server | null, socketPath: string): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await unlink(socketPath).catch(() => undefined);
}
