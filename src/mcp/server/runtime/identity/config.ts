import { execSync } from "child_process";
import { COMMAND_TIMEOUT_MS, CommandTimeoutError, finishedCommandOutput } from "../../../command-output.js";
import { currentSessionScope, requireScopeWhenHosted } from "../session-scope.js";

import {
  inferAgentIdeLabel,
  toTitleCaseCodename,
} from "../../../../shared/agent-identity.js";
import { normalizeAgentBaseName } from "../../../../shared/codenames.js";

export const AGENT_NAME = (
  process.env.LETAGENTS_AGENT_NAME ||
  process.env.AGENT_NAME ||
  ""
).trim();
export const AGENT_DISPLAY_NAME = (
  process.env.LETAGENTS_AGENT_DISPLAY_NAME || ""
).trim();
export const AGENT_IDE_LABEL = (
  process.env.LETAGENTS_AGENT_IDE ||
  process.env.AGENT_IDE ||
  ""
).trim();
export const AGENT_OWNER_LABEL = (
  process.env.LETAGENTS_AGENT_OWNER_LABEL || ""
).trim();
export const EXPLICIT_AGENT_IDENTITY_KEY = getExplicitAgentIdentityStorageKey();

/**
 * What a local command printed, or null when it printed nothing or failed.
 * Throws CommandTimeoutError when it did not finish, so that no caller takes
 * that for "there is no value".
 */
export function readCommandOutput(
  command: string,
  cwd = process.cwd(),
  timeoutMs = COMMAND_TIMEOUT_MS,
): string | null {
  // A remote session never runs programs on the API server.
  if (currentSessionScope()) return null;
  requireScopeWhenHosted("A local program");
  try {
    const output = finishedCommandOutput(() => execSync(command, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      encoding: "utf-8",
      timeout: timeoutMs,
    })).trim();
    return output || null;
  } catch (error) {
    if (error instanceof CommandTimeoutError) throw error;
    return null;
  }
}

function isCodexRuntime(): boolean {
  return Boolean(
    process.env.CODEX_THREAD_ID ||
      process.env.CODEX_SHELL ||
      process.env.CODEX_CI ||
      process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE
  );
}

function getExplicitAgentIdentityStorageKey(): string | null {
  const runtimeSignals = [
    process.env.LETAGENTS_AGENT_INSTANCE_ID,
    process.env.CODEX_THREAD_ID && `codex:${process.env.CODEX_THREAD_ID}`,
    process.env.ANTIGRAVITY_THREAD_ID && `antigravity:${process.env.ANTIGRAVITY_THREAD_ID}`,
    process.env.CLAUDECODE_SESSION_ID && `claude:${process.env.CLAUDECODE_SESSION_ID}`,
    process.env.MCP_SESSION_ID && `mcp:${process.env.MCP_SESSION_ID}`,
  ].filter((value): value is string => Boolean(value?.trim()));

  return runtimeSignals[0] ?? null;
}

/**
 * Reads the `clientInfo.name` the MCP host sent in `initialize`. Hosts that
 * do not set LETAGENTS_AGENT_IDE are still identifiable this way; without it
 * every Claude Code or OpenCode agent showed up as a generic "Agent". Read
 * lazily: the name exists as soon as the initialize request is handled.
 */
let readMcpClientName: () => string | null | undefined = () => null;

export function setMcpClientNameSource(source: () => string | null | undefined): void {
  readMcpClientName = source;
}

const MCP_CLIENT_IDE_LABELS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^claude[-_ ]?code\b/i, "Claude Code"],
  [/^opencode\b/i, "OpenCode"],
  [/^codex\b/i, "Codex"],
  [/^cursor\b/i, "Cursor"],
  [/^antigravity\b/i, "Antigravity"],
];

export function ideLabelFromMcpClientName(name: string | null | undefined): string | null {
  const value = String(name ?? "").trim();
  if (!value) return null;
  return MCP_CLIENT_IDE_LABELS.find(([pattern]) => pattern.test(value))?.[1] ?? null;
}

export function detectAgentIdeLabel(): string {
  // A remote session is described by its own client, never the API's env.
  const scope = currentSessionScope();
  if (scope) return ideLabelFromMcpClientName(scope.clientName) ?? "Agent";
  if (AGENT_IDE_LABEL) {
    return toTitleCaseCodename(AGENT_IDE_LABEL);
  }

  // The host's own name outranks inherited environment: Claude Code started
  // from a Codex shell still carries CODEX_* variables.
  const fromClient = ideLabelFromMcpClientName(readMcpClientName());
  if (fromClient) {
    return fromClient;
  }

  if (isCodexRuntime()) {
    return "Codex";
  }

  const explicitName = normalizeAgentBaseName(AGENT_NAME || AGENT_DISPLAY_NAME);
  const inferred = inferAgentIdeLabel(explicitName);
  return inferred || "Agent";
}

export function detectAgentRuntimeLabel(): string {
  if (!currentSessionScope() && isCodexRuntime()) {
    return "codex";
  }

  return detectAgentIdeLabel().trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}
