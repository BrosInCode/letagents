<template>
  <Teleport to="body">
    <div
      v-if="open && activeSession"
      class="desktop-reasoning-inspector-backdrop"
      @click.self="emit('close')"
    >
      <section
        ref="dialogElement"
        class="desktop-reasoning-inspector"
        :data-live="streamState === 'live'"
        role="dialog"
        aria-modal="true"
        :aria-labelledby="titleId"
        tabindex="-1"
        @keydown.esc.prevent="emit('close')"
      >
        <header class="desktop-reasoning-inspector-header">
          <div>
            <span class="desktop-reasoning-inspector-eyebrow">Agent progress</span>
            <h3 :id="titleId">{{ heading }}</h3>
            <p>{{ subtitle }}</p>
          </div>
          <div class="desktop-reasoning-inspector-actions">
            <span class="desktop-reasoning-freshness" :data-state="streamState" :title="streamDescription">
              <span
                v-if="streamState === 'live'"
                class="desktop-reasoning-freshness-dot"
                aria-hidden="true"
              />
              {{ streamLabel }}
            </span>
            <button type="button" @click="emit('close')">Close</button>
          </div>
        </header>

        <div class="desktop-reasoning-inspector-body">
          <section class="desktop-reasoning-summary" :data-updating="recentlyUpdated">
            <span>Current summary</span>
            <p>{{ currentSummary }}</p>
          </section>

          <dl v-if="structuredFields.length" class="desktop-reasoning-field-grid">
            <div
              v-for="field in structuredFields"
              :key="field.label"
              class="desktop-reasoning-field"
              :data-kind="field.kind"
            >
              <dt>{{ field.label }}</dt>
              <dd>{{ field.value }}</dd>
            </div>
          </dl>

          <section class="desktop-reasoning-timeline-section">
            <header>
              <div>
                <span>Timeline</span>
                <h4>{{ timelineEntries.length }} updates</h4>
              </div>
              <p v-if="detailError">{{ detailError }}</p>
              <p v-else-if="isLoadingDetail">Loading progress updates...</p>
            </header>

            <ol v-if="timelineEntries.length" class="desktop-reasoning-timeline">
              <li
                v-for="entry in timelineEntries"
                :key="entry.id"
                class="desktop-reasoning-timeline-entry"
                :data-current="entry.current"
                :data-updating="entry.current && recentlyUpdated"
              >
                <div>
                  <strong>{{ entry.label }}</strong>
                  <time>{{ formatTimestamp(entry.timestamp) }}</time>
                </div>
                <p>{{ entry.text }}</p>
              </li>
            </ol>
            <p v-else-if="!isLoadingDetail" class="desktop-reasoning-empty">
              No detailed progress updates have been shared for this stream yet.
            </p>
          </section>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useNow } from "../../../composables/useNow";
import type {
  DesktopReasoningSession,
  DesktopReasoningSnapshot,
  DesktopReasoningUpdate,
} from "../../../../../electron/ipc-types";
import { displayNameFromActor } from "../../../domain/agents";
import {
  buildReasoningSnapshot,
  classifyReasoningStream,
  currentReasoningEntry,
  orderTimelineEntries,
  reasoningUpdateEntry,
  snapshotTimelineEntries,
  type ReasoningTimelineEntry,
} from "../../../../../../../shared/ui/reasoning/reasoning-trace";
import { formatShortDateTime, timestampValue } from "../../../domain/time";
import { desktopIpc } from "../../../ipc/index.js";
import { safeUserVisibleErrorDetail } from "../../../domain/user-visible-error";

interface ReasoningField {
  label: string;
  value: string;
  kind: "normal" | "blocker" | "confidence" | "status";
}

const props = defineProps<{
  open: boolean;
  roomIdentifier: string;
  session: DesktopReasoningSession | null;
}>();

const emit = defineEmits<{
  close: [];
}>();

const dialogElement = ref<HTMLElement | null>(null);
const detailSession = ref<DesktopReasoningSession | null>(null);
const detailUpdates = ref<DesktopReasoningUpdate[]>([]);
const isLoadingDetail = ref(false);
const detailError = ref<string | null>(null);
const recentlyUpdated = ref(false);
let fetchSerial = 0;
let livePulseTimer: ReturnType<typeof setTimeout> | null = null;
// One shared 30 s clock, running only while the modal is open.
const now = useNow(30_000, () => props.open);

const activeSession = computed(() => detailSession.value || props.session);
const titleId = computed(() => `desktop-reasoning-${sanitizeId(activeSession.value?.id || "stream")}`);
const actorName = computed(() => displayNameFromActor(activeSession.value?.actorLabel || ""));
const heading = computed(() =>
  activeSession.value?.title
  || activeSession.value?.latestPayload?.goal
  || activeSession.value?.summary
  || `${actorName.value} reasoning`
);
const subtitle = computed(() => {
  const parts = [actorName.value];
  if (activeSession.value?.taskId) parts.push(activeSession.value.taskId);
  const updatedAt = formatTimestamp(activeSession.value?.updatedAt || activeSession.value?.createdAt || null);
  if (updatedAt !== "unknown") parts.push(`Updated ${updatedAt}`);
  return parts.join(" · ");
});

const currentSnapshot = computed(() =>
  buildReasoningSnapshot<DesktopReasoningSnapshot>(activeSession.value) as DesktopReasoningSnapshot | null
);

const currentSummary = computed(() =>
  currentSnapshot.value?.summary
  || activeSession.value?.summary
  || "No progress summary yet."
);

const structuredFields = computed<ReasoningField[]>(() => {
  const snapshot = currentSnapshot.value;
  if (!snapshot) return [];
  const fields: ReasoningField[] = [];
  pushField(fields, "Goal", snapshot.goal);
  pushField(fields, "Checking", snapshot.checking);
  pushField(fields, "Hypothesis", snapshot.hypothesis);
  pushField(fields, "Blocker", snapshot.blocker, "blocker");
  pushField(fields, "Next action", snapshot.next_action);
  pushField(fields, "Milestone", snapshot.milestone);
  pushField(fields, "Status", snapshot.status, "status");
  if (typeof snapshot.confidence === "number") {
    pushField(fields, "Confidence", `${Math.round(snapshot.confidence * 100)}%`, "confidence");
  }
  return fields;
});

const timelineEntries = computed<ReasoningTimelineEntry[]>(() => {
  const updateEntries = detailUpdates.value
    .map((update) => reasoningUpdateEntry({ ...update, payloadSummary: update.payload?.summary }))
    .filter((entry) => entry.text.trim());
  if (updateEntries.length) {
    return orderTimelineEntries([...updateEntries, ...currentLiveTimelineEntry.value]);
  }

  const session = activeSession.value;
  const snapshot = currentSnapshot.value;
  if (!session || !snapshot) return [];
  // One timestamp for every field, so keep the field order (Summary, Goal, ...).
  return snapshotTimelineEntries(session.id, snapshot, session.summary, session.updatedAt || session.createdAt);
});

const currentLiveTimelineEntry = computed<ReasoningTimelineEntry[]>(() => {
  const session = activeSession.value;
  const snapshot = currentSnapshot.value;
  if (!session) return [];
  return currentReasoningEntry(
    session.id,
    snapshot?.status || session.status,
    String(snapshot?.summary || session.summary || ""),
    session.updatedAt || session.createdAt,
  );
});

const streamClassification = computed(() => {
  const snapshot = currentSnapshot.value;
  return classifyReasoningStream({
    status: snapshot?.status || activeSession.value?.status,
    summary: snapshot?.summary,
    checking: snapshot?.checking,
    nextAction: snapshot?.next_action,
    updatedAt: activeSession.value?.updatedAt || activeSession.value?.createdAt,
    now: now.value,
  });
});
const streamState = computed(() => streamClassification.value.state);
const streamLabel = computed(() => streamClassification.value.label);
const streamDescription = computed(() => streamClassification.value.description);

watch(() => props.open, (next) => {
  if (!next) {
    detailSession.value = null;
    detailUpdates.value = [];
    detailError.value = null;
    isLoadingDetail.value = false;
    recentlyUpdated.value = false;
    if (livePulseTimer) {
      clearTimeout(livePulseTimer);
      livePulseTimer = null;
    }
    return;
  }
  void nextTick(() => dialogElement.value?.focus());
});


watch(
  () => props.session,
  (nextSession) => {
    if (!nextSession || !props.open) return;
    if (detailSession.value?.id === nextSession.id) {
      detailSession.value = { ...detailSession.value, ...nextSession };
    }
  }
);

watch(
  () => [
    props.session?.id,
    props.session?.updatedAt,
    props.session?.summary,
    props.session?.latestPayload?.summary,
    props.session?.latestPayload?.checking,
    props.session?.latestPayload?.next_action,
  ].join("|"),
  () => {
    if (!props.open || !props.session) return;
    recentlyUpdated.value = true;
    if (livePulseTimer) clearTimeout(livePulseTimer);
    livePulseTimer = setTimeout(() => {
      recentlyUpdated.value = false;
      livePulseTimer = null;
    }, 1000);
  }
);

watch(
  () => [props.open, props.roomIdentifier, props.session?.id] as const,
  async ([isOpen, roomIdentifier, sessionId]) => {
    if (!isOpen || !roomIdentifier || !sessionId) return;
    const serial = ++fetchSerial;
    isLoadingDetail.value = true;
    detailError.value = null;
    const previousSessionId = detailSession.value?.id || props.session?.id || null;
    if (!detailSession.value) {
      detailSession.value = props.session;
    }
    if (previousSessionId !== sessionId) {
      detailUpdates.value = [];
    }
    if (sessionId.startsWith("pending-agent-reasoning:")) {
      isLoadingDetail.value = false;
      return;
    }
    try {
      const result = await desktopIpc.room.getReasoningSession(roomIdentifier, sessionId);
      if (serial !== fetchSerial) return;
      detailSession.value = result.session;
      detailUpdates.value = [...result.updates].sort((left, right) =>
        timestampValue(left.createdAt) - timestampValue(right.createdAt)
        || left.id.localeCompare(right.id)
      );
    } catch (error) {
      if (serial !== fetchSerial) return;
      detailSession.value = props.session;
      detailError.value = safeUserVisibleErrorDetail(error, "Could not load reasoning details.");
    } finally {
      if (serial === fetchSerial) isLoadingDetail.value = false;
    }
  },
  { immediate: true }
);

function pushField(
  fields: ReasoningField[],
  label: string,
  value: string | null | undefined,
  kind: ReasoningField["kind"] = "normal"
): void {
  const normalized = String(value || "").trim();
  if (!normalized) return;
  fields.push({ label, value: normalized, kind });
}

function sanitizeId(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]+/g, "-") || "stream";
}

function formatTimestamp(value: string | null | undefined): string {
  return formatShortDateTime(value) ?? "unknown";
}
</script>
