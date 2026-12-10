import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, nextTick, ref, shallowRef } from "vue";

import type { DesktopSupervisorManifestEntry } from "../../electron/ipc-types";
import { useReplacedAgentTurns } from "../src/components/desktop/content/room-shell/useReplacedAgentTurns";
import { REPLACED_TURN_WAIT_MS, replacedTurnsToStop, type StoppableAgentTurn } from "../src/domain/replaced-agent-turns";

const AT = Date.parse("2026-12-10T10:00:00.000Z");

function running(overrides: Partial<StoppableAgentTurn>): StoppableAgentTurn {
  return { entryId: "entry-astra", agentKey: "emmymay/astra", sourceMessageId: "msg_40", canStop: true, ...overrides };
}

test("a replaced agent that is on the message now is stopped, and is no longer watched", () => {
  const result = replacedTurnsToStop([{ messageId: "msg_40", agentKey: "emmymay/astra", at: AT }], [running({})], AT + 500);
  assert.deepEqual(result, { stopEntryIds: ["entry-astra"], remaining: [] });
});

test("a replaced agent that works on another message keeps that turn, and stays watched", () => {
  const pending = [{ messageId: "msg_40", agentKey: "emmymay/astra", at: AT }];
  const busy = replacedTurnsToStop(pending, [running({ sourceMessageId: "msg_38" })], AT + 500);
  assert.deepEqual(busy, { stopEntryIds: [], remaining: pending }, "the turn on the earlier message is not this message's to stop");
  const idle = replacedTurnsToStop(pending, [running({ sourceMessageId: null })], AT + 500);
  assert.deepEqual(idle, { stopEntryIds: [], remaining: pending });
  // It starts on the replaced message later: that turn stops.
  assert.deepEqual(replacedTurnsToStop(busy.remaining, [running({})], AT + 60_000).stopEntryIds, ["entry-astra"]);
});

test("a turn that cannot be stopped yet stays watched until it can", () => {
  const pending = [{ messageId: "msg_40", agentKey: "emmymay/astra", at: AT }];
  const early = replacedTurnsToStop(pending, [running({ canStop: false })], AT + 500);
  assert.deepEqual(early, { stopEntryIds: [], remaining: pending });
  assert.deepEqual(replacedTurnsToStop(early.remaining, [running({})], AT + 2_000), { stopEntryIds: ["entry-astra"], remaining: [] });
});

test("only the replaced agent's own turn on that message stops", () => {
  const result = replacedTurnsToStop(
    [{ messageId: "msg_40", agentKey: "emmymay/astra", at: AT }],
    [
      running({ entryId: "entry-nova", agentKey: "emmymay/nova" }),
      running({ entryId: "entry-unbound", agentKey: null }),
      running({}),
    ],
    AT + 500,
  );
  assert.deepEqual(result.stopEntryIds, ["entry-astra"]);
});

test("a replaced agent that never starts on the message is not watched for ever", () => {
  const pending = [{ messageId: "msg_40", agentKey: "emmymay/astra", at: AT }];
  assert.deepEqual(replacedTurnsToStop(pending, [], AT + REPLACED_TURN_WAIT_MS).remaining, pending);
  assert.deepEqual(replacedTurnsToStop(pending, [running({})], AT + REPLACED_TURN_WAIT_MS + 1), { stopEntryIds: [], remaining: [] });
});

// The room wiring: what "Ask instead" stops in the app that runs the agents.
type Entry = DesktopSupervisorManifestEntry;

function entry(id: string, agentKey: string, sourceMessageId: string | null, roomId = "room-a"): Entry {
  return { id, roomId, agentKey, roomAgentState: { turn: { sourceMessageId } } } as unknown as Entry;
}

function room(initial: { entries: Entry[]; canStop?: Record<string, boolean>; fresh?: boolean }) {
  const roomIdentifier = ref("room-a");
  const entries = shallowRef(initial.entries);
  const canStop = ref<Record<string, boolean>>(initial.canStop ?? {});
  const fresh = ref(initial.fresh ?? true);
  const stopped: Array<[string, string]> = [];
  const scope = effectScope();
  const turns = scope.run(() => useReplacedAgentTurns({
    roomIdentifier: () => roomIdentifier.value,
    supervisorEntries: () => entries.value,
    projections: () => entries.value.map((item) => ({
      entryId: item.id, resourceFreshness: fresh.value ? "fresh" : "stale", turnControl: { canStop: canStop.value[item.id] === true },
    })),
    stopTurn: (entryId, roomId) => { stopped.push([entryId, roomId]); },
  }))!;
  return { roomIdentifier, entries, canStop, fresh, stopped, stop: turns.stopReplacedAgents, dispose: () => scope.stop() };
}

test("Ask instead stops the replaced agent this app runs, once, and no agent that runs elsewhere", async () => {
  const view = room({ entries: [entry("entry-astra", "emmymay/astra", "msg_40"), entry("entry-nova", "emmymay/nova", "msg_40")], canStop: { "entry-astra": true, "entry-nova": true } });
  // Astra is replaced. "kemi/sable" runs in another app: the server replaced it, and this app has nothing to stop.
  view.stop("msg_40", ["emmymay/astra", "kemi/sable"]);
  assert.deepEqual(view.stopped, [["entry-astra", "room-a"]], "Nova was asked too, and was not replaced");
  view.canStop.value = { "entry-astra": false, "entry-nova": true };
  await nextTick();
  view.canStop.value = { "entry-astra": true, "entry-nova": true };
  await nextTick();
  assert.equal(view.stopped.length, 1, "a stopped turn is not stopped again");
  view.dispose();
});

test("a replaced agent that has the message queued stops when it starts on it", async () => {
  const view = room({ entries: [entry("entry-astra", "emmymay/astra", "msg_38")], canStop: { "entry-astra": true } });
  view.stop("msg_40", ["emmymay/astra"]);
  assert.deepEqual(view.stopped, [], "its turn on msg_38 is not this message's turn");
  view.entries.value = [entry("entry-astra", "emmymay/astra", "msg_40")];
  await nextTick();
  assert.deepEqual(view.stopped, [["entry-astra", "room-a"]]);
  view.dispose();
});

test("a turn waits for fresh agent state before it is stopped", async () => {
  const view = room({ entries: [entry("entry-astra", "emmymay/astra", "msg_40")], canStop: { "entry-astra": true }, fresh: false });
  view.stop("msg_40", ["emmymay/astra"]);
  assert.deepEqual(view.stopped, [], "stale state does not prove the turn can be stopped");
  view.fresh.value = true;
  await nextTick();
  assert.deepEqual(view.stopped, [["entry-astra", "room-a"]]);
  view.dispose();
});

test("an agent of another room is not stopped, and a room change ends the watch", async () => {
  const view = room({ entries: [entry("entry-other", "emmymay/astra", "msg_40", "room-b"), entry("entry-astra", "emmymay/astra", "msg_38")], canStop: { "entry-other": true, "entry-astra": true } });
  view.stop("msg_40", ["emmymay/astra"]);
  assert.deepEqual(view.stopped, [], "msg_40 of room-b is another message");
  view.roomIdentifier.value = "room-b";
  await nextTick();
  view.entries.value = [entry("entry-other", "emmymay/astra", "msg_40", "room-b"), entry("entry-astra", "emmymay/astra", "msg_40")];
  await nextTick();
  assert.deepEqual(view.stopped, [], "the watch belonged to the room that was left");
  // Back in the first room, the watch is gone: the app did not follow that room's agents meanwhile.
  view.roomIdentifier.value = "room-a";
  await nextTick();
  assert.deepEqual(view.stopped, []);
  view.dispose();
});
