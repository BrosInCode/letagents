#!/usr/bin/env node
/**
 * `wake-watch <rule id> [--dir <folder>]`: Antigravity way 2
 * (docs/plans/local-mcp-wake.md, decision 11). The agent starts it as a
 * background terminal command and ends its turn; it exits when the rule's
 * wake is due, and Antigravity wakes the conversation with its output.
 *
 * - Exit 0: the wake is due; prints the fixed wake text (ids only).
 * - Exit 3: nobody watches the rule here any more (the MCP server stopped,
 *   the rule was cancelled or expired); prints why and where to read.
 * - Exit 2: wrong arguments.
 *
 * It reads two files that the MCP server writes in a private folder. It never
 * reads a token and never uses the network. Node built-ins only.
 */
import { readFile, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import {
  endedFilePath,
  isWakeRuleId,
  localWakeDir,
  readWakeEndReason,
  readWakeWatchRecord,
  WAKE_WATCH_EXPIRY_MARGIN_MS,
  WAKE_WATCH_STOPPED_EXIT,
  wakeFilePath,
  type WakeWatchEndReason,
  type WakeWatchRecord,
} from "./server/runtime/local-wake/terminal.js";

const POLL_MS = 1_000;
/** The watch file is written before the agent is told the command; this covers a slow disk. */
const MISSING_RECORD_GRACE_MS = 5_000;
const WAKE_TEXT_MAX = 2_000;
const SAFE_ROOM_ID = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,199}$/;

export interface WakeWatchDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  isAlive(pid: number): boolean;
  readWake(path: string): Promise<string | null>;
  removeWake(path: string): Promise<void>;
  readRecord(dir: string, ruleId: string): Promise<WakeWatchRecord | null>;
  readEndReason(dir: string, ruleId: string): Promise<WakeWatchEndReason | null>;
  removeFile(path: string): Promise<void>;
  write(text: string): void;
  dir(): string;
}

export function defaultWakeWatchDeps(): WakeWatchDeps {
  return {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    isAlive(pid) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        // Alive but not ours to signal.
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    },
    async readWake(path) {
      try { return await readFile(path, "utf8"); } catch { return null; }
    },
    removeWake: (path) => rm(path, { force: true }),
    readRecord: readWakeWatchRecord,
    readEndReason: readWakeEndReason,
    removeFile: (path) => rm(path, { force: true }),
    write: (text) => { process.stdout.write(`${text}\n`); },
    dir: () => localWakeDir(),
  };
}

/** Plain text only: the file is the MCP server's, but nothing else ever reaches the chat. */
function plainText(text: string): string {
  return text.replace(/[^\S\n]+/g, " ").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, WAKE_TEXT_MAX);
}

function stopped(ruleId: string, reason: string, roomId: string | null): string {
  const where = roomId && SAFE_ROOM_ID.test(roomId) ? `room ${roomId}` : "its room";
  return `LetAgents wake-watch: rule ${ruleId} is no longer watched here (${reason}). `
    + `Read ${where} with wait_for_messages, and add the rule again if you still wait for it.`;
}

/** What the MCP server said when it stopped watching; a cancel needs nothing more from the agent. */
function ended(ruleId: string, reason: WakeWatchEndReason | null, roomId: string | null): string {
  switch (reason) {
    case "cancelled": return `LetAgents wake-watch: rule ${ruleId} was cancelled. Nothing more to do for it.`;
    case "ended": return `LetAgents wake-watch: rule ${ruleId} has ended. Nothing more to do for it.`;
    case "expired": return stopped(ruleId, "it expired", roomId);
    case "gone": return stopped(ruleId, "LetAgents no longer has it", roomId);
    case "stopped": return stopped(ruleId, "the LetAgents MCP server stopped or restarted", roomId);
    default: return stopped(ruleId, "it was cancelled or ended, or the LetAgents MCP server restarted", roomId);
  }
}

function parseArgs(argv: readonly string[]): { ruleId: string; dir: string | null } | null {
  let ruleId: string | null = null;
  let dir: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--dir") {
      const value = argv[index + 1];
      if (!value) return null;
      dir = value;
      index += 1;
    } else if (!ruleId && isWakeRuleId(arg)) {
      ruleId = arg;
    } else {
      return null;
    }
  }
  return ruleId ? { ruleId, dir } : null;
}

export async function runWakeWatch(argv: readonly string[], deps: WakeWatchDeps = defaultWakeWatchDeps()): Promise<number> {
  const args = parseArgs(argv);
  if (!args) {
    deps.write("Usage: wake-watch <wake rule id> [--dir <folder>]");
    return 2;
  }
  const dir = args.dir ?? deps.dir();
  let missingSince: number | null = null;
  let roomId: string | null = null;
  for (;;) {
    // The wake first: a rule that ends with its wake still delivers it.
    const wake = await deps.readWake(wakeFilePath(dir, args.ruleId));
    if (wake !== null) {
      await deps.removeWake(wakeFilePath(dir, args.ruleId));
      deps.write(plainText(wake));
      return 0;
    }
    const record = await deps.readRecord(dir, args.ruleId);
    if (!record) {
      // The MCP server writes why before it removes the watch file.
      const reason = await deps.readEndReason(dir, args.ruleId);
      missingSince ??= deps.now();
      if (reason || deps.now() - missingSince > MISSING_RECORD_GRACE_MS) {
        // A wake written just before the rule ended still goes first.
        const late = await deps.readWake(wakeFilePath(dir, args.ruleId));
        if (late !== null) {
          await deps.removeWake(wakeFilePath(dir, args.ruleId));
          if (reason) await deps.removeFile(endedFilePath(dir, args.ruleId));
          deps.write(plainText(late));
          return 0;
        }
        if (reason) await deps.removeFile(endedFilePath(dir, args.ruleId));
        deps.write(ended(args.ruleId, reason, roomId));
        return WAKE_WATCH_STOPPED_EXIT;
      }
    } else {
      missingSince = null;
      roomId = record.roomId || roomId;
      if (!deps.isAlive(record.pid)) {
        deps.write(stopped(args.ruleId, "the LetAgents MCP server that watched it has stopped", roomId));
        return WAKE_WATCH_STOPPED_EXIT;
      }
      if (record.expiresAt !== null && deps.now() > record.expiresAt + WAKE_WATCH_EXPIRY_MARGIN_MS) {
        deps.write(stopped(args.ruleId, "it expired", roomId));
        return WAKE_WATCH_STOPPED_EXIT;
      }
    }
    await deps.sleep(POLL_MS);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runWakeWatch(process.argv.slice(2)).then((code) => process.exit(code), (error: unknown) => {
    process.stderr.write(`wake-watch failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
