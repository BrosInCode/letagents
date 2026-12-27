/**
 * Antigravity way 2 (docs/plans/local-mcp-wake.md, decision 11): the files
 * between this MCP server and a `wake-watch` command that runs in the agent's
 * own terminal. When the command exits, Antigravity wakes the conversation
 * with its output. The files hold ids only, never a token; the folder is
 * private to this user.
 *
 * - `<rule id>.watch`: written when the rule is armed: this server's pid and
 *   the rule's expiry, so the command knows when nobody watches any more.
 * - `<rule id>.wake`: written when a wake is due: the fixed wake text.
 * - `<rule id>.ended`: written just before `.watch` goes: why the rule is no
 *   longer watched here (cancelled, expired, gone, stopped), so the command
 *   tells the agent the right next step.
 *
 * Node built-ins only: `wake-watch` loads this module without the MCP runtime.
 */
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const LOCAL_WAKE_DIR_ENV = "LETAGENTS_LOCAL_WAKE_DIR";
/** `terminal`: use way 2 for Antigravity even when way 1 would work. */
export const ANTIGRAVITY_WAKE_WAY_ENV = "LETAGENTS_LOCAL_WAKE_ANTIGRAVITY";
export const WAKE_WATCH_STOPPED_EXIT = 3;
/** How long past its expiry a rule's watch command still waits (the MCP watcher's own margin). */
export const WAKE_WATCH_EXPIRY_MARGIN_MS = 5 * 60_000;

const RULE_ID = /^wake_[a-z0-9]{1,40}$/;

export function isWakeRuleId(value: unknown): value is string {
  return typeof value === "string" && RULE_ID.test(value);
}

/** The private folder of the files, from LETAGENTS_LOCAL_WAKE_DIR or ~/.letagents/local-wake. */
export function localWakeDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return env[LOCAL_WAKE_DIR_ENV]?.trim() || join(env.HOME?.trim() || home, ".letagents", "local-wake");
}

export interface WakeWatchRecord {
  pid: number;
  /** ms since epoch, or null for a rule without expiry. */
  expiresAt: number | null;
  roomId: string;
}

async function privateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // An existing folder keeps its mode on mkdir: narrow it.
  if (process.platform !== "win32") await chmod(dir, 0o700);
}

/** Write a file whole: to a temporary name, then renamed, so a reader never sees half of it. */
async function writeWhole(dir: string, name: string, content: string): Promise<void> {
  await privateDir(dir);
  const temporary = join(dir, `.${name}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(temporary, content, { mode: 0o600 });
  await rename(temporary, join(dir, name));
}

export function watchFilePath(dir: string, ruleId: string): string { return join(dir, `${ruleId}.watch`); }
export function wakeFilePath(dir: string, ruleId: string): string { return join(dir, `${ruleId}.wake`); }
export function endedFilePath(dir: string, ruleId: string): string { return join(dir, `${ruleId}.ended`); }

/** Why a rule is no longer watched here. */
export type WakeWatchEndReason = "cancelled" | "expired" | "gone" | "stopped" | "ended";
const END_REASONS = new Set<WakeWatchEndReason>(["cancelled", "expired", "gone", "stopped", "ended"]);

export async function writeWakeWatchRecord(dir: string, ruleId: string, record: WakeWatchRecord): Promise<void> {
  if (!isWakeRuleId(ruleId)) throw new Error("not a wake rule id");
  await writeWhole(dir, `${ruleId}.watch`, `${JSON.stringify(record)}\n`);
}

export async function writeWakeFile(dir: string, ruleId: string, text: string): Promise<void> {
  if (!isWakeRuleId(ruleId)) throw new Error("not a wake rule id");
  await writeWhole(dir, `${ruleId}.wake`, `${text}\n`);
}

/** The rule is no longer watched here: say why first, then remove its watch file. */
export async function removeWakeWatchRecord(dir: string, ruleId: string, reason: string = "stopped"): Promise<void> {
  if (!isWakeRuleId(ruleId)) return;
  const why = END_REASONS.has(reason as WakeWatchEndReason) ? reason : "ended";
  await writeWhole(dir, `${ruleId}.ended`, `${why}\n`).catch(() => undefined);
  await rm(watchFilePath(dir, ruleId), { force: true });
}

/** A new watch starts clean: an old wake or end of the same rule id would end it at once. */
export async function clearWakeWatchFiles(dir: string, ruleId: string): Promise<void> {
  if (!isWakeRuleId(ruleId)) return;
  await rm(wakeFilePath(dir, ruleId), { force: true });
  await rm(endedFilePath(dir, ruleId), { force: true });
}

export async function readWakeEndReason(dir: string, ruleId: string): Promise<WakeWatchEndReason | null> {
  try {
    const value = (await readFile(endedFilePath(dir, ruleId), "utf8")).trim();
    return END_REASONS.has(value as WakeWatchEndReason) ? value as WakeWatchEndReason : null;
  } catch {
    return null;
  }
}

export async function readWakeWatchRecord(dir: string, ruleId: string): Promise<WakeWatchRecord | null> {
  try {
    const parsed = JSON.parse(await readFile(watchFilePath(dir, ruleId), "utf8")) as Partial<WakeWatchRecord>;
    if (!Number.isInteger(parsed.pid) || (parsed.pid as number) <= 0) return null;
    const expiresAt = typeof parsed.expiresAt === "number" && Number.isFinite(parsed.expiresAt) ? parsed.expiresAt : null;
    return { pid: parsed.pid as number, expiresAt, roomId: typeof parsed.roomId === "string" ? parsed.roomId : "" };
  } catch {
    return null;
  }
}

/** The compiled wake-watch entry next to this package's MCP server. */
export function wakeWatchScriptPath(): string {
  return fileURLToPath(new URL("../../../wake-watch.js", import.meta.url));
}

function posixQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command the agent runs as a background terminal command. It uses this
 * server's own Node and package, so nothing is downloaded and the versions
 * match. Null where it cannot be given safely: Windows inside the desktop
 * app's Electron runtime (no tested way to set ELECTRON_RUN_AS_NODE there).
 */
export function wakeWatchCommand(input: {
  ruleId: string;
  execPath?: string;
  scriptPath?: string;
  platform?: NodeJS.Platform;
  electron?: boolean;
  dir?: string | null;
}): string | null {
  if (!isWakeRuleId(input.ruleId)) return null;
  const platform = input.platform ?? process.platform;
  const execPath = input.execPath ?? process.execPath;
  const scriptPath = input.scriptPath ?? wakeWatchScriptPath();
  const electron = input.electron ?? Boolean(process.versions.electron);
  const dirArg = input.dir ? ["--dir", input.dir] : [];
  if (platform === "win32") {
    if (electron) return null;
    // PowerShell: single quotes expand nothing; a quote inside is doubled.
    const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
    return ["&", quote(execPath), quote(scriptPath), input.ruleId, ...dirArg.map((part, index) => index === 1 ? quote(part) : part)].join(" ");
  }
  return [
    ...(electron ? ["ELECTRON_RUN_AS_NODE=1"] : []),
    posixQuote(execPath), posixQuote(scriptPath), input.ruleId,
    ...dirArg.map((part, index) => index === 1 ? posixQuote(part) : part),
  ].join(" ");
}
