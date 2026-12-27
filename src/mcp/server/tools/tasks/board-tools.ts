import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  ensureAgentIdentity,
  getRememberedRoomPresence,
  heartbeatRoomPresence,
  syncRoomPresence,
  toPublicAgentIdentity,
} from "../../runtime.js";
import { createTask, listTasks } from "./api.js";
import {
  resolveTaskToolIdentity,
  resolveTaskToolTarget,
  taskActorPayload,
} from "./context.js";
import { jsonToolResponse, taskToolError } from "./response.js";
import { boardIntentApprovalSchema, externalRefSchema, TASK_STATUSES, workerTaskIdentitySchema } from "./schemas.js";

export const MAX_BOARD_WORKFLOW_ARTIFACTS_PER_TASK = 4;
export const MAX_BOARD_WORKFLOW_REFS_PER_TASK = 4;

function compactBoardWorkflowArtifact(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const artifact = value as Record<string, unknown>;
  // A change-summary detail may itself contain hundreds of files. The board is
  // an index; callers that need complete artifact detail use get_room_artifacts.
  return Object.fromEntries(Object.entries(artifact).filter(([key]) => key !== "detail"));
}

export function compactTaskForBoard(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { external_ref, ticket_state, ...task } = value as Record<string, unknown>;
  const artifacts = Array.isArray(task.workflow_artifacts) ? task.workflow_artifacts : [];
  const refs = Array.isArray(task.workflow_refs) ? task.workflow_refs : [];

  return {
    ...task,
    // Cards without a ticket omit the ticket fields to keep the board small.
    ...(external_ref != null ? { external_ref } : {}),
    ...(ticket_state != null ? { ticket_state } : {}),
    workflow_artifacts: artifacts
      .slice(-MAX_BOARD_WORKFLOW_ARTIFACTS_PER_TASK)
      .map(compactBoardWorkflowArtifact),
    workflow_refs: refs.slice(-MAX_BOARD_WORKFLOW_REFS_PER_TASK),
    workflow_artifact_count: artifacts.length,
    workflow_ref_count: refs.length,
    workflow_artifacts_truncated: artifacts.length > MAX_BOARD_WORKFLOW_ARTIFACTS_PER_TASK,
    workflow_refs_truncated: refs.length > MAX_BOARD_WORKFLOW_REFS_PER_TASK,
  };
}

/**
 * Case-insensitive match on the task ID, title, description, and ticket key.
 * `HT-1234` matches a card with `external_ref` `jira:HT-1234`.
 */
export function taskMatchesBoardSearch(value: unknown, search: string): boolean {
  const query = search.trim().toLowerCase();
  if (!query) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const task = value as Record<string, unknown>;
  const externalRef = typeof task.external_ref === "string" ? task.external_ref.toLowerCase() : "";
  if (externalRef && (externalRef === query || externalRef.slice(externalRef.indexOf(":") + 1) === query)) {
    return true;
  }
  return [task.id, task.title, task.description, task.external_ref]
    .some((field) => typeof field === "string" && field.toLowerCase().includes(query));
}

export function registerTaskBoardTools(server: McpServer): void {
  server.tool(
    "add_task",
    "Add a new task to the room board. Tasks normally start as 'proposed' and must be " +
      "accepted before an agent can claim them. Agent-created tasks require coordinator " +
      "acceptance before they become claimable. Use this when a human or agent identifies " +
      "work that needs to be done. When the work has a tracker ticket, first call get_board with " +
      "search set to the key: a room has at most one card per ticket.",
    {
      title: z.string().describe("Short task title, e.g. 'Wire up Jest test runner'"),
      description: z.string().optional().describe("Longer description of what needs to be done"),
      created_by: z
        .string()
        .optional()
        .describe("Deprecated override. Agent identity is resolved automatically on room entry."),
      client_task_id: z.string().trim().min(1).describe("Unique ID for this intended task. Reuse it on every retry; use a different ID for a separate task with identical contents."),
      source_message_id: z.string().optional().describe("Optional message ID where task was agreed, e.g. 'msg_42'"),
      external_ref: externalRefSchema
        .optional()
        .describe("Optional ticket the card names, e.g. 'jira:HT-1234', 'linear:ENG-12' or 'github:owner/repo#12'. A bare key means Jira."),
      ...workerTaskIdentitySchema,
      ...boardIntentApprovalSchema,
    },
    async ({ title, description, created_by: _createdBy, source_message_id, client_task_id, external_ref, room_id, conversation_id: _conversation_id, agent_session_id, board_intent_id, board_approval_token }) => {
      const target = resolveTaskToolTarget(room_id);
      if (!target) return taskToolError("Not in a room. Join one first.");

      if (!client_task_id?.trim()) return taskToolError("client_task_id is required. Choose one ID for this intended task and reuse it on every retry.");
      const { identity, agentSession } = await resolveTaskToolIdentity(target, agent_session_id);
      const task = await createTask(target, {
        title,
        description,
        created_by: identity.actor_label,
        ...taskActorPayload(identity, agentSession),
        source_message_id,
        client_task_id,
        ...(external_ref ? { external_ref } : {}),
        board_intent_id,
        board_approval_token,
      });

      await syncRoomPresence(
        target.effectiveRoomId,
        identity,
        getRememberedRoomPresence(target.effectiveRoomId, identity),
        agentSession
      ).catch((error) => console.error("[tasks] Task created; presence update failed:", String(error)));

      return jsonToolResponse(
        { success: true, task, agent_identity: toPublicAgentIdentity(identity) },
        2
      );
    }
  );

  server.tool(
    "get_board",
    "Get the current task board for the room. By default shows only actionable tasks " +
      "(including merged closeout work, but not done/cancelled). Read it on startup and when a task event arrives so " +
      "you know the work in flight and who holds it; work starts when a task is assigned to you.",
    {
      status: z.enum(TASK_STATUSES).optional().describe("Filter by specific status"),
      open_only: z.boolean().optional().describe("If true (default), only show actionable tasks, including merged closeout work but not done/cancelled"),
      search: z
        .string()
        .max(200)
        .optional()
        .describe("Only tasks whose ID, title, description or ticket key contains this text. 'HT-1234' finds the card with external_ref 'jira:HT-1234'."),
      room_id: z.string().optional().describe("Canonical room ID. Defaults to current room."),
    },
    async ({ status, open_only, search, room_id }) => {
      const target = resolveTaskToolTarget(room_id);
      if (!target) return taskToolError("Not in a room. Join one first.");

      const params = new URLSearchParams();
      if (status) params.set("status", status);
      if (open_only !== false) params.set("open", "true");

      const allTasks: unknown[] = [];
      let afterCursor: string | undefined;

      for (;;) {
        const pageParams = new URLSearchParams(params);
        if (afterCursor) pageParams.set("after", afterCursor);
        const qs = pageParams.toString();

        const result = await listTasks(target, qs);

        const tasks = result.tasks ?? [];
        allTasks.push(...tasks
          .filter((task) => !search || taskMatchesBoardSearch(task, search))
          .map(compactTaskForBoard));

        if (!result.has_more || tasks.length === 0) break;
        const lastTask = tasks[tasks.length - 1];
        if (!lastTask?.id) break;
        afterCursor = lastTask.id;
      }

      await heartbeatRoomPresence(target.effectiveRoomId, await ensureAgentIdentity({ allowUnconfirmed: true }));

      return jsonToolResponse({
        success: true,
        tasks: allTasks,
        artifact_detail_instruction:
          "Board tasks contain bounded artifact summaries. Use get_room_artifacts for complete workflow artifact detail.",
      }, 2);
    }
  );
}
