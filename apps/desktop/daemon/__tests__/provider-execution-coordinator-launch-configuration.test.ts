import "../../electron/__tests__/isolated-home.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProviderExecutionCoordinator } from "../provider-execution-coordinator.js";
import type {
  ProviderActionHandle,
  ProviderActionRef,
  ProviderActionSpawn,
} from "../provider-action-port.js";
import type { DaemonManifestEntry, TaskWorkAttempt } from "../types.js";
import type { InstalledHostGrant } from "../worker-runtime-custody.js";
import type { ProviderInstallationToken } from "../provider-stream-coordinator.js";
import { providerRef as recoveryProviderRef } from "../runtime-recovery-coordinator.js";
import { attestProviderSpawnPolicy } from "#provider-runtime/agents/provider-spawn-configuration.js";
import {
  baseEntry,
  returnedHandle,
  openModelHandle,
  claudeHandle,
  terminal,
  provider,
  harness,
} from "./provider-execution-coordinator.fixture.js";

const repositoryWorkspaceIdentity: TaskWorkAttempt["workspace_identity"] = {
  repo: "repo", remote_url: "https://example.test/repo.git",
  resolved_revision: "a".repeat(40), bare_path: "/tmp/repo.git",
};

const scratchWorkspaceIdentity: TaskWorkAttempt["workspace_identity"] = {
  repo: "room-only", remote_url: "letagents-ephemeral:scratch",
  resolved_revision: "0".repeat(40), bare_path: "/tmp/work",
};

test("authorized worker routes reach the real provider MCP configuration on launch and resume", async () => {
  // Exercise default adapter factories, not helpers with a manually supplied
  // URL. Only native process creation is replaced; no credentials or network.
  const { ClaudeCodeProviderAdapter } = await import(new URL("../../provider-runtime/agents/claude-code-provider-adapter.ts", import.meta.url).href);
  const { CursorProviderAdapter } = await import(new URL("../../provider-runtime/agents/cursor-provider-adapter.ts", import.meta.url).href);
  const { CodexProviderAdapter } = await import(new URL("../../provider-runtime/agents/codex-provider-adapter.ts", import.meta.url).href);
  const { LETAGENTS_MCP_RUNTIME_VERSION } = await import(new URL("../../provider-runtime/agents/letagents-mcp-runtime.ts", import.meta.url).href);
  const { letAgentsRuntimeContract } = await import(new URL("../../../../src/mcp/server/runtime-contract.ts", import.meta.url).href);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "letagents-worker-route-")));
  const env = {
    LETAGENTS_DESKTOP_DEV_SERVER_URL: "http://127.0.0.1:5174",
    LETAGENTS_DEV_MCP_SERVER_ENTRY: join(root, "runtime", "server.js"),
    LETAGENTS_STATE_PATH: join(root, "state", "mcp-state.json"),
    LETAGENTS_CURSOR_SOURCE_HOME: join(root, "source-home"),
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  try {
    for (const directory of ["runtime/node_modules", "workspace", "source-home", "state"]) mkdirSync(join(root, directory), { recursive: true });
    writeFileSync(join(root, "runtime/package.json"), JSON.stringify({ name: "letagents", version: LETAGENTS_MCP_RUNTIME_VERSION }));
    writeFileSync(env.LETAGENTS_DEV_MCP_SERVER_ENTRY, "// Never executed by this configuration test.\n");
    Object.assign(process.env, env);
    for (const providerName of ["codex", "claude-code", "cursor"] as const) {
      for (const apiUrl of ["letagents-local://rooms", "https://worker.example.test"]) {
        for (const mode of ["minted", "retained", "reminted"] as const) {
          let checked = false;
          const configure = async (request: ProviderActionSpawn) => {
            assert.equal(request.supervisorWorkerSession?.apiUrl, apiUrl);
            const stoppedBeforeNativeLaunch = new Error("configuration captured; no native process");
            const configRequest = { ...request, cwd: join(root, "workspace") };
            const invoke = async (adapter: InstanceType<typeof ClaudeCodeProviderAdapter>) => {
              if (mode === "minted") return adapter.spawn(configRequest);
              return adapter.resume({ workAttemptId: request.workAttemptId, providerContinuationId: "continuation-1", cwd: configRequest.cwd }, configRequest);
            };
            if (providerName === "claude-code") {
              let configPath = "";
              const adapter = new ClaudeCodeProviderAdapter({ dependencies: {
                readVersion: async () => "2.1.220 (Claude Code)",
                launchChild: (input: { args: string[] }) => {
                  const path = input.args[input.args.indexOf("--mcp-config") + 1]!;
                  configPath = path;
                  const config = JSON.parse(readFileSync(path, "utf8"));
                  assert.equal(config.mcpServers.letagents.env.LETAGENTS_API_URL, apiUrl);
                  assert.doesNotMatch(JSON.stringify(config), /test-only|LETAGENTS_TOKEN|LETAGENTS_AGENT_SESSION_BEARER/);
                  checked = true;
                  throw stoppedBeforeNativeLaunch;
                },
              } });
              await assert.rejects(invoke(adapter), error => error === stoppedBeforeNativeLaunch);
              assert.ok(configPath);
              assert.equal(existsSync(configPath), false, "failed native launch cleans the managed config");
            } else if (providerName === "cursor") {
              const adapter = new CursorProviderAdapter();
              await invoke(adapter);
              const profile = createHash("sha256").update(request.workAttemptId).digest("hex").slice(0, 32);
              const config = JSON.parse(readFileSync(join(root, "state", "cursor-supervised", profile, "home/.cursor/mcp.json"), "utf8"));
              const server = Object.values(config.mcpServers)[0] as { env: Record<string, string> };
              assert.equal(server.env.LETAGENTS_API_URL, apiUrl);
              checked = true;
            } else {
              const adapter = new CodexProviderAdapter({ dependencies: {
                writeSupervisorBridgeContext: async () => {},
                resolveServerUrl: async () => "ws://127.0.0.1:1",
                readMcpRuntimeContract: async (_entry: string, route: string) => {
                  assert.equal(route, apiUrl);
                  return letAgentsRuntimeContract(route);
                },
                launchServer: (_url: string, _bin: string, options: { configOverrides: string[] }) => {
                  assert.ok(options.configOverrides.join("\n").includes(`"LETAGENTS_API_URL" = ${JSON.stringify(apiUrl)}`));
                  checked = true;
                  throw stoppedBeforeNativeLaunch;
                },
              } });
              await assert.rejects(invoke(adapter), error => error === stoppedBeforeNativeLaunch);
            }
            return returnedHandle;
          };
          const runtime = harness({
            entry: { ...baseEntry(), provider: providerName, permission_profile_id: providerName === "codex" ? "ask_before_write" : "read_only", delivery_mode: "daemon_inbox",
              ...(mode !== "minted" ? { provider_ref: {
                work_attempt_id: "attempt-1", execution_generation_id: "generation-1",
                provider_continuation_id: "continuation-1", provider_connection: returnedHandle.providerConnection,
              } } : {}),
            },
            workspaceIdentity: scratchWorkspaceIdentity,
            provider: provider({ spawn: configure, resume: async (_ref, request) => configure(request),
              capabilities: async () => ({ resume: true, midTurnInjection: false, transcriptAccess: false, permissionPromptBridging: false, survivesRestart: false }),
            }),
          });
          if (mode !== "minted") {
            runtime.executionGenerations.push({ execution_generation_id: "generation-1", work_attempt_id: "attempt-1", started_at: "2026-08-26T00:00:00.000Z", actor: "test", generation: 1, terminal: runtime.options.terminalPayload(terminal(returnedHandle), "test") });
            runtime.options.bindings.get = async () => ({ entry_id: "agent-1", room_id: "room-1", work_attempt_id: "attempt-1", execution_generation_id: "generation-1", agent_session_id: "session-1", credential_ref: "test", api_url: mode === "reminted" ? "https://old.example.test" : apiUrl, room_cursor: "7", last_sequence: 9, last_observed_at_ms: 1_000, updated_at: "2026-08-26T00:00:00.000Z" });
          }
          if (mode !== "retained") {
            const grant: InstalledHostGrant = { entryId: "agent-1", roomId: "room-1", agentKey: "owner/agent-1", grantId: "grant-1", supervisorGrant: "test-only", grantGeneration: 1, apiUrl, daemonGeneration: 7, hostId: "host-1", installationId: "installation-1", expiresAt: "2099-01-01T00:00:00.000Z" };
            runtime.options.host.requiresGrant = () => true;
            runtime.options.host.currentGrant = () => grant;
            runtime.options.host.ensureGrantFresh = async () => grant;
            runtime.options.host.mintAuthorization = async () => ({ agentSessionId: "session-1", bearer: "test-only", bearerId: "bearer-1", expiresAt: grant.expiresAt, apiUrl, authority: { entryId: "agent-1", roomId: "room-1", workAttemptId: "attempt-1", grant } });
            runtime.options.host.recordMintedSession = async (_entry, executionGenerationId, authorization) => ({ ...authorization, executionGenerationId });
          }
          await runtime.coordinator.converge("agent-1");
          assert.equal(checked, true, `${providerName}/${apiUrl}/${mode}: ${runtime.entry().last_error}`);
        }
      }
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

for (const { label, entryPatch, workspaceIdentity, expectedWorkspaceKind } of [
  {
    label: "explicit scratch",
    entryPatch: { source_repo_path: null },
    workspaceIdentity: scratchWorkspaceIdentity,
    expectedWorkspaceKind: "room_scratch",
  },
  {
    label: "explicit repository",
    entryPatch: { source_repo_path: "/repo" },
    workspaceIdentity: repositoryWorkspaceIdentity,
    expectedWorkspaceKind: "git_worktree",
  },
  {
    label: "legacy repository",
    entryPatch: {},
    workspaceIdentity: repositoryWorkspaceIdentity,
    expectedWorkspaceKind: "git_worktree",
  },
  {
    label: "legacy scratch",
    entryPatch: {},
    workspaceIdentity: scratchWorkspaceIdentity,
    expectedWorkspaceKind: "room_scratch",
  },
] as const) {
  test(`provider births declare the ${label} boundary as ${expectedWorkspaceKind}`, async () => {
    let workspaceKind: "git_worktree" | "room_scratch" | undefined;
    const events: string[] = [];
    const runtime = harness({
      entry: { ...baseEntry(), ...entryPatch },
      workspaceIdentity,
      provider: provider({
        spawn: async request => {
          workspaceKind = request.workspaceKind;
          events.push(`spawn:${request.cwd}`);
          return returnedHandle;
        },
      }),
    });
    runtime.options.workspace.ephemeral.ensureRepository = async (path) => {
      events.push(`repository:${path}`);
      return "created";
    };

    await runtime.coordinator.converge("agent-1");

    assert.equal(workspaceKind, expectedWorkspaceKind);
    const cwd = events.at(-1)?.slice("spawn:".length);
    // Existing room-only workspaces are upgraded before a provider starts in them.
    assert.deepEqual(events, expectedWorkspaceKind === "room_scratch"
      ? [`repository:${cwd}`, `spawn:${cwd}`]
      : [`spawn:${cwd}`]);
  });
}

test("a room-only workspace whose repository cannot be written reports it, never says starting, and retries", async () => {
  let launches = 0;
  const runtime = harness({
    entry: { ...baseEntry(), source_repo_path: null },
    workspaceIdentity: scratchWorkspaceIdentity,
    provider: provider({ spawn: async () => { launches++; return returnedHandle; } }),
  });
  const states: string[] = [];
  const transition = runtime.options.transition;
  runtime.options.transition = async (...args) => { states.push(args[1]); return transition(...args); };
  let failures = 1;
  runtime.options.workspace.ephemeral.ensureRepository = async () => {
    if (failures-- > 0) throw new Error("EROFS: read-only file system");
    return "created";
  };
  const timers: Array<{ callback: () => void; delay: number }> = [];
  const coordinator = new ProviderExecutionCoordinator({ ...runtime.options,
    setTimeout: ((callback: () => void, delay: number) => {
      timers.push({ callback, delay });
      return { unref() {} };
    }) as unknown as typeof setTimeout,
    clearTimeout: (() => {}) as typeof clearTimeout,
  });

  await coordinator.converge("agent-1");

  assert.equal(launches, 0);
  assert.equal(runtime.executionGenerations.length, 0, "no execution generation starts for a launch that cannot happen");
  assert.deepEqual(states, ["failed"], "the entry never claims to be starting");
  assert.equal(runtime.entry().observed_state, "failed");
  assert.equal(runtime.entry().condition, "coordination_blocked");
  assert.equal(runtime.entry().last_error,
    "Could not prepare the agent's room-only workspace (EROFS: read-only file system). Retrying in 5 seconds.");
  assert.deepEqual(timers.map((timer) => timer.delay), [5_000]);

  timers[0].callback();
  await coordinator.drainConvergence();
  assert.equal(launches, 1, "the retry launches once the workspace can be prepared");
});

for (const { label, providerId, handle } of [
  { label: "Codex", providerId: "codex", handle: returnedHandle },
  { label: "Claude Code", providerId: "claude-code", handle: claudeHandle },
  { label: "Open Model", providerId: "open-model", handle: openModelHandle },
] as const) {
  test(`new daemon-owned ${label} births launch and freeze with typed authority`, async () => {
    let requestedAuthority: "legacy" | "typed_shadow" | "typed" | undefined;
    const runtime = harness({
      entry: { ...baseEntry(), provider: providerId, delivery_mode: "daemon_inbox" },
      provider: provider({
        spawn: async request => {
          requestedAuthority = request.lifecycleAuthorityMode;
          return handle;
        },
      }),
    });

    await runtime.coordinator.converge("agent-1");

    assert.equal(requestedAuthority, "typed");
    assert.equal(runtime.installed.length, 1);
    assert.equal(await runtime.options.store.readRuntimeLifecycleAuthority({
      agentId: "agent-1",
      executionGenerationId: "generation-1",
      providerConnection: handle.providerConnection!,
      configurationRevision: 1,
    }), "typed", `the exact ${label} birth keeps the requested authority mode`);
  });
}

for (const { label, providerId, handle, frozenAuthorityMode } of [
  { label: "Codex", providerId: "codex", handle: returnedHandle, frozenAuthorityMode: "typed" },
  { label: "Claude Code", providerId: "claude-code", handle: claudeHandle, frozenAuthorityMode: "typed_shadow" },
  { label: "Open Model", providerId: "open-model", handle: openModelHandle, frozenAuthorityMode: "typed_shadow" },
] as const) {
  test(`${label} reattach preserves the exact birth's frozen authority`, async () => {
    let attachedAuthority: "legacy" | "typed_shadow" | "typed" | undefined;
    const current = {
      ...baseEntry(),
      provider: providerId,
      delivery_mode: "daemon_inbox" as const,
      observed_state: "recovering" as const,
      provider_ref: {
        work_attempt_id: "attempt-1",
        execution_generation_id: "generation-1",
        provider_continuation_id: "continuation-1",
        provider_connection: handle.providerConnection,
      },
    };
    const runtime = harness({
      entry: current,
      frozenAuthorityMode,
      provider: provider({
        attach: async ref => {
          attachedAuthority = ref.lifecycleAuthorityMode;
          return handle;
        },
      }),
    });
    runtime.executionGenerations.push({
      execution_generation_id: "generation-1",
      work_attempt_id: "attempt-1",
      started_at: "2026-08-26T00:00:00.000Z",
      actor: "test",
      generation: 1,
      terminal: null,
    });

    await runtime.coordinator.converge("agent-1");

    assert.equal(attachedAuthority, frozenAuthorityMode);
    assert.equal(runtime.installed.length, 1);
    assert.equal(runtime.executionGenerations.length, 1, "reattach cannot mint a successor generation");
    assert.equal(await runtime.options.store.readRuntimeLifecycleAuthority({
      agentId: "agent-1",
      executionGenerationId: "generation-1",
      providerConnection: handle.providerConnection!,
      configurationRevision: 1,
    }), frozenAuthorityMode, `the release cutover cannot relabel an existing ${label} birth`);
  });
}

const imageInputHandles = { codex: returnedHandle, "claude-code": claudeHandle, "open-model": openModelHandle } as const;

async function launchWithImageChoice(providerId: keyof typeof imageInputHandles, imageInput: boolean | undefined): Promise<ProviderActionSpawn> {
  let request: ProviderActionSpawn | null = null;
  const runtime = harness({
    entry: { ...baseEntry(), provider: providerId, delivery_mode: "daemon_inbox" },
    provider: provider({ spawn: async input => { request = input; return imageInputHandles[providerId]; } }),
  });
  if (imageInput !== undefined) {
    const readConfiguration = runtime.options.store.getAgentConfiguration;
    runtime.options.store.getAgentConfiguration = async id => ({ ...(await readConfiguration(id))!, image_input: imageInput });
  }
  await runtime.coordinator.converge("agent-1");
  assert.ok(request, `${providerId} launched`);
  return request;
}

test("a launch tells the provider that an Open Model agent's model reads images only when its owner said so", async () => {
  const on = await launchWithImageChoice("open-model", true);
  assert.equal(on.imageInput, true);
  assert.equal(on.provider, "open-model");
  assert.equal(Object.hasOwn(on, "homeHarness"), false, "the image choice is not the owner's own setup");

  const off = await launchWithImageChoice("open-model", false);
  assert.equal(Object.hasOwn(off, "imageInput"), false, "off leaves the key out, so the launch is exactly as before");

  const unsaid = await launchWithImageChoice("open-model", undefined);
  assert.equal(Object.hasOwn(unsaid, "imageInput"), false, "an agent whose stored configuration has no value launches as before");
  assert.deepEqual({ ...on, imageInput: undefined, onProgress: undefined, onNativeStarted: undefined },
    { ...off, imageInput: undefined, onProgress: undefined, onNativeStarted: undefined }, "nothing else about the launch changes");
});

test("a launch never carries the image choice for an agent app other than Open Model, whatever is stored", async () => {
  for (const providerId of ["codex", "claude-code"] as const) {
    const request = await launchWithImageChoice(providerId, true);
    assert.equal(request.provider, providerId);
    assert.equal(Object.hasOwn(request, "imageInput"), false, providerId);
  }
});

test("a resumed Open Model launch carries the image choice as a fresh one does", async () => {
  for (const imageInput of [true, false]) {
    const requests: ProviderActionSpawn[] = [];
    const runtime = harness({
      entry: {
        ...baseEntry(), provider: "open-model", delivery_mode: "daemon_inbox", observed_state: "failed",
        provider_ref: {
          work_attempt_id: "attempt-1", execution_generation_id: "generation-1",
          provider_continuation_id: "continuation-1", provider_connection: openModelHandle.providerConnection!,
        },
      },
      frozenAuthorityMode: "typed",
      provider: provider({
        capabilities: async () => ({
          deliveryModes: ["daemon_inbox"], resume: true, midTurnInjection: false,
          transcriptAccess: true, permissionPromptBridging: false, survivesRestart: true,
        }),
        attach: async () => null,
        resume: async (_ref, request) => { requests.push(request); return openModelHandle; },
      }),
    });
    const readConfiguration = runtime.options.store.getAgentConfiguration;
    runtime.options.store.getAgentConfiguration = async id => ({ ...(await readConfiguration(id))!, image_input: imageInput });
    runtime.executionGenerations.push({
      execution_generation_id: "generation-1", work_attempt_id: "attempt-1",
      started_at: "2026-08-26T00:00:00.000Z", actor: "test", generation: 1,
      terminal: runtime.options.terminalPayload({ ...terminal(openModelHandle), exitCode: 1, terminalCause: "crashed" }, "test"),
    });

    await runtime.coordinator.converge("agent-1");

    assert.equal(requests.length, 1, `image choice ${imageInput}: the saved conversation was resumed`);
    assert.equal(Object.hasOwn(requests[0]!, "imageInput"), imageInput);
    if (imageInput) assert.equal(requests[0]!.imageInput, true);
  }
});

test("room-only workspace retries back off, cap at five minutes, and start over after success or Stop", async () => {
  const runtime = harness({
    entry: { ...baseEntry(), source_repo_path: null },
    workspaceIdentity: scratchWorkspaceIdentity,
    // The provider never comes up, so every convergence tries a fresh launch.
    provider: provider({ spawn: async () => { throw new Error("provider bootstrap failed"); } }),
  });
  let failing = true;
  runtime.options.workspace.ephemeral.ensureRepository = async () => {
    if (failing) throw new Error("EACCES");
    return "present";
  };
  const delays: number[] = [];
  const coordinator = new ProviderExecutionCoordinator({ ...runtime.options,
    setTimeout: ((_callback: () => void, delay: number) => { delays.push(delay); return { unref() {} }; }) as unknown as typeof setTimeout,
    clearTimeout: (() => {}) as typeof clearTimeout,
  });
  const attempt = async () => {
    coordinator.clearRecovery("agent-1");
    await coordinator.converge("agent-1").catch(() => {});
  };

  for (let index = 0; index < 9; index++) await attempt();
  assert.deepEqual(delays, [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000]);
  assert.match(runtime.entry().last_error ?? "", /Retrying in 300 seconds\.$/);

  // A success starts the count over.
  failing = false;
  await attempt();
  failing = true;
  delays.length = 0;
  await attempt();
  assert.deepEqual(delays, [5_000]);

  // So does Stop.
  await attempt();
  assert.deepEqual(delays, [5_000, 10_000]);
  runtime.setEntry({ ...runtime.entry(), desired_state: "stopped" });
  await coordinator.converge("agent-1");
  runtime.setEntry({ ...runtime.entry(), desired_state: "running" });
  delays.length = 0;
  await attempt();
  assert.deepEqual(delays, [5_000]);
});

test("a provider's launch notices are recorded in the agent's activity", async () => {
  const runtime = harness({
    entry: { ...baseEntry(), provider: "open-model", delivery_mode: "daemon_inbox", source_repo_path: null },
    workspaceIdentity: scratchWorkspaceIdentity,
    provider: provider({ spawn: async () => ({ ...openModelHandle, launchNotices: ["Plugin boundary not in effect: no git on the launch's PATH."] }) }),
  });
  await runtime.coordinator.converge("agent-1");
  const notices = (runtime.entry().activity ?? []).filter((event) => event.kind === "launch_notice");
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.summary, "Plugin boundary not in effect: no git on the launch's PATH.");
  assert.equal(notices[0]!.method, "workspace_boundary");
});

test("a conversation repair's lines are recorded in the agent's activity as a launch's are", async () => {
  const runtime = harness({
    entry: { ...baseEntry(), provider: "open-model", delivery_mode: "daemon_inbox", source_repo_path: null },
    workspaceIdentity: scratchWorkspaceIdentity,
    provider: provider({ spawn: async () => openModelHandle }),
  });
  await runtime.coordinator.noteRepairNotices("agent-1", ["The first line of the repair.", "The second line."]);
  assert.deepEqual(
    (runtime.entry().activity ?? []).filter((event) => event.kind === "launch_notice").map((event) => [event.summary, event.method, event.status]),
    [["The first line of the repair.", "workspace_boundary", "idle"], ["The second line.", "workspace_boundary", "idle"]],
  );
});

test("an agent whose record stops under a running runtime, or was carried past a gap at its start, says so once in its activity", async () => {
  const stopped = "LetAgents stopped recording this agent's activity: part of the record could not be kept. The agent keeps working, and its messages are not affected.";
  const continued = "Part of this agent's activity record is missing; LetAgents continued with a new record.";
  let installed: ProviderInstallationToken | undefined;
  let archived: string[] = ["runtime-with-a-gap"];
  const runtime = harness({
    entry: { ...baseEntry(), provider: "open-model", delivery_mode: "daemon_inbox", source_repo_path: null },
    workspaceIdentity: scratchWorkspaceIdentity,
    provider: provider({ spawn: async () => openModelHandle }),
    currentInstallation: () => installed,
  });
  const fences: unknown[] = [];
  runtime.options.store.archiveExitedRuntimes = async (_agentId, commitFence) => { fences.push(commitFence); const now = archived; archived = []; return now; };
  const notices = () => (runtime.entry().activity ?? []).filter((event) => event.kind === "launch_notice").map((event) => event.summary);
  const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

  runtime.coordinator.noteRecordStopped("agent-1");
  await settled();
  assert.deepEqual(notices(), [], "a record that stopped for a runtime that is gone is its replacement's to report");

  // The daemon starts the agent: what its ended runtimes left unfinished is archived first, under the daemon's own fence.
  await runtime.coordinator.converge("agent-1");
  assert.deepEqual(fences, [runtime.options.authority.fenceCommit]);
  assert.deepEqual(notices(), [continued]);

  installed = { entryId: "agent-1" } as ProviderInstallationToken;
  for (let report = 0; report < 3; report += 1) runtime.coordinator.noteRecordStopped("agent-1");
  await settled();
  assert.deepEqual(notices(), [continued, stopped], "however often the record reports it");
  assert.equal(runtime.entry().observed_state === "failed" || runtime.entry().condition !== "none", false, "and nothing is asked of the owner");
});

test("a start goes ahead when the agent's ended runtimes cannot be archived, and says nothing when there was nothing to archive", async () => {
  for (const archive of [async () => { throw new Error("the journal is busy"); }, async () => [] as string[]]) {
    const runtime = harness({
      entry: { ...baseEntry(), provider: "open-model", delivery_mode: "daemon_inbox", source_repo_path: null },
      workspaceIdentity: scratchWorkspaceIdentity,
      provider: provider({ spawn: async () => openModelHandle }),
    });
    runtime.options.store.archiveExitedRuntimes = archive;
    await runtime.coordinator.converge("agent-1");
    assert.equal(runtime.installed.length, 1, "the agent is started");
    assert.deepEqual((runtime.entry().activity ?? []).filter((event) => event.kind === "launch_notice"), []);
  }
});

test("a launch carries the owner's own setup only for the owner's own agent, and never the stored key", { skip: process.platform === "win32" ? "This test launches a rented Cursor and Codex, which Windows refuses." : false }, async () => {
  const stored = { approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" }, letagentsOwnerIsolation: false, letagentsOwnerIsolationChangedAt4: false };
  const launch = async (entry: DaemonManifestEntry) => {
    let request: ProviderActionSpawn | null = null;
    // A process started with its owner's setup says so on its handle, as every provider's does.
    const runtime = harness({ entry, provider: provider({ spawn: async (input) => {
      request = input;
      return input.homeHarness ? { ...returnedHandle, ownerSetup: true as const } : returnedHandle;
    } }) });
    await runtime.coordinator.converge(entry.id);
    return request as ProviderActionSpawn | null;
  };

  // An agent the daemon delivers room messages to: the only kind that may have the owner's setup.
  const delivered = (): DaemonManifestEntry => ({ ...baseEntry(), delivery_mode: "daemon_inbox" });
  const off = await launch(delivered());
  assert.ok(off);
  assert.equal(Object.hasOwn(off, "homeHarness"), false, "an agent without it launches exactly as before");

  const on = await launch({ ...delivered(), provider_launch_policy: stored });
  assert.equal(on?.homeHarness, true);
  assert.deepEqual(on?.launchPolicy, off.launchPolicy, "the provider's own policy never carries LetAgents' keys");

  // An agent that collects its own room messages launches without it, whatever is stored: turning it off could not be enforced.
  for (const deliveryMode of [undefined, "mcp_polling"] as const) {
    const polling = await launch({ ...baseEntry(), ...(deliveryMode ? { delivery_mode: deliveryMode } : {}), provider_launch_policy: stored });
    assert.ok(polling, "it still launches");
    assert.equal(Object.hasOwn(polling, "homeHarness"), false, String(deliveryMode));
    assert.deepEqual(polling.launchPolicy, (await launch(baseEntry()))!.launchPolicy);
  }

  // Only the exact stored form counts.
  const unclear = await launch({ ...delivered(), provider_launch_policy: { ...stored, letagentsOwnerIsolation: true } });
  assert.equal(Object.hasOwn(unclear!, "homeHarness"), false);
  assert.deepEqual(unclear?.launchPolicy, off.launchPolicy);

  // A rental is Cursor in a workspace-rooted profile. Whatever is stored, it launches without the owner's setup.
  const rental = await launch({
    ...baseEntry(), id: "supervised_rental_0123", provider: "cursor", permission_profile_id: "sandboxed_write",
    provider_launch_policy: { force: true, sandbox: "enabled", letagentsOwnerIsolation: false },
  });
  assert.ok(rental, "the rental still launches");
  assert.equal(Object.hasOwn(rental, "homeHarness"), false);
  assert.deepEqual(rental.launchPolicy, { force: true, sandbox: "enabled" });
});

test("a given Claude reaches the adapter with no local tools after the daemon rebuilds its launch policy", async () => {
  const guestPolicy = {
    permissionMode: "dontAsk", dangerouslySkipPermissions: false,
    tools: [], allowedTools: ["mcp__letagents__*"], settingSources: "",
  };
  for (const stored of [guestPolicy, { ...guestPolicy, letagentsOwnerIsolation: false }]) {
    let launched = false;
    const entry: DaemonManifestEntry = {
      ...baseEntry(), id: "supervised_rental_ask_0123", provider: "claude-code",
      delivery_mode: "daemon_inbox", permission_profile_id: "read_only", provider_launch_policy: stored,
    };
    const runtime = harness({ entry, provider: provider({ spawn: async (input) => {
      assert.equal(input.supervisorEntryId, entry.id);
      assert.equal(input.homeHarness, undefined);
      assert.deepEqual(attestProviderSpawnPolicy("claude-code", input), guestPolicy);
      launched = true;
      return returnedHandle;
    } }) });
    runtime.options.inbox.cursor = async () => ({ agent_id: entry.id, room_id: entry.room_id, last_observed_message_id: "1" });
    await runtime.coordinator.converge(entry.id);
    assert.equal(launched, true, runtime.entry().last_error ?? "the guest reached the adapter");
    assert.equal(runtime.installed.length, 1);
  }
});

test("a Codex agent set to Read-only launches and reattaches with a read-only sandbox and nobody to ask", async () => {
  const readOnly = { approvalPolicy: "never", sandboxPolicy: { type: "readOnly", networkAccess: false } };
  const launch = async (entry: DaemonManifestEntry) => {
    let request: ProviderActionSpawn | null = null;
    const runtime = harness({ entry, provider: provider({ spawn: async (input) => { request = input; return returnedHandle; } }) });
    await runtime.coordinator.converge(entry.id);
    return { request: request as ProviderActionSpawn | null, entry: runtime.entry() };
  };
  // Launch validation accepts the level, and the provider is handed the level by name with its exact native policy.
  // An agent created in Add Agent stores an empty policy; one switched from another level stores that level's.
  for (const stored of [
    {},
    { approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } },
    { approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly", networkAccess: false } },
    { approvalPolicy: "on-request", sandboxPolicy: { type: "workspaceWrite", networkAccess: false }, approvalsReviewer: "auto_review" },
  ]) {
    const { request, entry } = await launch({ ...baseEntry(), delivery_mode: "daemon_inbox", permission_profile_id: "read_only", provider_launch_policy: stored });
    assert.ok(request, `it launches: ${JSON.stringify(stored)}`);
    assert.equal(request.permissionProfileId, "read_only");
    assert.deepEqual(request.launchPolicy, readOnly, JSON.stringify(stored));
    assert.notEqual(entry.observed_state, "failed");
  }

  // Full access is still what an agent that names no level launches with.
  const unnamed = await launch({ ...baseEntry(), delivery_mode: "daemon_inbox", permission_profile_id: null });
  assert.equal(unnamed.request?.permissionProfileId, "full_access");
  assert.deepEqual(unnamed.request?.launchPolicy, { approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });

  // A runtime that survived a daemon restart is attached with the same policy, so its next turn restates it.
  const current = { ...baseEntry(), delivery_mode: "daemon_inbox" as const, permission_profile_id: "read_only" };
  current.provider_ref = { work_attempt_id: "attempt-1", execution_generation_id: "generation-1",
    provider_continuation_id: "continuation-1", provider_connection: returnedHandle.providerConnection };
  let attachedPolicy: unknown = "not called";
  const runtime = harness({ entry: current, provider: provider({ attach: async (ref) => { attachedPolicy = ref.launchPolicy; return null; } }) });
  runtime.executionGenerations.push({ execution_generation_id: "generation-1", work_attempt_id: "attempt-1",
    started_at: "2026-08-26T00:00:00.000Z", actor: "daemon-provider", generation: 1, terminal: null });
  await runtime.coordinator.attachLiveProvider(current);
  assert.deepEqual(attachedPolicy, readOnly);
});

const OWNER_SETUP_NATIVE = { approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } };

test("a launch is refused unless its handle says whether the process was started with the owner's setup", async () => {
  const launched = async (policy: Record<string, unknown>, handle: ProviderActionHandle) => {
    const runtime = harness({ entry: { ...baseEntry(), delivery_mode: "daemon_inbox", provider_launch_policy: policy },
      provider: provider({ spawn: async () => handle }) });
    return runtime.coordinator.converge("agent-1").then(() => runtime, (error: Error) => error);
  };
  const on = { ...OWNER_SETUP_NATIVE, letagentsOwnerIsolation: false, letagentsOwnerIsolationChangedAt1: false };
  const refused = /Provider launch did not attest the complete configuration snapshot/;
  // What ends the setup when its owner turns it off is the handle. A launch that hides it is not accepted.
  assert.match(String(await launched(on, returnedHandle)), refused);
  // Nor one that claims the setup for an agent that was started without it.
  assert.match(String(await launched(OWNER_SETUP_NATIVE, { ...returnedHandle, ownerSetup: true })), refused);
  for (const [policy, handle] of [[on, { ...returnedHandle, ownerSetup: true as const }], [OWNER_SETUP_NATIVE, returnedHandle]] as const) {
    const runtime = await launched(policy, handle);
    assert.ok(!(runtime instanceof Error), String(runtime));
    assert.equal(runtime.installed.length, 1);
  }
});

test("a reference to an agent's process says it was started with the owner's setup only when the daemon's own records do", async () => {
  // The revision a process started at is the store's record. An entry read from the manifest carries none,
  // so none is put on the entries here: the store gives it, as the daemon's store does.
  const attachedWith = async (entry: DaemonManifestEntry, startedAt = 4) => {
    const current: DaemonManifestEntry = { ...entry, provider_ref: { work_attempt_id: "attempt-1", execution_generation_id: "generation-1",
      provider_continuation_id: "continuation-1", provider_connection: returnedHandle.providerConnection } };
    let seen: ProviderActionRef | null = null;
    const runtime = harness({ entry: current, provider: provider({ attach: async (ref) => { seen = ref; return null; } }) });
    const readConfiguration = runtime.options.store.getAgentConfiguration;
    runtime.options.store.getAgentConfiguration = async id => ({ ...(await readConfiguration(id))!, config_revision: startedAt, runtime_configuration_revision: startedAt });
    runtime.executionGenerations.push({ execution_generation_id: "generation-1", work_attempt_id: "attempt-1",
      started_at: "2026-08-26T00:00:00.000Z", actor: "daemon-provider", generation: 1, terminal: null });
    await runtime.coordinator.attachLiveProvider(current);
    assert.ok(seen, "the provider was asked to attach");
    // The same record goes on every reference the coordinator builds, a stop's included,
    // and on the one a runtime recovery attaches with.
    assert.equal((await runtime.coordinator.providerRef(current)).ownerSetup, (seen as ProviderActionRef).ownerSetup);
    assert.equal(recoveryProviderRef(current, startedAt).ownerSetup, (seen as ProviderActionRef).ownerSetup);
    assert.deepEqual(Object.keys(recoveryProviderRef(current, startedAt)).sort(),
      ["provider", "providerConnection", "providerContinuationId", "workAttemptId", ...((seen as ProviderActionRef).ownerSetup ? ["ownerSetup"] : [])].sort());
    return seen as ProviderActionRef;
  };
  const delivered = (policy: unknown, overrides: Partial<DaemonManifestEntry> = {}): DaemonManifestEntry =>
    ({ ...baseEntry(), delivery_mode: "daemon_inbox", provider_launch_policy: policy, ...overrides });
  const on = { letagentsOwnerIsolation: false };
  const changed = (...revisions: number[]) => Object.fromEntries(revisions.map((revision) => [`letagentsOwnerIsolationChangedAt${revision}`, false]));

  // An agent that never had the setup: its reference is the one every agent had before, with no such key.
  const never = await attachedWith(delivered(OWNER_SETUP_NATIVE));
  assert.equal(Object.hasOwn(never, "ownerSetup"), false);
  assert.deepEqual(Object.keys(never).sort(), ["launchPolicy", "lifecycleAuthorityMode", "provider", "providerConnection", "providerContinuationId", "workAttemptId"]);

  // Started with it and still on, or turned off since and not restarted yet: the process has it.
  for (const [name, policy] of [
    ["on since before it started", { ...OWNER_SETUP_NATIVE, ...on, ...changed(4) }],
    ["on, with no record of the change left", { ...OWNER_SETUP_NATIVE, ...on }],
    ["turned off after it started", { ...OWNER_SETUP_NATIVE, ...changed(5) }],
    ["off and on again after it started", { ...OWNER_SETUP_NATIVE, ...on, ...changed(5, 6) }],
  ] as const) {
    const ref = await attachedWith(delivered(policy));
    assert.equal(ref.ownerSetup, true, name);
    assert.deepEqual({ ...ref, ownerSetup: undefined }, { ...never, ownerSetup: undefined }, `${name}: nothing else about the reference differs`);
  }

  // Not started with it, whatever is saved now.
  for (const [name, entry] of [
    ["turned on after it started", delivered({ ...OWNER_SETUP_NATIVE, ...on, ...changed(5) })],
    ["on and off again after it started", delivered({ ...OWNER_SETUP_NATIVE, ...changed(5, 6) })],
    ["turned off before it started", delivered({ ...OWNER_SETUP_NATIVE, ...changed(3) })],
    // An agent that may not have the setup never has it, whatever is stored.
    ["an agent that collects its own messages", delivered({ ...OWNER_SETUP_NATIVE, ...on, ...changed(4) }, { delivery_mode: "mcp_polling" })],
    ["an agent with no delivery recorded", delivered({ ...OWNER_SETUP_NATIVE, ...on, ...changed(4) }, { delivery_mode: undefined })],
    ["a rented agent", delivered({ ...OWNER_SETUP_NATIVE, ...on, ...changed(4) }, { id: "supervised_rental_0123" })],
    // A stored value that is not the exact one is not read as on, here or at a launch.
    ["a true", delivered({ ...OWNER_SETUP_NATIVE, letagentsOwnerIsolation: true })],
    ["a string", delivered({ ...OWNER_SETUP_NATIVE, letagentsOwnerIsolation: "false" })],
    ["a null", delivered({ ...OWNER_SETUP_NATIVE, letagentsOwnerIsolation: null })],
    ["a zero", delivered({ ...OWNER_SETUP_NATIVE, letagentsOwnerIsolation: 0 })],
  ] as const) {
    assert.equal(Object.hasOwn(await attachedWith(entry), "ownerSetup"), false, name);
  }

  // The same stored record, read against the revision the store gives for the process: only that revision decides.
  const turnedOn = delivered({ ...OWNER_SETUP_NATIVE, ...on, ...changed(2) });
  assert.equal((await attachedWith(turnedOn, 2)).ownerSetup, true, "started when the setup was turned on");
  assert.equal((await attachedWith(turnedOn, 3)).ownerSetup, true, "started later, with it still on");
  assert.equal(Object.hasOwn(await attachedWith(turnedOn, 1), "ownerSetup"), false, "started before it was turned on");

  // A start whose revision the store cannot give is not guessed at, either way: the provider is not asked to attach at all.
  let asked = 0;
  const current: DaemonManifestEntry = { ...turnedOn, provider_ref: { work_attempt_id: "attempt-1", execution_generation_id: "generation-1",
    provider_continuation_id: "continuation-1", provider_connection: returnedHandle.providerConnection } };
  const unknown = harness({ entry: current, provider: provider({ attach: async () => { asked += 1; return null; } }) });
  unknown.options.store.getAgentConfiguration = async () => undefined;
  unknown.executionGenerations.push({ execution_generation_id: "generation-1", work_attempt_id: "attempt-1",
    started_at: "2026-08-26T00:00:00.000Z", actor: "daemon-provider", generation: 1, terminal: null });
  await assert.rejects(unknown.coordinator.attachLiveProvider(current), /no exact durable applied configuration/);
  await assert.rejects(unknown.coordinator.providerRef(current), /cannot tell which settings this agent's process started with/);
  assert.throws(() => recoveryProviderRef(current, undefined), /cannot tell which settings this agent's process started with/);
  assert.equal(asked, 0);
});

test("a reference built from a stored policy that cannot be read says so, for a re-attach and for a recovery alike", async () => {
  const runtime = harness();
  for (const unreadable of ["not a policy", ["not", "a", "policy"], 7]) {
    const current: DaemonManifestEntry = { ...baseEntry(), delivery_mode: "daemon_inbox", provider_launch_policy: unreadable,
      provider_ref: { work_attempt_id: "attempt-1", execution_generation_id: "generation-1", provider_continuation_id: "continuation-1",
        provider_connection: returnedHandle.providerConnection } };
    assert.equal((await runtime.coordinator.providerRef(current, undefined, 4)).ownerSetup, "unknown", JSON.stringify(unreadable));
    assert.equal(recoveryProviderRef(current, 4).ownerSetup, "unknown", JSON.stringify(unreadable));
  }
});

test("a stored choice that cannot be read starts the agent without the owner's setup, as its re-attach assumes", async () => {
  // The re-attach of such an agent is the plain one (see the test above). That is only right because
  // a launch from the same record gives the agent no setup either.
  for (const unreadable of [true, "false", null, 0, {}, []]) {
    let request: ProviderActionSpawn | null = null;
    const runtime = harness({
      entry: { ...baseEntry(), delivery_mode: "daemon_inbox", provider_launch_policy: { ...OWNER_SETUP_NATIVE, letagentsOwnerIsolation: unreadable } },
      provider: provider({ spawn: async (input) => { request = input; return returnedHandle; } }),
    });
    await runtime.coordinator.converge("agent-1");
    assert.ok(request, JSON.stringify(unreadable));
    assert.equal(Object.hasOwn(request, "homeHarness"), false, JSON.stringify(unreadable));
    assert.deepEqual((request as ProviderActionSpawn).launchPolicy, OWNER_SETUP_NATIVE, JSON.stringify(unreadable));
  }
});
