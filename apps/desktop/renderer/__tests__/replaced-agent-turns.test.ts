import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { effectScope, nextTick, ref, shallowRef } from "vue";

import type { DesktopSupervisorManifestEntry } from "../../electron/ipc-types";
import type { AgentInspectorProjection } from "../src/domain/agent-inspector";
import { replacedTurnStop, useReplacedAgentTurns, type ReplacedTurnStopContext } from "../src/components/desktop/content/room-shell/useReplacedAgentTurns";
import { useRoomShellInspectorRunActions } from "../src/composables/room-shell/useRoomShellInspectorActions";
import {
  REPLACED_TURN_MAX_STOPS,
  REPLACED_TURN_STOP_RETRY_MS,
  REPLACED_TURN_WAIT_MS,
  replacedTurnsInReceipts,
  replacedTurnsToStop,
  withoutReplacedTurnFailures,
  type ReplacedAgentTurn,
  type StoppableAgentTurn,
} from "../src/domain/replaced-agent-turns";

const AT = Date.parse("2026-12-10T10:00:00.000Z");
const STOP_ASTRA = [{ entryId: "entry-astra", messageId: "msg_40" }];

function running(overrides: Partial<StoppableAgentTurn>): StoppableAgentTurn {
  return { entryId: "entry-astra", agentKey: "emmymay/astra", sourceMessageId: "msg_40", canStop: true, ...overrides };
}

function replaced(overrides: Partial<ReplacedAgentTurn> = {}): ReplacedAgentTurn[] {
  return [{ messageId: "msg_40", agentKey: "emmymay/astra", at: AT, ...overrides }];
}

test("a replaced agent that is on the message now is stopped, and stays watched until its turn is over", () => {
  const first = replacedTurnsToStop(replaced(), [running({})], AT + 500);
  assert.deepEqual(first.stops, STOP_ASTRA);
  assert.deepEqual(first.remaining, replaced({ seen: true, stops: 1, stopSentAt: AT + 500 }), "a sent stop is not proof that the turn ended");
  // The supervisor needs a moment: the turn is still there, and no second stop is sent yet.
  const soon = replacedTurnsToStop(first.remaining, [running({})], AT + 2_000);
  assert.deepEqual(soon, { stops: [], remaining: first.remaining });
  assert.equal(soon.remaining[0], first.remaining[0], "an unchanged watch keeps its object");
  // The turn is over: the watch ends.
  assert.deepEqual(replacedTurnsToStop(first.remaining, [running({ sourceMessageId: null })], AT + 3_000), { stops: [], remaining: [] });
});

test("a stop that did not end the turn is sent again after the wait, a few times at most", () => {
  let turns = replaced();
  let now = AT;
  for (let attempt = 1; attempt <= REPLACED_TURN_MAX_STOPS; attempt += 1) {
    const early = replacedTurnsToStop(turns, [running({})], now + REPLACED_TURN_STOP_RETRY_MS - 1);
    if (attempt > 1) assert.deepEqual(early.stops, [], "not before the wait is over");
    const result = replacedTurnsToStop(turns, [running({})], now += REPLACED_TURN_STOP_RETRY_MS);
    assert.deepEqual(result.stops, STOP_ASTRA, `stop ${attempt}`);
    turns = result.remaining;
  }
  // This app cannot stop that turn. It sends no more, and it still watches: a watch that went away could be
  // added again by the message's receipt, and the count of stops would start anew.
  const after = replacedTurnsToStop(turns, [running({})], now + REPLACED_TURN_STOP_RETRY_MS);
  assert.deepEqual(after.stops, []);
  assert.equal(after.remaining[0], turns[0], "the watch stays as it is");
  assert.deepEqual(replacedTurnsToStop(turns, [running({})], now + REPLACED_TURN_WAIT_MS * 2).stops, [], "also long after");
  assert.equal(replacedTurnsToStop(turns, [running({})], now + REPLACED_TURN_WAIT_MS * 2).remaining[0], turns[0]);
  // The turn is over: the watch ends.
  assert.deepEqual(replacedTurnsToStop(turns, [running({ sourceMessageId: null })], now + 1), { stops: [], remaining: [] });
});

test("a replaced agent that works on another message keeps that turn, and stays watched", () => {
  const pending = replaced();
  const busy = replacedTurnsToStop(pending, [running({ sourceMessageId: "msg_38" })], AT + 500);
  assert.deepEqual(busy, { stops: [], remaining: pending }, "the turn on the earlier message is not this message's to stop");
  const idle = replacedTurnsToStop(pending, [running({ sourceMessageId: null })], AT + 500);
  assert.deepEqual(idle, { stops: [], remaining: pending }, "it has not started on the message: that is not the end of its turn");
  // It starts on the replaced message later: that turn stops.
  assert.deepEqual(replacedTurnsToStop(busy.remaining, [running({})], AT + 60_000).stops, STOP_ASTRA);
});

test("a turn that cannot be stopped yet stays watched until it can", () => {
  const early = replacedTurnsToStop(replaced(), [running({ canStop: false })], AT + 500);
  assert.deepEqual(early, { stops: [], remaining: replaced({ seen: true }) });
  assert.deepEqual(replacedTurnsToStop(early.remaining, [running({})], AT + 2_000).stops, STOP_ASTRA);
});

test("only the replaced agent's own turn on that message stops", () => {
  const result = replacedTurnsToStop(
    replaced(),
    [
      running({ entryId: "entry-nova", agentKey: "emmymay/nova" }),
      running({ entryId: "entry-unbound", agentKey: null }),
      running({}),
    ],
    AT + 500,
  );
  assert.deepEqual(result.stops, STOP_ASTRA);
});

test("a replaced agent that never starts on the message is not watched for ever", () => {
  const pending = replaced();
  assert.deepEqual(replacedTurnsToStop(pending, [], AT + REPLACED_TURN_WAIT_MS).remaining, pending);
  assert.deepEqual(replacedTurnsToStop(pending, [running({})], AT + REPLACED_TURN_WAIT_MS + 1), { stops: [], remaining: [] });
});

test("the receipts name the turns of replaced agents that this app runs now", () => {
  const receipts: Record<string, { agents: Array<{ agentKey: string; state: string }> }> = {
    msg_40: { agents: [{ agentKey: "emmymay/astra", state: "replaced" }, { agentKey: "emmymay/nova", state: "queued" }] },
    msg_41: { agents: [{ agentKey: "emmymay/quill", state: "responding" }] },
  };
  const turns = replacedTurnsInReceipts([
    { agentKey: "emmymay/astra", sourceMessageId: "msg_40" },
    { agentKey: "emmymay/nova", sourceMessageId: "msg_40" },
    { agentKey: "emmymay/quill", sourceMessageId: "msg_41" },
    { agentKey: "emmymay/astra", sourceMessageId: "msg_99" },
    { agentKey: null, sourceMessageId: "msg_40" },
    { agentKey: "emmymay/idle", sourceMessageId: null },
  ], (messageId) => receipts[messageId]);
  assert.deepEqual(turns, [{ messageId: "msg_40", agentKey: "emmymay/astra" }],
    "Nova has the message now; a receipt that is not loaded stops nothing");
});

test("the stopped turn of a replaced agent is not shown as a fault under the message", () => {
  const interrupted = { agentId: "entry-astra", state: "acknowledged_failed", error: "The provider turn was interrupted before completing this room request." };
  const novaWorks = { agentId: "entry-nova", state: "awaiting_result", error: null };
  const byMessage = { msg_40: [interrupted, novaWorks], msg_38: [{ agentId: "entry-astra", state: "acknowledged_failed", error: "The provider turn failed." }] };
  const keys: Record<string, string> = { "entry-astra": "emmymay/astra", "entry-nova": "emmymay/nova" };
  const receipts: Record<string, { agents: Array<{ agentKey: string; state: string }> }> = {
    msg_40: { agents: [{ agentKey: "emmymay/astra", state: "replaced" }, { agentKey: "emmymay/nova", state: "queued" }] },
    msg_38: { agents: [{ agentKey: "emmymay/astra", state: "failed" }] },
  };
  const shown = withoutReplacedTurnFailures(byMessage, (agentId) => keys[agentId], (messageId) => receipts[messageId]);
  assert.deepEqual(shown.msg_40, [novaWorks], "Astra was replaced on msg_40: its stopped turn is no fault to show");
  assert.equal(shown.msg_38, byMessage.msg_38, "a failure on a message where the agent was not replaced stays");
  assert.deepEqual(byMessage.msg_40, [interrupted, novaWorks], "the input is not changed");

  // A replaced agent whose turn could not be stopped, or that waits for its owner, still shows.
  const blocked = { msg_40: [{ agentId: "entry-astra", state: "blocked", error: "Needs approval" }] };
  assert.equal(withoutReplacedTurnFailures(blocked, (agentId) => keys[agentId], (messageId) => receipts[messageId]), blocked);
  // No receipt loaded, no replaced agent, or an agent this app cannot name: the same map comes back.
  assert.equal(withoutReplacedTurnFailures(byMessage, (agentId) => keys[agentId], () => undefined), byMessage);
  assert.equal(withoutReplacedTurnFailures(byMessage, () => null, (messageId) => receipts[messageId]), byMessage);
  // The only entry of a message goes with its key, so no empty row is drawn.
  const alone = withoutReplacedTurnFailures({ msg_40: [interrupted] }, (agentId) => keys[agentId], (messageId) => receipts[messageId]);
  assert.deepEqual(alone, {});
});

test("the chat reads the delivery states under a message through that filter", () => {
  const view = readFileSync(new URL("../src/components/desktop/content/RoomChatView.vue", import.meta.url), "utf8");
  assert.match(view, /const shownDeliveryReceiptsByMessage = computed\(\(\) => withoutReplacedTurnFailures\(props\.deliveryReceiptsByMessage,/);
  assert.equal(view.match(/:delivery-receipts-by-message="shownDeliveryReceiptsByMessage"/g)?.length, 2, "the main list and the thread list");
  assert.doesNotMatch(view, /:delivery-receipts-by-message="deliveryReceiptsByMessage"/);
});

// The room wiring: what "Ask instead" stops in the app that runs the agents.
type Entry = DesktopSupervisorManifestEntry;

function entry(id: string, agentKey: string, sourceMessageId: string | null, roomId = "room-a"): Entry {
  return { id, roomId, agentKey, roomAgentState: { turn: { sourceMessageId } } } as unknown as Entry;
}

function room(initial: { entries: Entry[]; canStop?: Record<string, boolean>; fresh?: boolean; sent?: boolean }) {
  const roomIdentifier = ref("room-a");
  const entries = shallowRef(initial.entries);
  const canStop = ref<Record<string, boolean>>(initial.canStop ?? {});
  const fresh = ref(initial.fresh ?? true);
  const stopped: Array<[string, string, string]> = [];
  const scope = effectScope();
  const turns = scope.run(() => useReplacedAgentTurns({
    roomIdentifier: () => roomIdentifier.value,
    supervisorEntries: () => entries.value,
    projections: () => entries.value.map((item) => ({
      entryId: item.id, resourceFreshness: fresh.value ? "fresh" : "stale", turnControl: { canStop: canStop.value[item.id] === true },
    })),
    stopTurn: async (entryId, roomId, messageId) => { stopped.push([entryId, roomId, messageId]); return initial.sent ?? true; },
  }))!;
  return { roomIdentifier, entries, canStop, fresh, stopped, stop: turns.stopReplacedAgents, dispose: () => scope.stop() };
}

test("Ask instead stops the replaced agent this app runs, once, and no agent that runs elsewhere", async () => {
  const view = room({ entries: [entry("entry-astra", "emmymay/astra", "msg_40"), entry("entry-nova", "emmymay/nova", "msg_40")], canStop: { "entry-astra": true, "entry-nova": true } });
  // Astra is replaced. "kemi/sable" runs in another app: the server replaced it, and this app has nothing to stop.
  view.stop("msg_40", ["emmymay/astra", "kemi/sable"]);
  assert.deepEqual(view.stopped, [["entry-astra", "room-a", "msg_40"]], "Nova was asked too, and was not replaced");
  view.canStop.value = { "entry-astra": false, "entry-nova": true };
  await nextTick();
  view.canStop.value = { "entry-astra": true, "entry-nova": true };
  await nextTick();
  // The receipt says the same a moment later.
  view.stop("msg_40", ["emmymay/astra"]);
  assert.equal(view.stopped.length, 1, "one stop for one turn, while the supervisor works on it");
  view.dispose();
});

test("a stop that fails is sent again while the turn is still on the message, and no more once the turn is over", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: AT });
  const view = room({ entries: [entry("entry-astra", "emmymay/astra", "msg_40")], canStop: { "entry-astra": true }, sent: false });
  view.stop("msg_40", ["emmymay/astra"]);
  assert.equal(view.stopped.length, 1);
  t.mock.timers.tick(REPLACED_TURN_STOP_RETRY_MS + 500);
  assert.equal(view.stopped.length, 2, "nothing changed in the room, and the stop is still sent again");
  view.entries.value = [entry("entry-astra", "emmymay/astra", null)];
  await nextTick();
  t.mock.timers.tick(REPLACED_TURN_STOP_RETRY_MS * 3);
  assert.equal(view.stopped.length, 2);
  // The watch is over. A later turn on the same message starts no stop by itself: the message's receipt decides.
  view.entries.value = [entry("entry-astra", "emmymay/astra", "msg_40")];
  await nextTick();
  assert.equal(view.stopped.length, 2);
  view.dispose();
});

test("a turn that will not stop gets the limit of stops and no more, also when the receipt asks again each time", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: AT });
  const view = room({ entries: [entry("entry-astra", "emmymay/astra", "msg_40")], canStop: { "entry-astra": true }, sent: true });
  view.stop("msg_40", ["emmymay/astra"]);
  for (let look = 0; look < REPLACED_TURN_MAX_STOPS * 4; look += 1) {
    t.mock.timers.tick(REPLACED_TURN_STOP_RETRY_MS + 500);
    // The chat view asks again whenever an agent or a receipt changes, as long as the receipt reads "replaced".
    view.stop("msg_40", ["emmymay/astra"]);
    // The agent reports progress on the same turn, and its stop control goes away and comes back.
    view.entries.value = [entry("entry-astra", "emmymay/astra", "msg_40")];
    view.canStop.value = { "entry-astra": false };
    await nextTick();
    view.canStop.value = { "entry-astra": true };
    await nextTick();
  }
  assert.equal(view.stopped.length, REPLACED_TURN_MAX_STOPS);
  // The turn ends at last. The next turn on another message is not touched, and nothing is left to watch.
  view.entries.value = [entry("entry-astra", "emmymay/astra", "msg_41")];
  await nextTick();
  t.mock.timers.tick(REPLACED_TURN_STOP_RETRY_MS * 3);
  assert.equal(view.stopped.length, REPLACED_TURN_MAX_STOPS);
  view.dispose();
});

test("a replaced agent that has the message queued stops when it starts on it", async () => {
  const view = room({ entries: [entry("entry-astra", "emmymay/astra", "msg_38")], canStop: { "entry-astra": true } });
  view.stop("msg_40", ["emmymay/astra"]);
  assert.deepEqual(view.stopped, [], "its turn on msg_38 is not this message's turn");
  view.entries.value = [entry("entry-astra", "emmymay/astra", "msg_40")];
  await nextTick();
  assert.deepEqual(view.stopped, [["entry-astra", "room-a", "msg_40"]]);
  view.dispose();
});

test("a turn waits for fresh agent state before it is stopped", async () => {
  const view = room({ entries: [entry("entry-astra", "emmymay/astra", "msg_40")], canStop: { "entry-astra": true }, fresh: false });
  view.stop("msg_40", ["emmymay/astra"]);
  assert.deepEqual(view.stopped, [], "stale state does not prove the turn can be stopped");
  view.fresh.value = true;
  await nextTick();
  assert.deepEqual(view.stopped, [["entry-astra", "room-a", "msg_40"]]);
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

// The stop itself, through the room's real turn-action code, down to the supervisor call.
function turnProjection(sourceMessageId: string, canStop = true): AgentInspectorProjection {
  return {
    entryId: "entry-astra",
    resourceFreshness: "fresh",
    actions: [],
    turnControl: { status: "ready", canStop, providerTurnId: "turn_7" },
    entry: {
      id: "entry-astra", roomId: "room-a", agentKey: "emmymay/astra", workAttemptId: "attempt", executionGenerationId: "generation",
      providerContinuationId: "session", lastTurnControlSequence: 2,
      roomAgentState: { turn: { state: "working", providerTurnId: "turn_7", inboxItemId: "inbox_9", sourceMessageId } },
    },
  } as unknown as AgentInspectorProjection;
}

function shell(t: test.TestContext, projection: AgentInspectorProjection) {
  const calls: Record<string, unknown>[] = [];
  const previousWindow = globalThis.window;
  Object.assign(globalThis, { window: { letagentsDesktop: { supervisor: {
    controlTurn: async (input: Record<string, unknown>) => { calls.push(input); },
  } } } });
  t.after(() => { Object.assign(globalThis, { window: previousWindow }); });
  const agentInspectorProjections = ref([projection]);
  const agentInspectorActionState = ref<unknown>(null);
  const status = { generation: 8 };
  // No agent is open in the Inspector: the person is in the message's receipt.
  const context = {
    props: { room: { identifier: "room-a" } },
    agentInspectorActionState,
    selectedAgentDetailTarget: ref(null),
    selectedAgentDetailRequestVersion: ref(0),
    supervisorStatus: ref(status),
    agentInspectorProjections,
    refreshSupervisorStatus: async () => status,
    refreshSupervisorEntries: async () => {},
  };
  // The shell adds each composable's names to the one context, as here.
  Object.assign(context, useRoomShellInspectorRunActions(context));
  const actions = { stopAgentTurnOnMessage: replacedTurnStop(context as unknown as ReplacedTurnStopContext) };
  return { calls, actions, context, agentInspectorProjections, agentInspectorActionState };
}

test("the stop of a replaced turn reaches the supervisor with no Inspector open, for that exact turn", async (t) => {
  const view = shell(t, turnProjection("msg_40"));
  assert.equal(await view.actions.stopAgentTurnOnMessage("entry-astra", "room-a", "msg_40"), true);
  assert.deepEqual(view.calls, [{
    entryId: "entry-astra", roomId: "room-a", providerTurnId: "turn_7", daemonGeneration: 8,
    workAttemptId: "attempt", executionGenerationId: "generation", providerContinuationId: "session",
    inboxItemId: "inbox_9", sourceMessageId: "msg_40",
    actionId: view.calls[0]?.actionId, actionSequence: 3, correction: null,
  }]);
  assert.equal(view.agentInspectorActionState.value, null, "the Inspector's own action state is not taken");
});

test("the Inspector's own stop sends nothing while its agent is not open, which is why the receipt does not use it", async (t) => {
  const view = shell(t, turnProjection("msg_40"));
  const run = (view.context as unknown as { runAgentInspectorAction(intent: object): Promise<void> }).runAgentInspectorAction;
  await run({ entryId: "entry-astra", roomId: "room-a", kind: "stop_turn" });
  assert.deepEqual(view.calls, []);
});

test("the stop of a replaced turn leaves every other turn alone", async (t) => {
  const view = shell(t, turnProjection("msg_41"));
  assert.equal(await view.actions.stopAgentTurnOnMessage("entry-astra", "room-a", "msg_40"), false, "the agent is on a later message");
  assert.equal(await view.actions.stopAgentTurnOnMessage("entry-astra", "room-b", "msg_41"), false, "another room");
  view.agentInspectorProjections.value = [turnProjection("msg_40", false)];
  assert.equal(await view.actions.stopAgentTurnOnMessage("entry-astra", "room-a", "msg_40"), false, "the turn cannot be stopped now");
  // The turn moves on while the stop is prepared: nothing is sent for the new turn.
  view.agentInspectorProjections.value = [turnProjection("msg_40")];
  const moved = view.actions.stopAgentTurnOnMessage("entry-astra", "room-a", "msg_40");
  view.agentInspectorProjections.value = [turnProjection("msg_41")];
  assert.equal(await moved, false);
  assert.deepEqual(view.calls, []);
});

test("the room sends the replaced-turn stop through the path that needs no Inspector", () => {
  const source = readFileSync(new URL("../src/composables/room-shell/useRoomShellDelivery.ts", import.meta.url), "utf8");
  const wiring = source.slice(source.indexOf("...useReplacedAgentTurns({"));
  // The context keeps its own types here, so the compiler checks every name the stop reads.
  assert.match(wiring, /stopTurn: replacedTurnStop\(context as typeof app & RoomShellContextOf<"inputs" \| "useRoomShellState">\),/);
  // The Inspector's action returns early while its agent is not open, and sends nothing.
  assert.doesNotMatch(wiring, /runAgentInspectorAction/);
});

test("Ask instead, from the click to the supervisor: the replaced agent's turn is stopped with no Inspector open", async (t) => {
  const view = shell(t, turnProjection("msg_40"));
  const scope = effectScope();
  const turns = scope.run(() => useReplacedAgentTurns({
    roomIdentifier: () => "room-a",
    supervisorEntries: () => view.agentInspectorProjections.value.map((projection) => projection.entry),
    projections: () => view.agentInspectorProjections.value,
    stopTurn: (entryId, roomId, messageId) => view.actions.stopAgentTurnOnMessage(entryId, roomId, messageId),
  }))!;
  turns.stopReplacedAgents("msg_40", ["emmymay/astra"]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(view.calls.map((call) => [call.entryId, call.sourceMessageId, call.correction]), [["entry-astra", "msg_40", null]]);
  scope.stop();
});
