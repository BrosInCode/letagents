import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";

const mainSource = readFileSync(
  fileURLToPath(new URL("../main/ipc.ts", import.meta.url)),
  "utf8",
);

const domainSources = {
  app: readDomainSource("app"),
  maintenance: readDomainSource("maintenance"),
  authSetup: readDomainSource("auth-setup"),
  asks: readDomainSource("asks"),
  rental: readDomainSource("rental"),
  rooms: readDomainSource("rooms"),
  repos: readDomainSource("repos"),
  supervisor: readDomainSource("supervisor"),
  workers: readDomainSource("workers"),
};

const expectedDirectChannels = [
  "desktop:agent-commit-identity:get-settings",
  "desktop:agent-commit-identity:set-use-host-git-identity",
  "desktop:app-agent:get-settings-status",
  "desktop:app-agent:list-actions",
  "desktop:app-agent:run",
  "desktop:app-agent:save-settings",
  "desktop:app:close-workspace-review",
  "desktop:app:get-github-pull-request-stats",
  "desktop:app:get-info",
  "desktop:app:open-credential-storage",
  "desktop:app:open-external-url",
  "desktop:app:open-github-url",
  "desktop:app:open-workspace-file",
  "desktop:app:read-workspace-review",
  "desktop:app:read-workspace-review-page",
  "desktop:app:resolve-workspace-files",
  "desktop:asks:act",
  "desktop:asks:can-give",
  "desktop:asks:cant-help",
  "desktop:asks:create",
  "desktop:asks:decide",
  "desktop:asks:give",
  "desktop:asks:list-mine",
  "desktop:asks:list-models",
  "desktop:asks:list-room",
  "desktop:asks:preview",
  "desktop:asks:take-pending-link",
  "desktop:asks:workspace",
  "desktop:auth:cancel-device-flow",
  "desktop:auth:get-status",
  "desktop:auth:open-verification",
  "desktop:auth:poll-device-flow",
  "desktop:auth:sign-out",
  "desktop:auth:start-device-flow",
  "desktop:chat-storage:create-local-room",
  "desktop:chat-storage:fork-room-to-local",
  "desktop:chat-storage:get-room-storage",
  "desktop:chat-storage:get-settings",
  "desktop:chat-storage:publish-local-room",
  "desktop:chat-storage:set-mode",
  "desktop:chat-storage:set-room-mode",
  "desktop:chat-storage:sync-local-room",
  "desktop:demos:get-settings",
  "desktop:demos:set-cdn-libraries",
  "desktop:diagnostics:get-snapshot",
  "desktop:maintenance:restart",
  "desktop:maintenance:status",
  "desktop:notifications:activate",
  "desktop:notifications:get-status",
  "desktop:notifications:set-badge-count",
  "desktop:notifications:set-enabled",
  "desktop:notifications:take-pending-activation",
  "desktop:open-model:get-settings-status",
  "desktop:open-model:save-settings",
  "desktop:repos:connect-project",
  "desktop:repos:create-project",
  "desktop:repos:create-worktree",
  "desktop:repos:disconnect-project",
  "desktop:repos:get-status",
  "desktop:repos:list-project-bindings",
  "desktop:repos:migrate-project-bindings",
  "desktop:repos:open-room",
  "desktop:repos:pick-project-parent",
  "desktop:repos:pick-room",
  "desktop:repos:share-connect-origin",
  "desktop:repos:share-context",
  "desktop:repos:share-create-repository",
  "desktop:repos:share-prepare-git",
  "desktop:repos:share-undo-origin",
  "desktop:repos:start-status-watch",
  "desktop:repos:stop-status-watch",
  "desktop:room-invites:cancel",
  "desktop:room-invites:create",
  "desktop:room-invites:list",
  "desktop:room-invites:list-rooms",
  "desktop:room-members:decide-join-request",
  "desktop:room-members:list",
  "desktop:room-members:list-account-join-requests",
  "desktop:room-members:list-join-requests",
  "desktop:room-members:remove",
  "desktop:room-members:request-join",
  "desktop:room-members:set-role",
  "desktop:room:account-unread",
  "desktop:room:add-demo-mark",
  "desktop:room:add-task",
  "desktop:room:add-wake-webhook-rule",
  "desktop:room:archive-agents",
  "desktop:room:archive-focus-room",
  "desktop:room:assign-board-manager",
  "desktop:room:cancel-wake-rule",
  "desktop:room:capture-demo-markup",
  "desktop:room:choose-attachments",
  "desktop:room:conclude-focus-room",
  "desktop:room:create-ad-hoc-focus-room",
  "desktop:room:create-invite-room",
  "desktop:room:create-message-reminder",
  "desktop:room:create-task-focus-room",
  "desktop:room:decide-board-intent",
  "desktop:room:delete-account-room",
  "desktop:room:delete-content",
  "desktop:room:delete-message-reminder",
  "desktop:room:delete-outgoing-message",
  "desktop:room:deletion-preview",
  "desktop:room:discard-attachment",
  "desktop:room:download-attachment",
  "desktop:room:get-account-activity",
  "desktop:room:get-agent-guidelines",
  "desktop:room:get-artifacts",
  "desktop:room:get-board-governance",
  "desktop:room:get-board-planning",
  "desktop:room:get-conversation-routing",
  "desktop:room:get-expressions",
  "desktop:room:get-github-event-filter",
  "desktop:room:get-github-events",
  "desktop:room:get-github-integration-status",
  "desktop:room:get-history-summary-setting",
  "desktop:room:get-latest-messages",
  "desktop:room:get-live-metadata",
  "desktop:room:get-message",
  "desktop:room:get-message-info",
  "desktop:room:get-message-link-previews",
  "desktop:room:get-message-pins",
  "desktop:room:get-message-reactions",
  "desktop:room:get-message-receipts",
  "desktop:room:get-message-reminders",
  "desktop:room:get-messages-after",
  "desktop:room:get-messages-before",
  "desktop:room:get-notification-preference",
  "desktop:room:get-pull-request-diff",
  "desktop:room:get-reasoning-session",
  "desktop:room:get-reply-order",
  "desktop:room:get-snapshot",
  "desktop:room:get-suggested-reply",
  "desktop:room:get-task-mentions",
  "desktop:room:get-thread",
  "desktop:room:get-threads",
  "desktop:room:get-wake-rules",
  "desktop:room:inline-demo-anchor-at",
  "desktop:room:knowledge",
  "desktop:room:knowledge-create",
  "desktop:room:knowledge-revise",
  "desktop:room:leave-account-room",
  "desktop:room:list-account-rooms",
  "desktop:room:list-demo-marks",
  "desktop:room:list-notification-preferences",
  "desktop:room:list-outgoing-messages",
  "desktop:room:list-wake-webhook-agents",
  "desktop:room:live-demo-join",
  "desktop:room:live-demo-leave",
  "desktop:room:live-demo-send",
  "desktop:room:mark-thread-read",
  "desktop:room:memory-history",
  "desktop:room:needs-you",
  "desktop:room:needs-you-room",
  "desktop:room:open-github-install",
  "desktop:room:open-html-demo",
  "desktop:room:poll-agent-work",
  "desktop:room:prepare-inline-html-demo",
  "desktop:room:read-attachment-text",
  "desktop:room:release-board-manager",
  "desktop:room:release-inline-html-demo",
  "desktop:room:remove-demo-mark",
  "desktop:room:rename",
  "desktop:room:repair-stream-delivery",
  "desktop:room:report-read",
  "desktop:room:report-typing",
  "desktop:room:resolve-gif",
  "desktop:room:restart-account-activity",
  "desktop:room:restore-wake-rule",
  "desktop:room:run-task-review-worker-action",
  "desktop:room:run-task-worker-action",
  "desktop:room:save-outgoing-message",
  "desktop:room:search-gifs",
  "desktop:room:search-messages",
  "desktop:room:send-message",
  "desktop:room:set-agent-guidelines",
  "desktop:room:set-board-manager-mode",
  "desktop:room:set-conversation-routing",
  "desktop:room:set-expressions",
  "desktop:room:set-github-event-filter",
  "desktop:room:set-history-summary-setting",
  "desktop:room:set-inline-demo-width",
  "desktop:room:set-message-pin",
  "desktop:room:set-message-reaction",
  "desktop:room:set-notification-preference",
  "desktop:room:set-reply-order",
  "desktop:room:stage-chosen-attachments",
  "desktop:room:stage-dropped-attachment-contents",
  "desktop:room:start-stream",
  "desktop:room:stop-account-activity",
  "desktop:room:stop-stream",
  "desktop:room:take-pending-link",
  "desktop:room:test-wake-rule",
  "desktop:room:update-account-room",
  "desktop:room:update-board-planning",
  "desktop:room:update-focus-room-settings",
  "desktop:room:update-outgoing-message",
  "desktop:room:update-task",
  "desktop:room:update-task-lease",
  "desktop:room:update-task-review-lease",
  "desktop:setup:complete-mcp-onboarding",
  "desktop:setup:get-mcp-install-state",
  "desktop:setup:install-mcp-server",
  "desktop:setup:install-mcp-servers",
  "desktop:supervisor-grant:get",
  "desktop:supervisor-grant:get-storage-status",
  "desktop:supervisor-grant:provision",
  "desktop:supervisor-grant:revoke",
  "desktop:supervisor:apply-agent-configuration",
  "desktop:supervisor:commit-room-move",
  "desktop:supervisor:control-turn",
  "desktop:supervisor:create-agent",
  "desktop:supervisor:decide-host-approval",
  "desktop:supervisor:get-agent-configuration",
  "desktop:supervisor:get-agent-inspector-detail",
  "desktop:supervisor:get-current-room-move",
  "desktop:supervisor:get-launch-events",
  "desktop:supervisor:get-retirement-status",
  "desktop:supervisor:get-room-move",
  "desktop:supervisor:get-service-snapshot",
  "desktop:supervisor:get-status",
  "desktop:supervisor:list-agents",
  "desktop:supervisor:list-host-approvals",
  "desktop:supervisor:list-host-tool-rules",
  "desktop:supervisor:prepare-room-move",
  "desktop:supervisor:purge-agent",
  "desktop:supervisor:read-attempt",
  "desktop:supervisor:reconnect-agent",
  "desktop:supervisor:recover-agent-runtime",
  "desktop:supervisor:resolve-turn-control",
  "desktop:supervisor:restore-agent-conversation",
  "desktop:supervisor:retire-agent",
  "desktop:supervisor:retry-room-delivery",
  "desktop:supervisor:revoke-host-tool-rule",
  "desktop:supervisor:set-agent-home-harness",
  "desktop:supervisor:set-agent-live-sharing",
  "desktop:supervisor:set-desired-state",
  "desktop:supervisor:skip-room-delivery",
  "desktop:supervisor:stop-background-command",
  "desktop:supervisor:update-agent-configuration",
  "desktop:supervisor:watch-agent-stream",
  "desktop:supervisor:watch-background-commands",
  "desktop:updates:cancel-install",
  "desktop:updates:check",
  "desktop:updates:get-status",
  "desktop:updates:install",
  "desktop:workers:cancel-provider-sign-in",
  "desktop:workers:list",
  "desktop:workers:list-agent-provider-models",
  "desktop:workers:list-agent-providers",
  "desktop:workers:run-agent-provider-preflight",
  "desktop:workers:run-agent-provider-setup",
  "desktop:workers:start-provider-sign-in",
  "desktop:workers:submit-provider-sign-in-code",
] as const;

function readDomainSource(domain: string): string {
  return readFileSync(
    fileURLToPath(new URL(`../main/ipc-handlers/${domain}.ts`, import.meta.url)),
    "utf8",
  );
}

function registeredChannels(source: string): string[] {
  return Array.from(
    source.matchAll(/targetIpcMain\.handle\(\s*["']([^"']+)/g),
    (match) => match[1],
  );
}

test("desktop IPC composition root delegates without owning channel behavior", () => {
  assert.doesNotMatch(mainSource, /targetIpcMain\.handle/);
  for (const registrar of [
    "registerDesktopAuthAndSetupIpcHandlers",
    "registerDesktopAppIpcHandlers",
    "registerDesktopAskIpcHandlers",
    "registerDaemonMaintenanceIpcHandlers",
    "registerDesktopRoomIpcHandlers",
    "registerDesktopRentalDomainIpcHandlers",
    "registerDesktopRepoIpcHandlers",
    "registerDesktopSupervisorIpcHandlers",
    "registerDesktopWorkerIpcHandlers",
  ]) {
    assert.equal(
      mainSource.match(new RegExp(`${registrar}\\(targetIpcMain\\)`, "g"))?.length,
      1,
      `${registrar} must be composed exactly once`,
    );
  }
});

test("desktop IPC channels are unique across bounded domain registrars", () => {
  const channels = Object.values(domainSources).flatMap(registeredChannels);
  const duplicates = channels.filter(
    (channel, index) => channels.indexOf(channel) !== index,
  );

  assert.deepEqual(
    [...channels].sort(),
    expectedDirectChannels,
    "the native capability inventory changed",
  );
  assert.deepEqual(duplicates, []);
});

test("rental IPC domain delegates to the existing rental capability registrar", () => {
  assert.equal(
    domainSources.rental.match(
      /registerDesktopRentalIpcHandlers\(targetIpcMain,/g,
    )?.length,
    1,
  );
});

test("rental registration defers recovery and host startup to one explicit application start", async () => {
  const calls: string[] = [];
  const unexpected = () => { throw new Error("registration performed a lifecycle operation"); };
  const mocks = [
    mock.module("../rental-handlers.js", { namedExports: {
      registerDesktopRentalIpcHandlers: () => { calls.push("handlers"); },
    } }),
    mock.module("../rental/api-client.js", { namedExports: { RentalApiClient: class {} } }),
    mock.module("../rental/launch-coordinator.js", { namedExports: { RentalLaunchCoordinator: class {
      async recover() { calls.push("recovery"); }
    } } }),
    mock.module("../rental/provider-event-poller.js", { namedExports: {
      RentalProviderEventPoller: class {}, setActiveRentalProviderEventPoller: () => {},
    } }),
    mock.module("../rental/provider-host-manager.js", { namedExports: {
      RentalProviderHostManager: class {}, setActiveRentalProviderHostManager: () => { calls.push("host"); },
    } }),
    mock.module("../rental/renter-trigger.js", { namedExports: { RenterTriggerRuntime: class {} } }),
    mock.module("../main/agents/providers.js", { namedExports: { runDesktopAgentProviderPreflight: unexpected } }),
    mock.module("../main/agents/state.js", { namedExports: { getOrCreateDesktopHostId: unexpected } }),
    mock.module("../main/auth.js", { namedExports: { readStoredAuth: unexpected } }),
    mock.module("#provider-runtime/paths.js", { namedExports: { apiUrl: "http://127.0.0.1:9" } }),
    mock.module("../main/room-stream.js", { namedExports: {
      emitRoomStreamEvent: unexpected, getActiveRoomIdentifier: unexpected,
    } }),
    mock.module("../main/supervisor-daemon.js", { namedExports: { supervisorDaemonClient: { async isMaintenanceHeld() { return false; } } } }),
    mock.module("../main/window.js", { namedExports: { emitToMainWindow: unexpected } }),
  ];
  try {
    const { registerDesktopRentalDomainIpcHandlers } = await import("../main/ipc-handlers/rental.js");
    const start = registerDesktopRentalDomainIpcHandlers({} as never);
    assert.deepEqual(calls, ["handlers"], "registration cannot own background lifecycle work");
    start();
    start();
    await Promise.resolve();
    assert.deepEqual(calls, ["handlers", "recovery", "host"], "initial recovery and manager start happen once");
  } finally { for (const stub of mocks.reverse()) stub.restore(); }
});

test("application registers startup preparation before rental recovery without delaying the window", async () => {
  const calls: string[] = [];
  let beforeUpdateQuit: (() => void) | undefined;
  let ready!: () => Promise<void>;
  let releasePreparation!: () => void;
  const preparation = new Promise<void>((resolve) => { releasePreparation = resolve; });
  let releaseDaemon!: () => void;
  const daemonReady = new Promise<void>((resolve) => { releaseDaemon = resolve; });
  let backgroundDone!: () => void;
  const reconciled = new Promise<void>((resolve) => { backgroundDone = resolve; });
  const mockApp = { once: (_name: string, handler: () => Promise<void>) => { ready = handler; },
    on() {}, setName() {}, setAppUserModelId() {}, isPackaged: true };
  const previousSmoke = process.env.LETAGENTS_PACKAGED_SUPERVISOR_SMOKE;
  delete process.env.LETAGENTS_PACKAGED_SUPERVISOR_SMOKE;
  const mocks = [
    mock.module("electron", { namedExports: { app: mockApp, autoUpdater: { on(event: string, handler: () => void) { if (event === "before-quit-for-update") beforeUpdateQuit = handler; } },
      protocol: { registerSchemesAsPrivileged() {}, handle() {} } } }),
    mock.module("../main/ipc.js", { namedExports: { registerDesktopIpcHandlers: () => {
      calls.push("register");
      return () => { calls.push("rental-start"); };
    } } }),
    mock.module("#provider-runtime/desktop-shell-environment.js", { namedExports: {
      startDesktopShellEnvironmentHydration: () => preparation,
    } }),
    mock.module("../main/supervisor-daemon.js", { namedExports: { supervisorDaemonClient: {
      async isMaintenanceHeld() { return false; },
      async ensureRunning(prerequisite: Promise<void>) {
        calls.push("startup-registered");
        assert.ok(prerequisite instanceof Promise);
        await prerequisite;
        calls.push("native-start");
        await daemonReady;
      },
    } } }),
    mock.module("../main/supervisor-grant-coordinator.js", { namedExports: { supervisorGrantCoordinator: {
      async reconcileDesiredRunning() { calls.push("grants"); backgroundDone(); },
    } } }),
    mock.module("../main/notifications.js", { namedExports: {
      initializeDesktopNotifications: async () => {}, prepareDesktopNotificationLaunch() {}, prepareDesktopNotifications() {}, setDesktopNotificationBadgeCount() {},
    } }),
    mock.module("../main/attachments.js", { namedExports: { handleAttachmentProtocolRequest() {} } }),
    mock.module("../main/ask-links.js", { namedExports: { claimDesktopInstance: () => true, registerAskLinks() {} } }),
    mock.module("../main/company-links.js", { namedExports: { prepareCompanyLinks() {} } }),
    mock.module("../main/menu.js", { namedExports: { configureApplicationMenu() {} } }),
    mock.module("#provider-runtime/paths.js", { namedExports: { attachmentProtocolScheme: "fixture", htmlDemoProtocolScheme: "fixture-demo", pageProtocolScheme: "fixture-page", workspaceRoot: "/fixture" } }),
    mock.module("../main/room-stream.js", { namedExports: {
      setExecutionDelegationInvalidationHandler() {}, stopDesktopRoomStream: async () => {},
    } }),
    mock.module("../main/smoke.js", { namedExports: { configureDesktopSmokeEnvironment() {}, seedDesktopSmokeState() {} } }),
    mock.module("../main/window.js", { namedExports: {
      createWindow: () => { calls.push("window"); }, hasOpenWindows: () => true, allowMainWindowQuit() { calls.push("allow-quit"); }, focusMainWindow() {},
    } }),
    mock.module("../main/updates.js", { namedExports: { initializeDesktopUpdates() {}, stopDesktopUpdates() {} } }),
    mock.module("../rental/provider-host-manager.js", { namedExports: { stopActiveRentalProviderHostManager: async () => {} } }),
    mock.module("../rental/provider-event-poller.js", { namedExports: { stopActiveRentalProviderEventPoller: async () => {} } }),
    mock.module("../main/agents/provider-sign-in.js", { namedExports: { desktopProviderSignIn: { cancelAll() {} } } }),
  ];
  try {
    await import("../main.js");
    assert.ok(beforeUpdateQuit, "native updater must release the close guard before window close");
    beforeUpdateQuit();
    assert.equal(calls.pop(), "allow-quit");
    assert.deepEqual(calls, ["register"]);
    await ready();
    // macOS and Windows start the supervisor daemon at launch; Linux does not.
    const daemonStarts = process.platform === "darwin" || process.platform === "win32";
    assert.deepEqual(calls, daemonStarts
      ? ["register", "startup-registered", "rental-start", "window"]
      : ["register", "rental-start", "window"]);
    releasePreparation();
    releaseDaemon();
    if (daemonStarts) {
      await reconciled;
      assert.deepEqual(calls.slice(-2), ["native-start", "grants"]);
    }
  } finally {
    releasePreparation(); releaseDaemon();
    for (const stub of mocks.reverse()) stub.restore();
    if (previousSmoke === undefined) delete process.env.LETAGENTS_PACKAGED_SUPERVISOR_SMOKE;
    else process.env.LETAGENTS_PACKAGED_SUPERVISOR_SMOKE = previousSmoke;
  }
});

test("desktop IPC channel prefixes stay in their owning domains", () => {
  const expectedPrefixes: Record<keyof typeof domainSources, string[]> = {
    asks: ["desktop:asks:"],
    app: [
      "desktop:app:",
      "desktop:updates:",
      "desktop:notifications:",
      "desktop:demos:",
      "desktop:app-agent:",
      "desktop:open-model:",
      "desktop:agent-commit-identity:",
    ],
    authSetup: [
      "desktop:auth:",
      "desktop:setup:",
      "desktop:supervisor-grant:",
    ],
    rental: [],
    maintenance: ["desktop:maintenance:"],
    rooms: ["desktop:room:", "desktop:room-members:", "desktop:room-invites:", "desktop:chat-storage:"],
    repos: ["desktop:repos:"],
    supervisor: ["desktop:supervisor:"],
    workers: ["desktop:workers:", "desktop:diagnostics:"],
  };

  for (const [domain, source] of Object.entries(domainSources) as Array<
    [keyof typeof domainSources, string]
  >) {
    for (const channel of registeredChannels(source)) {
      assert.ok(
        expectedPrefixes[domain].some((prefix) => channel.startsWith(prefix)),
        `${channel} is registered in the wrong IPC domain (${domain})`,
      );
    }
  }
});

test("host approval sender accepts only the live trusted main frame", async () => {
  let destroyed = false;
  let closeWindow: ((event: { preventDefault(): void }) => void) | undefined;
  let hidden = false;
  let shown = 0;
  let contentsDestroyed = false;
  const frame = { url: "http://127.0.0.1:4310/room" };
  const contents = { mainFrame: frame, isDestroyed: () => contentsDestroyed,
    setWindowOpenHandler: () => {}, on: () => {}, openDevTools: () => {} };
  const windowOptions: Array<{ webPreferences?: Record<string, unknown> }> = [];
  const inlineDemoHosts: unknown[] = [];
  const roomPageHosts: unknown[] = [];
  const mocks = [
    mock.module("electron", { defaultExport: { app: {}, BrowserWindow: class {
      webContents = contents;
      constructor(options: { webPreferences?: Record<string, unknown> }) { windowOptions.push(options); }
      isDestroyed() { return destroyed; }
      async loadURL() {}
      on(event: string, listener: typeof closeWindow) { if (event === "close") closeWindow = listener; }
      hide() { hidden = true; }
      show() { if (destroyed) throw new Error("Object has been destroyed"); shown += 1; }
      focus() { if (destroyed) throw new Error("Object has been destroyed"); }
    } } }),
    mock.module("#provider-runtime/paths.js", { namedExports: { devServerUrl: "http://127.0.0.1:4310",
      rendererDistPath: "/test/index.html" } }),
    mock.module("../main/electron-main-dir.js", { namedExports: { electronMainDir: "/test" } }),
    mock.module("../main/external-url.js", { namedExports: { openExternalWebUrl: async () => {} } }),
    mock.module("../main/attachments/html-demo-inline.js", { namedExports: {
      installInlineHtmlDemoHost: (window: unknown) => { inlineDemoHosts.push(window); },
    } }),
    mock.module("../main/pages/page-host.js", { namedExports: {
      installRoomPageHost: (window: unknown) => { roomPageHosts.push(window); },
    } }),
  ];
  try {
    const { assertHostApprovalSender, createWindow, allowMainWindowQuit, focusMainWindow } = await import("../main/window.js");
    const event = { sender: contents, senderFrame: frame } as never;
    assert.throws(() => assertHostApprovalSender(event), /main application window/);
    createWindow();
    // The webview tag is on only together with the host that refuses every non-demo webview.
    assert.equal(windowOptions[0]?.webPreferences?.webviewTag, true);
    assert.equal(inlineDemoHosts.length, 1);
    assert.equal((inlineDemoHosts[0] as { webContents?: unknown }).webContents, contents);
    assert.equal(roomPageHosts.length, 1, "room pages share the same webview router");
    let prevented = false;
    closeWindow?.({ preventDefault: () => { prevented = true; } });
    assert.equal(hidden, process.platform === "darwin");
    assert.equal(prevented, process.platform === "darwin");
    allowMainWindowQuit();
    prevented = false;
    closeWindow?.({ preventDefault: () => { prevented = true; } });
    assert.equal(prevented, false, "explicit quit must still close the window");
    assert.doesNotThrow(() => assertHostApprovalSender(event));
    assert.throws(() => assertHostApprovalSender({ sender: {}, senderFrame: frame } as never), /main application window/);
    assert.throws(() => assertHostApprovalSender({ sender: contents, senderFrame: { ...frame } } as never), /main application window/);
    assert.throws(() => assertHostApprovalSender({ sender: contents, senderFrame: null } as never), /main application window/);
    frame.url = "https://attacker.example/room";
    assert.throws(() => assertHostApprovalSender(event), /trusted application page/);
    frame.url = "http://127.0.0.1:4311/room";
    assert.throws(() => assertHostApprovalSender(event), /trusted application page/);
    frame.url = "http://127.0.0.1:4310/room";
    contentsDestroyed = true;
    assert.throws(() => assertHostApprovalSender(event), /main application window/);
    contentsDestroyed = false;
    focusMainWindow();
    assert.equal(shown, 1, "a live main window is shown");
    destroyed = true;
    assert.throws(() => assertHostApprovalSender(event), /main application window/);
    assert.doesNotThrow(() => focusMainWindow(), "a destroyed main window is skipped, not shown");
    assert.equal(shown, 1);
  } finally { for (const stub of mocks.reverse()) stub.restore(); }
});

test("auth/setup IPC wakes grant recovery only from authorization and reports native storage availability", async () => {
  let authorized: () => void = () => { throw new Error("authorized callback was not registered"); };
  let invalidated: () => void = () => { throw new Error("invalidated callback was not registered"); };
  let recoveryWakes = 0;
  let demoCacheClears = 0;
  let liveReconnects = 0;
  let organizationRegistrations = 0;
  let storageAvailable = false;
  const storageObservations: boolean[] = [];
  const unexpected = () => { throw new Error("unexpected auth/setup operation"); };
  const mocks = [
    mock.module("../main/organizations.js", { namedExports: {
      registerOrganizationIpcHandlers: () => { organizationRegistrations += 1; },
    } }),
    mock.module("../main/auth.js", { namedExports: {
      cancelDeviceAuthFlow: unexpected, getDesktopAuthStatus: unexpected, pollDeviceAuthFlow: unexpected,
      signOutDesktopAuth: unexpected, startDeviceAuthFlow: unexpected,
      setAuthAuthorizedHandler: (handler: () => void) => { authorized = handler; },
      setAuthInvalidatedHandler: (handler: () => void) => { invalidated = handler; },
    } }),
    mock.module("../main/mcp-setup.js", { namedExports: {
      buildMcpInstallState: unexpected, completeMcpOnboarding: unexpected, installLetAgentsMcpServer: unexpected,
      installLetAgentsMcpServers: unexpected, refreshInstalledLetAgentsMcpServerAuth: async () => {},
    } }),
    mock.module("../main/notifications.js", { namedExports: {
      refreshDesktopNotificationRegistration: async () => {}, unregisterDesktopNotificationAccount: async () => {},
    } }),
    mock.module("../main/rooms.js", { namedExports: { clearJoinedRoomInfoCache: () => {} } }),
    mock.module("../main/attachments/html-demo-inline.js", { namedExports: {
      clearInlineHtmlDemoCache: () => { demoCacheClears += 1; },
    } }),
    mock.module("../main/rooms/live-demo.js", { namedExports: { reconnectLiveDemos: () => { liveReconnects += 1; } } }),
    mock.module("../main/external-url.js", { namedExports: { openAllowedExternalUrl: unexpected } }),
    mock.module("../main/supervisor-grant.js", { namedExports: {
      getDesktopSupervisorGrantMetadata: unexpected, provisionDesktopSupervisorGrant: unexpected,
      revokeDesktopSupervisorGrant: unexpected,
      getDesktopSupervisorGrantStorageStatus: () => ({ available: storageAvailable, detail: "native probe", canOpenCredentialStorage: false }),
    } }),
    mock.module("../main/supervisor-grant-coordinator.js", { namedExports: { supervisorGrantCoordinator: {
      scheduleCredentialRecovery: () => { recoveryWakes += 1; },
      observeSecureStorageAvailability: (available: boolean) => { storageObservations.push(available); },
    } } }),
  ];
  try {
    const { registerDesktopAuthAndSetupIpcHandlers } = await import("../main/ipc-handlers/auth-setup.js");
    const handlers = new Map<string, () => Promise<unknown>>();
    registerDesktopAuthAndSetupIpcHandlers({ handle: (channel: string, handler: () => Promise<unknown>) => handlers.set(channel, handler) } as never);
    assert.equal(organizationRegistrations, 1);
    assert.equal(recoveryWakes, 0, "registration is not an auth recovery event");
    assert.equal(demoCacheClears, 0);
    invalidated();
    assert.equal(recoveryWakes, 0, "sign-out cannot activate agents");
    assert.equal(demoCacheClears, 1, "demo files downloaded with the old sign-in are forgotten");
    assert.equal(liveReconnects, 1, "live demo sockets opened with the old sign-in connect again");
    authorized();
    assert.equal(recoveryWakes, 1);
    assert.equal(demoCacheClears, 2, "and again when an account signs in");
    assert.equal(liveReconnects, 2);
    const probe = handlers.get("desktop:supervisor-grant:get-storage-status");
    assert.ok(probe);
    assert.deepEqual(await probe(), { available: false, detail: "native probe", canOpenCredentialStorage: false });
    storageAvailable = true;
    assert.deepEqual(await probe(), { available: true, detail: "native probe", canOpenCredentialStorage: false });
    await probe();
    assert.deepEqual(storageObservations, [false, true, true], "native results, not renderer claims, feed transition deduplication");
  } finally {
    for (const stub of mocks.reverse()) stub.restore();
  }
});
