/**
 * Wires the automatic mention rule (runtime/local-wake/auto.ts) into stdio
 * tool calls: a call that runs as the chat's own worker sets the rule once,
 * cancel_wake_rule on it holds it off, and a disconnect cancels it first.
 */
import { getStoredAgentSession } from "../local-state/agent-sessions.js";
import { isLocalRoomStorageEnabled } from "./runtime.js";
import { localWakeCallContext } from "./runtime/local-wake/call-context.js";
import { AUTO_LOCAL_WAKE_NOTE, AutoLocalWake, type AutoLocalWakeDeps } from "./runtime/local-wake/auto.js";
import {
  armLocalWakeForRule,
  autoLocalWakeEnabled,
  currentLocalWakeTarget,
  disarmLocalWake,
  latestRoomMessageId,
  localWakeNeedsAgent,
  localWakeWatcher,
  onLocalWakeAgentAddedRule,
  onLocalWakeAgentCancelledRule,
  onLocalWakeRuleDone,
  onLocalWakeWorkerLeaving,
} from "./runtime/local-wake/index.js";
import { cancelWakeRuleAsWorker, listWakeRulesAsWorker, saveWakeRuleAsWorker } from "./tools/wake-rules.js";

/** The tools whose agent_session_id names another agent, not the caller. */
const OTHER_AGENT_SESSION_TOOLS = new Set(["assign_board_manager"]);
/** Calls that must not set the rule: a cancel of it, and a disconnect (which cancels it). */
const NO_RULE_TOOLS = new Set(["cancel_wake_rule", "disconnect_agent_session"]);
/** A worker_id call names its session a moment after it starts; look then, not only when it ends (a wait can take minutes). */
const WORKER_SESSION_LOOK_MS = 1_000;

/** The rule this server adds; the note is the automatic one unless the agent's own rule had another. */
export const AUTO_LOCAL_WAKE_RULE = {
  event: "room.message",
  arguments: { mentions_me: true },
  local: true,
} as const;

export function defaultAutoLocalWakeDeps(): AutoLocalWakeDeps {
  return {
    sessionRoom(sessionId) {
      const session = getStoredAgentSession(sessionId);
      return session && !session.ended_at && session.session_kind === "worker" ? session.room_id : null;
    },
    isLocalRoom: (roomId) => isLocalRoomStorageEnabled(roomId),
    needsAgent: (target) => localWakeNeedsAgent(target),
    latest: (roomId) => latestRoomMessageId(roomId),
    agentRules: ({ roomId, sessionId }) => listWakeRulesAsWorker({ roomId, agentSessionId: sessionId }),
    save: async ({ roomId, sessionId, note }) =>
      (await saveWakeRuleAsWorker({ roomId, agentSessionId: sessionId, rule: { ...AUTO_LOCAL_WAKE_RULE, arguments: { mentions_me: true }, note } })).rule,
    arm: ({ rule, target, latest }) => armLocalWakeForRule({ rule, target, latest }),
    isArmed: (ruleId) => localWakeWatcher.armedRuleIds().includes(ruleId),
    cancel: ({ roomId, sessionId, ruleId }) => cancelWakeRuleAsWorker({ roomId, agentSessionId: sessionId, ruleId }),
    disarm: (ruleId) => disarmLocalWake(ruleId),
    now: () => Date.now(),
    setTimer(callback, ms) {
      const timer = setTimeout(callback, Math.max(0, ms));
      timer.unref?.();
      return { cancel: () => clearTimeout(timer) };
    },
    log: (line) => console.error(`[local wake] ${line}`),
  };
}

export const autoLocalWake = new AutoLocalWake(defaultAutoLocalWakeDeps());
onLocalWakeRuleDone((ruleId, reason) => autoLocalWake.ruleDone(ruleId, reason));
onLocalWakeAgentCancelledRule(({ target, sessionId, rule }) => autoLocalWake.agentCancelled(target, sessionId, rule));
onLocalWakeAgentAddedRule(({ target, sessionId, rule }) => {
  if (autoLocalWakeEnabled()) autoLocalWake.agentAdded(target, sessionId, rule);
});
onLocalWakeWorkerLeaving((sessionId) => autoLocalWake.leave(sessionId));

export { AUTO_LOCAL_WAKE_NOTE };

/** A tool result that reports a failure (tools answer errors as results, not rejections). */
function failedResult(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const result = value as { isError?: unknown; content?: Array<{ type?: unknown; text?: unknown }> };
  if (result.isError === true) return true;
  const text = result.content?.find((part) => part?.type === "text")?.text;
  if (typeof text !== "string" || !text.trimStart().startsWith("{")) return false;
  try {
    return (JSON.parse(text) as { success?: unknown }).success === false;
  } catch {
    return false;
  }
}

function stringField(input: unknown, key: string): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Run one stdio tool call; a call made as the chat's own worker sets the
 * chat's mention rule (once). Runs inside runWithLocalWakeCallMeta, which
 * names the chat.
 *
 * The worker a worker_id call runs as is known for sure (the worker facade
 * runs the call as that session). A legacy agent_session_id is used only once
 * the call has worked, so a call the server refuses is not counted.
 */
export function withAutoLocalWake<T>(
  tool: string,
  input: unknown,
  call: () => T,
  options: { auto?: Pick<AutoLocalWake, "noteCall">; env?: NodeJS.ProcessEnv } = {},
): T {
  const store = localWakeCallContext.getStore();
  const env = options.env ?? process.env;
  if (!store || NO_RULE_TOOLS.has(tool) || !autoLocalWakeEnabled(env)) return call();
  const target = currentLocalWakeTarget(env);
  if (!target) return call();
  const auto = options.auto ?? autoLocalWake;
  const legacySessionId = OTHER_AGENT_SESSION_TOOLS.has(tool) ? undefined : stringField(input, "agent_session_id");
  let looked = false;
  const look = (sessionId: string | undefined) => {
    if (looked || !sessionId) return;
    looked = true;
    void auto.noteCall(target, sessionId).catch(() => undefined);
  };
  const timer = setTimeout(() => look(store.workerSessionId), WORKER_SESSION_LOOK_MS);
  timer.unref?.();
  const result = call();
  void Promise.resolve(result).then(
    (value) => {
      clearTimeout(timer);
      // A legacy id counts only for a call that worked: a refused one may name a session that is not the caller's.
      look(store.workerSessionId ?? (failedResult(value) ? undefined : legacySessionId));
    },
    () => clearTimeout(timer),
  );
  return result;
}
