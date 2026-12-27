<template>
  <div class="desktop-modal-backdrop" data-testid="share-room-backdrop" @mousedown.self="requestClose">
    <section ref="dialogElement" class="desktop-new-room-modal desktop-new-room-flow desktop-share-flow" role="dialog" aria-modal="true"
      aria-labelledby="share-room-title" data-testid="share-room-dialog" @keydown="handleKeydown">
      <NewRoomFrame tab="share" :tabs="[]" :show-tabs="false" :busy="running" :title="title" description="" heading-id="share-room-title" panel-id="share-room-panel">
        <template #header-actions>
          <button type="button" class="new-room-icon-button" aria-label="Close" :disabled="running" @click="requestClose"><X aria-hidden="true" /></button>
        </template>

        <p v-if="phase === 'loading'" class="new-room-hint" role="status">Checking this project…</p>

        <div v-else-if="phase === 'blocked'" class="desktop-share-blocked" role="alert">
          <p>{{ blockedMessage }}</p>
        </div>

        <form v-else-if="phase === 'form'" id="share-room-form" class="desktop-share-form" data-testid="share-room-form" @submit.prevent="start">
          <p class="desktop-share-lede">{{ lede }}</p>

          <template v-if="githubMode">
            <div v-if="context?.githubRepository" class="desktop-share-repo-fixed" data-testid="share-room-existing-origin">
              <GitHubMark aria-hidden="true" /><span>{{ context.githubRepository }}</span>
            </div>
            <template v-else>
              <div class="desktop-new-room-modes desktop-share-modes" role="group" aria-label="Repository">
                <button type="button" :aria-pressed="mode === 'new'" data-testid="share-room-mode-new" @click="mode = 'new'">New repository</button>
                <button type="button" :aria-pressed="mode === 'existing'" data-testid="share-room-mode-existing" @click="mode = 'existing'">Existing repository</button>
              </div>

              <div v-if="mode === 'new'" class="desktop-share-repo-row">
                <FilterDropdown v-if="ownerOptions.length > 1" class="desktop-room-picker desktop-share-owner" data-testid="share-room-owner"
                  :model-value="owner" label="Owner" :options="ownerOptions" @update:model-value="owner = $event">
                  <template #trigger="{ option }">
                    <CompanyAvatar :login="option?.label ?? owner" :avatar-url="avatarFor(option?.id ?? owner)" size="s" /><span>{{ option?.label ?? owner }}</span>
                  </template>
                  <template #option="{ option }">
                    <CompanyAvatar :login="option.label" :avatar-url="avatarFor(option.id)" size="s" /><span class="work-option-label">{{ option.label }}</span>
                  </template>
                </FilterDropdown>
                <span v-else class="desktop-share-owner-fixed"><CompanyAvatar :login="owner" :avatar-url="avatarFor(owner)" size="s" />{{ owner }}</span>
                <span class="desktop-share-slash" aria-hidden="true">/</span>
                <label class="desktop-share-name">
                  <span class="desktop-room-sr-only">Repository name</span>
                  <input ref="nameElement" v-model="name" type="text" maxlength="100" autocomplete="off" spellcheck="false"
                    :aria-invalid="Boolean(nameError)" data-testid="share-room-name" />
                </label>
              </div>
              <label v-else class="desktop-share-existing">
                <span class="desktop-room-sr-only">Repository</span>
                <input ref="existingElement" v-model="existing" type="text" placeholder="owner/name or GitHub link" autocomplete="off" spellcheck="false"
                  :aria-invalid="Boolean(nameError)" data-testid="share-room-existing" />
              </label>
              <p v-if="nameError" class="new-room-error" role="alert">{{ nameError }}</p>
            </template>
            <ul class="desktop-share-facts">
              <li><Lock aria-hidden="true" />{{ mode === 'new' && !context?.githubRepository ? 'Private. Only people you add on GitHub can join.' : 'People with access to the repository can join.' }}</li>
              <li><FolderLock aria-hidden="true" />Your files are not uploaded. Messages and tasks are.</li>
            </ul>
          </template>
          <ul v-else class="desktop-share-facts">
            <li><Lock aria-hidden="true" />Invite only. You choose who joins.</li>
            <li><Cloud aria-hidden="true" />Messages and tasks are uploaded to LetAgents.</li>
          </ul>
        </form>

        <ol v-else class="desktop-share-steps" data-testid="share-room-steps" aria-live="polite">
          <li v-for="step in steps" :key="step.id" :data-state="step.state" :data-testid="`share-room-step-${step.id}`">
            <span class="desktop-share-step-mark" aria-hidden="true">
              <Check v-if="step.state === 'done'" /><X v-else-if="step.state === 'error'" /><span v-else-if="step.state === 'running'" class="desktop-share-spinner" />
            </span>
            <span class="desktop-share-step-text">
              <span>{{ step.label }}</span>
              <small v-if="step.detail">{{ step.detail }}</small>
            </span>
          </li>
          <li v-if="phase === 'error'" class="desktop-share-step-error" role="alert">
            <p>{{ errorMessage }}</p>
            <p class="new-room-hint">Your messages are still on this device.</p>
          </li>
          <li v-if="phase === 'done'" class="desktop-share-done" role="status">
            {{ doneMessage }}
          </li>
        </ol>

        <template #footer>
          <template v-if="phase === 'form'">
            <button type="button" class="new-room-cancel desktop-room-draft-secondary" @click="requestClose">Cancel</button>
            <button type="submit" form="share-room-form" class="new-room-primary" :disabled="!canStart" data-testid="share-room-start">Share</button>
          </template>
          <template v-else-if="phase === 'error'">
            <button type="button" class="new-room-cancel desktop-room-draft-secondary" @click="requestClose">Close</button>
            <button type="button" class="new-room-primary" data-testid="share-room-retry" @click="run">Retry</button>
          </template>
          <template v-else-if="phase === 'done'">
            <button v-if="repositoryUrl" type="button" class="new-room-cancel desktop-room-draft-secondary" @click="openRepository">
              <GitHubMark aria-hidden="true" />Open on GitHub
            </button>
            <button ref="doneElement" type="button" class="new-room-primary" data-testid="share-room-done" @click="finish">Done</button>
          </template>
          <template v-else-if="phase === 'blocked'">
            <button type="button" class="new-room-primary" @click="requestClose">Close</button>
          </template>
          <template v-else>
            <button type="button" class="new-room-primary" disabled>{{ phase === 'loading' ? 'Share' : 'Sharing…' }}</button>
          </template>
        </template>
      </NewRoomFrame>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from "vue";
import { Check, Cloud, FolderLock, Lock, X } from "@lucide/vue";
import type { DesktopRoomInfo, DesktopRoomSnapshot, DesktopRoomStorageState, DesktopShareProjectContext } from "../../../../../../electron/ipc-types";
import NewRoomFrame from "../../../../../../../../shared/ui/NewRoomFrame.vue";
import FilterDropdown from "../../../../../../../../shared/ui/FilterDropdown.vue";
import CompanyAvatar from "../../company/CompanyAvatar.vue";
import GitHubMark from "../../company/GitHubMark.vue";
import { desktopIpc } from "../../../../ipc/index.js";
import { safeUserVisibleErrorDetail } from "../../../../domain/user-visible-error";
import { trapFocusInDialog } from "../modal-focus";

type StepId = "git" | "repository" | "origin" | "publish" | "cloud";
type StepState = "pending" | "running" | "done" | "error";
type Step = { id: StepId; label: string; state: StepState; detail?: string };

const props = defineProps<{ room: DesktopRoomInfo; storage: DesktopRoomStorageState }>();
const emit = defineEmits<{ close: []; shared: [snapshot: DesktopRoomSnapshot | null] }>();

const localRoomIdentifier = props.storage.localRoom?.roomIdentifier || props.room.identifier;
const phase = ref<"loading" | "blocked" | "form" | "running" | "error" | "done">("loading");
const context = ref<DesktopShareProjectContext | null>(null);
const mode = ref<"new" | "existing">("new");
const owner = ref("");
const owners = ref<{ id: string; label: string; avatarUrl: string | null }[]>([]);
const name = ref("");
const existing = ref("");
const steps = ref<Step[]>([]);
const errorMessage = ref("");
const repository = ref("");
const repositoryUrl = ref("");
const originAdded = ref(false);
const sharedSnapshot = ref<DesktopRoomSnapshot | null>(null);
const sharedCounts = ref<{ messages: number; tasks: number } | null>(null);
const dialogElement = ref<HTMLElement | null>(null);
const nameElement = ref<HTMLInputElement | null>(null);
const existingElement = ref<HTMLInputElement | null>(null);
const doneElement = ref<HTMLButtonElement | null>(null);

const running = computed(() => phase.value === "running");
const githubMode = computed(() => context.value?.status === "ready");
const ownerOptions = computed(() => owners.value.map(({ id, label }) => ({ id, label })));
const title = computed(() => phase.value === "done" ? "Shared" : "Share this room");
const lede = computed(() => githubMode.value
  ? "Your team joins this room through its GitHub repository. Agents and history come along."
  : "This room has no project folder. Sharing moves it to the cloud so the people you invite can join.");
const NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const parsedExisting = computed(() => parseRepository(existing.value));
const nameError = computed(() => {
  if (mode.value === "new") return name.value && !NAME.test(name.value.trim()) ? "Use letters, numbers, dots, dashes or underscores." : "";
  return existing.value.trim() && !parsedExisting.value ? "Enter owner/name, or paste the repository's GitHub link." : "";
});
const canStart = computed(() => {
  if (!githubMode.value || context.value?.githubRepository) return true;
  return mode.value === "new" ? Boolean(owner.value && NAME.test(name.value.trim())) : Boolean(parsedExisting.value);
});
const blockedMessage = computed(() => {
  const value = context.value;
  if (value?.status === "nested_repository") return `This folder is inside another Git repository (${value.detail}). Share the room from that repository instead.`;
  if (value?.status === "foreign_origin") return `This folder's origin is not on GitHub (${value.detail}). Only GitHub repositories can hold a shared room today.`;
  return errorMessage.value || "This room cannot be shared.";
});
const doneMessage = computed(() => {
  const counts = sharedCounts.value;
  const moved = counts && counts.messages + counts.tasks > 0
    ? `Moved ${plural(counts.messages, "message")} and ${plural(counts.tasks, "task")} to the cloud. `
    : "";
  return repository.value
    ? `${moved}People with access to ${repository.value} can now join this room.`
    : `${moved}Invite people from Room settings.`;
});

function plural(count: number, noun: string): string {
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

function parseRepository(value: string): string | null {
  const text = value.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
  const match = /^(?:(?:https?:\/\/|ssh:\/\/git@|git@)github\.com[/:])?([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/i.exec(text);
  return match ? `${match[1]}/${match[2]}` : null;
}

function avatarFor(id: string): string | null {
  return owners.value.find((entry) => entry.id === id)?.avatarUrl ?? null;
}

onMounted(async () => {
  try {
    const [shareContext, auth, organizations] = await Promise.all([
      desktopIpc.repos.getShareContext!(localRoomIdentifier),
      desktopIpc.auth.getStatus(),
      desktopIpc.organizations.list().catch(() => null),
    ]);
    context.value = shareContext;
    const login = auth.account?.login ?? "";
    owners.value = [
      ...(login ? [{ id: login, label: login, avatarUrl: auth.account?.avatarUrl ?? null }] : []),
      ...(organizations?.status === "ok" ? organizations.organizations.map((org) => ({ id: org.login, label: org.login, avatarUrl: org.avatar_url })) : []),
    ];
    owner.value = login;
    name.value = shareContext.suggestedName;
    phase.value = shareContext.status === "ready" || shareContext.status === "no_project" ? "form" : shareContext.status === "published" ? "form" : "blocked";
    if (shareContext.status === "published") context.value = { ...shareContext, status: "no_project" };
    await nextTick();
    nameElement.value?.focus();
    nameElement.value?.select();
  } catch (error) {
    errorMessage.value = safeUserVisibleErrorDetail(error, "This room cannot be shared right now.");
    phase.value = "blocked";
  }
});

function planSteps(): Step[] {
  const value = context.value;
  if (!value || value.status !== "ready") {
    return [
      { id: "publish", label: "Upload messages and tasks", state: "pending" },
      { id: "cloud", label: "Turn on cloud sync", state: "pending" },
    ];
  }
  const target = value.githubRepository ?? (mode.value === "new" ? `${owner.value}/${name.value.trim()}` : parsedExisting.value!);
  repository.value = target;
  repositoryUrl.value = `https://github.com/${target}`;
  // Create the repository before touching the folder. Git setup and the origin
  // then run back to back: a folder that is a Git repository without an origin
  // opens as a different local room, so that state must not outlive one step.
  return [
    ...(value.githubRepository || mode.value === "existing" ? [] : [{ id: "repository" as const, label: `Create private repository ${target}`, state: "pending" as const }]),
    ...(value.gitRepository ? [] : [{ id: "git" as const, label: "Set up Git in this folder", state: "pending" as const }]),
    ...(value.githubRepository ? [] : [{ id: "origin" as const, label: `Connect folder to ${target}`, state: "pending" as const }]),
    { id: "publish", label: "Upload messages and tasks", state: "pending" },
    { id: "cloud", label: "Turn on cloud sync", state: "pending" },
  ];
}

async function runStep(step: Step): Promise<void> {
  const repos = desktopIpc.repos;
  if (step.id === "git") {
    const result = await repos.prepareShareGit!(localRoomIdentifier);
    step.detail = result.initialized ? "New Git repository on branch main" : "Git was already set up";
  } else if (step.id === "repository") {
    const [ownerName, repoName] = repository.value.split("/");
    const created = await repos.createShareRepository!({ owner: ownerName, name: repoName });
    repository.value = created.fullName;
    repositoryUrl.value = created.htmlUrl;
    step.detail = "Empty and private";
  } else if (step.id === "origin") {
    const result = await repos.connectShareOrigin!(localRoomIdentifier, repository.value);
    originAdded.value = originAdded.value || result.added;
    step.detail = `origin → github.com/${result.fullName}`;
  } else if (step.id === "publish") {
    const result = await desktopIpc.chatStorage.publishLocalRoom(localRoomIdentifier);
    sharedCounts.value = { messages: result.syncedCount, tasks: result.syncedTaskCount };
    const skipped = result.skippedCount + result.skippedTaskCount;
    step.detail = result.syncedCount + result.syncedTaskCount + skipped === 0
      ? "Nothing to upload yet"
      : `${plural(result.syncedCount, "message")}, ${plural(result.syncedTaskCount, "task")}${skipped ? `, ${skipped} to retry later` : ""}`;
  } else {
    await desktopIpc.chatStorage.setRoomMode(localRoomIdentifier, "cloud");
    const storage = await desktopIpc.chatStorage.getRoomStorage(localRoomIdentifier);
    const cloudIdentifier = storage.localRoom?.cloudRoomIdentifier || localRoomIdentifier;
    sharedSnapshot.value = await desktopIpc.room?.getSnapshot?.(cloudIdentifier) ?? null;
    step.detail = "New messages go to the cloud";
  }
}

async function run(): Promise<void> {
  phase.value = "running";
  errorMessage.value = "";
  for (const step of steps.value) {
    if (step.state === "done") continue;
    step.state = "running";
    step.detail = undefined;
    try {
      await runStep(step);
      step.state = "done";
    } catch (error) {
      step.state = "error";
      errorMessage.value = safeUserVisibleErrorDetail(error, "This step failed.");
      phase.value = "error";
      return;
    }
  }
  phase.value = "done";
  await nextTick();
  doneElement.value?.focus();
}

function start(): void {
  if (!canStart.value) return;
  steps.value = planSteps();
  void run();
}

function finish(): void {
  emit("shared", sharedSnapshot.value);
}

async function requestClose(): Promise<void> {
  if (running.value) return;
  if (phase.value === "done") return finish();
  // An origin Share added for a repository the person typed is taken back, so
  // a failed attempt does not leave the folder pointing at the wrong place.
  if (phase.value === "error" && originAdded.value && mode.value === "existing") {
    await desktopIpc.repos.undoShareOrigin?.(localRoomIdentifier, repository.value).catch(() => undefined);
  }
  emit("close");
}

function openRepository(): void {
  if (repositoryUrl.value) void desktopIpc.app.openExternalUrl(repositoryUrl.value);
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape") {
    event.preventDefault();
    void requestClose();
    return;
  }
  if (dialogElement.value) trapFocusInDialog(event, dialogElement.value);
}
</script>
