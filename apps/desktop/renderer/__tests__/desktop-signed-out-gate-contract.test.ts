import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { appSource as readAppSource } from "./app-source";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const appSource = readAppSource();
const signedOutSource = readFileSync(
  join(testDirectory, "../src/components/desktop/content/DesktopSignedOutView.vue"),
  "utf8",
);
const shellLayoutSource = readFileSync(join(testDirectory, "../src/styles/app-shell/layout.css"), "utf8");

test("desktop fails closed before mounting its room shell", () => {
  assert.match(appSource, /authSessionLocked\.value \|\| !authStatus\.value\?\.authenticated/);
  assert.match(appSource, /<main\s+v-if="!showFirstRunSplash && !showFirstRunGate && \(showSignedOutGate \|\| signedOutHold\)"[^>]*>\s*<DesktopSignedOutView[\s\S]*?<\/main>\s*<main\s+v-else-if="!showFirstRunSplash && !showFirstRunGate"\s+class="desktop-shell"/);
  assert.match(appSource, /onSigningOut: clearDesktopSessionState/);
  assert.match(appSource, /rootRoomSnapshot\.value = null/);
  assert.match(appSource, /selectedSnapshot\.value = null/);
  assert.match(appSource, /clearSelectedRoomAgentWork\(\)/);
  assert.match(appSource, /syncSelectedRoomStream\(null\)/);
});

test("signed-in hand-over waits for the signed-out ink, at most 3 s", () => {
  // The hold starts in the same tick the gate opens, so the room shell never mounts under the ink.
  assert.match(appSource, /watch\(showSignedOutGate, \(gate, was\) => {[\s\S]*?signedOutHold\.value = true;[\s\S]*?setTimeout\(releaseSignedOutGate, 3_000\);[\s\S]*?}, { flush: "sync" }\);/);
  assert.match(appSource, /:closing="signedOutHold"/);
  assert.match(appSource, /@continue="releaseSignedOutGate"/);
  assert.match(appSource, /@cancel-auth="cancelAuthFlow"/);
  // Nothing to finish (a sign-in that did not start here): let go at once.
  assert.match(signedOutSource, /if \(closing && \(!leaving\.value \|\| letGo\)\) emit\("continue"\);/);
  // Approved but the rooms did not load (the gate stays with a reason): not "Signed in" forever.
  assert.match(signedOutSource, /function takeBack\(\) {\s*if \(!leaving\.value \|\| props\.closing\) return;[\s\S]*?leaving\.value = false;/);
  assert.match(signedOutSource, /watch\(\(\) => props\.feedback, \(feedback\) => { if \(feedback\) takeBack\(\); }\);/);
  assert.match(signedOutSource, /watch\(account, \(next\) => { if \(!next\) takeBack\(\); }\);/);
  assert.match(signedOutSource, /stuckTimer = setTimeout\(takeBack, 30_000\);/);
  // A retry starts a new code while the old account is still there: only the approval that ends a code counts.
  assert.match(signedOutSource, /const approved = computed\(\(\) => \(pending\.value \? null : account\.value\)\);/);
});

test("a code saved before the screen opened does not open the browser by itself", () => {
  assert.match(signedOutSource, /if \(!mounting\) emit\("open-verification", next\.verificationUri\);/);
  assert.match(signedOutSource, /return code && !\(Date\.parse\(code\.expiresAt\) <= Date\.now\(\)\) \? code : null;/);
});

test("signed-out surface owns the complete GitHub device flow without room chrome", () => {
  assert.match(signedOutSource, /data-testid="desktop-signed-out-view"/);
  assert.match(signedOutSource, /data-testid="signed-out-start-auth"/);
  assert.match(signedOutSource, /data-testid="signed-out-device-code"/);
  assert.match(signedOutSource, /data-testid="signed-out-open-github"/);
  assert.match(signedOutSource, /data-testid="signed-out-cancel"/);
  assert.match(signedOutSource, /data-testid="signed-out-auth-feedback"/);
  assert.match(signedOutSource, /aria-live="polite"/);
  assert.match(signedOutSource, /Approval code copied/);
  // GitHub opens by itself once the code exists.
  assert.match(signedOutSource, /emit\("open-verification", next\.verificationUri\)/);
  assert.doesNotMatch(signedOutSource, /DesktopSidebar|DesktopRoomShell/);
});

test("signed-out surface is the ink on black, with the app's grain", () => {
  assert.match(shellLayoutSource, /\.desktop-onboarding-shell\.desktop-signed-out-shell\s*{[\s\S]*?--setup-bg: #000000;/);
  assert.match(shellLayoutSource, /\.desktop-onboarding-shell\.desktop-signed-out-shell\s*{\s*display: block;\s*padding: 0;\s*overflow: hidden;\s*}/);
  assert.match(signedOutSource, /useInkScene\({/);
  assert.match(signedOutSource, /water: \[0, 0, 0\]/);
  assert.match(signedOutSource, /OnboardingStaticMark/);
  assert.match(signedOutSource, /var\(--grain-background, none\)/);
  assert.doesNotMatch(signedOutSource, /var\(--setup-accent\)|var\(--green\)/);
  assert.doesNotMatch(signedOutSource, /Signed-out mode|privacy boundary|personal access token|rooms stay out of sight/i);
});
