import { clearDesktopMessageOutbox, desktopMessageOutbox, retryDesktopOutgoingMessage } from "../src/domain/message-outbox";
import assert from "node:assert/strict";
import { clearDesktopMessageDrafts, setDesktopMessageDraftAccount, useDesktopMessageDraft } from "../src/domain/desktop-message-drafts";
import { describe, it } from "node:test";
import { nextTick, ref } from "vue";

import type {
  DesktopReasoningSession,
  DesktopRoomInfo,
  DesktopRoomMessage,
} from "../../electron/ipc-types";
import {
  compareRoomMessages,
  encodeRoomPathIdentifier,
  isHiddenChatMessage,
  mergeRoomMessages,
} from "../src/components/desktop/content/room-shell/messages";
import {
  buildLetAgentsFocusRoomUrl,
  buildLetAgentsRoomCopyValue,
  buildLetAgentsRoomUrl,
  resolveSameRoomMessageReference,
} from "../src/domain/room-urls";
import {
  isLocalGitRoom,
  roomSupportsGitHubIntegration,
} from "../src/domain/git-rooms";
import {
  readGitHubEventsVisible,
  readNotificationPermission,
  readNotificationsEnabled,
  readSoundEnabled,
  rememberGitHubEventsVisible,
} from "../src/components/desktop/content/room-shell/preferences";
import {
  buildAgentFallbackReasoningSession,
  inferAgentFallbackStatus,
  latestMessageForAgent,
  sanitizeFallbackId,
  stripStatusPrefix,
} from "../src/components/desktop/content/room-shell/reasoningFallback";
import {
  oldestRoomHistoryCursor,
  useDesktopRoomMessages,
} from "../src/components/desktop/content/room-shell/useDesktopRoomMessages";
import { isThreadReplyMessage } from "../src/components/desktop/content/room-shell/threading";
import { latestReasoningSessionForTarget } from "../src/domain/reasoning";

describe("desktop room shell helpers", () => {
  it("merges visible messages, removes shell-only status noise, and preserves path room ids", () => {
    const merged = mergeRoomMessages(
      [
        roomMessage({ id: "msg_10", text: "old ten" }),
        roomMessage({ id: "msg_2", text: "two" }),
        roomMessage({ id: "status", source: "agent", text: "[status] working" }),
        roomMessage({ id: "empty-auto", agentPromptKind: "auto", text: "" }),
      ],
      [
        roomMessage({ id: "msg_10", text: "new ten" }),
        roomMessage({ id: "local_1", text: "local" }),
      ],
    );

    assert.deepEqual(merged.map((message) => [message.id, message.text]), [
      ["msg_2", "two"],
      ["msg_10", "new ten"],
      ["local_1", "local"],
    ]);
    assert.equal(isHiddenChatMessage(roomMessage({ id: "status", source: "agent", text: "[status] working" })), true);
    assert.equal(isHiddenChatMessage(roomMessage({ id: "visible-agent", source: "agent", text: "working" })), false);
    assert.equal(encodeRoomPathIdentifier("github.com/BrosInCode/let agents"), "github.com/BrosInCode/let%20agents");
  });

  it("builds LetAgents URLs for repo-looking and focus room identifiers", () => {
    assert.equal(
      buildLetAgentsRoomUrl("github.com/brosincode/letagents"),
      "https://letagents.chat/in/github.com/brosincode/letagents",
    );
    assert.equal(
      buildLetAgentsFocusRoomUrl({
        roomIdentifier: "focus_16",
        parentRoomId: "github.com/brosincode/letagents",
        focusKey: "task_42",
      }),
      "https://letagents.chat/in/github.com/brosincode/letagents/focus/task_42",
    );
    assert.equal(
      buildLetAgentsFocusRoomUrl({ roomIdentifier: "focus_16" }),
      "https://letagents.chat/in/focus_16",
    );
    assert.equal(
      buildLetAgentsRoomCopyValue("local_389d653e-18ce-4f69-9dc0-79d6e81ba30f"),
      "local_389d653e-18ce-4f69-9dc0-79d6e81ba30f",
    );
    assert.equal(
      buildLetAgentsRoomCopyValue("git-room:local:1234567890abcdef:branch:ZmVhdHVyZQ"),
      "git-room:local:1234567890abcdef:branch:ZmVhdHVyZQ",
    );
    assert.equal(
      buildLetAgentsFocusRoomUrl({
        roomIdentifier: "focus_local",
        parentRoomId: "local_389d653e-18ce-4f69-9dc0-79d6e81ba30f",
        focusKey: "task_42",
      }),
      "focus_local",
    );
  });

  it("limits GitHub integration affordances to provider-backed Git rooms", () => {
    assert.equal(roomSupportsGitHubIntegration(roomInfo()), true);
    assert.equal(
      roomSupportsGitHubIntegration(roomInfo({
        identifier: "local-folder",
        name: "local-folder",
        displayName: "Local folder",
        gitRoom: null,
      })),
      false,
    );
    const localGitRoom = roomInfo({
      identifier: "git-room:local:1234567890abcdef:branch:ZmVhdHVyZQ",
      name: "FBRF",
      displayName: "FBRF",
      gitRoom: {
        provider: "git",
        host: "local",
        repository: {
          id: "local:1234567890abcdef",
          fullName: "FBRF",
          owner: "local",
          name: "FBRF",
        },
        ref: {
          type: "branch",
          name: "feature/player-3d-presentation",
          defaultBranch: "main",
          baseRef: "main",
          headRef: "feature/player-3d-presentation",
          headRepository: null,
        },
        visibility: "local",
        accessMode: "local",
        isDefault: false,
        source: "local_git",
      },
    });
    assert.equal(isLocalGitRoom(localGitRoom), true);
    assert.equal(roomSupportsGitHubIntegration(localGitRoom), false);
  });

  it("orders numbered server messages by id and uses timestamps for local messages", () => {
    const messages = [
      roomMessage({ id: "local_2", timestamp: "2026-05-28T00:00:01.000Z" }),
      roomMessage({ id: "msg_12", timestamp: "2026-05-28T00:00:03.000Z" }),
      roomMessage({ id: "msg_4", timestamp: "2026-05-28T00:00:02.000Z" }),
      roomMessage({ id: "local_1", timestamp: "2026-05-28T00:00:00.000Z" }),
    ].sort(compareRoomMessages);

    assert.deepEqual(messages.map((message) => message.id), ["local_1", "local_2", "msg_4", "msg_12"]);

    const sameTime = [
      roomMessage({ id: "local_1", timestamp: "2026-05-28T00:00:00.000Z" }),
      roomMessage({ id: "msg_4", timestamp: "2026-05-28T00:00:00.000Z" }),
    ].sort(compareRoomMessages);

    assert.deepEqual(sameTime.map((message) => message.id), ["msg_4", "local_1"]);
  });

  it("uses hidden low-signal check messages as history pagination cursors", () => {
    const messages = [
      roomMessage({
        id: "msg_15",
        sender: "github",
        source: "github",
        text: 'Check "docker" (GitHub Actions) skipped in BrosInCode/letagents https://example.com/check',
        timestamp: "2026-05-28T00:00:15.000Z",
      }),
      roomMessage({
        id: "msg_16",
        sender: "github",
        source: "github",
        text: 'Check "deploy" (GitHub Actions) skipped in BrosInCode/letagents https://example.com/check',
        timestamp: "2026-05-28T00:00:16.000Z",
      }),
    ];

    assert.equal(oldestRoomHistoryCursor(messages), "msg_15");
  });

  it("refreshes thread inbox only for explicit thread replies", () => {
    const quoteReply = roomMessage({
      id: "msg_2",
      threadRootId: "msg_2",
      threadReplyToId: "msg_1",
      replyTo: messageReply("msg_1"),
    });
    const threadReply = roomMessage({
      id: "msg_3",
      threadRootId: "msg_1",
      threadReplyToId: "msg_1",
      replyTo: messageReply("msg_1"),
    });

    assert.equal(isThreadReplyMessage(quoteReply), false);
    assert.equal(isThreadReplyMessage(threadReply), true);
  });

  it("filters GitHub chat event messages when room GitHub events are hidden", () => {
    const githubEventsVisible = ref(true);
    const messages = ref([
      roomMessage({ id: "msg_1", text: "hello" }),
      roomMessage({
        id: "msg_2",
        sender: "github",
        source: "github",
        text: "PR #558 opened in BrosInCode/letagents: Polish desktop focus room manager https://github.com/BrosInCode/letagents/pull/558",
      }),
    ]);
    const { hasFilteredRoomActivity, visibleMessages } = useDesktopRoomMessages({
      room: ref(roomInfo()),
      messages,
      githubEventsVisible,
      playRoomSound: () => undefined,
      onMessageSent: () => undefined,
    });

    assert.deepEqual(visibleMessages.value.map((message) => message.id), ["msg_1", "msg_2"]);
    assert.equal(hasFilteredRoomActivity.value, false);

    githubEventsVisible.value = false;
    assert.deepEqual(visibleMessages.value.map((message) => message.id), ["msg_1"]);
    assert.equal(hasFilteredRoomActivity.value, false);
  });

  it("reports filtered room activity instead of leaking hidden GitHub events into chat", () => {
    const githubEventsVisible = ref(false);
    const messages = ref([
      roomMessage({
        id: "msg_1",
        sender: "github",
        source: "github",
        text: "PR #558 opened in BrosInCode/letagents: Polish desktop focus room manager https://github.com/BrosInCode/letagents/pull/558",
      }),
      roomMessage({
        id: "msg_2",
        sender: "github",
        source: "github",
        text: 'Check "deploy" (GitHub Actions) skipped in BrosInCode/letagents linked to task_174 https://github.com/BrosInCode/letagents/actions/runs/1',
      }),
      roomMessage({ id: "msg_3", source: "agent", text: "[status] pushed follow-up changes" }),
    ]);
    const { hasFilteredRoomActivity, visibleMessages } = useDesktopRoomMessages({
      room: ref(roomInfo()),
      messages,
      githubEventsVisible,
      playRoomSound: () => undefined,
      onMessageSent: () => undefined,
    });

    assert.deepEqual(visibleMessages.value.map((message) => message.id), []);
    assert.equal(hasFilteredRoomActivity.value, true);
  });

  it("keeps routine system notices out of chat while preserving actionable notices and conversation", () => {
    const messages = [
      roomMessage({ id: "msg_10", sender: "letagents", source: null, text: "[status] task_230 moved to accepted: Fix CI" }),
      roomMessage({ id: "msg_11", sender: "letagents", source: null, text: "[status] Focus Room opened: Focus: Modern Daemon" }),
      roomMessage({ id: "msg_12", sender: "letagents", source: "system", text: "[status] Focus Room opened for task_231: Fix CI" }),
      roomMessage({ id: "msg_13", sender: "letagents", source: null,
        text: "[status] Jev linked pull request #2055 to SCRUM-1 as a suggestion. One change waits for a room admin under Board Manager > Requests." }),
      roomMessage({ id: "msg_14", sender: "letagents", source: "system", text: "[status] task_231 is blocked: Fix CI" }),
      roomMessage({ id: "msg_15", sender: "letagents", source: "system",
        text: "[status] Focus Room concluded for task_231. Result: CI passed." }),
      roomMessage({ id: "msg_16", sender: "letagents", source: "browser", text: "[status] Focus Room opened: Focus: Modern Daemon" }),
      roomMessage({ id: "msg_17", sender: "Agent", source: "agent", text: "PR #2055 is ready for review." }),
      roomMessage({ id: "msg_18", sender: "letagents", source: "system", text: "[status] task_232 moved to accepted: See attached report",
        attachments: [{ id: "report", fileName: "report.txt", mimeType: "text/plain", sizeBytes: 20, href: null }] }),
    ];
    const chat = useDesktopRoomMessages({
      room: ref(roomInfo()), messages: ref(messages), githubEventsVisible: ref(true),
      playRoomSound: () => undefined, onMessageSent: () => undefined,
    });

    assert.deepEqual(chat.timelineMessages.value.map(message => message.id), ["msg_14", "msg_15", "msg_16", "msg_17", "msg_18"]);
    assert.equal(chat.roomMessagesForAgentInsight.value.length, messages.length);
  });

  it("loads older conversation when the opening history contains only routine system notices", async () => {
    const notice = (id: string) => roomMessage({ id, sender: "letagents", source: null, text: "[status] Focus Room opened: Focus: Modern Daemon" });
    const cursors: string[] = [];
    await withWindowAsync({
      letagentsDesktop: { room: { async getMessagesBefore(_roomIdentifier: string, cursor: string) {
        cursors.push(cursor);
        return cursor === "msg_20" ? { messages: [notice("msg_10")], hasOlder: true }
          : { messages: [roomMessage({ id: "msg_1", text: "Earlier conversation" })], hasOlder: false };
      } } },
    }, async () => {
      const chat = useDesktopRoomMessages({
        room: ref(roomInfo()), messages: ref([notice("msg_20")]), githubEventsVisible: ref(true),
        playRoomSound: () => undefined, onMessageSent: () => undefined,
      });
      await flushPromises();

      assert.deepEqual(cursors, ["msg_20", "msg_10"]);
      assert.deepEqual(chat.timelineMessages.value.map(message => message.id), ["msg_1"]);
    });
  });

  it("auto-loads older history when the latest page only has filtered activity", async () => {
    const githubEventsVisible = ref(false);
    const messages = ref([
      roomMessage({
        id: "msg_20",
        sender: "github",
        source: "github",
        text: "PR #558 opened in BrosInCode/letagents: Polish desktop focus room manager https://github.com/BrosInCode/letagents/pull/558",
      }),
      roomMessage({ id: "msg_21", source: "agent", text: "[status] pushed follow-up changes" }),
    ]);
    const calls: Array<{ roomIdentifier: string; beforeMessageId: string; limit: number }> = [];

    await withWindowAsync({
      letagentsDesktop: {
        room: {
          async getMessagesBefore(roomIdentifier: string, beforeMessageId: string, limit: number) {
            calls.push({ roomIdentifier, beforeMessageId, limit });
            return {
              messages: [
                roomMessage({
                  id: "msg_1",
                  text: "older human chat",
                  timestamp: "2026-05-27T23:00:00.000Z",
                }),
              ],
              hasOlder: false,
            };
          },
        },
      },
    }, async () => {
      const { hasFilteredRoomActivity, visibleMessages } = useDesktopRoomMessages({
        room: ref(roomInfo()),
        messages,
        githubEventsVisible,
        playRoomSound: () => undefined,
        onMessageSent: () => undefined,
      });

      await flushPromises();

      assert.deepEqual(calls, [{
        roomIdentifier: "github.com/BrosInCode/letagents",
        beforeMessageId: "msg_20",
        limit: 150,
      }]);
      assert.deepEqual(visibleMessages.value.map((message) => message.id), ["msg_1"]);
      assert.equal(hasFilteredRoomActivity.value, false);
    });
  });

  it("keeps failed history available and retries only on an explicit request", async () => {
    let calls = 0;
    await withWindowAsync({ letagentsDesktop: { room: {
      async getMessagesBefore() {
        calls += 1;
        if (calls === 1) throw new Error("offline");
        return { messages: [roomMessage({ id: "msg_1", text: "Earlier instruction" })], hasOlder: false };
      },
    } } }, async () => {
      const state = useDesktopRoomMessages({
        room: ref(roomInfo()),
        messages: ref([roomMessage({ id: "msg_20", sender: "github", source: "github", text: "PR #558 opened in BrosInCode/letagents: Polish desktop focus room manager https://github.com/BrosInCode/letagents/pull/558" })]),
        githubEventsVisible: ref(false), playRoomSound: () => undefined, onMessageSent: () => undefined,
      });
      await flushPromises();
      await nextTick();
      await flushPromises();
      assert.equal(calls, 1, "filtered-history backfill must stop on failure");
      assert.equal(state.hasOlderMessages.value, true);
      assert.match(state.olderMessagesError.value!, /Retry/);
      assert.equal(state.loadingOlderMessages.value, false);
      await state.loadOlderMessages();
      await flushPromises();
      assert.equal(calls, 2);
      assert.equal(state.olderMessagesError.value, null);
      assert.equal(state.hasOlderMessages.value, false);
      assert.ok(state.visibleMessages.value.some(message => message.id === "msg_1"));
    });
  });

  it("stops an explicit reveal on history failure and allows another attempt", async () => {
    let calls = 0;
    await withWindowAsync({ letagentsDesktop: { room: {
      async getMessagesBefore() { calls += 1; throw new Error("offline"); },
    } } }, async () => {
      const state = useDesktopRoomMessages({
        room: ref(roomInfo()), messages: ref([roomMessage({ id: "msg_20", text: "Latest" })]),
        githubEventsVisible: ref(false), playRoomSound: () => undefined, onMessageSent: () => undefined,
      });
      assert.equal(await state.revealMessage("msg_1"), "unavailable");
      assert.equal(calls, 1);
      assert.equal(state.hasOlderMessages.value, true);
      assert.equal(await state.revealMessage("msg_1"), "unavailable");
      assert.equal(calls, 2);
    });
  });

  it("ignores stale history success and failure after leaving and returning to a room", async () => {
    for (const fail of [false, true]) {
      const pending: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
      await withWindowAsync({ letagentsDesktop: { room: {
        getMessagesBefore() { return new Promise((resolve, reject) => pending.push({ resolve, reject })); },
      } } }, async () => {
        const room = ref(roomInfo());
        const state = useDesktopRoomMessages({
          room, messages: ref([roomMessage({ id: "msg_20", text: "Latest" })]),
          githubEventsVisible: ref(false), playRoomSound: () => undefined, onMessageSent: () => undefined,
        });
        const stale = state.loadOlderMessages();
        room.value = { ...roomInfo(), identifier: "other-room" };
        await nextTick();
        room.value = roomInfo();
        await nextTick();
        const current = state.loadOlderMessages();
        if (fail) pending[0].reject(new Error("stale failure"));
        else pending[0].resolve({ messages: [roomMessage({ id: "stale" })], hasOlder: false });
        await stale;
        assert.equal(state.loadingOlderMessages.value, true);
        assert.equal(state.olderMessagesError.value, null);
        assert.equal(state.hasOlderMessages.value, true);
        assert.equal(state.visibleMessages.value.some(message => message.id === "stale"), false);
        pending[1].resolve({ messages: [roomMessage({ id: "current" })], hasOlder: false });
        await current;
        assert.equal(state.loadingOlderMessages.value, false);
        assert.ok(state.visibleMessages.value.some(message => message.id === "current"));
      });
    }
  });

  it("matches reasoning fallback targets and builds pending sessions from latest agent activity", () => {
    const target = {
      actorLabel: "Agent Smith | Codex",
      displayName: "Agent Smith",
      ideLabel: "Codex",
      sender: "agent-smith",
    };
    const oldSession = reasoningSession("reasoning_old", "Agent Smith | Codex", "2026-05-28T01:00:00.000Z");
    const newSession = reasoningSession("reasoning_new", "Agent Smith | Codex", "2026-05-28T02:00:00.000Z");
    const messages = [
      roomMessage({
        id: "msg_1",
        sender: "Human",
        source: "user",
        text: "please review",
        timestamp: "2026-05-28T02:00:00.000Z",
      }),
      roomMessage({
        id: "msg_2",
        sender: "Agent Smith | Codex",
        actorLabel: "Agent Smith | Codex",
        source: "agent",
        text: "[status] reviewing PR #473",
        timestamp: "2026-05-28T03:00:00.000Z",
      }),
    ];
    const fallback = buildAgentFallbackReasoningSession(
      target,
      "github.com/BrosInCode/letagents",
      messages,
    );

    assert.equal(latestReasoningSessionForTarget(target, [oldSession, newSession])?.id, "reasoning_new");
    assert.equal(latestMessageForAgent(target, messages)?.id, "msg_2");
    assert.equal(fallback.status, "reviewing");
    assert.equal(fallback.createdAt, "2026-05-28T03:00:00.000Z");
    assert.equal(fallback.latestPayload?.summary.includes("reviewing PR #473"), true);
    assert.equal(sanitizeFallbackId("Agent Smith | Codex"), "Agent-Smith-Codex");
    assert.equal(stripStatusPrefix("[status] checking integration"), "checking integration");
    assert.equal(inferAgentFallbackStatus("blocked waiting for tests"), "blocked");
  });

  it("matches renamed agents through session and agent keys instead of generated labels", () => {
    const target = {
      actorLabel: null,
      displayName: "MapleRidge",
      ideLabel: "Codex",
      sender: "codex",
      agentKey: "codex/maple-ridge",
      agentSessionId: "session_local_codex",
    };
    const keyedSession = {
      ...reasoningSession("reasoning_keyed", "Different Label", "2026-05-28T02:00:00.000Z"),
      agentKey: "codex/maple-ridge",
    };
    const messages = [
      roomMessage({
        id: "msg_local",
        sender: "Different Label",
        source: "agent",
        text: "[status] building the Codex bridge",
        timestamp: "2026-05-28T03:00:00.000Z",
        agentIdentity: {
          name: "MapleRidge",
          displayName: "MapleRidge",
          ownerLabel: "Local desktop",
          ownerAttribution: "Local desktop's agent",
          ideLabel: "Codex",
          actorLabel: "Different Label",
          agentKey: "codex/maple-ridge",
          agentSessionId: "session_local_codex",
        },
      }),
    ];
    const fallback = buildAgentFallbackReasoningSession(
      target,
      "github.com/BrosInCode/letagents",
      messages,
    );

    assert.equal(latestReasoningSessionForTarget(target, [keyedSession])?.id, "reasoning_keyed");
    assert.equal(latestMessageForAgent(target, messages)?.id, "msg_local");
    assert.equal(fallback.agentKey, "codex/maple-ridge");
    assert.equal(fallback.id, "pending-agent-reasoning:session_local_codex");
    assert.equal(fallback.status, "working");
  });

  it("matches reasoning sessions by agent session id when labels drift", () => {
    const target = {
      actorLabel: null,
      displayName: "CometLively",
      ideLabel: "Codex",
      sender: "CometLively",
      agentKey: null,
      agentSessionId: "session_local_codex",
    };
    const session = {
      ...reasoningSession("reasoning_session", "Old Codex Label", "2026-05-28T02:00:00.000Z"),
      agentSessionId: "session_local_codex",
    };

    assert.equal(latestReasoningSessionForTarget(target, [session])?.id, "reasoning_session");
  });

  it("does not cross-match multiple Codex workers through generic provider keys", () => {
    const target = {
      actorLabel: "MapleRidge",
      displayName: "MapleRidge",
      ideLabel: "Codex",
      sender: "MapleRidge",
      agentKey: "codex",
      agentSessionId: "session_maple",
    };
    const mapleSession = {
      ...reasoningSession("reasoning_maple", "MapleRidge", "2026-05-28T02:00:00.000Z"),
      agentKey: "codex",
    };
    const cedarSession = {
      ...reasoningSession("reasoning_cedar", "CedarVista", "2026-05-28T03:00:00.000Z"),
      agentKey: "codex",
    };
    const messages = [
      roomMessage({
        id: "msg_cedar",
        sender: "CedarVista",
        actorLabel: "CedarVista",
        source: "agent",
        text: "[status] newer but different worker",
        timestamp: "2026-05-28T03:00:00.000Z",
        agentIdentity: {
          name: "CedarVista",
          displayName: "CedarVista",
          ownerLabel: "Local desktop",
          ownerAttribution: "Local desktop's agent",
          ideLabel: "Codex",
          actorLabel: "CedarVista",
          agentKey: "codex",
          agentSessionId: "session_cedar",
        },
      }),
      roomMessage({
        id: "msg_maple",
        sender: "MapleRidge",
        actorLabel: "MapleRidge",
        source: "agent",
        text: "[status] older matching worker",
        timestamp: "2026-05-28T02:00:00.000Z",
        agentIdentity: {
          name: "MapleRidge",
          displayName: "MapleRidge",
          ownerLabel: "Local desktop",
          ownerAttribution: "Local desktop's agent",
          ideLabel: "Codex",
          actorLabel: "MapleRidge",
          agentKey: "codex",
          agentSessionId: "session_maple",
        },
      }),
    ];

    assert.equal(
      latestReasoningSessionForTarget(target, [mapleSession, cedarSession])?.id,
      "reasoning_maple",
    );
    assert.equal(latestMessageForAgent(target, messages)?.id, "msg_maple");
  });
});

describe("desktop room shell preferences", () => {
  it("reads persisted desktop room preferences and defaults", () => {
    withLocalStorage({
      "letagents-desktop:sound": "off",
      "letagents-desktop:notifications": "on",
      "letagents-desktop:github-events-visible": JSON.stringify({
        "github.com/brosincode/letagents": true,
      }),
      "letagents-desktop:github-events-inline-visible": JSON.stringify({
        "github.com/brosincode/letagents": false,
      }),
    }, () => {
      assert.equal(readSoundEnabled(), false);
      assert.equal(readNotificationsEnabled(), true);
      assert.equal(readGitHubEventsVisible("github.com/BrosInCode/letagents"), false);
      assert.equal(readGitHubEventsVisible("github.com/BrosInCode/other"), false);
    });

    withLocalStorage({ "letagents-desktop:notifications": "off" }, () => {
      assert.equal(readNotificationsEnabled(), false);
    });

    // Notifications are on until the person turns them off.
    withLocalStorage({}, () => {
      assert.equal(readSoundEnabled(), true);
      assert.equal(readNotificationsEnabled(), true);
      assert.equal(readGitHubEventsVisible("github.com/BrosInCode/letagents"), false);
    });
  });

  it("persists GitHub events visibility per normalized room", () => {
    const entries: Record<string, string> = {};
    withMutableLocalStorage(entries, () => {
      rememberGitHubEventsVisible("GitHub.com/BrosInCode/LetAgents", false);
      assert.equal(readGitHubEventsVisible("github.com/brosincode/letagents"), false);
      assert.deepEqual(JSON.parse(entries["letagents-desktop:github-events-inline-visible"]), {
        "github.com/brosincode/letagents": false,
      });

      rememberGitHubEventsVisible("github.com/BrosInCode/letagents", true);
      assert.equal(readGitHubEventsVisible("github.com/BrosInCode/letagents"), true);
    });
  });

  it("falls back when storage or notification APIs are unavailable", () => {
    withThrowingLocalStorage(() => {
      assert.equal(readSoundEnabled(), true);
      assert.equal(readNotificationsEnabled(), true);
      assert.equal(readGitHubEventsVisible("github.com/BrosInCode/letagents"), false);
    });

    withNotificationPermission("denied", () => {
      assert.equal(readNotificationPermission(), "denied");
    });
    withNotificationPermission(null, () => {
      assert.equal(readNotificationPermission(), "unsupported");
    });
  });
});

function roomMessage(overrides: Partial<DesktopRoomMessage>): DesktopRoomMessage {
  return {
    id: "msg_1",
    sender: "Emmy",
    text: "hello",
    attachments: [],
    agentPromptKind: null,
    source: "user",
    timestamp: "2026-05-28T00:00:00.000Z",
    actorLabel: null,
    agentIdentity: null,
    threadRootId: overrides.threadRootId || overrides.id || "msg_1",
    threadReplyToId: null,
    thread: null,
    replyTo: null,
    ...overrides,
  };
}

function messageReply(id: string): NonNullable<DesktopRoomMessage["replyTo"]> {
  return {
    id,
    sender: "Emmy",
    text: id,
    source: "user",
    timestamp: "2026-05-28T00:00:00.000Z",
  };
}

function reasoningSession(id: string, actorLabel: string, updatedAt: string): DesktopReasoningSession {
  return {
    id,
    roomId: "room_1",
    actorLabel,
    agentKey: null,
    taskId: null,
    title: null,
    status: "working",
    summary: null,
    latestPayload: null,
    goal: null,
    checking: null,
    hypothesis: null,
    blocker: null,
    nextAction: null,
    milestone: null,
    confidence: null,
    closedAt: null,
    createdAt: "2026-05-28T00:00:00.000Z",
    updatedAt,
  };
}

function roomInfo(overrides: Partial<DesktopRoomInfo> = {}): DesktopRoomInfo {
  return {
    identifier: "github.com/BrosInCode/letagents",
    code: "ROOM",
    name: "github.com/BrosInCode/letagents",
    displayName: "letagents",
    role: "Admin",
    authenticated: true,
    kind: "main",
    parentRoomId: null,
    focusKey: null,
    sourceTaskId: null,
    focusStatus: null,
    focusParentVisibility: null,
    focusActivityScope: null,
    focusGitHubEventRouting: null,
    focusSettings: null,
    focusArchivedAt: null,
    concludedAt: null,
    conclusionSummary: null,
    conclusionDetails: null,
    ...overrides,
  };
}

function withLocalStorage(entries: Record<string, string>, callback: () => void): void {
  withWindow({
    localStorage: {
      getItem(key: string): string | null {
        return entries[key] ?? null;
      },
    },
  }, callback);
}

function withMutableLocalStorage(entries: Record<string, string>, callback: () => void): void {
  withWindow({
    localStorage: {
      getItem(key: string): string | null {
        return entries[key] ?? null;
      },
      setItem(key: string, value: string): void {
        entries[key] = value;
      },
    },
  }, callback);
}

function withThrowingLocalStorage(callback: () => void): void {
  withWindow({
    localStorage: {
      getItem(): string | null {
        throw new Error("storage unavailable");
      },
    },
  }, callback);
}

function withWindow(value: object, callback: () => void): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value,
  });
  try {
    callback();
  } finally {
    restoreGlobalProperty("window", previous);
  }
}

async function withWindowAsync(value: object, callback: () => Promise<void>): Promise<void> {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value,
  });
  try {
    await callback();
  } finally {
    restoreGlobalProperty("window", previous);
  }
}

async function flushPromises(): Promise<void> {
  await nextTick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await nextTick();
}

function withNotificationPermission(permission: NotificationPermission | null, callback: () => void): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "Notification");
  if (permission) {
    Object.defineProperty(globalThis, "Notification", {
      configurable: true,
      value: { permission },
    });
  } else {
    delete (globalThis as { Notification?: unknown }).Notification;
  }
  try {
    callback();
  } finally {
    restoreGlobalProperty("Notification", previous);
  }
}

function restoreGlobalProperty(key: "Notification" | "window", descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) {
    Object.defineProperty(globalThis, key, descriptor);
  } else {
    delete (globalThis as Record<typeof key, unknown>)[key];
  }
}

it("local acceptance clears the composer immediately and keeps uncertain sends across room switches", async () => {
  clearDesktopMessageOutbox();
  let settle: (value: { message: DesktopRoomMessage }) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  await withWindowAsync({ letagentsDesktop: { room: {
    sendMessage: () => new Promise((resolve, fail) => { settle = resolve; reject = fail; }),
  } } }, async () => {
    const room = ref(roomInfo());
    const originalRoom = room.value;
    const completions: boolean[] = [];
    const state = useDesktopRoomMessages({ room, messages: ref([]), githubEventsVisible: ref(true), playRoomSound() {}, onMessageSent() {} });
    const failed = state.sendRoomMessage("draft", null, [{ upload_id: "upload-1" }], null, sent => completions.push(sent));
    assert.equal(state.sendingMessage.value, false);
    assert.deepEqual(completions, [true]);
    assert.equal(state.visibleMessages.value[0]?.outgoing?.status, "pending");
    reject(new Error("Offline")); await failed;
    assert.equal(state.visibleMessages.value[0]?.outgoing?.status, "uncertain");
    const oldSend = state.sendRoomMessage("old room");
    const oldSettle = settle;
    room.value = { ...room.value, identifier: "another-room" }; await nextTick();
    const newSend = state.sendRoomMessage("new room");
    oldSettle({ message: roomMessage({ id: "old", text: "old room" }) }); await oldSend;
    assert.deepEqual(state.visibleMessages.value.map(message => message.text), ["new room"]);
    settle({ message: roomMessage({ id: "new" }) }); await newSend;
    assert.deepEqual(state.visibleMessages.value.map(message => message.id), ["new"]);
    room.value = originalRoom; await nextTick();
    assert.equal(state.visibleMessages.value.length, 2);
    assert.equal(state.visibleMessages.value.some(message => message.outgoing?.status === "uncertain"), true);
  });
  clearDesktopMessageOutbox();
});

for (const streamFirst of [true, false]) {
  it(`outgoing identity converges stream ${streamFirst ? "before" : "after"} HTTP without text matching`, async () => {
    clearDesktopMessageOutbox();
    let finish!: (value: { message: DesktopRoomMessage }) => void;
    let clientId = "";
    let confirmed = 0;
    await withWindowAsync({ letagentsDesktop: { room: {
      sendMessage: (_room: string, _text: string, _reply: unknown, _attachments: unknown, _thread: unknown, id: string) => {
        clientId = id;
        return new Promise(resolve => { finish = resolve; });
      },
    } } }, async () => {
      const messages = ref<DesktopRoomMessage[]>([]);
      const state = useDesktopRoomMessages({ room: ref(roomInfo()), messages, githubEventsVisible: ref(true), playRoomSound() {}, onMessageSent() { confirmed++; } });
      const sending = state.sendRoomMessage("same text", "msg_1", [], "msg_1");
      assert.equal(state.visibleMessages.value[0]?.threadRootId, "msg_1");
      assert.equal(state.timelineMessages.value.length, 0);
      const canonical = roomMessage({ id: "msg_2", text: "same text", clientMessageId: clientId, threadRootId: "msg_1", threadReplyToId: "msg_1" });
      const unrelated = roomMessage({ id: "msg_3", text: "same text" });
      if (streamFirst) { messages.value = [canonical, unrelated]; await nextTick(); }
      finish({ message: canonical }); await sending;
      if (!streamFirst) { messages.value = [canonical, unrelated]; await nextTick(); }
      assert.deepEqual(state.visibleMessages.value.map(message => message.id), ["msg_2", "msg_3"]);
      assert.equal(confirmed, 1);
      assert.equal(desktopMessageOutbox.value.length, 0);
    });
  });
}

it("retry retains exact payload and ID, suppresses concurrent retry, and signout fences late results", async () => {
  clearDesktopMessageOutbox();
  const calls: unknown[][] = [];
  let finish!: (value: { message: DesktopRoomMessage }) => void;
  await withWindowAsync({ letagentsDesktop: { room: {
    sendMessage: (...args: unknown[]) => {
      calls.push(args);
      if (calls.length === 1) return Promise.reject(new Error("Timed out"));
      return new Promise(resolve => { finish = resolve; });
    },
  } } }, async () => {
    let confirmed = 0;
    const state = useDesktopRoomMessages({ room: ref(roomInfo()), messages: ref([]), githubEventsVisible: ref(true), playRoomSound() {}, onMessageSent() { confirmed++; } });
    await state.sendRoomMessage("instruction", "msg_1", [{ upload_id: "attachment" }], "msg_1");
    const id = state.visibleMessages.value[0]!.clientMessageId!;
    const retry = retryDesktopOutgoingMessage(id);
    await retryDesktopOutgoingMessage(id);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], calls[1]);
    clearDesktopMessageOutbox();
    finish({ message: roomMessage({ id: "msg_9" }) }); await retry;
    assert.equal(state.visibleMessages.value.length, 0);
    assert.equal(confirmed, 0);
  });
});

it("a stream-confirmed message stays sent when the pending HTTP request fails", async () => {
  clearDesktopMessageOutbox();
  let fail!: (error: Error) => void;
  let id = "";
  await withWindowAsync({ letagentsDesktop: { room: {
    sendMessage: (...args: unknown[]) => { id = args[5] as string; return new Promise((_resolve, reject) => { fail = reject; }); },
  } } }, async () => {
    const messages = ref<DesktopRoomMessage[]>([]);
    const state = useDesktopRoomMessages({ room: ref(roomInfo()), messages, githubEventsVisible: ref(true), playRoomSound() {}, onMessageSent() {} });
    const sending = state.sendRoomMessage("Hello");
    messages.value = [roomMessage({ id: "msg_1", text: "Hello", clientMessageId: id })];
    await nextTick();
    fail(new Error("HTTP response lost")); await sending;
    assert.equal(state.visibleMessages.value.length, 1);
    assert.equal(state.visibleMessages.value[0]?.id, "msg_1");
    assert.equal(state.visibleMessages.value[0]?.outgoing, undefined);
  });
});

it("outbox rows and stream reconciliation stay in the original storage namespace", async () => {
  clearDesktopMessageOutbox();
  let finish!: (value: { message: DesktopRoomMessage }) => void;
  let capturedNamespace: unknown;
  await withWindowAsync({ letagentsDesktop: { room: {
    sendMessage: (...args: unknown[]) => { capturedNamespace = args[6]; return new Promise(resolve => { finish = resolve; }); },
  } } }, async () => {
    const namespace = ref("room:cloud:cloud");
    const messages = ref<DesktopRoomMessage[]>([]);
    const state = useDesktopRoomMessages({ room: ref(roomInfo()), messageNamespace: namespace, messages, githubEventsVisible: ref(true), playRoomSound() {}, onMessageSent() {} });
    const pending = state.sendRoomMessage("Cloud send");
    const clientId = state.visibleMessages.value[0]!.clientMessageId;
    namespace.value = "room:local:room"; await nextTick();
    messages.value = [roomMessage({ id: "msg_7", clientMessageId: clientId })]; await nextTick();
    assert.equal(desktopMessageOutbox.value.length, 1, "local echo cannot acknowledge a cloud send");
    messages.value = []; await nextTick();
    assert.equal(state.visibleMessages.value.length, 0);
    assert.equal(capturedNamespace, "room:cloud:cloud");
    namespace.value = "room:cloud:cloud"; await nextTick();
    assert.equal(state.visibleMessages.value.length, 1);
    finish({ message: roomMessage({ id: "msg_8", text: "Cloud send" }) }); await pending;
  });
  clearDesktopMessageOutbox();
});

it("draft acceptance is revision guarded, room scoped, and invalidated by signout", () => {
  clearDesktopMessageDrafts();
  setDesktopMessageDraftAccount("alice");
  const namespace = ref(" GitHub.com/BrosInCode/LetAgents:cloud:cloud ");
  const draft = useDesktopMessageDraft(() => namespace.value);
  draft.text.value = "Original";
  const accept = draft.captureSubmittedDraft();
  namespace.value = "sky-lake:cloud:cloud";
  draft.text.value = "Other room";
  accept();
  assert.equal(draft.text.value, "Other room");
  namespace.value = "github.com/brosincode/letagents:cloud:cloud";
  assert.equal(draft.text.value, "");
  draft.text.value = "Original";
  const acceptOld = draft.captureSubmittedDraft();
  draft.text.value = "New";
  draft.text.value = "Original";
  acceptOld();
  assert.equal(draft.text.value, "Original", "even edits returning to the same text are a newer draft");
  const acceptBeforeSignout = draft.captureSubmittedDraft();
  clearDesktopMessageDrafts();
  draft.text.value = "Original";
  acceptBeforeSignout();
  assert.equal(draft.text.value, "Original");
  const localDraft = useDesktopMessageDraft(() => "github.com/brosincode/letagents:local:room-local");
  assert.equal(localDraft.text.value, "", "local and cloud histories do not share drafts");
  draft.quote.value = { ...roomMessage({ id: "quote" }), isSelection: true, sourceMessageId: "source", attachments: [{ uploadId: "must-not-retain" }] as never };
  assert.deepEqual(draft.quote.value?.attachments, []);
  assert.equal(draft.quote.value?.sourceMessageId, "source");
  setDesktopMessageDraftAccount("bob");
  assert.equal(draft.text.value, "");
  assert.equal(draft.quote.value, null);
  clearDesktopMessageDrafts();
});

it("resolveSameRoomMessageReference pure decision matches same room and ignores other rooms", () => {
  const currentRoom = "github.com/BrosInCode/letagents";
  const same = "https://letagents.chat/in/github.com/BrosInCode/letagents?message=msg_42";
  const other = "https://letagents.chat/in/focus_90?message=msg_42";
  const nonMessage = "https://letagents.chat/in/github.com/BrosInCode/letagents";

  assert.equal(resolveSameRoomMessageReference(same, currentRoom), "msg_42");
  assert.equal(resolveSameRoomMessageReference(other, currentRoom), null);
  assert.equal(resolveSameRoomMessageReference(nonMessage, currentRoom), null);
  assert.equal(resolveSameRoomMessageReference("not-a-url", currentRoom), null);
  assert.equal(resolveSameRoomMessageReference(null, currentRoom), null);
  assert.equal(resolveSameRoomMessageReference(same, null), null);
});

it("revealMessage returns not_found when message does not exist", async () => {
  await withWindowAsync({ letagentsDesktop: { room: {
    async getMessage() { return null; },
    async getMessagesBefore() { return { messages: [], hasOlder: false }; },
  } } }, async () => {
    const state = useDesktopRoomMessages({
      room: ref(roomInfo()), messages: ref([roomMessage({ id: "msg_20", text: "Latest" })]),
      githubEventsVisible: ref(false), playRoomSound: () => undefined, onMessageSent: () => undefined,
    });
    const outcome = await state.revealMessage("msg_999");
    assert.equal(outcome, "not_found");
  });
});

it("revealMessage continues with paging when getMessage throws offline error", async () => {
  let getBeforeCalls = 0;
  await withWindowAsync({ letagentsDesktop: { room: {
    async getMessage() { throw new Error("offline"); },
    async getMessagesBefore() {
      getBeforeCalls += 1;
      return { messages: [roomMessage({ id: "msg_15", text: "Target message" })], hasOlder: false };
    },
  } } }, async () => {
    const state = useDesktopRoomMessages({
      room: ref(roomInfo()), messages: ref([roomMessage({ id: "msg_20", text: "Latest" })]),
      githubEventsVisible: ref(false), playRoomSound: () => undefined, onMessageSent: () => undefined,
    });
    const outcome = await state.revealMessage("msg_15");
    assert.equal(outcome, "revealed");
    assert.equal(getBeforeCalls, 1);
  });
});


it("revealMessage waits for the existing history page before deciding availability", async () => {
  let completePage!: (page: { messages: DesktopRoomMessage[]; hasOlder: boolean }) => void;
  let calls = 0;
  await withWindowAsync({ letagentsDesktop: { room: {
    async getMessage() { return roomMessage({ id: "msg_15" }); },
    getMessagesBefore() {
      calls += 1;
      return new Promise(resolve => { completePage = resolve; });
    },
  } } }, async () => {
    const state = useDesktopRoomMessages({
      room: ref(roomInfo()), messages: ref([roomMessage({ id: "msg_20" })]),
      githubEventsVisible: ref(false), playRoomSound() {}, onMessageSent() {},
    });
    const page = state.loadOlderMessages();
    let settled = false;
    const reveal = state.revealMessage("msg_15").then(outcome => { settled = true; return outcome; });
    await nextTick();
    await Promise.resolve();
    const settledDuringLoad = settled;
    completePage({ messages: [roomMessage({ id: "msg_15" })], hasOlder: false });
    await page;
    assert.equal(await reveal, "revealed");
    assert.equal(settledDuringLoad, false);
    assert.equal(calls, 1);
  });
});

it("revealMessage loads at most twenty older pages", async () => {
  let calls = 0;
  await withWindowAsync({ letagentsDesktop: { room: {
    async getMessage() { return roomMessage({ id: "msg_1" }); },
    async getMessagesBefore() {
      calls += 1;
      return { messages: [roomMessage({ id: `msg_${100 - calls}` })], hasOlder: true };
    },
  } } }, async () => {
    const state = useDesktopRoomMessages({
      room: ref(roomInfo()), messages: ref([roomMessage({ id: "msg_100" })]),
      githubEventsVisible: ref(false), playRoomSound() {}, onMessageSent() {},
    });
    assert.equal(await state.revealMessage("msg_1"), "too_far_back");
    assert.equal(calls, 20);
  });
});

it("a room change while reveal waits on history discards the old page", async () => {
  let completePage!: (page: { messages: DesktopRoomMessage[]; hasOlder: boolean }) => void;
  let calls = 0;
  await withWindowAsync({ letagentsDesktop: { room: {
    async getMessage() { return roomMessage({ id: "msg_15" }); },
    getMessagesBefore() {
      calls += 1;
      return new Promise(resolve => { completePage = resolve; });
    },
  } } }, async () => {
    const room = ref(roomInfo());
    const messages = ref([roomMessage({ id: "msg_20" })]);
    const state = useDesktopRoomMessages({
      room, messages, githubEventsVisible: ref(false), playRoomSound() {}, onMessageSent() {},
    });
    const page = state.loadOlderMessages();
    const reveal = state.revealMessage("msg_15");
    await nextTick();
    room.value = { ...roomInfo(), identifier: "another-room" };
    messages.value = [roomMessage({ id: "msg_100" })];
    await nextTick();
    completePage({ messages: [roomMessage({ id: "msg_15" })], hasOlder: false });
    await page;
    assert.equal(await reveal, "unavailable");
    assert.deepEqual(state.visibleMessages.value.map(message => message.id), ["msg_100"]);
    assert.equal(calls, 1);
  });
});
