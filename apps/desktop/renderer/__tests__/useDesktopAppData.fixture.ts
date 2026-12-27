// Shared fixtures for the useDesktopAppData tests, split out of useDesktopAppData.test.ts.
// It is not a test file: the *.test.ts glob does not match it.
import { computed, effectScope, ref, watch, type Ref } from "vue";
import type {
  DesktopAccountRoomEntry,
  DesktopAccountRoomListOptions,
  DesktopAppInfo,
  DesktopAuthStatus,
  DesktopFocusRoomInfo,
  DesktopMcpInstallState,
  DesktopMcpInstallTargetId,
  DesktopReasoningSession,
  DesktopRepoRoomSelection,
  DesktopRoomInfo,
  DesktopRoomMessage,
  DesktopRoomDeliveryRepair,
  DesktopRoomSharedArtifact,
  DesktopRoomSnapshot,
  DesktopTaskSummary,
  DiagnosticsSnapshot,
  RepoStatus,
  WorkerSnapshot,
} from "../../electron/ipc-types";
import type { RoomEntry, SidebarEntry } from "../src/components/desktop/types";
import { useDesktopAppData } from "../src/composables/useDesktopAppData";
import type { RecentRootRoom } from "../src/domain/sidebar-rooms";

export function createHarness(options: {
  deliveryRepairRetryMs?: number;
  snapshotTimeoutMs?: number;
  openedRoom?: DesktopRepoRoomSelection;
  selectedRootRoomIdentifier?: string;
  currentParentRoom?: () => RoomEntry;
  reconcileActiveEntry?: () => void;
  syncRoomStream?: (roomIdentifier: string | null, afterMessageId?: string | null) => Promise<void>;
} = {}): {
  accountRooms: Ref<DesktopAccountRoomEntry[]>;
  authStatus: Ref<DesktopAuthStatus | null>;
  activeEntry: Ref<SidebarEntry>;
  getSnapshotRequests: Array<string | null>;
  /** The options of each snapshot read, in order; undefined for a full read. */
  getSnapshotOptions: Array<unknown>;
  deliveryRepairs: Array<{ roomIdentifier: string; repair: DesktopRoomDeliveryRepair }>;
  deliveryRepairFailures: number;
  getArtifactsRequests: Array<string>;
  metadataRefreshCalls: Array<number | undefined>;
  nextArtifacts: DesktopRoomSharedArtifact[] | Promise<DesktopRoomSharedArtifact[]>;
  listAccountRoomsCalls: Array<DesktopAccountRoomListOptions | undefined>;
  nextAccountRooms: DesktopAccountRoomEntry[];
  nextAppInfo: Promise<DesktopAppInfo>;
  nextSelectedSnapshot: Promise<DesktopRoomSnapshot>;
  nextStreamReady: Promise<void>;
  repairStreamDeliveryAvailable: boolean;
  repoStatus: Ref<RepoStatus | null>;
  rootRoomSnapshot: Ref<DesktopRoomSnapshot | null>;
  selectedSnapshot: Ref<DesktopRoomSnapshot | null>;
  sessionGeneration: Ref<number>;
  selectedRootRoomIdentifier: Ref<string | null>;
  settingsAccountRooms: Ref<DesktopAccountRoomEntry[]>;
  state: ReturnType<typeof useDesktopAppData>;
  windowBridge: object;
} {
  const rootRoomSnapshot = ref<DesktopRoomSnapshot | null>(roomSnapshot("room_parent", {
    focusRooms: [
      focusRoomInfo("focus_a", "Focus A"),
      focusRoomInfo("focus_b", "Focus B"),
    ],
  }));
  const selectedSnapshot = ref<DesktopRoomSnapshot | null>(null);
  const repoStatus = ref<RepoStatus | null>(null);
  const activeEntry = ref<SidebarEntry>(focusEntry("focus_a", "Focus A"));
  const accountRooms = ref<DesktopAccountRoomEntry[]>([]);
  const authStatus = ref<DesktopAuthStatus | null>(null);
  const settingsAccountRooms = ref<DesktopAccountRoomEntry[]>([]);
  const sessionGeneration = ref(0);
  const selectedRootRoomIdentifier = ref<string | null>(options.selectedRootRoomIdentifier || "room_parent");
  const getSnapshotRequests: Array<string | null> = [];
  const getSnapshotOptions: Array<unknown> = [];
  const deliveryRepairs: Array<{ roomIdentifier: string; repair: DesktopRoomDeliveryRepair }> = [];
  const getArtifactsRequests: Array<string> = [];
  const metadataRefreshCalls: Array<number | undefined> = [];
  const listAccountRoomsCalls: Array<DesktopAccountRoomListOptions | undefined> = [];
  const harness = {
    nextSelectedSnapshot: Promise.resolve(roomSnapshot("focus_a", {
      kind: "focus",
      parentRoomId: "room_parent",
    })),
    nextAccountRooms: [] as DesktopAccountRoomEntry[],
    nextArtifacts: [] as DesktopRoomSharedArtifact[] | Promise<DesktopRoomSharedArtifact[]>,
    nextAppInfo: Promise.resolve({} as DesktopAppInfo),
    nextStreamReady: Promise.resolve(),
    deliveryRepairFailures: 0,
    repairStreamDeliveryAvailable: true,
  };

  const state = useDesktopAppData({
    accountRooms,
    activeEntry,
    appInfo: ref<DesktopAppInfo | null>(null),
    authStatus,
    currentParentRoom: computed(() => options.currentParentRoom?.() ?? parentEntry()),
    diagnostics: ref<DiagnosticsSnapshot | null>(null),
    loading: ref(false),
    mcpInstallState: ref<DesktopMcpInstallState | null>(null),
    reconcileActiveEntry: () => options.reconcileActiveEntry?.(),
    rememberRootRoomSnapshot: () => undefined,
    recentRootRooms: ref<RecentRootRoom[]>(options.openedRoom ? [{
      identifier: "room_parent", kind: "project", rootPath: options.openedRoom.repoPath,
      displayName: "Project", meta: "Room", updatedAt: "2026-09-16T00:00:00.000Z",
    }] : []),
    repoStatus,
    resolveSelectedRoomIdentifier: () => activeEntry.value.type === "room" ? activeEntry.value.roomIdentifier : null,
    rootRoomSnapshot,
    scheduleLiveMetadataRefresh: (delayMs?: number) => {
      metadataRefreshCalls.push(delayMs);
    },
    sessionGeneration,
    selectedMcpTargetIds: ref<DesktopMcpInstallTargetId[]>([]),
    selectedRootRoomIdentifier,
    selectedSnapshot,
    settingsAccountRooms,
    deliveryRepairRetryMs: options.deliveryRepairRetryMs,
    snapshotTimeoutMs: options.snapshotTimeoutMs,
    syncRoomStream: options.syncRoomStream ?? (async () => harness.nextStreamReady),
    workers: ref<WorkerSnapshot[]>([]),
  });

  return {
    accountRooms,
    authStatus,
    activeEntry,
    deliveryRepairs,
    get deliveryRepairFailures() {
      return harness.deliveryRepairFailures;
    },
    set deliveryRepairFailures(value: number) {
      harness.deliveryRepairFailures = value;
    },
    getSnapshotRequests,
    getSnapshotOptions,
    getArtifactsRequests,
    metadataRefreshCalls,
    listAccountRoomsCalls,
    get nextArtifacts() {
      return harness.nextArtifacts;
    },
    set nextArtifacts(value: DesktopRoomSharedArtifact[] | Promise<DesktopRoomSharedArtifact[]>) {
      harness.nextArtifacts = value;
    },
    get nextAccountRooms() {
      return harness.nextAccountRooms;
    },
    set nextAccountRooms(value: DesktopAccountRoomEntry[]) {
      harness.nextAccountRooms = value;
    },
    get nextAppInfo() {
      return harness.nextAppInfo;
    },
    set nextAppInfo(value: Promise<DesktopAppInfo>) {
      harness.nextAppInfo = value;
    },
    get nextSelectedSnapshot() {
      return harness.nextSelectedSnapshot;
    },
    get nextStreamReady() {
      return harness.nextStreamReady;
    },
    set nextStreamReady(value: Promise<void>) {
      harness.nextStreamReady = value;
    },
    set nextSelectedSnapshot(value: Promise<DesktopRoomSnapshot>) {
      harness.nextSelectedSnapshot = value;
    },
    get repairStreamDeliveryAvailable() {
      return harness.repairStreamDeliveryAvailable;
    },
    set repairStreamDeliveryAvailable(value: boolean) {
      harness.repairStreamDeliveryAvailable = value;
    },
    repoStatus,
    rootRoomSnapshot,
    selectedSnapshot,
    sessionGeneration,
    selectedRootRoomIdentifier,
    settingsAccountRooms,
    state,
    windowBridge: {
      letagentsDesktop: {
        app: {
          getInfo: async (): Promise<DesktopAppInfo> => harness.nextAppInfo,
        },
        auth: {
          getStatus: async (): Promise<DesktopAuthStatus> => ({} as DesktopAuthStatus),
        },
        diagnostics: {
          getSnapshot: async (): Promise<DiagnosticsSnapshot> => ({} as DiagnosticsSnapshot),
        },
        room: {
          startStream: async () => harness.nextStreamReady,
          get repairStreamDelivery() {
            if (!harness.repairStreamDeliveryAvailable) return undefined;
            return async (
              roomIdentifier: string,
              repair: DesktopRoomDeliveryRepair,
            ): Promise<void> => {
              deliveryRepairs.push({ roomIdentifier, repair });
              if (harness.deliveryRepairFailures > 0) {
                harness.deliveryRepairFailures -= 1;
                throw new Error("repair handoff unavailable");
              }
            };
          },
          getSnapshot: async (roomIdentifier: string | null, snapshotOptions?: unknown): Promise<DesktopRoomSnapshot> => {
            getSnapshotRequests.push(roomIdentifier);
            getSnapshotOptions.push(snapshotOptions);
            return harness.nextSelectedSnapshot;
          },
          listAccountRooms: async (
            options?: DesktopAccountRoomListOptions,
          ): Promise<DesktopAccountRoomEntry[]> => {
            listAccountRoomsCalls.push(options);
            return harness.nextAccountRooms;
          },
          getArtifacts: async (roomIdentifier: string): Promise<DesktopRoomSharedArtifact[]> => {
            getArtifactsRequests.push(roomIdentifier);
            return harness.nextArtifacts;
          },
        },
        repos: {
          getStatus: async (): Promise<RepoStatus> => repoStatusFixture(),
          openRoom: async (): Promise<DesktopRepoRoomSelection> => options.openedRoom || canceledOpenRoom(),
        },
        setup: {
          getMcpInstallState: async (): Promise<DesktopMcpInstallState> => ({
            completed: true,
            completedAt: null,
            selectedTargetId: null,
            targets: [],
          }),
        },
        workers: {
          list: async (): Promise<WorkerSnapshot[]> => [],
        },
      },
    },
  };
}

export async function withDesktopBridge<T>(
  value: object,
  callback: () => Promise<T>,
): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value,
  });
  try {
    return await callback();
  } finally {
    if (previous) {
      Object.defineProperty(globalThis, "window", previous);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }
}

export function accountRoomEntry(
  roomIdentifier: string,
  overrides: Partial<DesktopAccountRoomEntry> = {},
): DesktopAccountRoomEntry {
  return {
    roomIdentifier,
    displayName: roomIdentifier,
    name: roomIdentifier,
    kind: "main",
    parentRoomId: null,
    focusKey: null,
    sourceTaskId: null,
    focusStatus: null,
    role: "participant",
    source: null,
    pinned: false,
    archived: false,
    canLeave: true,
    canDelete: false,
    deleteReason: null,
    firstOpenedAt: null,
    lastOpenedAt: null,
    latestMessageId: null,
    latestMessageAt: null,
    gitRoom: null,
    focusRooms: [],
    ...overrides,
  };
}

export function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

export function parentEntry(): RoomEntry {
  return parentEntryFor("room_parent", "Parent Room");
}

export function parentEntryFor(roomIdentifier: string, title = roomIdentifier): RoomEntry {
  return {
    id: `room:parent:${roomIdentifier}`,
    type: "room",
    kind: "parent",
    roomIdentifier,
    title,
    meta: "Room",
    sectionLabel: "Room",
    headline: "Parent Room",
    description: "",
    latestMessageId: null,
    latestMessageAt: null,
    hasUnread: false,
    pinned: false,
    source: "current",
  };
}

export function focusEntry(roomIdentifier: string, title = roomIdentifier): RoomEntry {
  return {
    id: `room:focus:${roomIdentifier}`,
    type: "room",
    kind: "focus",
    roomIdentifier,
    title,
    meta: "Focus room",
    sectionLabel: "Focus Room",
    headline: title,
    description: "",
    latestMessageId: null,
    latestMessageAt: null,
    hasUnread: false,
    pinned: false,
    source: "current",
  };
}

export function roomSnapshot(
  identifier: string,
  options: {
    kind?: DesktopRoomInfo["kind"];
    parentRoomId?: string | null;
    focusRooms?: DesktopFocusRoomInfo[];
    tasks?: DesktopRoomSnapshot["tasks"];
    messages?: DesktopRoomMessage[];
  } = {},
): DesktopRoomSnapshot {
  const kind = options.kind || "main";
  return {
    roomIdentifier: identifier,
    access: {
      status: "ready",
      title: "",
      message: "",
      roomIdentifier: identifier,
      deviceFlowUrl: null,
      code: null,
      httpStatus: null,
    },
    room: {
      identifier,
      code: "",
      name: identifier,
      displayName: identifier,
      role: "admin",
      authenticated: true,
      kind,
      parentRoomId: options.parentRoomId ?? null,
      focusKey: kind === "focus" ? identifier : null,
      sourceTaskId: null,
      focusStatus: kind === "focus" ? "active" : null,
      focusParentVisibility: null,
      focusActivityScope: null,
      focusGitHubEventRouting: null,
      focusSettings: null,
      focusArchivedAt: null,
      concludedAt: null,
      conclusionSummary: null,
      conclusionDetails: null,
      gitRoom: null,
    },
    storage: {
      roomIdentifier: identifier,
      defaultMode: "cloud",
      overrideMode: "inherit",
      effectiveMode: "cloud",
      isLocalRoom: false,
      localRoom: null,
      databasePath: "",
      localFilesPath: "",
    },
    focusRooms: options.focusRooms || [],
    tasks: options.tasks || [],
    participants: [],
    participantHiddenCount: 0,
    presence: [],
    reasoningSessions: [],
    recentActivity: [],
    roomArtifacts: [],
    messages: options.messages || [],
    githubEvents: null,
  };
}

export function nonReadySnapshot(
  identifier: string,
  status: DesktopRoomSnapshot["access"]["status"],
): DesktopRoomSnapshot {
  const snapshot = roomSnapshot(identifier);
  return {
    ...snapshot,
    access: {
      ...snapshot.access,
      status,
    },
    room: null,
    messages: [],
  };
}

export function focusRoomInfo(identifier: string, displayName: string): DesktopFocusRoomInfo {
  return {
    roomId: identifier,
    identifier,
    name: identifier,
    displayName,
    code: null,
    kind: "focus",
    attachmentsEnabled: true,
    parentRoomId: "room_parent",
    focusKey: identifier,
    sourceTaskId: null,
    focusStatus: "active",
    focusParentVisibility: null,
    focusActivityScope: null,
    focusGitHubEventRouting: null,
    focusSettings: null,
    focusArchivedAt: null,
    concludedAt: null,
    conclusionSummary: null,
    conclusionDetails: null,
    gitRoom: null,
    createdAt: "2026-07-02T00:00:00.000Z",
  };
}

export function roomMessage(id: string, text: string): DesktopRoomMessage {
  return {
    id,
    sender: "EmmyMay",
    text,
    attachments: [],
    agentPromptKind: null,
    source: "browser",
    timestamp: `2026-07-02T00:00:0${id.replace("msg_", "")}.000Z`,
    actorLabel: null,
    agentIdentity: null,
    threadRootId: id,
    threadReplyToId: null,
    thread: null,
    replyTo: null,
  };
}

export function messageIds(snapshot: DesktopRoomSnapshot | null): string[] {
  return snapshot?.messages.map((message) => message.id) || [];
}

export function focusSnapshot(messages: DesktopRoomMessage[] = []): DesktopRoomSnapshot {
  return roomSnapshot("focus_a", {
    kind: "focus",
    parentRoomId: "room_parent",
    messages,
  });
}

export function taskSummary(id: string): DesktopTaskSummary {
  return { id, title: id, status: "todo" } as DesktopTaskSummary;
}

export function reasoningSession(id: string): DesktopReasoningSession {
  return { id, createdAt: "2026-07-02T00:00:00.000Z", updatedAt: "2026-07-02T00:00:00.000Z" } as DesktopReasoningSession;
}

export function sharedArtifact(identityKey: string): DesktopRoomSharedArtifact {
  return {
    roomId: "focus_a",
    identityKey,
    provider: "github",
    kind: "pull_request",
    artifactId: null,
    artifactNumber: null,
    title: null,
    url: null,
    ref: null,
    state: null,
    detail: null,
    source: "github_event",
    firstSeenAt: "2026-07-02T00:00:00.000Z",
    updatedAt: "2026-07-02T00:00:00.000Z",
    linkedTaskIds: [],
  };
}

export async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

export function repoStatusFixture(): RepoStatus {
  return {
    rootPath: "/Users/emmy/Projects/letagents",
    branch: "staging",
    worktrees: [],
  };
}

export function canceledOpenRoom(): DesktopRepoRoomSelection {
  return {
    canceled: true,
    repoPath: null,
    repoStatus: null,
    roomIdentifier: null,
    source: null,
    snapshot: null,
    error: null,
    warning: null,
  };
}

type SimulatedHandshake = "gap" | "clean" | "timeout";

/**
 * Drives the data layer the way the app does: App watchers start the stream
 * for the selected room and reload the selection when the entry changes. The
 * fake main process sends the frames in the order measured in the real app
 * (transport open; verified gap with a repair token; verified gap:false) and
 * resolves startStream only after them. Starting another room stops the old
 * stream and releases its waiters, as `stopActiveRoomStream` does.
 */
export function createSwitchSimulation(options: {
  handshake: SimulatedHandshake;
  coldStart?: { storedEntry: RoomEntry };
}) {
  const timeline: string[] = [];
  let mainStream: { room: string; ready: Promise<void>; release: () => void } | null = null;
  let repairTokens = 100;
  let restoredEntry = false;
  const current = { harness: null as ReturnType<typeof createHarness> | null };
  const emit = (event: Parameters<ReturnType<typeof useDesktopAppData>["handleRoomStreamEvent"]>[0]) => {
    current.harness!.state.handleRoomStreamEvent(event);
  };
  const harness = createHarness({
    currentParentRoom: () => parentEntryFor(current.harness?.rootRoomSnapshot.value?.roomIdentifier || "room_parent"),
    reconcileActiveEntry: () => {
      if (!options.coldStart || restoredEntry) return;
      restoredEntry = true;
      current.harness!.activeEntry.value = options.coldStart.storedEntry;
    },
    syncRoomStream: async (roomIdentifier) => {
      if (!roomIdentifier) {
        mainStream?.release();
        mainStream = null;
        return;
      }
      if (roomIdentifier !== mainStream?.room) {
        mainStream?.release();
        const ready = deferred<void>();
        const stream = { room: roomIdentifier, ready: ready.promise, release: () => ready.resolve() };
        mainStream = stream;
        timeline.push(`start:${roomIdentifier}`);
        void (async () => {
          await flushAsync();
          if (mainStream !== stream) return;
          emit({ type: "open", roomIdentifier, checkpoint: null, gap: false, verified: false });
          await flushAsync();
          if (mainStream !== stream) return;
          if (options.handshake === "gap") {
            const token = ++repairTokens;
            timeline.push(`gap:${roomIdentifier}:${token}`);
            emit({ type: "open", roomIdentifier, checkpoint: null, gap: true, verified: true, deliveryRepairToken: token });
            emit({ type: "open", roomIdentifier, checkpoint: null, gap: false, verified: true, deliveryRepairToken: undefined });
          } else if (options.handshake === "clean") {
            emit({ type: "open", roomIdentifier, checkpoint: null, gap: false, verified: true });
          } else {
            emit({ type: "open", roomIdentifier, checkpoint: null, gap: true, verified: false });
          }
          timeline.push(`ready:${roomIdentifier}`);
          stream.release();
        })();
      }
      await mainStream.ready;
    },
  });
  current.harness = harness;
  const bridge = harness.windowBridge as { letagentsDesktop: { room: {
    getSnapshot: (identifier: string | null, snapshotOptions?: unknown) => Promise<DesktopRoomSnapshot>;
  } } };
  const simulation = {
    harness,
    timeline,
    emit,
    /** Replaces the default read; the default answers after one task. */
    read: null as null | ((roomIdentifier: string) => Promise<DesktopRoomSnapshot>),
    async settle(): Promise<void> {
      for (let index = 0; index < 30; index += 1) await flushAsync();
    },
    snapshotRequests(roomIdentifier: string): number {
      return harness.getSnapshotRequests.filter((identifier) => identifier === roomIdentifier).length;
    },
    /** Stops the watchers and the pending repair retries, so a failed test cannot keep the process alive. */
    dispose(): void {
      scope.stop();
      harness.state.invalidateSession();
    },
  };
  bridge.letagentsDesktop.room.getSnapshot = async (identifier, snapshotOptions) => {
    const roomIdentifier = identifier || "room_parent";
    harness.getSnapshotRequests.push(identifier);
    harness.getSnapshotOptions.push(snapshotOptions);
    timeline.push(`read:${roomIdentifier}`);
    if (simulation.read) return simulation.read(roomIdentifier);
    await flushAsync();
    return simulatedSnapshot(roomIdentifier);
  };
  const repairStreamDelivery = (harness.windowBridge as { letagentsDesktop: { room: {
    repairStreamDelivery?: (roomIdentifier: string, repair: DesktopRoomDeliveryRepair) => Promise<void>;
  } } }).letagentsDesktop.room;
  const descriptor = Object.getOwnPropertyDescriptor(repairStreamDelivery, "repairStreamDelivery");
  Object.defineProperty(repairStreamDelivery, "repairStreamDelivery", {
    configurable: true,
    get() {
      const repair = descriptor?.get?.call(repairStreamDelivery);
      return repair && (async (roomIdentifier: string, value: DesktopRoomDeliveryRepair) => {
        timeline.push(`ack:${roomIdentifier}:${value.token}`);
        return repair(roomIdentifier, value);
      });
    },
  });

  if (options.coldStart) {
    harness.rootRoomSnapshot.value = null;
    harness.selectedSnapshot.value = null;
  } else {
    harness.rootRoomSnapshot.value = simulatedSnapshot("room_parent");
    harness.selectedSnapshot.value = simulatedSnapshot("room_parent");
  }
  harness.activeEntry.value = parentEntry();

  const scope = effectScope();
  scope.run(() => {
    const selectedRoomIdentifier = computed(() => {
      const snapshot = harness.selectedSnapshot.value;
      if (!snapshot || snapshot.access.status !== "ready") return null;
      return snapshot.room?.identifier || snapshot.roomIdentifier || null;
    });
    watch(selectedRoomIdentifier, (roomIdentifier) => {
      void harness.state.syncSelectedRoomStream(roomIdentifier).catch(() => undefined);
    });
    watch(() => harness.selectedSnapshot.value?.messages.at(-1)?.id || null, () => {
      if (selectedRoomIdentifier.value) {
        void harness.state.syncSelectedRoomStream(selectedRoomIdentifier.value).catch(() => undefined);
      }
    });
    watch(harness.activeEntry, (next, previous) => {
      if (!harness.rootRoomSnapshot.value || next.id === previous?.id) return;
      void harness.state.refreshSelectedSnapshot(harness.rootRoomSnapshot.value).catch(() => undefined);
    });
  });

  return simulation;
}

/** Starts the simulation in room_parent with its stream connected and its reads forgotten. */
export async function connectedSwitchSimulation(handshake: SimulatedHandshake) {
  const simulation = createSwitchSimulation({ handshake });
  await withDesktopBridge(simulation.harness.windowBridge, async () => {
    await simulation.harness.state.syncSelectedRoomStream("room_parent");
    await simulation.settle();
  });
  simulation.harness.getSnapshotRequests.length = 0;
  simulation.harness.getSnapshotOptions.length = 0;
  simulation.harness.deliveryRepairs.length = 0;
  simulation.timeline.length = 0;
  return simulation;
}

export function simulatedSnapshot(roomIdentifier: string): DesktopRoomSnapshot {
  if (roomIdentifier.startsWith("focus_")) {
    return roomSnapshot(roomIdentifier, {
      kind: "focus",
      parentRoomId: "room_parent",
      messages: [roomMessage(`msg_${roomIdentifier}`, roomIdentifier)],
    });
  }
  return roomSnapshot(roomIdentifier, {
    focusRooms: roomIdentifier === "room_parent"
      ? [focusRoomInfo("focus_a", "Focus A"), focusRoomInfo("focus_b", "Focus B")]
      : [],
    messages: [roomMessage(`msg_${roomIdentifier}`, roomIdentifier)],
  });
}

export function acks(harness: ReturnType<typeof createHarness>): string[] {
  return harness.deliveryRepairs.map(({ roomIdentifier, repair }) => `${roomIdentifier}:${repair.token}`);
}

export function serveRooms(
  simulation: ReturnType<typeof createSwitchSimulation>,
  rooms: Record<string, DesktopRoomSnapshot | (() => Promise<DesktopRoomSnapshot>)>,
): void {
  simulation.read = async (roomIdentifier) => {
    const served = rooms[roomIdentifier];
    if (typeof served === "function") return served();
    await flushAsync();
    return served ?? simulatedSnapshot(roomIdentifier);
  };
}
