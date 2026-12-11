import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const surface = readFileSync(fileURLToPath(new URL("../src/components/room/MessageInfoSurface.vue", import.meta.url)), "utf8");

test("web Message info lists routing's next choices only when the server sent them", () => {
  // A refusal stays readable when the agent it was about leaves the list.
  assert.match(surface, /<div v-if="infoData\.routing\?\.candidates\.length \|\| askError" class="info-section">/);
  assert.match(surface, /<div v-if="infoData\.routing\?\.candidates\.length" class="agent-list">/);
  assert.match(surface, /\{\{ infoData\.agents_asked\.length > 0 \? 'Routing also considered' : 'Closest matches' \}\}/);
  assert.match(surface, /v-for="candidate in infoData\.routing\.candidates" :key="candidate\.agent_key"/);
});

test("Ask gives the same message to the agent: one reroute request, no new message, then the true state is read again", () => {
  const ask = surface.slice(surface.indexOf("async function askAgent"), surface.indexOf("const copiedMessageId"));
  assert.match(ask, /fetch\(`\$\{roomPath\(roomId\)\}\/messages\/\$\{encodeURIComponent\(messageId\)\}\/reroute`, \{\s*method: 'POST',/);
  // The web cannot stop an agent, so it never takes the message from one.
  assert.match(ask, /body: JSON\.stringify\(\{ agent_key: candidate\.agent_key, replaces: \[\] \}\)/);
  assert.doesNotMatch(ask, /\/messages`/, "no message is sent");
  assert.match(ask, /askError\.value = askRefusal\(body\?\.code\)[\s\S]{0,200}?await fetchInfo\(\)/);
  assert.match(surface, /:disabled="askingAgentKey !== null"/, "one request at a time");
  assert.match(surface, /<p v-if="askError" class="ask-error" role="alert">/);
});

test("the card reads and writes on the room routes the server has: no /api prefix", () => {
  assert.match(surface, /fetch\(`\$\{roomPath\(props\.roomId\)\}\/messages\/\$\{encodeURIComponent\(props\.messageId\)\}\/info`/);
  assert.doesNotMatch(surface, /\/api\/rooms\//, "no server route answers /api/rooms/…/messages/…");
});

test("a replaced agent reads as Replaced, and every refusal has a plain sentence", () => {
  assert.match(surface, /case 'replaced': return 'Replaced'/);
  for (const code of ["already_asked", "agent_unavailable", "not_routed", "not_found"]) {
    assert.match(surface, new RegExp(`case '${code}': return '[A-Z][^']+\\.'`));
  }
});
