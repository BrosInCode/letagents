import electron from "electron";
import { mkdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, parse, resolve } from "node:path";
import type {
  DesktopGitHubIntegrationActionResult,
  DesktopGitHubIntegrationStatus,
  DesktopRepoRoomSelection,
  DesktopRepoWorktreeResult,
  DesktopRoomInfo,
  DesktopProjectBindingContext,
  DesktopProjectConnectionResult,
} from "../../ipc-types.js";
import { buildRepoStatus, resolveRoomIdentifierFromPath } from "../../repo-status.js";
import { findProjectBinding, projectContextsCompatibleForConnection } from "../../project-bindings.js";
import { ensureRepoWorktree } from "./worktrees.js";
import { expandHomePath, fullFolderPathHint, isFullFolderPath, newFolderNameError } from "../local-paths.js";
import { apiFetch } from "../auth.js";
import { openAllowedExternalUrl } from "../external-url.js";
import { isDesktopSmokeCheck } from "../smoke.js";
import { focusMainWindow, getMainWindow } from "../window.js";
import {
  bindProjectRoot,
  listProjectBindings,
} from "../project-bindings-store.js";
import { fetchRoomSnapshot } from "./snapshot.js";
import {
  cloudRoomIdentifierForStorage,
  createLocalRoom,
  localRoomIdentifierForStorage,
  resolveLocalAwareRoomStorageMode,
  setLocalAwareRoomStorageMode,
  updateLocalRoomDisplayName,
} from "./local-store.js";
import {
  mapDesktopRoomInfoPayload,
  rememberJoinedRoomInfo,
  type RoomInfoPayload,
} from "./room-info.js";

const { dialog } = electron as typeof import("electron");

let folderPickerOpen = false;

async function pickProjectFolder(title: string, buttonLabel: string): Promise<Electron.OpenDialogReturnValue> {
  if (folderPickerOpen) throw new Error("Finish or cancel the open folder picker first.");
  folderPickerOpen = true;
  try {
    focusMainWindow();
    const parent = getMainWindow();
    // macOS hides its New Folder button unless asked, so a project could only
    // go in a folder made beforehand in Finder. Windows and Linux show it anyway.
    const options: Electron.OpenDialogOptions = {
      title,
      buttonLabel,
      properties: ["openDirectory", "createDirectory"],
    };
    // A sheet belongs to its window, so macOS cannot leave the picker behind
    // the renderer's modal. Cancellation is returned without any room work.
    return await (parent && !parent.isDestroyed()
      ? dialog.showOpenDialog(parent, options)
      : dialog.showOpenDialog(options));
  } finally {
    folderPickerOpen = false;
    focusMainWindow();
  }
}

export async function pickNewProjectParent(): Promise<string | null> {
  const result = await pickProjectFolder("Choose where to create the project", "Choose parent folder");
  return result.canceled ? null : result.filePaths[0] || null;
}

export async function pickRepoRoom(): Promise<DesktopRepoRoomSelection> {
  const result = await pickProjectFolder("Choose a project folder", "Open");

  if (result.canceled || !result.filePaths[0]) {
    return {
      canceled: true,
      repoPath: null,
      repoStatus: null,
      roomIdentifier: null,
      source: null,
      snapshot: null,
      error: null,
      warning: null,
      projectBinding: null,
    };
  }

  return openRepoRoomFromPath(result.filePaths[0], { newProjectRoom: true });
}

/** Create only a new directory; an existing file, folder or symlink is never reused. */
export async function createProjectRoom(parentPath: string, name: string): Promise<DesktopRepoRoomSelection> {
  const projectName = name.trim();
  const nameError = newFolderNameError(projectName);
  if (nameError) return repoRoomSelectionError(nameError);
  const parent = expandHomePath(parentPath.trim());
  const pathError = await projectFolderPathError(parent);
  if (pathError) return repoRoomSelectionError(pathError);
  const resolvedParent = await realpath(parent);
  const parentRoom = await resolveRoomIdentifierFromPath(resolvedParent);
  if (parentRoom.repoRoot) {
    return repoRoomSelectionError("Choose a parent folder outside an existing Git repository for a new project.");
  }
  const projectPath = join(resolvedParent, projectName);
  try {
    await mkdir(projectPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return repoRoomSelectionError(code === "EEXIST"
      ? "A file or folder with that name already exists. Choose another name or open the existing folder."
      : code === "EACCES" || code === "EPERM"
        ? "LetAgents doesn’t have permission to create a folder there."
        : "LetAgents couldn’t create that folder.");
  }
  try {
    return await openRepoRoomFromPath(projectPath, { newProjectRoom: true });
  } catch (error) {
    // The folder now belongs to the user. Keep it even if opening its room
    // fails, and make the recovery path explicit instead of deleting data.
    return repoRoomSelectionError(`Created ${projectPath}, but couldn’t open its room. Use Open project folder to retry. ${error instanceof Error ? error.message : ""}`.trim());
  }
}

export async function openRepoRoomFromPath(
  folderPath: string,
  options: { newProjectRoom?: boolean } = {},
): Promise<DesktopRepoRoomSelection> {
  const selectedPath = expandHomePath(folderPath.trim());
  // A typed or remembered path is not vetted like a picker result. Check it
  // before any room is created or folder bound, so a typo or a deleted folder
  // cannot leave a room pointing at nothing.
  const pathError = await projectFolderPathError(selectedPath);
  if (pathError) return repoRoomSelectionError(pathError);

  const resolved = await resolveRoomIdentifierFromPath(selectedPath);
  const repoPath = resolved.repoRoot || selectedPath;
  // Only a new project room is refused for the home folder or the disk root.
  // A room already bound there keeps reopening exactly as before.
  if (options.newProjectRoom && await isHomeOrDiskRoot([selectedPath, resolved.repoRoot])) {
    return repoRoomSelectionError("Choose a project folder, not your home folder or the top of the disk.");
  }
  const isLocalProjectRoom = resolved.source === "local_git" || resolved.source === "local_folder";

  if (isLocalProjectRoom) {
    await createLocalRoom({
      roomIdentifier: resolved.roomIdentifier,
      displayName: basename(repoPath),
      gitRoom: resolved.gitRoom,
    });
    await setLocalAwareRoomStorageMode(resolved.roomIdentifier, "local");
  } else {
    const storage = await resolveLocalAwareRoomStorageMode(resolved.roomIdentifier);
    if (storage.effectiveMode === "local") {
      await createLocalRoom({
        roomIdentifier: resolved.roomIdentifier,
        displayName: basename(repoPath),
        gitRoom: resolved.gitRoom,
      });
    }
  }

  const snapshot = await fetchRoomSnapshot(resolved.roomIdentifier);
  // The existing repository watcher fills in branch statistics independently
  // of opening the room. Only identity and folder selection are needed here.
  const selectedRepoStatus = await buildRepoStatus(repoPath, { includeBranchDeltas: false });
  const projectBinding = await bindProjectRoot({
    context: {
      roomIdentifier: snapshot.roomIdentifier || resolved.roomIdentifier,
      gitRoom: snapshot.room?.gitRoom || resolved.gitRoom,
    },
    rootPath: selectedRepoStatus.isGitRepo
      ? selectedRepoStatus.mainRootPath || selectedRepoStatus.rootPath
      : repoPath,
    source: resolved.source || "local_folder",
  });

  return {
    canceled: false,
    repoPath: projectBinding.rootPath,
    repoStatus: selectedRepoStatus,
    roomIdentifier: resolved.roomIdentifier,
    source: resolved.source,
    snapshot,
    error: null,
    warning: resolved.warning,
    projectBinding,
  };
}

function repoRoomSelectionError(error: string): DesktopRepoRoomSelection {
  return {
    canceled: false,
    repoPath: null,
    repoStatus: null,
    roomIdentifier: null,
    source: null,
    snapshot: null,
    error,
    warning: null,
    projectBinding: null,
  };
}

/**
 * Agents work inside the project folder, so the whole disk or home folder is
 * never a new project, even as a Git repository. Both the chosen folder and
 * the repository it belongs to are checked (a folder inside a home-level
 * repository opens the home folder), by real path: realpath resolves links
 * and, on a case-insensitive volume, returns the stored case.
 */
async function isHomeOrDiskRoot(paths: readonly (string | null)[]): Promise<boolean> {
  const home = await realpath(homedir()).catch(() => resolve(homedir()));
  for (const path of paths) {
    if (!path) continue;
    const folder = await realpath(path).catch(() => resolve(path));
    if (folder === home || folder === parse(folder).root) return true;
  }
  return false;
}

async function projectFolderPathError(path: string): Promise<string | null> {
  if (!path) return "Choose a project folder.";
  if (!isFullFolderPath(path)) return fullFolderPathHint();
  try {
    const stats = await stat(path);
    return stats.isDirectory() ? null : "That path is a file. Enter the folder that contains it.";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "No folder exists at that path.";
    if (code === "EACCES" || code === "EPERM") return "LetAgents doesn’t have permission to open that folder.";
    return "LetAgents couldn’t read that folder.";
  }
}

/** Connect the current room to a folder without turning folder choice into navigation. */
export async function connectProjectToRoom(
  context: DesktopProjectBindingContext,
): Promise<DesktopProjectConnectionResult> {
  // Same sheet and one-picker guard as the New room pickers, so this picker
  // cannot be lost behind the window either. A refused second picker is a
  // result, not a rejected IPC call, so the toast shows the plain sentence.
  let result: Electron.OpenDialogReturnValue;
  try {
    result = await pickProjectFolder("Connect this room to a project", "Connect project");
  } catch (error) {
    return {
      canceled: false,
      binding: null,
      repoStatus: null,
      error: error instanceof Error ? error.message : "LetAgents could not open the folder picker.",
    };
  }
  if (result.canceled || !result.filePaths[0]) {
    return { canceled: true, binding: null, repoStatus: null, error: null };
  }
  try {
    const resolved = await resolveRoomIdentifierFromPath(result.filePaths[0], {
      ignoreConfiguredRoom: true,
    });
    const resolvedContext: DesktopProjectBindingContext = {
      roomIdentifier: resolved.roomIdentifier,
      gitRoom: resolved.gitRoom,
    };
    const selectedRepoStatus = await buildRepoStatus(resolved.repoRoot || result.filePaths[0], { includeBranchDeltas: false });
    const rootPath = await realpath(selectedRepoStatus.isGitRepo
      ? selectedRepoStatus.mainRootPath || selectedRepoStatus.rootPath
      : result.filePaths[0]);
    const existingBinding = findProjectBinding(await listProjectBindings(), context);
    if (!projectContextsCompatibleForConnection(
      context,
      resolvedContext,
      resolved.source || "local_folder",
      existingBinding?.rootPath === rootPath,
    )) {
      return {
        canceled: false,
        binding: null,
        repoStatus: null,
        error: "That folder belongs to a different project room.",
      };
    }
    const binding = await bindProjectRoot({
      context: {
        roomIdentifier: context.roomIdentifier || resolved.roomIdentifier,
        // Reconnect preserves the existing room's identity, including a plain
        // folder room that did not have Git metadata when it was created.
        gitRoom: context.roomIdentifier ? context.gitRoom || null : resolved.gitRoom,
      },
      rootPath,
      source: resolved.source || "local_folder",
    });
    return {
      canceled: false,
      binding,
      repoStatus: selectedRepoStatus,
      error: null,
    };
  } catch (error) {
    return {
      canceled: false,
      binding: null,
      repoStatus: null,
      error: error instanceof Error ? error.message : "LetAgents could not connect that project.",
    };
  }
}

export async function createRepoRoomWorktree(
  repoRoot: string,
  branch: string,
): Promise<DesktopRepoWorktreeResult> {
  const trimmedRoot = repoRoot.trim();
  const trimmedBranch = branch.trim();
  if (!trimmedRoot) {
    return { worktreePath: null, branch: null, error: "Open a repository before creating a worktree." };
  }
  if (!trimmedBranch) {
    return { worktreePath: null, branch: null, error: "Choose a branch for the worktree." };
  }
  try {
    const ensured = await ensureRepoWorktree({ repoRoot: trimmedRoot, branch: trimmedBranch });
    return { worktreePath: ensured.worktreePath, branch: trimmedBranch, error: null };
  } catch (error) {
    return {
      worktreePath: null,
      branch: trimmedBranch,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function renameDesktopRoom(
  roomIdentifier: string,
  displayName: string,
): Promise<DesktopRoomInfo> {
  const trimmedRoomIdentifier = roomIdentifier.trim();
  const trimmedDisplayName = displayName.trim();
  if (!trimmedRoomIdentifier) {
    throw new Error("Choose a room before renaming it.");
  }
  if (!trimmedDisplayName) {
    throw new Error("Enter a room name.");
  }

  const storage = await resolveLocalAwareRoomStorageMode(trimmedRoomIdentifier);
  if (storage.effectiveMode === "local") {
    const localRoom = await updateLocalRoomDisplayName(
      localRoomIdentifierForStorage(storage, trimmedRoomIdentifier),
      trimmedDisplayName,
    );
    const payload: RoomInfoPayload = {
      room_id: localRoom.roomIdentifier,
      code: "",
      name: localRoom.displayName,
      display_name: localRoom.displayName,
      role: "local",
      authenticated: false,
      kind: "main",
      git_room: localRoom.gitRoom,
    };
    rememberJoinedRoomInfo(localRoom.roomIdentifier, payload);
    return mapDesktopRoomInfoPayload(localRoom.roomIdentifier, payload);
  }

  const cloudRoomIdentifier = cloudRoomIdentifierForStorage(
    storage,
    trimmedRoomIdentifier,
  );
  const updated = await apiFetch<RoomInfoPayload>(
    `/rooms/${encodeURIComponent(cloudRoomIdentifier)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ display_name: trimmedDisplayName }),
    },
  );
  rememberJoinedRoomInfo(cloudRoomIdentifier, updated);
  return mapDesktopRoomInfoPayload(cloudRoomIdentifier, updated);
}

export async function getDesktopGitHubIntegrationStatus(
  roomIdentifier: string,
): Promise<DesktopGitHubIntegrationStatus> {
  const trimmedRoomIdentifier = roomIdentifier.trim();
  if (!trimmedRoomIdentifier) {
    throw new Error("Choose a room before checking GitHub.");
  }

  if (isDesktopSmokeCheck()) {
    return {
      roomId: trimmedRoomIdentifier,
      accessRoomId: null,
      configured: false,
      setupManifestAvailable: false,
      connected: false,
      installUrlAvailable: false,
      repository: null,
    };
  }

  const storage = await resolveLocalAwareRoomStorageMode(trimmedRoomIdentifier);
  if (storage.effectiveMode === "local") {
    return {
      roomId: localRoomIdentifierForStorage(storage, trimmedRoomIdentifier),
      accessRoomId: null,
      configured: false,
      setupManifestAvailable: false,
      connected: false,
      installUrlAvailable: false,
      repository: null,
    };
  }

  const cloudRoomIdentifier = cloudRoomIdentifierForStorage(
    storage,
    trimmedRoomIdentifier,
  );
  const status = await apiFetch<{
    room_id?: string;
    access_room_id?: string | null;
    configured?: boolean;
    setup_manifest_available?: boolean;
    connected?: boolean;
    install_url_available?: boolean;
    repository?: { full_name?: string } | null;
    review_submission?: { permission?: string; recorded_at?: string | null } | null;
  }>(`/rooms/${encodeURIComponent(cloudRoomIdentifier)}/integrations/github`);

  return {
    roomId: status.room_id || cloudRoomIdentifier,
    accessRoomId: status.access_room_id || null,
    configured: Boolean(status.configured),
    setupManifestAvailable: Boolean(status.setup_manifest_available),
    connected: Boolean(status.connected),
    installUrlAvailable: Boolean(status.install_url_available),
    repository: status.repository?.full_name
      ? { fullName: status.repository.full_name }
      : null,
    reviewSubmission: {
      permission: status.review_submission?.permission === "write" ? "write"
        : status.review_submission?.permission === "missing" ? "missing" : "unknown",
      recordedAt: status.review_submission?.recorded_at ?? null,
    },
  };
}

export async function openDesktopGitHubInstall(
  roomIdentifier: string,
): Promise<DesktopGitHubIntegrationActionResult> {
  const trimmedRoomIdentifier = roomIdentifier.trim();
  if (!trimmedRoomIdentifier) {
    throw new Error("Choose a room before opening GitHub.");
  }

  const storage = await resolveLocalAwareRoomStorageMode(trimmedRoomIdentifier);
  if (storage.effectiveMode === "local") {
    return {
      opened: false,
      message: "Publish this local room before connecting GitHub.",
    };
  }

  const cloudRoomIdentifier = cloudRoomIdentifierForStorage(
    storage,
    trimmedRoomIdentifier,
  );
  const payload = await apiFetch<{ install_url?: string }>(
    `/rooms/${encodeURIComponent(cloudRoomIdentifier)}/integrations/github/install-url`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    },
  );
  if (!payload.install_url) {
    return { opened: false, message: "GitHub did not return an install URL." };
  }
  await openAllowedExternalUrl(payload.install_url, ["github.com"]);
  return { opened: true, message: "GitHub opened in your browser." };
}
