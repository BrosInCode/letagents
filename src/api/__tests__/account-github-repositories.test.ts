import assert from "node:assert/strict";
import test from "node:test";

process.env.DB_URL ??= "postgresql://test:test@127.0.0.1:1/test";
const { registerAccountGitHubRepositoryRoutes } = await import("../routes/account/github-repositories.js");

const account = { account_id: "acct_1", provider: "github", login: "octo", provider_access_token: "user-token" };
const membership = { github_org_id: "42", login: "acme", avatar_url: null, role: "member" as const };

function harness(reply: { status: number; body?: unknown }) {
  let handler: (req: any, res: any) => Promise<void>;
  const calls: { url: string; init: RequestInit }[] = [];
  registerAccountGitHubRepositoryRoutes({ post: (_path: string, fn: typeof handler) => { handler = fn; } } as never, {
    readAccess: async () => ({ memberships: [membership], invitations: [], ssoRequiredOrgIds: [] }),
    fetchImpl: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status });
    }) as typeof fetch,
  });
  return {
    calls,
    async request(body: Record<string, unknown>) {
      const res = {
        statusCode: 200, body: undefined as any,
        status(code: number) { this.statusCode = code; return this; },
        json(value: unknown) { this.body = value; return this; },
      };
      await handler!({
        authKind: "session", sessionAccount: account, method: "POST",
        headers: { authorization: "Bearer desktop-token" }, body,
      }, res);
      return res;
    },
  };
}

test("a personal repository is created empty and private with the person's own token", async () => {
  const h = harness({ status: 201, body: { full_name: "octo/notes", html_url: "https://github.com/octo/notes", default_branch: "main" } });
  const res = await h.request({ owner: "Octo", name: "notes" });
  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.body, { full_name: "octo/notes", html_url: "https://github.com/octo/notes", default_branch: "main" });
  assert.equal(h.calls[0].url, "https://api.github.com/user/repos");
  assert.equal(new Headers(h.calls[0].init.headers).get("authorization"), "Bearer user-token");
  assert.deepEqual(JSON.parse(String(h.calls[0].init.body)), { name: "notes", private: true, auto_init: false, has_wiki: false });
});

test("an organization repository needs verified membership", async () => {
  const h = harness({ status: 201, body: { full_name: "acme/notes" } });
  assert.equal((await h.request({ owner: "acme", name: "notes" })).statusCode, 201);
  assert.equal(h.calls[0].url, "https://api.github.com/orgs/acme/repos");
  const refused = await h.request({ owner: "other-co", name: "notes" });
  assert.equal(refused.statusCode, 403);
  assert.equal(refused.body.error, "organization_membership_required");
  assert.equal(h.calls.length, 1);
});

test("a taken name and a bad name are reported without guessing", async () => {
  const taken = harness({ status: 422 });
  assert.deepEqual((await taken.request({ owner: "octo", name: "notes" })).body, { error: "repository_exists" });
  const bad = harness({ status: 201 });
  const res = await bad.request({ owner: "octo", name: "../notes" });
  assert.equal(res.statusCode, 400);
  assert.equal(bad.calls.length, 0);
});
