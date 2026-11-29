<template>
  <MyWorkFlow
    :api="api"
    :tasks-changed-at="tasksChangedAt"
    :connected="connected"
    :me-name="viewer?.name ?? null"
    :me-avatar-url="viewer?.avatar_url ?? null"
    @open-card="(room, task) => emit('open-card', room, task)"
    @open-thread="(room, thread) => emit('open-thread', room, thread)"
    ><template #navigation><slot name="navigation" /></template
  ></MyWorkFlow>
</template>
<script setup lang="ts">
import MyWorkFlow from "../../../../../../../shared/ui/my-work/flow/MyWorkFlow.vue";
import type { MyWorkApi } from "../../../../../../../shared/ui/my-work/types";
import { desktopBridgeUpgradeMessage, desktopIpc } from "../../../ipc/index";
import { useMessageViewer } from "../../../composables/useRoomMessageReactions";
defineProps<{
  tasksChangedAt: Readonly<Record<string, string | null>>;
  connected: boolean;
}>();
const emit = defineEmits<{
  "open-card": [roomId: string, taskId: string];
  "open-thread": [roomId: string, threadRootId: string];
}>();
// The signed-in person: their GitHub picture shows on their own work.
const viewer = useMessageViewer();
const askNeedsMe = desktopIpc.room?.askMyWorkNeedsMe;
const localSessions = desktopIpc.room?.getMyWorkLocalSessions;
const openLocalSession = desktopIpc.room?.openMyWorkLocalSession;
const api: MyWorkApi = {
  read: (query) => {
    const read = desktopIpc.room?.getMyWork;
    if (!read) return Promise.reject(new Error(desktopBridgeUpgradeMessage()));
    return read(query);
  },
  mentions: (card) =>
    desktopIpc.room.getTaskMentions(card.room_id, card.task_id),
  ...(askNeedsMe
    ? {
        askNeedsMe: (
          card: Parameters<NonNullable<MyWorkApi["askNeedsMe"]>>[0],
        ) => askNeedsMe(card.room_id, card.task_id),
      }
    : {}),
  // Sessions on this computer: read and opened by the main process, never sent to the server.
  ...(localSessions ? { localSessions: () => localSessions() } : {}),
  ...(openLocalSession
    ? {
        openSession: (session: Parameters<NonNullable<MyWorkApi["openSession"]>>[0]) =>
          openLocalSession(session.provider, session.id),
      }
    : {}),
};
</script>
