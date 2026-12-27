import "./isolated-home.js";
import assert from "node:assert/strict";
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OpenModelProviderAdapter } from "#provider-runtime/agents/open-model-provider-adapter.js";
import {
  seedOpenCodeConfigHome,
  shieldOwnerInstructions,
} from "#provider-runtime/agents/opencode-launch-contract.js";
import { OPENCODE_RUNTIME_VERSION } from "#provider-runtime/agents/opencode-runtime.js";
import { writePrivateFileAtomically } from "../../../../shared/owner-private-fs.mjs";
import {
  LAUNCH_BUDGET_MS,
  createHarness,
  spawnRequest,
  spawnAdapter,
} from "./open-model-provider-adapter.fixture.js";

test("Open Model still launches when the runtime config directory cannot be seeded", async (t) => {
  const harness = createHarness();
  const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-opencode-unseedable-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const directory = join(runtimeRoot, "work-attempt-open-model-1", "config", "opencode");
  await mkdir(directory, { recursive: true });
  // A regular file where OpenCode expects a directory defeats the seed.
  await writeFile(join(directory, "node_modules"), "");
  const adapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });

  const handle = await adapter.spawn(spawnRequest());

  assert.equal(handle.providerContinuationId, "session-open-model-1");
  assert.equal(harness.launches.length, 1);
  assert.equal((await lstat(join(directory, "AGENTS.md"))).size, 0,
    "a failed seed does not skip the instruction shield");
});

test("Open Model launches without loading the owner's external Claude and agent skills", async (t) => {
  const previous = process.env.OPENCODE_DISABLE_EXTERNAL_SKILLS;
  process.env.OPENCODE_DISABLE_EXTERNAL_SKILLS = "0";
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCODE_DISABLE_EXTERNAL_SKILLS;
    else process.env.OPENCODE_DISABLE_EXTERNAL_SKILLS = previous;
  });
  const { harness, runtimeRoot } = await spawnAdapter();
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  assert.equal(harness.launches[0]?.env.OPENCODE_DISABLE_EXTERNAL_SKILLS, "1",
    "the runtime always launches with external skills disabled; the owner's value is not inherited");
});

test("Open Model keeps OpenCode's project search inside a room's scratch workspace", async (t) => {
  const previous = process.env.OPENCODE_DISABLE_PROJECT_CONFIG;
  process.env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCODE_DISABLE_PROJECT_CONFIG;
    else process.env.OPENCODE_DISABLE_PROJECT_CONFIG = previous;
  });
  const scratch = await spawnAdapter({ workspaceKind: "room_scratch" });
  t.after(() => rm(scratch.runtimeRoot, { recursive: true, force: true }));
  assert.equal(scratch.harness.launches[0]?.env.OPENCODE_DISABLE_PROJECT_CONFIG, "1",
    "a scratch workspace has no repository root to stop the search at");

  // A repository's own AGENTS.md, CLAUDE.md and OpenCode configuration must
  // keep loading, whatever the owner's environment says.
  const worktree = await spawnAdapter({ workspaceKind: "git_worktree" });
  t.after(() => rm(worktree.runtimeRoot, { recursive: true, force: true }));
  assert.equal(worktree.harness.launches[0]?.env.OPENCODE_DISABLE_PROJECT_CONFIG, undefined);
});

test("Open Model reports, and does not fail on, a scratch workspace whose Git OpenCode cannot run", async (t) => {
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
  const working = await spawnAdapter({ workspaceKind: "room_scratch" });
  t.after(() => rm(working.runtimeRoot, { recursive: true, force: true }));
  const probe = working.harness.gitProbes[0]!;
  const launched = working.harness.launches[0]!;
  assert.equal(working.harness.gitProbes.length, 1);
  assert.equal(probe.workspace, launched.cwd, "the check runs in the workspace OpenCode opens");
  // The launch's own environment, not the daemon's: its config home is private to the runtime.
  assert.equal(probe.environment.XDG_CONFIG_HOME, launched.env.XDG_CONFIG_HOME);
  assert.notEqual(probe.environment.XDG_CONFIG_HOME, process.env.XDG_CONFIG_HOME);
  assert.equal(probe.environment.PATH, launched.env.PATH);
  assert.equal(working.handle.launchNotices?.length ?? 0, 0);
  assert.equal(warnings.length, 0);

  const harness = createHarness();
  harness.gitProblem = "the Xcode command line tools are not installed (xcode-select -p failed), so /usr/bin/git cannot run";
  const broken = await spawnAdapter({ workspaceKind: "room_scratch" }, harness);
  t.after(() => rm(broken.runtimeRoot, { recursive: true, force: true }));
  assert.equal(broken.harness.launches.length, 1, "the launch goes ahead");
  assert.deepEqual(broken.handle.launchNotices, [
    "Plugin boundary not in effect: the Xcode command line tools are not installed (xcode-select -p failed), so /usr/bin/git cannot run. OpenCode cannot see this room's workspace repository, so plugins in folders above the workspace can load into it.",
  ]);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.[0], "[open_model_workspace_boundary]");

  // A Git worktree needs no check: its repository is the owner's.
  const worktree = await spawnAdapter({ workspaceKind: "git_worktree" });
  t.after(() => rm(worktree.runtimeRoot, { recursive: true, force: true }));
  assert.equal(worktree.harness.gitProbes.length, 0);
});

test("Open Model does not launch into a workspace whose kind it was not told", async (t) => {
  const harness = createHarness();
  const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-opencode-unknown-workspace-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const adapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });

  await assert.rejects(
    adapter.spawn(spawnRequest({ workspaceKind: undefined })),
    /requires an explicit workspace kind/,
  );
  assert.equal(harness.launches.length, 0, "an unknown workspace is never treated as a repository");
  assert.deepEqual(await readdir(runtimeRoot), [], "nothing is written for a launch that is refused");
});

test("Open Model launches with an empty global instruction file in place of the owner's", async (t) => {
  const { harness, runtimeRoot } = await spawnAdapter();
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const configHome = join(runtimeRoot, "work-attempt-open-model-1", "config");
  assert.equal(harness.launches[0]?.env.XDG_CONFIG_HOME, configHome);
  // OpenCode reads <config>/opencode/AGENTS.md before ~/.claude/CLAUDE.md and
  // stops at the first that exists. An empty one adds nothing to the prompt.
  const shield = await lstat(join(configHome, "opencode", "AGENTS.md"));
  assert.equal(shield.isFile(), true);
  assert.equal(shield.size, 0);
  assert.equal(harness.launches[0]?.env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT, undefined,
    "a project's CLAUDE.md stays usable, which this flag would also drop");
});

test("Open Model does not launch a runtime whose instruction shield cannot be written", async (t) => {
  const harness = createHarness();
  const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-opencode-shield-blocked-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  // A file where the config directory belongs makes every write below it fail.
  await mkdir(join(runtimeRoot, "work-attempt-open-model-1"), { recursive: true });
  await writeFile(join(runtimeRoot, "work-attempt-open-model-1", "config"), "not a directory");
  const adapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });

  await assert.rejects(adapter.spawn(spawnRequest()), /ENOTDIR|EEXIST/);
  assert.equal(harness.launches.length, 0, "the owner's instructions must not reach a launched runtime");
});

test("Open Model does not launch a runtime whose instruction shield is refused by the file system", async (t) => {
  if (process.getuid?.() === 0 || process.platform === "win32") {
    t.skip("directory permissions do not refuse a write here");
    return;
  }
  const harness = createHarness();
  const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-opencode-shield-readonly-"));
  const directory = join(runtimeRoot, "work-attempt-open-model-1", "config", "opencode");
  await mkdir(directory, { recursive: true });
  // The directory is there and can be read, so only the write itself fails.
  await chmod(directory, 0o500);
  t.after(async () => {
    await chmod(directory, 0o700);
    await rm(runtimeRoot, { recursive: true, force: true });
  });
  const adapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });

  await assert.rejects(adapter.spawn(spawnRequest()), /EACCES.*AGENTS\.md/);
  assert.equal(harness.launches.length, 0);
});

test("Open Model gives an already running runtime the instruction shield when it reattaches", async (t) => {
  const { handle, harness, runtimeRoot } = await spawnAdapter();
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  assert.ok(handle.providerContinuationId);
  // As left by a desktop version from before the shield existed.
  const shield = join(runtimeRoot, "work-attempt-open-model-1", "config", "opencode", "AGENTS.md");
  await rm(shield);
  const replacement = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });

  const attached = await replacement.attach({
    workAttemptId: handle.workAttemptId,
    providerContinuationId: handle.providerContinuationId,
    providerConnection: handle.providerConnection,
  });

  assert.ok(attached && !("state" in attached));
  assert.equal((await lstat(shield)).size, 0);
  assert.equal(harness.launches.length, 1);
});

test("Open Model reattaching through a sidecar outside its runtime directory writes nothing there", async (t) => {
  const { handle, harness, runtimeRoot } = await spawnAdapter();
  const foreign = await mkdtemp(join(tmpdir(), "letagents-opencode-shield-foreign-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  t.after(() => rm(foreign, { recursive: true, force: true }));
  const connection = handle.providerConnection;
  assert.ok(connection?.kind === "opencode_server");
  assert.ok(handle.providerContinuationId);
  const foreignAuthPath = join(foreign, "server-auth.json");
  // A password sidecar is read only while it is private (on Windows, its own DACL).
  await writePrivateFileAtomically(foreignAuthPath, await readFile(connection.serverAuthPath, "utf8"));
  const kept = join(foreign, "config", "opencode", "AGENTS.md", "nested", "keep.txt");
  await mkdir(join(kept, ".."), { recursive: true });
  await writeFile(kept, "not ours");
  const replacement = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });

  const attached = await replacement.attach({
    workAttemptId: handle.workAttemptId,
    providerContinuationId: handle.providerContinuationId,
    providerConnection: { ...connection, serverAuthPath: foreignAuthPath },
  });

  assert.ok(attached && !("state" in attached));
  assert.equal(await readFile(kept, "utf8"), "not ours");
});

test("Open Model still reattaches to a running runtime that cannot take the instruction shield", async (t) => {
  const { handle, harness, runtimeRoot } = await spawnAdapter();
  assert.ok(handle.providerContinuationId);
  const config = join(runtimeRoot, "work-attempt-open-model-1", "config");
  await rm(config, { recursive: true, force: true });
  await writeFile(config, "not a directory");
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const replacement = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });

  const attached = await replacement.attach({
    workAttemptId: handle.workAttemptId,
    providerContinuationId: handle.providerContinuationId,
    providerConnection: handle.providerConnection,
  });

  assert.ok(attached && !("state" in attached), "a working agent is not taken away");
});

test("Open Model instruction shield empties whatever was at its path", async (t) => {
  const configHome = await mkdtemp(join(tmpdir(), "letagents-opencode-shield-"));
  t.after(() => rm(configHome, { recursive: true, force: true }));
  const target = join(configHome, "opencode", "AGENTS.md");

  await shieldOwnerInstructions(configHome);
  await shieldOwnerInstructions(configHome);
  assert.equal(await readFile(target, "utf8"), "");

  await writeFile(target, "Always answer in French.\n");
  await shieldOwnerInstructions(configHome);
  assert.equal(await readFile(target, "utf8"), "");

  await rm(target);
  await mkdir(join(target, "nested"), { recursive: true });
  await shieldOwnerInstructions(configHome);
  assert.equal((await lstat(target)).isFile(), true);
  assert.equal(await readFile(target, "utf8"), "");
});

test("Open Model instruction shield replaces a link without writing through it", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "letagents-opencode-shield-link-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configHome = join(root, "config");
  const ownerFile = join(root, "owner-CLAUDE.md");
  const ownerInstructions = "Always answer in French.\n";
  await writeFile(ownerFile, ownerInstructions);
  await mkdir(join(configHome, "opencode"), { recursive: true });
  const target = join(configHome, "opencode", "AGENTS.md");
  await symlink(ownerFile, target);

  await shieldOwnerInstructions(configHome);

  const shield = await lstat(target);
  assert.equal(shield.isSymbolicLink(), false);
  assert.equal(shield.isFile(), true);
  assert.equal(shield.size, 0);
  assert.equal(await readFile(ownerFile, "utf8"), ownerInstructions, "the owner's file is left as it was");

  // An empty file reached through a link is still the owner's file.
  await rm(target);
  await writeFile(ownerFile, "");
  await symlink(ownerFile, target);
  await shieldOwnerInstructions(configHome);
  assert.equal((await lstat(target)).isSymbolicLink(), false);

  // So is an empty file that has a second name.
  await rm(target);
  await link(ownerFile, target);
  await shieldOwnerInstructions(configHome);
  await writeFile(ownerFile, ownerInstructions);
  assert.equal(await readFile(target, "utf8"), "");
  assert.deepEqual(await readdir(join(configHome, "opencode")), ["AGENTS.md"]);
});

test("Open Model instruction shield survives concurrent launches of one runtime", async (t) => {
  const configHome = await mkdtemp(join(tmpdir(), "letagents-opencode-shield-race-"));
  t.after(() => rm(configHome, { recursive: true, force: true }));
  const target = join(configHome, "opencode", "AGENTS.md");
  await mkdir(join(configHome, "opencode"), { recursive: true });
  await writeFile(target, "Always answer in French.\n");

  await Promise.all(Array.from({ length: 16 }, () => shieldOwnerInstructions(configHome)));

  assert.equal(await readFile(target, "utf8"), "");
  assert.deepEqual(await readdir(join(configHome, "opencode")), ["AGENTS.md"]);
});

test("Open Model seeds a fresh runtime so OpenCode has no plugin SDK to install", async (t) => {
  const { harness, runtimeRoot } = await spawnAdapter();
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const configHome = join(runtimeRoot, "work-attempt-open-model-1", "config");
  assert.equal(harness.launches[0]?.env.XDG_CONFIG_HOME, configHome);

  const directory = join(configHome, "opencode");
  const dependencies = { "@opencode-ai/plugin": OPENCODE_RUNTIME_VERSION };
  assert.deepEqual(await readdir(join(directory, "node_modules")), []);
  assert.deepEqual(
    JSON.parse(await readFile(join(directory, "package.json"), "utf8")),
    { dependencies },
  );
  // OpenCode skips its install only when the lockfile's root entry already
  // names every declared dependency.
  assert.deepEqual(
    JSON.parse(await readFile(join(directory, "package-lock.json"), "utf8")).packages[""],
    { dependencies },
  );
});

test("Open Model config seeding preserves a directory OpenCode already provisioned", async (t) => {
  const configHome = await mkdtemp(join(tmpdir(), "letagents-opencode-seed-"));
  t.after(() => rm(configHome, { recursive: true, force: true }));
  const directory = join(configHome, "opencode");
  await mkdir(join(directory, "node_modules", "@opencode-ai"), { recursive: true });
  const provisioned = '{"dependencies":{"@opencode-ai/plugin":"1.18.9"}}';
  await writeFile(join(directory, "package.json"), provisioned);

  await seedOpenCodeConfigHome(configHome, OPENCODE_RUNTIME_VERSION);
  await seedOpenCodeConfigHome(configHome, OPENCODE_RUNTIME_VERSION);

  assert.equal(await readFile(join(directory, "package.json"), "utf8"), provisioned);
  assert.deepEqual(await readdir(join(directory, "node_modules")), ["@opencode-ai"]);
  assert.ok(JSON.parse(await readFile(join(directory, "package-lock.json"), "utf8")).packages[""]);
  assert.deepEqual(
    (await readdir(directory)).sort(),
    ["node_modules", "package-lock.json", "package.json"],
    "seeding leaves no staging files behind, including for a file that already existed",
  );
});

test("Open Model config seeding never publishes a file whose write was cut short", async (t) => {
  const configHome = await mkdtemp(join(tmpdir(), "letagents-opencode-seed-partial-"));
  t.after(() => rm(configHome, { recursive: true, force: true }));
  const directory = join(configHome, "opencode");
  let writes = 0;

  await assert.rejects(seedOpenCodeConfigHome(configHome, OPENCODE_RUNTIME_VERSION, {
    mkdir,
    link,
    unlink,
    // The disk fills halfway through the first file.
    writeFile: (async (path: string, content: string, options: { flag?: string }) => {
      writes += 1;
      await writeFile(path, content.slice(0, Math.floor(content.length / 2)), options);
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    }) as typeof writeFile,
  }), /no space left/);

  assert.equal(writes, 1);
  assert.deepEqual(
    await readdir(directory),
    ["node_modules"],
    "neither a truncated target nor its staging file is left for a later launch to preserve",
  );

  await seedOpenCodeConfigHome(configHome, OPENCODE_RUNTIME_VERSION);
  assert.deepEqual(
    JSON.parse(await readFile(join(directory, "package.json"), "utf8")),
    { dependencies: { "@opencode-ai/plugin": OPENCODE_RUNTIME_VERSION } },
    "the next launch seeds the directory normally",
  );
});

test("Open Model config seeding writes directly where hard links are unsupported", async (t) => {
  const configHome = await mkdtemp(join(tmpdir(), "letagents-opencode-seed-nolink-"));
  t.after(() => rm(configHome, { recursive: true, force: true }));
  const directory = join(configHome, "opencode");
  await mkdir(directory, { recursive: true });
  const provisioned = '{"dependencies":{"@opencode-ai/plugin":"1.18.9"}}';
  await writeFile(join(directory, "package.json"), provisioned);

  await seedOpenCodeConfigHome(configHome, OPENCODE_RUNTIME_VERSION, {
    mkdir,
    writeFile,
    unlink,
    link: (async () => {
      throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });
    }) as typeof link,
  });

  assert.deepEqual(
    (await readdir(directory)).sort(),
    ["node_modules", "package-lock.json", "package.json"],
  );
  assert.equal(
    await readFile(join(directory, "package.json"), "utf8"),
    provisioned,
    "the direct write still refuses to replace an existing file",
  );
  assert.deepEqual(
    JSON.parse(await readFile(join(directory, "package-lock.json"), "utf8")).packages[""],
    { dependencies: { "@opencode-ai/plugin": OPENCODE_RUNTIME_VERSION } },
  );
});

test("Open Model config seeding survives concurrent seeds of one directory", async (t) => {
  const configHome = await mkdtemp(join(tmpdir(), "letagents-opencode-seed-race-"));
  t.after(() => rm(configHome, { recursive: true, force: true }));

  await Promise.all(Array.from({ length: 16 }, () =>
    seedOpenCodeConfigHome(configHome, OPENCODE_RUNTIME_VERSION)));

  const directory = join(configHome, "opencode");
  assert.deepEqual(
    (await readdir(directory)).sort(),
    ["node_modules", "package-lock.json", "package.json"],
  );
  assert.deepEqual(
    JSON.parse(await readFile(join(directory, "package.json"), "utf8")),
    { dependencies: { "@opencode-ai/plugin": OPENCODE_RUNTIME_VERSION } },
  );
});
