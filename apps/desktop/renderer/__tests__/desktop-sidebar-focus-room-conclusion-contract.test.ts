import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { appSource as readAppSource } from "./app-source";
import { roomShellSource as readRoomShellSource } from "./room-shell-source";

function source(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
}

const appSource = readAppSource();
const sidebarSource = source("../src/components/desktop/sidebar/DesktopSidebar.vue");
const contextMenusSource = source("../src/composables/useSidebarContextMenus.ts");
const dialogSource = source("../src/components/desktop/sidebar/SidebarFocusRoomConclusionDialog.vue");
const quickCloseSource = source("../src/components/desktop/controls/FocusRoomQuickCloseOption.vue");
const roomDetailsSource = source("../src/components/desktop/content/RoomDetailsView.vue");
const roomShellSource = readRoomShellSource();
const settingsSource = source("../src/composables/useDesktopAccountRoomSettings.ts");
const mainFocusRoomsSource = source("../../electron/main/rooms/focus-rooms.ts");

describe("desktop sidebar focus room conclusion contract", () => {
  it("wires the context action through the sidebar and app-owned dialog", () => {
    assert.match(sidebarSource, /"conclude-focus-room": \[entry: RoomEntry\]/);
    assert.match(contextMenusSource, /emit\("conclude-focus-room", menu\.entry\)/);
    assert.match(appSource, /@conclude-focus-room="openSidebarFocusRoomConclusion"/);
    assert.match(appSource, /<SidebarFocusRoomConclusionDialog/);
    assert.match(appSource, /@submit="submitSidebarFocusRoomConclusion"/);
  });

  it("keeps the dialog accessible and task closeout complete", () => {
    assert.match(dialogSource, /role="dialog"/);
    assert.match(dialogSource, /aria-modal="true"/);
    assert.match(dialogSource, /@keydown\.esc\.stop\.prevent="requestClose"/);
    assert.match(dialogSource, /trapFocusInDialog\(event, dialogElement\.value\)/);
    assert.match(dialogSource, /v-if="taskLinked && !quickClose"/);
    assert.match(dialogSource, /details\.artifact/);
    assert.match(dialogSource, /details\.next_owner/);
    assert.match(dialogSource, /details\.review_state/);
    assert.match(dialogSource, /details\.blocker_state/);
    assert.match(dialogSource, /details\.parent_task_next/);
    assert.match(dialogSource, /role="alert"/);
  });

  it("offers the same explicit quick-close option in both conclusion surfaces", () => {
    assert.match(quickCloseSource, />Quick close</);
    assert.match(quickCloseSource, /linked parent task will remain unchanged/);
    assert.match(dialogSource, /test-id="sidebar-focus-room-quick-close"/);
    assert.match(dialogSource, /v-if="!quickClose" class="focus-room-conclusion-field"/);
    assert.match(roomDetailsSource, /test-id="focus-room-quick-close"/);
    assert.match(roomDetailsSource, /input\.quickClose/);
    assert.match(settingsSource, /input\.quickClose/);
  });

  it("uses the existing conclusion IPC, refreshes state, and preserves retryable errors", () => {
    assert.match(settingsSource, /desktopIpc\.room\.concludeFocusRoom\(/);
    assert.match(settingsSource, /await options\.refresh\(\)/);
    assert.match(settingsSource, /return \{ ok: false, error \}/);
    assert.match(appSource, /sidebarFocusRoomConclusionError\.value = result\.error/);
    assert.match(appSource, /sidebarFocusRoomConclusionReturnFocusId\.value = parent\?\.id \|\| null/);
  });

  it("routes every Room Details closeout through shared input and a full sidebar refresh", () => {
    assert.doesNotMatch(roomDetailsSource, /window\.prompt/);
    assert.doesNotMatch(roomDetailsSource, /artifact: "Manual close"/);
    assert.match(roomDetailsSource, /emit\("request-focus-room-conclusion", focusRoom\)/);
    assert.match(roomDetailsSource, /await props\.onFocusRoomConcluded\?\.\(\{/);
    assert.match(roomDetailsSource, /resultSubmitted\.value = true/);
    assert.doesNotMatch(roomDetailsSource, /setFeedback\("Result shared\.", "success"\)/);
    assert.match(roomShellSource, /@request-focus-room-conclusion="emit\('request-focus-room-conclusion', \$event\)"/);
    assert.match(roomShellSource, /:on-focus-room-concluded="onFocusRoomConcluded"/);
    assert.match(appSource, /:on-focus-room-concluded="handleRoomDetailsFocusRoomConcluded"/);
    assert.match(
      appSource,
      /async function handleRoomDetailsFocusRoomConcluded[\s\S]*?await (?:app\.)?refresh\(\)[\s\S]*?(?:app\.)?handleSidebarEntrySelected\(parentAfterRefresh\)/,
    );
  });

  it("announces a dialog result once and only after its exit animation", () => {
    const concludeAction = settingsSource.match(
      /async function concludeSidebarFocusRoom[\s\S]*?(?=\n  async function togglePinSidebarRoom)/,
    )?.[0] || "";
    assert.ok(concludeAction);
    assert.doesNotMatch(concludeAction, /reportSidebarRoomAction/);
    assert.match(dialogSource, /@after-leave="handleAfterLeave"/);
    assert.match(dialogSource, /emit\("after-leave"\)/);
    assert.match(appSource, /@after-leave="handleSidebarFocusRoomConclusionAfterLeave"/);
    assert.match(appSource, /if \(toast\) (?:app\.)?pushActionToast\(toast\.message, toast\.state\)/);
  });

  it("uses the app session for human Focus Room actions", () => {
    assert.match(
      mainFocusRoomsSource,
      /conclusion_details: conclusionDetails,[\s\S]*?quick_close: quickClose,/,
    );
    assert.doesNotMatch(mainFocusRoomsSource, /desktop_human_client|X-LetAgents-Desktop-Client/);
    assert.match(mainFocusRoomsSource, /import \{ apiFetch \} from "..\/auth.js"/);
  });

  it("removes displacement for reduced-motion users", () => {
    assert.match(
      dialogSource,
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*?transform: none;/,
    );
    assert.doesNotMatch(dialogSource, /transition:\s*all\b/);
  });
});
