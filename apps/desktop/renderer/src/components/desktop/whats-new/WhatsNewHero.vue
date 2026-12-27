<template>
  <header class="whats-new-hero" :data-fallback="ink.fallback.value" @pointermove="ink.stir">
    <canvas v-if="!ink.fallback.value" ref="sceneCanvas" class="whats-new-ink" :data-veiled="ink.veiled.value" aria-hidden="true" />
    <OnboardingStaticMark v-else class="whats-new-static-mark" />
    <div class="whats-new-hero-copy">
      <p class="whats-new-eyebrow">What's new</p>
      <h2 id="whats-new-title">{{ headline }}</h2>
      <p class="whats-new-meta">
        <span>LetAgents {{ version }}</span>
        <template v-if="date"><span aria-hidden="true">·</span><span>{{ date }}</span></template>
        <span v-if="since" class="whats-new-since">Since {{ since }}</span>
      </p>
    </div>
  </header>
</template>

<script setup lang="ts">
import { ref } from "vue";
import OnboardingStaticMark from "../onboarding/OnboardingStaticMark.vue";
import { useInkScene, type InkMarkPlacement } from "../../../../../../../shared/ui/ink/useInkScene";

defineProps<{
  headline: string;
  version: string;
  date: string;
  /** The version before the update, shown when the sheet covers more than one release. */
  since?: string | null;
}>();

// The house "Two inks" scene: the mark forms at the right while the text
// reads on the left. It draws only while it forms, is stirred or pulses,
// and falls back to the still mark without fast WebGL.
const sceneCanvas = ref<HTMLCanvasElement | null>(null);
const ink = useInkScene({
  canvas: sceneCanvas,
  placeMark: (): InkMarkPlacement => ({ center: [.83, .5], height: .6 }),
  light: () => true,
  leaving: () => null,
});

defineExpose({
  /** A ring of light from the mark and a mint stream toward `target`. */
  pulseToward: (target: Element) => ink.pulseToward(target),
});
</script>
