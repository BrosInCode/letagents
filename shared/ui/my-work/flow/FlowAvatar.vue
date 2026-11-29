<template>
  <span class="flow-avatar" :data-size="size || 'row'" :data-kind="identity ? 'identity' : owner.kind">
    <!-- An agent's own picture (a robot character, initials or a small image) at the exact size. -->
    <AgentIdentityAvatar v-if="identity" :avatar="identity" :name="owner.name" :size="px" />
    <!-- Otherwise the person's GitHub picture, or the agent's provider icon. -->
    <ChatAvatar
      v-else
      :name="owner.kind === 'you' ? meName || 'You' : owner.name"
      :avatar-url="owner.kind === 'you' ? meAvatarUrl : null"
      :agent="owner.kind === 'agent'"
      :agent-key="card.agent?.agent_key"
      :provider="card.agent?.provider"
    />
    <!-- An agent with its own picture still shows what it runs on, as a small badge. -->
    <span v-if="identity && badgeIcon" class="flow-avatar-badge" aria-hidden="true"><img :src="badgeIcon" alt="" draggable="false" /></span>
    <!-- The live state is a coloured dot, in the agent inspector's colours. -->
    <span v-if="state" class="flow-avatar-state" :data-tone="state.tone" role="img" :aria-label="state.label" :title="state.label" />
  </span>
</template>
<script setup lang="ts">
import { computed } from "vue";
import type { MyWorkCard } from "../../../ticket-connectors.mjs";
import { normalizeAgentAvatar } from "../../../agent-avatar.mjs";
import ChatAvatar from "../../ChatAvatar.vue";
import AgentIdentityAvatar from "../../agent-identity/AgentAvatar.vue";
import codex from "../../../../apps/desktop/renderer/src/assets/harness-icons/codex.png";
import claude from "../../../../apps/desktop/renderer/src/assets/harness-icons/claude-code.png";
import cursor from "../../../../apps/desktop/renderer/src/assets/harness-icons/cursor.png";
import antigravity from "../../../../apps/desktop/renderer/src/assets/harness-icons/antigravity.png";
import opencode from "../../../../apps/desktop/renderer/src/assets/harness-icons/opencode.svg";
import { flowOwner, type FlowStateTone } from "./model";

const props = defineProps<{
  card: MyWorkCard;
  /** The live state of the agent, or of the person's session on this computer. */
  state?: { tone: FlowStateTone; label: string } | null;
  meName?: string | null;
  meAvatarUrl?: string | null;
  size?: "row" | "panel";
}>();
const ICONS: Record<string, string> = { codex, claude, claudecode: claude, cursor, antigravity, opencode, openmodel: opencode };
const owner = computed(() => flowOwner(props.card));
const px = computed(() => (props.size === "panel" ? 28 : 22));
const identity = computed(() => (owner.value.kind === "agent" ? normalizeAgentAvatar(props.card.agent?.avatar) : null));
const badgeIcon = computed(() => ICONS[(props.card.agent?.provider || "").split(":")[0]!.toLowerCase().replace(/[^a-z0-9]/g, "")] ?? null);
</script>
