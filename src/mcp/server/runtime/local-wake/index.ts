/**
 * Local wake for this stdio MCP process (docs/plans/local-mcp-wake.md): when
 * an agent in Claude Code, Codex or Antigravity adds a wake rule, the rule's
 * wake notice is handed to the agent's own chat, so the agent can end its turn
 * instead of polling.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import type { WakeRule } from "../../../../../shared/wake-rules.mjs";
import { resolveLocalRoomStorageIdentifiers } from "../../../local-state.js";
import { encodeRoomIdPath } from "../../../room-id.js";
import { apiCall } from "../api.js";
import { executionProfile } from "../execution-profile.js";
import { currentSessionScope } from "../session-scope.js";
import { isCustodialPolling, requireValidWorkerBearerRuntime } from "../worker-bearer.js";
import { preflightLocalWake } from "./deliver.js";
import {
  claudeTargetFromEnv,
  localWakeTargetForCall,
  localWakeTargetKey,
  type LocalWakeHost,
  type LocalWakeTarget,
} from "./host.js";
import { defaultLocalWakeWatcherDeps, LocalWakeWatcher, type LocalWakePollPage } from "./watcher.js";

export type { LocalWakeHost, LocalWakeTarget } from "./host.js";

export const LOCAL_WAKE_DISABLE_ENV = "LETAGENTS_LOCAL_WAKE";

export type LocalWakeAnswer =
  | { status: "armed"; host: LocalWakeHost }
  | { status: "unavailable"; reason: string };

/**
 * Why local wake does not apply, and whether to say so. `quiet` reasons are
 * for clients that are woken another way (the remote endpoint, supervised
 * agents): their answers stay as they were.
 */
export interface LocalWakeRefusal { reason: string; quiet: boolean }

let stdioProcess = false;
let lastCallHost: { host: LocalWakeHost; at: number } | null = null;
const callMeta = new AsyncLocalStorage<{ meta: unknown }>();

/** Called once by the stdio entry point; the remote endpoint never calls it. */
export function enableLocalWakeForStdioProcess(): void {
  stdioProcess = true;
}

/** For tests: the process as the remote endpoint sees it. */
export function resetLocalWakeForTests(): void {
  stdioProcess = false;
  lastCallHost = null;
}

/** Why this process cannot wake its chat, or null when it can try. */
export function localWakeRefusal(env: NodeJS.ProcessEnv = process.env): LocalWakeRefusal | null {
  if (!stdioProcess || currentSessionScope()) return { reason: "only the local npm MCP server can wake its chat", quiet: true };
  const profile = executionProfile(env);
  if (profile !== "autonomous_mcp_worker" && profile !== "interactive_desktop") {
    return { reason: "a supervised agent is woken by its supervisor", quiet: true };
  }
  if (requireValidWorkerBearerRuntime().mode !== "owner" || isCustodialPolling()) {
    return { reason: "a worker bearer is woken by its supervisor", quiet: true };
  }
  if (env[LOCAL_WAKE_DISABLE_ENV]?.trim() === "0") return { reason: `${LOCAL_WAKE_DISABLE_ENV}=0 turned local wake off`, quiet: false };
  return null;
}

/**
 * Run one tool call with its `_meta` in reach of local wake: the wake-up
 * status learns the host, and a chat's own reads are told apart from another
 * chat's when one server serves many (Codex). Only in the stdio process.
 */
export function runWithLocalWakeCallMeta<T>(meta: unknown, call: () => T, env: NodeJS.ProcessEnv = process.env): T {
  if (!stdioProcess) return call();
  const target = localWakeTargetForCall({ meta, env });
  if (target && target.host !== "claude_code") lastCallHost = { host: target.host, at: Date.now() };
  return callMeta.run({ meta }, call);
}

function currentCallTarget(env: NodeJS.ProcessEnv = process.env): LocalWakeTarget | null {
  return localWakeTargetForCall({ meta: callMeta.getStore()?.meta, env });
}

/** The host this process can wake, if any: Claude Code from the environment, else the last call's host. */
export function localWakeHost(env: NodeJS.ProcessEnv = process.env): LocalWakeHost | null {
  if (localWakeRefusal(env)) return null;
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

export type LatestMessage = { ok: true; id: string | null } | { ok: false };

/**
 * The newest message in the room (null id: the room has none), read before the
 * rule is made. A failed read is not "empty": the watch would then start from
 * the room's oldest message, so the caller does not arm.
 */
export async function latestRoomMessageId(roomId: string): Promise<LatestMessage> {
  try {
    const page = await apiCall<{ messages?: Array<{ id?: unknown }> } | null>(
      `/rooms/${encodeRoomIdPath(await apiRoomId(roomId))}/messages?before=latest&limit=1`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!page || !Array.isArray(page.messages)) return { ok: false };
    const id = page.messages.at(-1)?.id;
    return { ok: true, id: typeof id === "string" ? id : null };
  } catch {
    return { ok: false };
  }
}

export const localWakeWatcher = new LocalWakeWatcher(defaultLocalWakeWatcherDeps(pollRoom));

/** The target for the tool call that is adding a rule, or why there is none. */
export function localWakeTargetForRuleCall(meta: unknown, env: NodeJS.ProcessEnv = process.env):
  { target: LocalWakeTarget } | LocalWakeRefusal {
  const refusal = localWakeRefusal(env);
  if (refusal) return refusal;
  const target = localWakeTargetForCall({ meta, env });
  return target ? { target } : { reason: "this chat app is not one LetAgents can wake (Claude Code, Codex, Antigravity)", quiet: false };
}

/** Arm a rule the server just saved; answers what the agent is told. */
export async function armLocalWakeForRule(input: {
  rule: Pick<WakeRule, "id" | "room_id" | "event" | "status" | "repeat" | "expires_at">;
  target: LocalWakeTarget;
  latest: LatestMessage;
  preflight?: (target: LocalWakeTarget) => Promise<string | null>;
}): Promise<LocalWakeAnswer> {
  if (input.rule.event === "room.message") return { status: "unavailable", reason: "room.message rules are delivered by webhook or email" };
  if (input.rule.status !== "active") return { status: "unavailable", reason: `the rule is ${input.rule.status}` };
  if (!input.latest.ok) return { status: "unavailable", reason: "the room could not be read, so the wake could not be watched" };
  const blocked = await (input.preflight ?? preflightLocalWake)(input.target);
  if (blocked) return { status: "unavailable", reason: blocked };
  const expiresAt = input.rule.expires_at ? Date.parse(input.rule.expires_at) : NaN;
  localWakeWatcher.arm({
    ruleId: input.rule.id,
    roomId: input.rule.room_id,
    repeat: input.rule.repeat === true,
    target: input.target,
    cursor: input.latest.id,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
  });
  return { status: "armed", host: input.target.host };
}

export function disarmLocalWake(ruleId: string): void {
  localWakeWatcher.disarm(ruleId);
}

/** Messages the calling chat got from wait_for_messages or read_messages. */
export function noteMessagesReturnedToAgent(roomIds: Array<string | null | undefined>, messages: readonly unknown[]): void {
  if (!stdioProcess) return;
  const target = currentCallTarget();
  if (!target) return;
  const ids = messages.flatMap((message) => {
    const id = message && typeof message === "object" ? (message as { id?: unknown }).id : null;
    return typeof id === "string" ? [id] : [];
  });
  if (!ids.length) return;
  for (const roomId of new Set(roomIds)) localWakeWatcher.noteReturnedToAgent(localWakeTargetKey(target), roomId, ids);
}

export function stopLocalWake(): void {
  localWakeWatcher.stopAll();
}
