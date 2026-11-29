<template>
  <section ref="surface" class="my-work work-flow flow-tokens" aria-label="My work" data-testid="my-work-view" :data-panel="selected ? 'open' : undefined">
    <div class="flow-content">
      <header class="flow-heading">
        <slot name="navigation" />
        <h1>My work</h1>
      </header>
      <div ref="seg" class="flow-seg" role="group" aria-label="Whose work">
        <button
          v-for="item in WHO"
          :key="item.id"
          type="button"
          :aria-pressed="who === item.id"
          :data-who="item.id"
          @click="changeWho(item.id, $event)"
        >
          {{ item.label }}
        </button>
        <div ref="segActive" class="flow-seg-active" :class="{ ready: segReady }" aria-hidden="true">
          <span v-for="item in WHO" :key="item.id">{{ item.label }}</span>
        </div>
      </div>
      <span class="work-sr-only" role="status">{{ loading ? "Loading your work…" : "" }}</span>
      <div v-if="error" class="flow-load-error" role="alert">
        {{ error }} <button type="button" class="flow-text-button" @click="reload()">Retry</button>
      </div>
      <div ref="listWrap" class="flow-list-wrap">
        <div class="flow-kb" :data-show="kbRow !== null" :style="kbStyle" aria-hidden="true" />
        <div ref="list" class="flow-list" :aria-busy="firstLoad" @pointerover="tipOver" @pointerleave="hideTip()" @pointermove="kbOff">
          <section
            v-for="section in sections"
            :key="section.id"
            class="flow-group"
            :data-group="section.id"
            :data-collapsed="collapsed.has(section.id)"
          >
            <button type="button" class="flow-group-head" :aria-expanded="!collapsed.has(section.id)" @click="toggleGroup(section.id, $event)">
              <WorkIcon name="down" class="flow-chev" /><span>{{ section.label }}</span
              ><span class="flow-count" :data-fresh="freshGroup === section.id">{{ section.cards.length }}</span>
            </button>
            <div class="flow-rows">
              <div
                v-for="card in section.cards"
                :key="myWorkCardKey(card)"
                class="flow-row"
                role="button"
                tabindex="0"
                :data-key="myWorkCardKey(card)"
                :data-selected="selectedKey === myWorkCardKey(card)"
                :aria-label="`${flowKey(card)}, ${card.title}, ${flowStatus(card)}`"
                aria-haspopup="dialog"
                data-testid="my-work-row"
                @click="openFromRow(card, $event)"
                @keydown.enter.prevent="openPanel(card, true)"
                @keydown.space.prevent="openPanel(card, true)"
                @focus="rowFocus"
              >
                <span class="flow-key" data-tip="key" :data-copied="copiedKey === myWorkCardKey(card)">{{ flowKey(card) }}</span>
                <span class="flow-title"
                  ><span v-if="section.id === 'needs'" class="flow-needs-dot" data-tip="needs" /><strong>{{ card.title }}</strong></span
                >
                <span class="flow-status" :data-tone="flowTone(card)">{{ flowStatus(card) }}</span>
                <span v-if="rowPullRequest(card)" class="flow-code" data-tip="code" :data-state="lineState(rowPullRequest(card)!.pr)"
                  ><WorkIcon name="branch" /><span>{{ prNumber(rowPullRequest(card)!.pr) }}</span
                  ><span v-if="rowCi(rowPullRequest(card)!.pr)" class="flow-ci" :data-ci="rowCi(rowPullRequest(card)!.pr)" v-html="CI_ICON[rowCi(rowPullRequest(card)!.pr)!]" /><small
                    v-if="rowPullRequest(card)!.more"
                    >+{{ rowPullRequest(card)!.more }}</small
                  ></span
                >
                <span v-else class="flow-code" />
                <span class="flow-who" data-tip="who">
                  <FlowAvatar :card="card" :state="liveState(card)" :me-name="meName" :me-avatar-url="meAvatarUrl" />
                </span>
                <WorkIcon name="right" class="flow-go" />
              </div>
            </div>
          </section>
          <!-- First load: the real layout in grey, so nothing moves when the rows arrive. -->
          <div v-if="firstLoad" class="flow-skeleton" data-testid="my-work-loading" aria-hidden="true">
            <section v-for="(group, g) in SKELETON" :key="g" class="flow-group">
              <div class="flow-group-head flow-skel-head"><span class="flow-skel" :style="{ width: `${group.head}px` }" /><span class="flow-skel" style="width: 14px" /></div>
              <div v-for="(title, r) in group.rows" :key="r" class="flow-row flow-skel-row" :style="{ '--i': g * 4 + r }">
                <span class="flow-skel" style="width: 44px" />
                <span class="flow-skel" :style="{ width: `${title}%` }" />
                <span class="flow-skel-status"><i class="flow-skel" /><span class="flow-skel" style="width: 64px" /></span>
                <span class="flow-skel" style="width: 54px" />
                <span class="flow-skel flow-skel-avatar" />
                <span />
              </div>
            </section>
          </div>
          <!-- Older pages still loading: one faint row holds the place at the end. -->
          <div v-else-if="autoLoading && nextCursor && sections.length" class="flow-skeleton flow-skeleton-tail" aria-hidden="true">
            <div class="flow-row flow-skel-row" style="--i: 0">
              <span class="flow-skel" style="width: 44px" /><span class="flow-skel" style="width: 46%" />
              <span class="flow-skel-status"><i class="flow-skel" /><span class="flow-skel" style="width: 64px" /></span>
              <span class="flow-skel" style="width: 54px" /><span class="flow-skel flow-skel-avatar" /><span />
            </div>
          </div>
          <div v-if="!sections.length && !error && !loading && !autoLoading" class="flow-empty" data-testid="my-work-empty">
            <h2>Nothing assigned to you</h2>
            <p>Tickets and board tasks assigned to you or your agents appear here.</p>
          </div>
        </div>
      </div>
      <footer v-if="nextCursor && !autoLoading" class="flow-more">
        <button type="button" class="flow-button" :disabled="loading" data-testid="my-work-more" @click="loadMore()">
          {{ loading ? "Loading…" : "Load more" }}
        </button>
      </footer>
    </div>
    <Teleport to="body">
      <div class="flow-layer flow-tokens" :data-panel="selected ? 'open' : undefined">
        <aside
          ref="panel"
          class="flow-panel"
          role="dialog"
          aria-modal="false"
          :aria-labelledby="`${prefix}-title`"
          :data-show="panelShown"
          :data-instant="panelInstant"
          :data-stagger="panelStagger"
          :hidden="!selected"
          @keydown="panelKey"
        >
          <FlowPanel
            v-if="selected"
            :key="selectedKey!"
            :card="selected"
            :title-id="`${prefix}-title`"
            :now="now"
            :session="cardSession(selected)"
            :me-name="meName"
            :me-avatar-url="meAvatarUrl"
            :can-open-session="Boolean(api.openSession)"
            :opening="sessionOpening"
            :session-error="sessionOpenError"
            @close="closePanel()"
            @open-card="openCard"
            @open-session="openSession"
          />
        </aside>
        <div ref="tip" class="flow-tip" role="tooltip" :data-show="tipShown" :data-below="tipBelow" :data-instant="tipInstant" :style="tipStyle" v-html="tipHtml" />
      </div>
    </Teleport>
  </section>
</template>
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import type { MyWorkCard, MyWorkLocalSession, MyWorkPullRequest } from "../../../ticket-connectors.mjs";
import WorkIcon from "../WorkIcon.vue";
import type { MyWorkApi } from "../types";
import { useMyWork } from "../useMyWork";
import { myWorkCardKey, sessionProviderLabel, sessionsForCards } from "../model";
import FlowAvatar from "./FlowAvatar.vue";
import FlowPanel from "./FlowPanel.vue";
import {
  agentState,
  flowKey,
  flowNeeds,
  flowOwner,
  flowSections,
  flowSession,
  flowStatus,
  flowTone,
  prFact,
  prMood,
  prNumber,
  prsByUrgency,
  rowCi,
  rowPullRequest,
  sessionState,
  type FlowGroup,
  type FlowWho,
} from "./model";

const props = defineProps<{
  api: MyWorkApi;
  tasksChangedAt?: Readonly<Record<string, string | null>>;
  connected?: boolean;
  /** The signed-in person: their GitHub picture shows on their own work. */
  meName?: string | null;
  meAvatarUrl?: string | null;
}>();
const emit = defineEmits<{
  "open-card": [roomId: string, taskId: string];
  "open-thread": [roomId: string, threadRootId: string];
}>();

const WHO: ReadonlyArray<{ id: FlowWho; label: string }> = [
  { id: "all", label: "All" },
  { id: "you", label: "Me" },
  { id: "agent", label: "My agents" },
];
const CI_ICON = {
  fail: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="8" cy="8" r="6"/><path d="M6 6l4 4M10 6l-4 4" stroke-linecap="round"/></svg>',
  run: '<svg class="flow-spin" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="8" cy="8" r="5.5" opacity=".25"/><path d="M8 2.5a5.5 5.5 0 0 1 5.5 5.5" stroke-linecap="round"/></svg>',
} as const;
const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
const prefix = `my-work-flow-${useId()}`;

const { cards, nextCursor, loading, error, reload, loadMore } = useMyWork(props);
/** All assigned work fits in a few pages; read them so no section is cut short. */
const AUTO_PAGES = 8;
const autoLoading = ref(true);
let stopped = false;
/** Resolves once no read is in flight. */
function idle(): Promise<void> {
  if (!loading.value) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = watch(loading, (busy) => {
      if (busy) return;
      stop();
      resolve();
    });
  });
}
/* Read page after page until the server has no more, then stop showing the loading row. A
   loop that waits for each read, not a watcher that reacts to changes, so it always ends. */
async function readAllPages() {
  try {
    for (let page = 1; page < AUTO_PAGES && !stopped; page++) {
      await idle();
      if (!nextCursor.value || error.value) break;
      await loadMore();
    }
    await idle();
  } finally {
    autoLoading.value = false;
  }
}
void readAllPages();

const surface = ref<HTMLElement>(), list = ref<HTMLElement>(), listWrap = ref<HTMLElement>(), panel = ref<HTMLElement>();
const seg = ref<HTMLElement>(), segActive = ref<HTMLElement>(), tip = ref<HTMLElement>();
const who = ref<FlowWho>("all");
const now = ref(Date.now());
const collapsed = ref(new Set<FlowGroup>(["quiet", "done"]));
const sections = computed(() => flowSections(cards.value, who.value, now.value));
/** Placeholder sections for the first load: a header width and each row's title width (%). */
const SKELETON = [
  { head: 64, rows: [62, 48, 70] },
  { head: 78, rows: [54, 66, 40, 58] },
];
const firstLoad = computed(() => !cards.value.length && !error.value && (loading.value || autoLoading.value));
/* When the first rows arrive they fade in from the top, a few at a time. */
watch(firstLoad, (now, was) => {
  if (!was || now || reduced) return;
  void nextTick(() => {
    [...(list.value?.querySelectorAll<HTMLElement>(".flow-group-head, .flow-row") ?? [])].slice(0, 14).forEach((el, index) =>
      el.animate([{ opacity: 0, transform: "translateY(3px)" }, { opacity: 1, transform: "none" }], { duration: 220, delay: index * 18, easing: "cubic-bezier(0.23, 1, 0.32, 1)", fill: "backwards" }));
  });
});
const freshGroup = ref<FlowGroup | null>(null);

/* Sessions on this computer (desktop only): read when My work opens and when the window comes back. */
const sessions = ref<MyWorkLocalSession[]>([]);
const sessionOpening = ref(false), sessionOpenError = ref("");
let sessionsRequest = 0;
async function loadSessions() {
  now.value = Date.now();
  if (!props.api.localSessions) return;
  const request = ++sessionsRequest;
  try {
    const next = await props.api.localSessions();
    if (request === sessionsRequest) sessions.value = next;
  } catch {
    // Sessions are an extra; My work stays usable without them.
  }
}
function focusSessions() {
  if (document.visibilityState === "visible") void loadSessions();
}
const linked = computed(() => sessionsForCards(cards.value, sessions.value));
function cardSession(card: MyWorkCard): MyWorkLocalSession | null {
  return flowSession(linked.value, myWorkCardKey(card));
}
async function openSession(session: MyWorkLocalSession) {
  if (!props.api.openSession || sessionOpening.value) return;
  sessionOpening.value = true;
  sessionOpenError.value = "";
  try {
    await props.api.openSession(session);
  } catch {
    sessionOpenError.value = `${sessionProviderLabel(session.provider)} could not open this session. Check that the app is installed and the session is not archived.`;
  } finally {
    sessionOpening.value = false;
  }
}

/** The colour on an avatar: the agent's live state, or the person's session on this computer. */
function liveState(card: MyWorkCard) {
  return flowOwner(card).kind === "agent" ? agentState(card, now.value) : sessionState(cardSession(card));
}
function lineState(pr: MyWorkPullRequest) {
  const mood = prMood(pr);
  return mood === "merged" || mood === "closed" ? mood : mood === "draft" ? "draft" : "open";
}

/* Whose work: a clipped copy of the buttons shows the chosen one, so fill and text move as one. */
const segReady = ref(false);
function placeSeg() {
  const button = seg.value?.querySelector<HTMLElement>('[aria-pressed="true"]');
  const layer = segActive.value;
  if (!button || !layer) return;
  const left = button.offsetLeft - layer.offsetLeft;
  const right = layer.offsetWidth - left - button.offsetWidth;
  layer.style.clipPath = `inset(0 ${right}px 0 ${left}px round 6px)`;
}
async function changeWho(next: FlowWho, event: MouseEvent) {
  if (who.value === next) return;
  const animate = !reduced && event.detail !== 0;
  const before = animate ? positions() : null;
  who.value = next;
  await nextTick();
  placeSeg();
  if (before) glide(before);
}
/* Rows that stay glide to their new place; new rows fade in. */
function positions() {
  const map = new Map<string, number>();
  list.value?.querySelectorAll<HTMLElement>(".flow-row, .flow-group-head").forEach((el) => map.set(el.dataset.key || `head:${el.parentElement?.dataset.group}`, el.getBoundingClientRect().top));
  return map;
}
function glide(before: Map<string, number>) {
  let fresh = 0;
  list.value?.querySelectorAll<HTMLElement>(".flow-row, .flow-group-head").forEach((el) => {
    if (!el.offsetParent) return;
    const key = el.dataset.key || `head:${el.parentElement?.dataset.group}`;
    const was = before.get(key), top = el.getBoundingClientRect().top;
    if (was === undefined) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, delay: Math.min(fresh++, 10) * 15, easing: "ease-out", fill: "backwards" });
    else if (Math.abs(was - top) > 1) el.animate([{ transform: `translateY(${was - top}px)` }, { transform: "none" }], { duration: 240, easing: "cubic-bezier(0.77, 0, 0.175, 1)" });
  });
}
/* Sections open with their height and a short stagger, and close faster than they open. */
function toggleGroup(id: FlowGroup, event: MouseEvent) {
  const section = list.value?.querySelector<HTMLElement>(`[data-group="${id}"]`);
  const rows = section?.querySelector<HTMLElement>(".flow-rows");
  const opening = collapsed.value.has(id);
  const next = new Set(collapsed.value);
  opening ? next.delete(id) : next.add(id);
  if (reduced || event.detail === 0 || !rows) { collapsed.value = next; return; }
  rows.style.overflow = "hidden";
  if (opening) {
    collapsed.value = next;
    void nextTick(() => {
      const height = rows.scrollHeight;
      rows.animate([{ height: "0px", opacity: 0 }, { height: `${height}px`, opacity: 1 }], { duration: 220, easing: "cubic-bezier(0.23, 1, 0.32, 1)" }).onfinish = () => (rows.style.overflow = "");
      [...rows.children].slice(0, 8).forEach((row, index) =>
        row.animate([{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 200, delay: index * 25, easing: "cubic-bezier(0.23, 1, 0.32, 1)", fill: "backwards" }));
    });
  } else {
    const height = rows.scrollHeight;
    rows.animate([{ height: `${height}px`, opacity: 1 }, { height: "0px", opacity: 0 }], { duration: 160, easing: "cubic-bezier(0.23, 1, 0.32, 1)" }).onfinish = () => {
      collapsed.value = next;
      rows.style.overflow = "";
    };
  }
}

/* Panel: a click slides it in and lights the row; the keyboard opens and closes it at once. */
const selectedKey = ref<string | null>(null);
const selected = computed(() => cards.value.find((card) => myWorkCardKey(card) === selectedKey.value) ?? null);
const panelShown = ref(false), panelInstant = ref(false), panelStagger = ref(false);
let returnFocus: HTMLElement | null = null;
let closeTimer: ReturnType<typeof setTimeout> | undefined;
function openFromRow(card: MyWorkCard, event: MouseEvent) {
  if ((event.target as HTMLElement).closest(".flow-key")) { copyKey(card, (event.target as HTMLElement).closest(".flow-key") as HTMLElement); return; }
  openPanel(card, event.detail === 0);
}
async function openPanel(card: MyWorkCard, instant = false) {
  clearTimeout(closeTimer);
  hideTip(true);
  returnFocus = list.value?.querySelector<HTMLElement>(`[data-key="${CSS.escape(myWorkCardKey(card))}"]`) ?? null;
  const wasOpen = Boolean(selected.value) && panelShown.value;
  selectedKey.value = myWorkCardKey(card);
  sessionOpenError.value = "";
  panelStagger.value = !instant && !reduced;
  if (instant || wasOpen || reduced) {
    panelInstant.value = true;
    panelShown.value = true;
    requestAnimationFrame(() => requestAnimationFrame(() => (panelInstant.value = false)));
  } else {
    panelInstant.value = false;
    panelShown.value = false;
    requestAnimationFrame(() => (panelShown.value = true));
  }
  await nextTick();
  panel.value?.querySelector<HTMLElement>('[aria-label="Close work details"]')?.focus({ preventScroll: true });
}
function closePanel(instant = false) {
  if (!selected.value) return;
  const done = () => {
    selectedKey.value = null;
    sessionOpenError.value = "";
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  };
  if (instant || reduced) { panelInstant.value = true; panelShown.value = false; done(); requestAnimationFrame(() => (panelInstant.value = false)); return; }
  panelShown.value = false;
  closeTimer = setTimeout(done, 160);
}
function openCard(card: MyWorkCard) {
  closePanel(true);
  emit("open-card", card.room_id, card.task_id);
}
/* Keep Tab inside the open panel; Esc closes it at once. */
function panelKey(event: KeyboardEvent) {
  if (event.key === "Escape") { event.preventDefault(); closePanel(true); return; }
  if (event.key !== "Tab" || !panel.value) return;
  const focusable = [...panel.value.querySelectorAll<HTMLElement>("a[href],button:not([disabled])")].filter((el) => el.offsetParent);
  if (!focusable.length) return;
  const first = focusable[0]!, last = focusable.at(-1)!;
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}

/* Keyboard: J / K or the arrows move a highlight at once; Enter opens; C copies the key. */
const kbRow = ref<HTMLElement | null>(null);
const kbStyle = ref<Record<string, string>>({});
function placeKb(row: HTMLElement | null = kbRow.value) {
  if (!row || !row.isConnected || !row.offsetParent || !listWrap.value) { kbRow.value = null; return; }
  const wrap = listWrap.value.getBoundingClientRect(), box = row.getBoundingClientRect();
  kbRow.value = row;
  kbStyle.value = { transform: `translateY(${box.top - wrap.top}px)`, height: `${box.height}px` };
}
function kbOff() {
  if (kbRow.value) kbRow.value = null;
}
function rowFocus(event: FocusEvent) {
  const row = event.currentTarget as HTMLElement;
  if (row.matches(":focus-visible")) placeKb(row);
}
function moveCursor(step: number) {
  const rows = [...(list.value?.querySelectorAll<HTMLElement>(".flow-row") ?? [])].filter((row) => row.offsetParent);
  if (!rows.length) return;
  const at = rows.indexOf(document.activeElement as HTMLElement);
  const next = rows[at < 0 ? (step > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, at + step))]!;
  hideTip(true);
  next.focus({ preventScroll: true });
  next.scrollIntoView({ block: "nearest" });
  placeKb(next);
}
function shortcut(event: KeyboardEvent) {
  if (selected.value && event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); closePanel(true); return; }
  if (selected.value || event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest("input,textarea,select,[contenteditable=true]") || document.querySelector(":popover-open")) return;
  if (!surface.value?.isConnected || !surface.value.offsetParent) return;
  if (event.key === "j" || event.key === "ArrowDown") { event.preventDefault(); moveCursor(1); }
  else if (event.key === "k" || event.key === "ArrowUp") { event.preventDefault(); moveCursor(-1); }
  else if (event.key === "Escape" && kbRow.value) kbRow.value = null;
  else if (event.key === "c") {
    const row = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(".flow-row");
    const card = row && cards.value.find((item) => myWorkCardKey(item) === row.dataset.key);
    if (card && row) copyKey(card, row.querySelector(".flow-key") as HTMLElement);
  }
}

/* Copy a key, for a branch name or a commit message. */
const copiedKey = ref<string | null>(null);
function copyKey(card: MyWorkCard, el: HTMLElement) {
  const text = flowKey(card);
  const done = (ok: boolean) => {
    if (!ok) {
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    showTip(el, ok ? `<span class="flow-tip-copied">${TICK}Copied ${escapeHtml(text)}</span>` : "Selected. Press Cmd+C", tipShown.value);
    copiedKey.value = myWorkCardKey(card);
    requestAnimationFrame(() => requestAnimationFrame(() => (copiedKey.value = null)));
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => hideTip(), 1200);
  };
  try {
    navigator.clipboard.writeText(text).then(() => done(true), () => done(false));
  } catch {
    done(false);
  }
}
const TICK = '<svg class="flow-draw" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-7" pathLength="1"/></svg>';
function escapeHtml(value: string) {
  return value.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

/* Tooltips: a short delay for the first, then instant while you move along a row. */
const tipShown = ref(false), tipBelow = ref(false), tipInstant = ref(false), tipHtml = ref("");
const tipStyle = ref<Record<string, string>>({});
let tipTimer: ReturnType<typeof setTimeout> | undefined, tipFor: HTMLElement | null = null, warmUntil = 0;
function tipContent(el: HTMLElement): string {
  const key = el.closest<HTMLElement>(".flow-row")?.dataset.key;
  const card = cards.value.find((item) => myWorkCardKey(item) === key);
  if (!card) return "";
  const kind = el.dataset.tip;
  if (kind === "key") return `Copy <b>${escapeHtml(flowKey(card))}</b>`;
  if (kind === "needs") return `<b class="flow-tip-needs">${escapeHtml(flowNeeds(card)?.text ?? "")}</b>`;
  if (kind === "code") {
    return prsByUrgency(card)
      .map((pr) => {
        const fact = prFact(pr);
        return `<span class="flow-tip-line"><span>${escapeHtml(prNumber(pr))}</span><b data-mood="${fact.mood}">${escapeHtml(fact.text)}</b></span>`;
      })
      .join("");
  }
  if (kind === "who") {
    const owner = flowOwner(card), state = liveState(card);
    const name = owner.kind === "you" ? "You" : escapeHtml(owner.name);
    const line = state ? `<span class="flow-tip-sub" data-tone="${state.tone}">${escapeHtml(state.label)}</span>` : "";
    return `<b>${name}</b>${line}`;
  }
  return "";
}
async function showTip(el: HTMLElement, html: string, instant = false) {
  if (!el.isConnected || !tip.value) return;
  tipHtml.value = html;
  tipInstant.value = instant;
  await nextTick();
  const box = el.getBoundingClientRect(), width = tip.value.offsetWidth, height = tip.value.offsetHeight;
  tipBelow.value = box.top - height - 12 < 0;
  tipStyle.value = {
    left: `${Math.min(innerWidth - width / 2 - 12, Math.max(width / 2 + 12, box.left + box.width / 2))}px`,
    top: `${tipBelow.value ? box.bottom : box.top}px`,
  };
  if (instant) tipShown.value = true;
  else requestAnimationFrame(() => (tipShown.value = true));
  tipFor = el;
}
function hideTip(now = false) {
  clearTimeout(tipTimer);
  if (tipShown.value) warmUntil = performance.now() + 400;
  tipFor = null;
  tipInstant.value = now;
  tipShown.value = false;
}
function tipOver(event: PointerEvent) {
  if (event.pointerType !== "mouse") return;
  const el = (event.target as HTMLElement).closest<HTMLElement>("[data-tip]");
  if (el === tipFor) return;
  const warm = tipShown.value || performance.now() < warmUntil;
  hideTip(true);
  if (!el) return;
  const html = tipContent(el);
  if (!html) return;
  if (warm) void showTip(el, html, true);
  else tipTimer = setTimeout(() => void showTip(el, html), 300);
}

watch(sections, () => void nextTick(() => placeKb()));
watch(selected, (card) => { if (!card && selectedKey.value) closePanel(true); });
const onResize = () => { placeSeg(); placeKb(); };
/* A click outside the panel closes it; a click on another row switches to that row. */
function outside(event: PointerEvent) {
  if (!selected.value) return;
  const target = event.target as HTMLElement | null;
  if (!target || panel.value?.contains(target) || target.closest(".flow-row")) return;
  closePanel();
}
const onScroll = () => hideTip(true);
onMounted(() => {
  document.addEventListener("keydown", shortcut);
  document.addEventListener("pointerdown", outside);
  document.addEventListener("visibilitychange", focusSessions);
  window.addEventListener("focus", focusSessions);
  window.addEventListener("resize", onResize);
  surface.value?.addEventListener("scroll", onScroll, { passive: true });
  void loadSessions();
  placeSeg();
  void (document.fonts?.ready ?? Promise.resolve()).then(() => {
    placeSeg();
    requestAnimationFrame(() => (segReady.value = true));
  });
});
onBeforeUnmount(() => {
  stopped = true;
  sessionsRequest++;
  clearTimeout(tipTimer);
  clearTimeout(closeTimer);
  document.removeEventListener("keydown", shortcut);
  document.removeEventListener("pointerdown", outside);
  document.removeEventListener("visibilitychange", focusSessions);
  window.removeEventListener("focus", focusSessions);
  window.removeEventListener("resize", onResize);
  surface.value?.removeEventListener("scroll", onScroll);
});
</script>
<style src="../my-work.css"></style>
<style src="./flow.css"></style>
