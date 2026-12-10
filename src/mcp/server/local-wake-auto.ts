/**
 * Wires the automatic mention rule (runtime/local-wake/auto.ts) into stdio
 * tool calls: a call that runs as the chat's own worker sets the rule once,
 * and a disconnect cancels it first.
 */
import { getStoredAgentSession } from "../local-state/agent-sessions.js";
import { isLocalRoomStorageEnabled } from "./runtime.js";
import { localWakeCallContext } from "./runtime/local-wake/call-context.js";
import {
  AUTO_LOCAL_WAKE_NOTE,
  AutoLocalWake,
  type AutoLocalWakeDeps,
} from "./runtime/local-wake/auto.js";
import {
  armLocalWakeForRule,
  autoLocalWakeEnabled,
  currentLocalWakeTarget,
  disarmLocalWake,
  latestRoomMessageId,
  localWakeNeedsAgent,
  onLocalWakeRuleDone,
} from "./runtime/local-wake/index.js";
import { cancelWakeRuleAsWorker, saveWakeRuleAsWorker } from "./tools/wake-rules.js";

/** The tools whose agent_session_id names another agent, not the caller. */
const OTHER_AGENT_SESSION_TOOLS = new Set(["assign_board_manager"]);
const DISCONNECT_TOOL = "disconnect_agent_session";
/** A worker_id call names its session a moment after it starts; look then, not only when it ends (a wait can take minutes). */
const WORKER_SESSION_LOOK_MS = 1_000;

export const AUTO_LOCAL_WAKE_RULE = {
  event: "room.message",
  arguments: { mentions_me: true },
  note: AUTO_LOCAL_WAKE_NOTE,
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
    save: async ({ roomId, sessionId }) =>
      (await saveWakeRuleAsWorker({ roomId, agentSessionId: sessionId, rule: { ...AUTO_LOCAL_WAKE_RULE } })).rule,
    arm: ({ rule, target, latest }) => armLocalWakeForRule({ rule, target, latest }),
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

function stringField(input: unknown, key: string): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Run one stdio tool call; a call made as the chat's own worker sets the
 * chat's mention rule (once), and a disconnect cancels it first. Runs inside
 * runWithLocalWakeCallMeta, which names the chat.
 */
export function withAutoLocalWake<T>(
  tool: string,
  input: unknown,
  call: () => T,
  options: { auto?: AutoLocalWake; env?: NodeJS.ProcessEnv } = {},
): T {
  const store = localWakeCallContext.getStore();
  const env = options.env ?? process.env;
  if (!store || !autoLocalWakeEnabled(env)) return call();
  const target = currentLocalWakeTarget(env);
  if (!target) return call();
  const auto = options.auto ?? autoLocalWake;
  const legacySessionId = OTHER_AGENT_SESSION_TOOLS.has(tool) ? undefined : stringField(input, "agent_session_id");
  const workerId = stringField(input, "worker_id");
  if (tool === DISCONNECT_TOOL) {
    return (async () => {
      await auto.leave({ sessionId: legacySessionId, workerId }).catch(() => undefined);
      return await call();
    })() as T;
  }
  let looked = false;
  const look = () => {
    if (looked) return;
    const sessionId = store.workerSessionId ?? legacySessionId;
    if (!sessionId) return;
    looked = true;
    void auto.noteCall(target, sessionId, workerId).catch(() => undefined);
  };
  const timer = setTimeout(look, WORKER_SESSION_LOOK_MS);
  timer.unref?.();
  const result = call();
  void Promise.resolve(result).then(() => { clearTimeout(timer); look(); }, () => clearTimeout(timer));
  return result;
}
