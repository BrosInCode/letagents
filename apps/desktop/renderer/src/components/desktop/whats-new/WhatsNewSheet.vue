<template>
  <DesktopDialogShell
    :open="open"
    aria-labelledby="whats-new-title"
    backdrop-class="desktop-task-modal-backdrop whats-new-backdrop"
    panel-class="whats-new-sheet"
    close-class="whats-new-close"
    close-label="Close What's new"
    initial-focus=".whats-new-done"
    test-id="whats-new-sheet"
    @close="$emit('close')"
  >
    <WhatsNewHero
      v-if="latest"
      ref="hero"
      :headline="latest.headline"
      :version="latest.version"
      :date="formatReleaseDate(latest.date)"
      :since="releases.length > 1 ? previousVersion : null"
    />

    <div class="whats-new-body">
      <section
        v-for="(release, releaseIndex) in releases"
        :key="release.version"
        class="whats-new-release"
        :data-open="releaseOpen(release, releaseIndex)"
        :data-single="releases.length === 1"
      >
        <button
          v-if="releases.length > 1"
          class="whats-new-release-head"
          type="button"
          :aria-expanded="releaseOpen(release, releaseIndex)"
          :aria-controls="`whats-new-items-${release.version}`"
          @click="toggle(release.version, releaseIndex)"
        >
          <span class="whats-new-release-version">{{ release.version }}</span>
          <span class="whats-new-release-summary">{{ release.items.length === 1 ? release.items[0]!.title : `${release.items.length} changes` }}</span>
          <span class="whats-new-release-date">{{ formatReleaseDate(release.date) }}</span>
          <ChevronDown class="whats-new-chevron" aria-hidden="true" />
        </button>
        <div class="whats-new-items-frame">
          <div :id="`whats-new-items-${release.version}`" :inert="!releaseOpen(release, releaseIndex)">
            <ReleaseNotes :release="release" @action="act" @action-pointer="pulse" />
          </div>
        </div>
      </section>
    </div>

    <footer class="whats-new-footer">
      <button class="ghost-button whats-new-notes" type="button" @click="$emit('open-release-notes', latest?.version ?? '')">
        <span>Full release notes</span>
        <ArrowUpRight aria-hidden="true" />
      </button>
      <button class="primary-button whats-new-done" type="button" @click="$emit('close')">Done</button>
    </footer>
  </DesktopDialogShell>
</template>

<script setup lang="ts">
import { ArrowUpRight, ChevronDown } from "@lucide/vue";
import { computed, reactive, ref } from "vue";
import DesktopDialogShell from "../content/DesktopDialogShell.vue";
import WhatsNewHero from "./WhatsNewHero.vue";
import ReleaseNotes from "./ReleaseNotes.vue";
import { formatReleaseDate, type WhatsNewRelease, type WhatsNewTarget } from "../../../domain/whats-new";
import "./whats-new.css";

const props = defineProps<{
  open: boolean;
  /** Newest first: the release this app runs, then any it skipped. */
  releases: WhatsNewRelease[];
  /** The version this app ran before the update, when it is known. */
  previousVersion?: string | null;
}>();

const emit = defineEmits<{
  close: [];
  action: [target: WhatsNewTarget];
  "open-release-notes": [version: string];
}>();

const latest = computed(() => props.releases[0] ?? null);
const hero = ref<InstanceType<typeof WhatsNewHero> | null>(null);

// The newest release is open; an older one opens on a click.
const toggled = reactive<Record<string, boolean>>({});
function releaseOpen(release: WhatsNewRelease, index: number): boolean {
  return toggled[release.version] ?? index === 0;
}
function toggle(version: string, index: number): void {
  toggled[version] = !(toggled[version] ?? index === 0);
}

function act(target: WhatsNewTarget): void {
  emit("action", target);
  emit("close");
}

function pulse(event: PointerEvent): void {
  if (event.pointerType === "mouse") hero.value?.pulseToward(event.currentTarget as Element);
}
</script>
