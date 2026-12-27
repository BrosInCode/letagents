/** Reads an agent's saved entry, and says whether a launch that began earlier may still act on it. */
import type { DaemonManifestEntry } from "../types.js";
import type { ProviderExecutionCoordinatorOptions, ProviderExecutionStore } from "./ports.js";

export type EntryReadOptions = { store: Pick<ProviderExecutionStore, "getEntryWithVersion"> };

export type CurrentEntryOptions = EntryReadOptions & {
  authority: Pick<ProviderExecutionCoordinatorOptions["authority"], "isHandoffScheduled">;
  concurrency: Pick<ProviderExecutionCoordinatorOptions["concurrency"], "currentControlEpoch">;
};

export async function loadVersionedEntry(
  options: EntryReadOptions,
  entryId: string,
): Promise<{ entry: DaemonManifestEntry; version: number } | null> {
  return (await options.store.getEntryWithVersion(entryId, "summary")) ?? null;
}

export async function launchVersionedEntryIfCurrent(
  options: CurrentEntryOptions,
  entryId: string,
  expectedEpoch: number,
): Promise<{ entry: DaemonManifestEntry; version: number } | null> {
  if (options.authority.isHandoffScheduled()
    || options.concurrency.currentControlEpoch(entryId) !== expectedEpoch) return null;
  const loaded = await loadVersionedEntry(options, entryId);
  if (options.authority.isHandoffScheduled()
    || options.concurrency.currentControlEpoch(entryId) !== expectedEpoch
    || loaded?.entry.desired_state !== "running") return null;
  return loaded;
}

export async function launchEntryIfCurrent(
  options: CurrentEntryOptions,
  entryId: string,
  expectedEpoch: number,
): Promise<DaemonManifestEntry | null> {
  return (await launchVersionedEntryIfCurrent(options, entryId, expectedEpoch))?.entry ?? null;
}
