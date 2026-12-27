import assert from "node:assert/strict";
import { test } from "node:test";
import { effectScope, nextTick } from "vue";
import type { MyWorkCard, MyWorkPullRequest } from "../../../../shared/ticket-connectors.mjs";
import {
  agentState,
  FLOW_DONE_RECENT_MS,
  FLOW_QUIET_MS,
  flowGroup,
  flowLane,
  flowNeeds,
  flowOwner,
  flowSections,
  flowStatus,
  prCardText,
  prFact,
  prMood,
  rowCi,
  rowPullRequest,
  sinceText,
} from "../../../../shared/ui/my-work/flow/model";
import { inkMood, inkShares } from "../../../../shared/ui/my-work/flow/pr-ink";
import { useAssignedWork } from "../../../../shared/ui/my-work/flow/useAssignedWork";
import type { WorkQuery } from "../../../../shared/ui/my-work/types";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const day = 24 * 60 * 60 * 1000;

function pr(overrides: Partial<MyWorkPullRequest> = {}): MyWorkPullRequest {
  return {
    url: `https://github.com/acme/app/pull/${overrides.number ?? "88"}`,
    number: "88",
    title: "Fix proration rounding",
    state: "open",
    draft: false,
    merged: false,
    review_summary: { total: 0, approved: 0, changes_requested: 0 },
    check_summary: { total: 27, success: 27, failure: 0, pending: 0 },
    ...overrides,
  };
}
function card(overrides: Partial<MyWorkCard> = {}): MyWorkCard {
  return {
    task_id: "task_12",
    room_id: "github.com/acme/app",
    room_name: "acme/app",
    title: "Proration rounding",
    external_ref: null,
    key: null,
    provider: null,
    ticket_state: null,
    ticket_status: null,
    ticket_url: null,
    ticket_assignee_label: null,
    work_state: "in_progress",
    assigned_via: "native",
    agent: null,
    threads: { count: 0, last_activity_at: null },
    pull_requests: [],
    needs_me: false,
    needs_me_reasons: [],
    jev_needs_me: false,
    updated_at: new Date(NOW - day).toISOString(),
    ...overrides,
  } as MyWorkCard;
}

test("Jira decides the state of a bound card; the board decides otherwise", () => {
  const jira = card({ provider: "jira", key: "SCRUM-1", ticket_state: "in_review", ticket_status: "Code Review", work_state: "proposed" });
  assert.equal(flowLane(jira), "review", "the ticket's state wins over the board's");
  assert.equal(flowStatus(jira), "Code Review", "the tracker's own status name shows");
  assert.equal(flowLane(card({ work_state: "blocked" })), "doing");
  assert.equal(flowStatus(card({ work_state: "in_review" })), "In review");
  assert.equal(flowLane(card({ work_state: "merged" })), "done");
});

test("items sit in Needs you, their lane, Gone quiet or Done recently", () => {
  assert.equal(flowGroup(card({ needs_me: true, needs_me_reasons: ["review_requested"] }), NOW), "needs");
  assert.equal(flowGroup(card({ work_state: "assigned" }), NOW), "todo");
  assert.equal(flowGroup(card({ updated_at: new Date(NOW - FLOW_QUIET_MS - day).toISOString() }), NOW), "quiet");
  assert.equal(flowGroup(card({ work_state: "done", updated_at: new Date(NOW - 2 * day).toISOString() }), NOW), "done");
  assert.equal(flowGroup(card({ work_state: "done", updated_at: new Date(NOW - FLOW_DONE_RECENT_MS - day).toISOString() }), NOW), null, "old finished work is left out");
  assert.equal(flowGroup(card({ work_state: "cancelled" }), NOW), null);
});

test("a failing check or a fully merged item needs the person", () => {
  const failing = card({ pull_requests: [pr({ number: "2166", check_summary: { total: 27, success: 25, failure: 2, pending: 0 } })] });
  assert.deepEqual(flowNeeds(failing), { text: "2 checks failing on #2166", ci: true });
  const merged = card({ pull_requests: [pr({ number: "1", merged: true, state: "closed" }), pr({ number: "2", merged: true })] });
  assert.match(flowNeeds(merged)!.text, /All 2 pull requests merged/);
  assert.equal(flowNeeds(card({ pull_requests: [pr()] })), null, "passing checks need nobody");
  const mixed = card({ pull_requests: [pr({ number: "1", merged: true }), pr({ number: "2", state: "closed" })] });
  assert.equal(flowNeeds(mixed)!.text, "1 merged, 1 closed. Ready to close.", "a closed PR is not counted as merged");
  assert.equal(prCardText(mixed.pull_requests).head, "1 merged, 1 closed");
});

test("the owner is the person, or their agent when a native card has one", () => {
  assert.deepEqual(flowOwner(card({ assigned_via: "tracker" })), { kind: "you", name: "You" });
  const agent = card({ agent: { label: "LunarForest | EmmyMay's agent | Agent", agent_key: "EmmyMay/lunarforest", display_name: null, status: null, status_text: null, last_heartbeat_at: null, provider: "antigravity" } });
  assert.deepEqual(flowOwner(agent), { kind: "agent", name: "LunarForest" });

  const sections = flowSections([card(), agent], "agent", NOW);
  assert.deepEqual(sections.flatMap((section) => section.cards), [agent], "My agents shows only agent work");
});

test("PR state and CI: a row shows only the exceptions, the panel one fact per PR", () => {
  const running = pr({ number: "2156", check_summary: { total: 25, success: 1, failure: 0, pending: 24 } });
  const failing = pr({ number: "2166", check_summary: { total: 27, success: 25, failure: 2, pending: 0 } });
  const merged = pr({ number: "2153", merged: true });
  assert.equal(prMood(running), "run");
  assert.equal(prMood(failing), "fail");
  assert.equal(prMood(merged), "merged");
  assert.equal(prMood(pr({ draft: true, check_summary: null })), "draft");
  assert.equal(rowCi(pr()), null, "passing checks add no mark to a row");
  assert.equal(rowCi(failing), "fail");
  assert.deepEqual(prFact(running), { mood: "run", text: "Running 1/25" });
  const lead = rowPullRequest({ pull_requests: [merged, running, pr({ number: "2157", check_summary: { total: 25, success: 2, failure: 0, pending: 23 } })] });
  assert.equal(lead!.pr.number, "2156", "the open PR leads");
  assert.equal(lead!.more, 1, "+1 counts the other open PR only");
});

test("the PR card headline follows the most urgent pull request", () => {
  const running = pr({ number: "2156", check_summary: { total: 25, success: 1, failure: 0, pending: 24 } });
  const running2 = pr({ number: "2157", check_summary: { total: 25, success: 2, failure: 0, pending: 23 } });
  const merged = pr({ number: "2153", merged: true });
  assert.deepEqual(prCardText([running, running2, merged]), { mood: "run", head: "Checks running on 2 PRs", sub: "3 of 50 done · 1 merged" });
  assert.equal(prCardText([merged, pr({ number: "9", merged: true })]).head, "All 2 merged");
  assert.equal(prCardText([pr({ number: "2143" })]).head, "Ready for review");
  assert.equal(prCardText([pr({ review_summary: { total: 1, approved: 1, changes_requested: 0 } })]).head, "Ready to merge");
  assert.equal(prCardText([pr({ check_summary: { total: 27, success: 26, failure: 1, pending: 0 } }), running]).head, "1 check failing");
  assert.equal(inkMood([{ key: "a", mood: "merged", progress: 1 }, { key: "b", mood: "run", progress: 0.2 }]), "run");
});

test("the ink ribbon gives each state its share of the pull requests", () => {
  const prs = [
    { key: "a", mood: "merged" as const, progress: 1 },
    { key: "b", mood: "merged" as const, progress: 1 },
    { key: "c", mood: "merged" as const, progress: 1 },
    { key: "d", mood: "merged" as const, progress: 1 },
    { key: "e", mood: "closed" as const, progress: 1 },
  ];
  const shares = inkShares(prs);
  assert.equal(Math.round(shares.merged * 100), 80, "four of five merged is 80% purple");
  assert.equal(Math.round(shares.closed * 100), 20, "one of five closed is 20% red");
  const replay = inkShares(prs, new Set(["a", "b"]));
  assert.equal(Math.round(replay.branch * 100), 40, "during the merge replay, unjoined PRs show as the branch");
  assert.equal(Math.round(replay.merged * 100), 40);
});

test("the last change says how long ago, in words", () => {
  assert.equal(sinceText(new Date(NOW - 68 * day).toISOString(), NOW), "68 days ago");
  assert.equal(sinceText(new Date(NOW - day).toISOString(), NOW), "1 day ago");
  assert.equal(sinceText(new Date(NOW - 5 * 3_600_000).toISOString(), NOW), "5 hours ago");
  assert.equal(sinceText(new Date(NOW - 20_000).toISOString(), NOW), "just now");
  assert.equal(sinceText(null, NOW), "");
});

test("an agent's live state uses the agent inspector's colours", () => {
  const base = card({ agent: { label: "CrestFox", agent_key: "EmmyMay/crestfox", display_name: null, status: "idle", status_text: "Connected — listening", last_heartbeat_at: new Date(NOW - 10_000).toISOString(), provider: "codex" } });
  const as = (patch: Partial<NonNullable<MyWorkCard["agent"]>>) => agentState({ ...base, agent: { ...base.agent!, ...patch } }, NOW);
  assert.deepEqual(as({}), { tone: "green", label: "Online" }, "idle and listening is online");
  assert.deepEqual(as({ status: "working" }), { tone: "blue", label: "Working" });
  assert.deepEqual(as({ status: "blocked" }), { tone: "red", label: "Needs attention" });
  assert.deepEqual(as({ last_heartbeat_at: new Date(NOW - 5 * 60_000).toISOString() }), { tone: "amber", label: "Updates delayed" });
  assert.deepEqual(as({ last_heartbeat_at: new Date(NOW - 10 * day).toISOString() }), { tone: "neutral", label: "Offline" }, "a heartbeat from days ago is offline, not late");
  assert.deepEqual(as({ status: null, last_heartbeat_at: null }), { tone: "neutral", label: "Offline" });
  assert.equal(agentState(card({ assigned_via: "tracker" }), NOW), null, "the person's own work has no agent state");
});

test("the view reads open work and only recently finished work, at the same time", async () => {
  const realNow = Date.now;
  Date.now = () => NOW;
  const queries: WorkQuery[] = [];
  const at = (days: number) => new Date(NOW - days * day).toISOString();
  const page = (cards: MyWorkCard[], next: string | null) => ({ cards, next_cursor: next, has_connections: true, providers: [] }) as never;
  const api = {
    mentions: async () => [],
    read: async (query: WorkQuery) => {
      queries.push(query);
      if (!query.includeCompleted) return page([card({ task_id: "task_open", work_state: "in_review", updated_at: at(1) })], null);
      if (!query.cursor) return page([card({ task_id: "task_done1", work_state: "done", updated_at: at(2) }), card({ task_id: "task_mid", work_state: "merged", updated_at: at(13) })], "p2");
      return page([card({ task_id: "task_done2", work_state: "done", updated_at: at(14) }), card({ task_id: "task_old", work_state: "done", updated_at: at(40) })], "p3");
    },
  };
  const scope = effectScope();
  const work = scope.run(() => useAssignedWork({ api }))!;
  try {
    for (let i = 0; i < 20 && work.loading.value; i++) await nextTick().then(() => new Promise((r) => setTimeout(r, 0)));
    assert.equal(work.loading.value, false);
    assert.deepEqual(queries.map((q) => [q.includeCompleted, q.cursor, q.limit]), [[false, null, 100], [true, null, 50], [true, "p2", 50]], "open work in one read; finished work stops once a page reaches past 14 days");
    assert.deepEqual(work.cards.value.map((c) => c.task_id).sort(), ["task_done1", "task_done2", "task_mid", "task_old", "task_open"].sort());
  } finally {
    scope.stop();
    Date.now = realNow;
  }
});
