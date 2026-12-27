<template>
  <section
    ref="root"
    class="flow-pr-card"
    :data-pr="text.mood"
    :data-quiet="quiet || undefined"
    data-testid="my-work-pr-card"
  >
    <canvas ref="canvas" aria-hidden="true" />
    <component
      :is="single && singleUrl ? 'a' : 'div'"
      class="flow-pr-card-body"
      v-bind="single && singleUrl ? { href: singleUrl, target: '_blank', rel: 'noopener noreferrer' } : {}"
    >
      <span class="flow-pr-card-ref"
        ><template v-if="single"
          >{{ prNumber(prs[0]!) }}<span aria-hidden="true">·</span
          ><span class="flow-pr-card-name">{{ prs[0]!.title || "Pull request" }}</span></template
        ><template v-else>{{ prs.length }} pull requests</template></span
      >
      <span ref="head" class="flow-pr-card-head"
        ><span class="flow-pr-card-icon" v-html="MOOD_ICON[shown.mood]" /><span>{{ shown.head }}</span></span
      >
      <span v-if="shown.sub" ref="sub" class="flow-pr-card-sub">{{ shown.sub }}</span>
    </component>
  </section>
  <div v-if="!single" class="flow-pr-list" data-testid="my-work-pr-list">
    <component
      :is="safeWorkUrl(pr.url) ? 'a' : 'div'"
      v-for="pr in ordered"
      :key="pr.url"
      class="flow-pr-line"
      :data-state="lineState(pr)"
      v-bind="safeWorkUrl(pr.url) ? { href: safeWorkUrl(pr.url), target: '_blank', rel: 'noopener noreferrer' } : {}"
    >
      <WorkIcon name="branch" /><span class="flow-pr-num">{{ prNumber(pr) }}</span
      ><span class="flow-pr-title">{{ pr.title || "Pull request" }}</span
      ><span class="flow-pr-fact" :data-mood="prFact(pr).mood"
        ><span v-if="prFact(pr).mood === 'fail' || prFact(pr).mood === 'run' || prFact(pr).mood === 'pass'" class="flow-pr-fact-icon" v-html="MOOD_ICON[prFact(pr).mood]" />{{ prFact(pr).text }}</span
      >
    </component>
  </div>
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { MyWorkPullRequest } from "../../../ticket-connectors.mjs";
import WorkIcon from "../WorkIcon.vue";
import { safeWorkUrl } from "../model";
import { prCardText, prFact, prMood, prNumber, prsByUrgency, type PrMood } from "./model";
import { PrInk, type InkPr } from "./pr-ink";

const props = defineProps<{
  prs: MyWorkPullRequest[];
  /** Opened from the keyboard: show the settled picture at once, no merge replay. */
  quiet?: boolean;
}>();

const MOOD_ICON: Record<PrMood, string> = {
  run: '<svg class="flow-spin" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="8" cy="8" r="5.5" opacity=".25"/><path d="M8 2.5a5.5 5.5 0 0 1 5.5 5.5" stroke-linecap="round"/></svg>',
  fail: '<svg class="flow-draw" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="8" cy="8" r="6" pathLength="1"/><path d="M6 6l4 4M10 6l-4 4" pathLength="1"/></svg>',
  pass: '<svg class="flow-draw" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-7" pathLength="1"/></svg>',
  open: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="12.5" r="1.5"/><path d="M4.5 5v6M11.5 11V7.5a2 2 0 0 0-2-2H7"/></svg>',
  draft: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-dasharray="2 2"><circle cx="8" cy="8" r="5.5"/></svg>',
  merged: '<svg class="flow-draw" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="4.5" cy="3.5" r="1.5" pathLength="1"/><circle cx="4.5" cy="12.5" r="1.5" pathLength="1"/><circle cx="11.5" cy="8" r="1.5" pathLength="1"/><path d="M4.5 5v6M4.5 5.2c0 2 2.4 2.8 5.5 2.8" pathLength="1"/></svg>',
  closed: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><path d="M4.5 5v6M10 4.5l3 3M13 4.5l-3 3"/></svg>',
};

const root = ref<HTMLElement>(), canvas = ref<HTMLCanvasElement>(), head = ref<HTMLElement>(), sub = ref<HTMLElement>();
const single = computed(() => props.prs.length === 1);
const singleUrl = computed(() => (single.value ? safeWorkUrl(props.prs[0]!.url) : null));
const ordered = computed(() => prsByUrgency({ pull_requests: props.prs }));
const text = computed(() => prCardText(ordered.value));
/** What is on screen; it follows `text` through a short blur crossfade. */
const shown = ref(text.value);
const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

function lineState(pr: MyWorkPullRequest) {
  const mood = prMood(pr);
  return mood === "merged" || mood === "closed" ? mood : mood === "draft" ? "draft" : "open";
}
function inkPrs(): InkPr[] {
  return ordered.value.map((pr) => ({
    key: pr.url,
    mood: prMood(pr),
    progress: pr.check_summary?.total ? pr.check_summary.success / pr.check_summary.total : 1,
  }));
}

let ink: PrInk | null = null;
let observer: ResizeObserver | null = null;
let themeWatch: MediaQueryList | null = null;
function readColor(token: string): [number, number, number] {
  const probe = document.createElement("i");
  probe.style.color = `var(${token})`;
  probe.style.display = "none";
  root.value!.append(probe);
  const parts = getComputedStyle(probe).color.match(/[\d.]+/g) ?? ["0", "0", "0"];
  probe.remove();
  return [Number(parts[0]) / 255, Number(parts[1]) / 255, Number(parts[2]) / 255];
}
function thud() {
  if (reduced) return;
  root.value?.animate([{ transform: "none" }, { transform: "translateY(2px) scale(0.994)" }, { transform: "none" }], {
    duration: 240,
    easing: "cubic-bezier(0.23, 1, 0.32, 1)",
  });
}
const recolor = () => ink?.recolor();
onMounted(() => {
  if (!canvas.value) return;
  ink = new PrInk(canvas.value, readColor, reduced, thud);
  if (!ink.ready) { ink = null; return; }
  ink.start(inkPrs(), { replay: !props.quiet });
  observer = new ResizeObserver(() => ink?.resize());
  observer.observe(canvas.value);
  themeWatch = matchMedia("(prefers-color-scheme: dark)");
  themeWatch.addEventListener("change", recolor);
});
onBeforeUnmount(() => {
  ink?.destroy();
  observer?.disconnect();
  themeWatch?.removeEventListener("change", recolor);
});
watch(
  () => ordered.value.map((pr) => `${pr.url}:${prMood(pr)}:${pr.check_summary?.success ?? 0}`).join("|"),
  () => ink?.update(inkPrs()),
);
watch(text, (next, previous) => {
  if (next.head === previous.head || reduced || !head.value) { shown.value = next; return; }
  const out = [{ opacity: 1, filter: "blur(0)", transform: "none" }, { opacity: 0, filter: "blur(2px)", transform: "translateY(-3px)" }];
  const inn = [{ opacity: 0, filter: "blur(2px)", transform: "translateY(4px)" }, { opacity: 1, filter: "blur(0)", transform: "none" }];
  head.value.animate(out, { duration: 120, easing: "ease-out" }).onfinish = () => {
    shown.value = next;
    head.value?.animate(inn, { duration: 220, easing: "cubic-bezier(0.23, 1, 0.32, 1)" });
    sub.value?.animate(inn, { duration: 260, delay: 40, easing: "cubic-bezier(0.23, 1, 0.32, 1)", fill: "backwards" });
  };
});
</script>
