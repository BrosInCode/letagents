import { randomUUID } from "node:crypto";
import type { DaemonManifestEntry } from "../types.js";
import { repositoryStorageKey, resolveSourceRepositoryIdentity } from "../workspace-provisioner.js";
import type { ProviderExecutionCoordinatorOptions, ProviderExecutionDurability } from "./ports.js";

export type WorkAttemptOptions = Pick<ProviderExecutionCoordinatorOptions, "updateManifestEntry"> & {
  durability: Pick<ProviderExecutionDurability, "getAttempt" | "createAttempt">;
  workspace: {
    ephemeral: Pick<ProviderExecutionCoordinatorOptions["workspace"]["ephemeral"], "provision">;
    git: ProviderExecutionCoordinatorOptions["workspace"]["git"];
    gitCommand: ProviderExecutionCoordinatorOptions["workspace"]["gitCommand"];
  };
};

/** Gives an agent its work attempt and workspace on its first start; later starts reuse the saved one. */
export async function ensureWorkAttempt(
  options: WorkAttemptOptions,
  entry: DaemonManifestEntry,
): Promise<DaemonManifestEntry> {
  if (entry.work_attempt_id) {
    await options.durability.getAttempt(entry.work_attempt_id);
    return entry;
  }
  const sourcePath = entry.source_repo_path?.trim() || entry.workspace_path?.trim();
  if (!sourcePath) {
    const workAttemptId = randomUUID();
    const provisioned = await options.workspace.ephemeral.provision({
      workAttemptId,
      taskId: entry.id,
    });
    const attempt = await options.durability.createAttempt({
      taskId: entry.id,
      leaseId: entry.id,
      leaseEpoch: 0,
      workspacePath: provisioned.path,
      workAttemptId,
    });
    return options.updateManifestEntry(entry.id, (current) => ({
      ...current,
      source_repo_path: null,
      workspace_path: attempt.workspace_path,
      work_attempt_id: attempt.work_attempt_id,
    }));
  }
  const { remoteUrl: remote, revision } = await resolveSourceRepositoryIdentity(
    sourcePath,
    options.workspace.gitCommand,
  );
  const repo = repositoryStorageKey(remote);
  const workAttemptId = randomUUID();
  const provisioned = await options.workspace.git.provision({
    repo,
    workAttemptId,
    taskId: entry.id,
    remoteUrl: remote,
    revision,
    sourceRepoPath: sourcePath,
  });
  const attempt = await options.durability.createAttempt({
    taskId: entry.id,
    leaseId: entry.id,
    leaseEpoch: 0,
    workspacePath: provisioned.path,
    workAttemptId,
  });
  return options.updateManifestEntry(entry.id, (current) => ({
    ...current,
    source_repo_path: sourcePath,
    workspace_path: attempt.workspace_path,
    work_attempt_id: attempt.work_attempt_id,
  }));
}
