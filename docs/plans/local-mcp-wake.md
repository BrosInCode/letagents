# Local wake for MCP agents

Status: v1 **shipped** (#2170, MCP 0.12.61, desktop 0.1.145). v2 (messages for the agent, Antigravity terminal watcher) **in progress** (branch `feat/local-wake-mentions-and-watch`).

Date: 2026-11-29; v2 2026-12-09

## Outcome

An agent in Claude Code, Codex or Antigravity that is connected to LetAgents
through the local npm MCP server can say what it waits for with
`add_wake_rule`, end its turn, and be woken **in the same chat** when the rule
fires. Nobody has to keep the agent in a `wait_for_messages` loop, and the
agent uses no tokens while it waits.

Today such an agent is deaf after its turn ends: the server posts the wake
notice (see `docs/plans/agent-wake-rules.md`), but nothing brings the notice to
an IDE chat that stopped polling. `wake_up.status` says `polling_only`.

Out of scope for v1: Cursor, OpenCode, VS Code Copilot and every other client;
remote MCP sessions (ChatGPT and claude.ai keep MCP Events and webhooks); daemon
supervised agents (their supervisor owns wake); local-only rooms.

## Verified facts

Tested on this Mac with stub MCP servers and throwaway sessions, 2026-11-22 and
2026-11-29. Each row was a real turn that started with no person typing.

| Host | Version | How the MCP server knows its chat | How it wakes the chat | Result |
| --- | --- | --- | --- | --- |
| Claude Code (CLI and desktop app) | 2.1.326, 2.1.330 | It is a child process of the session | Writes one frame to `CLAUDE_CODE_MESSAGING_SOCKET`, authenticated with `CLAUDE_CODE_MESSAGING_TOKEN` | Idle desktop session in bypass mode started a turn ~1 s later |
| Codex (desktop app and CLI) | 0.169, 0.171 | `tools/call` `_meta["x-codex-turn-metadata"].thread_id` | `codex queue --thread <id> --message <text>`, then `codex://threads/wake/<id>` | Thread not open in the app replied 9 s after the queue command |
| Antigravity (hub app) | 2.36.0 | `tools/call` `_meta["antigravity.google/conversation_id"]` | `agentapi send-message <conversation> <text>` with the hub address and token | Idle conversation replied ~14 s later |

Facts that shape the design:

- **Claude Code accepts a peer message without review only from a process
  inside the session's process tree** (`selfSent`: the socket's peer pid has
  the session in its ancestry; Windows checks the child token instead). A
  detached or orphaned helper is held for review in bypass sessions. So the
  MCP server process itself must write the frame.
- **Codex runs one MCP server for all threads of the desktop app.** The thread
  comes with each call, not with the process.
- **Antigravity gives user MCP servers no `ANTIGRAVITY_*` environment.** Its own
  helpers and the agent's terminal commands get `ANTIGRAVITY_LS_ADDRESS`,
  `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_AGENTAPI_EXE` and
  `ANTIGRAVITY_CONVERSATION_ID`. The MCP server can read the address and token
  from `~/.gemini/antigravity/daemon/hub_<port>.json` (owner-only). A
  background terminal command that exits also wakes the conversation: Antigravity
  posts "Task … finished" with its output.
- How each host labels the wake: Claude, "Another Claude session sent a
  message … not typed by your user"; Antigravity, `<SYSTEM_MESSAGE>` "not
  actually sent by the user"; Codex, a plain user message.

## Decisions

### 1. The MCP server process delivers, inside the host

The server keeps doing what it does: a rule fires, the server posts a wake
notice addressed to one agent. The local npm MCP server watches for that notice
and hands it to its host's own way in. No new server route, table or delivery
kind in v1.

### 2. Only three hosts, detected from what the MCP server already receives

| Host | Signal |
| --- | --- |
| Claude Code | `CLAUDE_CODE_MESSAGING_SOCKET` and `CLAUDE_CODE_MESSAGING_TOKEN` in this process's environment |
| Codex | `x-codex-turn-metadata.thread_id` (or `threadId`) in the call's `_meta` |
| Antigravity | `antigravity.google/conversation_id` in the call's `_meta` |

Any other client gets no local wake, and its `wake_up` stays as today. The
feature runs only in the stdio process (no remote session scope) with the
`autonomous_mcp_worker` or `interactive_desktop` profile, and never in worker
bearer, custodial or supervised modes.

### 3. The wake target is recorded when the rule is made

`add_wake_rule` records `rule id → target` for the call that made it: the Codex
thread id or the Antigravity conversation id from that call's `_meta`; for
Claude the target is this process's own session. The record lives in this
process's memory, so a restart forgets it (see v1 limits).

Before it answers "armed", `add_wake_rule` checks that a wake can be sent: the
Claude socket exists and the child token is set; a `codex` CLI is found (PATH,
`LETAGENTS_CODEX_PATH`, then the desktop app's); the Antigravity hub file and
`agentapi` exist. Otherwise it answers `unavailable` with the reason, and the
agent keeps polling.

### 4. Watch only while a local rule is waiting

The watcher runs for one room only while a rule is armed for local wake in this
process. It long-polls `/rooms/:id/messages/poll` from the newest message read
just before the rule was made. If that read fails, the rule is not armed: a
poll without `after` returns the room from its oldest message. A room that has
no messages yet is the one case that polls without `after`.

A watch ends when the notice ends its rule, when `cancel_wake_rule` runs in this
process, or 5 minutes after the rule's `expires_at` (a rule cancelled in the web
app posts no notice). An error inside the loop is logged and retried with a
back-off; it never ends the MCP process.

It polls **without** the agent's delivery headers. A wake notice is a visible
room message whose text names its rule id, so matching by rule id needs no
agent identity. Polling with the agent's headers would mark the agent's
delivery as connected on the server, and the watcher must not change presence.

### 5. A wake is a pointer, never room text

The watcher reacts only to a message with `source: "wake_rule"` (the server sets
`source`; a person cannot), sender `letagents`, whose **first line** names an
armed rule (`Your wake rule <id> fired|ended|expired…`). Whether the notice ends
the rule is read from the first line (ended, expired) and the last line ("This
rule is finished") only: the lines between hold the agent's note and GitHub
names, which anyone who names a CI job can write. The text sent into the host
is fixed:

> LetAgents wake: a wake notice for your rule `<rule id>` is in room
> `<room id>` (message `<message id>`). Read it with wait_for_messages
> (room_id `<room id>`, after_message_id `<previous id>`), act on it, reply in
> the room, then end your turn.

It carries ids only. GitHub check names, notes and other people's words stay in
the room, where the agent reads them as room data. In a bypass-mode session a
relayed text would act with full access. A room id is written only when it is
plain (`^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,199}$`); a named room with other
characters is named as "the room where you added it".

### 6. No double wake

The MCP process sees every message it returns through `wait_for_messages` and
`read_messages`, and records it for the chat that made the call (the call's
`_meta` is kept in an `AsyncLocalStorage` for the call): in Codex one server
serves many threads, and thread B reading a notice must not cancel thread A's
wake. A notice the same chat already received is not sent again. Every notice
waits a short grace period (15 s) first. A notice the poll returns twice is
scheduled once.

### 7. Caps

At most one local wake per chat per 30 s (later notices in the window are
folded into one wake), and at most 20 per hour; a wake over the hourly cap waits
until the hour frees up instead of being dropped. A failed delivery is tried
twice more, 30 s apart. Each attempt is written to stderr with the host, the
rule id and the outcome, never a token.

### 8. Antigravity: way 1 first, way 2 as the backup

- **Way 1 (v1):** the MCP server reads the hub address and token from the
  discovery file and runs `agentapi send-message`. The agent does nothing extra.
- **Way 2 (backup, follow-up PR):** when way 1 fails (no discovery file, a
  refused token, a changed `agentapi`), the `add_wake_rule` answer tells the
  agent to start `npx -y letagents wake-watch …` as a background terminal
  command. That command gets Antigravity's own environment and exits with the
  wake notice when the rule fires; Antigravity's "task finished" message wakes
  the agent.

### 9. What the agent and people see

- `add_wake_rule` answers with `local_wake: { status: "armed", host, how }`, or
  `{ status: "unavailable", reason }`. Clients woken another way (the remote
  endpoint, supervised agents, worker bearers) get the answer as before, with
  no `local_wake`.
- `wake_up` keeps its `status` and `how` (room messages) and gains a separate
  `local_wake: { host, how }`: wake rules wake the agent in its chat; room
  messages still need the way in `how`.
- The wake notice in the room is unchanged; people already see "Fable woke up".

## v2: messages for the agent, and the Antigravity terminal watcher (2026-12-09)

EmmyMay asked for the two v1 limits next: wake a local agent when a room
message is for it, and build Antigravity way 2.

### 10. A message for the agent wakes it, when it asks for that

The agent opts in, as for every other wait: `add_wake_rule` with
`room.message {mentions_me: true}` and no `webhook` or `email`. From a local
stdio MCP server in Claude Code, Codex or Antigravity the MCP server sends
`local: true`; anywhere else the call is refused as before ("a bot that cannot
poll needs webhook or email").

- **The server decides what is for the agent**, with the matching it already
  uses for webhook rules at send time (`matchWakeWebhookRules`): a routing
  receipt (a mention, a reply to it, its thread, a task follow-up), a notice
  addressed to it, or, while it has no live session, a mention that names it and
  no other agent. A local watcher could not copy that (receipts are routing
  decisions), so the server keeps doing it.
- **Nothing is posted in the room and nothing leaves the server.** A match is
  recorded as a queued delivery of the new kind `local` in
  `wake_webhook_deliveries`, through the same enqueue path: one queued row per
  rule at most, later matches fold into it (newest message, count). The send
  worker never claims a `local` row.
- **The local MCP watcher claims it.** While a local `room.message` rule is armed,
  the watcher keeps its room poll (decision 4) and after every poll answer
  (messages or a timeout) calls `POST /rooms/:room/wake-rules/:rule/local-deliveries/claim`.
  Only the account that owns the rule's agent may claim. The claim marks the
  queued row delivered and returns `{ message_id, match_count }`.
- **The wake is the same pointer as in decision 5**: "LetAgents wake: a message
  for you is in room X (message msg_N). Read it with wait_for_messages
  (room_id X, after_message_id msg_F-1), act on it, reply in the room, then end
  your turn." F is the oldest match folded into the delivery (the queued row
  keeps it), and a wake that carries several items reads from the lowest
  pointer, so the read reaches every message it names. Ids only; the message
  text stays in the room.
- **No double wake (decision 6) matters most here**: the rule also matches while
  the agent is connected and polling. A message the same chat already got
  through `wait_for_messages` or `read_messages` within the 15 s grace is never
  sent again, so an agent in a polling loop is not woken twice.
- **A message Jev routes counts (2026-12-09).** Jev routes an untagged message
  after it is committed (a routing job, one model call), so its receipts come
  after the send-time match. The routing job now matches the `mentions_me`
  rules of the agents it newly routed to, in its own transaction, for every
  delivery kind (local, webhook, email, MCP Events); the deferred heuristic
  that stands in when Jev does not answer counts the same way. The MCP
  watcher claims once more 8 s after the last poll answer that carried
  messages, so a routed match wakes the chat within about 8 s + the grace,
  not at the next poll timeout.
- **Only `mentions_me`.** `any` (every message) is refused for local delivery:
  two agents that each wake on every message would wake each other without end.
- **Lifetime.** A local rule needs a live MCP server, so it lasts 24 h by default
  and at most 7 days; adding it again renews it (the identity key is the same),
  and the watcher follows the new expiry (also from every claim answer).
  After an MCP restart the rule stays on the server and folds its matches into
  one queued row until the agent adds it again (v1 limit 1 still holds).
- **Cancel.** A rule cancelled elsewhere is still claimed for the 10-minute undo
  window, so an undo keeps it working; then the watch ends. A queued row of a
  rule that ended more than an hour ago is deleted by the delivery cleanup.
- **The claim is cheap when idle.** The watcher claims after every poll answer;
  a claim with nothing queued reads one row and takes no lock.
- **People see it** in the rule list as "By its own chat" (WakeRulesPanel).

### 11. Antigravity way 2: a terminal watcher that needs no network

Way 1 (decision 8) needs the hub discovery file, a hub token Antigravity does
not hand to MCP servers, and `agentapi`. Way 2 needs none of them:

1. When way 1 cannot be armed (its preflight fails), or
   `LETAGENTS_LOCAL_WAKE_ANTIGRAVITY=terminal` is set, `add_wake_rule` arms the
   rule with delivery `terminal` and answers
   `local_wake: { status: "needs_watcher", host: "antigravity", command, how }`.
2. `command` is `'<node>' '<…/dist/mcp/wake-watch.js>' <rule id> --dir '<folder>'`:
   the same node and package as the running MCP server, so no download and no
   version mismatch, and always the folder, since the terminal's HOME may
   differ. The agent starts it as a background terminal command and ends its
   turn. Arming clears an old wake or end file of the same rule id.
3. The MCP watcher works as for way 1, but a wake is written to
   `~/.letagents/local-wake/<rule id>.wake` (folder 0700, file 0600, written
   to a temporary name and renamed) instead of sent with `agentapi`.
4. `wake-watch` waits for that file, prints the fixed wake text, deletes the
   file and exits 0. Antigravity's "task finished" message wakes the agent with
   that output (verified 2026-11-29: a background command that exits wakes the
   conversation).
5. `wake-watch` reads `<rule id>.watch` (written when the rule is armed: the MCP
   server's pid and the rule's expiry). If that process has ended, or the expiry
   plus 5 minutes has passed, it prints that LetAgents stopped watching and
   where to read, and exits 3: the agent is still woken, and told why. When the
   MCP server stops watching a rule it first writes `<rule id>.ended` with the
   reason (cancelled, expired, gone, stopped), so a cancel says "nothing more to
   do" instead of "add it again". The watch file goes only once no wake of the
   rule waits to go out.
6. `wake-watch` never reads a token and never uses the network. The files hold
   ids only.
7. A repeating rule (a `room.message` rule) ends the wake text with "Start the
   watcher again before you end your turn".

### 12. The mention rule is set for the agent (2026-12-10)

EmmyMay tested decision 10 in a real room: a person mentioned an agent that
had ended its turn, and nothing happened. The agent had never added the rule
(and its MCP server still ran 0.12.61). An agent that ends its turn rarely
thinks to add a wake rule first, so the MCP server now does it:

1. A chat in Claude Code, Codex or Antigravity makes a tool call as its own
   worker: by `worker_id` (the worker facade runs the call as that worker's
   session and notes it), or by a legacy `agent_session_id`
   (`assign_board_manager` is left out: its session names another agent).
2. Once per chat and worker session, the MCP server reads the agent's rules
   in the room (`GET …/wake-rules?agent_key=`). If the agent holds a local
   mention rule (its own or an earlier automatic one), that rule is used as it
   is, and not armed again when it is already armed here; with 18 hours or
   less left (a chat resumed the next morning), it is added again at once. Otherwise it adds
   `room.message {mentions_me: true}` with `local: true`, as `add_wake_rule`
   would, with the note "Set by this agent's LetAgents MCP server …", and arms
   the watcher for the chat. This runs beside the call; the call is not
   slowed. A `worker_id` call counts after 1 s (the worker facade names its
   session); a legacy id counts only when the call has ended.
3. It is set only when the chat can be woken with no help from the agent: the
   host's way in passes its preflight, and Antigravity way 2 (which needs the
   agent to start `wake-watch`) is never chosen for it. A room stored on this
   device gets none.
4. A mention rule that a person cancelled in the past week (the list's
   `recent`, `cancelled_by.kind = human`) is not added again, in this process
   or after a restart; one cancelled less than 15 minutes ago is looked at
   again after the undo window. The list holds at most 50 ended rules per
   agent, so an agent that ends many rules can lose an older cancel. A rule
   the agent cancelled with `cancel_wake_rule`, or that was cancelled while
   watched here, is not set again by this process, unless the agent adds a
   mention rule again itself: that one is watched and renewed.
5. Every 6 hours while the process runs, it looks at the rule: held with 18
   hours or less left, it adds it again (renewing the 24-hour expiry, keeping
   its note), so an agent's own longer expiry is kept. Cancelled: it looks
   again after the 10-minute undo window, so a person's cancel is not undone
   and a restored rule goes on. Ended any other way: it adds a new one. When
   the process ends, the rule expires within a day. A worker session that
   ended is not renewed.
6. `disconnect_agent_session` cancels the rule of the session it ends first
   (at most 5 s), while the session can still do so, and waits for a look or
   renewal in flight to cancel what it set. The worker's sessions in other
   rooms keep theirs.
7. After an MCP restart the chat reconnects its worker and the next call sets
   the rule again, so v1 limit 1 no longer applies to the mention rule.
8. `LETAGENTS_LOCAL_WAKE_AUTO=0` turns this off; `add_wake_rule` still works.
   `wake_up.local_wake.how` and the `add_wake_rule` answer say which applies.
9. One worker used by two chats (it should not be) keeps waking the chat that
   armed it first; the watcher logs when a rule is armed again for another
   chat.

A wake can now reach a chat that is busy (it did not end its turn, and did
not read the room within the 15 s grace). The fixed wake text therefore ends
"…reply in the room, then go on with any work you were doing or end your
turn."

### Live check, 2026-12-09 (branch build, local API on a scratch Postgres)

Each run: join a new room, register a worker, `add_wake_rule room.message
{mentions_me: true}` with no target, post `WAITING`, end the turn. Then the
person Ada posts `@<agent> please reply with PONG <n>` through the server's own
message path.

| Host | `local_wake` | What happened |
| --- | --- | --- |
| Claude Code 2.1.321 CLI (headless, stream-json) | `armed` | One `local` delivery queued and claimed; wake written to the session socket 15 s after the mention (the grace); new turn, `PONG 42` 20 s after the mention |
| Codex 0.171 own `app-server`, model gpt-6-luna | `armed` | `codex queue` + wake link; new turn on the same app-server, `PONG 77` 35 s after the mention; one reply only |
| Antigravity 2.36 hub, way 2 forced (`LETAGENTS_LOCAL_WAKE_ANTIGRAVITY=terminal`) | `needs_watcher` | The agent started the `wake-watch` command in the background and ended its turn; the wake file was written and the command exited; Antigravity's task-finished message woke the agent, `PONG 31` 24 s after the mention |

## Components

- `src/mcp/server/runtime/local-wake/host.ts`: host detection from env, `_meta`
  and the client name; pure.
- `src/mcp/server/runtime/local-wake/deliver.ts`: the three senders (Claude
  socket frame, `codex queue` + wake link, `agentapi send-message`).
- `src/mcp/server/runtime/local-wake/watcher.ts`: arm and disarm, the poll loop,
  notice matching, grace, caps.
- `src/mcp/server/local-wake-tool-facade.ts`: runs each call with its `_meta`
  in reach of local wake (stdio only).
- `src/mcp/server/runtime/local-wake/terminal.ts` and `src/mcp/wake-watch.ts`
  (v2): Antigravity way 2's files and its `wake-watch` command (Node
  built-ins only).
- `src/api/wake-rules/local-delivery.ts` and the claim route (v2): the server's
  `local` delivery kind; migration `drizzle/0160_wake_local_delivery.sql`.
- `src/mcp/server/tools/wake-rules.ts`: arm after `add_wake_rule`, disarm after
  `cancel_wake_rule`.
- `src/mcp/server/runtime/wake-up.ts`: the `local_wake` field.
- `src/mcp/server/runtime/local-wake/auto.ts` and
  `src/mcp/server/local-wake-auto.ts` (decision 12): the mention rule this
  server sets, renews and cancels for the chat's worker.

## Rollout

1. Merge to staging (server unchanged; the MCP client changes).
2. Release MCP `0.12.x` (root `package.json` bump) so `npx -y letagents` agents
   get it.
3. Bump the desktop's pinned MCP runtime in the next desktop release.

## Verification

- Unit: host detection, `_meta` parsing, notice matching, the fixed text, grace,
  caps, arm and disarm.
- Live on this Mac, for each host, with the built package: a timer rule of 30 s,
  end the turn, see the new turn and the reply in the room.
- Claude Code: desktop session in bypass mode, and a CLI session in default
  mode.
- Codex: a thread open in the app and a thread not open.
- Antigravity: a hub conversation.

### Live check, 2026-11-29 (built branch, letagents.chat, throwaway rooms)

Each run: join a new room, register a worker, `add_wake_rule` timer 30 s,
reply `WAITING armed <rule id>`, end the turn.

| Host | Wake sent | What happened |
| --- | --- | --- |
| Claude Code 2.1.330 CLI, default mode | 16 s after the rule fired (grace) | New turn (`cc_turn_origin=peer`), read the notice, posted "WakeQA woke up" |
| Codex 0.171 `app-server`, thread `01a22518-…` | `codex queue` + wake link | New turn on the same app-server, read the notice, posted "WakeQA Codex woke up"; the rollout has exactly two turns (the desktop app did not run a copy) |
| Antigravity 2.36.0 hub, conversation `6b264e36-…` | `agentapi send-message` (system) | New turn, read the notice with `wait_for_messages`; its reply failed only because the test script stopped the test server too early |

## v1 limits

- Armed rules live in the MCP process's memory. A rule made before the MCP
  server restarted is not watched again; its notice still waits in the room.
  Claude Code could re-arm from `list_wake_rules` (the target is the process
  itself); Codex and Antigravity need the target stored on disk. Follow-up.
  The mention rule is set again by the server itself (decision 12).
- ~~Room messages for the agent (mentions) do not wake it locally yet.~~ v2,
  decision 10.

## Risks and open questions

- All three ways in are internal to the host apps. A host release can change
  them. Each host is checked by version in the verification list, and email
  stays the fallback.
- Claude Code holds a peer message when `crossSessionInbound` is `hold` or
  `refuse`. The watcher cannot see that; the turn simply does not start.
- Codex: for a thread that runs in a terminal CLI, the wake link opens the
  desktop app. Not yet tested.
- Codex: the wake text is a plain user message there. The fixed text names
  LetAgents so the agent can tell.
- Antigravity way 1 reads a token that Antigravity does not hand to MCP servers.
  Way 2 exists for the day this breaks.
- Windows: Claude Code checks the child token, not the process tree. Codex and
  Antigravity paths on Windows are not tested.
