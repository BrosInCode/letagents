import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { computed, effectScope, isRef, ref, watch, type Ref } from "vue";

import type {
  DesktopAccountRoomEntry,
  DesktopAppInfo,
  DesktopAuthStatus,
  DesktopGitHubRoomEvent,
  DesktopMcpInstallState,
  DesktopMcpInstallTargetId,
  DesktopRoomInfo,
  DesktopRoomMessage,
  DesktopRoomSharedArtifact,
  DesktopRoomSnapshot,
  DesktopRoomStreamEvent,
  DesktopTaskSummary,
  DiagnosticsSnapshot,
  RepoStatus,
  WorkerSnapshot,
} from "../../electron/ipc-types";
import { formatDesktopIpcError } from "../../electron/ipc-error";
import type { RoomEntry, SidebarEntry } from "../src/components/desktop/types";
import { activityUnread } from "../../../../shared/ui/activity/unread";
import { SERVER_LIST_PENDING_MESSAGE } from "../../../../shared/local-room-identity.mjs";
import { isCachedPaintShown } from "../src/composables/selected-room-snapshot-cache";
import { useDesktopAccountRoomSettings } from "../src/composables/useDesktopAccountRoomSettings";
import { useDesktopAppData } from "../src/composables/useDesktopAppData";
import type { RecentRootRoom } from "../src/domain/sidebar-rooms";

/**
 * How the parts of the app's data layer are wired. Every request is answered
 * by hand and the clock moves only when the test moves it, so each test says
 * in which order answers, events, room switches and sign-outs arrive.
 */

interface Call {
  name: string;
  args: unknown[];
  open: boolean;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface DeskOptions {
  entry?: SidebarEntry;
  root?: DesktopRoomSnapshot | null;
  selected?: DesktopRoomSnapshot | null;
  rootRoomIdentifier?: string | null;
  recentRooms?: RecentRootRoom[];
  streamBufferMaxBytes?: number;
  streamBufferMaxEvents?: number;
  snapshotTimeoutMs?: number;
}

let openDesks: Array<{ close: () => void }> = [];
const windowBefore = Object.getOwnPropertyDescriptor(globalThis, "window");

beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
afterEach(() => {
  for (const desk of openDesks) desk.close();
  openDesks = [];
  mock.timers.reset();
  if (windowBefore) Object.defineProperty(globalThis, "window", windowBefore);
  else delete (globalThis as { window?: unknown }).window;
});

function createDesk(options: DeskOptions = {}) {
  const calls: Call[] = [];
  /** Every request, write and callback, in the order they happen. */
  const log: string[] = [];
  const ask = (name: string) => (...args: unknown[]) => new Promise<unknown>((resolve, reject) => {
    const call: Call = {
      name,
      args,
      open: true,
      resolve: (value) => { call.open = false; resolve(value); },
      reject: (error) => { call.open = false; reject(error); },
    };
    calls.push(call);
    log.push(`${name}(${args.map((arg) => typeof arg === "string" ? arg : JSON.stringify(arg) ?? "").join(",")})`);
  });
  const bridge = {
    app: { getInfo: ask("appInfo") },
    auth: { getStatus: ask("auth") },
    diagnostics: { getSnapshot: ask("diagnostics") },
    repos: { getStatus: ask("git"), openRoom: ask("openFolder") },
    room: {
      getArtifacts: ask("artifacts"),
      getSnapshot: ask("read"),
      listAccountRooms: ask("rooms"),
      repairStreamDelivery: ask("repair"),
    },
    setup: { getMcpInstallState: ask("setup") },
    workers: { list: ask("workers") },
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { letagentsDesktop: bridge } });

  const root = options.root === undefined ? room("main") : options.root;
  const refs = {
    accountRooms: ref<DesktopAccountRoomEntry[]>([]),
    activeEntry: ref<SidebarEntry>(options.entry ?? parentEntry("main")),
    appInfo: ref<DesktopAppInfo | null>(null),
    authStatus: ref<DesktopAuthStatus | null>(signedIn("ana")),
    diagnostics: ref<DiagnosticsSnapshot | null>(null),
    loading: ref(false),
    mcpInstallState: ref<DesktopMcpInstallState | null>(null),
    repoStatus: ref<RepoStatus | null>(null),
    rootRoomSnapshot: ref<DesktopRoomSnapshot | null>(root),
    sessionGeneration: ref(0),
    selectedMcpTargetIds: ref<DesktopMcpInstallTargetId[]>([]),
    selectedRootRoomIdentifier: ref<string | null>(
      options.rootRoomIdentifier === undefined ? "main" : options.rootRoomIdentifier,
    ),
    selectedSnapshot: ref<DesktopRoomSnapshot | null>(options.selected === undefined ? root : options.selected),
    settingsAccountRooms: ref<DesktopAccountRoomEntry[]>([]),
    workers: ref<WorkerSnapshot[]>([]),
  };
  const recentRootRooms = ref<RecentRootRoom[]>(options.recentRooms ?? []);
  const metadataRefreshes: Array<number | undefined> = [];
  const remembered: Array<{ room: string | null; options: unknown }> = [];

  const scope = effectScope();
  const state = scope.run(() => useDesktopAppData({
    ...refs,
    currentParentRoom: computed(() => parentEntry(refs.rootRoomSnapshot.value?.roomIdentifier ?? "main")),
    reconcileActiveEntry: () => { log.push("reconcile"); },
    recentRootRooms,
    rememberRootRoomSnapshot: (snapshot, rememberOptions) => {
      log.push("remember");
      remembered.push({ room: snapshot.roomIdentifier, options: rememberOptions });
    },
    resolveSelectedRoomIdentifier: () =>
      refs.activeEntry.value.type === "room" ? refs.activeEntry.value.roomIdentifier : null,
    scheduleLiveMetadataRefresh: (delayMs) => { metadataRefreshes.push(delayMs); },
    streamBufferMaxBytes: options.streamBufferMaxBytes,
    streamBufferMaxEvents: options.streamBufferMaxEvents,
    snapshotTimeoutMs: options.snapshotTimeoutMs,
    syncRoomStream: (roomIdentifier, after) =>
      ask("stream")(roomIdentifier, ...(after === undefined ? [] : [after])) as Promise<void>,
  }))!;
  for (const [name, value] of Object.entries(refs)) {
    watch(value as Ref<unknown>, (next) => log.push(name === "loading" ? `loading=${next}` : `write ${name}`), { flush: "sync" });
  }

  const desk = {
    ...refs,
    calls,
    log,
    metadataRefreshes,
    recentRootRooms,
    remembered,
    scope,
    state,
    emit: (event: DesktopRoomStreamEvent) => state.handleRoomStreamEvent(event),
    asked: (name: string) => calls.filter((call) => call.name === name).map((call) => call.args[0] ?? null),
    waiting: (name?: string) => calls.filter((call) => call.open && (!name || call.name === name)),
    /** Answers the oldest open request of this name and lets everything that waited for it run. */
    async answer(name: string, value?: unknown): Promise<void> {
      const call = calls.find((candidate) => candidate.open && candidate.name === name);
      assert.ok(call, `no open ${name} request`);
      call.resolve(value);
      await settle();
    },
    async refuse(name: string, message = `${name} failed`): Promise<void> {
      const call = calls.find((candidate) => candidate.open && candidate.name === name);
      assert.ok(call, `no open ${name} request`);
      call.reject(new Error(message));
      await settle();
    },
    /** Answers the seven reads of a full load; `room` answers the room itself. */
    async answerLoad({ snapshot = room("main"), rooms = [accountRoom("main")] }: {
      snapshot?: DesktopRoomSnapshot; rooms?: DesktopAccountRoomEntry[];
    } = {}): Promise<void> {
      await this.answerLoadWithoutRooms(signedIn("ana"), snapshot);
      await this.answer("rooms", rooms);
    },
    async answerLoadWithoutRooms(auth = signedIn("ana"), snapshot = room("main")): Promise<void> {
      if (this.waiting("read").length) await this.answer("read", snapshot);
      if (this.waiting("git").length) await this.answer("git", gitStatus("/work/main"));
      await this.answer("appInfo", { workspaceRoot: "/work" });
      await this.answer("workers", [{ id: "worker_1" }]);
      await this.answer("diagnostics", { ok: true });
      await this.answer("auth", auth);
      await this.answer("setup", { completed: true, completedAt: null, selectedTargetId: null, targets: [] });
    },
    /** Follows the room's stream, answers its start, and forgets the log so far. */
    async follow(roomIdentifier: string): Promise<void> {
      void state.syncSelectedRoomStream(roomIdentifier);
      await this.answer("stream");
      this.forget();
    },
    forget(): void {
      calls.length = 0;
      log.length = 0;
      metadataRefreshes.length = 0;
      remembered.length = 0;
    },
    close(): void {
      scope.stop();
      state.invalidateSession();
    },
  };
  openDesks.push(desk);
  return desk;
}

type Desk = ReturnType<typeof createDesk>;

async function settle(): Promise<void> {
  for (let index = 0; index < 60; index += 1) await Promise.resolve();
}

async function pass(ms: number): Promise<void> {
  mock.timers.tick(ms);
  await settle();
}

/** Watches a promise the test does not wait for. */
function outcome(promise: Promise<unknown>): { value: string } {
  const result = { value: "open" };
  promise.then(() => { result.value = "done"; }, (error: Error) => { result.value = `failed: ${error.message}`; });
  return result;
}

function gap(roomIdentifier: string, token: number): DesktopRoomStreamEvent {
  return { type: "open", roomIdentifier, checkpoint: null, gap: true, verified: true, deliveryRepairToken: token };
}

function taskEvent(roomIdentifier: string, id: string): DesktopRoomStreamEvent {
  return { type: "task_update", roomIdentifier, task: task(id) };
}

function showRooms(desk: Desk, rooms: DesktopAccountRoomEntry[]): void {
  desk.settingsAccountRooms.value = rooms;
  desk.accountRooms.value = rooms.filter((entry) => !entry.archived);
}

/** Opens a focus room, so that a later refresh paints its kept copy. */
async function openAndKeep(desk: Desk, snapshot: DesktopRoomSnapshot): Promise<void> {
  void desk.state.refreshSelectedSnapshot();
  await desk.answer("stream");
  await desk.answer("read", snapshot);
  desk.forget();
}

/** Answers for the reads of a full load that a test resolves by hand; any other read gets `{}`. */
const loadAnswers: Record<string, unknown> = {
  read: room("main"), auth: signedIn("ana"), setup: { completed: true, targets: [] }, rooms: [],
};
const roomIds = (rooms: DesktopAccountRoomEntry[]) => rooms.map(({ roomIdentifier }) => roomIdentifier);
const messageIds = (snapshot: DesktopRoomSnapshot | null) => snapshot?.messages.map(({ id }) => id) ?? [];
const taskIds = (snapshot: DesktopRoomSnapshot | null) => snapshot?.tasks.map(({ id }) => id) ?? [];

describe("desktop app data: the first load", () => {
  it("returns the same names, with the loading state and the Git status as refs", () => {
    const { state } = createDesk();
    assert.deepEqual(Object.keys(state), [
      "clearSelectedSnapshotCache", "handleMessageSent", "handleRefreshRoom", "handleContentDeleted",
      "handleRoomRenamed", "handleRoomStreamEvent", "invalidateSession", "readSelectedRoomThroughStream",
      "forgetAccountRoom", "refresh", "refreshAccountRooms", "refreshActiveRoom", "refreshSelectedSnapshot", "repoStatusValue",
      "selectedSnapshotLoading", "syncSelectedRoomStream", "upsertSelectedTask",
    ]);
    assert.ok(isRef(state.selectedSnapshotLoading) && isRef(state.repoStatusValue));
  });

  it("starts the room's stream, then reads everything at once, then writes in a fixed order", async () => {
    const desk = createDesk({ root: null });
    const load = outcome(desk.state.refresh());
    await settle();
    assert.deepEqual(desk.log, ["loading=true", "stream(main,null)"], "no read starts before the stream answered");
    await desk.answer("stream");
    assert.deepEqual(desk.log.splice(0), [
      "loading=true", "stream(main,null)", "appInfo()", "git(null)", "read(main)", "workers()", "diagnostics()",
      "auth()", "setup()", "rooms({\"includeArchived\":true,\"limit\":100})",
    ]);
    await desk.answerLoad();
    assert.equal(load.value, "done");
    assert.deepEqual(desk.log, [
      "write appInfo", "write repoStatus", "write workers", "write rootRoomSnapshot", "remember",
      "write diagnostics", "write authStatus", "write mcpInstallState", "write accountRooms",
      "write settingsAccountRooms", "write selectedMcpTargetIds", "reconcile", "write selectedSnapshot",
      "loading=false",
    ]);
    assert.deepEqual(desk.asked("read"), ["main"], "the room is read once");
  });

  it("asks the folder for its room when no room is remembered, and starts no stream without one", async () => {
    const desk = createDesk({ root: null, rootRoomIdentifier: null, entry: parentEntry("from-folder") });
    void desk.state.refresh();
    await desk.answer("git", gitStatus("/work/main", "from-folder"));
    assert.deepEqual(desk.log, ["loading=true", "git(null)", "stream(from-folder,null)"]);
    await desk.answer("stream");
    await desk.answerLoad({ snapshot: room("from-folder") });
    assert.equal(desk.selectedRootRoomIdentifier.value, "from-folder");
    assert.deepEqual(desk.asked("git"), [null], "the Git status it has is not read again");

    const bare = createDesk({ root: null, rootRoomIdentifier: null });
    void bare.state.refresh();
    await bare.answer("git", gitStatus("/work/main", null));
    assert.deepEqual(bare.asked("stream"), []);
    assert.deepEqual(bare.asked("read"), [null]);
  });

  it("does nothing until the setup is complete", async () => {
    const desk = createDesk();
    desk.mcpInstallState.value = { completed: false } as DesktopMcpInstallState;
    desk.forget();
    await desk.state.refresh();
    assert.deepEqual(desk.log, []);
  });

  it("ends the loading state and writes nothing when a read fails, and the next load works", async () => {
    const desk = createDesk({ root: null });
    const load = outcome(desk.state.refresh());
    await desk.answer("stream");
    await desk.refuse("auth", "no answer");
    assert.equal(load.value, "failed: no answer");
    assert.equal(desk.loading.value, false);
    assert.equal(desk.log.some((line) => line.startsWith("write")), false);
    for (const call of desk.waiting()) call.resolve(null);
    await settle();
    assert.ok(!desk.rootRoomSnapshot.value, "late answers of the failed load change nothing");

    desk.forget();
    const second = outcome(desk.state.refresh());
    await desk.answer("stream");
    await desk.answerLoad();
    assert.equal(second.value, "done");
    assert.equal(desk.selectedSnapshot.value?.roomIdentifier, "main");
  });

  it("keeps the MCP targets the person chose, and splits archived rooms from the sidebar", async () => {
    const desk = createDesk();
    desk.selectedMcpTargetIds.value = ["cursor" as DesktopMcpInstallTargetId];
    void desk.state.refresh();
    await desk.answer("stream");
    await desk.answerLoad({ rooms: [accountRoom("main"), accountRoom("old", { archived: true })] });
    assert.deepEqual(desk.selectedMcpTargetIds.value, ["cursor"]);
    assert.deepEqual(desk.accountRooms.value.map((entry) => entry.roomIdentifier), ["main"]);
    assert.deepEqual(desk.settingsAccountRooms.value.map((entry) => entry.roomIdentifier), ["main", "old"]);
  });

  it("opens the workspace room when the remembered room is gone, and keeps the refusal when that fails too", async () => {
    for (const workspaceIsReady of [true, false]) {
      const desk = createDesk({ root: null });
      void desk.state.refresh();
      await desk.answer("stream");
      await desk.answerLoad({ snapshot: refused("main", 404), rooms: [] });
      assert.deepEqual(desk.asked("read"), ["main", null]);
      await desk.answer("read", workspaceIsReady ? room("workspace") : refused("workspace", 404));
      const expected = workspaceIsReady ? "workspace" : "main";
      assert.equal(desk.rootRoomSnapshot.value?.roomIdentifier, expected);
      assert.equal(desk.selectedRootRoomIdentifier.value, expected);
      if (workspaceIsReady) {
        assert.deepEqual(desk.remembered[0], {
          room: "workspace",
          options: { aliasIdentifiers: ["main", undefined, "main"], rootPath: null, kind: null, meta: null },
        }, "the old name stays an alias of the room that replaced it");
      }
      desk.close();
    }
  });

  it("asks for the confirmation of a gap only with a room that loaded, and before it writes", async () => {
    const desk = createDesk({ root: null });
    void desk.state.refresh();
    await settle();
    desk.emit(gap("main", 7));
    await desk.answer("stream");
    await desk.answerLoad();
    assert.deepEqual(desk.calls.filter(({ name }) => name === "repair").map(({ args }) => args), [["main", { token: 7 }]]);
    assert.ok(!desk.rootRoomSnapshot.value, "the room waits for the confirmation");
    await desk.answer("repair");
    assert.deepEqual(desk.asked("read"), ["main"]);
    assert.ok(desk.rootRoomSnapshot.value);
  });
});

describe("desktop app data: sign-out and account change during a load", () => {
  const otherReads = ["appInfo", "workers", "diagnostics", "auth", "setup"];
  const stages: Array<{ waitsFor: string; remembered: string | null; before: (desk: Desk) => Promise<void>; answer: unknown }> = [
    {
      waitsFor: "git", remembered: null, answer: gitStatus("/work/main", "main"),
      before: async () => settle(),
    },
    {
      waitsFor: "stream", remembered: "main", answer: undefined,
      before: async () => settle(),
    },
    {
      waitsFor: "rooms", remembered: "main", answer: [accountRoom("main")],
      before: async (desk) => {
        await desk.answer("stream");
        await desk.answer("read", refused("main", 404));
        for (const name of ["git", ...otherReads]) await desk.answer(name, {});
      },
    },
    {
      waitsFor: "read", remembered: "main", answer: room("workspace"),
      before: async (desk) => {
        await stages[2]!.before(desk);
        await desk.answer("rooms", []);
      },
    },
  ];

  for (const { waitsFor, remembered, before, answer } of stages) {
    it(`drops the load that waits for "${waitsFor}"`, async () => {
      const desk = createDesk({ root: null, rootRoomIdentifier: remembered });
      const load = outcome(desk.state.refresh());
      await before(desk);
      assert.equal(desk.waiting().length, 1);
      desk.state.invalidateSession();
      desk.log.length = 0;
      await desk.answer(waitsFor, answer);
      assert.equal(load.value, "done");
      assert.deepEqual(desk.log, ["loading=false"], "no read, no write and no callback after the sign-out");
    });
  }

  it("drops the load that waits for the confirmation of a gap", async () => {
    const desk = createDesk({ root: null });
    const load = outcome(desk.state.refresh());
    await settle();
    desk.emit(gap("main", 3));
    await desk.answer("stream");
    await desk.answerLoad();
    desk.state.invalidateSession();
    desk.log.length = 0;
    await desk.answer("repair");
    assert.equal(load.value, "done");
    assert.deepEqual(desk.log, ["loading=false"]);
  });

  it("confirms no gap of the next session with the second read of the load before", async () => {
    // A folder's room that came before the room list is read twice.
    const id = "local-project-0123456789";
    const desk = createDesk({ root: null, rootRoomIdentifier: id, entry: parentEntry(id) });
    void desk.state.refresh();
    desk.emit(gap(id, 7));
    await desk.answer("stream");
    await desk.answerLoad({ snapshot: refused(id, null) });
    assert.deepEqual(desk.asked("read"), [id, id]);
    const second = desk.waiting("read")[0]!;
    desk.state.invalidateSession();
    void desk.state.syncSelectedRoomStream(id);
    desk.emit(gap(id, 7));
    second.resolve(room(id));
    await settle();
    assert.deepEqual(desk.asked("repair"), []);
  });

  it("keeps the loading state of the newest load when an older one ends, with or without a sign-out", async () => {
    for (const signOut of [true, false]) {
      for (const fails of [true, false]) {
        const desk = createDesk();
        const first = outcome(desk.state.refresh());
        await desk.answer("stream");
        if (signOut) desk.state.invalidateSession();
        const second = outcome(desk.state.refresh());
        await desk.answer("stream");
        if (fails) await desk.refuse("auth", "offline");
        else for (const name of ["read", "git", "appInfo", "workers", "diagnostics", "auth", "setup", "rooms"]) {
          // The oldest open request of a name is the first load's; the two loads share one Git read.
          await desk.answer(name, loadAnswers[name] ?? {});
        }
        assert.equal(first.value, fails ? "failed: offline" : "done");
        assert.equal(second.value, "open");
        assert.equal(desk.loading.value, true, "the newest load still runs");
        for (const call of desk.waiting()) {
          call.resolve(loadAnswers[call.name] ?? {});
        }
        await settle();
        assert.equal(second.value, "done");
        assert.equal(desk.loading.value, false);
        desk.close();
      }
    }
  });

  it("drops a load when a sign-in, another account or a sign-out came while it ran", async () => {
    const nobody = { ...signedIn("ana"), authenticated: false, account: null } as DesktopAuthStatus;
    for (const [before, now] of [[nobody, signedIn("ana")], [signedIn("ana"), signedIn("ben")], [signedIn("ana"), nobody]] as const) {
      const desk = createDesk({ root: null });
      desk.authStatus.value = before;
      const load = outcome(desk.state.refresh());
      await desk.answer("stream");
      for (const call of desk.waiting()) {
        if (call.name !== "read") call.resolve({ ...loadAnswers, auth: before, rooms: [accountRoom("private", { source: "local" })] }[call.name] ?? {});
      }
      await settle();
      desk.authStatus.value = now;
      desk.log.length = 0;
      await desk.answer("read", room("main"));
      assert.equal(load.value, "done");
      assert.deepEqual(desk.log, ["loading=false"], "nothing is written");
      desk.close();
    }
  });

  it("keeps a sign-in that came during a load also when another load had ended before", async () => {
    const nobody = { ...signedIn("ana"), authenticated: false, account: null } as DesktopAuthStatus;
    const desk = createDesk({ root: null });
    desk.authStatus.value = null;
    void desk.state.refresh();
    await desk.answer("stream");
    await desk.answerLoadWithoutRooms(nobody);
    await desk.answer("rooms", []);
    assert.equal(desk.authStatus.value?.authenticated, false, "the first load wrote the state");
    const second = outcome(desk.state.refresh());
    await desk.answer("stream");
    desk.authStatus.value = signedIn("ana");
    showRooms(desk, [accountRoom("private")]);
    await desk.answerLoadWithoutRooms(nobody);
    await desk.answer("rooms", []);
    assert.equal(second.value, "done");
    assert.deepEqual(desk.authStatus.value, signedIn("ana"));
    assert.deepEqual(roomIds(desk.accountRooms.value), ["private"]);
  });

  it("drops a load when the sign-in came while it confirmed a gap", async () => {
    const nobody = { ...signedIn("ana"), authenticated: false, account: null } as DesktopAuthStatus;
    const desk = createDesk({ root: null });
    desk.authStatus.value = nobody;
    const load = outcome(desk.state.refresh());
    await settle();
    desk.emit(gap("main", 3));
    await desk.answer("stream");
    await desk.answerLoadWithoutRooms(nobody);
    await desk.answer("rooms", []);
    assert.equal(desk.waiting("repair").length, 1, "only the confirmation is open");
    desk.authStatus.value = signedIn("ana");
    desk.log.length = 0;
    await desk.answer("repair");
    assert.equal(load.value, "done");
    assert.deepEqual(desk.log, ["loading=false"], "nothing is written");
  });

  it("keeps no copy of a room for a later paint when the sign-in came after the load showed it", async () => {
    const nobody = { ...signedIn("ana"), authenticated: false, account: null } as DesktopAuthStatus;
    for (const signsIn of [false, true]) {
      const desk = createDesk({ root: null, entry: focusEntry("focus") });
      desk.authStatus.value = nobody;
      const load = outcome(desk.state.refresh());
      await desk.answer("stream");
      await desk.answerLoadWithoutRooms(nobody, room("main", { messages: ["msg_old"] }));
      await desk.answer("rooms", []);
      // The load now reads the focus room. The person goes to the main room, which it already read.
      desk.activeEntry.value = parentEntry("main");
      await desk.state.refreshSelectedSnapshot();
      assert.deepEqual(messageIds(desk.selectedSnapshot.value), ["msg_old"]);
      if (signsIn) desk.authStatus.value = signedIn("ana");
      await desk.answer("stream");
      await desk.answer("read", room("focus"));
      assert.equal(load.value, "done");
      // Another main room is open, and the person comes back to this one.
      desk.rootRoomSnapshot.value = room("other");
      desk.selectedSnapshot.value = room("other");
      void desk.state.refreshSelectedSnapshot();
      assert.deepEqual(messageIds(desk.selectedSnapshot.value), signsIn ? [] : ["msg_old"], `sign-in: ${signsIn}`);
      desk.close();
    }
  });

  it("keeps a newer sign-in state of the same account, such as a new code, and still loads the rest", async () => {
    const nobody = { ...signedIn("ana"), authenticated: false, account: null } as DesktopAuthStatus;
    for (const before of [nobody, signedIn("ana")]) {
      const desk = createDesk({ root: null });
      desk.authStatus.value = before;
      void desk.state.refresh();
      await desk.answer("stream");
      const withCode = { ...before, pendingDeviceAuth: { requestId: "request_1" } } as DesktopAuthStatus;
      desk.authStatus.value = withCode;
      await desk.answerLoadWithoutRooms(before);
      await desk.answer("rooms", [accountRoom("mine", { source: "local" })]);
      assert.deepEqual(desk.authStatus.value, withCode);
      assert.equal(desk.rootRoomSnapshot.value?.roomIdentifier, "main");
      assert.deepEqual(roomIds(desk.accountRooms.value), ["mine"]);
      desk.close();
    }
  });

  it("applies the newest of two loads also when the older one learned the account first", async () => {
    const desk = createDesk({ root: null });
    desk.authStatus.value = null;
    for (let load = 0; load < 2; load += 1) {
      void desk.state.refresh();
      await desk.answer("stream");
    }
    const answer = async (rooms: string[]) => {
      for (const name of ["read", "git", "appInfo", "workers", "diagnostics", "auth", "setup"]) {
        if (desk.waiting(name).length) await desk.answer(name, loadAnswers[name] ?? {});
      }
      await desk.answer("rooms", rooms.map((id) => accountRoom(id)));
    };
    await answer(["main"]);
    assert.deepEqual(roomIds(desk.accountRooms.value), ["main"]);
    await answer(["main", "new"]);
    assert.deepEqual(roomIds(desk.accountRooms.value), ["main", "new"]);
    assert.equal(desk.loading.value, false);
  });

  it("turns the selected room's loading state off when the session ends during its read", async () => {
    for (const entry of [focusEntry("focus"), parentEntry("other")]) {
      for (const fails of [true, false]) {
        const desk = createDesk({ entry });
        void outcome(desk.state.refreshSelectedSnapshot());
        if (entry.kind === "focus") await desk.answer("stream");
        assert.equal(desk.state.selectedSnapshotLoading.value, true);
        desk.state.invalidateSession();
        assert.equal(desk.state.selectedSnapshotLoading.value, false);
        // The next session's read owns the state; the end of the old one does not touch it.
        void desk.state.refreshSelectedSnapshot();
        if (entry.kind === "focus") await desk.answer("stream");
        assert.equal(desk.state.selectedSnapshotLoading.value, true);
        if (fails) await desk.refuse("read");
        else await desk.answer("read", room(entry.roomIdentifier!));
        if (entry.kind === "parent") await desk.answer("git", null);
        assert.equal(desk.state.selectedSnapshotLoading.value, true);
        await desk.answer("read", room(entry.roomIdentifier!));
        assert.equal(desk.state.selectedSnapshotLoading.value, false);
        desk.close();
      }
    }
  });

  it("does not show a room that was read for the account that signed out", async () => {
    for (const entry of [focusEntry("focus"), parentEntry("other")]) {
      const desk = createDesk({ entry });
      const read = outcome(desk.state.refreshSelectedSnapshot());
      if (entry.kind === "focus") await desk.answer("stream");
      assert.equal(desk.state.selectedSnapshotLoading.value, true);
      desk.state.invalidateSession();
      desk.selectedSnapshot.value = null;
      desk.rootRoomSnapshot.value = null;
      await desk.answer("read", room(entry.roomIdentifier!, { messages: ["msg_1"] }));
      if (entry.kind === "parent") await desk.answer("git", gitStatus("/work/other"));
      assert.equal(read.value, "done");
      assert.equal(desk.selectedSnapshot.value, null);
      assert.equal(desk.rootRoomSnapshot.value, null);
      assert.equal(desk.repoStatus.value, null);
      desk.close();
    }
  });

  it("drops the account's room list that answers after the sign-out", async () => {
    const desk = createDesk();
    void desk.state.refreshAccountRooms();
    desk.state.invalidateSession();
    await desk.answer("rooms", [accountRoom("private")]);
    assert.deepEqual(desk.accountRooms.value, []);
    assert.deepEqual(desk.settingsAccountRooms.value, []);
  });

  it("forgets the painted room and the pending confirmations on sign-out", async () => {
    const desk = createDesk();
    await desk.follow("main");
    desk.emit(gap("main", 4));
    await desk.answer("read", { ...room("main"), access: { ...room("main").access, status: "unavailable", httpStatus: 503 } });
    desk.state.invalidateSession();
    desk.forget();
    await pass(60_000);
    assert.deepEqual(desk.log, [], "no retry runs for the account that left");
  });

  it("changes the badge's account in the same step as the sign-in state", () => {
    const desk = createDesk();
    const first = activityUnread.scope;
    assert.ok(first, "the scope is set as soon as the layer exists");
    desk.sessionGeneration.value += 1;
    const second = activityUnread.scope;
    assert.notEqual(second, first, "a new session of the same account is a new scope");
    desk.authStatus.value = signedIn("ben");
    assert.notEqual(activityUnread.scope, second);
    desk.authStatus.value = { ...signedIn("ben"), authenticated: false };
    assert.equal(activityUnread.scope, null);
  });

  it("does not count an event of a stream that began for the account before", async () => {
    const desk = createDesk();
    await desk.follow("main");
    desk.emit({ type: "github_event", roomIdentifier: "main", event: githubEvent("one") });
    assert.equal(activityUnread.count("main"), 1);
    desk.authStatus.value = signedIn("ben");
    desk.emit({ type: "github_event", roomIdentifier: "main", event: githubEvent("two") });
    assert.equal(activityUnread.count("main"), 0);
  });
});

describe("desktop app data: a room switch during a load", () => {
  it("ignores the answer of a room that was left, also when it comes last", async () => {
    const desk = createDesk({ entry: focusEntry("focus_a") });
    const first = outcome(desk.state.refreshSelectedSnapshot());
    await desk.answer("stream");
    desk.activeEntry.value = focusEntry("focus_b");
    const second = outcome(desk.state.refreshSelectedSnapshot());
    await desk.answer("stream");
    const [readA, readB] = desk.waiting("read");
    readB!.resolve(room("focus_b", { messages: ["msg_2"] }));
    await settle();
    assert.equal(desk.state.selectedSnapshotLoading.value, false);
    readA!.resolve(room("focus_a", { messages: ["msg_1"] }));
    await settle();
    assert.deepEqual([first.value, second.value], ["done", "done"]);
    assert.equal(desk.selectedSnapshot.value?.roomIdentifier, "focus_b");
    assert.deepEqual(messageIds(desk.selectedSnapshot.value), ["msg_2"]);
  });

  it("keeps the loading state of the new room when the old room's read ends or fails", async () => {
    for (const fails of [false, true]) {
      const desk = createDesk({ entry: parentEntry("other") });
      const first = outcome(desk.state.refreshSelectedSnapshot());
      desk.activeEntry.value = focusEntry("focus_b");
      void desk.state.refreshSelectedSnapshot();
      if (fails) await desk.refuse("read", "gone");
      else {
        await desk.answer("read", room("other"));
        await desk.answer("git", gitStatus("/work/other"));
      }
      assert.equal(first.value, fails ? "failed: gone" : "done");
      assert.equal(desk.state.selectedSnapshotLoading.value, true);
      assert.equal(desk.selectedSnapshot.value?.roomIdentifier, "focus_b");
      assert.equal(desk.rootRoomSnapshot.value?.roomIdentifier, "main", "the main room did not change");
      desk.close();
    }
  });

  it("ignores a read when the person moved on and no new read has started yet", async () => {
    for (const entry of [focusEntry("focus_a"), parentEntry("other")]) {
      const desk = createDesk({ entry });
      void desk.state.refreshSelectedSnapshot();
      if (entry.kind === "focus") await desk.answer("stream");
      desk.activeEntry.value = focusEntry("focus_b");
      const shown = desk.selectedSnapshot.value;
      await desk.answer("read", room(entry.roomIdentifier!, { messages: ["msg_1"] }));
      if (entry.kind === "parent") await desk.answer("git", null);
      assert.equal(desk.selectedSnapshot.value, shown);
      desk.close();
    }
  });

  it("ignores a focus room that was left while the confirmation of its gap ran", async () => {
    const desk = createDesk({ entry: focusEntry("focus_a") });
    void desk.state.refreshSelectedSnapshot();
    desk.emit(gap("focus_a", 5));
    await desk.answer("stream");
    await desk.answer("read", room("focus_a", { messages: ["msg_1"] }));
    desk.activeEntry.value = focusEntry("focus_b");
    const shown = desk.selectedSnapshot.value;
    await desk.answer("repair");
    assert.equal(desk.selectedSnapshot.value, shown);
    assert.deepEqual(messageIds(shown), []);
  });

  it("keeps waiting for the newest stream start when an older one answers", async () => {
    const desk = createDesk({ entry: focusEntry("focus") });
    void desk.state.refreshSelectedSnapshot();
    void desk.state.refreshSelectedSnapshot(undefined, { fresh: true });
    await desk.answer("stream");
    // The newest read has not begun, so it covers this gap and its end.
    desk.emit(gap("focus", 5));
    desk.emit({ type: "open", roomIdentifier: "focus", checkpoint: null, gap: false, verified: true });
    await desk.answer("stream");
    await desk.answer("read", room("focus"));
    await desk.answer("read", room("focus"));
    await desk.answer("repair");
    assert.deepEqual(desk.asked("read"), ["focus", "focus"], "one read for each request, and none for the gap");
  });

  it("makes another main room the root, writes it before it opens the entry, and remembers its name", async () => {
    const desk = createDesk({ entry: parentEntry("Alias-Name") });
    void desk.state.refreshSelectedSnapshot();
    desk.log.length = 0;
    await desk.answer("read", room("canonical"));
    await desk.answer("git", gitStatus("/work/canonical"));
    assert.deepEqual(desk.log.filter((line) => !line.startsWith("read") && !line.startsWith("git")), [
      "write repoStatus", "write rootRoomSnapshot", "write selectedSnapshot", "write selectedRootRoomIdentifier",
      "remember", "write activeEntry",
    ]);
    assert.equal(desk.activeEntry.value.id, parentEntry("canonical").id);
    assert.deepEqual(desk.remembered[0]?.options, {
      aliasIdentifiers: ["Alias-Name", undefined], rootPath: null, kind: null, meta: null,
    });
  });

  it("opens a room that has a folder through the folder, and falls back to its name", async () => {
    const recentRooms = [{ identifier: "other", rootPath: "/work/other" } as RecentRootRoom];
    const desk = createDesk({ entry: parentEntry("other"), recentRooms });
    void desk.state.refreshSelectedSnapshot();
    await desk.answer("openFolder", {
      error: null, snapshot: room("other"), repoPath: "/work/other", roomIdentifier: "other",
      repoStatus: { ...gitStatus("/work/other"), branch: "topic" },
    });
    assert.deepEqual(desk.asked("read"), []);
    assert.equal(desk.repoStatus.value?.branch, "topic");
    assert.deepEqual(desk.remembered[0]?.options, {
      aliasIdentifiers: ["other", "other"], rootPath: "/work/other", kind: "project", meta: "topic",
    });
    desk.close();

    const fallback = createDesk({ entry: parentEntry("other"), recentRooms });
    void fallback.state.refreshSelectedSnapshot();
    await fallback.refuse("openFolder");
    assert.deepEqual(fallback.asked("read"), ["other"]);
    assert.deepEqual(fallback.asked("git"), ["/work/other"]);
  });

  it("marks a cached room as painted until its read ends, also when that read fails", async () => {
    for (const fails of [false, true]) {
      const desk = createDesk({ entry: parentEntry("other") });
      void desk.state.refreshSelectedSnapshot();
      await desk.answer("read", room("other", { messages: ["msg_1"] }));
      await desk.answer("git", null);
      desk.activeEntry.value = parentEntry("main");
      void desk.state.refreshSelectedSnapshot();
      await desk.answer("read", room("main"));
      await desk.answer("git", null);

      desk.activeEntry.value = parentEntry("other");
      const back = outcome(desk.state.refreshSelectedSnapshot());
      assert.deepEqual(messageIds(desk.selectedSnapshot.value), ["msg_1"], "the last rows show at once");
      assert.equal(isCachedPaintShown("other"), true);
      assert.equal(desk.state.selectedSnapshotLoading.value, true);
      if (fails) await desk.refuse("read", "offline");
      else {
        await desk.answer("read", room("other", { messages: ["msg_2"] }));
        await desk.answer("git", null);
      }
      assert.equal(back.value, fails ? "failed: offline" : "done");
      assert.equal(isCachedPaintShown("other"), false);
      assert.equal(desk.state.selectedSnapshotLoading.value, false);
      assert.deepEqual(messageIds(desk.selectedSnapshot.value), fails ? ["msg_1"] : ["msg_2"]);
      desk.close();
    }
  });

  it("clears the screen without a main room, and shows the main room behind Settings with no read", async () => {
    const desk = createDesk();
    await desk.state.refreshSelectedSnapshot(null);
    assert.deepEqual([desk.selectedSnapshot.value], [null]);
    desk.activeEntry.value = { id: "settings", type: "settings" } as unknown as SidebarEntry;
    await desk.state.refreshSelectedSnapshot();
    assert.equal(desk.selectedSnapshot.value?.roomIdentifier, "main");
    assert.equal(desk.state.selectedSnapshotLoading.value, false);
    assert.deepEqual(desk.asked("read"), []);
  });

  it("joins two requests for the same room in one step, and not a later or a fresh one", async () => {
    const desk = createDesk({ entry: focusEntry("focus") });
    const first = desk.state.refreshSelectedSnapshot();
    assert.equal(desk.state.refreshSelectedSnapshot(), first);
    assert.notEqual(desk.state.refreshSelectedSnapshot(undefined, { fresh: true }), first);
    const beforeStep = desk.state.refreshSelectedSnapshot();
    await settle();
    assert.notEqual(desk.state.refreshSelectedSnapshot(), beforeStep);
    const other = desk.state.refreshSelectedSnapshot();
    desk.sessionGeneration.value += 1;
    assert.notEqual(desk.state.refreshSelectedSnapshot(), other, "another session never joins");
  });
});

describe("desktop app data: the painted copy of a room", () => {
  /** Opens "other" and then "main", so that both have a kept copy, and paints "other" while its read runs. */
  async function paintOther(): Promise<Desk> {
    const desk = createDesk();
    for (const [name, id] of [["other", "msg_1"], ["main", "msg_9"]]) {
      desk.activeEntry.value = parentEntry(name!);
      void desk.state.refreshSelectedSnapshot();
      await desk.answer("read", room(name!, { messages: [id!] }));
      await desk.answer("git", null);
    }
    desk.activeEntry.value = parentEntry("other");
    void desk.state.refreshSelectedSnapshot();
    assert.deepEqual(messageIds(desk.selectedSnapshot.value), ["msg_1"]);
    desk.forget();
    return desk;
  }

  it("gives way to the main room's own copy when that arrives first", async () => {
    const desk = await paintOther();
    desk.rootRoomSnapshot.value = room("other", { messages: ["msg_2"] });
    void desk.state.refreshSelectedSnapshot();
    assert.deepEqual(messageIds(desk.selectedSnapshot.value), ["msg_2"]);
  });

  it("counts only while its own room is on screen", async () => {
    const desk = await paintOther();
    // Written from outside the data layer: a live main room is on screen now.
    desk.selectedSnapshot.value = room("main", { messages: ["msg_9"], tasks: ["task_live"] });
    const live = desk.selectedSnapshot.value;
    desk.activeEntry.value = parentEntry("main");
    void desk.state.refreshSelectedSnapshot();
    assert.equal(desk.selectedSnapshot.value, live, "the older root copy does not replace it");
  });

  it("is over once a read after a deletion replaced it: the next gap reads only what the stream feeds", async () => {
    const desk = createDesk({ entry: focusEntry("focus") });
    void desk.state.refreshSelectedSnapshot();
    await desk.answer("stream");
    await desk.answer("read", room("focus", { messages: ["msg_1", "msg_2"] }));
    desk.selectedSnapshot.value = room("main");
    void desk.state.refreshSelectedSnapshot();
    await desk.answer("stream");
    assert.deepEqual(messageIds(desk.selectedSnapshot.value), ["msg_1", "msg_2"], "painted");
    void desk.state.handleContentDeleted("focus");
    desk.waiting("read")[1]!.resolve(room("focus", { messages: ["msg_1"] }));
    await settle();
    assert.deepEqual(messageIds(desk.selectedSnapshot.value), ["msg_1"]);
    desk.forget();
    desk.emit(gap("focus", 1));
    assert.deepEqual(desk.calls.map(({ name, args }) => [name, ...args]), [["read", "focus", { sources: "stream_fed" }]]);
  });
});

describe("desktop app data: the folder's Git status", () => {
  it("shares one slow status between the main room and the room opened after it, which does not wait", async () => {
    const desk = createDesk({ entry: parentEntry("other") });
    void desk.state.refresh();
    await desk.answer("stream");
    await desk.answer("read", room("main"));
    for (const name of ["appInfo", "workers", "diagnostics", "auth"]) await desk.answer(name, {});
    await desk.answer("setup", { completed: true, targets: [] });
    await desk.answer("rooms", [accountRoom("main")]);
    assert.equal(desk.rootRoomSnapshot.value?.roomIdentifier, "main");
    assert.equal(desk.appInfo.value, null, "the load gives Git a short time");
    await pass(1_499);
    assert.equal(desk.appInfo.value, null);
    await pass(1);
    assert.ok(desk.appInfo.value);
    await desk.answer("read", room("other"));
    await pass(0);
    assert.equal(desk.selectedSnapshot.value?.roomIdentifier, "other");
    assert.equal(desk.state.selectedSnapshotLoading.value, false);
    assert.deepEqual(desk.asked("git"), [null], "one read of the folder for both");
    await desk.answer("git", gitStatus("/work/other"));
    assert.equal(desk.repoStatus.value?.rootPath, "/work/other", "the late status reaches the open room");
    void desk.state.refreshSelectedSnapshot(desk.rootRoomSnapshot.value, { fresh: true });
    desk.activeEntry.value = parentEntry("main");
    void desk.state.refreshSelectedSnapshot();
    assert.deepEqual(desk.asked("git"), [null, null], "an answered status is read again next time");
  });

  it("does not put a late status on another room or another session", async () => {
    for (const leave of ["room", "session"] as const) {
      const desk = createDesk({ entry: parentEntry("other") });
      void desk.state.refreshSelectedSnapshot();
      await desk.answer("read", room("other"));
      await pass(1_500);
      assert.equal(desk.selectedRootRoomIdentifier.value, "other");
      if (leave === "room") desk.selectedRootRoomIdentifier.value = "main";
      else desk.state.invalidateSession();
      await desk.answer("git", gitStatus("/work/other"));
      assert.equal(desk.repoStatus.value, null);
      desk.close();
    }
  });

  it("keeps the status on screen while the same folder is still being read, and clears another folder's", async () => {
    for (const shown of ["/work/other", "/work/main"]) {
      const desk = createDesk({
        entry: parentEntry("other"),
        recentRooms: [{ identifier: "other", rootPath: "/work/other" } as RecentRootRoom],
      });
      desk.repoStatus.value = gitStatus(shown);
      void desk.state.refreshSelectedSnapshot();
      await desk.answer("openFolder", { error: "moved", snapshot: null });
      await desk.answer("read", room("other"));
      await pass(1_500);
      assert.equal(desk.repoStatus.value?.rootPath ?? null, shown === "/work/other" ? shown : null);
      desk.close();
    }
  });

  it("gives a complete status before any is known, and follows both of its sources", () => {
    const desk = createDesk();
    assert.equal(desk.state.repoStatusValue.value.isGitRepo, false);
    assert.equal(desk.state.repoStatusValue.value.rootPath, "");
    desk.appInfo.value = { workspaceRoot: "/work" } as DesktopAppInfo;
    assert.equal(desk.state.repoStatusValue.value.rootPath, "/work");
    desk.repoStatus.value = gitStatus("/work/main");
    assert.equal(desk.state.repoStatusValue.value.rootPath, "/work/main");
  });
});

describe("desktop app data: the account's room list", () => {
  it("keeps the same lists when nothing changed, and when the read fails", async () => {
    const desk = createDesk();
    void desk.state.refreshAccountRooms();
    await desk.answer("rooms", [accountRoom("main"), accountRoom("old", { archived: true })]);
    const [visible, all] = [desk.accountRooms.value, desk.settingsAccountRooms.value];
    desk.forget();
    void desk.state.refreshAccountRooms();
    await desk.answer("rooms", [accountRoom("main"), accountRoom("old", { archived: true })]);
    assert.equal(desk.accountRooms.value, visible);
    assert.equal(desk.settingsAccountRooms.value, all);
    assert.equal(desk.log.some((line) => line.startsWith("write")), false);
    void desk.state.refreshAccountRooms();
    await desk.refuse("rooms");
    assert.equal(desk.accountRooms.value, visible);
    assert.equal(desk.settingsAccountRooms.value, all);
  });

  it("keeps what it shows of a room while the server has no access answer, and takes the full entry after", async () => {
    const desk = createDesk();
    const focus = (id: string) => ({ roomIdentifier: id }) as DesktopAccountRoomEntry["focusRooms"][number];
    const load = async (rooms: DesktopAccountRoomEntry[]) => { void desk.state.refreshAccountRooms(); await desk.answer("rooms", rooms); };
    const details = () => desk.accountRooms.value.map((room) => [room.roomIdentifier, room.latestMessageId, room.focusRooms.map((child) => child.roomIdentifier)]);
    const unconfirmed = { accessUnconfirmed: true, latestMessageId: null, latestMessageAt: null };
    await load([accountRoom("repo", { latestMessageId: "msg_4", focusRooms: [focus("focus_1")] })]);
    await load([accountRoom("repo", unconfirmed), accountRoom("new", unconfirmed)]);
    assert.deepEqual(details(), [["repo", "msg_4", ["focus_1"]], ["new", null, []]], "a room never shown before has only its entry");
    await load([accountRoom("repo", unconfirmed), accountRoom("new", unconfirmed)]);
    assert.deepEqual(details()[0], ["repo", "msg_4", ["focus_1"]], "a long outage changes nothing either");
    await load([accountRoom("repo", { latestMessageId: "msg_9", focusRooms: [focus("focus_1"), focus("focus_2")] }), accountRoom("new", { latestMessageId: "msg_2" })]);
    assert.deepEqual(details(), [["repo", "msg_9", ["focus_1", "focus_2"]], ["new", "msg_2", []]]);
    await load([accountRoom("new", { latestMessageId: "msg_2" })]);
    assert.deepEqual(roomIds(desk.accountRooms.value), ["new"], "a refusal removes the room");
  });

  it("keeps the lists when the full load cannot read them, and still loads the rest", async () => {
    const desk = createDesk();
    showRooms(desk, [accountRoom("main"), accountRoom("other"), accountRoom("old", { archived: true })]);
    const load = outcome(desk.state.refresh());
    await desk.answer("stream");
    await desk.answerLoadWithoutRooms();
    await desk.refuse("rooms");
    assert.equal(load.value, "done");
    assert.deepEqual(roomIds(desk.accountRooms.value), ["main", "other"]);
    assert.deepEqual(roomIds(desk.settingsAccountRooms.value), ["main", "other", "old"]);
    assert.ok(desk.appInfo.value);
  });

  it("still paints the kept copy of a room after the list could not be read", async () => {
    const desk = createDesk({ entry: focusEntry("focus") });
    showRooms(desk, [accountRoom("main", { focusRooms: [{ roomIdentifier: "focus" }] as never })]);
    void desk.state.refreshSelectedSnapshot();
    await desk.answer("stream");
    await desk.answer("read", room("focus", { messages: ["msg_1"] }));
    void desk.state.refreshAccountRooms();
    await desk.refuse("rooms");
    desk.selectedSnapshot.value = room("main");
    void desk.state.refreshSelectedSnapshot();
    assert.deepEqual(messageIds(desk.selectedSnapshot.value), ["msg_1"]);
  });

  it("keeps the server's rooms when the answer holds only this device's rooms", async () => {
    const server = accountRoom("shared", { source: "joined", displayName: "Server name" });
    const localRoom = (id: string, more: Partial<DesktopAccountRoomEntry> = {}) => accountRoom(id, { source: "local", ...more });
    const marked = (entry: DesktopAccountRoomEntry) => ({ ...entry, serverListFailed: true });
    for (const read of ["poll", "load"] as const) {
      const desk = createDesk();
      showRooms(desk, [localRoom("mine"), accountRoom("main"), server]);
      const partial = [marked(localRoom("new")), marked(localRoom("mine", { archived: true })), marked(localRoom("shared"))];
      if (read === "poll") {
        void desk.state.refreshAccountRooms();
        await desk.answer("rooms", partial);
      } else {
        void desk.state.refresh();
        await desk.answer("stream");
        await desk.answerLoad({ rooms: partial });
      }
      assert.deepEqual(roomIds(desk.accountRooms.value), ["new", "main", "shared"], read);
      assert.deepEqual(roomIds(desk.settingsAccountRooms.value), ["new", "mine", "main", "shared"], read);
      assert.equal(desk.accountRooms.value.at(-1)?.displayName, "Server name", "the server's entry wins over the local record");
      assert.equal(desk.settingsAccountRooms.value.some((entry) => "serverListFailed" in entry), false);
      // The server answers again: its list replaces everything.
      void desk.state.refreshAccountRooms();
      await desk.answer("rooms", [localRoom("new"), accountRoom("main")]);
      assert.deepEqual(roomIds(desk.settingsAccountRooms.value), ["new", "main"], read);
      desk.close();
    }
  });

  it("empties the lists at once when the server refuses the account", async () => {
    for (const status of [401, 403]) {
      for (const read of ["poll", "load"] as const) {
        const desk = createDesk();
        showRooms(desk, [accountRoom("main"), accountRoom("other")]);
        if (read === "poll") void desk.state.refreshAccountRooms();
        else {
          void desk.state.refresh();
          await desk.answer("stream");
          await desk.answerLoadWithoutRooms();
        }
        await desk.refuse("rooms", formatDesktopIpcError({
          code: status === 401 ? "unauthorized" : "forbidden", status, reason: null, message: "No access.",
        }));
        assert.deepEqual(desk.accountRooms.value, [], `${read} ${status}`);
        assert.deepEqual(desk.settingsAccountRooms.value, [], `${read} ${status}`);
        desk.close();
      }
    }
  });

  it("removes a room that is gone from a list that could be read, and all rooms from an empty one", async () => {
    const desk = createDesk();
    showRooms(desk, [accountRoom("main"), accountRoom("other")]);
    void desk.state.refreshAccountRooms();
    await desk.answer("rooms", [accountRoom("main")]);
    assert.deepEqual(roomIds(desk.settingsAccountRooms.value), ["main"]);
    void desk.state.refreshAccountRooms();
    await desk.answer("rooms", []);
    assert.deepEqual(desk.settingsAccountRooms.value, []);
  });

  it("removes a deleted room at once, also when the list cannot be read after it", async () => {
    for (const code of ["ROOM_DELETED", "ROOM_NOT_FOUND"]) {
      const desk = createDesk();
      showRooms(desk, [accountRoom("main"), accountRoom("other", { focusRooms: [{ roomIdentifier: "main" }, { roomIdentifier: "stays" }] as never })]);
      await desk.follow("main");
      void desk.state.handleContentDeleted("main");
      const deleted = refused("main", 404);
      deleted.access.code = code;
      await desk.answer("read", deleted);
      await desk.answer("stream");
      await desk.refuse("rooms");
      for (const list of [desk.accountRooms.value, desk.settingsAccountRooms.value]) {
        assert.deepEqual(roomIds(list), ["other"]);
        assert.deepEqual(list[0]?.focusRooms.map(({ roomIdentifier }) => roomIdentifier), ["stays"]);
      }
      desk.close();
    }
  });

  it("never keeps one account's rooms for another account", async () => {
    const desk = createDesk();
    showRooms(desk, [accountRoom("private")]);
    void desk.state.refreshAccountRooms();
    desk.authStatus.value = signedIn("ben");
    assert.deepEqual([desk.accountRooms.value, desk.settingsAccountRooms.value], [[], []], "gone in the same step");
    await desk.answer("rooms", [accountRoom("private")]);
    assert.deepEqual(desk.accountRooms.value, [], "a list asked for by the account before is dropped");

    // The full load finds out that another account is signed in, or none.
    for (const status of [signedIn("ben"), { ...signedIn("ana"), authenticated: false }, { ...signedIn("ana"), apiUrl: "https://other.test" }]) {
      const other = createDesk();
      showRooms(other, [accountRoom("private")]);
      void other.state.refresh();
      await other.answer("stream");
      await other.answerLoadWithoutRooms(status);
      await other.refuse("rooms");
      assert.deepEqual([other.accountRooms.value, other.settingsAccountRooms.value], [[], []]);
      other.close();
    }
  });

  it("ignores a list that was asked for before the one on screen, from a poll or a full load", async () => {
    const startPoll = async (desk: Desk) => { void desk.state.refreshAccountRooms(); };
    const startLoad = async (desk: Desk) => {
      void desk.state.refresh();
      await desk.answer("stream");
    };
    for (const [older, newer] of [[startPoll, startPoll], [startLoad, startPoll], [startPoll, startLoad]]) {
      for (const [before, now] of [[["main", "gone"], ["main"]], [["main"], ["main", "new"]]]) {
        const desk = createDesk();
        showRooms(desk, before!.map((id) => accountRoom(id)));
        await older!(desk);
        await newer!(desk);
        const [first, second] = desk.waiting("rooms");
        second!.resolve(now!.map((id) => accountRoom(id)));
        if (newer === startLoad) await desk.answerLoadWithoutRooms();
        await settle();
        assert.deepEqual(roomIds(desk.accountRooms.value), now);
        first!.resolve(before!.map((id) => accountRoom(id)));
        if (older === startLoad) await desk.answerLoadWithoutRooms();
        await settle();
        assert.deepEqual(roomIds(desk.accountRooms.value), now);
        assert.deepEqual(roomIds(desk.settingsAccountRooms.value), now);
        desk.close();
      }
    }
  });

  it("does not bring a deleted room back from a list that was asked for before the deletion", async () => {
    const desk = createDesk();
    showRooms(desk, [accountRoom("main"), accountRoom("other")]);
    await desk.follow("main");
    void desk.state.refreshAccountRooms();
    void desk.state.handleContentDeleted("main");
    const deleted = refused("main", 404);
    deleted.access.code = "ROOM_DELETED";
    await desk.answer("read", deleted);
    await desk.answer("rooms", [accountRoom("main"), accountRoom("other")]);
    assert.deepEqual(roomIds(desk.accountRooms.value), ["other"]);
  });

  it("does not bring a room back that the person left or deleted, from a list that was asked for before", async (t) => {
    const storageBefore = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { setItem() {} } });
    t.after(() => {
      if (storageBefore) Object.defineProperty(globalThis, "localStorage", storageBefore);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    });
    const rooms = () => [accountRoom("main", { focusRooms: [{ roomIdentifier: "focus" }] as never }), accountRoom("gone")];
    const shown = (desk: Desk) => [desk.accountRooms.value, desk.settingsAccountRooms.value]
      .map((list) => list.flatMap((entry) => [entry.roomIdentifier, ...roomIds(entry.focusRooms as never)]));
    for (const [action, gone, left] of [
      ["leave", "gone", ["main", "focus"]], ["delete", "gone", ["main", "focus"]], ["delete", "focus", ["main", "gone"]],
    ] as const) {
      for (const first of ["older", "newer"]) {
        const desk = createDesk();
        showRooms(desk, rooms());
        void desk.state.refreshAccountRooms();
        const page = (globalThis as unknown as { window: { letagentsDesktop: { room: object } } }).window;
        Object.assign(page, { confirm: () => true });
        Object.assign(page.letagentsDesktop.room, { leaveAccountRoom: async () => {}, deleteAccountRoom: async () => {} });
        const settings = useDesktopAccountRoomSettings({
          ...desk, recentRootRoomsStorageKey: "test", settingsEntry: parentEntry("main"), openRoomSnapshot() {},
          forgetRoom: (roomIdentifier) => desk.state.forgetAccountRoom(roomIdentifier),
          refresh: async () => {}, refreshAccountRooms: () => desk.state.refreshAccountRooms(),
        });
        if (action === "leave") void settings.leaveAccountRoom(accountRoom(gone));
        else {
          settings.deleteAccountRoom(accountRoom(gone));
          void settings.confirmRoomDeletion(gone);
        }
        await settle();
        const name = `${action} ${gone}, ${first} list first`;
        assert.deepEqual(shown(desk), [left, left], name);
        const [older, newer] = desk.waiting("rooms");
        if (first === "newer") newer!.reject(new Error("offline"));
        await settle();
        older!.resolve(rooms());
        await settle();
        if (first === "older") newer!.reject(new Error("offline"));
        await settle();
        assert.deepEqual(shown(desk), [left, left], name);
        desk.close();
      }
    }
  });

  it("removes a deleted room that is open under another name than the list uses, and never a room that is called as its title", async () => {
    for (const [opened, listed] of [["CODE-1234", "room_7"], ["room_7", "CODE-1234"], ["room_7", "room_7"]] as const) {
      const desk = createDesk({ entry: focusEntry(opened) });
      const shown = room("room_7");
      desk.selectedSnapshot.value = { ...shown, room: { ...shown.room!, code: "CODE-1234", name: "titled" } };
      showRooms(desk, [accountRoom("main"), accountRoom(listed), accountRoom("titled")]);
      await desk.follow(opened);
      void desk.state.handleContentDeleted(opened);
      const deleted = refused(opened, 404);
      deleted.access.code = "ROOM_DELETED";
      await desk.answer("read", deleted);
      await desk.answer("stream");
      await desk.refuse("rooms");
      assert.deepEqual(roomIds(desk.accountRooms.value), ["main", "titled"], `${opened} ${listed}`);
      assert.deepEqual(roomIds(desk.settingsAccountRooms.value), ["main", "titled"], `${opened} ${listed}`);
      desk.close();
    }
  });

  it("removes only the deleted room when another room is still on screen", async () => {
    // The room on screen is titled as the deleted one is called.
    const desk = createDesk({ entry: focusEntry("gone") });
    const other = room("room_7");
    desk.selectedSnapshot.value = { ...other, room: { ...other.room!, name: "gone" } };
    showRooms(desk, [accountRoom("gone"), accountRoom("room_7")]);
    await desk.follow("gone");
    void desk.state.handleContentDeleted("gone");
    const deleted = refused("gone", 404);
    deleted.access.code = "ROOM_DELETED";
    await desk.answer("read", deleted);
    assert.deepEqual(roomIds(desk.accountRooms.value), ["room_7"]);
  });

  it("shows only this device's rooms once the sign-in expired, also from a list read before that", async () => {
    const expired = { ...signedIn("ana"), authenticated: false, account: null } as DesktopAuthStatus;
    const mine = accountRoom("mine", { source: "local" });
    for (const device of [[], [mine]]) {
      const desk = createDesk();
      showRooms(desk, [...device, accountRoom("private")]);
      void desk.state.refresh();
      await desk.answer("stream");
      await desk.answerLoadWithoutRooms(expired);
      await desk.answer("rooms", [...device, accountRoom("private")]);
      assert.deepEqual(roomIds(desk.accountRooms.value), roomIds(device));
      assert.deepEqual(roomIds(desk.settingsAccountRooms.value), roomIds(device));
      // A failed poll keeps what is shown, so nothing of the account may be in it.
      void desk.state.refreshAccountRooms();
      await desk.refuse("rooms");
      assert.deepEqual(roomIds(desk.settingsAccountRooms.value), roomIds(device));
      desk.close();
    }
  });

  it("shows this device's rooms without an account, from a poll, a full load and a partial answer", async () => {
    const signedOut = { ...signedIn("ana"), authenticated: false, account: null } as DesktopAuthStatus;
    for (const more of [{}, { serverListFailed: true }]) {
      const desk = createDesk();
      desk.authStatus.value = signedOut;
      void desk.state.refresh();
      await desk.answer("stream");
      await desk.answerLoadWithoutRooms(signedOut);
      await desk.answer("rooms", [accountRoom("mine", { source: "local", ...more })]);
      assert.deepEqual(roomIds(desk.accountRooms.value), ["mine"]);
      void desk.state.refreshAccountRooms();
      await desk.answer("rooms", [accountRoom("mine", { source: "local", ...more }), accountRoom("new", { source: "local", ...more })]);
      assert.deepEqual(roomIds(desk.accountRooms.value), ["mine", "new"]);
      desk.close();
    }
  });

  it("still shows an older list when the newer one could not be read, or lacked the server's rooms", async () => {
    for (const newer of [null, [accountRoom("mine", { source: "local", serverListFailed: true })]]) {
      const desk = createDesk();
      void desk.state.refreshAccountRooms();
      void desk.state.refreshAccountRooms();
      const [first, second] = desk.waiting("rooms");
      if (newer) second!.resolve(newer);
      else second!.reject(new Error("offline"));
      await settle();
      first!.resolve([accountRoom("main")]);
      await settle();
      assert.deepEqual(roomIds(desk.accountRooms.value), ["main"]);
      desk.close();
    }
  });

  it("shows the list of a first load that also learns the account", async () => {
    const desk = createDesk({ root: null });
    desk.authStatus.value = null;
    void desk.state.refresh();
    await desk.answer("stream");
    await desk.answerLoad({ rooms: [accountRoom("main")] });
    assert.deepEqual(roomIds(desk.accountRooms.value), ["main"]);
  });

  it("reads a focus room that waited for the list again, and leaves a ready room alone", async () => {
    const desk = createDesk({ entry: focusEntry("focus") });
    const waiting = refused("focus", null);
    waiting.access.message = SERVER_LIST_PENDING_MESSAGE;
    desk.selectedSnapshot.value = waiting;
    void desk.state.refreshAccountRooms();
    await desk.answer("rooms", [accountRoom("main")]);
    await desk.answer("stream");
    assert.deepEqual(desk.asked("read"), ["focus"]);
    await desk.answer("read", room("focus"));
    desk.forget();
    void desk.state.refreshAccountRooms();
    await desk.answer("rooms", [accountRoom("main")]);
    assert.deepEqual(desk.asked("read"), []);
  });
});

describe("desktop app data: events that arrive while a room is read", () => {
  it("drops everything held when too much arrives, and reads once more instead", async () => {
    for (const limit of [{ streamBufferMaxEvents: 2 }, { streamBufferMaxBytes: 200 }]) {
      const desk = createDesk(limit);
      await desk.follow("main");
      desk.emit(gap("main", 1));
      for (const id of ["task_1", "task_2", "task_3"]) desk.emit(taskEvent("main", id));
      await desk.answer("read", room("main"));
      await desk.answer("repair");
      assert.deepEqual(taskIds(desk.selectedSnapshot.value), [], "a part of the events is not applied");
      assert.deepEqual(desk.asked("read"), ["main", "main"]);
      await desk.answer("read", room("main", { tasks: ["task_1", "task_2", "task_3"] }));
      assert.equal(taskIds(desk.selectedSnapshot.value).length, 3);
      assert.equal(desk.waiting("read").length, 0, "one more read is enough");
      desk.close();
    }
  });

  it("reads once more when too much arrives during a full load, also without a gap", async () => {
    const desk = createDesk({ streamBufferMaxEvents: 1 });
    const load = outcome(desk.state.refresh());
    await desk.answer("stream");
    desk.emit(taskEvent("main", "task_1"));
    desk.emit(taskEvent("main", "task_2"));
    await desk.answerLoad();
    assert.equal(load.value, "done");
    assert.deepEqual(taskIds(desk.selectedSnapshot.value), [], "a part of the events is not applied");
    assert.deepEqual(desk.asked("read"), ["main", "main"]);
    await desk.answer("read", room("main", { tasks: ["task_1", "task_2"] }));
    assert.deepEqual(taskIds(desk.selectedSnapshot.value), ["task_1", "task_2"]);
    await pass(60_000);
    assert.equal(desk.waiting("read").length, 0, "one more read is enough");
  });

  it("starts one more read, not two, when too much was held and a new gap came too", async () => {
    const desk = createDesk({ streamBufferMaxEvents: 1 });
    const overflowWithNewGap = async () => {
      desk.emit(gap("main", 2));
      desk.emit({ type: "open", roomIdentifier: "main", checkpoint: null, gap: false, verified: true });
      desk.emit(taskEvent("main", "task_1"));
      desk.emit(taskEvent("main", "task_2"));
      desk.forget();
    };
    const finish = async () => {
      assert.deepEqual(desk.asked("read"), ["main"]);
      await desk.answer("read", room("main", { tasks: ["task_1", "task_2"] }));
      assert.deepEqual(desk.calls.filter(({ name }) => name === "repair").at(-1)?.args, ["main", { token: 2 }], "that read closes the new gap");
      await desk.answer("repair");
      assert.deepEqual(taskIds(desk.selectedSnapshot.value), ["task_1", "task_2"]);
      desk.forget();
      await pass(60_000);
      assert.deepEqual(desk.asked("read"), []);
    };
    // A read after a gap.
    await desk.follow("main");
    desk.emit(gap("main", 1));
    let read = desk.waiting("read")[0]!;
    await overflowWithNewGap();
    read.resolve(room("main"));
    await settle();
    await finish();
    // The read of a full load.
    const load = outcome(desk.state.refresh());
    await desk.answer("stream");
    read = desk.waiting("read")[0]!;
    const others = desk.waiting().filter((call) => call !== read);
    await overflowWithNewGap();
    read.resolve(room("main"));
    for (const call of others) call.resolve(loadAnswers[call.name] ?? {});
    await settle();
    await finish();
    assert.equal(load.value, "done");
  });

  it("holds the events of a room that is open under another name than the server uses", async () => {
    const known = (id: string, more: { messages?: string[]; tasks?: string[] } = {}) => {
      const snapshot = room(id, more);
      return { ...snapshot, room: { ...snapshot.room!, code: "CODE-1234", name: "Seven" } };
    };
    for (const [opened, server] of [["CODE-1234", "room_7"], ["Seven", "room_7"], ["room_7", "CODE-1234"]] as const) {
      for (const read of ["gap", "connect"] as const) {
        const desk = createDesk({ entry: focusEntry(opened), selected: known("room_7") });
        if (read === "gap") {
          await desk.follow(opened);
          desk.emit(gap(opened, 1));
        } else {
          await openAndKeep(desk, known("room_7"));
          void desk.state.refreshSelectedSnapshot(undefined, { fresh: true });
          desk.emit(gap(opened, 1));
          await desk.answer("stream");
        }
        desk.emit({ type: "message", roomIdentifier: server, message: message("msg_2"), live: true });
        desk.emit(taskEvent(server, "task_2"));
        assert.deepEqual(taskIds(desk.selectedSnapshot.value), [], "nothing shows before the read");
        await desk.answer("read", known("room_7", { messages: ["msg_1"] }));
        await desk.answer("repair");
        assert.deepEqual(messageIds(desk.selectedSnapshot.value), ["msg_1", "msg_2"], `${opened}, ${read}`);
        assert.deepEqual(taskIds(desk.selectedSnapshot.value), ["task_2"], `${opened}, ${read}`);
        desk.close();
      }
    }
  });

  it("holds nothing of another room: not of the parent, nor of a room that is called as this one is titled", async () => {
    // One event is one too many for this limit: a held one would cause one more read.
    const desk = createDesk({ entry: focusEntry("focus"), streamBufferMaxEvents: 0 });
    const focus = room("focus");
    focus.room = { ...focus.room!, code: "FOCU-1234", name: "elsewhere", parentRoomId: "main" };
    desk.selectedSnapshot.value = focus;
    await desk.follow("focus");
    desk.emit(gap("focus", 1));
    for (const other of ["main", "elsewhere", "room_9"]) desk.emit(taskEvent(other, `task_${other}`));
    await desk.answer("read", focus);
    await desk.answer("repair");
    assert.deepEqual(taskIds(desk.selectedSnapshot.value), []);
    assert.deepEqual(desk.asked("read"), ["focus"]);

    // The room on screen is not the one that is read: its events do not go into that read.
    desk.selectedSnapshot.value = room("main");
    desk.emit(gap("focus", 2));
    desk.emit(taskEvent("main", "task_1"));
    desk.selectedSnapshot.value = focus;
    await desk.answer("read", focus);
    await desk.answer("repair");
    assert.deepEqual(taskIds(desk.selectedSnapshot.value), []);
    assert.deepEqual(desk.asked("read"), ["focus", "focus"]);
  });

  it("applies held events in their order, over the read", async () => {
    const desk = createDesk();
    await desk.follow("main");
    desk.emit(gap("main", 1));
    desk.emit(taskEvent("main", "task_1"));
    desk.emit({ type: "task_remove", roomIdentifier: "main", taskId: "task_1" });
    desk.emit(taskEvent("main", "task_2"));
    desk.emit(taskEvent("elsewhere", "task_9"));
    assert.deepEqual(taskIds(desk.selectedSnapshot.value), [], "nothing shows before the read");
    await desk.answer("read", room("main", { tasks: ["task_1"] }));
    await desk.answer("repair");
    assert.deepEqual(taskIds(desk.selectedSnapshot.value), ["task_2"]);
  });

  it("shows a sent message at once and keeps it when the read that ran did not have it", async () => {
    const desk = createDesk();
    await desk.follow("main");
    desk.emit(gap("main", 1));
    desk.state.handleMessageSent(message("msg_5"));
    assert.deepEqual(messageIds(desk.selectedSnapshot.value), ["msg_5"]);
    await desk.answer("read", room("main", { messages: ["msg_1"] }));
    await desk.answer("repair");
    assert.deepEqual(messageIds(desk.selectedSnapshot.value), ["msg_1", "msg_5"]);
    assert.deepEqual(desk.metadataRefreshes, []);
    desk.state.handleMessageSent({ ...message("msg_6"), threadRootId: "msg_unknown" });
    assert.deepEqual(desk.metadataRefreshes, [undefined], "a reply to a message that is not loaded asks for it");
  });

  it("stops the stream, shows the refusal and reads the room list when the room was deleted", async () => {
    const desk = createDesk();
    await desk.follow("main");
    void desk.state.handleContentDeleted("main");
    const deleted = refused("main", 404);
    deleted.access.code = "ROOM_DELETED";
    await desk.answer("read", deleted);
    assert.equal(desk.selectedSnapshot.value?.access.code, "ROOM_DELETED");
    assert.equal(desk.rootRoomSnapshot.value?.access.code, "ROOM_DELETED");
    assert.deepEqual(desk.asked("stream"), [null]);
    assert.equal(desk.asked("rooms").length, 0, "the list waits until the stream has stopped");
    await desk.answer("stream");
    assert.equal(desk.asked("rooms").length, 1);
    desk.emit(gap("main", 9));
    assert.equal(desk.waiting("read").length, 0, "a late event of the stopped stream reads nothing");
  });

  it("lets the newest of two reads win, also over an older refusal", async () => {
    const desk = createDesk();
    await desk.follow("main");
    desk.state.handleContentDeleted("main");
    desk.state.handleContentDeleted("main");
    const [older, newer] = desk.waiting("read");
    newer!.resolve(room("main", { messages: ["msg_2"] }));
    await settle();
    const deleted = refused("main", 404);
    deleted.access.code = "ROOM_DELETED";
    older!.resolve(deleted);
    await settle();
    assert.deepEqual(messageIds(desk.selectedSnapshot.value), ["msg_2"]);
    assert.deepEqual(desk.asked("stream"), [], "the stream goes on");
  });

  it("ignores an earlier room's read after the stream moved on", async () => {
    const desk = createDesk();
    await desk.follow("main");
    desk.emit(gap("main", 1));
    void desk.state.syncSelectedRoomStream("focus");
    await desk.answer("stream");
    await desk.answer("read", room("main", { messages: ["msg_1"] }));
    assert.deepEqual(messageIds(desk.selectedSnapshot.value), []);
    assert.deepEqual(desk.asked("repair"), []);
  });
});

describe("desktop app data: retries", () => {
  it("waits longer after each failed confirmation, up to 5 seconds, and starts again for a new gap", async () => {
    const desk = createDesk();
    await desk.follow("main");
    desk.emit(gap("main", 1));
    const failOnce = async () => {
      await desk.answer("read", room("main"));
      await desk.refuse("repair");
    };
    await failOnce();
    for (const wait of [500, 1_000, 2_000, 4_000, 5_000, 5_000]) {
      await pass(wait - 1);
      assert.equal(desk.waiting("read").length, 0, `no read before ${wait} ms`);
      await pass(1);
      assert.equal(desk.waiting("read").length, 1, `one read after ${wait} ms`);
      await failOnce();
    }
    desk.emit(gap("main", 2));
    await failOnce();
    await pass(500);
    assert.equal(desk.waiting("read").length, 1);
    await desk.answer("read", room("main"));
    await desk.answer("repair");
    desk.forget();
    await pass(60_000);
    assert.deepEqual(desk.log, [], "a confirmed gap is not read again");
  });

  it("leaves no timer behind when the stream stops, moves on or the session ends", async () => {
    for (const end of [
      (desk: Desk) => desk.state.syncSelectedRoomStream(null),
      (desk: Desk) => desk.state.syncSelectedRoomStream("focus"),
      (desk: Desk) => desk.state.invalidateSession(),
    ]) {
      const desk = createDesk();
      await desk.follow("main");
      desk.emit(gap("main", 1));
      await desk.answer("read", room("main"));
      await desk.refuse("repair");
      void end(desk);
      await settle();
      desk.forget();
      await pass(60_000);
      assert.deepEqual(desk.log, []);
      desk.close();
    }
  });

  it("releases the timeout of a read that answered or failed, and reports one that did neither", async (context) => {
    const running = new Set<unknown>();
    const { setTimeout: start, clearTimeout: stop } = globalThis;
    context.mock.method(globalThis, "setTimeout", (run: () => void, ms?: number) => {
      const timer = start(run, ms);
      running.add(timer);
      return timer;
    });
    context.mock.method(globalThis, "clearTimeout", (timer: NodeJS.Timeout) => {
      running.delete(timer);
      stop(timer);
    });
    const desk = createDesk({ entry: focusEntry("focus"), snapshotTimeoutMs: 100 });
    for (const end of ["answer", "refuse"] as const) {
      const read = outcome(desk.state.refreshSelectedSnapshot(undefined, { fresh: true }));
      await desk.answer("stream");
      assert.equal(running.size, 1);
      if (end === "answer") await desk.answer("read", room("focus"));
      else await desk.refuse("read", "offline");
      assert.equal(running.size, 0, `no timer is left after ${end}`);
      assert.equal(read.value, end === "answer" ? "done" : "failed: offline");
    }
    const hung = outcome(desk.state.refreshSelectedSnapshot(undefined, { fresh: true }));
    await desk.answer("stream");
    await pass(100);
    assert.equal(hung.value, "failed: focus snapshot timed out");
    assert.equal(desk.state.selectedSnapshotLoading.value, false);
  });
});

describe("desktop app data: what the room view reports", () => {
  it("shows an opened room in one step and asks for its details", () => {
    const desk = createDesk();
    desk.forget();
    desk.state.handleRefreshRoom(room("opened"));
    assert.deepEqual(desk.log, [
      "write rootRoomSnapshot", "write selectedSnapshot", "write selectedRootRoomIdentifier", "remember", "reconcile",
    ]);
    assert.deepEqual(desk.metadataRefreshes, [0]);
  });

  it("renames the room on screen and its kept copy, and only its own copy", () => {
    const desk = createDesk();
    desk.state.handleRoomRenamed({ ...room("main").room!, displayName: "New name" });
    assert.equal(desk.selectedSnapshot.value?.room?.displayName, "New name");
    assert.equal(desk.rootRoomSnapshot.value?.room?.displayName, "New name");
    desk.selectedSnapshot.value = room("focus");
    desk.state.handleRoomRenamed({ ...room("focus").room!, displayName: "Focus name" });
    assert.equal(desk.selectedSnapshot.value?.room?.displayName, "Focus name");
    assert.equal(desk.rootRoomSnapshot.value?.room?.displayName, "New name");
  });

  it("reads a focus room again after an outside change, and asks for the main room's full read", async () => {
    const desk = createDesk({ entry: focusEntry("focus") });
    void desk.state.refreshActiveRoom();
    await desk.answer("stream");
    assert.deepEqual(desk.asked("read"), ["focus"]);
    assert.deepEqual(desk.metadataRefreshes, []);
    desk.activeEntry.value = parentEntry("main");
    await desk.state.refreshActiveRoom();
    assert.deepEqual(desk.metadataRefreshes, [0]);
    assert.deepEqual(desk.asked("read"), ["focus"]);
  });
});

describe("desktop app data: unmount", () => {
  it("stops every watcher and drops the artifact read that runs", async () => {
    const desk = createDesk();
    await desk.follow("main");
    desk.emit({ type: "artifact_update", roomIdentifier: "main", artifactIdentityKey: "pr:1", artifact: null });
    desk.emit({ type: "artifact_update", roomIdentifier: "main", artifactIdentityKey: "pr:2", artifact: null });
    assert.deepEqual(desk.asked("artifacts"), ["main"]);
    const scopeBefore = activityUnread.scope;
    desk.scope.stop();
    desk.authStatus.value = signedIn("ben");
    assert.equal(activityUnread.scope, scopeBefore, "the badge no longer follows this layer");
    await desk.answer("artifacts", [artifact("pr:1")]);
    assert.deepEqual(desk.selectedSnapshot.value?.roomArtifacts, []);
    assert.deepEqual(desk.asked("artifacts"), ["main"], "no trailing read");
    desk.emit({ type: "artifact_update", roomIdentifier: "main", artifactIdentityKey: "pr:3", artifact: null });
    assert.deepEqual(desk.asked("artifacts"), ["main"], "no new read");
  });

  it("reads no room again for a gap, from a timer that waits or one that would start later", async () => {
    for (const unmount of ["while the timer waits", "during the read", "during the confirmation"]) {
      const desk = createDesk();
      await desk.follow("main");
      desk.emit(gap("main", 1));
      if (unmount === "during the read") desk.scope.stop();
      await desk.answer("read", unmount === "during the read" ? refused("main", 503) : room("main"));
      if (unmount === "during the confirmation") desk.scope.stop();
      if (desk.waiting("repair").length) await desk.refuse("repair");
      if (unmount === "while the timer waits") desk.scope.stop();
      desk.forget();
      await pass(60_000);
      assert.deepEqual(desk.asked("read"), [], unmount);
      // A late event of the stream reports a gap: its failed read starts no timer either.
      desk.emit(gap("main", 2));
      if (desk.waiting("read").length) await desk.refuse("read");
      desk.forget();
      await pass(60_000);
      assert.deepEqual(desk.asked("read"), [], unmount);
      desk.close();
    }
  });

  it("no longer keeps rooms from outside changes for a later paint", async () => {
    const desk = createDesk({ entry: focusEntry("focus") });
    void desk.state.refreshSelectedSnapshot();
    await desk.answer("stream");
    await desk.answer("read", room("focus", { messages: ["msg_1"] }));
    desk.scope.stop();
    desk.selectedSnapshot.value = room("focus", { messages: ["msg_1", "msg_2"] });
    desk.accountRooms.value = [accountRoom("focus")];
    desk.accountRooms.value = [];
    desk.selectedSnapshot.value = room("main");
    void desk.state.refreshSelectedSnapshot();
    assert.deepEqual(messageIds(desk.selectedSnapshot.value), ["msg_1"]);
  });
});

function signedIn(id: string): DesktopAuthStatus {
  return { authenticated: true, account: { id }, apiUrl: "https://example.test" } as DesktopAuthStatus;
}

function gitStatus(rootPath: string, roomIdentifier: string | null = null): RepoStatus {
  return { rootPath, isGitRepo: true, branch: "main", worktrees: [], roomIdentifier } as unknown as RepoStatus;
}

function accountRoom(roomIdentifier: string, more: Partial<DesktopAccountRoomEntry> = {}): DesktopAccountRoomEntry {
  return { roomIdentifier, displayName: roomIdentifier, name: roomIdentifier, archived: false, focusRooms: [], ...more } as DesktopAccountRoomEntry;
}

function message(id: string): DesktopRoomMessage {
  return { id, sender: "Ana", text: id, attachments: [], timestamp: "2026-01-01T00:00:00.000Z", threadRootId: id } as unknown as DesktopRoomMessage;
}

function task(id: string): DesktopTaskSummary {
  return { id, title: id, status: "todo" } as DesktopTaskSummary;
}

function githubEvent(id: string): DesktopGitHubRoomEvent {
  return { id, eventType: "pull_request", createdAt: "2026-01-01T00:00:00.000Z" } as DesktopGitHubRoomEvent;
}

function artifact(identityKey: string): DesktopRoomSharedArtifact {
  return { roomId: "main", identityKey, updatedAt: "2026-01-01T00:00:00.000Z" } as DesktopRoomSharedArtifact;
}

function entryFor(kind: RoomEntry["kind"], roomIdentifier: string): RoomEntry {
  return {
    id: `room:${kind}:${roomIdentifier}`, type: "room", kind, roomIdentifier, title: roomIdentifier, meta: "Room",
    sectionLabel: "Room", headline: roomIdentifier, description: "", latestMessageId: null, latestMessageAt: null,
    hasUnread: false, pinned: false, source: "current",
  };
}
const parentEntry = (roomIdentifier: string) => entryFor("parent", roomIdentifier);
const focusEntry = (roomIdentifier: string) => entryFor("focus", roomIdentifier);

function room(
  identifier: string,
  { messages = [], tasks = [] }: { messages?: string[]; tasks?: string[] } = {},
): DesktopRoomSnapshot {
  const kind: DesktopRoomInfo["kind"] = identifier.startsWith("focus") ? "focus" : "main";
  return {
    roomIdentifier: identifier,
    access: {
      status: "ready", title: "", message: "", roomIdentifier: identifier, deviceFlowUrl: null, code: null, httpStatus: null,
    },
    room: { identifier, code: "", name: identifier, displayName: identifier, kind } as DesktopRoomInfo,
    storage: { roomIdentifier: identifier, effectiveMode: "cloud", localRoom: null } as DesktopRoomSnapshot["storage"],
    focusRooms: [], tasks: tasks.map(task), participants: [], participantHiddenCount: 0, presence: [],
    reasoningSessions: [], recentActivity: [], roomArtifacts: [], messages: messages.map(message), githubEvents: null,
  } as unknown as DesktopRoomSnapshot;
}

function refused(identifier: string, httpStatus: number | null): DesktopRoomSnapshot {
  const snapshot = room(identifier);
  return { ...snapshot, access: { ...snapshot.access, status: "unavailable", httpStatus }, room: null };
}
