import type { Express } from "express";

import { githubRequest } from "../../github/app-client.js";
import { readGitHubOrganizationAccess } from "../../github/organization-memberships.js";
import type { AuthenticatedRequest } from "../../http/helpers.js";
import { isSameOriginCookieWrite } from "../../request/app-session.js";
import { verifiedOrganizationAccess } from "./organizations.js";

export interface GitHubRepositoryRouteDeps {
  readAccess: typeof readGitHubOrganizationAccess;
  fetchImpl?: typeof fetch;
}

export const githubRepositoryRouteDeps: GitHubRepositoryRouteDeps = {
  readAccess: readGitHubOrganizationAccess,
};

// GitHub's own rule for repository names, kept short of its 100-character cap.
const REPOSITORY_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/**
 * Shares a local project: makes an empty private repository that its room can
 * live under. Uses the person's own token, so GitHub decides whether they may
 * create in that owner. Nothing is pushed; the folder's files stay on the Mac.
 */
export function registerAccountGitHubRepositoryRoutes(
  app: Pick<Express, "post">,
  deps: GitHubRepositoryRouteDeps = githubRepositoryRouteDeps,
): void {
  app.post("/account/github/repositories", async (req: AuthenticatedRequest, res) => {
    const body = (req.body ?? {}) as { owner?: unknown; name?: unknown };
    const owner = typeof body.owner === "string" ? body.owner.trim() : "";
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!owner || !REPOSITORY_NAME.test(name)) {
      res.status(400).json({ error: "invalid_repository_name" });
      return;
    }
    if (!isSameOriginCookieWrite(req)) {
      res.status(403).json({ error: "cross_site_write_refused" });
      return;
    }
    const access = await verifiedOrganizationAccess(req, res, deps);
    if (!access) return;
    const account = req.sessionAccount as { login?: string; provider_access_token?: string | null };
    const personal = owner.toLowerCase() === account.login?.toLowerCase();
    const organization = personal ? null
      : access.memberships.find((membership) => membership.login.toLowerCase() === owner.toLowerCase());
    if (!personal && !organization) {
      res.status(403).json({ error: "organization_membership_required" });
      return;
    }
    const response = await githubRequest({
      url: personal ? "https://api.github.com/user/repos"
        : `https://api.github.com/orgs/${encodeURIComponent(organization!.login)}/repos`,
      method: "POST",
      token: account.provider_access_token!,
      body: { name, private: true, auto_init: false, has_wiki: false },
      fetchImpl: deps.fetchImpl,
      redirect: "error",
      timeoutMs: 15_000,
    });
    if (response.status === 422) {
      res.status(409).json({ error: "repository_exists" });
      return;
    }
    if (response.status === 401) {
      res.status(401).json({ error: "github_signin_required" });
      return;
    }
    if (response.status === 403 || response.status === 404) {
      res.status(403).json({ error: "repository_create_forbidden" });
      return;
    }
    if (!response.ok) {
      res.status(502).json({ error: "github_unavailable" });
      return;
    }
    const created = await response.json() as { full_name?: unknown; html_url?: unknown; default_branch?: unknown };
    res.status(201).json({
      full_name: String(created.full_name ?? `${owner}/${name}`),
      html_url: typeof created.html_url === "string" ? created.html_url : `https://github.com/${owner}/${name}`,
      default_branch: typeof created.default_branch === "string" ? created.default_branch : "main",
    });
  });
}
