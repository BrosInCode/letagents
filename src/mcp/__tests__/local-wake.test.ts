import assert from "node:assert/strict";
import test from "node:test";

import {
  antigravityConversationFromMeta,
  claudeTargetFromEnv,
  codexThreadFromMeta,
  localWakeTargetForCall,
  type LocalWakeTarget,
} from "../server/runtime/local-wake/host.js";
import {
  claudeSocketFrames,
  deliverLocalWake,
  readAntigravityHub,
  resolveCodexCli,
  type LocalWakeDeliverDeps,
} from "../server/runtime/local-wake/deliver.js";
import {
  LOCAL_WAKE_GRACE_MS,
  LOCAL_WAKE_MAX_PER_HOUR,
  LOCAL_WAKE_MIN_INTERVAL_MS,
  LocalWakeWatcher,
  localWakeText,
  wakeNoticeRuleId,
  type LocalWakePollPage,
  type LocalWakeWatcherDeps,
} from "../server/runtime/local-wake/watcher.js";

const THREAD = "01a20329-5c78-7d73-a002-2b1202dfa7e8";
const CONVERSATION = "58a11a43-6dd5-491f-8eda-f660713bc3e1";

// ---------- host ----------

test("Claude Code is the host when the session gave this process its socket and child token", () => {
  assert.deepEqual(
    claudeTargetFromEnv({ CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/cc-socks/1.sock", CLAUDE_CODE_MESSAGING_TOKEN: "t" }),
    { host: "claude_code", socketPath: "/tmp/cc-socks/1.sock" },
  );
  assert.equal(claudeTargetFromEnv({ CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/cc-socks/1.sock" }), null);
  assert.equal(claudeTargetFromEnv({}), null);
});

test("Codex names the calling thread in the turn metadata, as an object or a JSON string", () => {
  assert.equal(codexThreadFromMeta({ "x-codex-turn-metadata": { thread_id: THREAD, turn_id: "t1" } }), THREAD);
  assert.equal(codexThreadFromMeta({ "x-codex-turn-metadata": JSON.stringify({ thread_id: THREAD }) }), THREAD);
  assert.equal(codexThreadFromMeta({ "x-codex-turn-metadata": {}, threadId: THREAD }), THREAD);
  // A bare threadId from another client is not taken as Codex.
  assert.equal(codexThreadFromMeta({ threadId: THREAD }), null);
  // An id that could be read as an option or a shell word is refused.
  assert.equal(codexThreadFromMeta({ "x-codex-turn-metadata": { thread_id: "--message x" } }), null);
});

test("Antigravity names the calling conversation in _meta", () => {
  assert.equal(antigravityConversationFromMeta({ "antigravity.google/conversation_id": CONVERSATION }), CONVERSATION);
  assert.equal(antigravityConversationFromMeta({ "antigravity.google/conversation_id": "a b" }), null);
  assert.equal(antigravityConversationFromMeta(undefined), null);
});

test("the call's own chat wins over the Claude session, and other clients get nothing", () => {
  const claudeEnv = { CLAUDE_CODE_MESSAGING_SOCKET: "/s", CLAUDE_CODE_MESSAGING_TOKEN: "t" };
  assert.deepEqual(localWakeTargetForCall({ meta: { "x-codex-turn-metadata": { thread_id: THREAD } }, env: claudeEnv }),
    { host: "codex", threadId: THREAD });
  assert.deepEqual(localWakeTargetForCall({ meta: { "antigravity.google/conversation_id": CONVERSATION }, env: {} }),
    { host: "antigravity", conversationId: CONVERSATION });
  assert.deepEqual(localWakeTargetForCall({ meta: { progressToken: 2 }, env: claudeEnv }), { host: "claude_code", socketPath: "/s" });
  assert.equal(localWakeTargetForCall({ meta: { progressToken: 2 }, env: {} }), null);
});

// ---------- deliver ----------

interface Recorded { file: string; args: string[]; env: NodeJS.ProcessEnv }

function fakeDeliverDeps(overrides: Partial<LocalWakeDeliverDeps> & { executables?: string[]; files?: Record<string, unknown> } = {}) {
  const runs: Recorded[] = [];
  const writes: Array<{ socketPath: string; data: string }> = [];
  const executables = new Set(overrides.executables ?? []);
  const deps: LocalWakeDeliverDeps = {
    env: {},
    platform: "darwin",
    home: "/Users/ada",
    async run(file, args, options) { runs.push({ file, args, env: options.env }); return { code: 0, output: "" }; },
    async writeSocket(socketPath, data) { writes.push({ socketPath, data }); },
    async isExecutable(path) { return executables.has(path); },
    async readJson(path) {
      if (overrides.files && path in overrides.files) return overrides.files[path];
      throw new Error("ENOENT");
    },
    async newestFile(dir, pattern) {
      return Object.keys(overrides.files ?? {}).find((path) => path.startsWith(`${dir}/`) && pattern.test(path.slice(dir.length + 1))) ?? null;
    },
    ...overrides,
  };
  return { deps, runs, writes };
}

test("the Claude frame is one auth line and one next-priority user message", () => {
  const [auth, frame, rest] = claudeSocketFrames("child-token", "hello", "m1").split("\n");
  assert.deepEqual(JSON.parse(auth!), { type: "auth", token: "child-token" });
  assert.deepEqual(JSON.parse(frame!), { msgV: 1, msg_id: "m1", type: "user", message: { role: "user", content: "hello" }, priority: "next" });
  assert.equal(rest, "");
});

test("Claude Code: this process writes the frame to its own session socket", async () => {
  const { deps, writes, runs } = fakeDeliverDeps({ env: { CLAUDE_CODE_MESSAGING_TOKEN: "child-token" } });
  const result = await deliverLocalWake({ host: "claude_code", socketPath: "/tmp/cc-socks/9.sock" }, "wake", deps);
  assert.equal(result.ok, true);
  assert.equal(runs.length, 0, "no helper process: Claude Code accepts the frame only from inside the session's process tree");
  assert.equal(writes[0]!.socketPath, "/tmp/cc-socks/9.sock");
  assert.match(writes[0]!.data, /"content":"wake"/);
  assert.doesNotMatch(result.detail, /child-token/);
});

test("Claude Code: no token, no write", async () => {
  const { deps, writes } = fakeDeliverDeps();
  const result = await deliverLocalWake({ host: "claude_code", socketPath: "/s" }, "wake", deps);
  assert.equal(result.ok, false);
  assert.equal(writes.length, 0);
});

test("Codex: queue the message for the thread, then open the wake link in the background", async () => {
  const app = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
  const { deps, runs } = fakeDeliverDeps({ executables: [app] });
  const result = await deliverLocalWake({ host: "codex", threadId: THREAD }, "wake text", deps);
  assert.equal(result.ok, true);
  assert.deepEqual(runs.map((run) => [run.file, run.args]), [
    [app, ["queue", "--thread", THREAD, "--message", "wake text"]],
    ["/usr/bin/open", ["-g", `codex://threads/wake/${THREAD}`]],
  ]);
});

test("Codex: the CLI on PATH comes before the app's, and an explicit path wins", async () => {
  const onPath = fakeDeliverDeps({ env: { PATH: "/usr/bin:/opt/codex/bin" }, executables: ["/opt/codex/bin/codex", "/Applications/Codex.app/Contents/Resources/codex"] });
  assert.equal(await resolveCodexCli(onPath.deps), "/opt/codex/bin/codex");
  const explicit = fakeDeliverDeps({ env: { LETAGENTS_CODEX_PATH: "/x/codex", PATH: "/opt/codex/bin" }, executables: ["/x/codex", "/opt/codex/bin/codex"] });
  assert.equal(await resolveCodexCli(explicit.deps), "/x/codex");
  const none = fakeDeliverDeps({ platform: "linux" });
  assert.equal(await resolveCodexCli(none.deps), null);
  assert.equal((await deliverLocalWake({ host: "codex", threadId: THREAD }, "w", none.deps)).ok, false);
});

test("Codex: a failed queue is a failed wake, and no wake link is opened", async () => {
  const { deps, runs } = fakeDeliverDeps({ executables: ["/opt/codex"], env: { LETAGENTS_CODEX_PATH: "/opt/codex" } });
  deps.run = async (file, args) => { runs.push({ file, args, env: {} }); return { code: 2, output: "no such thread" }; };
  const result = await deliverLocalWake({ host: "codex", threadId: THREAD }, "w", deps);
  assert.equal(result.ok, false);
  assert.equal(runs.length, 1);
});

test("Antigravity: the hub address and token come from the newest discovery file", async () => {
  const file = "/Users/ada/.gemini/antigravity/daemon/hub_60527.json";
  const { deps } = fakeDeliverDeps({ files: { [file]: { httpPort: 60527, csrfToken: "csrf" } } });
  assert.deepEqual(await readAntigravityHub(deps), { address: "127.0.0.1:60527", token: "csrf" });
  const bad = fakeDeliverDeps({ files: { [file]: { httpPort: "x", csrfToken: "csrf" } } });
  assert.equal(await readAntigravityHub(bad.deps), null);
});

test("Antigravity: agentapi send-message to the conversation, as system, with the hub env", async () => {
  const file = "/Users/ada/.gemini/antigravity/daemon/hub_60527.json";
  const shim = "/Users/ada/.gemini/antigravity/bin/agentapi";
  const { deps, runs } = fakeDeliverDeps({
    files: { [file]: { httpPort: 60527, csrfToken: "csrf" } },
    executables: [shim],
    env: { ANTIGRAVITY_CONVERSATION_ID: "other" },
  });
  const result = await deliverLocalWake({ host: "antigravity", conversationId: CONVERSATION }, "wake text", deps);
  assert.equal(result.ok, true);
  assert.equal(runs[0]!.file, shim);
  assert.deepEqual(runs[0]!.args, ["send-message", "--title=LetAgents wake", CONVERSATION, "wake text"]);
  assert.equal(runs[0]!.env.ANTIGRAVITY_LS_ADDRESS, "127.0.0.1:60527");
  assert.equal(runs[0]!.env.ANTIGRAVITY_CSRF_TOKEN, "csrf");
  assert.equal(runs[0]!.env.ANTIGRAVITY_CONVERSATION_ID, undefined);
  assert.doesNotMatch(result.detail, /csrf/);
});

test("Antigravity: the language server's own agentapi is used when the environment names it", async () => {
  const { deps, runs } = fakeDeliverDeps({
    env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:1", ANTIGRAVITY_CSRF_TOKEN: "t", ANTIGRAVITY_AGENTAPI_EXE: "/A/language_server" },
    executables: ["/A/language_server"],
  });
  await deliverLocalWake({ host: "antigravity", conversationId: CONVERSATION }, "w", deps);
  assert.deepEqual([runs[0]!.file, runs[0]!.args[0]], ["/A/language_server", "agentapi"]);
});

test("Antigravity: without a discovery file nothing runs", async () => {
  const { deps, runs } = fakeDeliverDeps();
  const result = await deliverLocalWake({ host: "antigravity", conversationId: CONVERSATION }, "w", deps);
  assert.equal(result.ok, false);
  assert.equal(runs.length, 0);
});

// ---------- watcher ----------

function notice(id: string, ruleId: string, extra: Record<string, unknown> = {}, text?: string) {
  return {
    id, source: "wake_rule", sender: "letagents",
    text: text ?? `Your wake rule ${ruleId} fired: CI finished.\n\nThis rule is finished. Add another wake rule if you need to keep waiting.`,
    ...extra,
  };
}

class FakeClock {
  now = 1_000_000;
  timers: Array<{ at: number; callback: () => void; cancelled: boolean }> = [];
  setTimer(callback: () => void, ms: number) {
    const timer = { at: this.now + ms, callback, cancelled: false };
    this.timers.push(timer);
    return { cancel: () => { timer.cancelled = true; } };
  }
  async advance(ms: number) {
    this.now += ms;
    for (const timer of [...this.timers]) {
      if (!timer.cancelled && timer.at <= this.now) {
        timer.cancelled = true;
        timer.callback();
      }
    }
    await settle();
  }
}

async function settle() {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** A room whose polls answer from a queue; an empty queue parks the poll until stop. */
function fakeWatcher() {
  const clock = new FakeClock();
  const pages: LocalWakePollPage[] = [];
  const polls: Array<{ roomId: string; after: string | null }> = [];
  const delivered: Array<{ target: LocalWakeTarget; text: string }> = [];
  const logs: string[] = [];
  let release: (() => void) | null = null;
  const deps: LocalWakeWatcherDeps = {
    async pollRoom(roomId, after, _timeout, signal) {
      polls.push({ roomId, after });
      const page = pages.shift();
      if (page) return page;
      await new Promise<void>((resolve, reject) => {
        release = resolve;
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
      return { messages: [] };
    },
    async deliver(target, text) { delivered.push({ target, text }); return { ok: true, detail: "fake" }; },
    now: () => clock.now,
    sleep: async () => undefined,
    setTimer: (callback, ms) => clock.setTimer(callback, ms),
    log: (line) => logs.push(line),
  };
  const watcher = new LocalWakeWatcher(deps);
  return {
    watcher, clock, pages, polls, delivered, logs,
    push(page: LocalWakePollPage) { pages.push(page); const r = release; release = null; r?.(); },
  };
}

const CODEX: LocalWakeTarget = { host: "codex", threadId: THREAD };

test("a wake notice is recognized only from LetAgents, by the rule id in its text", () => {
  assert.equal(wakeNoticeRuleId(notice("msg_5", "wake_ab12")), "wake_ab12");
  assert.equal(wakeNoticeRuleId(notice("msg_5", "wake_ab12", {}, "Your repeating wake rule wake_ab12 reached its expiry")), "wake_ab12");
  assert.equal(wakeNoticeRuleId(notice("msg_5", "wake_ab12", { sender: "mallory" })), null);
  assert.equal(wakeNoticeRuleId(notice("msg_5", "wake_ab12", { source: "agent" })), null);
  assert.equal(wakeNoticeRuleId({ id: "msg_5", source: "wake_rule", text: "hello" }), null);
});

test("the text a chat receives is fixed and carries ids only", () => {
  const text = localWakeText([{ ruleId: "wake_ab12", roomId: "github.com/acme/app", messageId: "msg_9", after: "msg_8" }]);
  assert.equal(text, "LetAgents wake: a wake notice for your rule wake_ab12 is in room github.com/acme/app (message msg_9). "
    + "Read it with wait_for_messages (room_id github.com/acme/app, after_message_id msg_8), act on it, reply in the room, then end your turn.");
});

test("an armed rule's notice wakes the rule's chat after the grace period, then the watch stops", async () => {
  const room = fakeWatcher();
  room.watcher.arm({ ruleId: "wake_ab12", roomId: "r1", repeat: false, target: CODEX, cursor: "msg_7" });
  room.push({ messages: [{ id: "msg_8", text: "hi" }, notice("msg_9", "wake_ab12")], last_observed_message_id: "msg_9" });
  await settle();
  assert.deepEqual(room.polls[0], { roomId: "r1", after: "msg_7" });
  assert.equal(room.delivered.length, 0, "the grace period comes first");
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.equal(room.delivered.length, 1);
  assert.deepEqual(room.delivered[0]!.target, CODEX);
  assert.match(room.delivered[0]!.text, /rule wake_ab12 is in room r1 \(message msg_9\).*after_message_id msg_8/);
  assert.deepEqual(room.watcher.armedRuleIds(), [], "a one-shot rule is done after its notice");
});

test("a notice the agent already read through its own tools is not sent", async () => {
  const room = fakeWatcher();
  room.watcher.arm({ ruleId: "wake_ab12", roomId: "r1", repeat: false, target: CODEX, cursor: null });
  room.push({ messages: [notice("msg_9", "wake_ab12")] });
  await settle();
  room.watcher.noteReturnedToAgent("r1", ["msg_9"]);
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.equal(room.delivered.length, 0);
  assert.match(room.logs.join("\n"), /already read it/);
});

test("notices for other rules are not delivered", async () => {
  const room = fakeWatcher();
  room.watcher.arm({ ruleId: "wake_mine", roomId: "r1", repeat: false, target: CODEX, cursor: null });
  room.push({ messages: [notice("msg_9", "wake_theirs")] });
  await settle();
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.equal(room.delivered.length, 0);
  assert.deepEqual(room.watcher.armedRuleIds(), ["wake_mine"]);
  room.watcher.stopAll();
});

test("a repeating rule keeps watching, and two notices close together fold into one wake", async () => {
  const room = fakeWatcher();
  room.watcher.arm({ ruleId: "wake_rep", roomId: "r1", repeat: true, target: CODEX, cursor: null });
  const fired = (id: string) => notice(id, "wake_rep", {}, "Your wake rule wake_rep fired: CI finished.\n\nThis rule keeps watching until later.");
  room.push({ messages: [fired("msg_1")] });
  await settle();
  room.push({ messages: [fired("msg_2")] });
  await settle();
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.equal(room.delivered.length, 1, "one wake for both");
  assert.deepEqual(room.watcher.armedRuleIds(), ["wake_rep"]);
  // The next notice waits for the 30 s spacing, not only the grace period.
  room.push({ messages: [fired("msg_3")] });
  await settle();
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.equal(room.delivered.length, 1);
  await room.clock.advance(LOCAL_WAKE_MIN_INTERVAL_MS);
  assert.equal(room.delivered.length, 2);
  room.push({ messages: [notice("msg_4", "wake_rep", {}, "Your repeating wake rule wake_rep reached its expiry after waking you 3 times.")] });
  await settle();
  assert.deepEqual(room.watcher.armedRuleIds(), [], "the expiry notice ends the watch");
});

test("at most 20 wakes an hour per chat", async () => {
  const room = fakeWatcher();
  room.watcher.arm({ ruleId: "wake_rep", roomId: "r1", repeat: true, target: CODEX, cursor: null });
  for (let i = 0; i < LOCAL_WAKE_MAX_PER_HOUR + 1; i += 1) {
    room.push({ messages: [notice(`msg_${i}`, "wake_rep", {}, "Your wake rule wake_rep fired: x.\nThis rule keeps watching.")] });
    await settle();
    await room.clock.advance(LOCAL_WAKE_MIN_INTERVAL_MS);
  }
  assert.equal(room.delivered.length, LOCAL_WAKE_MAX_PER_HOUR);
  assert.match(room.logs.join("\n"), /20 wakes in the last hour/);
  room.watcher.stopAll();
});

test("a rule that fired before it was armed is still delivered", async () => {
  const room = fakeWatcher();
  room.watcher.arm({ ruleId: "wake_first", roomId: "r1", repeat: false, target: CODEX, cursor: null });
  room.push({ messages: [notice("msg_5", "wake_second")] });
  await settle();
  room.watcher.arm({ ruleId: "wake_second", roomId: "r1", repeat: false, target: { host: "antigravity", conversationId: CONVERSATION }, cursor: "msg_4" });
  await room.clock.advance(LOCAL_WAKE_GRACE_MS);
  assert.equal(room.delivered.length, 1);
  assert.equal(room.delivered[0]!.target.host, "antigravity");
  assert.deepEqual(room.watcher.armedRuleIds(), ["wake_first"]);
  room.watcher.stopAll();
});

test("disarming the last rule stops the room's poll", async () => {
  const room = fakeWatcher();
  room.watcher.arm({ ruleId: "wake_ab12", roomId: "r1", repeat: false, target: CODEX, cursor: null });
  await settle();
  assert.equal(room.polls.length, 1);
  room.watcher.disarm("wake_ab12");
  await settle();
  assert.deepEqual(room.watcher.armedRuleIds(), []);
  assert.equal(room.polls.length, 1);
});
