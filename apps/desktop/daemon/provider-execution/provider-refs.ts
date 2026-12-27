/** The reference to a saved provider process, and what a reattach through it returned. */
import type {
  ProviderActionAttachTerminal,
  ProviderActionHandle,
  ProviderActionRef,
} from "../provider-action-port.js";
import { ownerSetupRef } from "../provider-configuration.js";
import type { DaemonManifestEntry } from "../types.js";
import type { ProviderExecutionStore } from "./ports.js";

export const INCOMPLETE_PROCESS_REF_ERROR = "The recorded provider process has a process id and no process birth, so its absence cannot be proved.";

export type ProviderRefOptions = { store: Pick<ProviderExecutionStore, "getAgentConfiguration"> };

/**
 * The reference to an entry's process. Whether that process has its owner's
 * setup is read against the revision the store says it started with: the
 * entry carries none. A caller that has just read it passes it in; with none
 * to be had the reference is refused.
 */
export async function providerRef(
  options: ProviderRefOptions,
  entry: DaemonManifestEntry,
  lifecycleAuthorityMode?: "typed",
  appliedRevision?: number,
): Promise<ProviderActionRef> {
  const ref = entry.provider_ref;
  if (!ref) throw new Error("Manifest entry has no durable provider ref.");
  const startedAt = appliedRevision ?? (await options.store.getAgentConfiguration(entry.id))?.runtime_configuration_revision;
  return {
    workAttemptId: ref.work_attempt_id,
    providerContinuationId: ref.provider_continuation_id,
    provider: entry.provider,
    providerConnection: ref.provider_connection,
    ...(lifecycleAuthorityMode ? { lifecycleAuthorityMode } : {}),
    ...ownerSetupRef(entry, startedAt),
  };
}

/** The authority the store froze for the saved process when it started. */
export async function frozenLifecycleAuthority(
  options: { store: Pick<ProviderExecutionStore, "getAgentConfiguration" | "readRuntimeLifecycleAuthority"> },
  entry: DaemonManifestEntry,
): Promise<"typed" | null> {
  const ref = entry.provider_ref;
  if (!ref?.provider_connection) return null;
  const appliedRevision = (await options.store.getAgentConfiguration(entry.id))?.runtime_configuration_revision;
  if (!Number.isSafeInteger(appliedRevision) || appliedRevision! < 1) return null;
  return options.store.readRuntimeLifecycleAuthority({
    agentId: entry.id,
    executionGenerationId: ref.execution_generation_id,
    providerConnection: ref.provider_connection,
    configurationRevision: appliedRevision!,
  });
}

export function isAttachTerminal(
  attachment: ProviderActionHandle | ProviderActionAttachTerminal,
): attachment is ProviderActionAttachTerminal {
  return "state" in attachment && attachment.state === "terminal";
}
