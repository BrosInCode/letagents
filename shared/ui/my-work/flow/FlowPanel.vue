<template>
  <div class="flow-panel-inner" data-testid="my-work-panel">
    <header class="flow-panel-top">
      <span><WorkIcon name="folder" />{{ card.room_name }}</span>
      <button type="button" class="flow-icon-button" aria-label="Close work details" @click="emit('close')">
        <WorkIcon name="close" />
      </button>
    </header>
    <div class="flow-panel-body">
      <div class="flow-source">
        <span>{{ source }}</span><span aria-hidden="true">·</span><span>{{ flowKey(card) }}</span
        ><span aria-hidden="true">·</span><span class="flow-state" :data-tone="flowTone(card)">{{ flowStatus(card) }}</span>
      </div>
      <h2 :id="titleId">{{ card.title }}</h2>
      <div v-if="needs && !(needs.ci && card.pull_requests.length)" class="flow-attention">{{ needs.text }}</div>
      <PrStateCard v-if="card.pull_requests.length" :prs="card.pull_requests" :quiet="quiet" />
      <section class="flow-section" :aria-label="`Assigned to ${owner.kind === 'you' ? 'you' : owner.name}`">
        <div class="flow-person">
          <FlowAvatar :card="card" :state="state" :me-name="meName" :me-avatar-url="meAvatarUrl" size="panel" />
          <div>
            <b>{{ owner.kind === "you" ? "You" : owner.name }}</b
            ><small v-if="owner.kind === 'you'">{{ ownerNote }}</small>
          </div>
        </div>
      </section>
      <section v-if="session" class="flow-section" aria-label="Session on this computer" data-testid="my-work-panel-session">
        <h3>Session on this Mac</h3>
        <div class="flow-session">
          <ChatAvatar :name="sessionProviderLabel(session.provider)" agent :provider="session.provider" />
          <span
            ><b>{{ sessionTitle(session) }}</b
            ><small :data-working="session.state === 'working'">{{ sessionLine }}</small></span
          >
          <button v-if="canOpenSession" type="button" class="flow-text-button" :disabled="opening" @click="emit('open-session', session)">
            Open <WorkIcon name="external" />
          </button>
        </div>
        <p v-if="sessionError" class="flow-error" role="alert">{{ sessionError }}</p>
      </section>
      <section class="flow-section" aria-label="Details">
        <h3>Details</h3>
        <dl class="flow-facts">
          <div><dt>Last change</dt><dd>{{ workDate(card.updated_at) }}<template v-if="sinceText(card.updated_at, now)"> · {{ sinceText(card.updated_at, now) }}</template></dd></div>
          <div v-if="card.provider"><dt>Board</dt><dd>{{ card.room_name }} · {{ card.task_id.replace(/^task_/, "T") }}</dd></div>
          <div v-if="card.provider && card.ticket_assignee_label"><dt>{{ trackerName }} assignee</dt><dd>{{ card.ticket_assignee_label }}</dd></div>
          <div v-if="card.threads.count"><dt>Threads</dt><dd>{{ card.threads.count }}</dd></div>
        </dl>
      </section>
    </div>
    <footer class="flow-panel-foot">
      <a v-if="ticketUrl" class="flow-button" :href="ticketUrl" target="_blank" rel="noopener noreferrer"
        >Open in {{ trackerName }} <WorkIcon name="external"
      /></a>
      <button type="button" class="flow-button primary" data-testid="my-work-open-room" @click="emit('open-card', card)">
        Open in room
      </button>
    </footer>
  </div>
</template>
<script setup lang="ts">
import { computed } from "vue";
import { TRACKER_PROVIDER_LABELS, type MyWorkCard, type MyWorkLocalSession } from "../../../ticket-connectors.mjs";
import ChatAvatar from "../../ChatAvatar.vue";
import WorkIcon from "../WorkIcon.vue";
import { safeWorkUrl, sessionProviderLabel, sessionTitle, workDate } from "../model";
import PrStateCard from "./PrStateCard.vue";
import { agentState, flowKey, flowNeeds, flowOwner, flowStatus, flowTone, sessionState, sinceText } from "./model";
import FlowAvatar from "./FlowAvatar.vue";

const props = defineProps<{
  card: MyWorkCard;
  titleId: string;
  now: number;
  session: MyWorkLocalSession | null;
  meName?: string | null;
  meAvatarUrl?: string | null;
  canOpenSession: boolean;
  opening: boolean;
  sessionError: string;
  /** Opened from the keyboard (or with reduced motion): no replay, no drawn-in icons. */
  quiet?: boolean;
}>();
const emit = defineEmits<{
  close: [];
  "open-card": [card: MyWorkCard];
  "open-session": [session: MyWorkLocalSession];
}>();

const labels: Readonly<Record<string, string>> = TRACKER_PROVIDER_LABELS;
const trackerName = computed(() => (props.card.provider ? labels[props.card.provider] ?? props.card.provider : ""));
const source = computed(() => (props.card.provider ? `${trackerName.value} ticket` : "Board task"));
const owner = computed(() => flowOwner(props.card));
/** The colour on the avatar: the agent's live state, or the person's session on this computer. */
const state = computed(() => (owner.value.kind === "agent" ? agentState(props.card, props.now) : sessionState(props.session)));
const needs = computed(() => flowNeeds(props.card));
const ticketUrl = computed(() => (props.card.provider ? safeWorkUrl(props.card.ticket_url) : null));
const ownerNote = computed(() => {
  return props.card.assigned_via === "tracker" ? `${trackerName.value || "Tracker"} assignee` : "Assigned on the board";
});
const sessionLine = computed(() => {
  const session = props.session;
  if (!session) return "";
  if (session.state === "working") return "Working now";
  if (session.state === "needs_you") return "Waits for you";
  return `Idle for ${age(session.lastActivityAt)}`;
});
function age(value: string | null | undefined): string {
  const at = value ? Date.parse(value) : NaN;
  if (!Number.isFinite(at)) return "a while";
  const minutes = Math.max(1, Math.round((props.now - at) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h`;
  return `${Math.round(hours / 24)} d`;
}
</script>
