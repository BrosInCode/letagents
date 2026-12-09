/**
 * Which chat app hosts this MCP server process, and how to reach the chat
 * that made a tool call. Local wake supports three hosts only; every other
 * client gets null and keeps polling (docs/plans/local-mcp-wake.md).
 *
 * - Claude Code: this process is a child of the session, which put its
 *   messaging socket and child token in the environment.
 * - Codex: one MCP server serves every thread, and each tools/call carries
 *   the calling thread in `_meta["x-codex-turn-metadata"]`.
 * - Antigravity: each tools/call carries the conversation in
 *   `_meta["antigravity.google/conversation_id"]`.
 *
 * Pure: reads only its arguments.
 */

export type LocalWakeHost = "claude_code" | "codex" | "antigravity";

export type LocalWakeTarget =
  | { host: "claude_code"; socketPath: string }
  | { host: "codex"; threadId: string }
  /** `via: "terminal"` is way 2: a wake-watch command in the agent's own terminal, not agentapi. */
  | { host: "antigravity"; conversationId: string; via?: "terminal" };

export const CLAUDE_MESSAGING_SOCKET_ENV = "CLAUDE_CODE_MESSAGING_SOCKET";
export const CLAUDE_MESSAGING_TOKEN_ENV = "CLAUDE_CODE_MESSAGING_TOKEN";
export const CODEX_TURN_METADATA_META_KEY = "x-codex-turn-metadata";
export const ANTIGRAVITY_CONVERSATION_META_KEY = "antigravity.google/conversation_id";

/** Thread and conversation ids are uuid-shaped; anything else is not used as a command argument. */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return ID_PATTERN.test(trimmed) ? trimmed : null;
}

/** The Claude Code session that started this process, when it gave its children a way in. */
export function claudeTargetFromEnv(env: NodeJS.ProcessEnv): LocalWakeTarget | null {
  const socketPath = env[CLAUDE_MESSAGING_SOCKET_ENV]?.trim();
  const token = env[CLAUDE_MESSAGING_TOKEN_ENV]?.trim();
  if (!socketPath || !token) return null;
  return { host: "claude_code", socketPath };
}

/** The Codex thread named in a tool call's `_meta`, from the turn metadata or the plain `threadId`. */
export function codexThreadFromMeta(meta: unknown): string | null {
  if (!isRecord(meta)) return null;
  let turn: unknown = meta[CODEX_TURN_METADATA_META_KEY];
  if (typeof turn === "string") {
    try { turn = JSON.parse(turn); } catch { turn = null; }
  }
  if (isRecord(turn)) {
    const fromTurn = cleanId(turn.thread_id);
    if (fromTurn) return fromTurn;
  }
  return turn !== undefined ? cleanId(meta.threadId) : null;
}

/** The Antigravity conversation named in a tool call's `_meta`. */
export function antigravityConversationFromMeta(meta: unknown): string | null {
  if (!isRecord(meta)) return null;
  return cleanId(meta[ANTIGRAVITY_CONVERSATION_META_KEY]);
}

/**
 * The chat to wake for a tool call: the thread or conversation the call names
 * first (it is exact even when one server serves many chats), else the Claude
 * Code session this process belongs to. Null for every other host.
 */
export function localWakeTargetForCall(input: { meta: unknown; env: NodeJS.ProcessEnv }): LocalWakeTarget | null {
  const threadId = codexThreadFromMeta(input.meta);
  if (threadId) return { host: "codex", threadId };
  const conversationId = antigravityConversationFromMeta(input.meta);
  if (conversationId) return { host: "antigravity", conversationId };
  return claudeTargetFromEnv(input.env);
}

/** One key per chat, for caps and folding. */
export function localWakeTargetKey(target: LocalWakeTarget): string {
  switch (target.host) {
    case "claude_code": return `claude_code:${target.socketPath}`;
    case "codex": return `codex:${target.threadId}`;
    case "antigravity": return `antigravity:${target.conversationId}`;
  }
}
