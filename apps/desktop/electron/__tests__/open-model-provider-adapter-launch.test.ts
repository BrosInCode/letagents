import "./isolated-home.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OpenModelProviderAdapter } from "#provider-runtime/agents/open-model-provider-adapter.js";
import type { ProviderHandle, ProviderSpawnRequest } from "#provider-runtime/agents/provider-adapter.js";
import type { NativeExecutionObservation } from "../../shared/execution-protocol.js";
import { clearOpenModelEffortCatalogCacheForTest } from "#provider-runtime/agents/open-model-efforts.js";
import { OPEN_MODEL_OPENCODE_PROVIDER_ID } from "#provider-runtime/agents/opencode-launch-contract.js";
import {
  testMcpRuntime,
  LAUNCH_BUDGET_MS,
  createHarness,
  spawnRequest,
  spawnAdapter,
} from "./open-model-provider-adapter.fixture.js";

test("Open Model preserves GitHub CLI config discovery while isolating OpenCode child directories", async () => {
  const keys = ["GH_CONFIG_DIR", "XDG_CONFIG_HOME", "HOME", "APPDATA", "GH_TOKEN", "GITHUB_TOKEN"] as const;
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    process.env.HOME = "/tmp/github-user-home";
    delete process.env.APPDATA;
    process.env.GH_TOKEN = "github-token-must-not-be-inherited";
    process.env.GITHUB_TOKEN = "github-token-must-not-be-inherited";
    for (const [explicit, xdg, expected] of [
      ["/tmp/custom-gh", "/tmp/user-config", "/tmp/custom-gh"],
      [null, "/tmp/user-config", join("/tmp/user-config", "gh")],
      [null, null, join("/tmp/github-user-home", ".config", "gh")],
    ]) {
      if (explicit) process.env.GH_CONFIG_DIR = explicit; else delete process.env.GH_CONFIG_DIR;
      if (xdg) process.env.XDG_CONFIG_HOME = xdg; else delete process.env.XDG_CONFIG_HOME;
      const { harness, runtimeRoot } = await spawnAdapter();
      try {
        const env = harness.launches[0]!.env;
        assert.equal(env.GH_CONFIG_DIR, expected);
        assert.ok(env.XDG_CONFIG_HOME?.startsWith(runtimeRoot));
        assert.notEqual(env.XDG_CONFIG_HOME, xdg);
        assert.equal(env.GH_TOKEN, undefined);
        assert.equal(env.GITHUB_TOKEN, undefined);
      } finally { await rm(runtimeRoot, { recursive: true, force: true }); }
    }
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
  }
});

test("Open Model refuses to start OpenCode on a macOS older than its minimum, before it writes anything", async () => {
  const harness = createHarness();
  const runtimeRoot = await mkdtemp(join(tmpdir(), "letagents-opencode-adapter-"));
  try {
    const adapter = new OpenModelProviderAdapter({
      binary: "/opt/letagents/opencode",
      runtimeRoot,
      dependencies: {
        ...harness.dependencies,
        unsupportedSystem: () => ({ message: "Open Model needs macOS 13 or later.", detail: "This Mac has macOS 12.7.4." }),
      },
    });
    await assert.rejects(adapter.spawn(spawnRequest()), /^Error: Open Model needs macOS 13 or later\. This Mac has macOS 12\.7\.4\.$/);
    assert.equal(harness.launches.length, 0);
    assert.deepEqual(await readdir(runtimeRoot), []);
  } finally { await rm(runtimeRoot, { recursive: true, force: true }); }
});

test("Open Model launches a dedicated OpenCode server without putting the provider key in config or MCP", async () => {
  const { adapter, handle, harness } = await spawnAdapter();
  const observations: NativeExecutionObservation[] = [];
  adapter.onExecution(handle, (event) => observations.push(event));

  assert.equal(handle.pid, 6101);
  assert.equal(handle.providerContinuationId, "session-open-model-1");
  assert.deepEqual(observations.map(({ fact }) => fact), [{
    domain: "runtime",
    kind: "state_changed",
    state: "ready",
    sideEffects: "none",
  }], "verified runtime readiness is retained before the first room turn");
  assert.equal(harness.promptBodies.length, 0);
  assert.deepEqual(handle.providerConnection, {
    kind: "opencode_server",
    url: "http://127.0.0.1:43821",
    pid: 6101,
    processIdentity: "opencode-birth-6101",
    serverAuthPath: (handle.providerConnection as { serverAuthPath: string }).serverAuthPath,
  });

  assert.equal(harness.launches.length, 1);
  const launch = harness.launches[0]!;
  assert.equal(launch.binary, "/opt/letagents/opencode");
  assert.deepEqual(launch.args, ["serve", "--hostname", "127.0.0.1", "--port", "43821"]);
  const config = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT ?? "{}") as Record<string, unknown>;
  const auth = JSON.parse(launch.env.OPENCODE_AUTH_CONTENT ?? "{}") as Record<string, unknown>;
  const serializedConfig = JSON.stringify(config);
  const mcpServer = (config.mcp as Record<string, Record<string, unknown>>).letagents!;
  const mcpEnvironment = mcpServer.environment as Record<string, string>;
  // On every platform: the sealed runtime on this app's own binary, never npx.
  assert.deepEqual(mcpServer.command, [process.execPath, testMcpRuntime().entryPath]);
  assert.equal(mcpEnvironment.ELECTRON_RUN_AS_NODE, "1");

  assert.doesNotMatch(serializedConfig, /provider-api-key-must-stay-out-of-config/);
  assert.match(JSON.stringify(auth), /provider-api-key-must-stay-out-of-config/);
  assert.equal(mcpEnvironment.OPENCODE_AUTH_CONTENT, "");
  assert.equal(mcpEnvironment.OPENCODE_SERVER_PASSWORD, "");
  assert.equal(mcpEnvironment.LETAGENTS_EXECUTION_PROFILE, "supervised_room_turn");
  assert.equal(mcpEnvironment.LETAGENTS_SUPERVISOR_PROVIDER, "open-model");
  assert.equal(mcpEnvironment.LETAGENTS_SUPERVISOR_ENTRY_ID, "supervised-open-model-1");
  assert.deepEqual(config.permission, { "*": "allow" });

  const connection = handle.providerConnection;
  assert.ok(connection?.kind === "opencode_server");
  const serverAuth = await readFile(connection.serverAuthPath, "utf8");
  assert.doesNotMatch(serverAuth, /provider-api-key-must-stay-out-of-config/);
  const serverControl = JSON.parse(serverAuth) as {
    connection?: unknown;
    lifecycleAuthorityMode?: string;
  };
  assert.deepEqual(
    {
      connection: serverControl.connection,
      lifecycleAuthorityMode: serverControl.lifecycleAuthorityMode,
    },
    {
      connection: {
        url: "http://127.0.0.1:43821",
        pid: 6101,
        processIdentity: "opencode-birth-6101",
      },
      lifecycleAuthorityMode: "typed",
    },
  );
});

test("Open Model launches OpenCode so a denied tool call does not end the turn", async () => {
  const { harness } = await spawnAdapter({
    permissionProfileId: "ask_before_write",
    launchPolicy: { permission: { "*": "allow", edit: "ask", bash: "ask" } },
  });
  const config = JSON.parse(harness.launches[0]!.env.OPENCODE_CONFIG_CONTENT ?? "{}") as Record<string, unknown>;
  assert.deepEqual(config.experimental, { continue_loop_on_deny: true });
});

test("Open Model sends the chosen effort only while the endpoint lists it for the model", async () => {
  clearOpenModelEffortCatalogCacheForTest();
  const efforts = (listed: string[] | null | "unreadable") => {
    const harness = createHarness();
    const base = harness.dependencies.fetch!;
    harness.dependencies.fetch = async (input, init) => new URL(input).pathname.endsWith("/models")
      ? listed === "unreadable" ? new Response("down", { status: 503 }) : Response.json({ data: [{ id: "openai/gpt-oss-120b", context_length: 131072, ...(listed ? { reasoning: { supported_efforts: listed } } : {}) }] })
      : base(input, init);
    return harness;
  };
  const request = (baseUrl: string): Partial<ProviderSpawnRequest> => ({
    model: "openai/gpt-oss-120b",
    reasoningEffort: "high",
    providerCredential: { apiKey: null, baseUrl, model: "openai/gpt-oss-120b", contextWindow: 131072 },
  });
  const modelOptions = (harness: ReturnType<typeof createHarness>) => {
    const config = JSON.parse(harness.launches[0]!.env.OPENCODE_CONFIG_CONTENT ?? "{}") as {
      provider: Record<string, { models: Record<string, { options: unknown }> }>;
    };
    return config.provider[OPEN_MODEL_OPENCODE_PROVIDER_ID]!.models["openai/gpt-oss-120b"]!.options;
  };

  const listed = await spawnAdapter(request("https://listed.example.test/v1"), efforts(["low", "medium", "high"]));
  assert.deepEqual(modelOptions(listed.harness), { reasoningEffort: "high" });
  assert.equal(listed.handle.launchNotices?.length ?? 0, 0);

  const unlisted = await spawnAdapter(request("https://unlisted.example.test/v1"), efforts(null));
  assert.deepEqual(modelOptions(unlisted.harness), {});
  assert.deepEqual(unlisted.handle.launchNotices, [
    "Reasoning effort high not used: the endpoint does not list it for this model, so the model's default applies.",
  ]);

  // A /models read that fails says nothing new: the effort checked when it was chosen is kept.
  const unreadable = await spawnAdapter(request("https://unreadable.example.test/v1"), efforts("unreadable"));
  assert.deepEqual(modelOptions(unreadable.harness), { reasoningEffort: "high" });
  assert.equal(unreadable.handle.launchNotices?.length ?? 0, 0);
  clearOpenModelEffortCatalogCacheForTest();
});

test("Open Model launches ask-before-write with native shell and edit approvals", async () => {
  const { harness } = await spawnAdapter({
    permissionProfileId: "ask_before_write",
    launchPolicy: { permission: { "*": "allow", edit: "ask", bash: "ask" } },
  });
  const config = JSON.parse(harness.launches[0]!.env.OPENCODE_CONFIG_CONTENT ?? "{}") as Record<string, unknown>;
  assert.deepEqual(config.permission, { "*": "allow", edit: "ask", bash: "ask" });
});

test("Open Model launches Auto asking as before and with nothing outside the project reachable", async () => {
  const permission = { "*": "allow", edit: "ask", bash: "ask", external_directory: "deny" };
  const { harness } = await spawnAdapter({ permissionProfileId: "auto_review", launchPolicy: { permission } });
  const config = JSON.parse(harness.launches[0]!.env.OPENCODE_CONFIG_CONTENT ?? "{}") as Record<string, unknown>;
  assert.deepEqual(config.permission, permission);
  for (const launchPolicy of [{ permission: { "*": "allow", edit: "ask", bash: "ask" } }, { permission: { "*": "allow" } }]) {
    await assert.rejects(spawnAdapter({ permissionProfileId: "auto_review", launchPolicy }), /permission-profile authority/);
  }
});

test("Open Model freezes typed lifecycle authority across spawn, attach, and resume", async () => {
  const { adapter, handle, harness, runtimeRoot } = await spawnAdapter({ lifecycleAuthorityMode: "typed" });
  const typedHandle = handle as ProviderHandle & { lifecycleAuthorityMode: string };
  const ref = {
    workAttemptId: handle.workAttemptId,
    providerContinuationId: handle.providerContinuationId!,
    providerConnection: handle.providerConnection,
    lifecycleAuthorityMode: "typed" as const,
  };
  assert.equal(typedHandle.lifecycleAuthorityMode, "typed");
  assert.equal(await adapter.attach(ref), handle);
  assert.equal(await adapter.attach({ ...ref, lifecycleAuthorityMode: undefined }), handle);

  const replacement = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot,
    dependencies: harness.dependencies,
    startTimeoutMs: LAUNCH_BUDGET_MS,
    turnTimeoutMs: 100,
  });
  const attached = await replacement.attach(ref);
  assert.ok(attached && !("state" in attached));
  const attachedObservations: NativeExecutionObservation[] = [];
  replacement.onExecution(attached, (event) => attachedObservations.push(event));
  assert.deepEqual(attachedObservations.map(({ fact }) => fact), [{
    domain: "runtime",
    kind: "state_changed",
    state: "ready",
    sideEffects: "none",
  }]);
  assert.equal(harness.launches.length, 1);
});

test("Open Model refuses to launch without an exact in-memory endpoint credential", async () => {
  const harness = createHarness();
  const adapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-opencode-no-credential-")),
    dependencies: harness.dependencies,
  });

  await assert.rejects(
    adapter.spawn(spawnRequest({ providerCredential: undefined })),
    /waiting for its desktop-held endpoint credential/,
  );
  assert.equal(harness.launches.length, 0);
});

test("Open Model refuses a fresh spawn without exact supervisor coordinates", async () => {
  const harness = createHarness();
  const adapter = new OpenModelProviderAdapter({
    binary: "/opt/letagents/opencode",
    runtimeRoot: await mkdtemp(join(tmpdir(), "letagents-opencode-no-session-")),
    dependencies: harness.dependencies,
  });

  await assert.rejects(
    adapter.spawn(spawnRequest({ supervisorWorkerSession: undefined })),
    /missing LETAGENTS_SUPERVISOR_AGENT_SESSION_ID/,
  );
  assert.equal(harness.launches.length, 0);
});

test("Open Model launch passes discovered model-specific limits to OpenCode", async () => {
  const credential = { ...spawnRequest().providerCredential!, contextWindow: undefined };
  const { harness } = await spawnAdapter({ providerCredential: credential });
  const config = JSON.parse(harness.launches[0]!.env.OPENCODE_CONFIG_CONTENT!);
  assert.deepEqual(config.provider["letagents-open-model"].models[credential.model].limit, { context: 262144, output: 8192 });
});

test("Open Model opens staged room files only when its running runtime may read outside its project", async () => {
  const full = await spawnAdapter({ permissionProfileId: "full_access" });
  const auto = await spawnAdapter({ permissionProfileId: "auto_review",
    launchPolicy: { permission: { "*": "allow", edit: "ask", bash: "ask", external_directory: "deny" } } });
  assert.deepEqual(full.adapter.roomTurnFileAccess(full.handle), { text: true, pdf: false });
  assert.equal(auto.adapter.roomTurnFileAccess(auto.handle), null, "Auto refuses every folder outside the project");
  assert.equal(full.adapter.roomTurnFileAccess(auto.handle), null, "a handle this adapter does not hold is not trusted");
  // After a daemon restart the served configuration decides.
  full.harness.setConfig({ model: "letagents-open-model/qwen/qwen3-coder", permission: { "*": "allow", external_directory: "deny" } });
  const replacement = new OpenModelProviderAdapter({ binary: "/opt/letagents/opencode", runtimeRoot: full.runtimeRoot,
    dependencies: full.harness.dependencies, startTimeoutMs: LAUNCH_BUDGET_MS, turnTimeoutMs: 100 });
  const attached = await replacement.attach({ workAttemptId: full.handle.workAttemptId,
    providerContinuationId: full.handle.providerContinuationId!, providerConnection: null });
  assert.ok(attached && !("state" in attached));
  assert.equal(replacement.roomTurnFileAccess(attached), null);
});
