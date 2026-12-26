import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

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

const refusal = (code: string, path: unknown) => Object.assign(new Error(`${code}: operation not permitted, open '${String(path)}'`), { code });

async function lockDirectory(run: (directory: string, lock: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "letagents-mutation-lock-"));
  try { await run(directory, join(directory, ".mutation.lock")); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

for (const code of ["EPERM", "EACCES", "EBUSY"]) {
  test(`Windows: ${code} while the previous holder deletes the lock is waited out`, () => lockDirectory(async (directory) => {
    let opens = 0;
    const result = await withMutationLock(directory, async () => "held", {
      platform: "win32",
      open: async (...args) => {
        opens += 1;
        if (opens <= 3) throw refusal(code, args[0]);
        return open(...args);
      },
    });
    assert.equal(result, "held");
    assert.equal(opens, 4);
  }));

  test(`Windows: a lasting ${code} fails with that error within the wait`, () => lockDirectory(async (directory) => {
    let opens = 0;
    let ran = false;
    const startedAt = performance.now();
    await assert.rejects(withMutationLock(directory, async () => { ran = true; }, {
      platform: "win32",
      waitMs: 100,
      // The cap ends a lock that never gives up, so this test reports it instead of hanging.
      open: async (...args) => {
        opens += 1;
        if (performance.now() - startedAt > 5_000) throw new Error("the lock is still trying after its deadline");
        throw refusal(code, args[0]);
      },
    }), { code });
    assert.equal(ran, false);
    assert.ok(opens > 1, "the refusal is tried again before it is reported");
  }));

  test(`POSIX: ${code} is thrown at once`, () => lockDirectory(async (directory) => {
    let opens = 0;
    await assert.rejects(withMutationLock(directory, async () => undefined, {
      platform: "darwin",
      open: async (...args) => { opens += 1; throw refusal(code, args[0]); },
    }), { code });
    assert.equal(opens, 1);
  }));
}

test("Windows: a lock that stays held is reported as held, not entered", () => lockDirectory(async (directory, lock) => {
  await writeFile(lock, JSON.stringify({ pid: process.pid }));
  let opens = 0;
  await assert.rejects(withMutationLock(directory, async () => assert.fail("entered a held lock"), {
    platform: "win32",
    waitMs: 100,
    open: async (...args) => {
      opens += 1;
      if (opens === 1) throw refusal("EPERM", args[0]);
      return open(...args);
    },
  }), WorkspaceFenceError);
}));

test("Windows: an error of the operation itself is not a busy lock", () => lockDirectory(async (directory, lock) => {
  let runs = 0;
  await assert.rejects(withMutationLock(directory, async () => { runs += 1; throw refusal("EPERM", "record.json"); }, { platform: "win32" }), { code: "EPERM" });
  assert.equal(runs, 1);
  await assert.rejects(readFile(lock), { code: "ENOENT" });
}));

test("Windows: a lock whose owner has not written its pid yet is not taken", () => lockDirectory(async (directory, lock) => {
  const owner = await open(lock, "wx", 0o600);
  let ownerHolds = true;
  const contender = withMutationLock(directory, async () => ownerHolds, { platform: "win32" });
  await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  await owner.writeFile(JSON.stringify({ pid: process.pid }));
  await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  ownerHolds = false;
  await owner.close();
  await rm(lock, { force: true });
  assert.equal(await contender, false, "the contender entered while the owner held the lock");
}));

test("Windows: a lock left empty by a crash is recovered", () => lockDirectory(async (directory, lock) => {
  await writeFile(lock, "");
  assert.equal(await withMutationLock(directory, async () => "held", { platform: "win32" }), "held");
}));

// The files are real, so on a Windows host the refusals are the system's own as well.
test("Windows: contenders that meet refusals never hold the lock together", () => lockDirectory(async (directory) => {
  let inside = 0;
  let most = 0;
  let entered = 0;
  let opens = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let round = 0; round < 10; round += 1) {
      await withMutationLock(directory, async () => {
        inside += 1;
        entered += 1;
        most = Math.max(most, inside);
        await new Promise((resolveWait) => setTimeout(resolveWait, 1));
        inside -= 1;
      }, {
        platform: "win32",
        waitMs: 60_000,
        open: async (...args) => {
          opens += 1;
          if (opens % 3 === 0) throw refusal("EPERM", args[0]);
          return open(...args);
        },
      });
    }
  }));
  assert.equal(entered, 80);
  assert.equal(most, 1);
}));
