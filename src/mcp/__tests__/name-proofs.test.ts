import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

process.env.DB_URL ??= "postgresql://test:test@127.0.0.1:1/test";
process.env.LETAGENTS_API_URL ??= "http://127.0.0.1:39999";

const { collectNameProofs, describeNameChange, MAX_NAME_PROOFS } = await import("../server/runtime/name-proofs.js");
const { registerAgentSessionTools } = await import("../server/tools/agent-sessions.js");

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function session(id: string, fields: Record<string, unknown> = {}) {
  const at = "2026-12-10T02:47:50.149Z";
  return {
    session_id: id, session_token: `token-of-${id}`, room_id: "github.com/brosincode/nod", session_kind: "worker",
    runtime: "claude-code", actor_label: "ValleyFox | Owner | Claude Code", agent_key: "owner/timberriver",
    agent_instance_id: `instance-${id}`, display_name: "ValleyFox", owner_label: "Owner", ide_label: "Claude Code",
    created_at: at, updated_at: at, last_seen_at: at, ended_at: null, ...fields,
  };
}

function withState<T>(state: Record<string, unknown>, run: () => Promise<T> | T): Promise<T> {
  const previous = process.env.LETAGENTS_STATE_PATH;
  const temp = mkdtempSync(join(tmpdir(), "letagents-name-proofs-"));
  process.env.LETAGENTS_STATE_PATH = join(temp, "state.json");
  writeFileSync(process.env.LETAGENTS_STATE_PATH, JSON.stringify(state), { mode: 0o600 });
  return Promise.resolve().then(run).finally(() => {
    if (previous === undefined) delete process.env.LETAGENTS_STATE_PATH;
    else process.env.LETAGENTS_STATE_PATH = previous;
    rmSync(temp, { recursive: true, force: true });
  });
}

test("a proof is offered only for this computer's live sessions under the name, in the room, as a hash", async () => {
  const sessions = {
    left_behind: session("left_behind", { updated_at: "2026-12-10T02:54:56.000Z" }),
    // Mentions compare names this way, so the proof does too.
    spelled_apart: session("spelled_apart", { display_name: "Valley Fox" }),
    ended: session("ended", { ended_at: "2026-12-10T02:45:39.950Z" }),
    other_room: session("other_room", { room_id: "github.com/brosincode/other" }),
    other_name: session("other_name", { display_name: "WaveSwift" }),
    controller: session("controller", { session_kind: "controller" }),
    local_room: session("local_abc", {}),
    no_token: session("no_token", { session_token: "" }),
    own: session("own"),
  };
  await withState({ agent_sessions: sessions }, () => {
    const proofs = collectNameProofs({
      // The room's id is compared without regard to case.
      roomId: "github.com/BrosInCode/nod",
      displayNames: ["valleyfox", null, ""],
      excludeSessionIds: ["own", null],
    });
    assert.deepEqual(proofs.map((proof) => proof.session_id).sort(), ["left_behind", "spelled_apart"]);
    assert.equal(proofs.find((proof) => proof.session_id === "left_behind")!.session_token_sha256,
      sha256("token-of-left_behind"));
    assert.equal(JSON.stringify(proofs).includes("token-of-"), false, "the credential itself never leaves the machine");
    assert.deepEqual(collectNameProofs({ roomId: "github.com/brosincode/nod", displayNames: [] }), []);
    assert.deepEqual(collectNameProofs({ roomId: "", displayNames: ["ValleyFox"] }), []);
  });

  const many = Object.fromEntries(Array.from({ length: MAX_NAME_PROOFS + 3 }, (_, index) => {
    const id = `s${String(index).padStart(2, "0")}`;
    return [id, session(id, { updated_at: `2026-12-10T03:${String(index).padStart(2, "0")}:00.000Z` })];
  }));
  await withState({ agent_sessions: many }, () => {
    const proofs = collectNameProofs({ roomId: "github.com/brosincode/nod", displayNames: ["ValleyFox"] });
    assert.equal(proofs.length, MAX_NAME_PROOFS, "no more than the server reads");
    assert.equal(proofs[0]!.session_id, `s${String(MAX_NAME_PROOFS + 2).padStart(2, "0")}`, "the most recent first");
  });
});

test("a chat is told when the room gave it another name, and only then", () => {
  const notice = describeNameChange({ asked: "ValleyFox", given: "RidgeHarbor" });
  assert.match(notice!, /"ValleyFox" is held by another session in this room/);
  assert.match(notice!, /Mentions of @ValleyFox do not reach this chat/);
  assert.match(notice!, /write @RidgeHarbor/);
  assert.equal(describeNameChange({ asked: "ValleyFox", given: "ValleyFox" }), null);
  assert.equal(describeNameChange({ asked: "valleyfox", given: "ValleyFox" }), null, "the same name to a mention");
  assert.equal(describeNameChange({ asked: undefined, given: "RidgeHarbor" }), null, "nothing asked, nothing to tell");
  assert.equal(describeNameChange({ asked: "  ", given: "RidgeHarbor" }), null);
  assert.equal(describeNameChange({ asked: "ValleyFox", given: "RidgeHarbor", previous: "RidgeHarbor" }), null,
    "a chat that had the name here already was told when it got it");
  assert.ok(describeNameChange({ asked: "ValleyFox", given: "RidgeHarbor", previous: "ValleyFox" }));
  assert.equal(describeNameChange({ asked: "MistyMorrow 2", given: "MistyMorrow", base: "MistyMorrow" }), null,
    "a decorated label the room gave back as its base");
});

function registerHandler() {
  let handler: ((input: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>) | null = null;
  registerAgentSessionTools({ tool(name: string, _description: string, _schema: unknown, callback: unknown) {
    if (name === "register_agent_session") handler = callback as typeof handler;
  } } as unknown as McpServer);
  assert.ok(handler);
  return handler!;
}

test("a restarted chat shows the room the session it had under its name, and hears when it is renamed", async () => {
  const originalFetch = globalThis.fetch;
  const originalOwner = process.env.LETAGENTS_TOKEN;
  const originalBearer = process.env.LETAGENTS_AGENT_SESSION_BEARER;
  process.env.LETAGENTS_TOKEN = "owner-token";
  delete process.env.LETAGENTS_AGENT_SESSION_BEARER;
  const bodies: Array<Record<string, unknown>> = [];
  let given = "RidgeHarbor";
  try {
    globalThis.fetch = async (url, init) => {
      const requestUrl = String(url);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
      if (requestUrl.endsWith("/agents/me")) return Response.json({ account: { login: "owner" }, agents: [] });
      if (requestUrl.endsWith("/agents") && init?.method === "POST") {
        return Response.json({ canonical_key: "owner/reefsunlit", name: "reefsunlit", display_name: "ReefSunlit" });
      }
      if (requestUrl.includes("/agent-sessions") && init?.method === "POST" && !requestUrl.includes("/process")) {
        bodies.push(body);
        const now = new Date().toISOString();
        return Response.json({
          session_id: `agent_session_new_${bodies.length}`, session_token: `new-token-${bodies.length}`,
          room_id: "github.com/brosincode/nod", session_kind: "worker", runtime: "claude-code",
          actor_label: `${given} | Owner | Claude Code`, agent_key: "owner/reefsunlit",
          agent_instance_id: body.agent_instance_id, display_name: given, assigned_base_display_name: body.display_name,
          owner_label: "Owner", ide_label: "Claude Code", created_at: now, updated_at: now, last_seen_at: now, ended_at: null,
        }, { status: 201 });
      }
      return Response.json({});
    };
    await withState({ auth: { token: "owner-token", source: "device_flow", stored_at: new Date().toISOString() },
      agent_sessions: { agent_session_1605: session("agent_session_1605") } }, async () => {
      const register = registerHandler();
      const renamed = JSON.parse((await register({
        room_id: "github.com/brosincode/nod", display_name: "ValleyFox", session_kind: "worker", runtime: "claude-code",
      })).content[0]!.text);
      assert.equal(renamed.success, true);
      assert.deepEqual(bodies[0]!.name_proofs, [{
        session_id: "agent_session_1605", session_token_sha256: sha256("token-of-agent_session_1605"),
      }]);
      assert.equal(JSON.stringify(bodies[0]).includes("token-of-agent_session_1605"), false);
      assert.match(renamed.name_notice, /Mentions of @ValleyFox do not reach this chat/);
      assert.match(renamed.name_notice, /RidgeHarbor/);

      // Registering again in this process, it is given the same other name
      // and was told already.
      const again = JSON.parse((await register({
        room_id: "github.com/brosincode/nod", display_name: "ValleyFox", session_kind: "worker", runtime: "claude-code",
      })).content[0]!.text);
      assert.equal(again.agent_session.display_name, "RidgeHarbor");
      assert.equal(again.name_notice, undefined);
      bodies.splice(1);

      // The room gave the name back: nothing to tell. The session this
      // process now runs is never offered as a proof again.
      given = "ValleyFox";
      const kept = JSON.parse((await register({
        room_id: "github.com/brosincode/nod", display_name: "ValleyFox", session_kind: "worker", runtime: "claude-code",
      })).content[0]!.text);
      assert.equal(kept.name_notice, undefined);
      assert.equal(kept.agent_session.display_name, "ValleyFox");

      // The session this process now runs under the name is never offered:
      // it is a chat that is here. The one left behind still is.
      await register({
        room_id: "github.com/brosincode/nod", display_name: "ValleyFox", session_kind: "worker", runtime: "claude-code",
      });
      assert.deepEqual((bodies[2]!.name_proofs as Array<{ session_id: string }>).map((proof) => proof.session_id),
        ["agent_session_1605"]);

      // A chat that asks for no name offers nothing and is told nothing.
      const nameless = JSON.parse((await register({ room_id: "github.com/brosincode/nod" })).content[0]!.text);
      assert.equal(bodies[3]!.name_proofs, undefined);
      assert.equal(nameless.name_notice, undefined);
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (originalOwner === undefined) delete process.env.LETAGENTS_TOKEN;
    else process.env.LETAGENTS_TOKEN = originalOwner;
    if (originalBearer === undefined) delete process.env.LETAGENTS_AGENT_SESSION_BEARER;
    else process.env.LETAGENTS_AGENT_SESSION_BEARER = originalBearer;
  }
});
