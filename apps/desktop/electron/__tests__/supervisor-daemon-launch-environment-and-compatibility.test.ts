import { DAEMON_IMPLEMENTATION_VERSION } from "#daemon-contract/index.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import {
  SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
  SUPERVISOR_DAEMON_PROTOCOL_VERSION,
  SupervisorDaemonClient,
  supervisorDaemonSpawnArguments,
  supervisorDaemonSpawnEnvironment,
  supervisorRuntimeEnvironmentFingerprint,
  supervisorCompatibilityFingerprint,
} from "../main/supervisor-daemon.js";
import { loadHostApprovalSigner } from "../main/host-approval-auth.js";
import type { HostApprovalDecision } from "../../shared/host-approvals.js";
import {
  daemonScriptPath,
  daemonClientPath,
  approvalStorage,
  hostApprovalCandidate,
  fixture,
  fakeChild,
  fakeDaemonProcessIdentity,
  startWireDaemon,
  closeServer,
} from "./supervisor-daemon.fixture.js";

const daemonTypesPath = join(dirname(fileURLToPath(import.meta.url)), "../../daemon/types.ts");
const desktopPackagePath = join(dirname(fileURLToPath(import.meta.url)), "../../package.json");

test("desktop and daemon implementation identities stay in lockstep", async () => {
  const daemonTypes = await readFile(daemonTypesPath, "utf8");
  assert.ok(daemonTypes.includes('from "#daemon-contract/index.js"'));
  assert.match(daemonTypes, /\bDAEMON_IMPLEMENTATION_VERSION\b/);
  assert.doesNotMatch(daemonTypes, /DAEMON_IMPLEMENTATION_VERSION\s*=\s*"/);
  assert.equal(SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION, DAEMON_IMPLEMENTATION_VERSION);
});

test("desktop dev daemon uses the exact rebuilt repo MCP and packaged launches ignore inherited overrides", () => {
  const sourceRoot = '/tmp/LetAgents source "quoted"';
  const inherited = {
    LETAGENTS_API_URL: "https://letagents.chat",
    LETAGENTS_DEV_MCP_SERVER_ENTRY: "/tmp/unrelated-cwd/stale-cache/server.js",
    LETAGENTS_MCP_DAEMON_EXECUTOR_ENTRY: "/tmp/untrusted/daemon-tool-executor.js",
    LETAGENTS_MCP_DAEMON_EXECUTOR_TREE_SHA256: "untrusted",
    LETAGENTS_MCP_DAEMON_EXECUTOR_UNSEALED_DEV: "1",
  };

  const packaged = supervisorDaemonSpawnEnvironment(inherited, sourceRoot);
  assert.equal(packaged.LETAGENTS_DEV_MCP_SERVER_ENTRY, undefined, "packaged launch keeps the installed MCP fallback");
  assert.notEqual(packaged.LETAGENTS_MCP_DAEMON_EXECUTOR_ENTRY, inherited.LETAGENTS_MCP_DAEMON_EXECUTOR_ENTRY,
    "packaged launch never trusts a caller-selected daemon executor");
  assert.notEqual(packaged.LETAGENTS_MCP_DAEMON_EXECUTOR_TREE_SHA256, inherited.LETAGENTS_MCP_DAEMON_EXECUTOR_TREE_SHA256,
    "daemon handoff fingerprints the Desktop-sealed runtime tree");
  assert.equal(packaged.LETAGENTS_MCP_DAEMON_EXECUTOR_UNSEALED_DEV, undefined,
    "a caller cannot disable the packaged runtime seal");
  assert.equal(packaged.LETAGENTS_API_URL, inherited.LETAGENTS_API_URL, "unrelated auth/runtime environment is preserved");
  assert.equal(
    packaged.LETAGENTS_SUPERVISOR_RUNTIME_ENVIRONMENT_FINGERPRINT,
    supervisorRuntimeEnvironmentFingerprint(packaged),
    "the daemon carries an opaque proof of the executable-selection environment it inherited",
  );

  const development = supervisorDaemonSpawnEnvironment({
    ...inherited,
    LETAGENTS_DESKTOP_DEV_SERVER_URL: "http://127.0.0.1:5174",
  }, sourceRoot);
  assert.equal(
    development.LETAGENTS_DEV_MCP_SERVER_ENTRY,
    join(sourceRoot, "dist", "mcp", "server.js"),
    "dev launch derives the exact repo build instead of trusting inherited cwd or cache state",
  );
  assert.equal(
    development.LETAGENTS_MCP_DAEMON_EXECUTOR_ENTRY,
    join(sourceRoot, "dist", "mcp", "server", "daemon-tool-executor.js"),
    "dev daemon execution uses the same exact rebuilt MCP runtime",
  );
  assert.equal(development.LETAGENTS_MCP_DAEMON_EXECUTOR_UNSEALED_DEV, "1",
    "only the Desktop-derived development runtime is explicitly unsealed");
  assert.equal(development.ELECTRON_RUN_AS_NODE, "1");
});

test("the daemon starts with SIGUSR1 debugging off and still sees its own entry script", { skip: process.platform === "win32" }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "letagents-daemon-arguments-"));
  try {
    const script = join(directory, "entry.mjs");
    await writeFile(script, "console.log(JSON.stringify({ script: process.argv[1], execArgv: process.execArgv }));\nsetInterval(() => {}, 1000);\n");
    const args = supervisorDaemonSpawnArguments(script);
    assert.equal(args.at(-1), script, "the daemon identity check expects the command to end with the script path");
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    try {
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      const [line] = await new Promise<[Buffer]>((resolve, reject) => {
        child.stdout.once("data", (chunk: Buffer) => resolve([chunk]));
        child.once("exit", (code) => reject(new Error(`the entry exited (${code}) before it started: ${stderr}`)));
      });
      assert.deepEqual(JSON.parse(line.toString()), { script, execArgv: ["--disable-sigusr1"] },
        "daemon/main.ts reads process.argv[1] to decide that it is the entry point");
      child.kill("SIGUSR1");
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(child.exitCode, null, "SIGUSR1 does not stop the daemon");
      assert.doesNotMatch(stderr, /Debugger listening/, "SIGUSR1 opens no debugger");
    } finally {
      child.kill("SIGKILL");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the client's own daemon start puts the Node flags before the daemon script", async (t) => {
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  t.after(() => { if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; });
  const env = await fixture();
  try {
    const report = join(env.root, "started.json");
    const script = join(env.root, "entry.mjs");
    await writeFile(script, [
      "import { writeFileSync } from \"node:fs\";",
      `writeFileSync(${JSON.stringify(report)}, JSON.stringify({ script: process.argv[1], execArgv: process.execArgv }));`,
      "process.exit(0);",
      "",
    ].join("\n"));
    // No spawnDaemon option: this runs the client's default start, as the app does.
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath: script });
    const { spawnDaemon } = client as unknown as { spawnDaemon: (scriptPath: string, cwd: string, env: NodeJS.ProcessEnv) => ChildProcess };
    spawnDaemon(script, env.root, { ...process.env });
    let started: unknown = null;
    for (let attempt = 0; attempt < 400 && started === null; attempt += 1) {
      started = await readFile(report, "utf8").then((text) => JSON.parse(text) as unknown, () => null);
      if (started === null) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.deepEqual(started, { script, execArgv: ["--disable-sigusr1"] },
      "the daemon starts without SIGUSR1 debugging and still sees its script as argv[1]");
  } finally {
    await env.cleanup();
  }
});

test("desktop development watches daemon builds and rejects a stale replacement implementation", async () => {
  const desktopPackage = JSON.parse(await readFile(desktopPackagePath, "utf8")) as { scripts?: Record<string, string> };
  assert.match(desktopPackage.scripts?.dev ?? "", /npm:watch:daemon/);
  assert.match(desktopPackage.scripts?.["watch:daemon"] ?? "", /tsconfig\.daemon\.json --watch/);
  const clientSource = await readFile(daemonClientPath, "utf8");
  const healthCheck = clientSource.slice(
    clientSource.indexOf("private async waitForHealthy"),
    clientSource.indexOf("private captureRetiredDaemon"),
  );
  assert.match(healthCheck, /status\.implementationVersion !== SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION/);
  assert.match(healthCheck, /Rebuild the desktop daemon and try again/);
});

test("ordinary reopen preserves a compatible daemon and pending approval across provider environment changes", async (t) => {
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  t.after(() => { if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; });
  const env = await fixture();
  const signer = await loadHostApprovalSigner(join(env.root, "signing-key.sealed"), approvalStorage());
  const { HostApprovalVerifier } = await import(new URL("../../daemon/host-approval-auth.ts", import.meta.url).href);
  const verifier = new HostApprovalVerifier(7, signer.publicKey);
  const candidate = hostApprovalCandidate();
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 7,
    () => assert.fail("passive reopen cannot hand off a compatible daemon"),
    SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION, 0, false, true, 0, "earlier-provider-environment");
  wire.hostApprovals.challenge = () => verifier.challenge();
  let decisions = 0;
  wire.hostApprovals.request = envelope => {
    const authenticated = verifier.verify(envelope); assert.ok(authenticated);
    if (authenticated.operation === "list") return [candidate];
    decisions += 1;
    assert.deepEqual((authenticated.input as HostApprovalDecision).expected, candidate.reference);
    return "resolved";
  };
  const options = { stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath, loadApprovalSigner: async () => signer,
    inspectDaemonProcess: () => fakeDaemonProcessIdentity(),
    spawnDaemon: () => { assert.fail("provider environment drift cannot spawn a replacement"); } };
  try {
    const first = new SupervisorDaemonClient(options);
    const before = await first.ensureRunning();
    assert.equal((await first.listHostApprovals("room_1")).approvals[0]?.status, "pending");
    const reopened = new SupervisorDaemonClient(options);
    const after = await reopened.ensureRunning();
    assert.equal(after.pid, before.pid);
    assert.equal(after.generation, before.generation);
    assert.equal(await reopened.isRuntimeEnvironmentCurrent(), false, "setup must report the retained older environment");
    const approval = (await reopened.listHostApprovals("room_1")).approvals[0]!;
    assert.equal(approval.status, "pending");
    await reopened.decideHostApproval({ id: approval.id, decision: "allow_once" });
    assert.equal(decisions, 1);
    assert.ok(wire.requests.every(request => request.method !== "daemon.prepare_handoff"));
  } finally { await closeServer(wire.server, env.socketPath); await env.cleanup(); }
});

test("compatibility distinguishes storage and sealed runtime identity from provider resolution", () => {
  const base = supervisorDaemonSpawnEnvironment();
  const expected = supervisorCompatibilityFingerprint(base);
  for (const key of ["PATH", "CODEX_INSTALL_DIR", "LETAGENTS_CODEX_BIN", "LETAGENTS_CLAUDE_BIN", "LETAGENTS_CLAUDE_CODE_BIN", "LETAGENTS_CURSOR_AGENT_BIN", "LETAGENTS_OPENCODE_BIN"]) {
    const changed = { ...base, [key]: "changed" };
    assert.equal(supervisorCompatibilityFingerprint(changed), expected, key);
    assert.notEqual(supervisorRuntimeEnvironmentFingerprint(changed), supervisorRuntimeEnvironmentFingerprint(base), key);
  }
  for (const key of ["HOME", "LETAGENTS_API_URL", "LETAGENTS_STATE_PATH", "LETAGENTS_LOCAL_CHAT_DB", "LETAGENTS_LOCAL_FILES_DIR", "LETAGENTS_LOCAL_PROFILE_PATH", "LETAGENTS_CHAT_STORAGE_SETTINGS_PATH", "LETAGENTS_MCP_DAEMON_EXECUTOR_ENTRY", "LETAGENTS_MCP_DAEMON_EXECUTOR_TREE_SHA256", "LETAGENTS_MCP_DAEMON_EXECUTOR_UNSEALED_DEV"]) {
    assert.notEqual(supervisorCompatibilityFingerprint({ ...base, [key]: "changed" }), expected, key);
  }
  const defaults = { HOME: "/users/test" };
  // The default paths are built with the platform's separator, so the explicit ones are too.
  const underHome = (name: string) => join(defaults.HOME, ".letagents", name);
  const explicit = {
    ...defaults,
    LETAGENTS_API_URL: " https://letagents.chat ",
    LETAGENTS_STATE_PATH: underHome("mcp-state.json"),
    LETAGENTS_LOCAL_CHAT_DB: underHome("local-chat.sqlite"),
    LETAGENTS_LOCAL_FILES_DIR: underHome("local-files"),
    LETAGENTS_LOCAL_PROFILE_PATH: underHome("local-profile.json"),
    LETAGENTS_CHAT_STORAGE_SETTINGS_PATH: underHome("chat-storage.json"),
  };
  assert.equal(supervisorCompatibilityFingerprint(defaults), supervisorCompatibilityFingerprint(explicit));
  assert.equal(supervisorRuntimeEnvironmentFingerprint(defaults), supervisorRuntimeEnvironmentFingerprint(explicit));
  assert.notEqual(supervisorCompatibilityFingerprint(explicit),
    supervisorCompatibilityFingerprint({ ...explicit, LETAGENTS_STATE_PATH: ` ${explicit.LETAGENTS_STATE_PATH} ` }),
    "MCP reads a nonempty state path verbatim; whitespace is a different state identity");
});

test("explicit environment refresh is idempotent when the service already has the current environment", async (t) => {
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  t.after(() => { if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON; else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous; });
  const env = await fixture();
  const wire = await startWireDaemon(env.socketPath, SUPERVISOR_DAEMON_PROTOCOL_VERSION, 7);
  try {
    const client = new SupervisorDaemonClient({ stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath, daemonScriptPath,
      spawnDaemon: () => { assert.fail("current environment must not replace the daemon"); } });
    const refresh = client.restartForEnvironmentRefresh();
    assert.equal(client.restartForEnvironmentRefresh(), refresh);
    assert.equal(client.ensureRunning(), refresh, "ordinary startup joins the explicit refresh");
    assert.equal((await refresh).generation, 7);
    await client.restartForEnvironmentRefresh();
    assert.equal(await client.isRuntimeEnvironmentCurrent(), true);
    assert.ok(wire.requests.every(request => request.method === "daemon.negotiate"));
  } finally { await closeServer(wire.server, env.socketPath); await env.cleanup(); }
});

for (const reason of ["explicit provider refresh", "incompatible runtime", "missing compatibility proof"] as const)
test(`desktop safely replaces a same-version daemon for ${reason}`, async () => {
  const env = await fixture();
  const previous = process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
  const previousInstallDirectory = process.env.CODEX_INSTALL_DIR;
  process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = "1";
  process.env.CODEX_INSTALL_DIR = "/runtime/captured-before-handoff";
  let oldServer: Server | null = null;
  let replacementServer: Server | null = null;
  let retiredAlive = true;
  let spawns = 0;
  const old = await startWireDaemon(
    env.socketPath,
    SUPERVISOR_DAEMON_PROTOCOL_VERSION,
    61,
    () => {
      process.env.CODEX_INSTALL_DIR = "/runtime/refreshed-during-handoff";
      retiredAlive = false;
      void closeServer(oldServer, env.socketPath);
    },
    SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
    0,
    false,
    true,
    0,
    "stale-provider-runtime-environment",
  );
  oldServer = old.server;
  if (reason !== "explicit provider refresh") {
    old.compatibilityFingerprint.value = reason === "incompatible runtime" ? "other-runtime" : null;
  }
  try {
    const client = new SupervisorDaemonClient({
      stateDir: env.root, socketPath: env.socketPath, peerProofPath: env.peerProofPath,
      daemonScriptPath,
      inspectDaemonProcess: () => retiredAlive ? fakeDaemonProcessIdentity() : null,
      handoffTimeoutMs: 50,
      spawnDaemon: (_scriptPath, _cwd, spawnEnvironment) => {
        spawns += 1;
        assert.equal(spawnEnvironment.CODEX_INSTALL_DIR, "/runtime/captured-before-handoff");
        const capturedFingerprint = spawnEnvironment.LETAGENTS_SUPERVISOR_RUNTIME_ENVIRONMENT_FINGERPRINT;
        void startWireDaemon(
          env.socketPath,
          SUPERVISOR_DAEMON_PROTOCOL_VERSION,
          62,
          undefined,
          SUPERVISOR_DAEMON_IMPLEMENTATION_VERSION,
          0,
          false,
          true,
          0,
          capturedFingerprint,
        )
          .then((wire) => { replacementServer = wire.server; });
        return fakeChild();
      },
    });

    const status = await (reason === "explicit provider refresh" ? client.restartForEnvironmentRefresh() : client.ensureRunning());

    assert.equal(spawns, 1);
    assert.equal(status.generation, 62);
    assert.deepEqual(old.requests.slice(0, 2).map((request) => request.method), [
      "daemon.negotiate",
      "daemon.prepare_handoff",
    ]);
  } finally {
    await closeServer(replacementServer, env.socketPath);
    await closeServer(oldServer, env.socketPath);
    if (previous === undefined) delete process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON;
    else process.env.LETAGENTS_ALLOW_NON_DARWIN_DAEMON = previous;
    if (previousInstallDirectory === undefined) delete process.env.CODEX_INSTALL_DIR;
    else process.env.CODEX_INSTALL_DIR = previousInstallDirectory;
    await env.cleanup();
  }
});
