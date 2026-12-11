import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SupervisedAgentInboxStore } from "../supervised-agent-inbox-store.js";
import { activatedMessages, observedMessages } from "../supervised-agent-delivery/helpers.js";
import { removeTestDirectory } from "../../electron/__tests__/harness.js";

/** A room message as the worker poll returns it to one agent. */
function polled(id: string, text: string, decision: "activate" | "silent", reason: string) {
  return { id, sender: "EmmyMay", source: "browser", text, activation: { for_current_agent: { decision, reason } } };
}

test("a message its sender gave to this agent later is delivered, though the agent already read past it", async () => {
  const root = await mkdtemp(join(tmpdir(), "letagents-late-delivery-"));
  const store = new SupervisedAgentInboxStore(join(root, "daemon-state.sqlite"));
  const poll = { agent_id: "nova", room_id: "focus_107", execution_generation_id: "generation" };
  try {
    // Routing woke another agent for msg_40. This agent read it as not its own, and read on to msg_44.
    const first = [polled("msg_40", "Who can review the release notes?", "silent", "jev_routed_elsewhere")];
    assert.deepEqual(await store.ingestSuccessfulPoll({
      ...poll, expected_cursor: null, last_observed_message_id: "msg_44",
      messages: activatedMessages(first), observed_messages: observedMessages(first),
    }), [], "a message for another agent starts no turn");
    assert.equal((await store.cursor("nova"))?.last_observed_message_id, "msg_44");

    // The sender asks this agent instead. The server hands the same message over and keeps the read position.
    const late = [polled("msg_40", "Who can review the release notes?", "activate", "sender_reroute")];
    const handover = {
      ...poll, expected_cursor: "msg_44", last_observed_message_id: "msg_44",
      messages: activatedMessages(late), observed_messages: observedMessages(late),
    };
    const [item] = await store.ingestSuccessfulPoll(handover);
    assert.ok(item, "the older message becomes work for this agent");
    assert.equal(item.source_message_id, "msg_40");
    assert.equal(item.state, "pending");
    assert.deepEqual(item.activation, { decision: "activate", reason: "sender_reroute" });
    assert.equal((await store.cursor("nova"))?.last_observed_message_id, "msg_44", "the read position does not go back");

    // The same page a second time adds nothing.
    const [again] = await store.ingestSuccessfulPoll(handover);
    assert.equal(again?.inbox_item_id, item.inbox_item_id);
  } finally {
    await store.close();
    await removeTestDirectory(root);
  }
});
