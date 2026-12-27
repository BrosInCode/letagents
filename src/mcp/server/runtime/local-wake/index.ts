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
import { AUTO_LOCAL_WAKE_ENV } from "./auto.js";
import { localWakeCallContext } from "./call-context.js";
import { preflightLocalWake } from "./deliver.js";
import {
  ANTIGRAVITY_WAKE_WAY_ENV,
  clearWakeWatchFiles,
  localWakeDir,
  removeWakeWatchRecord,
  wakeWatchCommand,
  writeWakeWatchRecord,
} from "./terminal.js";
import {
  claudeTargetFromEnv,
  localWakeTargetForCall,
  localWakeTargetKey,
  type LocalWakeHost,
  type LocalWakeTarget,
} from "./host.js";
import { defaultLocalWakeWatcherDeps, LocalWakeWatcher, type LocalWakeClaim, type LocalWakePollPage } from "./watcher.js";

export type { LocalWakeHost, LocalWakeTarget } from "./host.js";

export const LOCAL_WAKE_DISABLE_ENV = "LETAGENTS_LOCAL_WAKE";

export type LocalWakeAnswer =
  | { status: "armed"; host: LocalWakeHost }
  /** Antigravity way 2: the agent starts `command` as a background terminal command, then ends its turn. */
  | { status: "needs_watcher"; host: "antigravity"; command: string; reason?: string }
  | { status: "unavailable"; reason: string };

/**
 * Why local wake does not apply, and whether to say so. `quiet` reasons are
 * for clients that are woken another way (the remote endpoint, supervised
 * agents): their answers stay as they were.
 */
export interface LocalWakeRefusal { reason: string; quiet: boolean }

let stdioProcess = false;
let lastCallHost: { host: LocalWakeHost; at: number } | null = null;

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

/** Whether this process sets the chat's mention rule by itself (runtime/local-wake/auto.ts): local wake applies, and it is not turned off. */
export function autoLocalWakeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return !localWakeRefusal(env) && env[AUTO_LOCAL_WAKE_ENV]?.trim() !== "0";
  } catch {
    // An invalid worker-bearer setup throws here; the tool call itself says so.
    return false;
  }
}

const leavingListeners = new Set<(sessionId: string) => Promise<void>>();
const agentCancelListeners = new Set<(input: { target: LocalWakeTarget | null; sessionId: string; rule: WakeRule }) => void>();
const agentAddListeners = new Set<(input: { target: LocalWakeTarget | null; sessionId: string; rule: WakeRule }) => void>();

/** Hear when a worker session is about to disconnect (the automatic mention rule is cancelled first). */
export function onLocalWakeWorkerLeaving(listener: (sessionId: string) => Promise<void>): () => void {
  leavingListeners.add(listener);
  return () => leavingListeners.delete(listener);
}

/** Hear when an agent cancelled one of its rules with cancel_wake_rule. */
export function onLocalWakeAgentCancelledRule(listener: (input: { target: LocalWakeTarget | null; sessionId: string; rule: WakeRule }) => void): () => void {
  agentCancelListeners.add(listener);
  return () => agentCancelListeners.delete(listener);
}

/** Hear when an agent added a rule with add_wake_rule and it was armed for its chat. */
export function onLocalWakeAgentAddedRule(listener: (input: { target: LocalWakeTarget | null; sessionId: string; rule: WakeRule }) => void): () => void {
  agentAddListeners.add(listener);
  return () => agentAddListeners.delete(listener);
}

/** add_wake_rule armed this rule for this worker session's chat (stdio only). */
export function localWakeAgentAddedRule(sessionId: string, rule: WakeRule, target: LocalWakeTarget): void {
  if (!stdioProcess) return;
  for (const listener of agentAddListeners) {
    try { listener({ target, sessionId, rule }); } catch { /* a listener never stops the others */ }
  }
}

/** disconnect_agent_session is about to end this worker session (stdio only); waits for the listeners. */
export async function localWakeWorkerSessionLeaving(sessionId: string): Promise<void> {
  if (!stdioProcess) return;
  await Promise.allSettled([...leavingListeners].map((listener) => listener(sessionId)));
}

/** cancel_wake_rule cancelled this rule for this worker session, from the current call's chat (stdio only). */
export function localWakeAgentCancelledRule(sessionId: string, rule: WakeRule): void {
  if (!stdioProcess) return;
  const target = currentLocalWakeTarget();
  for (const listener of agentCancelListeners) {
    try { listener({ target, sessionId, rule }); } catch { /* a listener never stops the others */ }
  }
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
  return localWakeCallContext.run({ meta }, call);
}

/** The chat that is making the current stdio tool call, if local wake can name it. */
export function currentLocalWakeTarget(env: NodeJS.ProcessEnv = process.env): LocalWakeTarget | null {
  const store = localWakeCallContext.getStore();
  return store ? localWakeTargetForCall({ meta: store.meta, env }) : null;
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

/** A local room.message rule's queued matches, claimed as the account that owns the agent. */
async function claimLocal(roomId: string, ruleId: string, signal: AbortSignal): Promise<LocalWakeClaim> {
  const combined = new AbortController();
  const timer = setTimeout(() => combined.abort(new Error("claim timeout")), 15_000);
  timer.unref?.();
  const stop = () => combined.abort(signal.reason);
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  try {
    return await apiCall<LocalWakeClaim>(
      `/rooms/${encodeRoomIdPath(await apiRoomId(roomId))}/wake-rules/${encodeURIComponent(ruleId)}/local-deliveries/claim`,
      { method: "POST", body: "{}", signal: combined.signal },
    );
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

/** Rules armed for Antigravity way 2, by the folder of their watch file, which goes when they are done here. */
const terminalRules = new Map<string, string>();
const ruleDoneListeners = new Set<(ruleId: string, reason: string) => void>();

/** Hear when a rule is no longer watched here (the automatic mention rule follows its rules this way). */
export function onLocalWakeRuleDone(listener: (ruleId: string, reason: string) => void): () => void {
  ruleDoneListeners.add(listener);
  return () => ruleDoneListeners.delete(listener);
}

function ruleDone(ruleId: string, reason: string): void {
  for (const listener of ruleDoneListeners) {
    try { listener(ruleId, reason); } catch { /* a listener never stops the others */ }
  }
  const dir = terminalRules.get(ruleId);
  if (dir === undefined) return;
  terminalRules.delete(ruleId);
  void removeWakeWatchRecord(dir, ruleId, reason).catch(() => undefined);
}

export const localWakeWatcher = new LocalWakeWatcher(defaultLocalWakeWatcherDeps(pollRoom, claimLocal, ruleDone));

/** The target for the tool call that is adding a rule, or why there is none. */
export function localWakeTargetForRuleCall(meta: unknown, env: NodeJS.ProcessEnv = process.env):
  { target: LocalWakeTarget } | LocalWakeRefusal {
  const refusal = localWakeRefusal(env);
  if (refusal) return refusal;
  const target = localWakeTargetForCall({ meta, env });
  return target ? { target } : { reason: "this chat app is not one LetAgents can wake (Claude Code, Codex, Antigravity)", quiet: false };
}

/**
 * Arm a rule the server just saved; answers what the agent is told. A
 * room.message rule is armed only when the server made it local. Antigravity
 * falls back to way 2 (a wake-watch terminal command) when way 1 cannot be
 * armed, or always with LETAGENTS_LOCAL_WAKE_ANTIGRAVITY=terminal.
 */
export async function armLocalWakeForRule(input: {
  rule: Pick<WakeRule, "id" | "room_id" | "event" | "status" | "repeat" | "expires_at" | "delivery">;
  target: LocalWakeTarget;
  latest: LatestMessage;
  preflight?: (target: LocalWakeTarget) => Promise<string | null>;
  env?: NodeJS.ProcessEnv;
  /** Tests: the watch file. */
  writeWatchRecord?: typeof writeWakeWatchRecord;
}): Promise<LocalWakeAnswer> {
  const env = input.env ?? process.env;
  const messages = input.rule.event === "room.message";
  if (messages && input.rule.delivery?.kind !== "local") return { status: "unavailable", reason: "room.message rules are delivered by webhook or email" };
  if (input.rule.status !== "active") return { status: "unavailable", reason: `the rule is ${input.rule.status}` };
  if (!input.latest.ok) return { status: "unavailable", reason: "the room could not be read, so the wake could not be watched" };
  const preflight = input.preflight ?? preflightLocalWake;
  const expiresAt = input.rule.expires_at ? Date.parse(input.rule.expires_at) : NaN;
  const arm = (target: LocalWakeTarget) => localWakeWatcher.arm({
    ruleId: input.rule.id,
    roomId: input.rule.room_id,
    repeat: messages || input.rule.repeat === true,
    kind: messages ? "messages" : "notice",
    target,
    cursor: input.latest.ok ? input.latest.id : null,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
  });
  const blocked = await preflight(input.target);
  if (input.target.host === "antigravity" && (blocked || env[ANTIGRAVITY_WAKE_WAY_ENV]?.trim() === "terminal")) {
    const dir = localWakeDir(env);
    // The folder always goes in the command: the terminal's HOME may not be this process's.
    const command = wakeWatchCommand({ ruleId: input.rule.id, dir });
    if (command) {
      try {
        await clearWakeWatchFiles(dir, input.rule.id);
        await (input.writeWatchRecord ?? writeWakeWatchRecord)(dir, input.rule.id, {
          pid: process.pid,
          expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
          roomId: input.rule.room_id,
        });
      } catch (error) {
        return { status: "unavailable", reason: `${blocked ?? "way 2"}; the wake-watch file could not be written (${(error as NodeJS.ErrnoException).code ?? "error"})` };
      }
      terminalRules.set(input.rule.id, dir);
      arm({ ...input.target, via: "terminal" });
      return { status: "needs_watcher", host: "antigravity", command, ...(blocked ? { reason: blocked } : {}) };
    }
  }
  if (blocked) return { status: "unavailable", reason: blocked };
  arm(input.target);
  return { status: "armed", host: input.target.host };
}

/**
 * Why this chat cannot be woken without the agent's help, or null: the host's
 * way in must work now. Antigravity way 2 needs the agent to start a
 * wake-watch command, so a rule set for the agent cannot use it.
 */
export async function localWakeNeedsAgent(
  target: LocalWakeTarget,
  env: NodeJS.ProcessEnv = process.env,
  preflight: (target: LocalWakeTarget) => Promise<string | null> = preflightLocalWake,
): Promise<string | null> {
  if (target.host === "antigravity" && env[ANTIGRAVITY_WAKE_WAY_ENV]?.trim() === "terminal") {
    return `${ANTIGRAVITY_WAKE_WAY_ENV}=terminal: the agent starts the wake-watch command itself`;
  }
  return await preflight(target);
}

export function disarmLocalWake(ruleId: string): void {
  localWakeWatcher.disarm(ruleId);
}

/** Messages the calling chat got from wait_for_messages or read_messages. */
export function noteMessagesReturnedToAgent(roomIds: Array<string | null | undefined>, messages: readonly unknown[]): void {
  if (!stdioProcess) return;
  const target = currentLocalWakeTarget();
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
  // A wake-watch command also notices this process is gone; removing its file says so sooner.
  for (const ruleId of [...terminalRules.keys()]) ruleDone(ruleId, "stopped");
}
