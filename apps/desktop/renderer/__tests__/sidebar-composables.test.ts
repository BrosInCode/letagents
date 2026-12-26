// The sidebar's composables on their own, without DesktopSidebar.vue.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { effectScope, nextTick, reactive, type EffectScope } from "vue";
import type { ProjectGroup, RoomEntry } from "../src/components/desktop/types";
import { useSidebarProjectGroups } from "../src/composables/useSidebarProjectGroups";
import { useSidebarRoomReorder } from "../src/composables/useSidebarRoomReorder";
import { useSidebarRoomSelection } from "../src/composables/useSidebarRoomSelection";

function room(id: string, extra: Partial<RoomEntry> = {}): RoomEntry {
  return {
    id, type: "room", kind: "parent", roomIdentifier: id, title: id, meta: "", sectionLabel: "", headline: "", description: "",
    latestMessageId: null, latestMessageAt: null, hasUnread: false, pinned: false, source: "account", ...extra,
  };
}

function project(id: string, children: string[] = [], pinned = false): ProjectGroup {
  return {
    id, roomName: id, parent: room(id, { pinned }),
    branchRooms: children.map((child) => room(child, { kind: "branch", parentRoomIdentifier: id })), focusRooms: [],
  };
}

let scope: EffectScope | null = null;
afterEach(() => { scope?.stop(); scope = null; });
function run<T>(setup: () => T): T {
  scope = effectScope();
  return scope.run(setup)!;
}

function sidebarProps() {
  const projectEntries = [project("pinned", [], true), project("alpha", ["alpha-1", "alpha-2"]), project("beta", ["beta-1"])];
  return reactive({
    projectEntries, activeEntry: projectEntries[1]!.branchRooms[0]!, pinnedCollapsed: false, roomsCollapsed: false,
    collapsedProjects: {} as Record<string, boolean>, selectionActive: false, selectedEntryIds: [] as string[], batchActionBusy: null as string | null,
  });
}

describe("sidebar project groups", () => {
  it("lists only the open room's project in zen mode, with an open state of its own", () => {
    const props = sidebarProps();
    const events: unknown[][] = [];
    const calls: string[] = [];
    const groups = run(() => useSidebarProjectGroups(props, (...event: unknown[]) => { events.push(event); }, {
      beforeZenToggle: () => { calls.push("before"); }, onZenProjectGone: () => { calls.push("gone"); },
    }));
    assert.deepEqual(groups.pinnedProjectEntries.value.map((entry) => entry.id), ["pinned"]);
    groups.toggleProject("alpha");
    assert.deepEqual(events, [["toggle-project", "alpha"]], "the app owns the normal list's open state");

    groups.toggleZenMode();
    assert.deepEqual(calls, ["before"]);
    assert.deepEqual(groups.pinnedProjectEntries.value, []);
    assert.deepEqual(groups.roomProjectEntries.value.map((entry) => entry.id), ["alpha"]);
    groups.toggleProject("alpha");
    assert.equal(groups.projectIsCollapsed("alpha"), true);
    assert.equal(events.length, 1, "zen mode keeps its open state to itself");
  });

  it("ends zen mode when its project leaves the sidebar", async () => {
    const props = sidebarProps();
    let gone = 0;
    const groups = run(() => useSidebarProjectGroups(props, () => undefined, { beforeZenToggle: () => undefined, onZenProjectGone: () => { gone += 1; } }));
    groups.toggleZenMode();
    props.projectEntries = [];
    await nextTick();
    assert.equal(groups.zenMode.value, false);
    assert.equal(gone, 1);
  });
});

function listedGroups(props: ReturnType<typeof sidebarProps>) {
  return useSidebarProjectGroups(props, () => undefined, { beforeZenToggle: () => undefined, onZenProjectGone: () => undefined });
}

describe("sidebar room selection", () => {
  it("selects the rows on screen from the last clicked room to a Shift-clicked one", () => {
    const props = sidebarProps();
    props.selectionActive = true;
    props.collapsedProjects = { beta: true };
    const events: unknown[][] = [];
    const selection = run(() => useSidebarRoomSelection(props, (...event: unknown[]) => { events.push(event); }, {
      groups: listedGroups(props), visibleProjectChildRooms: (entry) => entry.branchRooms,
    }));
    const click = (extra: Partial<MouseEvent> = {}) => ({ metaKey: false, ctrlKey: false, shiftKey: false, ...extra }) as MouseEvent;
    assert.equal(selection.handleSelectionActivation(click(), props.projectEntries[1]!.parent), true);
    assert.equal(selection.handleSelectionActivation(click({ shiftKey: true }), props.projectEntries[2]!.parent), true);
    assert.deepEqual(events, [
      ["toggle-entry-selection", "alpha"],
      ["set-entry-selection", ["alpha", "alpha-1", "alpha-2", "beta"], true],
    ]);
  });
});

describe("sidebar room reorder", () => {
  it("moves a project with Alt and an arrow key inside its own section, and says so", async () => {
    const props = sidebarProps();
    const events: unknown[][] = [];
    const reorder = run(() => useSidebarRoomReorder(props, (...event: unknown[]) => { events.push(event); }, {
      groups: listedGroups(props), visibleProjectChildRooms: (entry) => entry.branchRooms, onDragStart: () => undefined,
    }));
    const key = (name: string) => ({ key: name, altKey: true, preventDefault() {}, stopPropagation() {} }) as KeyboardEvent;
    reorder.handleParentReorderKeydown(key("ArrowDown"), props.projectEntries[1]!);
    await nextTick();
    assert.deepEqual(events, [["reorder-parent-room", { sourceProjectId: "alpha", targetProjectId: "beta", placement: "after" }]]);
    assert.equal(reorder.reorderAnnouncement.value, "alpha moved after beta.");
    reorder.handleParentReorderKeydown(key("ArrowUp"), props.projectEntries[1]!);
    await nextTick();
    assert.equal(events.length, 1, "a pinned project is not its neighbour");
    assert.equal(reorder.reorderAnnouncement.value, "alpha is already first in this group.");
  });
});
