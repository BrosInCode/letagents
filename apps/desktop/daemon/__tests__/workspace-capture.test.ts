import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { WorkspaceCapture } from "../workspace-capture.js";
import { releaseWorkspaceTree } from "../../../../shared/workspace-turn-capture.mjs";

async function fixture(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "isolated-workspace-capture-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: path, encoding: "utf8" }).trim();
  git("init", "-q"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.com");
  await writeFile(join(path, "file"), "before\n"); git("add", "."); git("commit", "-qm", "base");
  const capture = new WorkspaceCapture();
  t.after(async () => { capture.close(); await rm(path, { recursive: true, force: true }); });
  return { path, git, capture, head: git("rev-parse", "HEAD") };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const refs = (f: Fixture) => f.git("for-each-ref", "--format=%(refname)", "refs/letagents/workspace-review").split("\n").filter(Boolean);
/** A turn that moved HEAD, so its settlement needs the remote's answer, which comes only when the test gives it. */
async function waitingTurn(f: Fixture, identity: string) {
  const baseline = await f.capture.begin(f.path, identity);
  assert.ok(baseline);
  await writeFile(join(f.path, "file"), "settled\n"); f.git("commit", "-qam", "the turn's commit");
  let answer!: (tips: null) => void;
  const tips = new Promise<null>(resolve => { answer = resolve; });
  const turn = { answer, finished: false, settled: undefined as unknown as ReturnType<WorkspaceCapture["settle"]> };
  turn.settled = f.capture.settle(f.path, f.head, baseline, identity, f.head, tips).finally(() => { turn.finished = true; });
  turn.settled.catch(() => {});
  // The settled retention ref proves that the bytes were captured while the question is open.
  for (let count = 0; refs(f).length < 2; count++) {
    assert.ok(count < 1_000, "settled snapshot should not wait for remote tips");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return turn;
}

test("settled bytes are pinned before a delayed remote answer, and the wait does not hold another agent's captures", { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  const other = await fixture(t);
  const turn = await waitingTurn(f, "turn");
  // Later edits and commits are excluded.
  await writeFile(join(f.path, "file"), "later unrelated edit\n"); f.git("commit", "-qam", "later");
  // The queue is one for all agents. This remote stays silent until the end of the test.
  const started = await f.capture.begin(other.path, "another agent");
  assert.ok(started, "another agent's turn starts");
  await writeFile(join(other.path, "file"), "other work\n");
  const others = await f.capture.settle(other.path, other.head, started, "another agent", other.head, new Promise<null>(() => {}));
  assert.match(others.review.contribution.patch, /\+other work/, "a turn that did not move HEAD settles without any answer");
  assert.equal(turn.finished, false, "the settled turn still waits for its answer");
  // The queue is bounded, and a full queue delays the waiting comparison but never refuses it.
  const queued = Array.from({ length: 8 }, (_, i) => f.capture.begin(f.path, `queued-${i}`));
  await assert.rejects(f.capture.begin(f.path, "overflow"), /unavailable/);
  turn.answer(null);
  const pair = await turn.settled;
  assert.equal(pair.contribution.changes.state, "ready");
  assert.match(pair.review.contribution.patch, /\+settled/);
  assert.doesNotMatch(pair.review.contribution.patch, /later unrelated/);
  assert.ok((await Promise.all(queued)).every(Boolean));
  await releaseWorkspaceTree(f.path, "turn");
  await releaseWorkspaceTree(other.path, "another agent");
  for (let i = 0; i < 8; i++) await releaseWorkspaceTree(f.path, `queued-${i}`);
  assert.deepEqual([...refs(f), ...refs(other)], []);
});

test("unavailable workspace is never reported as no change and does not poison the capture lane", async t => {
  const f = await fixture(t);
  assert.equal(await f.capture.begin(join(f.path, "missing"), "missing"), null);
  const pair = await f.capture.settle(join(f.path, "missing"), f.head, null, "missing");
  assert.equal(pair.workspace.state, "unavailable");
  assert.equal(pair.contribution.changes.state, "unavailable");
  assert.ok(await f.capture.begin(f.path, "next"));
  await releaseWorkspaceTree(f.path, "next");
  f.capture.close();
  await assert.rejects(f.capture.begin(f.path, "after-close"), /unavailable/);
});

test("queue expiry and close never abandon active Git cleanup or start a queued capture", async t => {
  const f = await fixture(t);
  const active = f.capture.begin(f.path, "active");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const expired = assert.rejects(f.capture.begin(f.path, "expired"), /queue is busy/);
  t.mock.timers.tick(30_001);
  await expired;
  const closed = assert.rejects(f.capture.begin(f.path, "closed"), /closed or expired/);
  f.capture.close();
  t.mock.timers.reset();
  assert.ok(await active, "neither the queue timeout nor close cuts off a started capture");
  await closed;
  assert.deepEqual(refs(f), [], "active refs are cleaned and neither queued job ever captures a tree");
});

test("a wait for a remote leaves nothing behind when it ends, by an answer or by close", { timeout: 60_000 }, async t => {
  // What the capture holds for its open waits. An entry that stayed would keep that turn's answer in memory.
  const open = (f: Fixture) => (f.capture as unknown as { openWaits: Set<unknown> }).openWaits.size;
  const waiting = async (f: Fixture) => {
    for (let count = 0; open(f) === 0; count++) {
      assert.ok(count < 1_000, "the settled turn should wait for its answer");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(open(f), 1);
  };
  const answered = await fixture(t), closed = await fixture(t);
  const first = await waitingTurn(answered, "answered");
  await waiting(answered);
  first.answer(null);
  assert.equal((await first.settled).contribution.changes.state, "ready");
  assert.equal(open(answered), 0);
  const second = await waitingTurn(closed, "closed");
  await waiting(closed);
  closed.capture.close();
  assert.equal(open(closed), 0);
  await assert.rejects(second.settled, /unavailable/);
});

test("close ends the wait for a silent remote and releases what the turn had pinned", { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  const turn = await waitingTurn(f, "waiting");
  f.capture.close();
  await assert.rejects(turn.settled, /unavailable/);
  assert.deepEqual(refs(f), []);
});
