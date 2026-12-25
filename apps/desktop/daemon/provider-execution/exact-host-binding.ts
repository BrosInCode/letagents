import { sameProviderActionConnectionSnapshot, type ProviderActionHandle } from "../provider-action-port.js";
import { isCursorChildConnection } from "../provider-state-policy.js";
import type { DaemonManifestEntry } from "../types.js";
import type { BoundWorkerAuthorization } from "../worker-runtime-custody.js";
import type {
  ProviderExecutionCoordinatorOptions,
  ProviderExecutionDurability,
  ProviderExecutionStore,
  ProviderExecutionStreams,
} from "./ports.js";

export type ExactHostBindingOptions = {
  store: Pick<ProviderExecutionStore, "getEntry">;
  durability: Pick<ProviderExecutionDurability, "getAttempt">;
  bindings: Pick<ProviderExecutionCoordinatorOptions["bindings"], "get" | "credentialFor">;
  streams: Pick<ProviderExecutionStreams, "get">;
  authority: Pick<ProviderExecutionCoordinatorOptions["authority"], "currentDaemonGeneration" | "ownsDaemonGeneration">;
  concurrency: Pick<ProviderExecutionCoordinatorOptions["concurrency"], "currentControlEpoch">;
  inbox: Pick<ProviderExecutionCoordinatorOptions["inbox"], "cursor">;
  host: Pick<ProviderExecutionCoordinatorOptions["host"], "requiresGrant" | "currentGrant">;
};

/** Delivery readiness comes from durable worker authority, never provider polling output. */
export async function hasExactHostBinding(
  options: ExactHostBindingOptions,
  entry: DaemonManifestEntry,
  handle: ProviderActionHandle,
  minted?: BoundWorkerAuthorization,
): Promise<boolean> {
  const ref = entry.provider_ref;
  const grant = options.host.currentGrant(entry);
  const daemonGeneration = options.authority.currentDaemonGeneration();
  const controlEpoch = options.concurrency.currentControlEpoch(entry.id);
  const cursorChildConnectionIsVolatile = entry.provider === "cursor"
    && entry.delivery_mode === "daemon_inbox"
    && isCursorChildConnection(ref?.provider_connection)
    && isCursorChildConnection(handle.providerConnection)
    && handle.pid === handle.providerConnection.pid;
  if (!ref || !grant || entry.work_attempt_id !== ref.work_attempt_id
    || options.streams.get(entry.id) !== handle
    || handle.workAttemptId !== ref.work_attempt_id
    || handle.providerContinuationId !== ref.provider_continuation_id
    || (!cursorChildConnectionIsVolatile
      && !sameProviderActionConnectionSnapshot(ref.provider_connection, handle.providerConnection))) return false;
  const binding = await options.bindings.get(entry.id);
  if (!binding || binding.entry_id !== entry.id || binding.room_id !== entry.room_id
    || binding.work_attempt_id !== ref.work_attempt_id
    || binding.execution_generation_id !== ref.execution_generation_id
    || binding.api_url !== grant.apiUrl) return false;
  const credential = await options.bindings.credentialFor(binding);
  if (!credential || (minted && (binding.agent_session_id !== minted.agentSessionId
    || binding.credential_ref !== minted.bearerId || credential !== minted.bearer))) return false;
  const attempt = await options.durability.getAttempt(ref.work_attempt_id);
  if (!attempt.execution_generations.some((candidate) =>
    candidate.execution_generation_id === ref.execution_generation_id && !candidate.terminal)) return false;
  if (entry.delivery_mode === "daemon_inbox") {
    const cursor = await options.inbox.cursor(entry.id);
    if (!cursor || cursor.agent_id !== entry.id || cursor.room_id !== entry.room_id) return false;
  } else if (!await options.host.requiresGrant(entry) || !binding.room_cursor) return false;
  if (!await options.authority.ownsDaemonGeneration(daemonGeneration)) return false;
  const current = await options.store.getEntry(entry.id, "summary");
  return Boolean(current && current.desired_state === "running"
    && current.delivery_mode === entry.delivery_mode && current.room_id === entry.room_id
    && current.work_attempt_id === ref.work_attempt_id
    && current.provider_ref?.work_attempt_id === ref.work_attempt_id
    && current.provider_ref.execution_generation_id === ref.execution_generation_id
    && current.provider_ref.provider_continuation_id === ref.provider_continuation_id
    && sameProviderActionConnectionSnapshot(current.provider_ref.provider_connection, ref.provider_connection)
    && handle.workAttemptId === ref.work_attempt_id
    && handle.providerContinuationId === ref.provider_continuation_id
    && (sameProviderActionConnectionSnapshot(handle.providerConnection, ref.provider_connection)
      || (cursorChildConnectionIsVolatile
        && isCursorChildConnection(handle.providerConnection)
        && handle.pid === handle.providerConnection.pid))
    && options.streams.get(entry.id) === handle
    && options.host.currentGrant(current) === grant
    && options.concurrency.currentControlEpoch(entry.id) === controlEpoch);
}
