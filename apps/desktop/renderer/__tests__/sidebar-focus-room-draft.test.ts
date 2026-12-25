import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";

import type { DesktopFocusRoomInfo, DesktopFocusRoomMutationResult } from "../../electron/ipc-types";
import type { RoomEntry } from "../src/components/desktop/types";
import {
  SIDEBAR_FOCUS_ROOM_NAME_MAX_LENGTH,
  focusIsFreeForField,
  sidebarFocusRoomDraftKeyAction,
  useSidebarFocusRoomDraft,
  type SidebarFocusRoomCreated,
} from "../src/composables/useSidebarFocusRoomDraft";

const source = (path: string) => readFileSync(fileURLToPath(new URL(`../src/${path}`, import.meta.url)), "utf8");

function parent(overrides: Partial<RoomEntry> = {}): RoomEntry {
  return {
    id: "room:git:letagents",
    type: "room",
    kind: "parent",
    roomIdentifier: "github.com/BrosInCode/letagents",
    title: "letagents",
    meta: "Git Room",
    sectionLabel: "Git Room",
    headline: "",
    description: "",
    latestMessageId: null,
    latestMessageAt: null,
    hasUnread: false,
    pinned: true,
    source: "account",
    ...overrides,
  };
}

function made(identifier: string, displayName: string): DesktopFocusRoomMutationResult {
  return {
    focusRoom: { roomId: identifier, identifier, displayName, focusKey: "release-notes" } as DesktopFocusRoomInfo,
    created: true,
    parentMessagePosted: false,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("sidebar focus room draft", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  it("sends the trimmed name for the right main room, then waits in place until the list holds the room", async () => {
    const calls: Array<[string, string]> = [];
    const created: SidebarFocusRoomCreated[] = [];
    const draft = useSidebarFocusRoomDraft({
      create: async (room, name) => { calls.push([room, name]); return made("focus_210", `Focus: ${name}`); },
      onCreated: (event) => created.push(event),
    });

    draft.start("project:git:letagents", parent());
    assert.equal(draft.draft.value?.status, "editing");
    draft.setName("  Release   notes ");
    await draft.submit();

    assert.deepEqual(calls, [["github.com/BrosInCode/letagents", "Release notes"]]);
    assert.equal(created.length, 1);
    assert.equal(created[0]?.projectId, "project:git:letagents");
    assert.equal(created[0]?.focusRoom.identifier, "focus_210");
    assert.equal(created[0]?.open, true);
    assert.equal(draft.draft.value?.status, "created");
    assert.equal(draft.draft.value?.createdRoomIdentifier, "focus_210");

    // The sidebar calls finish once the real row is listed.
    draft.finish();
    assert.equal(draft.draft.value, null);
  });

  it("lets the typed row go after a while if the room list never brings the room", async () => {
    const draft = useSidebarFocusRoomDraft({
      create: async () => made("focus_211", "Focus: Slow list"),
      onCreated: () => undefined,
    });
    draft.start("p", parent());
    draft.setName("Slow list");
    await draft.submit();
    mock.timers.tick(9_999);
    assert.equal(draft.draft.value?.status, "created");
    mock.timers.tick(1);
    assert.equal(draft.draft.value, null);
  });

  it("keeps the name and shows why when the server says no, and sends nothing twice while busy", async () => {
    const pending = deferred<DesktopFocusRoomMutationResult>();
    let calls = 0;
    const draft = useSidebarFocusRoomDraft({
      create: () => { calls += 1; return pending.promise; },
      onCreated: () => assert.fail("nothing was made"),
    });
    draft.start("p", parent());
    draft.setName("Flaky deploys");
    const submitting = draft.submit();
    assert.equal(draft.draft.value?.status, "creating");
    draft.setName("changed while sending");
    void draft.submit();
    draft.cancel();
    assert.equal(calls, 1);
    assert.equal(draft.draft.value?.name, "Flaky deploys");

    pending.reject(new Error("You need to join this room first."));
    await submitting;
    assert.equal(draft.draft.value?.status, "editing");
    assert.equal(draft.draft.value?.name, "Flaky deploys");
    assert.equal(draft.draft.value?.error, "You need to join this room first.");

    draft.setName("Flaky deploys!");
    assert.equal(draft.draft.value?.error, null, "typing clears the error");
  });

  it("sends nothing for an empty name, and Escape fades the row out before it goes", async () => {
    let calls = 0;
    const draft = useSidebarFocusRoomDraft({
      create: async () => { calls += 1; return made("x", "x"); },
      onCreated: () => undefined,
    });
    draft.start("p", parent());
    draft.setName("   ");
    await draft.submit();
    assert.equal(calls, 0);
    assert.equal(draft.draft.value?.status, "editing");

    assert.equal(draft.cancel()?.id, "room:git:letagents", "Escape gets the main room to give focus back to");
    assert.equal(draft.draft.value?.status, "closing");
    mock.timers.tick(120);
    assert.equal(draft.draft.value, null);
  });

  it("closes at once under reduced motion", () => {
    const draft = useSidebarFocusRoomDraft({
      create: async () => made("x", "x"),
      onCreated: () => undefined,
      reducedMotion: () => true,
    });
    draft.start("p", parent());
    // The field is gone at once, yet Escape still learns which row takes focus back.
    assert.equal(draft.cancel()?.id, "room:git:letagents");
    assert.equal(draft.draft.value, null);
  });

  it("does not cancel or move focus while the room is being made", async () => {
    const pending = deferred<DesktopFocusRoomMutationResult>();
    const draft = useSidebarFocusRoomDraft({ create: () => pending.promise, onCreated: () => undefined });
    draft.start("p", parent());
    draft.setName("Busy");
    const submitting = draft.submit();
    assert.equal(draft.cancel(), null);
    assert.equal(draft.draft.value?.status, "creating");
    pending.resolve(made("focus_213", "Focus: Busy"));
    await submitting;
  });

  it("forgets the closing fade when the room leaves the sidebar", () => {
    const draft = useSidebarFocusRoomDraft({ create: async () => made("x", "x"), onCreated: () => undefined });
    draft.start("p", parent());
    draft.cancel();
    mock.timers.tick(120);
    assert.equal(draft.closedProjectId.value, "p");
    draft.discard();
    assert.equal(draft.closedProjectId.value, null);
  });

  it("keeps what was typed when New focus room is chosen again on the same room", () => {
    const draft = useSidebarFocusRoomDraft({ create: async () => made("x", "x"), onCreated: () => undefined });
    draft.start("p", parent());
    draft.setName("Half typed");
    const sequence = draft.draft.value?.sequence;
    assert.equal(draft.draft.value?.focusRequest, 0);
    draft.start("p", parent());
    assert.equal(draft.draft.value?.name, "Half typed");
    assert.equal(draft.draft.value?.sequence, sequence);
    assert.equal(draft.draft.value?.focusRequest, 1, "the field asks for the caret again");

    draft.start("q", parent({ id: "room:other", roomIdentifier: "other" }));
    assert.equal(draft.draft.value?.projectId, "q");
    assert.equal(draft.draft.value?.name, "");
  });

  it("makes but does not open a room whose row the person already left for another draft", async () => {
    const pending = deferred<DesktopFocusRoomMutationResult>();
    const created: SidebarFocusRoomCreated[] = [];
    const draft = useSidebarFocusRoomDraft({ create: () => pending.promise, onCreated: (event) => created.push(event) });
    draft.start("p", parent());
    draft.setName("First");
    const first = draft.submit();
    draft.start("q", parent({ id: "room:other", roomIdentifier: "other" }));
    pending.resolve(made("focus_212", "Focus: First"));
    await first;
    assert.equal(created[0]?.open, false);
    assert.equal(draft.draft.value?.projectId, "q");
    assert.equal(draft.draft.value?.status, "editing");
  });

  it("tells the person when a create fails after its field was replaced, since no field is left to show it", async () => {
    const pending = deferred<DesktopFocusRoomMutationResult>();
    const lost: Array<[string, string]> = [];
    const draft = useSidebarFocusRoomDraft({
      create: () => pending.promise,
      onCreated: () => assert.fail("nothing was made"),
      onLostFailure: (name, detail) => lost.push([name, detail]),
    });
    draft.start("p", parent());
    draft.setName("Release notes");
    const first = draft.submit();
    draft.start("q", parent({ id: "room:other", roomIdentifier: "other" }));
    pending.reject(new Error("Could not reach LetAgents."));
    await first;
    assert.deepEqual(lost, [["Release notes", "Could not reach LetAgents."]]);
    assert.equal(draft.draft.value?.projectId, "q", "the new field is left as it is");
    assert.equal(draft.draft.value?.error, null);
  });

  it("shows a failure in the field itself, not twice, while the field is still there", async () => {
    let lostCalls = 0;
    const draft = useSidebarFocusRoomDraft({
      create: async () => { throw new Error("No."); },
      onCreated: () => undefined,
      onLostFailure: () => { lostCalls += 1; },
    });
    draft.start("p", parent());
    draft.setName("Here");
    await draft.submit();
    assert.equal(draft.draft.value?.error, "No.");
    assert.equal(lostCalls, 0);
  });

  it("never starts without a server room to hang from", () => {
    const draft = useSidebarFocusRoomDraft({ create: async () => made("x", "x"), onCreated: () => undefined });
    draft.start("p", parent({ roomIdentifier: null }));
    assert.equal(draft.draft.value, null);
  });

  it("leaves Enter and Escape to an input method that is still composing", () => {
    const key = (key: string, extra: Partial<KeyboardEvent> = {}) => ({ key, isComposing: false, keyCode: 0, ...extra });
    assert.equal(sidebarFocusRoomDraftKeyAction(key("Enter"), "editing"), "submit");
    assert.equal(sidebarFocusRoomDraftKeyAction(key("Escape"), "editing"), "escape");
    // Japanese: Enter accepts the converted text, Escape drops a candidate.
    assert.equal(sidebarFocusRoomDraftKeyAction(key("Enter", { isComposing: true }), "editing"), null);
    assert.equal(sidebarFocusRoomDraftKeyAction(key("Escape", { isComposing: true }), "editing"), null);
    // Safari and older Chromium end composition with keyCode 229 and isComposing false.
    assert.equal(sidebarFocusRoomDraftKeyAction(key("Enter", { keyCode: 229 }), "editing"), null);
    // While the room is made, neither key does anything.
    assert.equal(sidebarFocusRoomDraftKeyAction(key("Enter"), "creating"), null);
    assert.equal(sidebarFocusRoomDraftKeyAction(key("Escape"), "creating"), null);
    assert.equal(sidebarFocusRoomDraftKeyAction(key("a"), "editing"), null);
  });

  it("gives the field focus back after an error only if the person has not moved on", () => {
    const body = {} as Element;
    const field = {} as Element;
    const composer = {} as Element;
    assert.equal(focusIsFreeForField(field, body, field), true);
    assert.equal(focusIsFreeForField(body, body, field), true);
    assert.equal(focusIsFreeForField(null, body, field), true);
    assert.equal(focusIsFreeForField(composer, body, field), false);
  });

  it("caps the name where the server would cut \"Focus: <name>\" short", () => {
    assert.equal(`Focus: ${"x".repeat(SIDEBAR_FOCUS_ROOM_NAME_MAX_LENGTH)}`.length, 64);
  });
});

describe("sidebar focus room draft rendering contract", () => {
  const sidebar = source("components/desktop/sidebar/DesktopSidebar.vue");
  const orderList = source("components/desktop/sidebar/SidebarRoomOrderList.ts");
  const contextMenus = source("composables/useSidebarContextMenus.ts");
  const draftRow = source("composables/useSidebarFocusRoomDraftRow.ts");
  const row = source("components/desktop/sidebar/SidebarFocusRoomDraft.vue");

  it("puts the name field first in both the pinned and the room lists, and opens a group that has no rooms yet", () => {
    assert.equal(sidebar.match(/<SidebarFocusRoomDraft\s+v-if="focusRoomDraftFor\(project\)"[\s\S]*?\/>\s*<SidebarChildRoom/g)?.length, 2);
    assert.equal(sidebar.match(/v-if="!projectIsCollapsed\(project\.id\) && \(projectChildRooms\(project\)\.length \|\| focusRoomDraftFor\(project\)\)"/g)?.length, 2);
  });

  it("swaps the field for the real row in one render, with no frame where both show", () => {
    assert.match(orderList, /dataset\?\.instantLeave\s*\?\s*done\(\)/);
    assert.match(sidebar, /data-instant-leave="true"/);
    assert.match(draftRow, /draft\.createdRoomIdentifier && projectListsRoom\(project, draft\.createdRoomIdentifier\) \? null : draft/);
  });

  it("makes the room through the existing focus room call and reports it to the app", () => {
    assert.match(draftRow, /desktopIpc\.room\.createAdHocFocusRoom\(parentRoomIdentifier, name\)/);
    assert.match(contextMenus, /"new-focus-room": \(\) => startFocusRoomDraft\(menu\.entry, menu\.projectId\)/);
    assert.match(source("App.vue"), /@focus-room-created="handleSidebarFocusRoomCreated"/);
  });

  it("is a labelled field: its keys go through the key rule, Escape gives focus back to the main room", () => {
    assert.match(row, /:aria-label="`New focus room in \$\{parentTitle\}`"/);
    assert.match(row, /@keydown="handleKeydown"/);
    assert.match(row, /sidebarFocusRoomDraftKeyAction\(event, props\.draft\.status\)/);
    assert.match(row, /role="alert"/);
    assert.equal(sidebar.match(/@escape="escapeFocusRoomDraft"/g)?.length, 2);
    assert.match(draftRow, /const parent = focusRoomDraft\.cancel\(\);\s*if \(parent\) sidebarRow\(parent\.id\)/);
  });

  it("gives focus to the main room's row when the field goes another way while it has the caret", () => {
    assert.match(draftRow, /watch\(\(\) => focusRoomDraft\.draft\.value, \(next, previous\) => \{\s*if \(!previous \|\| next\) return;/);
    // Focus still inside the leaving field (a child list closing around it) counts as free.
    assert.match(draftRow, /if \(active && active !== document\.body && !field\.contains\(active\)\) return;\s*sidebarRow\(parentId\)/);
    assert.match(draftRow, /onLostFailure: \(name, detail\) => pushActionToast\(`Focus room “\$\{name\}” was not created\. \$\{detail\}`, "error"\)/);
  });

  it("puts the caret back on a second New focus room and moves focus to the new room's row after the swap", () => {
    assert.match(row, /watch\(\(\) => props\.draft\.focusRequest, \(\) => void nextTick\(focusInput\)\)/);
    assert.match(draftRow, /if \(state === "listed"\) finishListedFocusRoomDraft\(\)/);
    assert.match(draftRow, /if \(room\) sidebarRow\(room\.id\)\?\.focus\(\{ preventScroll: true \}\)/);
  });

  it("keeps an empty field open when the person only switches to another app", () => {
    assert.match(row, /function handleBlur\(\): void \{\s*if \(typeof document !== "undefined" && !document\.hasFocus\(\)\) return;/);
  });
});
