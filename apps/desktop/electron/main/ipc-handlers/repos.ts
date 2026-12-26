import type { IpcMain } from "electron";

import type {
  DesktopRepoRoomSelection,
  DesktopRepoWorktreeResult,
  DesktopLegacyProjectBindingCandidate,
  DesktopProjectBinding,
  DesktopProjectBindingContext,
  DesktopProjectBindingMigrationResult,
  DesktopProjectConnectionResult,
  RepoStatus,
} from "../../ipc-types.js";
import { buildRepoStatus } from "../../repo-status.js";
import { workspaceRoot } from "#provider-runtime/paths.js";
import { startRepoStatusWatch, stopRepoStatusWatch } from "../repo-status-watch.js";
import { connectProjectToRoom, createProjectRoom, createRepoRoomWorktree, openRepoRoomFromPath, pickNewProjectParent, pickRepoRoom } from "../rooms.js";
import {
  connectShareOrigin,
  createShareRepository,
  getShareProjectContext,
  prepareShareGit,
  undoShareOrigin,
} from "../rooms/share-project.js";
import {
  disconnectProjectBinding,
  listProjectBindings,
  migrateLegacyProjectBindings,
} from "../project-bindings-store.js";

export function registerDesktopRepoIpcHandlers(targetIpcMain: IpcMain): void {
  const text = (value: unknown) => typeof value === "string" ? value : "";
  targetIpcMain.handle("desktop:repos:share-context", async (_event, room?: unknown) => getShareProjectContext(text(room)));
  targetIpcMain.handle("desktop:repos:share-prepare-git", async (_event, room?: unknown) => prepareShareGit(text(room)));
  targetIpcMain.handle("desktop:repos:share-create-repository", async (_event, input?: { owner?: unknown; name?: unknown } | null) =>
    createShareRepository({ owner: text(input?.owner), name: text(input?.name) }));
  targetIpcMain.handle("desktop:repos:share-connect-origin", async (_event, room?: unknown, repository?: unknown) =>
    connectShareOrigin(text(room), text(repository)));
  targetIpcMain.handle("desktop:repos:share-undo-origin", async (_event, room?: unknown, repository?: unknown) =>
    undoShareOrigin(text(room), text(repository)));
  targetIpcMain.handle("desktop:repos:disconnect-project", async (_event, id: string) => disconnectProjectBinding(id));
  targetIpcMain.handle(
    "desktop:repos:get-status",
    async (_event, rootPath?: string | null): Promise<RepoStatus> => buildRepoStatus(rootPath || workspaceRoot),
  );
  targetIpcMain.handle(
    "desktop:repos:start-status-watch",
    async (_event, rootPath?: string | null): Promise<RepoStatus> => startRepoStatusWatch(rootPath || workspaceRoot),
  );
  targetIpcMain.handle(
    "desktop:repos:stop-status-watch",
    async (): Promise<void> => stopRepoStatusWatch(),
  );
  targetIpcMain.handle(
    "desktop:repos:pick-room",
    async (): Promise<DesktopRepoRoomSelection> => pickRepoRoom(),
  );
  targetIpcMain.handle("desktop:repos:pick-project-parent", async (): Promise<string | null> => pickNewProjectParent());
  targetIpcMain.handle(
    "desktop:repos:create-project",
    async (_event, parentPath?: unknown, name?: unknown): Promise<DesktopRepoRoomSelection> =>
      createProjectRoom(typeof parentPath === "string" ? parentPath : "", typeof name === "string" ? name : ""),
  );
  targetIpcMain.handle(
    "desktop:repos:open-room",
    async (
      _event,
      folderPath?: string | null,
      options?: { newProjectRoom?: unknown } | null,
    ): Promise<DesktopRepoRoomSelection> =>
      openRepoRoomFromPath(folderPath || "", { newProjectRoom: options?.newProjectRoom === true }),
  );
  targetIpcMain.handle(
    "desktop:repos:list-project-bindings",
    async (): Promise<DesktopProjectBinding[]> => listProjectBindings(),
  );
  targetIpcMain.handle(
    "desktop:repos:migrate-project-bindings",
    async (
      _event,
      candidates?: DesktopLegacyProjectBindingCandidate[] | null,
    ): Promise<DesktopProjectBindingMigrationResult> =>
      migrateLegacyProjectBindings(Array.isArray(candidates) ? candidates : []),
  );
  targetIpcMain.handle(
    "desktop:repos:connect-project",
    async (
      _event,
      context?: DesktopProjectBindingContext | null,
    ): Promise<DesktopProjectConnectionResult> =>
      connectProjectToRoom(context || {}),
  );
  targetIpcMain.handle(
    "desktop:repos:create-worktree",
    async (
      _event,
      repoRoot?: string | null,
      branch?: string | null,
    ): Promise<DesktopRepoWorktreeResult> =>
      createRepoRoomWorktree(repoRoot || "", branch || ""),
  );
}
