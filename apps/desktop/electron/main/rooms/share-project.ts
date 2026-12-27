import { realpath } from "node:fs/promises";
import { basename } from "node:path";
import type {
  DesktopShareProjectContext,
  DesktopShareRepositoryInput,
  DesktopShareRepositoryResult,
} from "../../ipc-types.js";
import { findProjectBinding } from "../../project-bindings.js";
import { apiFetch, DesktopApiError } from "../auth.js";
import { runGit } from "../git-exec.js";
import { listProjectBindings } from "../project-bindings-store.js";
import { getLocalRoom, getLocalRoomByCloudRoom } from "./local-store.js";

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/** `owner/name` from a GitHub remote or address, or null for anything else. */
export function parseGitHubRepository(value: string): string | null {
  const text = value.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
  const match = /^(?:(?:https?:\/\/|ssh:\/\/git@|git@)github\.com[/:])?([^/\s:]+)\/([^/\s]+)$/i.exec(text);
  if (!match || !OWNER.test(match[1]) || !NAME.test(match[2])) return null;
  return `${match[1]}/${match[2]}`;
}

/** The name GitHub would accept for a folder: spaces and symbols become dashes. */
export function repositoryNameForFolder(folder: string): string {
  const name = folder.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 100);
  return NAME.test(name) ? name : "project";
}

async function shareProjectRoot(roomIdentifier: string): Promise<{ rootPath: string; published: boolean } | null> {
  const localRoom = await getLocalRoom(roomIdentifier) || await getLocalRoomByCloudRoom(roomIdentifier);
  if (!localRoom) return null;
  const binding = findProjectBinding(await listProjectBindings(), {
    roomIdentifier: localRoom.roomIdentifier,
    gitRoom: localRoom.gitRoom,
  });
  return binding ? { rootPath: binding.rootPath, published: Boolean(localRoom.cloudRoomIdentifier) } : null;
}

async function requireShareRoot(roomIdentifier: string): Promise<string> {
  const project = await shareProjectRoot(roomIdentifier);
  if (!project) throw new Error("Connect this room to its project folder first.");
  return project.rootPath;
}

async function samePath(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([realpath(left).catch(() => left), realpath(right).catch(() => right)]);
  return a === b;
}

/** What Share must do for this room's folder, read before anything changes. */
export async function getShareProjectContext(roomIdentifier: string): Promise<DesktopShareProjectContext> {
  const project = await shareProjectRoot(roomIdentifier);
  const empty = { rootPath: null, suggestedName: "project", gitRepository: false, githubRepository: null, detail: null };
  if (!project) return { ...empty, status: "no_project" };
  const { rootPath } = project;
  const base = { ...empty, rootPath, suggestedName: repositoryNameForFolder(basename(rootPath)) };
  if (project.published) return { ...base, status: "published" };
  const top = await runGit(rootPath, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) return { ...base, status: "ready" };
  if (!await samePath(top.stdout.trim(), rootPath)) {
    return { ...base, status: "nested_repository", detail: top.stdout.trim() };
  }
  const origin = await runGit(rootPath, ["remote", "get-url", "origin"]);
  const originUrl = origin.code === 0 ? origin.stdout.trim() : "";
  const githubRepository = originUrl ? parseGitHubRepository(originUrl) : null;
  if (originUrl && !githubRepository) return { ...base, gitRepository: true, status: "foreign_origin", detail: originUrl };
  return { ...base, gitRepository: true, githubRepository, status: "ready" };
}

/** Step 1: make the folder a Git repository. A repository already there is kept. */
export async function prepareShareGit(roomIdentifier: string): Promise<{ initialized: boolean }> {
  const rootPath = await requireShareRoot(roomIdentifier);
  const top = await runGit(rootPath, ["rev-parse", "--show-toplevel"]);
  if (top.code === 0) {
    if (!await samePath(top.stdout.trim(), rootPath)) {
      throw new Error(`This folder is inside another Git repository: ${top.stdout.trim()}`);
    }
    return { initialized: false };
  }
  const init = await runGit(rootPath, ["init", "-b", "main"]);
  if (init.code !== 0) throw new Error(`Git could not set up this folder. ${init.stderr.trim()}`.trim());
  return { initialized: true };
}

function repositoryError(code: string | undefined, fullName: string, owner: string): Error {
  if (code === "repository_exists") return new Error(`${fullName} already exists. Choose another name, or use Existing repository.`);
  if (code === "github_signin_required") return new Error("Sign in to GitHub again, then retry.");
  if (code === "repository_create_forbidden" || code === "organization_membership_required") {
    return new Error(`GitHub did not let you create a repository in ${owner}.`);
  }
  return new Error("GitHub could not create the repository. Nothing changed on GitHub; retry.");
}

/** Step 2: an empty private repository. The server uses the person's GitHub sign-in. */
export async function createShareRepository(input: DesktopShareRepositoryInput): Promise<DesktopShareRepositoryResult> {
  const owner = String(input?.owner ?? "").trim();
  const name = String(input?.name ?? "").trim();
  if (!OWNER.test(owner) || !NAME.test(name)) throw new Error("Use letters, numbers, dots, dashes or underscores in the name.");
  const fullName = `${owner}/${name}`;
  try {
    const created = await apiFetch<{ full_name: string; html_url: string }>("/account/github/repositories", {
      method: "POST",
      body: JSON.stringify({ owner, name }),
    }, { timeoutMs: 20_000 });
    return { fullName: created.full_name, htmlUrl: created.html_url };
  } catch (error) {
    if (!(error instanceof DesktopApiError)) throw error;
    if (error.status === 404) throw new Error("This LetAgents server cannot create repositories yet. Update it, then retry.");
    throw repositoryError((error.payload as { error?: string } | null)?.error, fullName, owner);
  }
}

/** Step 3: point the folder's origin at the repository. A different origin is never replaced. */
export async function connectShareOrigin(roomIdentifier: string, repository: string): Promise<{ added: boolean; fullName: string }> {
  const fullName = parseGitHubRepository(repository);
  if (!fullName) throw new Error("Enter the repository as owner/name.");
  const rootPath = await requireShareRoot(roomIdentifier);
  const current = await runGit(rootPath, ["remote", "get-url", "origin"]);
  if (current.code === 0) {
    if (parseGitHubRepository(current.stdout)?.toLowerCase() === fullName.toLowerCase()) return { added: false, fullName };
    throw new Error(`This folder already uses ${current.stdout.trim()} as its origin.`);
  }
  const add = await runGit(rootPath, ["remote", "add", "origin", `https://github.com/${fullName}.git`]);
  if (add.code !== 0) throw new Error(`Git could not add the origin. ${add.stderr.trim()}`.trim());
  return { added: true, fullName };
}

/** Takes back an origin that Share added, when a later step failed. */
export async function undoShareOrigin(roomIdentifier: string, repository: string): Promise<void> {
  const fullName = parseGitHubRepository(repository);
  const project = await shareProjectRoot(roomIdentifier);
  if (!fullName || !project || project.published) return;
  const current = await runGit(project.rootPath, ["remote", "get-url", "origin"]);
  if (current.code === 0 && parseGitHubRepository(current.stdout)?.toLowerCase() === fullName.toLowerCase()) {
    await runGit(project.rootPath, ["remote", "remove", "origin"]);
  }
}
