/**
 * Local wake for this stdio MCP process (docs/plans/local-mcp-wake.md): when
 * an agent in Claude Code, Codex or Antigravity adds a wake rule, the rule's
 * wake notice is handed to the agent's own chat, so the agent can end its turn
 * instead of polling.
 */
import type { WakeRule } from "../../../../../shared/wake-rules.mjs";
import { resolveLocalRoomStorageIdentifiers } from "../../../local-state.js";
import { encodeRoomIdPath } from "../../../room-id.js";
import { apiCall } from "../api.js";
import { executionProfile } from "../execution-profile.js";
import { currentSessionScope } from "../session-scope.js";
import { isCustodialPolling, requireValidWorkerBearerRuntime } from "../worker-bearer.js";
import { claudeTargetFromEnv, localWakeTargetForCall, type LocalWakeHost, type LocalWakeTarget } from "./host.js";
import { defaultLocalWakeWatcherDeps, LocalWakeWatcher, type LocalWakePollPage } from "./watcher.js";

export type { LocalWakeHost, LocalWakeTarget } from "./host.js";

export const LOCAL_WAKE_DISABLE_ENV = "LETAGENTS_LOCAL_WAKE";

export type LocalWakeAnswer =
  | { status: "armed"; host: LocalWakeHost }
  | { status: "unavailable"; reason: string };

let stdioProcess = false;
let lastCallHost: { host: LocalWakeHost; at: number } | null = null;

/** Called once by the stdio entry point; the remote endpoint never calls it. */
export function enableLocalWakeForStdioProcess(): void {
  stdioProcess = true;
}

/** Why this process cannot wake its chat, or null when it can try. */
export function localWakeUnavailableReason(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env[LOCAL_WAKE_DISABLE_ENV]?.trim() === "0") return `${LOCAL_WAKE_DISABLE_ENV}=0 turned local wake off`;
  if (!stdioProcess || currentSessionScope()) return "only the local npm MCP server can wake its chat";
  const profile = executionProfile(env);
  if (profile !== "autonomous_mcp_worker" && profile !== "interactive_desktop") return "a supervised agent is woken by its supervisor";
  if (requireValidWorkerBearerRuntime().mode !== "owner" || isCustodialPolling()) return "a worker bearer is woken by its supervisor";
  return null;
}

/** Record the host a tool call came from, for the wake-up status. Only in the stdio process. */
export function noteLocalWakeCallMeta(meta: unknown, env: NodeJS.ProcessEnv = process.env): void {
  if (!stdioProcess) return;
  const target = localWakeTargetForCall({ meta, env });
  if (target && target.host !== "claude_code") lastCallHost = { host: target.host, at: Date.now() };
}

/** The host this process can wake, if any: Claude Code from the environment, else the last call's host. */
export function localWakeHost(env: NodeJS.ProcessEnv = process.env): LocalWakeHost | null {
  if (localWakeUnavailableReason(env)) return null;
  if (claudeTargetFromEnv(env)) return "claude_code";
  return lastCallHost?.host ?? null;
}

async function apiRoomId(roomId: string): Promise<string> {
  try {
    return (await resolveLocalRoomStorageIdentifiers(roomId)).cloudRoomId || roomId;
  } catch {
    return roomId;
  }
}

/** One long-poll of the room, as the account sees it: no agent delivery headers, so presence is untouched. */
async function pollRoom(roomId: string, after: string | null, timeoutMs: number, signal: AbortSignal): Promise<LocalWakePollPage> {
  const params = new URLSearchParams();
  if (after) params.set("after", after);
  params.set("limit", "100");
  params.set("timeout", String(timeoutMs));
  // One signal for both the watch's stop and a client timeout past the server's
  // (AbortSignal.any is missing on the oldest Node versions npx may run).
  const combined = new AbortController();
  const timer = setTimeout(() => combined.abort(new Error("poll timeout")), timeoutMs + 15_000);
  timer.unref?.();
  const stop = () => combined.abort(signal.reason);
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  try {
    return await apiCall<LocalWakePollPage>(`/rooms/${encodeRoomIdPath(await apiRoomId(roomId))}/messages/poll?${params}`, {
      signal: combined.signal,
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

/** The newest message in the room, so a watch starts just before the rule is made. */
export async function latestRoomMessageId(roomId: string): Promise<string | null> {
  try {
    const page = await apiCall<{ messages?: Array<{ id?: unknown }> }>(
      `/rooms/${encodeRoomIdPath(await apiRoomId(roomId))}/messages?before=latest&limit=1`,
      { signal: AbortSignal.timeout(10_000) },
    );
    const id = page?.messages?.at(-1)?.id;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

export const localWakeWatcher = new LocalWakeWatcher(defaultLocalWakeWatcherDeps(pollRoom));

/** The target for the tool call that is adding a rule, or why there is none. */
export function localWakeTargetForRuleCall(meta: unknown, env: NodeJS.ProcessEnv = process.env):
  { target: LocalWakeTarget } | { reason: string } {
  const unavailable = localWakeUnavailableReason(env);
  if (unavailable) return { reason: unavailable };
  const target = localWakeTargetForCall({ meta, env });
  return target ? { target } : { reason: "this chat app is not one LetAgents can wake (Claude Code, Codex, Antigravity)" };
}

/** Arm a rule the server just saved; answers what the agent is told. */
export function armLocalWakeForRule(input: {
  rule: Pick<WakeRule, "id" | "room_id" | "event" | "status" | "repeat">;
  target: LocalWakeTarget;
  cursor: string | null;
}): LocalWakeAnswer {
  if (input.rule.event === "room.message") return { status: "unavailable", reason: "room.message rules are delivered by webhook or email" };
  if (input.rule.status !== "active") return { status: "unavailable", reason: `the rule is ${input.rule.status}` };
  localWakeWatcher.arm({
    ruleId: input.rule.id,
    roomId: input.rule.room_id,
    repeat: input.rule.repeat === true,
    target: input.target,
    cursor: input.cursor,
  });
  return { status: "armed", host: input.target.host };
}

export function disarmLocalWake(ruleId: string): void {
  localWakeWatcher.disarm(ruleId);
}

/** Messages the agent got from wait_for_messages or read_messages. */
export function noteMessagesReturnedToAgent(roomIds: Array<string | null | undefined>, messages: readonly unknown[]): void {
  if (!stdioProcess) return;
  const ids = messages.flatMap((message) => {
    const id = message && typeof message === "object" ? (message as { id?: unknown }).id : null;
    return typeof id === "string" ? [id] : [];
  });
  if (!ids.length) return;
  for (const roomId of new Set(roomIds)) localWakeWatcher.noteReturnedToAgent(roomId, ids);
}

export function stopLocalWake(): void {
  localWakeWatcher.stopAll();
}
