import type { ComputedRef, Ref } from "vue";
import type {
  DesktopAccountRoomEntry,
  DesktopAppInfo,
  DesktopAuthStatus,
  DesktopMcpInstallState,
  DesktopMcpInstallTargetId,
  DesktopRoomSnapshot,
  DiagnosticsSnapshot,
  RepoStatus,
  WorkerSnapshot,
} from "../../../../electron/ipc-types";
import type { RoomEntry, SidebarEntry } from "../../components/desktop/types";
import type { RecentRootRoom, RecentRootRoomKind } from "../../domain/sidebar-rooms";

interface RememberRootRoomOptions {
  aliasIdentifiers?: readonly (string | null | undefined)[];
  displayName?: string | null;
  kind?: RecentRootRoomKind | null;
  rootPath?: string | null;
  meta?: string | null;
}

/** What the app gives its data layer. Each part names the few of these it uses. */
export interface DesktopAppDataOptions {
  accountRooms: Ref<DesktopAccountRoomEntry[]>;
  activeEntry: Ref<SidebarEntry>;
  appInfo: Ref<DesktopAppInfo | null>;
  authStatus: Ref<DesktopAuthStatus | null>;
  currentParentRoom: ComputedRef<RoomEntry>;
  diagnostics: Ref<DiagnosticsSnapshot | null>;
  loading: Ref<boolean>;
  mcpInstallState: Ref<DesktopMcpInstallState | null>;
  reconcileActiveEntry: () => void;
  rememberRootRoomSnapshot: (
    snapshot: DesktopRoomSnapshot,
    options?: RememberRootRoomOptions,
  ) => void;
  recentRootRooms: Ref<RecentRootRoom[]>;
  repoStatus: Ref<RepoStatus | null>;
  resolveSelectedRoomIdentifier: (baseRootSnapshot: DesktopRoomSnapshot | null) => string | null;
  rootRoomSnapshot: Ref<DesktopRoomSnapshot | null>;
  scheduleLiveMetadataRefresh: (delayMs?: number) => void;
  sessionGeneration: Ref<number>;
  selectedMcpTargetIds: Ref<DesktopMcpInstallTargetId[]>;
  selectedRootRoomIdentifier: Ref<string | null>;
  selectedSnapshot: Ref<DesktopRoomSnapshot | null>;
  settingsAccountRooms: Ref<DesktopAccountRoomEntry[]>;
  deliveryRepairRetryMs?: number;
  streamBufferMaxBytes?: number;
  streamBufferMaxEvents?: number;
  snapshotTimeoutMs?: number;
  syncRoomStream: (roomIdentifier: string | null, afterMessageId?: string | null) => Promise<void>;
  workers: Ref<WorkerSnapshot[]>;
}

/** Whether the session that a request began in is still the one that is open. */
export function sessionIsCurrent(
  options: Pick<DesktopAppDataOptions, "sessionGeneration">,
  generation: number,
): boolean {
  return generation === options.sessionGeneration.value;
}
