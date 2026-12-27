/**
 * The three ways into a host chat, each run by this MCP server process itself
 * (docs/plans/local-mcp-wake.md). No shell is used: the wake text is passed as
 * one argument or one JSON frame. No token is ever written to a log.
 *
 * - Claude Code: one auth line and one user frame on the session's messaging
 *   socket. Claude Code accepts it without review only because this process
 *   is inside the session's process tree, so it is never handed to a helper.
 * - Codex: `codex queue --thread <id> --message <text>`, then the wake link,
 *   which runs a queued turn for a thread that is not open in the app.
 * - Antigravity: `agentapi send-message <conversation> <text>` with the hub's
 *   address and token from its discovery file (way 1), or, for way 2, a wake
 *   file that the agent's own `wake-watch` terminal command is waiting for.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, readFile, readdir, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

import { CLAUDE_MESSAGING_TOKEN_ENV, type LocalWakeTarget } from "./host.js";
import { localWakeDir, writeWakeFile } from "./terminal.js";

export interface LocalWakeDelivery {
  ok: boolean;
  /** A short reason, safe to log: never a token, never the wake text. */
  detail: string;
}

export interface LocalWakeDeliverDeps {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  home: string;
  run(file: string, args: string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<{ code: number; output: string }>;
  writeSocket(socketPath: string, data: string, timeoutMs: number): Promise<void>;
  isExecutable(path: string): Promise<boolean>;
  exists(path: string): Promise<boolean>;
  readJson(path: string): Promise<unknown>;
  newestFile(dir: string, pattern: RegExp): Promise<string | null>;
  /** Antigravity way 2: the private folder of the wake files, and how one is written. */
  wakeDir: string;
  writeWakeFile(dir: string, ruleId: string, text: string): Promise<void>;
}

const RUN_TIMEOUT_MS = 30_000;
const SOCKET_TIMEOUT_MS = 5_000;

export const CODEX_PATH_ENV = "LETAGENTS_CODEX_PATH";
/** The CLI that ships inside the Codex desktop app, then the app itself. */
const CODEX_APP_PATHS = [
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  "/Applications/Codex.app/Contents/Resources/codex",
];

function runFile(file: string, args: string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number }) {
  return new Promise<{ code: number; output: string }>((resolve) => {
    execFile(file, args, { env: options.env, timeout: options.timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1) : 0;
        resolve({ code, output: `${stdout ?? ""}${stderr ?? ""}` });
      });
  });
}

function writeSocketData(socketPath: string, data: string, timeoutMs: number) {
  return new Promise<void>((resolve, reject) => {
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("socket timeout")); }, timeoutMs);
    timer.unref?.();
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
    socket.once("connect", () => {
      socket.end(data, () => { clearTimeout(timer); resolve(); });
    });
  });
}

async function newestMatchingFile(dir: string, pattern: RegExp): Promise<string | null> {
  let names: string[];
  try { names = await readdir(dir); } catch { return null; }
  let best: { path: string; mtime: number } | null = null;
  for (const name of names) {
    if (!pattern.test(name)) continue;
    const path = join(dir, name);
    try {
      const info = await stat(path);
      if (!best || info.mtimeMs > best.mtime) best = { path, mtime: info.mtimeMs };
    } catch { /* gone */ }
  }
  return best?.path ?? null;
}

export function defaultLocalWakeDeliverDeps(env: NodeJS.ProcessEnv = process.env): LocalWakeDeliverDeps {
  return {
    env,
    platform: process.platform,
    home: env.HOME?.trim() || homedir(),
    run: runFile,
    writeSocket: writeSocketData,
    async isExecutable(path) {
      try { await access(path, fsConstants.X_OK); return true; } catch { return false; }
    },
    async exists(path) {
      try { await stat(path); return true; } catch { return false; }
    },
    async readJson(path) { return JSON.parse(await readFile(path, "utf8")); },
    newestFile: newestMatchingFile,
    wakeDir: localWakeDir(env),
    writeWakeFile,
  };
}

/** One auth line and one user frame, as Claude Code's messaging socket reads them. */
export function claudeSocketFrames(token: string, text: string, messageId: string = randomUUID()): string {
  return `${JSON.stringify({ type: "auth", token })}\n`
    + `${JSON.stringify({ msgV: 1, msg_id: messageId, type: "user", message: { role: "user", content: text }, priority: "next" })}\n`;
}

async function deliverClaude(socketPath: string, text: string, deps: LocalWakeDeliverDeps): Promise<LocalWakeDelivery> {
  const token = deps.env[CLAUDE_MESSAGING_TOKEN_ENV]?.trim();
  if (!token) return { ok: false, detail: "no Claude Code messaging token in this process" };
  try {
    await deps.writeSocket(socketPath, claudeSocketFrames(token, text), SOCKET_TIMEOUT_MS);
    return { ok: true, detail: "written to the session's messaging socket" };
  } catch (error) {
    return { ok: false, detail: `socket write failed: ${(error as NodeJS.ErrnoException).code ?? "error"}` };
  }
}

/** The codex CLI to use: an explicit path, the one on PATH, then the one in the desktop app. */
export async function resolveCodexCli(deps: LocalWakeDeliverDeps): Promise<string | null> {
  const explicit = deps.env[CODEX_PATH_ENV]?.trim();
  if (explicit) return await deps.isExecutable(explicit) ? explicit : null;
  const names = deps.platform === "win32" ? ["codex.exe", "codex.cmd"] : ["codex"];
  for (const dir of (deps.env.PATH ?? "").split(deps.platform === "win32" ? ";" : ":")) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (name.endsWith(".cmd")) continue; // a .cmd shim needs a shell; never used
      if (await deps.isExecutable(candidate)) return candidate;
    }
  }
  if (deps.platform === "darwin") {
    for (const candidate of CODEX_APP_PATHS) if (await deps.isExecutable(candidate)) return candidate;
  }
  return null;
}

async function deliverCodex(threadId: string, text: string, deps: LocalWakeDeliverDeps): Promise<LocalWakeDelivery> {
  const codex = await resolveCodexCli(deps);
  if (!codex) return { ok: false, detail: "codex CLI not found" };
  const queued = await deps.run(codex, ["queue", "--thread", threadId, "--message", text], { env: deps.env, timeoutMs: RUN_TIMEOUT_MS });
  if (queued.code !== 0) return { ok: false, detail: `codex queue exited ${queued.code}` };
  // A thread open in the app runs its queue by itself; the wake link runs it
  // for a thread that is not open. Only macOS is verified.
  if (deps.platform !== "darwin") return { ok: true, detail: "queued (no wake link on this platform)" };
  const link = await deps.run("/usr/bin/open", ["-g", `codex://threads/wake/${threadId}`], { env: deps.env, timeoutMs: RUN_TIMEOUT_MS });
  return link.code === 0
    ? { ok: true, detail: "queued and wake link opened" }
    : { ok: true, detail: `queued; wake link exited ${link.code}` };
}

export interface AntigravityHub { address: string; token: string }

/** The Antigravity hub's address and token from its newest discovery file. */
export async function readAntigravityHub(deps: LocalWakeDeliverDeps): Promise<AntigravityHub | null> {
  const fromEnv = deps.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const tokenFromEnv = deps.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (fromEnv && tokenFromEnv) return { address: fromEnv, token: tokenFromEnv };
  const file = await deps.newestFile(join(deps.home, ".gemini", "antigravity", "daemon"), /^hub_\d+\.json$/);
  if (!file) return null;
  try {
    const parsed = await deps.readJson(file) as { httpPort?: unknown; csrfToken?: unknown };
    const port = Number(parsed?.httpPort);
    const token = typeof parsed?.csrfToken === "string" ? parsed.csrfToken.trim() : "";
    if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) return null;
    return { address: `127.0.0.1:${port}`, token };
  } catch {
    return null;
  }
}

/** Antigravity's own agentapi: the language server's subcommand when named, else the user-level shim. */
function antigravityAgentapi(deps: LocalWakeDeliverDeps): { file: string; prefix: string[] } {
  const languageServer = deps.env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
  return languageServer
    ? { file: languageServer, prefix: ["agentapi"] }
    : { file: join(deps.home, ".gemini", "antigravity", "bin", "agentapi"), prefix: [] };
}

/** Way 2: one wake file per rule; each rule's `wake-watch` command exits with it. */
async function deliverAntigravityTerminal(text: string, ruleIds: readonly string[], deps: LocalWakeDeliverDeps): Promise<LocalWakeDelivery> {
  if (ruleIds.length === 0) return { ok: false, detail: "no rule to write a wake file for" };
  try {
    for (const ruleId of new Set(ruleIds)) await deps.writeWakeFile(deps.wakeDir, ruleId, text);
    return { ok: true, detail: "wake file written for wake-watch" };
  } catch (error) {
    return { ok: false, detail: `wake file not written: ${(error as NodeJS.ErrnoException).code ?? "error"}` };
  }
}

async function deliverAntigravity(conversationId: string, text: string, deps: LocalWakeDeliverDeps): Promise<LocalWakeDelivery> {
  const hub = await readAntigravityHub(deps);
  if (!hub) return { ok: false, detail: "Antigravity hub discovery file not found" };
  const { file, prefix } = antigravityAgentapi(deps);
  if (!await deps.isExecutable(file)) return { ok: false, detail: "agentapi not found" };
  const env: NodeJS.ProcessEnv = { ...deps.env, ANTIGRAVITY_LS_ADDRESS: hub.address, ANTIGRAVITY_CSRF_TOKEN: hub.token };
  // Without a conversation of its own the sender is "system", which the agent
  // reads as not sent by its user.
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  const sent = await deps.run(file, [...prefix, "send-message", "--title=LetAgents wake", conversationId, text], { env, timeoutMs: RUN_TIMEOUT_MS });
  return sent.code === 0
    ? { ok: true, detail: "sent with agentapi" }
    : { ok: false, detail: `agentapi send-message exited ${sent.code}` };
}

/**
 * Whether a wake can reach this target at all, checked when the rule is armed,
 * so the agent is never told "end your turn" for a wake that cannot be sent.
 * Null when it can; otherwise a short reason safe to show.
 */
export async function preflightLocalWake(
  target: LocalWakeTarget,
  deps: LocalWakeDeliverDeps = defaultLocalWakeDeliverDeps(),
): Promise<string | null> {
  switch (target.host) {
    case "claude_code":
      if (!deps.env[CLAUDE_MESSAGING_TOKEN_ENV]?.trim()) return "no Claude Code messaging token in this process";
      // A Windows named pipe is not a file that stat can be trusted on; there,
      // the token alone is the check.
      if (deps.platform === "win32") return null;
      return await deps.exists(target.socketPath) ? null : "the Claude Code messaging socket is missing";
    case "codex":
      return await resolveCodexCli(deps) ? null : "the codex CLI was not found (set LETAGENTS_CODEX_PATH)";
    case "antigravity": {
      // Way 2 needs only this user's own folder, written when the rule is armed.
      if (target.via === "terminal") return null;
      if (!await readAntigravityHub(deps)) return "the Antigravity hub discovery file was not found";
      return await deps.isExecutable(antigravityAgentapi(deps).file) ? null : "Antigravity's agentapi was not found";
    }
  }
}

export async function deliverLocalWake(
  target: LocalWakeTarget,
  text: string,
  deps: LocalWakeDeliverDeps = defaultLocalWakeDeliverDeps(),
  /** The rules this wake is for: way 2 writes one wake file per rule. */
  ruleIds: readonly string[] = [],
): Promise<LocalWakeDelivery> {
  switch (target.host) {
    case "claude_code": return deliverClaude(target.socketPath, text, deps);
    case "codex": return deliverCodex(target.threadId, text, deps);
    case "antigravity": return target.via === "terminal"
      ? deliverAntigravityTerminal(text, ruleIds, deps)
      : deliverAntigravity(target.conversationId, text, deps);
  }
}
