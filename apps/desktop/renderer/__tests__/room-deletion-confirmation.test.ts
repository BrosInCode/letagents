import assert from "node:assert/strict";
import test from "node:test";
import { ref } from "vue";
import type { DesktopRoomSnapshot } from "../../electron/ipc-types.js";
import { createAccountRoomLists } from "../src/composables/desktop-app-data/account-room-lists.js";
import { useDesktopAccountRoomSettings } from "../src/composables/useDesktopAccountRoomSettings.js";

test("room deletion requires the exact confirmation and cancelling does not invoke IPC", async () => {
  const calls: unknown[] = [];
  const previousWindow = globalThis.window;
  const previousStorage = globalThis.localStorage;
  globalThis.window = { letagentsDesktop: { room: { deleteAccountRoom: async (...args: unknown[]) => { calls.push(args); } } } } as never;
  globalThis.localStorage = { setItem() {} } as never;
  try {
    const state = useDesktopAccountRoomSettings({
      accountRooms: ref([]), settingsAccountRooms: ref([]), activeEntry: ref({} as never), loading: ref(false),
      recentRootRooms: ref([]), recentRootRoomsStorageKey: "test-delete-room", rootRoomSnapshot: ref(null), selectedRootRoomIdentifier: ref(null), selectedSnapshot: ref(null), settingsEntry: {} as never,
      openRoomSnapshot() {}, forgetRoom() {}, refresh: async () => {}, refreshAccountRooms: async () => {},
    });
    const target = { roomIdentifier: "test-room", displayName: "Test room" };
    state.deleteAccountRoom(target);
    assert.equal(state.pendingRoomDeletion.value?.roomIdentifier, "test-room");
    await state.confirmRoomDeletion("wrong");
    assert.equal(calls.length, 0);
    state.pendingRoomDeletion.value = null;
    await state.confirmRoomDeletion("test-room");
    assert.equal(calls.length, 0);
    state.deleteAccountRoom(target);
    await state.confirmRoomDeletion("test-room");
    assert.deepEqual(calls, [["test-room", "test-room"]]);
    assert.equal(state.pendingRoomDeletion.value, null);
  } finally { globalThis.window = previousWindow; globalThis.localStorage = previousStorage; }
});

test("deleting a sidebar child removes its row and returns an open child to its parent", async () => {
  const previousWindow = globalThis.window;
  const previousStorage = globalThis.localStorage;
  globalThis.window = { letagentsDesktop: { room: { deleteAccountRoom: async () => {} } } } as never;
  globalThis.localStorage = { setItem() {} } as never;
  try {
    for (const selectedRoom of ["parent-room", "focus-room"]) {
      const rootRoomSnapshot = ref({
        roomIdentifier: "parent-room",
        focusRooms: [{ identifier: "focus-room" }, { identifier: "keep-room" }],
      } as DesktopRoomSnapshot);
      const selectedSnapshot = ref({
        roomIdentifier: selectedRoom,
        focusRooms: selectedRoom === "parent-room" ? rootRoomSnapshot.value.focusRooms : [],
        messages: [{ id: "new-live-message" }],
        tasks: [{ id: "new-live-task" }],
      } as DesktopRoomSnapshot);
      const opened: string[] = [];
      const notices: string[] = [];
      const state = useDesktopAccountRoomSettings({
        accountRooms: ref([]), settingsAccountRooms: ref([]), activeEntry: ref({} as never), loading: ref(false),
        recentRootRooms: ref([]), recentRootRoomsStorageKey: "test-delete-room", rootRoomSnapshot,
        selectedRootRoomIdentifier: ref("parent-room"), selectedSnapshot, settingsEntry: {} as never,
        openRoomSnapshot: (snapshot) => { opened.push(snapshot.roomIdentifier!); },
        forgetRoom() {}, refresh: async () => {}, refreshAccountRooms: async () => {},
        notify: (message) => notices.push(message),
      });
      state.deleteAccountRoom({ roomIdentifier: "focus-room", displayName: "Focus room" });
      await state.confirmRoomDeletion("focus-room");
      assert.deepEqual(rootRoomSnapshot.value.focusRooms.map((room) => room.identifier), ["keep-room"]);
      assert.deepEqual(opened, selectedRoom === "focus-room" ? ["parent-room"] : []);
      if (selectedRoom === "parent-room") assert.deepEqual(selectedSnapshot.value.focusRooms, rootRoomSnapshot.value.focusRooms);
      assert.equal(selectedSnapshot.value.messages[0]?.id, "new-live-message");
      assert.equal(selectedSnapshot.value.tasks[0]?.id, "new-live-task");
      assert.deepEqual(notices, ["Deleted Focus room."]);
    }
  } finally { globalThis.window = previousWindow; globalThis.localStorage = previousStorage; }
});


test("successful parent deletion navigates away, while a failed deletion keeps the warning", async () => {
  const oldWindow = globalThis.window, oldStorage = globalThis.localStorage;
  let fail = true, navigated = 0;
  globalThis.window = { letagentsDesktop: { room: { deleteAccountRoom: async () => { if (fail) throw new Error("Error invoking remote method 'desktop:room:delete-account-room': DesktopApiError: RiverFox is still in this room. Disconnect or retire it before deleting the room."); } } } } as never;
  globalThis.localStorage = { setItem() {} } as never;
  try {
    const state = useDesktopAccountRoomSettings({
      accountRooms: ref([]), settingsAccountRooms: ref([]), activeEntry: ref({} as never), loading: ref(false),
      recentRootRooms: ref([]), recentRootRoomsStorageKey: "test", rootRoomSnapshot: ref(null), selectedRootRoomIdentifier: ref("parent"), selectedSnapshot: ref(null), settingsEntry: {} as never,
      openRoomSnapshot() {}, forgetRoom() {}, refresh: async () => {}, refreshAccountRooms: async () => {},
      onActiveRoomDeleted: async () => { navigated++; },
    });
    state.deleteAccountRoom({ roomIdentifier: "parent", displayName: "Parent" });
    await state.confirmRoomDeletion("parent");
    assert.equal(state.pendingRoomDeletion.value?.roomIdentifier, "parent");
    assert.equal(state.settingsFeedback.value?.message, "RiverFox is still in this room. Disconnect or retire it before deleting the room.");
    assert.equal(navigated, 0);
    fail = false;
    await state.confirmRoomDeletion("parent");
    assert.equal(navigated, 1);
    assert.equal(state.pendingRoomDeletion.value, null);
  } finally { globalThis.window = oldWindow; globalThis.localStorage = oldStorage; }
});

test("a room that was left or deleted leaves both lists before the list is read again", async (t) => {
  const oldWindow = globalThis.window, oldStorage = globalThis.localStorage;
  globalThis.window = { confirm: () => true, letagentsDesktop: { room: { deleteAccountRoom: async () => {}, leaveAccountRoom: async () => {} } } } as never;
  globalThis.localStorage = { setItem() {} } as never;
  t.after(() => { globalThis.window = oldWindow; globalThis.localStorage = oldStorage; });
  const entry = (roomIdentifier: string, focusRooms: string[] = []) =>
    ({ roomIdentifier, displayName: roomIdentifier, focusRooms: focusRooms.map((id) => ({ roomIdentifier: id })) });
  for (const [action, gone, expected] of [
    ["leave", "parent", [["other", []]]], ["delete", "parent", [["other", []]]],
    ["delete", "focus", [["parent", ["keep"]], ["other", []]]],
  ] as const) {
    const lists = [ref([entry("parent", ["focus", "keep"]), entry("other")]), ref([entry("parent", ["focus", "keep"]), entry("other")])] as const;
    const shown = () => lists.map((list) => list.value.map((room) => [room.roomIdentifier, room.focusRooms.map((focus) => focus.roomIdentifier)]));
    let atRefresh: unknown = null;
    const { forgetRoom } = createAccountRoomLists({ accountRooms: lists[0] as never, settingsAccountRooms: lists[1] as never, authStatus: ref(null) });
    const state = useDesktopAccountRoomSettings({
      forgetRoom, accountRooms: lists[0] as never, settingsAccountRooms: lists[1] as never, activeEntry: ref({} as never), loading: ref(false),
      recentRootRooms: ref([]), recentRootRoomsStorageKey: "test", rootRoomSnapshot: ref(null), selectedRootRoomIdentifier: ref(null), selectedSnapshot: ref(null), settingsEntry: {} as never,
      openRoomSnapshot() {}, refresh: async () => {}, refreshAccountRooms: async () => { atRefresh = shown(); },
    });
    if (action === "leave") await state.leaveAccountRoom(entry(gone) as never);
    else {
      state.deleteAccountRoom(entry(gone));
      await state.confirmRoomDeletion(gone);
    }
    assert.deepEqual(atRefresh, [expected, expected], `${action} ${gone}`);
  }
});
