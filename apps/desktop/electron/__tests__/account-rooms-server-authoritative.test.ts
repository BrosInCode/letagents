import assert from "node:assert/strict";
import test from "node:test";

import { createElectronTestEnv } from "./harness.js";

createElectronTestEnv({
  prefix: "letagents-account-rooms-",
  paths: ["state", "localChatDb"],
});

const {
  createLocalRoom,
  linkLocalRoomToCloud,
  setLocalRoomPinned,
  setLocalRoomArchived,
  getLocalRoomIncludingArchived,
} = await import("../main/rooms/local-store.js");
const { listDesktopAccountRooms, updateDesktopAccountRoom, getDesktopRoomDeletionPreview, deleteDesktopAccountRoom } = await import(
  "../main/rooms/account-rooms.js"
);

type RecordedFetch = { url: string; method: string; body: unknown };

/**
 * Replace globalThis.fetch with a recorder that answers the account-room
 * endpoints apiFetch talks to. Returns the recorded calls plus a restore hook.
 */
function installFetchRecorder(handler: {
  rooms?: Record<string, unknown>[];
  patchResponse?: (roomId: string, body: Record<string, unknown>) => Record<string, unknown>;
}): { calls: RecordedFetch[]; restore: () => void } {
  const previous = globalThis.fetch;
  const calls: RecordedFetch[] = [];
  const stub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (init?.method || "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    const jsonResponse = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    if (url.includes("/account/rooms")) {
      if (method === "GET") {
        return jsonResponse({ rooms: handler.rooms ?? [] });
      }
      if (method === "PATCH") {
        const match = url.match(/\/account\/rooms\/([^/?]+)/);
        const roomId = match ? decodeURIComponent(match[1]) : "";
        const payload = handler.patchResponse
          ? handler.patchResponse(roomId, body ?? {})
          : { room_id: roomId, ...(body ?? {}) };
        return jsonResponse(payload);
      }
    }
    return jsonResponse({ error: `unexpected ${method} ${url}` }, 500);
  }) as typeof fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = stub;
  return {
    calls,
    restore: () => {
      if (globalThis.fetch === stub) globalThis.fetch = previous;
    },
  };
}

function cloudRoomPayload(
  roomIdentifier: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    room_id: roomIdentifier,
    display_name: roomIdentifier,
    name: roomIdentifier,
    role: "admin",
    pinned: false,
    archived: false,
    ...overrides,
  };
}

test("archiving a cloud-linked local room PATCHes the server (no early return)", async () => {
  const local = await createLocalRoom({ displayName: "Linked room" });
  await linkLocalRoomToCloud({
    roomIdentifier: local.roomIdentifier,
    cloudRoomIdentifier: "room_cloud_linked",
  });

  const recorder = installFetchRecorder({
    patchResponse: (roomId) => ({ room_id: roomId, archived: true }),
  });
  try {
    const result = await updateDesktopAccountRoom("room_cloud_linked", {
      archived: true,
    });
    const patchCalls = recorder.calls.filter((call) => call.method === "PATCH");
    assert.equal(patchCalls.length, 1, "the server PATCH must run for linked rooms");
    assert.match(patchCalls[0].url, /\/account\/rooms\/room_cloud_linked/);
    assert.deepEqual(patchCalls[0].body, { archived: true });
    assert.equal(result.archived, true);
  } finally {
    recorder.restore();
  }
});

test("updating a linked room by its LOCAL id PATCHes the cloud id", async () => {
  const local = await createLocalRoom({ displayName: "Linked room (local id)" });
  await linkLocalRoomToCloud({
    roomIdentifier: local.roomIdentifier,
    cloudRoomIdentifier: "room_cloud_linked_by_local_id",
  });

  const recorder = installFetchRecorder({
    patchResponse: (roomId) => ({ room_id: roomId, pinned: true }),
  });
  try {
    await updateDesktopAccountRoom(local.roomIdentifier, { pinned: true });
    const patchCalls = recorder.calls.filter((call) => call.method === "PATCH");
    assert.equal(patchCalls.length, 1);
    assert.match(
      patchCalls[0].url,
      /\/account\/rooms\/room_cloud_linked_by_local_id/,
      "the PATCH must target the cloud id the server knows",
    );
    assert.ok(
      !patchCalls[0].url.includes(encodeURIComponent(local.roomIdentifier)),
      "the PATCH must not target the local room id",
    );
  } finally {
    recorder.restore();
  }
});

test("cloud entries show server flags even when a local record disagrees", async () => {
  const local = await createLocalRoom({ displayName: "Overlay room" });
  await linkLocalRoomToCloud({
    roomIdentifier: local.roomIdentifier,
    cloudRoomIdentifier: "room_cloud_overlay",
  });
  // Local record disagrees with the server: locally pinned, server says not.
  await setLocalRoomPinned(local.roomIdentifier, true);

  const recorder = installFetchRecorder({
    rooms: [cloudRoomPayload("room_cloud_overlay", { pinned: false })],
  });
  try {
    const rooms = await listDesktopAccountRooms({ includeArchived: false });
    const entry = rooms.find((room) => room.roomIdentifier === "room_cloud_overlay");
    assert.ok(entry, "cloud room should be listed");
    assert.equal(entry.pinned, false, "server flag wins over the stale local mirror");
    // The linked local mirror must not appear as a separate duplicate entry.
    assert.equal(
      rooms.filter((room) => room.roomIdentifier === "room_cloud_overlay").length,
      1,
    );
  } finally {
    recorder.restore();
  }
});

test("pure local-only room pin/archive stays local with no HTTP", async () => {
  const local = await createLocalRoom({ displayName: "Local only" });

  const recorder = installFetchRecorder({});
  try {
    const pinnedResult = await updateDesktopAccountRoom(local.roomIdentifier, {
      pinned: true,
    });
    assert.equal(pinnedResult.pinned, true);
    const archivedResult = await updateDesktopAccountRoom(local.roomIdentifier, {
      archived: true,
    });
    assert.equal(archivedResult.archived, true);
    assert.equal(
      recorder.calls.length,
      0,
      "local-only rooms have no server copy, so no HTTP should be issued",
    );
    const stored = await getLocalRoomIncludingArchived(local.roomIdentifier);
    assert.ok(stored, "local room should still exist");
  } finally {
    recorder.restore();
  }
});

test("listDesktopAccountRooms({includeArchived:false}) issues exactly one HTTP fetch", async () => {
  const recorder = installFetchRecorder({
    rooms: [cloudRoomPayload("room_cloud_single")],
  });
  try {
    await listDesktopAccountRooms({ includeArchived: false });
    const accountRoomFetches = recorder.calls.filter(
      (call) => call.method === "GET" && call.url.includes("/account/rooms"),
    );
    assert.equal(
      accountRoomFetches.length,
      1,
      "the visible list must fetch /account/rooms exactly once",
    );
    assert.match(accountRoomFetches[0].url, /include_archived=false/);
  } finally {
    recorder.restore();
  }
});

test("a cloud outage retains unpublished local rooms without treating cloud mirrors as authoritative", async () => {
  const local = await createLocalRoom({ displayName: "Offline local QA" });
  const mirrored = await createLocalRoom({ displayName: "Offline cloud mirror" });
  await linkLocalRoomToCloud({ roomIdentifier: mirrored.roomIdentifier, cloudRoomIdentifier: "room_offline_mirror" });
  const previous = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
  try {
    const rooms = await listDesktopAccountRooms({ includeArchived: false });
    assert.ok(rooms.some(room => room.roomIdentifier === local.roomIdentifier));
    assert.ok(!rooms.some(room => [mirrored.roomIdentifier, "room_offline_mirror"].includes(room.roomIdentifier)));
    assert.ok(rooms.every(room => room.serverListFailed === true), "the answer says that the server's rooms are missing");
    // The server answered, or refused the account: this device's rooms are the whole list, not a part of it.
    for (const answer of [
      () => new Response(JSON.stringify({ rooms: [cloudRoomPayload("room_back")] })),
      () => new Response("{}", { status: 401 }),
      () => new Response("{}", { status: 403 }),
    ]) {
      globalThis.fetch = async () => answer();
      const complete = await listDesktopAccountRooms({ includeArchived: false });
      assert.ok(complete.some(room => room.roomIdentifier === local.roomIdentifier));
      assert.ok(complete.every(room => room.serverListFailed === undefined));
    }
    for (const status of [429, 503]) {
      globalThis.fetch = async () => new Response("{}", { status });
      assert.ok((await listDesktopAccountRooms({ includeArchived: false })).every(room => room.serverListFailed === true));
    }
  } finally { globalThis.fetch = previous; }
});


test("deletion preview counts local-only content and permits cleanup of a deleted cloud mirror", async () => {
  const local = await createLocalRoom({ displayName: "Local preview" });
  const preview = await getDesktopRoomDeletionPreview(local.roomIdentifier);
  assert.deepEqual(preview, { children: [], counts: { messages: 0, threads: 0, tasks: 0, files: 0 }, localOnly: true });
  await linkLocalRoomToCloud({ roomIdentifier: local.roomIdentifier, cloudRoomIdentifier: "deleted-cloud-preview" });
  const previous = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ code: "ROOM_DELETED", error: "Room deleted" }), { status: 410, headers: { "Content-Type": "application/json" } });
  try {
    assert.deepEqual(await getDesktopRoomDeletionPreview(local.roomIdentifier), preview);
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "Unavailable" }), { status: 503 });
    await assert.rejects(getDesktopRoomDeletionPreview(local.roomIdentifier));
  } finally { globalThis.fetch = previous; }
});

test("parent deletion checks local agents in archived focus rooms before deleting cloud content", async (t) => {
  const child = await createLocalRoom({ displayName: "Archived focus copy" });
  await linkLocalRoomToCloud({ roomIdentifier: child.roomIdentifier, cloudRoomIdentifier: "archived-focus-copy" });
  await setLocalRoomArchived(child.roomIdentifier, true);
  const { supervisorDaemonClient } = await import("../main/supervisor-daemon.js");
  const checked: string[] = [];
  t.mock.method(supervisorDaemonClient, "list", async (id: string) => {
    checked.push(id);
    return [{ desiredState: "running" }];
  });
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(init?.method ?? "GET");
    assert.match(String(input), /\/rooms\/parent-with-archived-focus\/deletion-preview$/);
    return new Response(JSON.stringify({ children: [{ roomIdentifier: "archived-focus-copy", displayName: "Archived focus copy" }], counts: null }), { headers: { "Content-Type": "application/json" } });
  });
  await assert.rejects(deleteDesktopAccountRoom("parent-with-archived-focus", "parent-with-archived-focus"), /Retire.*local agents/);
  assert.deepEqual(checked, [child.roomIdentifier]);
  assert.deepEqual(calls, ["GET"], "cloud DELETE must not run while a descendant has local agents");
});

test("a room whose access the server could not confirm says so", async () => {
  const recorder = installFetchRecorder({ rooms: [
    cloudRoomPayload("room_undecided", { access_unconfirmed: true, latest_message_id: null, latest_message_at: null, focus_rooms: [] }),
    cloudRoomPayload("room_known"),
  ] });
  try {
    const rooms = await listDesktopAccountRooms({ includeArchived: false });
    const marks = Object.fromEntries(rooms.map((room) => [room.roomIdentifier, room.accessUnconfirmed]));
    assert.equal(marks.room_undecided, true);
    assert.equal(marks.room_known, undefined);
  } finally { recorder.restore(); }
});
