import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, link, mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { acquireWorkspaceFence, withMutationLock, WorkspaceFenceError, type WorkspaceFenceHandle } from "../workspace-fence.js";

test("workspace fence acquisition tolerates a live mutation lock beyond one scheduler burst", async () => {
  const root = await mkdtemp(join(tmpdir(), "letagents-workspace-fence-contention-"));
  const workspacePath = join(root, "worktrees", "repository", "attempt");
  const fenceDirectory = join(
    dirname(resolve(workspacePath)),
    ".letagents-supervisor-workspace.fences",
  );
  const mutationLock = join(fenceDirectory, ".mutation.lock");
  let acquired: WorkspaceFenceHandle | null = null;
  let releaseContendedLock: Promise<void> | null = null;
  try {
    await mkdir(fenceDirectory, { recursive: true, mode: 0o700 });
    await writeFile(mutationLock, JSON.stringify({ pid: process.pid }), { mode: 0o600 });
    releaseContendedLock = new Promise<void>((resolveRelease, rejectRelease) => {
      setTimeout(() => {
        void rm(mutationLock, { force: true }).then(resolveRelease, rejectRelease);
      }, 150);
    });

    const startedAt = Date.now();
    acquired = await acquireWorkspaceFence(
      workspacePath,
      "waiting-supervisor",
      1,
      "shared",
    );
    assert.ok(Date.now() - startedAt >= 100, "acquisition must wait for the live lock owner");
  } finally {
    await releaseContendedLock?.catch(() => undefined);
    await acquired?.release().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

type Host = NonNullable<Parameters<typeof withMutationLock>[2]>;
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const refusal = (code: string, path: unknown) => Object.assign(new Error(`${code}: operation not permitted, open '${String(path)}'`), { code });
const isLock = (path: unknown) => String(path).endsWith(".mutation.lock");
const isGuard = (path: unknown) => String(path).endsWith(".guard");
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

async function lockDirectory(run: (directory: string, lock: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "letagents-mutation-lock-"));
  const directory = join(root, "fences");
  await mkdir(directory);
  try { await run(directory, join(directory, ".mutation.lock")); }
  finally { await rm(root, { recursive: true, force: true }); }
}

/**
 * A clock that only the lock's own pauses move, each in no real time. The wait of a
 * lock starts before it opens and syncs its files, which took over 100 ms on a slow
 * Windows runner: on the real clock a short wait can be over before the first try.
 */
function pauseClock(context: TestContext): () => number {
  let now = 0;
  context.mock.method(Date, "now", () => now);
  context.mock.method(globalThis, "setTimeout", (done: () => void, ms = 0) => {
    now += ms;
    // The pause fails, and with it the lock, so a wait without an end cannot hang the test.
    if (now > 60_000) throw new Error("the lock is still trying long after its deadline");
    return setImmediate(done);
  });
  return () => now;
}

/** The tries of a lock that is refused each time: more than one, and the first at or after the deadline is the last. */
function assertRetriedUntil(tries: number[], waitMs: number): void {
  assert.ok(tries.length > 1, "a refusal must be retried");
  const last = tries.at(-1)!;
  assert.ok(tries.slice(0, -1).every((at) => at < waitMs), "the lock tried again after its deadline");
  assert.ok(last < 2 * waitMs, `the last try came at ${last} ms of a ${waitMs} ms wait`);
}

/** Counts the tasks that are inside the lock together. */
function occupancy() {
  let inside = 0;
  const seen = { most: 0, entered: 0 };
  return { seen, operation: async (ms = 1) => {
    inside += 1;
    seen.entered += 1;
    seen.most = Math.max(seen.most, inside);
    await sleep(ms);
    inside -= 1;
  } };
}

// A Windows host meets its own refusals, which the POSIX rules do not wait out.
const platforms: NodeJS.Platform[] = process.platform === "win32" ? ["win32"] : ["darwin", "win32"];
for (const platform of platforms) {
  for (const [kind, content] of [["a dead process", () => JSON.stringify({ pid: deadPid() })], ["no process", () => ""]] as const) {
    test(`${platform}: two tasks that clean up a lock of ${kind} never hold it together`, () => lockDirectory(async (directory, lock) => {
      await writeFile(lock, content());
      const { seen, operation } = occupancy();
      let entered!: () => void;
      const oneHolds = new Promise<void>((done) => { entered = done; });
      let deletes = 0;
      const host: Host = { platform, rm: async (...args) => {
        // The second delete arrives when the first cleaner already holds the lock.
        if (isLock(args[0]) && (deletes += 1) === 2) await oneHolds;
        return rm(...args);
      } };
      const enter = () => withMutationLock(directory, async () => { entered(); await operation(100); }, host);
      await Promise.all([enter(), enter()]);
      assert.deepEqual(seen, { most: 1, entered: 2 });
    }));
  }

  test(`${platform}: a lock whose owner has not written its pid yet is not taken`, () => lockDirectory(async (directory, lock) => {
    const owner = await open(lock, "wx", 0o600);
    let ownerHolds = true;
    const contender = withMutationLock(directory, async () => ownerHolds, { platform });
    await sleep(1_000);
    await owner.writeFile(JSON.stringify({ pid: process.pid }));
    await sleep(50);
    ownerHolds = false;
    await owner.close();
    await rm(lock, { force: true });
    assert.equal(await contender, false, "the contender entered while the owner held the lock");
  }));

  test(`${platform}: release leaves a lock that belongs to another task`, () => lockDirectory(async (directory, lock) => {
    const other = JSON.stringify({ pid: process.pid });
    await withMutationLock(directory, async () => { await rm(lock); await writeFile(lock, other); }, { platform });
    assert.equal(await readFile(lock, "utf8"), other);
  }));

  test(`${platform}: a failed delete at release fails neither that call nor the next`, () => lockDirectory(async (directory) => {
    let refuse = true;
    const host: Host = { platform, waitMs: 30_000, rm: async (...args) => {
      if (refuse && isLock(args[0])) throw refusal("EPERM", args[0]);
      return rm(...args);
    } };
    assert.equal(await withMutationLock(directory, async () => "first", host), "first");
    refuse = false;
    assert.equal(await withMutationLock(directory, async () => "second", host), "second");
  }));

  test(`${platform}: a lock left empty by a crash is recovered, also with slow reads`, () => lockDirectory(async (directory, lock) => {
    await writeFile(lock, "");
    assert.equal(await withMutationLock(directory, async () => "held", { platform, open: async (...args) => {
      if (isLock(args[0])) await sleep(60);
      return open(...args);
    } }), "held");
  }));
}

test("a different unwritten lock is watched from its own start", () => lockDirectory(async (directory, lock) => {
  await writeFile(lock, "");
  let replacement: Awaited<ReturnType<typeof open>> | null = null;
  let replacedAt = 0;
  await withMutationLock(directory, async () => {
    assert.ok(performance.now() - replacedAt >= 1_000, "the new lock was removed almost at once");
  }, { platform: "win32", waitMs: 20_000, rm: async (...args) => {
    await rm(...args);
    if (!isLock(args[0]) || replacement) return;
    replacement = await open(lock, "wx", 0o600);
    replacedAt = performance.now();
  } });
  assert.ok(replacement);
  await (replacement as Awaited<ReturnType<typeof open>>).close();
}));

for (const code of ["EPERM", "EBUSY"]) {
  test(`Windows: ${code} from the delete of a dead lock is waited out`, () => lockDirectory(async (directory, lock) => {
    await writeFile(lock, JSON.stringify({ pid: deadPid() }));
    let refused = false;
    assert.equal(await withMutationLock(directory, async () => "held", { platform: "win32", rm: async (...args) => {
      if (isLock(args[0]) && !refused) { refused = true; throw refusal(code, args[0]); }
      return rm(...args);
    } }), "held");
    assert.ok(refused);
  }));

  // The owner ends on the third read, so the lock never waits for its deadline.
  test(`Windows: ${code} from a read of the lock is waited out, and the live lock stays`, () => lockDirectory(async (directory, lock) => {
    const live = JSON.stringify({ pid: process.pid });
    await writeFile(lock, live);
    let reads = 0;
    let ownerEnded = false;
    await withMutationLock(directory, async () => assert.ok(ownerEnded, "entered a held lock"), { platform: "win32", waitMs: 30_000, open: async (...args) => {
      if (!isLock(args[0]) || ownerEnded) return open(...args);
      reads += 1;
      if (reads === 1) throw refusal(code, args[0]);
      if (reads > 2) {
        assert.equal(await readFile(lock, "utf8"), live);
        await rm(lock);
        ownerEnded = true;
      }
      return open(...args);
    } });
  }));
}

for (const code of ["EPERM", "EACCES", "EBUSY"]) {
  test(`Windows: ${code} while an older daemon deletes its lock is waited out`, () => lockDirectory(async (directory) => {
    let tries = 0;
    assert.equal(await withMutationLock(directory, async () => "held", { platform: "win32", link: async (...args) => {
      if ((tries += 1) <= 3) throw refusal(code, args[1]);
      return link(...args);
    } }), "held");
    assert.equal(tries, 4);
  }));

  test(`Windows: a lasting ${code} fails with that error within the wait`, (context) => lockDirectory(async (directory) => {
    const clock = pauseClock(context);
    const tries: number[] = [];
    await assert.rejects(withMutationLock(directory, async () => assert.fail("entered"), { platform: "win32", waitMs: 100, link: async (...args) => {
      tries.push(clock());
      throw refusal(code, args[1]);
    } }), { code });
    assertRetriedUntil(tries, 100);
    assert.ok(tries.at(-1)! >= 100, "the lock gave up before its deadline");
  }));

  test(`POSIX: ${code} is thrown at once`, () => lockDirectory(async (directory) => {
    let tries = 0;
    await assert.rejects(withMutationLock(directory, async () => assert.fail("entered"), { platform: "darwin", link: async (...args) => {
      tries += 1;
      throw refusal(code, args[1]);
    } }), { code });
    assert.equal(tries, 1);
  }));
}

test("a guard this account may not open fails at once with that error", () => lockDirectory(async (directory) => {
  let tries = 0;
  await assert.rejects(withMutationLock(directory, async () => assert.fail("entered"), { platform: "win32", open: async (...args) => {
    if (!isGuard(args[0])) return open(...args);
    tries += 1;
    throw refusal("EPERM", args[0]);
  } }), { code: "EPERM" });
  assert.equal(tries, 1);
}));

test("a guard that stays held is reported as held", (context) => lockDirectory(async (directory) => {
  const clock = pauseClock(context);
  const tries: number[] = [];
  await assert.rejects(withMutationLock(directory, async () => assert.fail("entered"), { waitMs: 100, open: async (...args) => {
    if (!isGuard(args[0])) return open(...args);
    tries.push(clock());
    throw refusal("EBUSY", args[0]);
  } }), WorkspaceFenceError);
  assertRetriedUntil(tries, 100);
  // The guard is not tried again after the last pause, so its last try is one 5 ms pause early.
  assert.ok(tries.at(-1)! >= 95, "the lock gave up before its deadline");
}));

// The lock's files are in memory, so no real refusal or slow disk can move the outcome.
// The first try is refused: at the deadline the live owner is the reason, not that refusal.
test("a live lock of an older daemon is reported as held at the deadline, and stays", (context) => lockDirectory(async (directory) => {
  const clock = pauseClock(context);
  const tries: number[] = [];
  let reads = 0;
  const file = {
    stat: async () => ({ dev: 1n, ino: 1n, birthtimeNs: 1n }),
    readFile: async () => { reads += 1; return JSON.stringify({ pid: process.pid }); },
    writeFile: async () => undefined, sync: async () => undefined, close: async () => undefined,
  } as unknown as Awaited<ReturnType<typeof open>>;
  await assert.rejects(withMutationLock(directory, async () => assert.fail("entered a held lock"), {
    platform: "win32", waitMs: 100,
    open: async () => file,
    link: async (...args) => { tries.push(clock()); throw refusal(tries.length === 1 ? "EPERM" : "EEXIST", args[1]); },
    rm: async (path) => { assert.ok(!isLock(path), "deleted the lock of a live owner"); },
  }), WorkspaceFenceError);
  assertRetriedUntil(tries, 100);
  assert.ok(tries.at(-1)! >= 100, "the lock gave up before its deadline");
  assert.equal(reads, tries.length - 1, "each try after the refusal must look at the owner");
}));

test("a folder that may not be written fails with that error", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => lockDirectory(async (directory) => {
  await chmod(directory, 0o500);
  try { await assert.rejects(withMutationLock(directory, async () => assert.fail("entered")), { code: "EACCES" }); }
  finally { await chmod(directory, 0o700); }
}));

test("an error of the operation itself is not a busy lock", () => lockDirectory(async (directory, lock) => {
  let runs = 0;
  await assert.rejects(withMutationLock(directory, async () => { runs += 1; throw refusal("EPERM", "record.json"); }, { platform: "win32" }), { code: "EPERM" });
  assert.equal(runs, 1);
  await assert.rejects(readFile(lock), { code: "ENOENT" });
}));

test("the lock names its process from its first moment, and the guard outlives it", () => lockDirectory(async (directory, lock) => {
  const events: string[] = [];
  await withMutationLock(directory, async () => { events.push("operation"); }, {
    open: async (...args) => {
      const handle = await open(...args);
      const name = isGuard(args[0]) ? "guard" : isLock(args[0]) ? "read" : "staged";
      const close = handle.close.bind(handle);
      handle.close = async () => { await close(); events.push(`${name} closed`); };
      return handle;
    },
    link: async (...args) => {
      await link(...args);
      assert.equal((JSON.parse(await readFile(lock, "utf8")) as { pid: number }).pid, process.pid);
      events.push("lock published");
    },
    rm: async (...args) => { await rm(...args); if (isLock(args[0])) events.push("lock deleted"); },
  });
  assert.deepEqual(events, ["staged closed", "lock published", "operation", "read closed", "lock deleted", "guard closed"]);
}));

/**
 * The lock as daemons before 2.0.302 take it; one can still run for a moment during
 * a handoff. Left out is the known gap, which has two directions. An older daemon can
 * delete this version's lock: after it saw a dead lock, or when a lock vanishes between
 * its open and its read. And this version can delete an older daemon's lock: it sees a
 * dead lock, the older daemon removes that one and takes its own, then the delete arrives.
 */
async function olderDaemonLock(directory: string, operation: () => Promise<void>): Promise<void> {
  const lock = join(directory, ".mutation.lock");
  const busy = (error: unknown) => ["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "");
  const remove = async (): Promise<void> => {
    try { await rm(lock, { force: true }); }
    catch (error) { if (!busy(error)) throw error; await sleep(5); await remove(); }
  };
  for (;;) {
    let handle: Awaited<ReturnType<typeof open>>;
    try { handle = await open(lock, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" && !busy(error)) throw error;
      const content = await readFile(lock, "utf8").catch(() => null);
      if (content === "") await remove();
      else await sleep(5);
      continue;
    }
    try { await handle.writeFile(JSON.stringify({ pid: process.pid })); await handle.sync(); return await operation(); }
    finally { await handle.close(); await remove(); }
  }
}

test("the files an older daemon deletes in the fence folder do not carry the lock", () => lockDirectory(async (directory) => {
  const created: string[] = [];
  // Every fence transition of an older daemon starts with this clean-up.
  const olderCleanUp = async () => {
    for (const name of await readdir(directory)) if (name !== ".mutation.lock") await rm(join(directory, name), { force: true });
  };
  const host: Host = {
    open: async (...args) => { if (args[1] !== "r") created.push(String(args[0])); return open(...args); },
    link: async (...args) => { await olderCleanUp(); return link(...args); },
  };
  await withMutationLock(directory, async () => {
    await olderCleanUp();
    await assert.rejects(withMutationLock(directory, async () => assert.fail("entered a held lock"), { ...host, waitMs: 100 }), WorkspaceFenceError);
  }, host);
  assert.ok(created.length >= 2, "the guard and the staged file");
  assert.deepEqual(created.filter((path) => dirname(path) === directory), []);
}));

/**
 * Watches an empty lock on an injected clock that moves `stepMs` before each look.
 * Returns the looks and the clock time from the first look to the delete.
 */
async function watchEmptyLock(context: TestContext, stepMs: number, birthtimeNs?: (look: number) => bigint): Promise<{ looks: number; ms: number }> {
  let looks = 0;
  let deleted: { looks: number; ms: number } | null = null;
  context.mock.method(performance, "now", () => looks * stepMs);
  await lockDirectory(async (directory, lock) => {
    await writeFile(lock, "");
    await withMutationLock(directory, async () => undefined, {
      waitMs: 30_000,
      open: async (...args) => {
        const handle = await open(...args);
        if (!isLock(args[0]) || deleted) return handle;
        looks += 1;
        const look = looks;
        if (birthtimeNs) handle.stat = (async () => ({ dev: 1n, ino: 1n, birthtimeNs: birthtimeNs(look) })) as unknown as typeof handle.stat;
        return handle;
      },
      rm: async (...args) => {
        if (isLock(args[0])) deleted ??= { looks, ms: (looks - 1) * stepMs };
        return rm(...args);
      },
    });
  });
  assert.ok(deleted, "the empty lock was removed");
  return deleted;
}

test("an empty lock is watched for 3 s", async (context) => {
  assert.deepEqual(await watchEmptyLock(context, 100), { looks: 31, ms: 3_000 });
});

test("a stall between two looks counts for at most 500 ms", async (context) => {
  assert.equal((await watchEmptyLock(context, 60_000)).looks, 7);
});

test("a new empty lock that reuses the file number is watched from its own start", async (context) => {
  // The file changes at look 20, so its 3 s end 30 looks later.
  assert.equal((await watchEmptyLock(context, 100, (look) => (look < 20 ? 1n : 2n))).looks, 50);
});

test("an older daemon and this one never hold the lock together", () => lockDirectory(async (directory) => {
  const { seen, operation } = occupancy();
  const repeat = async (enter: () => Promise<void>) => { for (let round = 0; round < 10; round += 1) await enter(); };
  await Promise.all([
    repeat(() => olderDaemonLock(directory, () => operation())),
    ...Array.from({ length: 3 }, () => repeat(() => withMutationLock(directory, () => operation(), { waitMs: 30_000 }))),
  ]);
  assert.deepEqual(seen, { most: 1, entered: 40 });
}));

test("another process holds the lock until it dies", () => lockDirectory(async (directory) => {
  const module = new URL("../workspace-fence.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--conditions=letagents-source", "--import", "tsx", "--input-type=module", "-e",
    `const { withMutationLock } = await import(${JSON.stringify(module)});
     await withMutationLock(${JSON.stringify(directory)}, () => new Promise(() => { console.log("held"); setInterval(() => {}, 1000); }));`],
  { cwd: fileURLToPath(new URL("../..", import.meta.url)), stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  const exited = once(child, "exit");
  try {
    await once(child.stdout, "data");
    await assert.rejects(withMutationLock(directory, async () => assert.fail("entered"), { waitMs: 200 }), WorkspaceFenceError);
  } finally { child.kill("SIGKILL"); await exited; }
  assert.equal(await withMutationLock(directory, async () => "recovered"), "recovered");
}));
