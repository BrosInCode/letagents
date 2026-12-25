import { createHash } from "node:crypto";
import type { DaemonManifestEntry } from "../types.js";
import type { ProviderExecutionConfiguration, ProviderExecutionCoordinatorOptions } from "./ports.js";

export type LaunchAdmissionOptions = {
  authority: Pick<ProviderExecutionCoordinatorOptions["authority"], "currentDaemonGeneration">;
  inbox: Pick<ProviderExecutionCoordinatorOptions["inbox"], "cursor">;
  host: Pick<ProviderExecutionCoordinatorOptions["host"], "requiresGrant" | "currentGrant" | "currentOpenModelCredential">;
};

/** Remembers what a failed native start was given, so that a reminder with the same inputs does not repeat it. */
export class LaunchAdmissions {
  private readonly failed = new Map<string, string>();

  constructor(private readonly options: LaunchAdmissionOptions) {}

  recordFailure(entryId: string, identity: string): void {
    this.failed.set(entryId, identity);
  }

  failedIdentity(entryId: string): string | undefined {
    return this.failed.get(entryId);
  }

  forget(entryId: string): void {
    this.failed.delete(entryId);
  }

  forgetAll(): void {
    this.failed.clear();
  }

  async identity(
    entry: DaemonManifestEntry,
    controlEpoch: number,
    configuration: ProviderExecutionConfiguration,
    grant = this.options.host.currentGrant(entry),
    credential = entry.provider === "open-model"
      ? this.options.host.currentOpenModelCredential(entry.id, this.options.authority.currentDaemonGeneration()) : null,
  ): Promise<string | null> {
    if (!entry.work_attempt_id || !Number.isSafeInteger(configuration.config_revision)) return null;
    const cursor = entry.delivery_mode === "daemon_inbox" ? await this.options.inbox.cursor(entry.id) : null;
    if (entry.delivery_mode === "daemon_inbox"
      && (!cursor || cursor.agent_id !== entry.id || cursor.room_id !== entry.room_id)) return null;
    if (await this.options.host.requiresGrant(entry) && !grant) return null;
    if (entry.provider === "open-model" && !credential) return null;
    // Process-local admission identity, never a persisted/logged credential or
    // a cache of healthy convergence. Failed-generation/projection progress and
    // routine inbox advancement do not create new native launch authority.
    const { supervisorGrant: _secret, ...grantIdentity } = grant ?? { supervisorGrant: null };
    return createHash("sha256").update(JSON.stringify({
      entryId: entry.id, roomId: entry.room_id, provider: entry.provider,
      deliveryMode: entry.delivery_mode ?? "daemon_inbox", desiredState: entry.desired_state,
      daemonGeneration: this.options.authority.currentDaemonGeneration(), controlEpoch,
      configurationRevision: configuration.config_revision,
      workAttemptId: entry.work_attempt_id, workspace: entry.workspace_path,
      providerRef: entry.provider_ref, grant: grant ? grantIdentity : null,
      credential, cursor: cursor ? { agentId: cursor.agent_id, roomId: cursor.room_id } : null,
    })).digest("hex");
  }
}
