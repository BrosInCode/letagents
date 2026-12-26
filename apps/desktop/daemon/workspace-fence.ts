import { constants } from "node:fs";
import { link, mkdir, open, readdir, readFile, rm, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

export class WorkspaceFenceError extends Error {}
export type WorkspaceFenceMode = "shared" | "exclusive";
/**
 * Scope of a fence's authority within a repository worktree namespace:
 *  - "target": authority over one workspace path while provisioning it.
 *  - "repo": authority over the whole namespace for live generations and GC.
 */
export type WorkspaceFenceScope = "target" | "repo";

export type WorkspaceFenceHandle = {
  readonly workspacePath: string;
  readonly owner: string;
  readonly generation: number;
  readonly mode: WorkspaceFenceMode;
  readonly scope: WorkspaceFenceScope;
  release: () => Promise<void>;
};

type FenceRecord = { owner: string; generation: number; pid: number; workspace_path: string; mode: WorkspaceFenceMode; scope: WorkspaceFenceScope; created_at: string };
const MUTATION_LOCK_WAIT_MS = 5_000;
const MUTATION_LOCK_RETRY_MS = 5;
// An older daemon that died before it wrote its pid leaves an empty lock. The same
// file must be watched this long, and one gap between two looks counts for at most
// UNWRITTEN_LOCK_STEP_MS: a process that was stalled has not watched the lock.
const UNWRITTEN_LOCK_MS = 3_000;
const UNWRITTEN_LOCK_STEP_MS = 500;
// Windows refuses to create, read or delete a name with EPERM while another
// process is deleting it, and with EBUSY or EACCES while a scanner has it open.
// On POSIX these codes mean a lasting permission problem and are thrown at once.
const WINDOWS_BUSY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

// The same kernel locks as DaemonSingleton (singleton.ts): Darwin's flock at open,
// and a Windows handle that shares nothing. Both end with the process. Other hosts
// only run tests: they model the lock in this process.
const KERNEL_LOCK = process.platform === "darwin" ? constants.O_NONBLOCK | 0x20 /* O_EXLOCK */
  : process.platform === "win32" ? 0x10000000 /* UV_FS_O_EXLOCK */ : null;
const GUARD_HELD_CODES = new Set(["EAGAIN", "EWOULDBLOCK", "EBUSY"]);
const simulatedGuards = new Set<string>();

// A repository worktree root is the smallest namespace in which a worktree
// can be substituted for another valid managed worktree.  Scoping here keeps
// an active agent in repo B from starving safe collection in unrelated repo A.
function rootFor(workspacePath: string): string { return dirname(resolve(workspacePath)); }
function fenceDirectory(workspacePath: string): string { return join(rootFor(workspacePath), ".letagents-supervisor-workspace.fences"); }
function stale(record: FenceRecord): boolean {
  try { process.kill(record.pid, 0); return false; }
  catch (error: unknown) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}
async function readRecord(path: string): Promise<FenceRecord | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const value = parsed as Partial<FenceRecord>;
    if (!(typeof value.owner === "string" && Number.isInteger(value.generation) && typeof value.pid === "number"
      && typeof value.workspace_path === "string" && (value.mode === "shared" || value.mode === "exclusive") && typeof value.created_at === "string")) {
      return null;
    }
    // Records written before scope existed were namespace-wide by construction.
    // Reading a missing or unknown scope as repo keeps mixed-version upgrades safe.
    return { ...value, scope: value.scope === "target" ? "target" : "repo" } as FenceRecord;
  } catch { return null; }
}

/** What the lock uses from its host; tests replace a part of it. */
type MutationLockHost = { platform?: NodeJS.Platform; waitMs?: number; open?: typeof open; link?: typeof link; rm?: typeof rm };

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException | null)?.code ?? "";
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, MUTATION_LOCK_RETRY_MS));

/** Takes the kernel lock on a file that is never deleted: a deleted one could have two owners. */
async function holdGuard(path: string, deadline: number, openFile: typeof open): Promise<() => Promise<void>> {
  do {
    if (!simulatedGuards.has(path)) {
      if (KERNEL_LOCK === null) simulatedGuards.add(path);
      try {
        const handle = await openFile(path, constants.O_CREAT | constants.O_RDWR | (KERNEL_LOCK ?? 0), 0o600);
        return async () => { simulatedGuards.delete(path); await handle.close(); };
      } catch (error: unknown) {
        simulatedGuards.delete(path);
        if (!GUARD_HELD_CODES.has(codeOf(error))) throw error;
      }
    }
    // Fence transitions fsync their authority record while holding this lock, so
    // the wait is bounded for storage contention, not for scheduler ticks.
    await pause();
  } while (Date.now() < deadline);
  throw new WorkspaceFenceError("Could not acquire workspace-fence mutation lock.");
}

function parseLock(raw: string): { pid?: unknown; guarded?: unknown } | null {
  try { return JSON.parse(raw) as { pid?: unknown; guarded?: unknown } | null; }
  catch { return null; /* not written yet */ }
}

/** Tells whether the lock file in the way, seen by the holder of the guard, has no owner. */
function leftoverLockWatch(lock: string, openFile: typeof open): () => Promise<boolean> {
  let unwritten: { file: string; watchedMs: number; at: number } | null = null;
  return async () => {
    let handle: FileHandle;
    try { handle = await openFile(lock, "r"); }
    catch (error: unknown) { if (codeOf(error) === "ENOENT") return false; throw error; }
    let raw: string;
    let file: string;
    try {
      const info = await handle.stat({ bigint: true });
      file = `${info.dev}:${info.ino}:${info.birthtimeNs}`;
      raw = await handle.readFile("utf8");
    } finally { await handle.close(); }
    const value = parseLock(raw);
    if (typeof value?.pid === "number") {
      unwritten = null;
      // Its owner had the guard, and this task has it now: a failed delete or a crash left it.
      if (value.guarded === true && (KERNEL_LOCK !== null || value.pid === process.pid)) return true;
      try { process.kill(value.pid, 0); return false; }
      catch (error: unknown) { return codeOf(error) === "ESRCH"; }
    }
    const at = performance.now();
    unwritten = unwritten?.file === file
      ? { file, at, watchedMs: unwritten.watchedMs + Math.min(at - unwritten.at, UNWRITTEN_LOCK_STEP_MS) }
      : { file, at, watchedMs: 0 };
    return unwritten.watchedMs >= UNWRITTEN_LOCK_MS;
  };
}

/**
 * Runs `operation` as the only holder of the directory's lock. Exported for its tests.
 *
 * The guard decides between daemons of this version. Older daemons know only
 * `.mutation.lock`, and one can still finish a transition during a handoff, so the
 * holder of the guard takes that file as well. It is linked into place complete,
 * because an older daemon deletes a lock that names no process. The guard and the
 * staged file are beside the directory: older daemons delete unknown files in it.
 */
export async function withMutationLock<T>(directory: string, operation: () => Promise<T>, host: MutationLockHost = {}): Promise<T> {
  const windows = (host.platform ?? process.platform) === "win32";
  const openFile = host.open ?? open;
  const linkFile = host.link ?? link;
  const remove = host.rm ?? rm;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + (host.waitMs ?? MUTATION_LOCK_WAIT_MS);
  const releaseGuard = await holdGuard(`${directory}.guard`, deadline, openFile);
  try {
    const lock = join(directory, ".mutation.lock");
    const staged = `${directory}.staged`;
    const content = JSON.stringify({ pid: process.pid, guarded: true, token: randomUUID() });
    const leftover = leftoverLockWatch(lock, openFile);
    let ready = false;
    const publish = async (): Promise<boolean> => {
      if (!ready) {
        await remove(staged, { force: true });
        const handle = await openFile(staged, "wx", 0o600);
        try { await handle.writeFile(content); await handle.sync(); } finally { await handle.close(); }
        ready = true;
      }
      try { await linkFile(staged, lock); return true; }
      catch (error: unknown) { if (codeOf(error) !== "EEXIST") throw error; }
      if (await leftover()) await remove(lock, { force: true });
      return false;
    };
    for (;;) {
      let refused: unknown = null;
      try { if (await publish()) break; }
      catch (error: unknown) {
        if (!windows || !WINDOWS_BUSY_CODES.has(codeOf(error))) throw error;
        refused = error;
      }
      // Still refused at the deadline: a lasting permission problem, reported as such.
      if (Date.now() >= deadline) throw refused ?? new WorkspaceFenceError("Could not acquire workspace-fence mutation lock.");
      await pause();
    }
    try { return await operation(); }
    finally {
      // A lock that cannot be deleted here is a leftover for the next holder of the
      // guard, so it must not turn a finished operation into a failed one.
      try {
        const handle = await openFile(lock, "r");
        let current: string;
        try { current = await handle.readFile("utf8"); } finally { await handle.close(); }
        if (current === content) await remove(lock, { force: true });
      } catch { /* left for the next holder */ }
      await remove(staged, { force: true }).catch(() => undefined);
    }
  } finally { await releaseGuard(); }
}

async function removeStale(directory: string): Promise<void> {
  for (const name of await readdir(directory)) {
    if (name === ".mutation.lock") continue;
    const path = join(directory, name);
    const record = await readRecord(path);
    if (!record || stale(record)) await rm(path, { force: true });
  }
}

/** Returns whether an incoming fence conflicts with one live record. */
function fenceConflicts(incoming: FenceRecord, existing: FenceRecord): boolean {
  // Repository-wide GC excludes every live record, in both acquisition orders.
  if (incoming.scope === "repo" && incoming.mode === "exclusive") return true;
  if (existing.scope === "repo" && existing.mode === "exclusive") return true;
  // Provisioning is exclusive only for the exact target workspace. A retained
  // live generation on that same target must still block reprovisioning, while
  // sibling paths remain independent. Apply the rule symmetrically so a
  // generation cannot start in the middle of a target-local mutation either.
  if ((incoming.scope === "target" && incoming.mode === "exclusive")
    || (existing.scope === "target" && existing.mode === "exclusive")) {
    return resolve(existing.workspace_path) === resolve(incoming.workspace_path);
  }
  return false;
}

/**
 * The daemon uses a retained repo-shared fence for each live supervisor
 * generation. Provisioning takes a target-exclusive fence, so independent
 * workspaces can start concurrently. GC takes repo-exclusive authority and
 * remains blocked by every live record until explicit quiescence. The mutation
 * lock keeps transitions atomic; PID-stamped records make crash recovery safe.
 */
export async function acquireWorkspaceFence(workspacePath: string, owner: string, generation: number, mode: WorkspaceFenceMode = "shared", scope: WorkspaceFenceScope = "repo"): Promise<WorkspaceFenceHandle> {
  if (!owner.trim() || !Number.isInteger(generation) || generation < 0) throw new WorkspaceFenceError("Fence owner and generation are required.");
  const directory = fenceDirectory(workspacePath);
  const record: FenceRecord = { owner, generation, pid: process.pid, workspace_path: resolve(workspacePath), mode, scope, created_at: new Date().toISOString() };
  const token = randomUUID();
  const path = join(directory, `${mode}-${token}.json`);
  await withMutationLock(directory, async () => {
    await removeStale(directory);
    const records = await Promise.all((await readdir(directory)).filter((name) => name.endsWith(".json")).map(async (name) => readRecord(join(directory, name))));
    const live = records.filter((value): value is FenceRecord => value !== null);
    if (live.some((value) => fenceConflicts(record, value))) {
      throw new WorkspaceFenceError(`Workspace mutation is fenced by a live supervisor generation: ${workspacePath}`);
    }
    const handle = await open(path, "wx", 0o600);
    try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); } finally { await handle.close(); }
  });
  let released = false;
  return {
    workspacePath: record.workspace_path, owner, generation, mode, scope,
    release: async () => {
      if (released) return;
      await withMutationLock(directory, async () => {
        const held = await readRecord(path);
        if (!held || held.owner !== owner || held.generation !== generation || held.pid !== process.pid || held.mode !== mode || held.scope !== scope) throw new WorkspaceFenceError("Workspace fence ownership was lost.");
        await rm(path, { force: false });
        released = true;
      });
    },
  };
}

/** Compatibility helper for a short, target-local exclusive provision. */
export async function withWorkspaceFence<T>(workspacePath: string, operation: () => Promise<T>): Promise<T> {
  const handle = await acquireWorkspaceFence(workspacePath, `transient-${randomUUID()}`, 0, "exclusive", "target");
  try { return await operation(); }
  finally { await handle.release(); }
}
