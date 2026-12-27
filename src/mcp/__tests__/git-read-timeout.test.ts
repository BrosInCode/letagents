import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const tempDir = mkdtempSync(join(tmpdir(), "letagents-git-read-timeout-"));
const statePath = join(tempDir, "state.json");
process.env.LETAGENTS_API_URL = "http://127.0.0.1:39999";
process.env.LETAGENTS_STATE_PATH = statePath;
process.env.LETAGENTS_CHAT_STORAGE = "local";
process.env.LETAGENTS_LOCAL_CHAT_DB = join(tempDir, "local-chat.sqlite");
process.env.LETAGENTS_CHAT_STORAGE_SETTINGS_PATH = join(tempDir, "storage.json");
delete process.env.LETAGENTS_TOKEN;
delete process.env.LETAGENTS_AGENT_OWNER_LABEL;

const { CommandTimeoutError } = await import("../command-output.js");
const { readCommandOutput } = await import("../server/runtime/identity/config.js");
const { ensureAgentIdentity, getCurrentAgentIdentity } = await import("../server/runtime/identity.js");
const { ensureLocalWorkerAgentSession } = await import("../server/runtime/agent-sessions.js");
const { registerMcpWorker, runMcpWorkerCall } = await import("../server/runtime/worker-handles.js");
const { resolveGitRoot } = await import("../server/repo-context.js");
const { registerRepoInitializationTool } = await import("../server/tools/rooms/repo-initialization-tool.js");
const { readLocalState } = await import("../local-state.js");

const realExecSync = childProcess.execSync;

/** The error Node's execSync throws at its time limit; the real-process tests below hold it to that shape. */
function timedOut(status: number | null, stdout: string): Error {
  return Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT", status, stdout, stderr: "" });
}

/** Answers every `execSync` git read with `answer` while `run` runs. */
async function withGit<T>(answer: (command: string) => string, run: () => Promise<T>): Promise<T> {
  childProcess.execSync = ((command: string) => answer(command)) as typeof childProcess.execSync;
  syncBuiltinESMExports();
  try {
    return await run();
  } finally {
    childProcess.execSync = realExecSync;
    syncBuiltinESMExports();
  }
}
const named = (command: string) => command.includes("user.name") ? "Git Person\n" : "person@example.invalid\n";
const unanswered = () => { throw timedOut(null, ""); };
const heldPipe = (command: string) => { throw timedOut(0, named(command)); };

test.after(() => {
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch (error) {
    // Windows keeps the open local chat database locked until this process exits
    // (EBUSY); the runner's temp directory is cleaned up with the job.
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
  }
});

test("a finished command's output is returned while another process still holds its pipe", () => {
  const script = join(tempDir, "command.cjs");
  const pidFile = join(tempDir, "holder.pid");
  // The holder outlives the 15-second read; the test ends it, or it ends by itself.
  writeFileSync(script, `
    const holder = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      cwd: require("node:os").tmpdir(), detached: true, stdio: ["ignore", "inherit", "ignore"], windowsHide: true,
    });
    require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(holder.pid));
    holder.unref();
    require("node:fs").writeSync(1, "the answer\\n");
  `);
  try {
    assert.equal(readCommandOutput(`"${process.execPath}" "${script}"`, tempDir, 15_000), "the answer");
    assert.doesNotThrow(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0), "the pipe was still held");
  } finally {
    try { process.kill(Number(readFileSync(pidFile, "utf8"))); } catch { /* never started */ }
  }
});

test("a command that does not finish is a timeout; one that fails has no value", () => {
  const script = join(tempDir, "endless.cjs");
  // On Windows only the shell is ended: the program lives on for a while, so it must not run in the temporary folder.
  writeFileSync(script, "setTimeout(() => {}, 20000);");
  assert.throws(() => readCommandOutput(`"${process.execPath}" "${script}"`, tmpdir(), 200), CommandTimeoutError);
  writeFileSync(script, "process.exit(1);");
  assert.equal(readCommandOutput(`"${process.execPath}" "${script}"`, tempDir, 60_000), null);
});

test("a command that failed while its pipe was held has no value either", async () => {
  await withGit(() => { throw timedOut(1, ""); }, async () => assert.equal(readCommandOutput("git config"), null));
});

test("a command that ended at the limit with nothing read is a timeout, not an empty answer", async () => {
  await withGit(() => { throw timedOut(0, ""); }, async () => {
    assert.throws(() => readCommandOutput("git config"), CommandTimeoutError);
  });
});

test("a git that does not answer saves no worker, and the next try finds the right owner and the same worker", async () => {
  const input = { roomId: "room_local", registrationKey: "chat-key", displayName: "Tester" };

  await withGit(unanswered, async () => {
    await assert.rejects(registerMcpWorker(input), /Git did not answer in time.*Try again.*start_device_auth.*LETAGENTS_AGENT_OWNER_LABEL/);
    await assert.rejects(ensureAgentIdentity(), /Try again/);
    await assert.rejects(ensureLocalWorkerAgentSession("room_local"), /Try again/);
    const passing = await ensureAgentIdentity({ allowUnconfirmed: true });
    assert.ok(passing.owner_label, "a read-only use still has a name to show");
  });
  const untouched = readLocalState();
  assert.equal(untouched.mcp_workers, undefined);
  assert.equal(untouched.agent_sessions, undefined);
  assert.equal(untouched.agent_identity, undefined);
  assert.equal(getCurrentAgentIdentity(), null, "nor is it kept in memory");

  const { worker } = await withGit(named, () => registerMcpWorker(input));
  assert.match(worker.scope, /\nlocal:git-person$/);
  assert.equal((await withGit(named, () => ensureAgentIdentity())).owner_label, "Git Person");

  // The same worker while git is silent: a call to try again, never "Unknown worker_id".
  await withGit(unanswered, async () => {
    await assert.rejects(runMcpWorkerCall(worker.worker_id, "room_local", () => "ran"), /Try again/);
    assert.equal((await ensureAgentIdentity({ allowUnconfirmed: true })).owner_label, "Git Person", "the saved identity");
  });
  // Git finished and only its pipe was held: nothing is different for the caller.
  assert.equal(await withGit(heldPipe, () => runMcpWorkerCall(worker.worker_id, "room_local", () => "ran")), "ran");
  assert.equal((await withGit(heldPipe, () => registerMcpWorker(input))).worker.worker_id, worker.worker_id);
  assert.equal(Object.keys(readLocalState().mcp_workers ?? {}).length, 1);
});

test("a git that does not answer is not read as being outside a repository", async () => {
  type Handler = (input: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
  let initialize: Handler | undefined;
  registerRepoInitializationTool({
    tool: (_name: string, _description: string, _schema: unknown, handler: Handler) => { initialize = handler; },
  } as unknown as Parameters<typeof registerRepoInitializationTool>[0]);

  await withGit(unanswered, async () => {
    assert.throws(() => resolveGitRoot(tempDir), CommandTimeoutError);
    const answer = JSON.parse((await initialize!({ cwd: tempDir, room: "room_local" })).content[0]!.text);
    assert.equal(answer.success, false);
    assert.match(answer.error, /did not answer in time/);
    assert.equal(existsSync(join(tempDir, ".letagents.json")), false);
  });
  const root = realpathSync.native(tempDir);
  await withGit(() => { throw timedOut(0, `${root}\n`); }, async () => assert.equal(resolveGitRoot(tempDir), root));
});
