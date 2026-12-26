import { userInfo } from "os";

import { CommandTimeoutError } from "../../../command-output.js";
import type { StoredAccount } from "../../../local-state.js";
import { normalizeSlugSegment } from "../../../../shared/codenames.js";
import {
  apiCall,
  hasLetagentsCredential,
} from "../api.js";
import { requireValidWorkerBearerRuntime } from "../worker-bearer.js";
import { currentSessionScope } from "../session-scope.js";
import {
  getAuthenticatedAccountCache,
  setAuthenticatedAccountCache,
} from "../auth-cache.js";
import {
  AGENT_OWNER_LABEL,
  readCommandOutput,
} from "./config.js";

export interface ResolvedOwnerContext {
  slug: string;
  label: string;
  login: string | null;
  /** Git did not answer, so this is only the OS user name. Never save anything from it. */
  unconfirmed?: true;
}

export interface AuthenticatedAccountLookup {
  id?: string;
  login: string;
  display_name?: string | null;
}

export interface AuthenticatedAgentLookup {
  name?: string;
}

export async function getAuthenticatedAgentDirectory(): Promise<{
  account: AuthenticatedAccountLookup;
  agents: AuthenticatedAgentLookup[];
} | null> {
  if (requireValidWorkerBearerRuntime().mode !== "owner") {
    return null;
  }
  try {
    const result = await apiCall<{
      account?: AuthenticatedAccountLookup;
      agents?: AuthenticatedAgentLookup[];
    }>("/agents/me");
    const account = result?.account;
    if (!account?.login?.trim()) {
      return null;
    }

    const envToken = currentSessionScope() ? "" : process.env.LETAGENTS_TOKEN?.trim() ?? "";
    setAuthenticatedAccountCache(account, envToken ? "env" : "stored", envToken || null);

    return {
      account,
      agents: Array.isArray(result?.agents) ? result.agents : [],
    };
  } catch {
    return null;
  }
}

async function getAuthenticatedAccountProfile(): Promise<StoredAccount | null> {
  if (requireValidWorkerBearerRuntime().mode !== "owner") {
    return null;
  }
  const envToken = currentSessionScope() ? "" : (process.env.LETAGENTS_TOKEN || "").trim();
  const cache = getAuthenticatedAccountCache();
  if (envToken) {
    if (
      cache.source === "env" &&
      cache.envToken === envToken &&
      cache.account?.login?.trim()
    ) {
      return cache.account;
    }

    const directory = await getAuthenticatedAgentDirectory();
    return directory?.account?.login?.trim() ? directory.account : null;
  }

  const { getStoredAuth } = await import("../../../local-state.js");
  const storedAccount = getStoredAuth()?.account;
  if (storedAccount?.login?.trim()) {
    setAuthenticatedAccountCache(storedAccount, "stored", null);
    return storedAccount;
  }

  if (!await hasLetagentsCredential()) {
    setAuthenticatedAccountCache(undefined, null, null);
    return null;
  }

  if (cache.source === "stored" && cache.account?.login?.trim()) {
    return cache.account;
  }

  const directory = await getAuthenticatedAgentDirectory();
  return directory?.account?.login?.trim() ? directory.account : null;
}

/**
 * Who owns this process's agents. A signed-out owner is named by git, so when
 * git does not answer this refuses: the OS user name in its place would give a
 * saved worker another owner than the next call finds. A caller that saves
 * nothing may pass `allowUnconfirmed` and gets that name, marked.
 */
export async function resolveOwnerContext(
  options: { allowUnconfirmed?: boolean } = {},
): Promise<ResolvedOwnerContext> {
  const account = await getAuthenticatedAccountProfile();
  const authLogin = account?.login?.trim() || null;
  const authLabel = account?.display_name?.trim() || authLogin;

  if (currentSessionScope() && !authLogin) {
    // Never fall back to the API server's git or OS user for a remote session.
    throw new Error("Could not load this session's LetAgents account. Retry the call.");
  }
  // The API process's env never labels a remote session's owner.
  const ownerLabel = currentSessionScope() ? "" : AGENT_OWNER_LABEL;
  if (authLogin || authLabel || ownerLabel) {
    const label = ownerLabel || authLabel || authLogin || "Owner";
    const slug = normalizeSlugSegment(authLogin || label, "owner");
    return { slug, label, login: authLogin };
  }

  let gitIdentity: string | null = null;
  let unconfirmed: true | undefined;
  try {
    gitIdentity = readCommandOutput("git config --get user.name")
      || readCommandOutput("git config --get user.email")?.split("@")[0]
      || null;
  } catch (error) {
    if (!(error instanceof CommandTimeoutError)) throw error;
    if (!options.allowUnconfirmed) {
      throw new Error(
        "Git did not answer in time, so your local identity could not be confirmed. "
        + "Try again with the same arguments. Saved identities have not been changed. "
        + "If git is always this slow here, sign in with start_device_auth, or set LETAGENTS_AGENT_OWNER_LABEL "
        + "to your git user.name in this MCP server's environment and restart it; the same name keeps your saved workers.",
        { cause: error },
      );
    }
    unconfirmed = true;
  }
  if (gitIdentity) {
    return {
      slug: normalizeSlugSegment(gitIdentity, "owner"),
      label: gitIdentity,
      login: null,
    };
  }

  const osIdentity =
    process.env.USER ||
    process.env.LOGNAME ||
    process.env.USERNAME ||
    (() => {
      try {
        return userInfo().username;
      } catch {
        return null;
      }
    })() ||
    "owner";

  return {
    slug: normalizeSlugSegment(osIdentity, "owner"),
    label: osIdentity,
    login: null,
    ...(unconfirmed ? { unconfirmed } : {}),
  };
}
