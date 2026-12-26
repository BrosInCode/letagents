import { mkdir, open, readdir, readFile, rm } from "node:fs/promises";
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
// Counted in reads, not time: a process that was stalled has not watched the lock.
const UNWRITTEN_LOCK_READS = 100;
// Windows answers an exclusive create with EPERM, not EEXIST, while the lock's
// previous holder is deleting it (the name stays until that delete closes), and
// with EBUSY or EACCES while a scanner has it open. The create made no file, so
// waiting and trying again keeps the lock exclusive. On POSIX these codes mean a
// lasting permission problem and are thrown at once.
const WINDOWS_BUSY_LOCK_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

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
type MutationLockHost = { platform?: NodeJS.Platform; open?: typeof open; waitMs?: number };

/**
 * True when the lock file in the way has no owner any more. A lock that names a
 * dead process is abandoned. One that cannot be read yet is different on
 * Windows: its owner may be between creating it and writing its pid, or may be
 * deleting it, so it is abandoned only when UNWRITTEN_LOCK_READS reads in a row
 * find no pid in it. POSIX removes it at once, as before.
 */
async function lockAbandoned(lock: string, windows: boolean, unwritten: { reads: number }): Promise<boolean> {
  let raw: string;
  try { raw = await readFile(lock, "utf8"); }
  catch { unwritten.reads = 0; return !windows; }
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch {
    if (!windows) return true;
    unwritten.reads += 1;
    return unwritten.reads >= UNWRITTEN_LOCK_READS;
  }
  unwritten.reads = 0;
  const pid = value && typeof value === "object" ? (value as { pid?: unknown }).pid : undefined;
  if (typeof pid !== "number") return false;
  try { process.kill(pid, 0); return false; }
  catch (error: unknown) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** Runs `operation` as the only holder of the directory's lock. Exported for its tests. */
export async function withMutationLock<T>(directory: string, operation: () => Promise<T>, host: MutationLockHost = {}): Promise<T> {
  const windows = (host.platform ?? process.platform) === "win32";
  const openLock = host.open ?? open;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lock = join(directory, ".mutation.lock");
  const deadline = Date.now() + (host.waitMs ?? MUTATION_LOCK_WAIT_MS);
  const unwritten = { reads: 0 };
  let refused: unknown = null;
  while (Date.now() < deadline) {
    let handle: Awaited<ReturnType<typeof open>>;
    try { handle = await openLock(lock, "wx", 0o600); }
    catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      const busy = windows && WINDOWS_BUSY_LOCK_CODES.has(code);
      if (code !== "EEXIST" && !busy) throw error;
      refused = busy ? error : null;
      if (busy) unwritten.reads = 0;
      if (!busy && await lockAbandoned(lock, windows, unwritten)) { await rm(lock, { force: true }); continue; }
      // Fence transitions fsync their authority record while holding this lock.
      // A loaded filesystem can legitimately take longer than the predecessor's
      // fixed 64 ms retry window, especially when sibling workspaces start at
      // once. Keep the wait bounded, but size it for storage contention rather
      // than scheduler tick count.
      await new Promise((resolve) => setTimeout(resolve, MUTATION_LOCK_RETRY_MS));
      continue;
    }
    // Only the open above is tried again: an error from the operation is its own.
    try { await handle.writeFile(JSON.stringify({ pid: process.pid })); await handle.sync(); return await operation(); }
    finally { await handle.close(); await rm(lock, { force: true }); }
  }
  // Still refused at the deadline: a lasting permission problem, reported as such.
  if (refused) throw refused;
  throw new WorkspaceFenceError("Could not acquire workspace-fence mutation lock.");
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
