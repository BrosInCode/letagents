import { readWorkspaceReview, readWorkspaceReviewPage, closeWorkspaceReview } from '../workspace-review.js';
import { resolveWorkspaceFileLinks, openWorkspaceFile, openLocalSourceFile } from "../workspace-file-links.js";
import { assertHostApprovalSender } from "../window.js";
import electron from "electron";
import type { IpcMain } from "electron";
import { homedir } from "node:os";

import type {
  DesktopAppAgentRunInput,
  DesktopAppAgentRunResult,
  DesktopAppAgentSaveSettingsInput,
  DesktopAppAgentSettingsStatus,
  DesktopAppInfo,
  DesktopOpenModelSaveSettingsInput,
  DesktopOpenModelSettingsStatus,
  DesktopAgentCommitIdentitySettings,
  DesktopUpdateStatus,
} from "../../ipc-types.js";
import { getAppAgentSettingsStatus, saveAppAgentSettings } from "../app-agent/settings.js";
import { listDesktopAppAgentActions, runDesktopAppAgent } from "../app-agent/runner.js";
import { getOpenModelSettingsStatus, saveOpenModelSettings } from "#provider-runtime/agents/open-model-settings.js";
import {
  getManagedAgentCommitIdentitySettings,
  setManagedAgentCommitUsesHostIdentity,
} from "#provider-runtime/agents/managed-agent-commit-identity.js";
import { getDesktopDemoSettings, setDesktopDemoCdnLibraries } from "../attachments/html-demo-session.js";
import { openDesktopCredentialStorage } from "../credential-storage.js";
import { openAllowedExternalUrl, openExternalWebUrl } from "../external-url.js";
import { getGitHubPullRequestStats } from "../github-pr-stats.js";
import {
  activateDesktopNotificationTarget,
  getDesktopNotificationStatus,
  setDesktopNotificationBadgeCount,
  setDesktopNotificationsEnabled,
  takePendingDesktopNotificationActivation,
} from "../notifications.js";
import { apiUrl, workspaceRoot } from "#provider-runtime/paths.js";
import { supervisedAgentsSupported, type DesktopPlatformCapabilities } from "../platform-capabilities.js";
import { desktopUpdater } from "../updates.js";

const { app } = electron as typeof import("electron");

/** `supervisedAgentsSupported` is false where agents cannot run. */
type DesktopAppInfoWithCapabilities = DesktopAppInfo & Pick<DesktopPlatformCapabilities, "supervisedAgentsSupported">;

const reviewSenders = new Set<number>();

export function registerDesktopAppIpcHandlers(targetIpcMain: IpcMain): void {
  targetIpcMain.handle("desktop:app:read-workspace-review", async (event, input) => {
    assertHostApprovalSender(event);
    const sender = event.sender, owner = sender.id;
    if (!reviewSenders.has(owner)) {
      reviewSenders.add(owner);
      sender.on('render-process-gone', () => { void closeWorkspaceReview(owner); });
      sender.on('did-start-navigation', (_, __, isInPlace, isMainFrame) => { if (isMainFrame && !isInPlace) void closeWorkspaceReview(owner); });
      sender.once('destroyed', () => { reviewSenders.delete(owner); void closeWorkspaceReview(owner); });
    }
    return readWorkspaceReview(owner, input);
  });
  targetIpcMain.handle("desktop:app:read-workspace-review-page", async (event, input) => {
    assertHostApprovalSender(event);
    return readWorkspaceReviewPage(event.sender.id, input);
  });
  targetIpcMain.handle("desktop:app:close-workspace-review", async (event, input) => {
    assertHostApprovalSender(event);
    if (typeof input?.requestId !== 'string') throw new Error('Invalid review.');
    return closeWorkspaceReview(event.sender.id, input.requestId);
  });
  targetIpcMain.handle("desktop:app:resolve-workspace-files", async (event, input) => {
    assertHostApprovalSender(event);
    return resolveWorkspaceFileLinks(input);
  });
  targetIpcMain.handle("desktop:app:open-workspace-file", async (event, input) => {
    assertHostApprovalSender(event);
    return openWorkspaceFile(input, openLocalSourceFile, openExternalWebUrl);
  });
  targetIpcMain.handle(
    "desktop:app:get-info",
    async (): Promise<DesktopAppInfoWithCapabilities> => ({
      appName: "LetAgents Desktop",
      appVersion: app.getVersion(),
      platform: process.platform,
      supervisedAgentsSupported: supervisedAgentsSupported(),
      versions: {
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
      },
      workspaceRoot,
      homePath: homedir(),
      apiUrl,
    }),
  );
  targetIpcMain.handle(
    "desktop:updates:get-status",
    async (): Promise<DesktopUpdateStatus> => desktopUpdater.getStatus(),
  );
  targetIpcMain.handle(
    "desktop:updates:check",
    async (): Promise<DesktopUpdateStatus> => desktopUpdater.check(),
  );
  targetIpcMain.handle(
    "desktop:updates:install",
    async (): Promise<DesktopUpdateStatus> => desktopUpdater.install(),
  );
  targetIpcMain.handle(
    "desktop:updates:cancel-install",
    async (): Promise<DesktopUpdateStatus> => desktopUpdater.cancelInstall(),
  );
  targetIpcMain.handle("desktop:notifications:set-badge-count", (event, count: unknown) => {
    assertHostApprovalSender(event);
    setDesktopNotificationBadgeCount(count);
  });
  targetIpcMain.handle("desktop:notifications:activate", (event, target: unknown) => {
    assertHostApprovalSender(event);
    return activateDesktopNotificationTarget(target);
  });
  targetIpcMain.handle("desktop:demos:get-settings", async () => getDesktopDemoSettings());
  targetIpcMain.handle("desktop:demos:set-cdn-libraries", async (event, enabled: unknown) => {
    try {
      assertHostApprovalSender(event);
    } catch {
      throw new Error("Only the LetAgents window can change demo settings.");
    }
    return setDesktopDemoCdnLibraries(enabled);
  });
  targetIpcMain.handle("desktop:notifications:get-status", async () => getDesktopNotificationStatus());
  targetIpcMain.handle(
    "desktop:notifications:set-enabled",
    async (_event, enabled: boolean) => setDesktopNotificationsEnabled(enabled === true),
  );
  targetIpcMain.handle(
    "desktop:notifications:take-pending-activation",
    async () => takePendingDesktopNotificationActivation(),
  );
  targetIpcMain.handle(
    "desktop:app:open-github-url",
    async (_event, url: string): Promise<void> => {
      await openAllowedExternalUrl(url, ["github.com"]);
    },
  );
  targetIpcMain.handle(
    "desktop:app:open-external-url",
    async (_event, url: string): Promise<void> => {
      await openExternalWebUrl(url);
    },
  );
  targetIpcMain.handle(
    "desktop:app:open-credential-storage",
    async (): Promise<void> => openDesktopCredentialStorage(),
  );
  targetIpcMain.handle(
    "desktop:app:get-github-pull-request-stats",
    async (_event, url: string) => getGitHubPullRequestStats(url),
  );
  targetIpcMain.handle(
    "desktop:app-agent:get-settings-status",
    async (): Promise<DesktopAppAgentSettingsStatus> =>
      getAppAgentSettingsStatus(),
  );
  targetIpcMain.handle(
    "desktop:app-agent:save-settings",
    async (
      _event,
      input: DesktopAppAgentSaveSettingsInput,
    ): Promise<DesktopAppAgentSettingsStatus> => saveAppAgentSettings(input),
  );
  targetIpcMain.handle(
    "desktop:app-agent:list-actions",
    async () => listDesktopAppAgentActions(),
  );
  targetIpcMain.handle(
    "desktop:app-agent:run",
    async (
      _event,
      input: DesktopAppAgentRunInput,
    ): Promise<DesktopAppAgentRunResult> => runDesktopAppAgent(input),
  );
  targetIpcMain.handle(
    "desktop:open-model:get-settings-status",
    async (): Promise<DesktopOpenModelSettingsStatus> =>
      getOpenModelSettingsStatus(),
  );
  targetIpcMain.handle(
    "desktop:open-model:save-settings",
    async (
      _event,
      input: DesktopOpenModelSaveSettingsInput,
    ): Promise<DesktopOpenModelSettingsStatus> => saveOpenModelSettings(input),
  );
  targetIpcMain.handle(
    "desktop:agent-commit-identity:get-settings",
    async (): Promise<DesktopAgentCommitIdentitySettings> => getManagedAgentCommitIdentitySettings(),
  );
  targetIpcMain.handle(
    "desktop:agent-commit-identity:set-use-host-git-identity",
    async (_event, useHostGitIdentity: unknown): Promise<DesktopAgentCommitIdentitySettings> =>
      setManagedAgentCommitUsesHostIdentity(useHostGitIdentity === true),
  );
}
