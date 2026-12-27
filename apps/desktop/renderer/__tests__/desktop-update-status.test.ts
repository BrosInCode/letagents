import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import type { DesktopUpdateStatus } from "../../electron/ipc-types";
import {
  desktopUpdateSidebarPresentation,
  formatUpdateBytes,
} from "../src/domain/desktop-update-status";

function status(overrides: Partial<DesktopUpdateStatus> = {}): DesktopUpdateStatus {
  return {
    phase: "idle",
    currentVersion: "0.1.0",
    availableVersion: null,
    releaseName: null,
    releaseNotes: null,
    updateSize: null,
    downloadProgress: null,
    lastCheckedAt: null,
    error: null,
    failureStage: null,
    downloadAttempt: null,
    downloadAttemptLimit: null,
    unsupportedReason: null,
    releaseSigned: true,
    agentsSurviveInstall: true,
    canCheck: true,
    canInstall: false,
    ...overrides,
  };
}

test("sidebar turns the settings row into a compact live transfer instrument", () => {
  const downloading = desktopUpdateSidebarPresentation(status({
    phase: "downloading",
    availableVersion: "0.2.0",
    downloadProgress: { percent: 37.5, transferred: 39_321_600, total: 104_857_600, bytesPerSecond: 3_145_728 },
  }));
  assert.deepEqual(downloading, {
    active: true,
    title: "Downloading v0.2.0",
    detail: "38 MB of 100 MB · 3.0 MB/s",
    percent: 37.5,
    state: "downloading",
  });
  assert.equal(formatUpdateBytes(1_572_864), "1.5 MB");
});

test("sidebar update presentation stays inactive for routine checks and becomes the restart action when ready", () => {
  assert.equal(desktopUpdateSidebarPresentation(status({ phase: "checking" })).active, false);
  assert.deepEqual(desktopUpdateSidebarPresentation(status({
    phase: "ready",
    availableVersion: "0.2.0",
    canInstall: true,
  })), {
    active: true,
    title: "Update ready",
    detail: "v0.2.0 · Restart to install",
    percent: 100,
    state: "ready",
  });
});

test("update progress does not churn a live region or claim account navigation state", async () => {
  const [updatesPane, sidebar, updateRow] = await Promise.all([
    readFile(new URL("../src/components/desktop/settings/panes/SettingsUpdatesPane.vue", import.meta.url), "utf8"),
    readFile(new URL("../src/components/desktop/sidebar/DesktopSidebar.vue", import.meta.url), "utf8"),
    readFile(new URL("../src/components/desktop/sidebar/SidebarUpdateRow.vue", import.meta.url), "utf8"),
  ]);
  // Only the title is announced; the detail line with the transfer is outside the live region.
  const live = /<div class="update-status-title" role="status" aria-live="polite" aria-atomic="true">([\s\S]*?)<\/div>/.exec(updatesPane);
  assert.ok(live, "the title sits in a polite, atomic live region");
  assert.match(live[1]!, /<h2 :key="hero\.title">/);
  assert.doesNotMatch(live[1]!, /hero\.detail/);
  assert.equal((updatesPane.match(/aria-live/g) ?? []).length, 1);
  assert.match(updatesPane, /"Retry download"/);
  assert.match(sidebar, /<SidebarUpdateRow\s+v-if="updatePresentation\.active"/);
  assert.match(updateRow, /data-testid="sidebar-update-status"/);
  assert.doesNotMatch(sidebar, /:aria-current="!updatePresentation\.active/);
});
