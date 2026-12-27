import { devMcpServerEntryFromEnv } from "../dev-spawn-options.js";
import { isEphemeralWorkspaceMarker } from "../ephemeral-workspace-provisioner.js";
import type { ProviderActionSpawn } from "../provider-action-port.js";
import type { deriveProviderConfigurationSnapshot } from "../provider-configuration.js";
import type { DaemonManifestEntry, TaskWorkAttempt } from "../types.js";
import type { InstalledOpenModelCredential } from "../worker-runtime-custody.js";
import type { ProviderExecutionConfiguration } from "./ports.js";

export type LaunchRequestInput = {
  entry: DaemonManifestEntry;
  attempt: Pick<TaskWorkAttempt, "work_attempt_id" | "workspace_path" | "workspace_identity">;
  executionGenerationId: string;
  generationNumber: number;
  launchSnapshot: ReturnType<typeof deriveProviderConfigurationSnapshot>;
  launchConfiguration: Pick<ProviderExecutionConfiguration, "image_input">;
  requestedAuthorityMode: "typed";
  resumeWorker: ProviderActionSpawn["supervisorWorkerSession"] | null;
  openModelCredential: InstalledOpenModelCredential | null;
  socketPath: string;
  onProgress(): void;
  onNativeStarted(): void;
};

/** What the provider is asked to start, for a fresh start and a resume alike. */
export function launchRequest(input: LaunchRequestInput): ProviderActionSpawn {
  const {
    entry,
    attempt,
    executionGenerationId,
    generationNumber,
    launchSnapshot,
    launchConfiguration,
    requestedAuthorityMode,
    resumeWorker,
    openModelCredential,
  } = input;
  const devMcpServerEntryPath = devMcpServerEntryFromEnv() ?? undefined;
  return {
    onProgress: input.onProgress,
    onNativeStarted: input.onNativeStarted,
    workAttemptId: attempt.work_attempt_id,
    roomId: entry.room_id,
    cwd: attempt.workspace_path,
    // The validated work-attempt identity is the authority for the exact
    // workspace being launched, including entries with legacy launch intent.
    workspaceKind: isEphemeralWorkspaceMarker(attempt.workspace_identity)
      ? "room_scratch"
      : "git_worktree",
    launchPolicy: launchSnapshot.launchPolicy,
    ...(launchSnapshot.homeHarness ? { homeHarness: true as const } : {}),
    // Read when the runtime starts: OpenCode learns a model takes images from its launch configuration.
    ...(launchSnapshot.provider === "open-model" && launchConfiguration.image_input === true ? { imageInput: true as const } : {}),
    provider: launchSnapshot.provider,
    model: launchSnapshot.model,
    reasoningEffort: launchSnapshot.reasoningEffort,
    permissionProfileId: launchSnapshot.permissionProfileId,
    configurationRevision: launchSnapshot.configurationRevision,
    deliveryMode: entry.delivery_mode ?? "daemon_inbox",
    lifecycleAuthorityMode: requestedAuthorityMode,
    agentDisplayName: entry.display_name,
    actionId: `manifest:${entry.id}:generation:${generationNumber}`,
    supervisorEntryId: entry.id,
    supervisorSocketPath: input.socketPath,
    supervisorExecutionGenerationId: executionGenerationId,
    ...(resumeWorker ? { supervisorWorkerSession: resumeWorker } : {}),
    ...(devMcpServerEntryPath && ["codex", "open-model", "cursor", "claude-code", "antigravity"].includes(entry.provider)
      ? { devMcpServerEntryPath }
      : {}),
    ...(openModelCredential ? {
      providerCredential: {
        apiKey: openModelCredential.apiKey,
        baseUrl: openModelCredential.baseUrl,
        model: launchSnapshot.model?.trim() || openModelCredential.model,
        ...((!launchSnapshot.model?.trim() || launchSnapshot.model.trim() === openModelCredential.model)
          && openModelCredential.contextWindow != null ? { contextWindow: openModelCredential.contextWindow } : {}),
      },
    } : {}),
  };
}
