// Shared fixtures for the supervised agent inbox store tests, split out of supervised-agent-inbox-store.test.ts.
// It is not a test file: the *.test.ts glob does not match it.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ManifestStore } from "../manifest-store.js";
import type { DaemonManifestEntry } from "../types.js";
import { removeTestDirectory } from "../../electron/__tests__/harness.js";

export const TEST_PROVIDER_TURN_AUTHORITY = {
  work_attempt_id: "attempt",
  origin_execution_generation_id: "generation",
  provider_continuation_id: "continuation",
} as const;

export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "letagents-supervised-inbox-"));
  return { root, database: join(root, "daemon-state.sqlite"), legacy: join(root, "legacy.json"), cleanup: () => removeTestDirectory(root) };
}

export async function seedActiveAgent(env: Awaited<ReturnType<typeof fixture>>, input: {
  agentId: string; roomId: string; workAttemptId: string; executionGenerationId: string; providerContinuationId: string;
  operationalExecution?: boolean; provider?: "codex" | "claude-code";
}): Promise<void> {
  const manifest = new ManifestStore(env.database);
  const loaded = await manifest.load();
  const active: DaemonManifestEntry = {
    id: input.agentId, room_id: input.roomId, display_name: input.agentId,
    provider: input.provider ?? "codex", model: null, charter: "test", desired_state: "running",
    observed_state: "working", condition: "none", permission_profile_id: null,
    delivery_mode: "daemon_inbox", provider_launch_policy: {}, created_by: "test",
    created_at: "2026-08-05T00:00:00.000Z", workspace_path: "/tmp/workspace",
    work_attempt_id: input.workAttemptId,
    provider_ref: {
      work_attempt_id: input.workAttemptId,
      provider_continuation_id: input.providerContinuationId,
      provider_connection: input.provider === "claude-code"
        ? { kind: "claude_cli", pid: 4311, processIdentity: "test:4311" }
        : { kind: "codex_app_server", url: "http://127.0.0.1:4311", pid: 4311, processIdentity: "test:4311" },
      execution_generation_id: input.executionGenerationId,
    },
    workplace_liveness: { state: "reachable", observed_at: "2026-08-05T00:00:00.000Z", detail: null },
    native_liveness: { state: "active", observed_at: "2026-08-05T00:00:00.000Z", detail: null },
    activity: [], restart_count: 0, last_turn_control_sequence: 0,
  };
  await manifest.write([...loaded.entries.filter((entry) => entry.id !== input.agentId), active]);
  await manifest.close();
  if (input.operationalExecution) {
    const database = new DatabaseSync(env.database);
    try {
      database.prepare(`INSERT INTO work_attempts
        (work_attempt_id,task_id,lease_id,current_lease_epoch,workspace_path,workspace_repo,workspace_remote_url,
          workspace_resolved_revision,workspace_bare_path,state,created_at)
        VALUES (?,?,?,1,?,'repo','https://example.test/repo.git',?,?,'active',?)`).run(
        input.workAttemptId, "task", "lease", active.workspace_path!, "a".repeat(40), join(env.root, "bare.git"), active.created_at,
      );
      database.prepare("INSERT INTO work_attempt_lease_epochs VALUES(?,0,'lease',1,?)").run(input.workAttemptId, active.created_at);
      database.prepare("INSERT INTO work_attempt_executions VALUES(?,?,?,'provider',1,NULL)")
        .run(input.executionGenerationId, input.workAttemptId, active.created_at);
    } finally { database.close(); }
  }
}
