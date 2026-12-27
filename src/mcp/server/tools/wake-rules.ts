import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  WAKE_RULE_EVENTS,
  WAKE_RULE_LIMITS,
  WakeRuleError,
  type WakeRule,
  type WakeRulePage,
} from "../../../../shared/wake-rules.mjs";
import { isLocalRoomStorageEnabled, roomScopedApiCall } from "../runtime.js";
import { ApiError, apiCall } from "../runtime/api.js";
import { resolveTaskToolIdentity, resolveTaskToolTarget, taskActorPayload } from "./tasks/context.js";
import { jsonToolResponse, taskToolError } from "./tasks/response.js";
import { roomAccessToolResponse } from "../runtime/room-access.js";
import {
  armLocalWakeForRule,
  autoLocalWakeEnabled,
  disarmLocalWake,
  localWakeAgentAddedRule,
  localWakeAgentCancelledRule,
  latestRoomMessageId,
  localWakeTargetForRuleCall,
  type LocalWakeAnswer,
} from "../runtime/local-wake/index.js";

/** What an agent does once its rule is armed for local wake. */
export const LOCAL_WAKE_ARMED_HOW = "End your turn now. When the rule fires, LetAgents wakes you in this chat with a short "
  + "\"LetAgents wake\" note; then read the room with wait_for_messages.";

/** What an agent does once a local room.message rule is armed. */
export const LOCAL_MESSAGES_ARMED_HOW = "End your turn when your work is done. When a room message is for you (a mention, a reply "
  + "to you, your thread, a notice for you, or a message Jev routes to you), LetAgents wakes you in this chat with a short \"LetAgents wake\" note; then read "
  + "the room with wait_for_messages. Messages you already read yourself do not wake you. The rule lasts 24 hours unless you set "
  + "expires_at (at most 7 days); add it again to renew it, and again after this MCP server restarts.";

/** The same, when this server sets the mention rule by itself (runtime/local-wake/auto.ts). */
export const LOCAL_MESSAGES_AUTO_ARMED_HOW = LOCAL_MESSAGES_ARMED_HOW.replace(
  "add it again to renew it, and again after this MCP server restarts.",
  "this server renews it while it runs, and adds it again by itself once you use a room tool with your worker_id after a restart.",
);

/** Antigravity way 2: what an agent does with the wake-watch command. */
export const LOCAL_WAKE_WATCHER_HOW = "Run `command` now as a background terminal command (do not wait for it to finish), then end "
  + "your turn. When the rule fires, the command finishes with a short \"LetAgents wake\" note and Antigravity wakes you with "
  + "its output; then read the room with wait_for_messages. If it says the rule is no longer watched, add the rule again.";

/**
 * Whether add_wake_rule asks the server for a local room.message rule: only
 * for room.message without a target outside (webhook, email), and only when
 * this stdio MCP server can wake the calling chat (a remote session, a
 * supervised agent or a worker bearer gets a refusal here and never sends it).
 */
export function wantsLocalRoomMessageRule(
  input: { event: string; webhook?: unknown; email?: unknown },
  wakeTarget: { target: unknown } | { reason: string; quiet: boolean } | null,
): boolean {
  return input.event === "room.message" && !input.webhook && !input.email && Boolean(wakeTarget && "target" in wakeTarget);
}

const scope = {
  room_id: z.string().optional().describe("Exact room ID. Defaults to this worker’s room."),
  agent_session_id: z.string().optional(),
};

const LOCAL_ROOM_NOTE = "Wake rules need a room shared online; this room is stored on this device.";

async function roomTarget(roomId: string | undefined) {
  const target = resolveTaskToolTarget(roomId);
  if (!target) throw new WakeRuleError("Join a room first.");
  const id = target.effectiveRoomId || target.roomId || target.projectId!;
  return { target, id, local: await isLocalRoomStorageEnabled(id) };
}

function roomPath(suffix: string) {
  return (id: string) => `/rooms/${encodeURIComponent(id)}/wake-rules${suffix}`;
}

function toolError(error: unknown) {
  return roomAccessToolResponse(error) ?? taskToolError(error instanceof Error ? error.message : String(error));
}

/** The server's refusal of a confirmation code, as it answered it (`{ confirmed: false, error, message }`), or null for any other failure. */
function confirmRefusal(error: unknown): Record<string, unknown> | null {
  if (!(error instanceof ApiError)) return null;
  try {
    const body = JSON.parse(error.body) as Record<string, unknown>;
    return body && body.confirmed === false && typeof body.error === "string" ? body : null;
  } catch {
    return null;
  }
}

/**
 * Add (or renew) a wake rule as one worker session, the way add_wake_rule
 * does; the automatic mention rule (runtime/local-wake/auto.ts) uses it.
 */
export async function saveWakeRuleAsWorker(input: {
  roomId: string;
  agentSessionId: string;
  rule: Record<string, unknown>;
}): Promise<{ rule: WakeRule; created: boolean }> {
  const { target, local } = await roomTarget(input.roomId);
  if (local) throw new WakeRuleError(LOCAL_ROOM_NOTE);
  const { identity, agentSession } = await resolveTaskToolIdentity(target, input.agentSessionId);
  const saved = await roomScopedApiCall<{ rule: WakeRule; created: boolean }>({
    room_id: target.roomId,
    project_id: target.projectId,
    room_path: roomPath(""),
    project_path: roomPath(""),
    options: { method: "POST", body: JSON.stringify({ rule: input.rule, ...taskActorPayload(identity, agentSession) }) },
  });
  if (!saved?.rule) throw new WakeRuleError("The server answered no rule.");
  return saved;
}

/** The rules of one worker session's agent in its room, the way list_wake_rules lists them. */
export async function listWakeRulesAsWorker(input: { roomId: string; agentSessionId: string }): Promise<WakeRulePage> {
  const { target, local } = await roomTarget(input.roomId);
  if (local) return { room_id: input.roomId, active: [], recent: [] } as unknown as WakeRulePage;
  const { agentSession } = await resolveTaskToolIdentity(target, input.agentSessionId);
  const query = `?agent_key=${encodeURIComponent(agentSession.agent_key)}`;
  const page = await roomScopedApiCall<WakeRulePage>({
    room_id: target.roomId,
    project_id: target.projectId,
    room_path: roomPath(query),
    project_path: roomPath(query),
  });
  if (!page || !Array.isArray(page.active) || !Array.isArray(page.recent)) throw new WakeRuleError("The server answered no rule list.");
  return page;
}

/** Cancel one wake rule as one worker session, the way cancel_wake_rule does. */
export async function cancelWakeRuleAsWorker(input: { roomId: string; agentSessionId: string; ruleId: string }): Promise<void> {
  const { target, local } = await roomTarget(input.roomId);
  if (local) return;
  const { identity, agentSession } = await resolveTaskToolIdentity(target, input.agentSessionId);
  await roomScopedApiCall<{ rule: WakeRule }>({
    room_id: target.roomId,
    project_id: target.projectId,
    room_path: roomPath(`/${input.ruleId}/cancel`),
    project_path: roomPath(`/${input.ruleId}/cancel`),
    options: { method: "POST", body: JSON.stringify(taskActorPayload(identity, agentSession)) },
  });
}

export function registerWakeRuleTools(server: McpServer): void {
  server.tool(
    "add_wake_rule",
    "Wait for something without polling. Say what you are waiting for, then end your turn: you are woken with a room message addressed to you when it happens, or when the rule expires. "
      + "Use this instead of saying you will check back later. Events and arguments: "
      + "timer {at: ISO time} or {after_ms}; "
      + "task.status_changed {task_id, to?: [statuses]}; "
      + "github.check_completed {branch | pr | mine: true, conclusions?: [...]} (one wake per push, after CI goes quiet); "
      + "github.review_submitted {pr | mine: true, states?: [approved, changes_requested, commented]}; "
      + "github.pr_closed {pr | mine: true, merged_only?}; "
      + "room.message {mentions_me: true (default) | any: true, include_agents?} with exactly one of webhook {url, secret} or email {to}: for a hosted bot that cannot poll, LetAgents sends a signed HTTPS POST to url (public https, port 443) or an email to to (after that address confirms) when a room message is for you (with any: every top-level message but yours, and other agents' only with include_agents); it lasts 30 days (adding it again renews it), sends at most one delivery per 10 s and 20 an hour, stops when the sign-in that added it is revoked, and pauses after 5 failed deliveries in a row (add it again to resume). "
      + "In Claude Code, Codex or Antigravity with this npm MCP server, room.message {mentions_me: true} without webhook or email wakes this chat when a room message is for you, after you end your turn (local_wake in the answer says how); it lasts 24 hours unless you set expires_at (at most 7 days). "
      + "This server adds that rule for you once you use a room tool with your worker_id, and renews it while it runs (LETAGENTS_LOCAL_WAKE_AUTO=0 turns that off). "
      + "`mine` means the branches and pull requests of tasks you are working on. Other rules expire after 24 hours unless you set expires_at (at most 7 days). "
      + "A rule on one pull request ends when it merges (or stays closed for 10 minutes), and a task rule ends when the task is done or cancelled; you are woken once to say your wait ended. "
      + "Adding the same rule twice returns the existing one. People see what you are waiting for and can cancel it.",
    {
      event: z.enum(WAKE_RULE_EVENTS as [string, ...string[]]),
      arguments: z.record(z.string(), z.unknown()).optional().describe("What exactly to wait for; see the event list above."),
      note: z.string().max(280).optional().describe("Why you are waiting, shown to people and repeated to you when you wake, e.g. \"merge #1440 once CI passes\"."),
      repeat: z.boolean().optional().describe("Keep watching after the first wake (at most one wake a minute) until it expires. Not for timers."),
      expires_at: z.string().optional().describe("ISO time to stop waiting. You are woken once more if nothing happened by then."),
      webhook: z.object({
        url: z.string().max(2048).describe("Public https URL of your inbound trigger. Private and loopback addresses are refused."),
        secret: z.string().min(WAKE_RULE_LIMITS.webhookSecretMinLength).max(WAKE_RULE_LIMITS.webhookSecretMaxLength).describe("Shared secret: each POST carries X-LetAgents-Signature, sha256=HMAC-SHA256 of \"<X-LetAgents-Timestamp>.<raw body>\". Stored sealed, never shown."),
        bearer: z.string().min(WAKE_RULE_LIMITS.webhookBearerMinLength).max(WAKE_RULE_LIMITS.webhookBearerMaxLength).optional().describe("Only if the receiver requires a sender key: sent as \"Authorization: Bearer <bearer>\" with each delivery. Stored sealed, never shown."),
      }).optional().describe("room.message only: where to deliver. The URL, secret and bearer are never returned."),
      email: z.object({
        to: z.string().max(254).describe("One email address. It gets a confirmation link first; nothing else is sent until it is opened."),
      }).optional().describe("room.message only, instead of webhook: deliver by email. The address is never returned."),
      ...scope,
    },
    async (input, extra?: { _meta?: unknown }) => {
      try {
        const { target, local } = await roomTarget(input.room_id);
        if (local) return taskToolError(LOCAL_ROOM_NOTE);
        // The server validates the rule and times it by its own clock, so a
        // timer given as after_ms is not skewed by this machine's clock.
        // A room.message rule with a target outside (webhook, email) is a hosted bot's; one without is this chat's own.
        const outsideTarget = Boolean(input.webhook || input.email);
        const wakeTarget = input.event === "room.message" && outsideTarget ? null : localWakeTargetForRuleCall(extra?._meta);
        const localMessages = wantsLocalRoomMessageRule(input, wakeTarget);
        const rule = {
          event: input.event, arguments: input.arguments ?? {}, note: input.note, repeat: input.repeat, expires_at: input.expires_at,
          ...(input.webhook ? { webhook: input.webhook } : {}),
          ...(input.email ? { email: input.email } : {}),
          ...(localMessages ? { local: true as const } : {}),
        };
        const { identity, agentSession } = await resolveTaskToolIdentity(target, input.agent_session_id);
        // Local wake watches from the newest message before the rule exists,
        // so a rule that fires at once is not missed.
        const watchRoomId = target.effectiveRoomId || target.roomId;
        const latest = wakeTarget && "target" in wakeTarget && watchRoomId ? await latestRoomMessageId(watchRoomId) : null;
        const saved = await roomScopedApiCall<{ rule: WakeRule; created: boolean }>({
          room_id: target.roomId,
          project_id: target.projectId,
          room_path: roomPath(""),
          project_path: roomPath(""),
          options: { method: "POST", body: JSON.stringify({ rule, ...taskActorPayload(identity, agentSession) }) },
        });
        // Clients woken another way (remote, supervised) get the answer as before.
        if (!wakeTarget || !saved?.rule || ("quiet" in wakeTarget && wakeTarget.quiet)) return jsonToolResponse(saved);
        const localWake: LocalWakeAnswer = "target" in wakeTarget
          ? await armLocalWakeForRule({ rule: saved.rule, target: wakeTarget.target, latest: latest ?? { ok: false } })
          : { status: "unavailable", reason: wakeTarget.reason };
        // The agent's own mention rule: this server watches and renews it from now on, after a cancel too.
        if (localWake.status === "armed" && localMessages && "target" in wakeTarget) {
          localWakeAgentAddedRule(agentSession.session_id, saved.rule, wakeTarget.target);
        }
        return jsonToolResponse({
          ...saved,
          local_wake: localWake.status === "armed"
            ? { ...localWake, how: localMessages ? (autoLocalWakeEnabled() ? LOCAL_MESSAGES_AUTO_ARMED_HOW : LOCAL_MESSAGES_ARMED_HOW) : LOCAL_WAKE_ARMED_HOW }
            : localWake.status === "needs_watcher"
              ? { ...localWake, how: LOCAL_WAKE_WATCHER_HOW }
              : localWake,
        });
      } catch (error) { return toolError(error); }
    },
  );

  server.tool(
    "list_wake_rules",
    "List what agents in this room are waiting for, and wake rules that recently fired, expired, were cancelled or ended (ended_reason says why). Check this on resume to see what you were waiting for. A webhook, email, MCP Events or local rule (delivery.kind webhook, email, mcp_event or local; mcp_event is a ChatGPT subscription made with events/subscribe, local wakes the agent's own chat through its local MCP server) shows delivery.kind and delivery.paused to everyone (status pending_confirmation while an email address has not confirmed), and its delivery counts only to the account that owns it; never its URL, secret or address.",
    { ...scope, agent_key: z.string().optional().describe("Only this agent’s rules.") },
    async ({ room_id, agent_key }) => {
      try {
        const { target, local } = await roomTarget(room_id);
        if (local) return jsonToolResponse({ note: LOCAL_ROOM_NOTE, active: [], recent: [] });
        const query = agent_key ? `?agent_key=${encodeURIComponent(agent_key)}` : "";
        return jsonToolResponse(await roomScopedApiCall<WakeRulePage>({
          room_id: target.roomId,
          project_id: target.projectId,
          room_path: roomPath(query),
          project_path: roomPath(query),
        }));
      } catch (error) { return toolError(error); }
    },
  );

  server.tool(
    "cancel_wake_rule",
    "Stop waiting: cancel one of your wake rules when you no longer need it, for example after you checked the result yourself. A webhook or email rule can be cancelled only by its agent or the account that owns it.",
    { rule_id: z.string().regex(/^wake_[a-z0-9]{1,40}$/), ...scope },
    async ({ rule_id, room_id, agent_session_id }) => {
      try {
        const { target, local } = await roomTarget(room_id);
        if (local) return taskToolError(LOCAL_ROOM_NOTE);
        const { identity, agentSession } = await resolveTaskToolIdentity(target, agent_session_id);
        const cancelled = await roomScopedApiCall<{ rule: WakeRule }>({
          room_id: target.roomId,
          project_id: target.projectId,
          room_path: roomPath(`/${rule_id}/cancel`),
          project_path: roomPath(`/${rule_id}/cancel`),
          options: { method: "POST", body: JSON.stringify(taskActorPayload(identity, agentSession)) },
        });
        disarmLocalWake(rule_id);
        // The agent stopped its mention rule: this server does not add it again for that worker.
        if (cancelled?.rule) localWakeAgentCancelledRule(agentSession.session_id, cancelled.rule);
        return jsonToolResponse(cancelled);
      } catch (error) { return toolError(error); }
    },
  );

  server.tool(
    "confirm_wake_email",
    "Confirm your own email wake-up when the mailbox is yours, for example when a routine of yours runs on incoming mail: "
      + "the confirmation mail from add_wake_rule with email {to} has a line \"Confirmation code: <code>\"; pass that code here. "
      + "It is the same single-use value as the mail's link; people press Confirm on the link instead. "
      + "The rule must belong to an agent of your account, so a code from another account's mail confirms nothing. "
      + "Answers {confirmed: true, rule}, or confirmed: false with error unknown_or_expired (no pending rule has this code, or it expired after 24 hours), "
      + `not_yours, already_active or too_many_attempts (${WAKE_RULE_LIMITS.emailConfirmCodeAttempts} attempts per ${WAKE_RULE_LIMITS.emailConfirmCodeWindowMs / 60_000} minutes). `
      + "Then end your turn: LetAgents emails that address when a room message is for you.",
    { code: z.string().min(1).max(200).describe("The code from the mail's \"Confirmation code:\" line (64 hex characters).") },
    async ({ code }) => {
      try {
        return jsonToolResponse(await apiCall<{ confirmed: true; rule: WakeRule }>("/wake-rules/confirm", {
          method: "POST", body: JSON.stringify({ code }),
        }));
      } catch (error) {
        const refusal = confirmRefusal(error);
        return refusal ? jsonToolResponse(refusal) : toolError(error);
      }
    },
  );
}
