import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

function source(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

const chatMessage = source("../src/components/desktop/content/DesktopChatMessage.vue");
const chatView = source("../src/components/desktop/content/RoomChatView.vue");
const mark = source("../src/components/desktop/content/room-chat/RoomMessageReceiptMark.vue");
const popover = source("../src/components/desktop/content/room-chat/RoomMessageReceiptPopover.vue");
const store = source("../src/composables/useRoomMessageReceipts.ts");
const session = source("../src/composables/app/useAppSession.ts");
const styles = source("../src/styles/message-content/message-receipts.css");

test("receipts are for the sender only: the mark and Message info show on your own sent messages", () => {
  assert.match(chatMessage, /const showsReceipt = computed\(\(\) => senderRole\.value === "self"/);
  assert.match(chatMessage, /class="room-message-actions">\s*<RoomMessageReceiptMark v-if="showsReceipt"/);
  const menuItems = chatMessage.match(/<template v-if="hasReceipt">\s*<div class="room-message-context-menu-separator" role="separator" \/>\s*<button type="button" role="menuitem" @click="messageInfoFromContext">/g) ?? [];
  assert.equal(menuItems.length, 2, "both context-menu variants gate Message info on the receipt");
  // The item opens the mark, so it shows only once the mark has a receipt to show.
  assert.match(chatMessage, /const hasReceipt = computed\(\(\) => showsReceipt\.value && visibleReceipt\(receiptContext\?\.receiptFor\(props\.message\.id\)\) !== null\);/);
  assert.match(chatMessage, /function messageInfoFromContext[\s\S]{0,160}?closeContextMenu\("action"\)[\s\S]{0,80}?receiptMark\.value\?\.open\(\)/);
});

test("the old Message info surface is gone and the receipt popover replaces it", () => {
  assert.doesNotMatch(chatView, /RoomMessageInfoSurface/);
  assert.match(chatView, /<RoomMessageReceiptPopover[\s\S]{0,400}?@ask="askFromReceipt"/);
  assert.match(chatView, /provideRoomMessageReceipts\(\{ \.\.\.messageReceipts, modelRecoveryFor \}\)/);
});

test("Ask is a reply to your own message that mentions one agent", () => {
  assert.match(chatView, /function askFromReceipt\(messageId: string, threadRootId: string \| null,[\s\S]{0,300}?emit\("send-message", target\.mention, messageId, \[\], threadRootId,/);
  // The mark carries its thread, so Ask on a thread reply stays in that thread.
  assert.match(chatMessage, /:thread-root-id="message\.threadRootId && message\.threadRootId !== message\.id \? message\.threadRootId : null"/);
  assert.match(popover, /participant\.kind === "agent" && participant\.agentKey && !participant\.hiddenAt/);
});

test("Ask on a routed message gives the same message to the agent: no second message is sent", () => {
  const shell = source("../src/components/desktop/content/DesktopRoomShell.vue");
  const delivery = source("../src/composables/room-shell/useRoomShellDelivery.ts");
  assert.match(chatView, /<RoomMessageReceiptPopover[\s\S]{0,500}?@reroute="rerouteFromReceipt"/);
  const reroute = chatView.slice(chatView.indexOf("async function rerouteFromReceipt"), chatView.indexOf("interface ModelRecovery"));
  assert.match(reroute, /await reroute\(room, messageId, target\.agentKey, replaces\)/);
  assert.doesNotMatch(reroute, /send-message/, "a reroute never sends a message");
  assert.match(reroute, /if \(!result\.ok\) \{\s*pushActionToast\(result\.message, "error"/, "a refusal says why");
  assert.match(reroute, /invalidateRoomMessageReceipts\(room\);\s*if \(result\.replacedAgentKeys\.length\) emit\("stop-replaced-agents", messageId, result\.replacedAgentKeys\);/);
  // The popover offers the reroute only on a receipt that routing judged, and keeps the reply with a mention otherwise.
  assert.match(popover, /<template v-if="receipt\.routing">/);
  // "Ask instead" names only agents this app can stop; an agent that runs elsewhere keeps the message.
  assert.match(popover, /const replaceable = computed\(\(\) => agents\.value\.filter\(\(agent\) => agent\.activationReason === ROUTED_REASON\s*&& \["working", "waiting"\]\.includes\(receiptRowKind\(agent\.state\)\) && mySupervisedKeys\.value\.has\(agent\.agentKey\)\)\);/);
  assert.match(popover, /const askWord = computed\(\(\) => replaceable\.value\.length \? "Ask instead" : "Ask"\);/);
  // The server cannot stop a turn: the app that runs the replaced agent does.
  assert.match(shell, /@stop-replaced-agents="stopReplacedAgents"/);
  assert.match(delivery, /\.\.\.useReplacedAgentTurns\(\{[\s\S]*?stopTurn: replacedTurnStop\(context as typeof app & RoomShellContextOf<"inputs" \| "useRoomShellState">\),[^\n]*\s*\}\),/);
});

test("receipts load in batches, refresh on the live Message info event, and reset per room", () => {
  assert.match(store, /const BATCH_LIMIT = 100;/);
  assert.match(store, /getMessageReceipts!\(room, ids\)/);
  assert.match(session, /event\.resource === "message_info"\) invalidateRoomMessageReceipts\(event\.roomIdentifier\)/);
  assert.match(session, /if \(event\.type === "open"\) \{[^}]*invalidateRoomMessageReceipts\(event\.roomIdentifier\)/);
});

test("the mark and the popover controls keep 44px targets", () => {
  assert.match(styles, /\.room-receipt-mark::before \{ content: ""; position: absolute; inset: -11px -3px; \}/);
  assert.match(styles, /\.room-receipt-ask::before \{ content: ""; position: absolute; inset: -8px -4px; \}/);
  assert.match(styles, /\.room-receipt-no-reads, \.room-receipt-readers \{[^}]*min-height: 44px/);
  assert.match(styles, /\.room-receipt-copy \{[^}]*width: 44px; height: 44px/);
});

test("the popover grows out of its mark, is a labelled dialog, and closes with Escape back to the mark", () => {
  assert.match(popover, /role="dialog"\s+aria-labelledby="room-receipt-title"/);
  assert.match(popover, /transformOrigin: `\$\{Math\.round\(rect\.left \+ rect\.width \/ 2 - left\)\}px \$\{below \? "0" : "100%"\}`/);
  assert.match(popover, /@keydown\.esc\.stop\.prevent="close\(true\)"/);
  assert.match(popover, /if \(restoreFocus\) mark\?\.focus\(\{ preventScroll: true \}\)/);
  assert.match(mark, /:aria-label="`Show message info\. \$\{summary!\.title\}`"/);
});

test("people's reads appear before agent activity, with unread messages shown as text", () => {
  assert.match(popover, /class="room-receipt-reading"[\s\S]*?<p v-else class="room-receipt-no-reads"[\s\S]*?class="room-receipt-activity"/);
  assert.match(popover, /v-show="readersOpen && receipt.readers.length" id="room-receipt-readers"/);
});

test("motion is short, queued agents do not animate, and reduced motion keeps a cross-fade", () => {
  assert.match(styles, /transition: opacity 180ms cubic-bezier\(0\.23, 1, 0\.32, 1\), transform 180ms/);
  assert.match(mark, /<span v-if="summary!\.tone === 'active'" class="room-receipt-dots"/);
  assert.match(mark, /<Clock3 v-else-if="summary!\.tone === 'waiting'"/);
  assert.match(styles, /@media \(prefers-reduced-motion: reduce\) \{\s*\.room-receipt-popover \{ transform: none; transition: opacity 120ms ease; \}/);
  assert.doesNotMatch(styles, /transition: all/);
});

test("no agent and no stored reason shows nothing, never Nobody woken", () => {
  for (const file of [mark, popover]) assert.match(file, /visibleReceipt\(receipts\?\.receiptFor\(/);
});

test("one read at a time, a reset per message namespace, and listeners only while open", () => {
  assert.match(store, /if \(timer \|\| flushing \|\| pending\.size === 0\) return;/);
  assert.match(store, /watch\(\(\) => \[normalizeRoomIdentifier\(roomIdentifier\.value\), namespace\.value\] as const/);
  assert.match(chatView, /useRoomMessageReceipts\(computed\(\(\) => props\.roomIdentifier \?\? ""\), computed\(\(\) => props\.messageNamespace \?\? ""\)\)/);
  assert.match(popover, /listen\(Boolean\(messageId\)\);/);
  assert.match(popover, /\[data-receipt-context="\$\{CSS\.escape\(request\.context\)\}"\]/);
});
