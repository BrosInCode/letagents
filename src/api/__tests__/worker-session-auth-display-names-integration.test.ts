import assert from "node:assert/strict";
import test from "node:test";

import {
  agentIdentity,
  agents,
  buildAgentActorLabel,
  createRoomAgentSession,
  db,
  dbModule,
  invoke,
  ownerAccount,
  ownerTokenRequest,
  pickLocalCodename,
  registerRoutesForRoom,
  requiresDatabase,
  seedHarness,
} from "./worker-session-auth.fixture.js";

test(
  "a reconnecting agent keeps its name against room history and a newer namesake",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    if (!db || !agents || !createRoomAgentSession || !dbModule) {
      throw new Error("DB-backed worker session tests require TEST_DB_URL");
    }
    const { room, worker } = await seedHarness();
    const handlers = registerRoutesForRoom(room);
    const registerHandler = handlers.post.get("/^\\/rooms\\/(.+)\\/agent-sessions$/");
    const now = new Date().toISOString();
    // A person once seen in the room under another spelling of the name.
    // People are not woken by mentions, so history cannot make one ambiguous.
    await dbModule.upsertRoomParticipant({
      room_id: room.id, participant_key: "human:owl-solar", kind: "human",
      github_login: "owl-solar", display_name: "Owl Solar",
    });
    // A newer agent of another identity that already shares the name.
    const twin = {
      ...agentIdentity,
      id: "agent_worker_session_namesake",
      canonical_key: "EmmyMay/desktop-claude-namesake",
      name: "desktop-claude-namesake",
    };
    await db.insert(agents).values({ ...twin, created_at: now, updated_at: now });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await createRoomAgentSession({
      room_id: room.id, runtime: "claude-code", session_kind: "worker",
      agent_key: twin.canonical_key, agent_instance_id: "namesake-instance",
      owner_account_id: ownerAccount.id, owner_label: twin.owner_label, ide_label: "Claude Code",
      display_name: "OwlSolar",
      actor_label: buildAgentActorLabel({ display_name: "OwlSolar", owner_label: twin.owner_label, ide_label: "Claude Code" }),
    });

    const reconnect = await invoke(
      registerHandler,
      ownerTokenRequest({
        actor_key: worker.agent_key,
        actor_label: worker.actor_label,
        display_name: worker.display_name,
        ide_label: "Codex",
        session_kind: "worker",
        runtime: "codex",
        agent_instance_id: worker.agent_instance_id,
        replace_agent_session_id: worker.session_id,
        replace_agent_session_token: worker.session_token,
      }, { params: { 0: room.id } }),
    );
    assert.equal(reconnect.statusCode, 201, JSON.stringify(reconnect.body));
    assert.equal(
      (reconnect.body as { display_name?: string }).display_name,
      "OwlSolar",
      "the older holder keeps the name when it reconnects",
    );

    // A third identity asking for any spelling of the name does not get it.
    const third = { ...agentIdentity, id: "agent_worker_session_third", canonical_key: "EmmyMay/worker-third", name: "worker-third" };
    await db.insert(agents).values({ ...third, created_at: now, updated_at: now });
    const newcomer = await invoke(
      registerHandler,
      ownerTokenRequest({
        actor_key: third.canonical_key,
        display_name: "owlsolar",
        ide_label: "Agent",
        session_kind: "worker",
        runtime: "claude-code",
        agent_instance_id: "third-instance",
      }, { params: { 0: room.id } }),
    );
    assert.equal(newcomer.statusCode, 201, JSON.stringify(newcomer.body));
    const newcomerName = (newcomer.body as { display_name?: string }).display_name ?? "";
    assert.match(newcomerName, /^[A-Za-z]+$/);
    assert.notEqual(newcomerName.toLowerCase(), "owlsolar");
  },
);

test(
  "an agent that registers again keeps its name, however often it has spoken",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    if (!db || !agents || !dbModule) {
      throw new Error("DB-backed worker session tests require TEST_DB_URL");
    }
    const { createRoomParticipantRecorder } = await import("../rooms/participants.js");
    const { room } = await seedHarness();
    const handlers = registerRoutesForRoom(room);
    const registerHandler = handlers.post.get("/^\\/rooms\\/(.+)\\/agent-sessions$/");
    const recorder = createRoomParticipantRecorder({ upsertRoomParticipant: dbModule.upsertRoomParticipant });
    const now = new Date().toISOString();
    const identity = { ...agentIdentity, id: "agent_mossdawn", canonical_key: "EmmyMay/mossdawn", name: "mossdawn", display_name: "MossDawn" };
    await db.insert(agents).values({ ...identity, created_at: now, updated_at: now });

    let prior: { session_id?: string; session_token?: string } | null = null;
    const sessionIds = new Set<string>();
    for (let round = 0; round < 4; round += 1) {
      const registered = await invoke(
        registerHandler,
        ownerTokenRequest({
          actor_key: identity.canonical_key,
          display_name: "MossDawn",
          requested_base_display_name: "MossDawn",
          ide_label: "Agent",
          session_kind: "worker",
          runtime: "antigravity",
          // One process that calls register again, as an agent does whenever
          // it starts a new turn.
          agent_instance_id: "one-process",
          ...(prior ? { replace_agent_session_id: prior.session_id, replace_agent_session_token: prior.session_token } : {}),
        }, { params: { 0: room.id } }),
      );
      assert.equal(registered.statusCode, 201, JSON.stringify(registered.body));
      const session = registered.body as { session_id?: string; session_token?: string; display_name?: string; actor_label?: string };
      assert.equal(session.display_name, "MossDawn", `registration ${round + 1} keeps the name`);
      sessionIds.add(session.session_id!);
      prior = session;

      // Speaking records the sender as a participant. An authenticated send
      // carries the agent key; an older caller does not, and must not erase it.
      await recorder.rememberRoomParticipantFromMessage({
        projectId: room.id, sender: session.actor_label!, source: "agent",
        agentKey: identity.canonical_key, timestamp: new Date().toISOString(),
      });
      await recorder.rememberRoomParticipantFromMessage({
        projectId: room.id, sender: session.actor_label!, source: "agent", timestamp: new Date().toISOString(),
      });
      const [row] = (await dbModule.getRoomParticipants(room.id, { limit: 200 }))
        .filter((participant) => participant.display_name === "MossDawn");
      assert.equal(row?.agent_key, identity.canonical_key, "a participant never loses its recorded owner");
    }
    assert.equal(sessionIds.size, 1, "one process keeps one session");
  },
);

test(
  "an agent that was renamed on earlier reconnects returns to its own name",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    if (!db || !agents || !createRoomAgentSession || !dbModule) {
      throw new Error("DB-backed worker session tests require TEST_DB_URL");
    }
    const { room } = await seedHarness();
    const handlers = registerRoutesForRoom(room);
    const registerHandler = handlers.post.get("/^\\/rooms\\/(.+)\\/agent-sessions$/");
    const now = new Date().toISOString();
    const identity = { ...agentIdentity, id: "agent_mossdawn", canonical_key: "EmmyMay/mossdawn", name: "mossdawn", display_name: "MossDawn" };
    await db.insert(agents).values({ ...identity, created_at: now, updated_at: now });
    const label = (name: string) => buildAgentActorLabel({ display_name: name, owner_label: identity.owner_label, ide_label: "Agent" });

    // The state the old behaviour leaves a room in. The agent kept ONE
    // session, renamed in place each time, so nothing in its session records
    // the names it had before. It spoke under each name, and each time the
    // participant row was written with no owner.
    const live = await createRoomAgentSession({
      room_id: room.id, runtime: "antigravity", session_kind: "worker", agent_key: identity.canonical_key,
      agent_instance_id: "one-process", owner_account_id: ownerAccount.id, owner_label: identity.owner_label,
      ide_label: "Agent", display_name: "WoodFjord", actor_label: label("WoodFjord"),
    });
    for (const name of ["MossDawn", "MossDawn 1", "MossDawn 2", "WolfRidge", "WoodFjord"]) {
      await dbModule.addMessage(room.id, label(name), `working as ${name}`, {
        source: "agent", publisher_agent_key: identity.canonical_key, publisher_agent_session_id: live.session_id,
      });
      await dbModule.upsertRoomParticipant({
        room_id: room.id, participant_key: `agent:${label(name).toLowerCase()}`, kind: "agent",
        actor_label: label(name), agent_key: null, display_name: name,
        owner_label: identity.owner_label, ide_label: "Agent",
      });
    }
    const register = (body: Record<string, unknown>) => invoke(
      registerHandler,
      ownerTokenRequest({ ide_label: "Agent", session_kind: "worker", ...body }, { params: { 0: room.id } }),
    );

    const registered = await register({
      actor_key: identity.canonical_key, display_name: "MossDawn", requested_base_display_name: "MossDawn",
      runtime: "antigravity", agent_instance_id: "one-process",
      replace_agent_session_id: live.session_id, replace_agent_session_token: live.session_token,
    });
    assert.equal(registered.statusCode, 201, JSON.stringify(registered.body));
    const session = registered.body as { session_id?: string; display_name?: string };
    assert.equal(session.display_name, "MossDawn");
    assert.equal(session.session_id, live.session_id, "it is still the one session");
    const owned = (await dbModule.getRoomParticipants(room.id, { limit: 200 }))
      .find((participant) => participant.display_name === "MossDawn");
    assert.equal(owned?.agent_key, identity.canonical_key, "the proven owner is recorded, so it is proven once");

    // Its history is its own, not everyone's: another agent still cannot
    // take a name this agent is living under.
    const other = { ...agentIdentity, id: "agent_other", canonical_key: "EmmyMay/worker-other", name: "worker-other" };
    await db.insert(agents).values({ ...other, created_at: now, updated_at: now });
    const newcomer = await register({
      actor_key: other.canonical_key, display_name: "MossDawn", runtime: "claude-code", agent_instance_id: "other-process",
    });
    assert.equal(newcomer.statusCode, 201, JSON.stringify(newcomer.body));
    assert.notEqual((newcomer.body as { display_name?: string }).display_name, "MossDawn");
  },
);

test(
  "a name with no owner on record stays taken unless the room's messages prove whose it is",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    if (!db || !agents || !dbModule) {
      throw new Error("DB-backed worker session tests require TEST_DB_URL");
    }
    const { room } = await seedHarness();
    const handlers = registerRoutesForRoom(room);
    const registerHandler = handlers.post.get("/^\\/rooms\\/(.+)\\/agent-sessions$/");
    const now = new Date().toISOString();
    const mine = { ...agentIdentity, id: "agent_heron_a", canonical_key: "EmmyMay/heron", name: "heron", display_name: "Heron" };
    const theirs = { ...agentIdentity, id: "agent_heron_b", canonical_key: "EmmyMay/worker-heron", name: "worker-heron", display_name: "Heron" };
    await db.insert(agents).values([
      { ...mine, created_at: now, updated_at: now },
      { ...theirs, created_at: now, updated_at: now },
    ]);
    const heron = buildAgentActorLabel({ display_name: "Heron", owner_label: mine.owner_label, ide_label: "Agent" });
    const crane = buildAgentActorLabel({ display_name: "Crane", owner_label: mine.owner_label, ide_label: "Agent" });
    for (const [actorLabel, name] of [[heron, "Heron"], [crane, "Crane"]] as const) {
      await dbModule.upsertRoomParticipant({
        room_id: room.id, participant_key: `agent:${actorLabel.toLowerCase()}`, kind: "agent",
        actor_label: actorLabel, agent_key: null, display_name: name, owner_label: mine.owner_label, ide_label: "Agent",
      });
    }
    // Two agents have spoken as "Heron": the label proves nothing.
    await dbModule.addMessage(room.id, heron, "one", { source: "agent", publisher_agent_key: mine.canonical_key });
    await dbModule.addMessage(room.id, heron, "two", { source: "agent", publisher_agent_key: theirs.canonical_key });
    // Nobody authenticated has spoken as "Crane": nothing to prove it with.
    await dbModule.addMessage(room.id, crane, "three", { source: "agent" });

    for (const requested of ["Heron", "Crane"]) {
      const registered = await invoke(
        registerHandler,
        ownerTokenRequest({
          actor_key: mine.canonical_key, display_name: requested, requested_base_display_name: requested,
          ide_label: "Agent", session_kind: "worker", runtime: "antigravity", agent_instance_id: `process-${requested}`,
        }, { params: { 0: room.id } }),
      );
      assert.equal(registered.statusCode, 201, JSON.stringify(registered.body));
      assert.notEqual((registered.body as { display_name?: string }).display_name, requested,
        `${requested} is not proven to be this agent's`);
    }
    const rows = await dbModule.getRoomParticipants(room.id, { limit: 200 });
    assert.equal(rows.find((row) => row.display_name === "Heron")?.agent_key, null, "an unproven owner is never recorded");
  },
);

test(
  "a re-registering agent instance resumes its previous display name",
  {
    concurrency: false,
    skip: requiresDatabase ? "set TEST_DB_URL to run DB-backed worker session auth tests" : false,
  },
  async () => {
    const { room } = await seedHarness();
    const handlers = registerRoutesForRoom(room);
    const registerHandler = handlers.post.get("/^\\/rooms\\/(.+)\\/agent-sessions$/");
    const { endRoomAgentSession } = dbModule!;

    const registrationBody = {
      actor_key: agentIdentity.canonical_key,
      display_name: "MistyMorrow",
      ide_label: "Agent",
      agent_instance_id: "burst-instance-1",
      session_kind: "worker",
      runtime: "claude-code",
    };

    const first = await invoke(
      registerHandler,
      ownerTokenRequest(registrationBody, { params: { 0: room.id } })
    );
    assert.equal(first.statusCode, 201, JSON.stringify(first.body));
    const firstSession = first.body as { session_id?: string; display_name?: string };
    assert.equal(firstSession.display_name, "MistyMorrow");

    // Clean end, then the SAME instance re-registers: it must resume its
    // name instead of minting "MistyMorrow 1" (the persistent participant
    // record used to keep the old name occupied forever).
    await endRoomAgentSession!({ session_id: firstSession.session_id! });
    const second = await invoke(
      registerHandler,
      ownerTokenRequest(registrationBody, { params: { 0: room.id } })
    );
    assert.equal(second.statusCode, 201, JSON.stringify(second.body));
    const secondSession = second.body as { session_id?: string; display_name?: string };
    assert.equal(
      secondSession.display_name,
      "MistyMorrow",
      "the same instance resumes its prior name after a clean end"
    );
    assert.notEqual(secondSession.session_id, firstSession.session_id);

    // A daemon restart may use a new runtime instance id and may replay the
    // server-assigned, already-decorated label from an older collision. An
    // updated client sends its stable base as `requested_base_display_name`;
    // the server reduces the compounded label to that trusted base only —
    // never by guessing from numeric shape — so the suffix cannot compound.
    await endRoomAgentSession!({ session_id: secondSession.session_id! });
    const restarted = await invoke(
      registerHandler,
      ownerTokenRequest(
        {
          ...registrationBody,
          agent_instance_id: "burst-instance-after-restart",
          display_name: "MistyMorrow 2 1 1 1",
          requested_base_display_name: "MistyMorrow",
        },
        { params: { 0: room.id } }
      )
    );
    assert.equal(restarted.statusCode, 201, JSON.stringify(restarted.body));
    const restartedSession = restarted.body as { session_id?: string; display_name?: string };
    assert.equal(
      restartedSession.display_name,
      "MistyMorrow",
      "restart with a trusted base signal converges the compounded label to the base"
    );

    // A DIFFERENT instance while the name is actively held receives its own
    // codename, never a numbered variant of the held name.
    const third = await invoke(
      registerHandler,
      ownerTokenRequest(
        { ...registrationBody, agent_instance_id: "burst-instance-2" },
        { params: { 0: room.id } }
      )
    );
    assert.equal(third.statusCode, 201, JSON.stringify(third.body));
    const thirdSession = third.body as { display_name?: string };
    assert.notEqual(thirdSession.display_name, "MistyMorrow");
    assert.equal(
      thirdSession.display_name,
      pickLocalCodename(`${agentIdentity.canonical_key}:1`).display_name
    );
    assert.match(thirdSession.display_name ?? "", /^[A-Za-z]+$/, "a collision name is one mentionable word");

    // If the base holder ends while a renamed sibling remains active, the
    // base is free. A restarted worker must reclaim it instead of treating
    // the sibling as proof that the base itself is occupied.
    await endRoomAgentSession!({ session_id: restartedSession.session_id! });
    const overlapRestart = await invoke(
      registerHandler,
      ownerTokenRequest(
        {
          ...registrationBody,
          agent_instance_id: "burst-instance-overlap-restart",
          display_name: "MistyMorrow 2 1 1",
          requested_base_display_name: "MistyMorrow",
        },
        { params: { 0: room.id } }
      )
    );
    assert.equal(overlapRestart.statusCode, 201, JSON.stringify(overlapRestart.body));
    const overlapRestartSession = overlapRestart.body as { session_id?: string; display_name?: string };
    assert.equal(overlapRestartSession.display_name, "MistyMorrow");

    // An explicit DIFFERENT name is a deliberate rename: resumption must not
    // overwrite it.
    await endRoomAgentSession!({ session_id: overlapRestartSession.session_id! });
    const renamed = await invoke(
      registerHandler,
      ownerTokenRequest(
        { ...registrationBody, display_name: "MorningGlory" },
        { params: { 0: room.id } }
      )
    );
    assert.equal(renamed.statusCode, 201, JSON.stringify(renamed.body));
    const renamedSession = renamed.body as { session_id?: string; display_name?: string };
    assert.equal(
      renamedSession.display_name,
      "MorningGlory",
      "an explicit new name wins over resuming the old one"
    );

    // And an explicit request for the SAME prior name resumes it cleanly.
    await endRoomAgentSession!({ session_id: renamedSession.session_id! });
    const explicitSame = await invoke(
      registerHandler,
      ownerTokenRequest(
        { ...registrationBody, display_name: "MorningGlory" },
        { params: { 0: room.id } }
      )
    );
    assert.equal(explicitSame.statusCode, 201, JSON.stringify(explicitSame.body));
    assert.equal(
      (explicitSame.body as { display_name?: string }).display_name,
      "MorningGlory",
      "an explicit same-name request resumes without numbering"
    );

    // A first-ever DELIBERATE numeric-ending rename, declared as its own base,
    // is preserved even though the identity currently holds bare "MorningGlory"
    // — the server never treats a client-declared base as a collision suffix.
    const deliberateRename = await invoke(
      registerHandler,
      ownerTokenRequest(
        {
          ...registrationBody,
          agent_instance_id: "burst-instance-deliberate-47",
          display_name: "MorningGlory 47",
          requested_base_display_name: "MorningGlory 47",
        },
        { params: { 0: room.id } }
      )
    );
    assert.equal(deliberateRename.statusCode, 201, JSON.stringify(deliberateRename.body));
    assert.equal(
      (deliberateRename.body as { display_name?: string }).display_name,
      "MorningGlory 47",
      "a deliberate numeric-ending rename declared as its own base is not demoted to the bare base"
    );

    // A decorated replay WITHOUT a trusted base signal fails closed: the label
    // is preserved verbatim, never guessed back to a base from numeric shape.
    const noSignalReplay = await invoke(
      registerHandler,
      ownerTokenRequest(
        {
          ...registrationBody,
          agent_instance_id: "burst-instance-no-signal",
          display_name: "MorningGlory 9 9",
        },
        { params: { 0: room.id } }
      )
    );
    assert.equal(noSignalReplay.statusCode, 201, JSON.stringify(noSignalReplay.body));
    assert.equal(
      (noSignalReplay.body as { display_name?: string }).display_name,
      "MorningGlory 9 9",
      "no trusted signal -> preserve the requested label (fail closed, no shape inference)"
    );
  }
);
