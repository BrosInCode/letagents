import type {
  MyWorkCard,
  MyWorkLocalSession,
  MyWorkPullRequest,
} from "../../../ticket-connectors.mjs";
import { needsMeLabel, workKey, workState } from "../model";

/**
 * My work, assigned view. Everything assigned to the person or to their agents,
 * from the tracker (the source of truth for state) and the LetAgents board.
 */

export type FlowLane = "todo" | "doing" | "review" | "done";
export type FlowGroup = "needs" | "doing" | "review" | "todo" | "quiet" | "done";
export type FlowWho = "all" | "you" | "agent";
export type PrMood = "run" | "fail" | "pass" | "open" | "draft" | "merged" | "closed";

/** No change for this long and the item settles into "Gone quiet". */
export const FLOW_QUIET_MS = 21 * 24 * 60 * 60 * 1000;
/** Finished items stay in "Done recently" for this long. */
export const FLOW_DONE_RECENT_MS = 14 * 24 * 60 * 60 * 1000;

export const flowGroups: ReadonlyArray<{ id: FlowGroup; label: string }> = [
  { id: "needs", label: "Needs you" },
  { id: "doing", label: "In progress" },
  { id: "review", label: "In review" },
  { id: "todo", label: "To do" },
  { id: "quiet", label: "Gone quiet" },
  { id: "done", label: "Done recently" },
];

const TICKET_LANES: Record<string, FlowLane> = {
  todo: "todo",
  in_progress: "doing",
  in_review: "review",
  done: "done",
};

/** The tracker's state wins when the card is bound to a ticket; else the board's. */
export function flowLane(card: MyWorkCard): FlowLane {
  if (card.provider && card.ticket_state) return TICKET_LANES[card.ticket_state] ?? "todo";
  switch (card.work_state) {
    case "in_progress":
    case "blocked":
      return "doing";
    case "in_review":
      return "review";
    case "merged":
    case "done":
    case "cancelled":
      return "done";
    default:
      return "todo";
  }
}

/** The status word shown: the tracker's own status name, else the board state. */
export function flowStatus(card: MyWorkCard): string {
  if (card.provider && card.ticket_status) return card.ticket_status;
  return workState(card.work_state);
}

export function flowTone(card: MyWorkCard): FlowLane | "blocked" {
  if (!(card.provider && card.ticket_state) && card.work_state === "blocked") return "blocked";
  return flowLane(card);
}

export function flowKey(card: MyWorkCard): string {
  return workKey(card);
}

export function prNumber(pr: MyWorkPullRequest): string {
  return pr.number ? `#${pr.number}` : "PR";
}

/** One word for a pull request's state, from its GitHub state and its checks. */
export function prMood(pr: MyWorkPullRequest): PrMood {
  if (pr.merged || pr.state === "merged") return "merged";
  if (pr.state === "closed") return "closed";
  const checks = pr.check_summary;
  if (checks?.failure) return "fail";
  if (checks?.pending) return "run";
  if (pr.draft || pr.state === "draft") return "draft";
  return checks?.total ? "pass" : "open";
}

const MOOD_ORDER: Record<PrMood, number> = { fail: 0, run: 1, pass: 2, open: 3, draft: 4, merged: 5, closed: 6 };

/** Pull requests, the one that needs attention first. */
export function prsByUrgency(card: Pick<MyWorkCard, "pull_requests">): MyWorkPullRequest[] {
  return [...card.pull_requests].sort((a, b) => MOOD_ORDER[prMood(a)] - MOOD_ORDER[prMood(b)]);
}

/** The pull request a row shows, and how many more it stands for. */
export function rowPullRequest(card: Pick<MyWorkCard, "pull_requests">): { pr: MyWorkPullRequest; more: number } | null {
  const sorted = prsByUrgency(card);
  const lead = sorted[0];
  if (!lead) return null;
  const live = (pr: MyWorkPullRequest) => !["merged", "closed"].includes(prMood(pr));
  const more = live(lead) ? sorted.filter((pr) => pr !== lead && live(pr)).length : sorted.length - 1;
  return { pr: lead, more };
}

/** A row's CI mark: only the exceptions (failing, running) show. */
export function rowCi(pr: MyWorkPullRequest): "fail" | "run" | null {
  const mood = prMood(pr);
  return mood === "fail" || mood === "run" ? mood : null;
}

/** The one fact on a PR line: its CI for an open PR, else its state. */
export function prFact(pr: MyWorkPullRequest): { mood: PrMood; text: string } {
  const mood = prMood(pr), checks = pr.check_summary;
  switch (mood) {
    case "fail": return { mood, text: `${checks!.failure} failing` };
    case "run": return { mood, text: `Running ${checks!.success}/${checks!.total}` };
    case "pass": return { mood, text: "Passed" };
    case "draft": return { mood, text: "Draft" };
    case "merged": return { mood, text: "Merged" };
    case "closed": return { mood, text: "Closed" };
    default: return { mood, text: "Open" };
  }
}

/** Why the item needs the person, or null. Server signals first, then what its PRs show. */
export function flowNeeds(card: MyWorkCard): { text: string; ci: boolean } | null {
  const reason = card.needs_me_reasons[0];
  if (card.needs_me && reason) return { text: needsMeLabel(reason), ci: false };
  if (card.needs_me) return { text: "Waits for you", ci: false };
  if (flowLane(card) === "done") return null;
  const failing = card.pull_requests.find((pr) => prMood(pr) === "fail");
  if (failing) {
    const count = failing.check_summary!.failure;
    return { text: `${count} ${count === 1 ? "check" : "checks"} failing on ${prNumber(failing)}`, ci: true };
  }
  const prs = card.pull_requests;
  const merged = prs.filter((pr) => prMood(pr) === "merged").length;
  if (merged && prs.every((pr) => ["merged", "closed"].includes(prMood(pr))))
    return { text: prs.length === 1 ? "Pull request merged. Ready to close." : merged === prs.length ? `All ${prs.length} pull requests merged. Ready to close.` : `${merged} merged, ${prs.length - merged} closed. Ready to close.`, ci: true };
  return null;
}

function time(value: string | null | undefined): number {
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : 0;
}

export function flowQuiet(card: MyWorkCard, now: number): boolean {
  return flowLane(card) !== "done" && now - time(card.updated_at) > FLOW_QUIET_MS;
}

/** How long ago, in words: "just now", "40 minutes ago", "5 hours ago", "68 days ago". */
export function sinceText(value: string | null | undefined, now: number): string {
  const at = value ? Date.parse(value) : NaN;
  if (!Number.isFinite(at)) return "";
  const minutes = Math.round((now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

/** The section an item sits in, or null when it is old finished work or cancelled. */
export function flowGroup(card: MyWorkCard, now: number): FlowGroup | null {
  const lane = flowLane(card);
  if (lane === "done") {
    if (card.work_state === "cancelled" && !(card.provider && card.ticket_state)) return null;
    return now - time(card.updated_at) <= FLOW_DONE_RECENT_MS ? "done" : null;
  }
  if (flowQuiet(card, now)) return "quiet";
  if (flowNeeds(card)) return "needs";
  return lane;
}

/** Whose item it is: the person's own, or one of their agents'. */
export function flowOwner(card: MyWorkCard): { kind: "you" | "agent"; name: string } {
  if (card.assigned_via === "native" && card.agent) {
    const name = card.agent.display_name || card.agent.label.split("|")[0]?.trim() || "Your agent";
    return { kind: "agent", name };
  }
  return { kind: "you", name: "You" };
}

const AGENT_PROVIDERS: Record<string, string> = { "claude-code": "Claude Code", claude: "Claude Code", codex: "Codex", cursor: "Cursor", antigravity: "Antigravity", "open-model": "Open model" };

/** What an agent runs on, e.g. "Codex"; null when the server does not say. */
export function agentProviderLabel(card: MyWorkCard): string | null {
  const provider = (card.agent?.provider || "").split(":")[0] || "";
  return AGENT_PROVIDERS[provider] ?? null;
}

/** How long a heartbeat counts as live, as the room's agent presence uses it. */
export const AGENT_LIVE_MS = 90_000;
/** A heartbeat older than this means the agent is gone, not just late. */
export const AGENT_GONE_MS = 15 * 60_000;
export type FlowStateTone = "green" | "blue" | "amber" | "red" | "neutral";

/**
 * An agent's live state as a colour, the way the agent inspector shows it: offline (no presence,
 * or no heartbeat for 15 minutes) is grey, a heartbeat older than 90 seconds is amber, blocked is red, working or reviewing is blue,
 * anything else is green (online).
 */
export function agentState(card: MyWorkCard, now: number): { tone: FlowStateTone; label: string } | null {
  const agent = card.agent;
  if (!agent || flowOwner(card).kind !== "agent") return null;
  if (!agent.status) return { tone: "neutral", label: "Offline" };
  const beat = agent.last_heartbeat_at ? Date.parse(agent.last_heartbeat_at) : NaN;
  if (!Number.isFinite(beat) || now - beat > AGENT_GONE_MS) return { tone: "neutral", label: "Offline" };
  if (now - beat > AGENT_LIVE_MS) return { tone: "amber", label: "Updates delayed" };
  if (agent.status === "blocked") return { tone: "red", label: "Needs attention" };
  if (agent.status === "working") return { tone: "blue", label: "Working" };
  if (agent.status === "reviewing") return { tone: "blue", label: "Reviewing" };
  return { tone: "green", label: "Online" };
}

/** The same colours for a session on this computer: working is blue, waiting for you is amber. */
export function sessionState(session: MyWorkLocalSession | null): { tone: FlowStateTone; label: string } | null {
  if (!session) return null;
  if (session.state === "working") return { tone: "blue", label: "Working now" };
  if (session.state === "needs_you") return { tone: "amber", label: "Waits for you" };
  return null;
}

export function flowMatchesWho(card: MyWorkCard, who: FlowWho): boolean {
  return who === "all" || flowOwner(card).kind === who;
}

/** Sections in order, each newest first, with the empty ones left out. */
export function flowSections(cards: readonly MyWorkCard[], who: FlowWho, now: number) {
  const sections = flowGroups.map((group) => ({ ...group, cards: [] as MyWorkCard[] }));
  const byId = new Map(sections.map((section) => [section.id, section]));
  for (const card of cards) {
    if (!flowMatchesWho(card, who)) continue;
    const group = flowGroup(card, now);
    if (group) byId.get(group)!.cards.push(card);
  }
  for (const section of sections) section.cards.sort((a, b) => time(b.updated_at) - time(a.updated_at));
  return sections.filter((section) => section.cards.length);
}

/** The headline the PR card shows for a set of pull requests. */
export function prCardText(prs: readonly MyWorkPullRequest[]): { mood: PrMood; head: string; sub: string } {
  const moods = prs.map(prMood);
  const single = prs.length === 1;
  const parts = (...xs: Array<string | number | false | null | undefined>) => xs.filter(Boolean).join(" · ");
  const merged = moods.filter((mood) => mood === "merged").length;
  const live = moods.filter((mood) => mood !== "merged" && mood !== "closed").length;
  const tail = !single && merged && live ? `${merged} merged` : "";
  const reviews = (pr: MyWorkPullRequest) => {
    const summary = pr.review_summary;
    if (!summary) return "";
    if (summary.changes_requested) return "Changes requested";
    if (summary.approved) return summary.approved === 1 ? "1 approval" : `${summary.approved} approvals`;
    return prMood(pr) === "merged" || prMood(pr) === "closed" ? "" : "No reviews yet";
  };
  if (moods.includes("fail")) {
    const pr = prs[moods.indexOf("fail")]!, count = pr.check_summary!.failure;
    return { mood: "fail", head: `${count} ${count === 1 ? "check" : "checks"} failing`, sub: single ? parts(`${pr.check_summary!.success} of ${pr.check_summary!.total} passed`, reviews(pr)) : parts(`on ${prNumber(pr)}`, tail) };
  }
  if (moods.includes("run")) {
    const running = prs.filter((pr) => prMood(pr) === "run");
    const done = running.reduce((sum, pr) => sum + (pr.check_summary?.success ?? 0), 0);
    const total = running.reduce((sum, pr) => sum + (pr.check_summary?.total ?? 0), 0);
    return { mood: "run", head: single ? "Checks running" : `Checks running on ${running.length} PR${running.length === 1 ? "" : "s"}`, sub: parts(`${done} of ${total} done`, tail, single && reviews(prs[0]!)) };
  }
  if (moods.includes("pass") || moods.includes("open")) {
    const ready = prs.filter((pr) => ["pass", "open"].includes(prMood(pr)));
    if (single) {
      const pr = prs[0]!, review = reviews(pr);
      return { mood: "pass", head: review === "No reviews yet" || !review ? "Ready for review" : "Ready to merge", sub: parts(pr.check_summary?.total && `${pr.check_summary.total} checks passed`, review) };
    }
    return { mood: "pass", head: ready.length === 1 ? `${prNumber(ready[0]!)} is ready for review` : `${ready.length} PRs ready for review`, sub: parts(tail) };
  }
  if (moods.includes("draft")) return { mood: "draft", head: "Draft", sub: "Not ready for review" };
  if (moods.every((mood) => mood === "closed")) return { mood: "closed", head: single ? "Closed without merging" : "All closed without merging", sub: "" };
  if (!single && moods.includes("closed")) {
    const closed = moods.filter((mood) => mood === "closed").length;
    return { mood: "merged", head: `${merged} merged, ${closed} closed`, sub: "Nothing left open" };
  }
  return { mood: "merged", head: single ? "Merged" : `All ${prs.length} merged`, sub: single ? parts(prs[0]!.check_summary?.total && `${prs[0]!.check_summary!.total} checks passed`, reviews(prs[0]!)) : "Every pull request for this item is in" };
}

/** The session on this computer that works on the item, if any. */
export function flowSession(linked: ReadonlyMap<string, MyWorkLocalSession[]>, key: string): MyWorkLocalSession | null {
  return linked.get(key)?.[0] ?? null;
}
