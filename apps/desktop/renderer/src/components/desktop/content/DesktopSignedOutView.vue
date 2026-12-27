<template>
  <!--
    Signed out: the app's lock screen. The two inks of the welcome, already formed, over one
    quiet column. While GitHub waits, the code itself takes the place of the button.
  -->
  <section ref="root" class="signed-out" data-testid="desktop-signed-out-view" :data-fallback="ink.fallback.value"
    :data-state="state" @pointermove="ink.stir">
    <canvas v-if="!ink.fallback.value" ref="sceneCanvas" class="signed-out-scene" :data-veiled="ink.veiled.value" aria-hidden="true" />
    <OnboardingStaticMark v-else class="signed-out-static-mark" :style="staticMarkStyle" />
    <!-- The app's film grain (Settings → Styling → Backgrounds), over the ink as on the room loader. -->
    <div class="signed-out-grain" aria-hidden="true" />
    <div class="signed-out-drag" aria-hidden="true" />

    <div class="signed-out-column">
      <h1 ref="titleEl" class="signed-out-title"><span>{{ title }}</span></h1>
      <p class="signed-out-lede">{{ lede }}</p>

      <!-- Every state shares one box of one height, so nothing above or below it moves. -->
      <div class="signed-out-stage">
        <Transition name="stage" mode="out-in" @before-leave="noteFocus" @after-enter="restoreFocus">
          <div v-if="state === 'waiting' && pending" key="code" class="stage-code" role="status" aria-live="polite">
            <p class="code-label">Enter this code on GitHub</p>
            <button type="button" class="code" data-testid="signed-out-device-code"
              :aria-label="copyState === 'copied' ? 'Approval code copied' : copyState === 'failed' ? 'Could not copy the code' : `Copy the code ${pending.userCode}`"
              @click="copyCode(pending.userCode)">
              <span v-for="(char, index) in codeChars" :key="`${pending.requestId}-${index}`" class="code-char"
                :class="{ 'code-dash': char === '-' }" :style="{ animationDelay: `${index * 32}ms` }">{{ char === "-" ? "–" : char }}</span>
            </button>
            <!-- What is left of the code's time, as a hairline that runs out. -->
            <span class="code-time" aria-hidden="true">
              <i :key="pending.requestId" :style="timeStyle" />
            </span>
            <p class="code-actions">
              <button type="button" class="link" @click="copyCode(pending.userCode)">
                <span class="link-swap"><Transition name="swap" mode="out-in"><span :key="copyState">{{ copyLabel }}</span></Transition></span>
              </button>
              <span aria-hidden="true">·</span>
              <button type="button" class="link" data-testid="signed-out-open-github"
                @click="emit('open-verification', pending.verificationUri)">Open GitHub</button>
              <span aria-hidden="true">·</span>
              <button type="button" class="link" data-testid="signed-out-cancel" @click="cancel">Cancel</button>
            </p>
            <!-- Retries, a browser that did not open, a cancel that did not reach GitHub. -->
            <p v-if="feedback" class="stage-note stage-note-code" data-testid="signed-out-auth-feedback">{{ feedback }}</p>
          </div>

          <div v-else-if="state === 'success'" key="done" class="stage-done" role="status" aria-live="polite">
            <span class="done-avatar">
              <img v-if="account?.avatarUrl" :src="account.avatarUrl" alt="">
              <Check v-else aria-hidden="true" />
            </span>
            <p>{{ account ? `Signed in as ${account.login}` : "Signed in" }}</p>
          </div>

          <div v-else key="start" class="stage-start">
            <button type="button" class="start" :data-busy="state === 'opening'" data-testid="signed-out-start-auth"
              :aria-disabled="state === 'opening'" :aria-busy="state === 'opening'" @click="start">
              <span class="start-label">
                <Transition name="swap" mode="out-in">
                  <span v-if="state === 'opening'" key="opening" class="start-inner"><i class="start-pulse" aria-hidden="true" />Making a code…</span>
                  <span v-else key="idle" class="start-inner"><GitHubMark aria-hidden="true" />Continue with GitHub</span>
                </Transition>
              </span>
            </button>
            <p v-if="state === 'failed'" class="stage-note" role="status" aria-live="polite" data-testid="signed-out-auth-feedback">{{ notice }}</p>
          </div>
        </Transition>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { Check } from "@lucide/vue";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { DesktopAuthStatus } from "../../../../../electron/ipc-types";
import { copyTextToClipboard } from "../../../../../../../shared/ui/clipboard";
import { useInkScene } from "../../../../../../../shared/ui/ink/useInkScene";
import GitHubMark from "../onboarding/GitHubMark.vue";
import OnboardingStaticMark from "../onboarding/OnboardingStaticMark.vue";

const props = defineProps<{
  authStatus: DesktopAuthStatus | null;
  busy: boolean;
  /** Why the last sign-in did not finish (denied, expired, network). */
  feedback: string | null;
  /** The app is signed in and waits for this screen to let go (`continue`). */
  closing?: boolean;
}>();
const emit = defineEmits<{
  "start-auth": [];
  "cancel-auth": [];
  "open-verification": [url: string];
  /** Signed in and the ink has let go: the app can take over. */
  continue: [];
}>();

const sceneCanvas = ref<HTMLCanvasElement | null>(null);
const root = ref<HTMLElement | null>(null);
const titleEl = ref<HTMLElement | null>(null);
const leaving = ref(false);

/**
 * The mark sits a fixed gap above the greeting, as large as the room above it allows
 * (96-180 px, a fifth of the window at most), so it never crowds the words.
 */
const mark = ref({ center: 0, size: 0 });
function measureMark(): { center: number; size: number; height: number } | null {
  const box = root.value?.getBoundingClientRect();
  const title = titleEl.value?.getBoundingClientRect();
  if (!box?.height || !title) return null;
  const top = title.top - box.top;
  const size = Math.max(72, Math.min(180, box.height * .2, top - 40 - 40));
  const center = top - 40 - size / 2;
  mark.value = { center, size };
  return { center, size, height: box.height };
}
const staticMarkStyle = computed(() => mark.value.size
  ? { top: `${mark.value.center}px`, width: `${mark.value.size * 1.19}px`, height: `${mark.value.size * 1.19}px` }
  : undefined);

// A returning person has seen the opening: the mark is already formed, and it rests.
// Nothing draws until the pointer stirs it or a sign-in is under way.
const ink = useInkScene({
  canvas: sceneCanvas,
  placeMark: () => {
    const placed = measureMark();
    return placed ? { center: [.5, 1 - placed.center / placed.height], height: placed.size / placed.height } : { center: [.5, .7], height: .2 };
  },
  formed: true,
  // Pure black, as the room loader that follows.
  water: [0, 0, 0],
  light: () => matchMedia("(max-width: 760px)").matches,
  leaving: () => (leaving.value ? "success" : null),
});

// ---- Words: a greeting for the hour, or why the app signed out.
/** The app ended the session (the token was refused): say so instead of a greeting. */
const endedReason = ref(props.authStatus?.error ?? null);
function greeting(hour = new Date().getHours()): string {
  if (hour < 5) return "Still up?";
  if (hour < 12) return "Good morning.";
  if (hour < 18) return "Good afternoon.";
  return "Good evening.";
}
const hello = greeting();
const title = computed(() => endedReason.value ? "You were signed out." : hello);
const lede = computed(() => endedReason.value ?? "Your rooms are where you left them.");

// ---- Sign-in: the real device flow.
type State = "idle" | "opening" | "waiting" | "success" | "failed";
const pressed = ref(false);
const copyState = ref<"copy" | "copied" | "failed">("copy");
const copyLabel = computed(() => ({ copy: "Copy code", copied: "Copied", failed: "Couldn’t copy" })[copyState.value]);
const account = computed(() => props.authStatus?.authenticated ? props.authStatus.account : null);
const pending = computed(() => {
  const code = props.authStatus?.pendingDeviceAuth ?? null;
  return code && !(Date.parse(code.expiresAt) <= Date.now()) ? code : null;
});
const problem = computed(() => props.feedback || (pressed.value ? props.authStatus?.error : null) || null);
const codeChars = computed(() => [...(pending.value?.userCode ?? "")]);

const state = computed<State>(() => {
  if (leaving.value) return "success";
  if (pending.value) return "waiting";
  if (pressed.value && props.busy) return "opening";
  if (pressed.value && problem.value) return "failed";
  return pressed.value ? "opening" : "idle";
});
const notice = computed(() => problem.value ?? "Sign-in didn’t finish. Continue when you are ready.");

function start() {
  if (state.value !== "idle" && state.value !== "failed") return;
  pressed.value = true;
  emit("start-auth");
}

function cancel() {
  emit("cancel-auth");
  pressed.value = false;
  ink.setMode("settle");
}

let copiedTimer: ReturnType<typeof setTimeout> | undefined;
async function copyCode(code: string) {
  copyState.value = await copyTextToClipboard(code) ? "copied" : "failed";
  clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => { copyState.value = "copy"; }, copyState.value === "failed" ? 3200 : 1600);
}

/** The hairline starts at the part of the code's time that is left and runs out with it. */
/** Set once per code: each poll brings a new status object, and a new duration would speed the line up. */
const timeStyle = ref<Record<string, string>>({});
function measureTime(code: NonNullable<DesktopAuthStatus["pendingDeviceAuth"]>) {
  const end = Date.parse(code.expiresAt);
  const begin = Date.parse(code.startedAt ?? "");
  const left = Math.max(0, (end - Date.now()) / 1000);
  const whole = Number.isFinite(begin) && end > begin ? (end - begin) / 1000 : left;
  const from = Number.isFinite(left) && whole > 0 ? Math.min(1, left / whole) : 1;
  timeStyle.value = { "--from": String(from), animationDuration: `${Number.isFinite(left) ? left : 600}s` };
}

// GitHub opens by itself once the code exists: the person only has to approve there.
// A code from before this screen (saved at the last quit) shows, but opens nothing by itself.
let openedFor: string | null = null;
let mounting = true;
watch(pending, (next) => {
  if (!next || openedFor === next.requestId) return;
  pressed.value = true;
  openedFor = next.requestId;
  copyState.value = "copy";
  measureTime(next);
  if (!mounting) emit("open-verification", next.verificationUri);
  ink.setMode("simmer");
}, { immediate: true });
mounting = false;

// Approved: the ink lets go, then the app takes over.
let continueTimer: ReturnType<typeof setTimeout> | undefined;
let letGo = false;
let stuckTimer: ReturnType<typeof setTimeout> | undefined;
function takeBack() {
  if (!leaving.value || props.closing) return;
  clearTimeout(continueTimer);
  clearTimeout(stuckTimer);
  leaving.value = false;
  letGo = false;
  ink.setMode("settle");
}
// An account with no code waiting: a retry after a failed first load starts a new code
// while the old account is still there, so only the approval that ends a code counts.
const approved = computed(() => (pending.value ? null : account.value));
watch(approved, (next) => {
  if (!next || !pressed.value || leaving.value) return;
  leaving.value = true;
  ink.setMode("success");
  continueTimer = setTimeout(() => { letGo = true; emit("continue"); }, ink.reduced ? 200 : 1400);
  // The app says nothing and keeps the gate (a load that ended at the code's deadline):
  // after 30 s the screen offers Continue again rather than "Signed in" forever.
  clearTimeout(stuckTimer);
  stuckTimer = setTimeout(takeBack, 30_000);
});
// Approved, but the app could not open the rooms (the gate stays, with the reason):
// take the ink back and offer Continue again, instead of "Signed in" forever.
// The same when the account goes away again (the load found the sign-in refused).
watch(() => props.feedback, (feedback) => { if (feedback) takeBack(); });
watch(account, (next) => { if (!next) takeBack(); });
// The app signed in without this screen's sign-in (or after its ink let go): nothing to wait for.
watch(() => props.closing, (closing) => {
  if (closing) clearTimeout(stuckTimer);
  if (closing && (!leaving.value || letGo)) emit("continue");
}, { immediate: true });

// Until the person presses, the words follow why the app signed out.
watch(() => props.authStatus?.error ?? null, (error) => { if (!pressed.value) endedReason.value = error; });

// Focus stays with the sign-in when its stage changes (the focused button leaves the page).
let stageHadFocus = false;
function noteFocus(el: Element) { stageHadFocus = el.contains(document.activeElement); }
function restoreFocus(el: Element) {
  if (!stageHadFocus) return;
  stageHadFocus = false;
  if (document.activeElement && document.activeElement !== document.body) return;
  (el.querySelector("button:not(:disabled)") as HTMLElement | null)?.focus({ preventScroll: true });
}

// A sign-in that ended without an account: settle the water back into the mark.
watch(state, (next, previous) => {
  if (next === "failed" && previous !== "failed") ink.setMode("settle");
});

// Without WebGL nothing re-places the static mark: follow the window.
const placeStaticMark = () => { if (ink.fallback.value) measureMark(); };
onMounted(() => { measureMark(); window.addEventListener("resize", placeStaticMark); });
onBeforeUnmount(() => {
  clearTimeout(copiedTimer);
  clearTimeout(continueTimer);
  clearTimeout(stuckTimer);
  window.removeEventListener("resize", placeStaticMark);
});
</script>

<style scoped>
.signed-out {
  --ink: #efeee6;
  --ink-2: rgba(239, 238, 230, .58);
  --ink-3: rgba(239, 238, 230, .32);
  --mint: #7fe0bd;
  --ease: cubic-bezier(.23, 1, .32, 1);
  --reveal: cubic-bezier(.19, 1, .22, 1);
  position: relative; isolation: isolate; overflow: hidden;
  display: grid; grid-template-rows: 60fr auto 26fr;
  width: 100%; height: 100%; min-height: 0; box-sizing: border-box;
  padding: 0 24px;
  background: #000; color: var(--ink);
  -webkit-font-smoothing: antialiased;
}
.signed-out-scene { position: absolute; inset: 0; z-index: -3; width: 100%; height: 100%; transition: opacity 520ms var(--ease); }
.signed-out-scene[data-veiled="true"] { opacity: 0; transition: none; }
/* The static mark's drawing has a margin round it: 1.19 × its box is the mark's own size. */
.signed-out .signed-out-static-mark { top: 30%; width: min(20vh, 40vw); height: min(20vh, 40vw); animation-duration: .6s; }
/* Set by the Backgrounds texture switch (app-texture.css); none when it is off. */
.signed-out-grain { position: absolute; inset: 0; z-index: -1; pointer-events: none; background-image: var(--grain-background, none); }
/* A soft pool of dark under the words, so the ink never fights them. */
.signed-out::after {
  content: ""; position: absolute; inset: 0; z-index: -1; pointer-events: none;
  background: radial-gradient(60% 36% at 50% 72%, rgba(0, 0, 0, .55), transparent 70%),
    radial-gradient(120% 90% at 50% 40%, transparent 55%, rgba(0, 0, 0, .6));
}
/* The window can be dragged by its top edge; the macOS buttons sit there. */
.signed-out-drag { position: absolute; inset: 0 0 auto; height: 40px; -webkit-app-region: drag; }

.signed-out-column {
  grid-row: 2;
  display: grid; justify-items: center; text-align: center;
  width: min(460px, 100%); margin: 0 auto;
}
.signed-out-title {
  margin: 0; overflow: hidden; padding-bottom: .08em;
  font-family: "Iowan Old Style", "New York", ui-serif, Georgia, serif;
  font-size: clamp(36px, 4.2vw, 52px); font-weight: 400; line-height: 1.02; letter-spacing: -.034em;
  font-feature-settings: "kern", "liga"; text-wrap: balance;
}
.signed-out-title > span { display: inline-block; animation: rise 1s var(--reveal) .1s both; }
.signed-out-lede {
  max-width: 340px; margin: 12px 0 0; color: var(--ink-2);
  font: 400 14.5px/1.55 ui-sans-serif, system-ui, sans-serif; letter-spacing: -.004em; text-wrap: balance;
  animation: fade-up .9s var(--reveal) .22s both;
}

.signed-out-stage {
  display: grid; place-items: start center; width: 100%; height: 150px; margin-top: 30px;
  animation: fade-up .9s var(--reveal) .32s both;
}
.stage-start, .stage-code, .stage-done { display: grid; justify-items: center; }

/* ---- Start */
.start {
  display: inline-flex; align-items: center; justify-content: center; min-width: 228px; height: 46px; padding: 0 22px;
  border: 0; border-radius: 999px; cursor: pointer;
  background: linear-gradient(#f5f4ee, #e6e4db); color: #0b0c0b;
  font: 560 14.5px/1 ui-sans-serif, system-ui, sans-serif; letter-spacing: -.01em;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .8), inset 0 -1px 0 rgba(0, 0, 0, .12),
    0 1px 2px rgba(0, 0, 0, .5), 0 12px 32px -12px rgba(236, 228, 205, .32);
  transition: background-color 260ms ease, color 260ms ease, box-shadow 260ms ease, transform 160ms var(--ease);
  -webkit-app-region: no-drag;
}
@media (hover: hover) and (pointer: fine) {
  .start:not([aria-disabled="true"]):hover { box-shadow: inset 0 1px 0 rgba(255, 255, 255, .9), inset 0 -1px 0 rgba(0, 0, 0, .12),
    0 1px 2px rgba(0, 0, 0, .5), 0 16px 40px -12px rgba(236, 228, 205, .48); }
}
.start:active { transform: scale(.97); }
.start:focus-visible { outline: 2px solid rgba(159, 230, 207, .8); outline-offset: 3px; }
.start[data-busy="true"] { background: rgba(255, 255, 255, .06); color: var(--ink); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .12); cursor: default; }
.start[aria-disabled="true"]:active { transform: none; }
.start-label { display: inline-grid; }
.start-inner { display: inline-flex; align-items: center; gap: 10px; }
.start-inner svg { width: 18px; height: 18px; flex: none; }
.start-pulse { width: 7px; height: 7px; border-radius: 50%; background: var(--mint); animation: breathe 1.4s ease-in-out infinite; }
.stage-note {
  max-width: 340px; margin: 14px 0 0; color: var(--ink-2);
  font: 400 13px/1.5 ui-sans-serif, system-ui, sans-serif; text-wrap: balance;
  animation: fade-up .4s var(--ease) both;
}

.stage-note-code { margin-top: 10px; }

/* ---- The code */
.code-label {
  margin: 0 0 8px; color: var(--ink-3);
  font: 500 11px/1 ui-sans-serif, system-ui, sans-serif; letter-spacing: .14em; text-transform: uppercase;
}
.code {
  display: inline-flex; padding: 4px 10px; border: 0; border-radius: 10px; background: none; cursor: copy;
  color: var(--ink); font: 500 34px/1.1 ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: .1em;
  transition: background-color 160ms ease, transform 160ms var(--ease); -webkit-app-region: no-drag;
}
.code:hover { background: rgba(255, 255, 255, .05); }
.code:active { transform: scale(.98); }
.code:focus-visible { outline: 2px solid rgba(159, 230, 207, .8); outline-offset: 2px; }
.code-char { display: inline-block; animation: char-in 520ms var(--ease) both; }
.code-dash { color: var(--ink-3); }
.code-time { position: relative; display: block; width: 132px; height: 1px; margin: 10px 0 14px; overflow: hidden; background: rgba(255, 255, 255, .1); }
.code-time i {
  position: absolute; inset: 0; transform-origin: left center; background: var(--mint); opacity: .7;
  animation: run-out linear both;
}
.code-actions {
  display: flex; align-items: center; gap: 8px; margin: 0;
  color: var(--ink-3); font: 400 13px/1.4 ui-sans-serif, system-ui, sans-serif; white-space: nowrap;
}
.link {
  padding: 0; border: 0; background: none; color: var(--ink-2); font: inherit; cursor: pointer; -webkit-app-region: no-drag;
  text-decoration: underline; text-decoration-color: rgba(239, 238, 230, .22); text-underline-offset: 3px;
  transition: color 160ms ease, text-decoration-color 160ms ease;
}
.link:hover { color: var(--ink); text-decoration-color: currentColor; }
.link:focus-visible { outline: 2px solid rgba(159, 230, 207, .8); outline-offset: 2px; border-radius: 3px; }
/* "Copy code" and "Copied" share one box, so the row never shifts. */
.link-swap { display: inline-grid; min-width: 88px; }

/* ---- Signed in */
.stage-done { gap: 12px; padding-top: 2px; }
.done-avatar {
  display: grid; place-items: center; width: 40px; height: 40px; border-radius: 50%; overflow: hidden;
  background: rgba(127, 224, 189, .14); color: var(--mint);
  box-shadow: 0 0 0 1px rgba(127, 224, 189, .35), 0 0 28px -4px rgba(127, 224, 189, .35);
  animation: pop 520ms var(--ease) both;
}
.done-avatar img { width: 100%; height: 100%; }
.done-avatar svg { width: 20px; height: 20px; }
.stage-done p { margin: 0; color: var(--ink); font: 500 14.5px/1.3 ui-sans-serif, system-ui, sans-serif; animation: fade-up .5s var(--ease) .08s both; }

/* ---- Moving between states */
.stage-enter-active { transition: opacity 260ms ease, transform 360ms var(--ease), filter 260ms ease; }
.stage-leave-active { transition: opacity 130ms ease, filter 130ms ease; }
.stage-enter-from { opacity: 0; transform: translateY(6px); filter: blur(3px); }
.stage-leave-to { opacity: 0; filter: blur(3px); }
.swap-enter-active { transition: opacity 180ms ease, transform 240ms var(--ease); }
.swap-leave-active { transition: opacity 90ms ease; }
.swap-enter-from { opacity: 0; transform: translateY(3px); }
.swap-leave-to { opacity: 0; }

@keyframes rise { from { transform: translateY(105%); } }
@keyframes fade-up { from { opacity: 0; transform: translateY(8px); } }
@keyframes fade { from { opacity: 0; } }
@keyframes char-in { from { opacity: 0; transform: translateY(.3em); filter: blur(4px); } }
@keyframes run-out { from { transform: scaleX(var(--from, 1)); } to { transform: scaleX(0); } }
@keyframes pop { from { opacity: 0; transform: scale(.86); } }
@keyframes breathe { 0%, 100% { opacity: .35; transform: scale(.8); } 50% { opacity: 1; transform: scale(1); } }
@media (prefers-reduced-motion: reduce) {
  .signed-out-title > span, .signed-out-lede, .signed-out-stage, .code-char, .done-avatar, .stage-done p, .stage-note {
    animation: fade 300ms ease both !important;
  }
  .start-pulse { animation: none; opacity: .85; }
  .stage-enter-from { transform: none; filter: none; }
}
@media (max-height: 560px) {
  .signed-out { grid-template-rows: 44fr auto 14fr; }
}
</style>
