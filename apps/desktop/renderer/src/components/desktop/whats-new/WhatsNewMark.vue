<template>
  <!-- The LetAgents mark in its two inks: the strokes draw in once, then the dot lights. -->
  <svg class="whats-new-mark" viewBox="-14 -14 156 156" aria-hidden="true">
    <defs>
      <!-- In the drawing's own units: a box-relative gradient paints nothing on the flat crossbar. -->
      <linearGradient :id="gradientId" gradientUnits="userSpaceOnUse" x1="0" y1="128" x2="128" y2="0">
        <stop class="whats-new-mark-warm" offset="0" />
        <stop class="whats-new-mark-middle" offset=".45" />
        <stop class="whats-new-mark-mint" offset="1" />
      </linearGradient>
    </defs>
    <g class="whats-new-mark-strokes" :stroke="`url(#${gradientId})`">
      <path pathLength="1" style="--stroke: 0" d="M128 81V93C128 112.33 112.33 128 93 128H35C15.67 128 0 112.33 0 93V35C0 15.67 15.67 0 35 0" />
      <path pathLength="1" style="--stroke: 1" d="M35 0H93C112.33 0 128 15.67 128 35V47" />
      <path pathLength="1" style="--stroke: 2" d="M34 95L64 27L94 95" />
      <path pathLength="1" style="--stroke: 3" d="M46 68H82" />
    </g>
    <circle class="whats-new-mark-dot" cx="128" cy="64" r="9" />
  </svg>
</template>

<script setup lang="ts">
import { useId } from "vue";

// Each mark needs its own gradient id: a page can show more than one.
const gradientId = `whats-new-mark-${useId()}`;
</script>
