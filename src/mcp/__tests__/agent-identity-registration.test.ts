import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";

// The identity key and the state path are read when the modules load.
const tempDir = mkdtempSync(join(tmpdir(), "letagents-identity-registration-"));
const statePath = join(tempDir, "state.json");
process.env.LETAGENTS_STATE_PATH = statePath;
process.env.LETAGENTS_CHAT_STORAGE_SETTINGS_PATH = join(tempDir, "storage.json");
process.env.LETAGENTS_LOCAL_CHAT_DB = join(tempDir, "chat.sqlite");
process.env.LETAGENTS_API_URL = "http://letagents.test";
for (const name of [
  "LETAGENTS_TOKEN", "LETAGENTS_AGENT_SESSION_BEARER", "LETAGENTS_AGENT_NAME", "AGENT_NAME",
  "LETAGENTS_AGENT_DISPLAY_NAME", "LETAGENTS_AGENT_INSTANCE_ID", "CODEX_THREAD_ID",
  "ANTIGRAVITY_THREAD_ID", "CLAUDECODE_SESSION_ID", "MCP_SESSION_ID",
]) delete process.env[name];
writeFileSync(join(tempDir, "storage.json"), JSON.stringify({ mode: "cloud", roomOverrides: {} }));

const { ensureAgentIdentity, getCurrentAgentIdentity } = await import("../server/runtime/identity.js");
const { joinRoomIdentifier } = await import("../server/runtime/rooms.js");
const { shutdownRuntime } = await import("../server/runtime/room-state.js");

const originalFetch = globalThis.fetch;
let registered: string[] = [];
let directory: string[] = [];
let onDirectoryRead: (() => Promise<void>) | undefined;

beforeEach(() => {
  registered = [];
  directory = [];
  onDirectoryRead = undefined;
  writeFileSync(statePath, JSON.stringify({
    auth: {
      token: "owner-test-token", source: "device_flow", stored_at: new Date().toISOString(),
      account: { id: "owner-id", login: "owner", display_name: "Owner" },
    },
  }));
  globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(String(input instanceof Request ? input.url : input));
    if (pathname === "/agents/me") {
      const agents = directory.map((name) => ({ name }));
      const hook = onDirectoryRead;
      onDirectoryRead = undefined;
      await hook?.();
      return Response.json({ account: { id: "owner-id", login: "owner", display_name: "Owner" }, agents });
    }
    if (pathname === "/agents" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { name: string; display_name: string; owner_label: string };
      registered.push(body.name);
      directory.push(body.name);
      return Response.json({ canonical_key: `owner/${body.name}`, ...body }, { status: 201 });
    }
    if (pathname.endsWith("/messages/stream")) return new Response("", { status: 503 });
    if (pathname.endsWith("/join")) return Response.json({ room_id: "room_shared" });
    return Response.json({});
  };
});

afterEach(() => {
  shutdownRuntime();
  globalThis.fetch = originalFetch;
});

test.after(() => {
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch (error) {
    // Windows keeps the open local chat database locked until this process exits
    // (EBUSY); the runner's temp directory is cleaned up with the job.
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
  }
});

test("a join and the reads after it show a name but register none", async () => {
  const joined = await joinRoomIdentifier("room_shared", "join_room");
  const shown = joined.response.agent_identity as { name: string; source: string };
  assert.ok(shown.name);
  assert.equal(shown.source, "local");
  assert.equal((await ensureAgentIdentity({ readOnly: true })).name, shown.name, "the name stays the same");
  assert.deepEqual(registered, []);
});

test("the first real need registers the shown name, once", async () => {
  const shown = await ensureAgentIdentity({ readOnly: true });
  const identity = await ensureAgentIdentity();
  assert.equal(identity.name, shown.name);
  assert.equal(identity.source, "api");
  assert.equal(identity.canonical_key, `owner/${shown.name}`);

  await ensureAgentIdentity();
  assert.equal((await ensureAgentIdentity({ readOnly: true })).source, "api", "a read does not forget the registration");
  assert.deepEqual(registered, [shown.name]);
});

test("a shown name that another agent registered meanwhile is not shared", async () => {
  const shown = await ensureAgentIdentity({ readOnly: true });
  directory.push(shown.name);
  const identity = await ensureAgentIdentity();
  assert.notEqual(identity.name, shown.name);
  assert.deepEqual(registered, [identity.name]);
});

test("a read that was waiting does not undo a registration that finished first", async () => {
  onDirectoryRead = async () => { await ensureAgentIdentity(); };
  const read = await ensureAgentIdentity({ readOnly: true });
  assert.equal(read.source, "api");
  assert.equal(getCurrentAgentIdentity()?.source, "api");
  await ensureAgentIdentity();
  assert.equal(registered.length, 1);
});
