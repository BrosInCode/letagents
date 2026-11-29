import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HttpError } from "builder-util-runtime";

import { EventEmitter } from "node:events";
import {
  DesktopUpdaterController,
  desktopUpdateFeedBaseUrl,
  forgetSquirrelStagedUpdate,
  listenersAddedBy,
  isNewerReleaseVersion,
  isRetryableUpdateTransportError,
  updaterConfigNamesPublisher,
  versionFromReleaseName,
} from "../main/desktop-updater.js";
import { DesktopUpdateDiagnosticLog } from "../main/update-diagnostics.js";
import { assertOwnerPrivateFile } from "./harness.js";

function controller(overrides: Partial<ConstructorParameters<typeof DesktopUpdaterController>[0]> = {}) {
  const events: string[] = [];
  const statuses: string[] = [];
  const updater = new DesktopUpdaterController({
    currentVersion: "0.1.0",
    supported: true,
    checkForUpdates: async () => { events.push("check"); return { isUpdateAvailable: false }; },
    downloadUpdate: async () => { events.push("download"); },
    prepareForInstall: async () => { events.push("handoff"); },
    quitAndInstall: () => { events.push("install"); },
    publish: (status) => { statuses.push(status.phase); },
    now: () => new Date("2026-08-10T12:00:00.000Z"),
    ...overrides,
  });
  return { updater, events, statuses };
}

test("desktop updater exposes a truthful unsupported state without touching the update feed", async () => {
  let checks = 0;
  const { updater } = controller({
    supported: false,
    unsupportedReason: "Production builds only.",
    checkForUpdates: async () => { checks += 1; return { isUpdateAvailable: false }; },
  });
  assert.deepEqual(updater.getStatus(), {
    phase: "unsupported",
    currentVersion: "0.1.0",
    availableVersion: null,
    releaseName: null,
    releaseNotes: null,
    updateSize: null,
    downloadProgress: null,
    lastCheckedAt: null,
    error: null,
    failureStage: null,
    downloadAttempt: null,
    downloadAttemptLimit: null,
    unsupportedReason: "Production builds only.",
    releaseSigned: false,
    agentsSurviveInstall: true,
    canCheck: false,
    canInstall: false,
    installFailure: null,
    installStalled: false,
    failedInstallVersion: null,
    updatedFrom: null,
  });
  await updater.check();
  assert.equal(checks, 0);
});

test("desktop updater distinguishes a feed check failure from a download failure", async () => {
  const { updater } = controller({
    checkForUpdates: async () => { throw new Error("missing app-update.yml"); },
  });

  const status = await updater.check();
  assert.equal(status.phase, "error");
  assert.equal(status.failureStage, "check");
  assert.match(status.error || "", /missing app-update\.yml/);
});

test("desktop updater retries a transient feed check without starting a download early", async () => {
  let checks = 0;
  let downloads = 0;
  const delays: number[] = [];
  const { updater } = controller({
    checkForUpdates: async () => {
      checks += 1;
      if (checks === 1) throw new Error("net::ERR_CONNECTION_CLOSED");
      return { isUpdateAvailable: true, version: "0.2.0", total: 200 };
    },
    downloadUpdate: async () => { downloads += 1; },
    retryDelayMs: () => 25,
    sleep: async (delay) => { delays.push(delay); },
  });

  const status = await updater.check();
  assert.equal(status.phase, "ready");
  assert.equal(checks, 2);
  assert.equal(downloads, 1);
  assert.deepEqual(delays, [25]);
});

test("a synchronously emitted updater error is classified once by its owning check", async () => {
  let updater!: DesktopUpdaterController;
  const diagnostics: string[] = [];
  ({ updater } = controller({
    checkForUpdates: async () => {
      const eventStatus = await updater.fail(new Error("missing feed"));
      assert.equal(eventStatus.phase, "checking");
      throw new Error("missing feed");
    },
    diagnostic: (event) => { diagnostics.push(event.event); },
  }));

  const status = await updater.check();
  assert.equal(status.phase, "error");
  assert.equal(status.failureStage, "check");
  assert.equal(diagnostics.filter((event) => event === "check_failed").length, 1);
});

test("desktop updater retries transient download failures and keeps the signed archive size", async () => {
  let downloads = 0;
  const delays: number[] = [];
  const diagnostics: string[] = [];
  const { updater } = controller({
    checkForUpdates: async () => ({
      isUpdateAvailable: true,
      version: "0.2.0",
      releaseName: "LetAgents 0.2.0",
      total: 200 * 1024 * 1024,
    }),
    downloadUpdate: async () => {
      downloads += 1;
      if (downloads < 3) throw new Error("net::ERR_CONNECTION_CLOSED");
    },
    retryDelayMs: (attempt) => attempt * 10,
    sleep: async (delay) => { delays.push(delay); },
    diagnostic: (event) => { diagnostics.push(event.event); },
  });

  const status = await updater.check();
  assert.equal(status.phase, "ready");
  assert.equal(status.updateSize, 200 * 1024 * 1024);
  assert.equal(status.failureStage, null);
  assert.equal(downloads, 3);
  assert.deepEqual(delays, [20, 30]);
  assert.equal(diagnostics.filter((event) => event === "download_retry_scheduled").length, 2);
  assert.equal(diagnostics.at(-1), "download_completed");
});

test("desktop updater does not present the full archive size as transfer progress", async () => {
  let updater!: DesktopUpdaterController;
  const statusesBeforeProgress: Array<ReturnType<DesktopUpdaterController["getStatus"]>> = [];
  ({ updater } = controller({
    checkForUpdates: async () => ({
      isUpdateAvailable: true,
      version: "0.2.0",
      total: 200 * 1024 * 1024,
    }),
    downloadUpdate: async () => { statusesBeforeProgress.push(updater.getStatus()); },
  }));

  await updater.check();
  assert.equal(statusesBeforeProgress[0]?.updateSize, 200 * 1024 * 1024);
  assert.equal(statusesBeforeProgress[0]?.downloadProgress, null);
});

test("desktop updater does not retry integrity failures and leaves download retryable", async () => {
  let downloads = 0;
  const { updater } = controller({
    checkForUpdates: async () => ({ isUpdateAvailable: true, version: "0.2.0", total: 200 }),
    downloadUpdate: async () => { downloads += 1; throw new Error("sha512 checksum mismatch"); },
    sleep: async () => { throw new Error("non-transport failures must not sleep"); },
  });

  const status = await updater.check();
  assert.equal(status.phase, "error");
  assert.equal(status.failureStage, "download");
  assert.equal(status.canCheck, true);
  assert.equal(status.updateSize, 200);
  assert.equal(downloads, 1);
});

test("transport retry classification is narrow", () => {
  assert.equal(isRetryableUpdateTransportError(new Error("net::ERR_CONNECTION_CLOSED")), true);
  assert.equal(isRetryableUpdateTransportError(new Error("read ECONNRESET")), true);
  assert.equal(isRetryableUpdateTransportError(new HttpError(503)), true);
  assert.equal(isRetryableUpdateTransportError(new HttpError(404)), false);
  assert.equal(isRetryableUpdateTransportError(new Error('Cannot download "https://downloads.example/update.zip", status 503: Service Unavailable')), true);
  assert.equal(isRetryableUpdateTransportError(new Error("Request timed out")), true);
  assert.equal(isRetryableUpdateTransportError(new Error("Request has been aborted by the server")), true);
  assert.equal(isRetryableUpdateTransportError(new Error("response has been aborted by the server")), true);
  assert.equal(isRetryableUpdateTransportError(new Error("sha512 checksum mismatch")), false);
  assert.equal(isRetryableUpdateTransportError(new Error("HTTP status 404")), false);
});

test("desktop updater diagnostics are private, redacted, bounded, and best effort", async () => {
  const root = await mkdtemp(join(tmpdir(), "letagents-update-log-"));
  try {
    const path = join(root, "private", "desktop-updater.jsonl");
    const log = new DesktopUpdateDiagnosticLog(path, {
      currentVersion: "0.1.0",
      arch: "arm64",
      feedUrl: "https://user:secret@downloads.letagents.chat/desktop/feeds/arm64/?signature=feed-secret",
    }, 2_048);
    for (let index = 0; index < 20; index += 1) {
      log.append({
        event: "download_failed",
        stage: "download",
        attempt: 3,
        attemptLimit: 3,
        detail: `authorization=Bearer ghp_abcdefghijklmnopqrstuvwxyz1234567890 https://downloads.letagents.chat/update.zip?signature=asset-secret ${"x".repeat(400)} ${index}`,
      });
    }
    log.close();

    const names = (await readdir(join(root, "private"))).sort();
    assert.deepEqual(names, ["desktop-updater.jsonl", "desktop-updater.jsonl.previous"]);
    for (const name of names) {
      const file = join(root, "private", name);
      assert.ok((await stat(file)).size <= 2_048);
      const contents = await readFile(file, "utf8");
      assert.doesNotMatch(contents, /ghp_/);
      assert.doesNotMatch(contents, /secret|signature/i);
      assert.match(contents, /https:\/\/downloads\.letagents\.chat\//);
      assert.match(contents, /\[REDACTED\]/);
      assertOwnerPrivateFile(file, root);
    }
    const folder = await stat(join(root, "private"));
    assert.ok(folder.isDirectory());
    // Windows keeps no POSIX mode; there the per-user profile ACL protects it.
    if (process.platform !== "win32") assert.equal(folder.mode & 0o777, 0o700);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("desktop updater tracks background download and release metadata", async () => {
  const { updater, events, statuses } = controller();
  await updater.check();
  updater.markAvailable({ version: "0.2.0", total: 1000 });
  updater.markDownloadProgress({ percent: 42.5, transferred: 425, total: 1000, bytesPerSecond: 125 });
  updater.markDownloaded({ releaseName: "LetAgents 0.2.0", releaseNotes: "Safer updates" });
  assert.deepEqual(events, ["check"]);
  assert.deepEqual(statuses, ["checking", "up-to-date", "downloading", "downloading", "ready"]);
  assert.deepEqual(updater.getStatus(), {
    phase: "ready",
    currentVersion: "0.1.0",
    availableVersion: "0.2.0",
    releaseName: "LetAgents 0.2.0",
    releaseNotes: "Safer updates",
    updateSize: 1000,
    downloadProgress: {
      percent: 100,
      transferred: 1000,
      total: 1000,
      bytesPerSecond: 125,
    },
    lastCheckedAt: "2026-08-10T12:00:00.000Z",
    error: null,
    failureStage: null,
    downloadAttempt: null,
    downloadAttemptLimit: null,
    unsupportedReason: null,
    releaseSigned: false,
    agentsSurviveInstall: true,
    // A downloaded update still lets the person check for a newer one.
    canCheck: true,
    canInstall: true,
    installFailure: null,
    installStalled: false,
    failedInstallVersion: null,
    updatedFrom: null,
  });
});

test("desktop updater reports the build's signing and whether agents survive an update", () => {
  const signed = controller({ releaseSigned: true }).updater.getStatus();
  assert.equal(signed.releaseSigned, true);
  assert.equal(signed.agentsSurviveInstall, true);
  const windows = controller({ releaseSigned: false, agentsSurviveInstall: false }).updater.getStatus();
  assert.equal(windows.releaseSigned, false);
  assert.equal(windows.agentsSurviveInstall, false);
  // An unsupported build installs no releases, signed or not.
  assert.equal(controller({ supported: false, releaseSigned: true }).updater.getStatus().releaseSigned, false);
});

test("a ready update keeps checking the feed and stages a newer release", async () => {
  let feedVersion = "0.2.0";
  const { updater, events } = controller({
    checkForUpdates: async () => {
      events.push(`check ${feedVersion}`);
      return { isUpdateAvailable: true, version: feedVersion, releaseName: `LetAgents ${feedVersion}` };
    },
    downloadUpdate: async () => {
      events.push(`download ${feedVersion}`);
      updater.markDownloaded({ releaseName: `LetAgents ${feedVersion}` });
    },
  });
  const first = await updater.check();
  assert.equal(first.phase, "ready");
  assert.equal(first.availableVersion, "0.2.0");
  assert.equal(first.canCheck, true);

  feedVersion = "0.3.0";
  const second = await updater.check();
  assert.deepEqual(events, ["check 0.2.0", "download 0.2.0", "check 0.3.0", "download 0.3.0"]);
  assert.equal(second.phase, "ready");
  assert.equal(second.availableVersion, "0.3.0");
  assert.equal(second.releaseName, "LetAgents 0.3.0");
  assert.equal(second.canInstall, true);
  assert.equal(second.canCheck, true);
});

/** Lets queued promise callbacks and immediates run. */
async function settle(rounds = 5): Promise<void> {
  for (let round = 0; round < rounds; round += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function until(check: () => boolean, label: string): Promise<void> {
  for (let round = 0; round < 200; round += 1) {
    if (check()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test("an announced newer release is checked for after a short random wait", async () => {
  const sleeps: number[] = [];
  const diagnostics: string[] = [];
  let feedVersion = "0.1.0";
  const { updater, events } = controller({
    checkForUpdates: async () => {
      events.push(`check ${feedVersion}`);
      return feedVersion === "0.1.0" ? { isUpdateAvailable: false } : { isUpdateAvailable: true, version: feedVersion };
    },
    downloadUpdate: async () => {
      events.push(`download ${feedVersion}`);
      updater.markDownloaded({ releaseName: `LetAgents ${feedVersion}` });
    },
    announcementDelayMs: () => 1_234,
    sleep: async (delayMs) => { sleeps.push(delayMs); },
    diagnostic: (event) => { diagnostics.push(`${event.event} ${event.version ?? ""}`.trim()); },
  });

  // This app's own version, an older one and a malformed one ask for nothing.
  updater.announceRelease("0.1.0");
  updater.announceRelease("0.0.9");
  updater.announceRelease("latest");
  await settle();
  assert.deepEqual(events, []);

  feedVersion = "0.2.0";
  updater.announceRelease("0.2.0");
  await until(() => updater.getStatus().phase === "ready", "the announced release to download");
  assert.deepEqual(events, ["check 0.2.0", "download 0.2.0"]);
  assert.deepEqual(sleeps, [1_234], "one random wait before the feed is read");
  assert.equal(updater.getStatus().availableVersion, "0.2.0");

  // The stream reconnects and names the same release: it is already downloaded.
  updater.announceRelease("0.2.0");
  await settle();
  assert.deepEqual(events, ["check 0.2.0", "download 0.2.0"]);
  assert.deepEqual(diagnostics.filter((entry) => entry.startsWith("release_announced")), ["release_announced 0.2.0"]);
});

test("announcements join a waiting check, and announced checks are a minute apart", async () => {
  let wallMs = Date.parse("2026-08-10T12:00:00.000Z");
  let elapsed = 0;
  const sleeps: number[] = [];
  let offline = true;
  const { updater, events } = controller({
    now: () => new Date(wallMs),
    elapsedMs: () => elapsed,
    checkForUpdates: async () => {
      events.push("check");
      if (offline) throw new Error("net::ERR_INTERNET_DISCONNECTED");
      return { isUpdateAvailable: true, version: "0.2.0" };
    },
    transportAttemptLimit: 1,
    announcementDelayMs: () => 0,
    sleep: async (delayMs) => { sleeps.push(delayMs); elapsed += delayMs; wallMs += delayMs; },
  });

  updater.announceRelease("0.2.0");
  updater.announceRelease("0.2.0");
  await until(() => updater.getStatus().phase === "error", "the offline check to fail");
  assert.deepEqual(events, ["check"], "two announcements, one check");

  // The network comes back 5 s later and the system clock is set back an
  // hour; the stream opens again and names the release.
  offline = false;
  elapsed += 5_000;
  wallMs -= 60 * 60_000;
  updater.announceRelease("0.2.0");
  await until(() => updater.getStatus().phase === "ready", "the second check to download");
  assert.deepEqual(events, ["check", "check", "download"]);
  assert.deepEqual(sleeps, [0, 55_000], "the second check waits out the rest of the minute, by a clock that only moves forward");
});

test("an announcement during a check waits for it; a downloaded update is replaced only by a newer release", async () => {
  let feedVersion = "0.2.0";
  let openFeed!: () => void;
  const feedOpened = new Promise<void>((resolve) => { openFeed = resolve; });
  let firstRead = true;
  const { updater, events } = controller({
    checkForUpdates: async () => {
      const version = feedVersion;
      events.push(`check ${version}`);
      if (firstRead) {
        firstRead = false;
        await feedOpened;
      }
      return { isUpdateAvailable: true, version };
    },
    downloadUpdate: async () => {
      const version = updater.getStatus().availableVersion;
      events.push(`download ${version}`);
      updater.markDownloaded({ releaseName: `LetAgents ${version}` });
    },
    announcementDelayMs: () => 0,
    sleep: async () => {},
  });

  // The timed check read the feed just before 0.3.0 was published.
  const timedCheck = updater.check();
  await settle();
  feedVersion = "0.3.0";
  updater.announceRelease("0.3.0");
  await settle();
  assert.deepEqual(events, ["check 0.2.0"], "the announced check waits for the running one");
  openFeed();
  await timedCheck;
  await until(() => updater.getStatus().availableVersion === "0.3.0" && updater.getStatus().phase === "ready", "0.3.0 to replace 0.2.0");
  assert.deepEqual(events, ["check 0.2.0", "download 0.2.0", "check 0.3.0", "download 0.3.0"]);

  // An older or equal announcement does not touch the downloaded 0.3.0.
  updater.announceRelease("0.2.0");
  updater.announceRelease("0.3.0");
  await settle();
  assert.equal(events.length, 4);
});

test("a download that fails for a reason other than the network is not retried on each reconnect", async () => {
  let failure = new Error("ENOSPC: no space left on device");
  const { updater, events } = controller({
    checkForUpdates: async () => { events.push("check"); return { isUpdateAvailable: true, version: "0.2.0" }; },
    downloadUpdate: async () => { events.push("download"); throw failure; },
    announcementDelayMs: () => 0,
    sleep: async () => {},
  });
  updater.announceRelease("0.2.0");
  await until(() => updater.getStatus().phase === "error", "the download to fail");
  assert.equal(updater.getStatus().failureStage, "download");
  for (let reconnect = 0; reconnect < 3; reconnect += 1) updater.announceRelease("0.2.0");
  await settle();
  assert.deepEqual(events, ["check", "download"], "the same release is not downloaded again");

  // A newer release may not fail the same way: it is checked for.
  updater.announceRelease("0.3.0");
  await until(() => events.length === 4, "the newer release to be tried");

  // A download that failed on the network is tried again when the stream reconnects.
  failure = Object.assign(new Error("net::ERR_INTERNET_DISCONNECTED"), {});
  await updater.check();
  assert.equal(updater.getStatus().failureStage, "download");
  const before = events.length;
  updater.announceRelease("0.2.0");
  await until(() => events.length > before, "the network failure to be retried");
});

test("an announcement at any moment after an announced check still gets its own check", async () => {
  for (let steps = 0; steps < 24; steps += 1) {
    let checks = 0;
    const { updater } = controller({
      checkForUpdates: async () => {
        checks += 1;
        if (checks === 1) {
          // The stream delivers the next announcement `steps` promise steps
          // after this check answers, wherever the controller then is.
          let chain = Promise.resolve();
          for (let step = 0; step < steps; step += 1) chain = chain.then(() => undefined);
          void chain.then(() => updater.announceRelease("0.2.0"));
        }
        return { isUpdateAvailable: false };
      },
      announcementDelayMs: () => 0,
      sleep: async () => {},
      transportAttemptLimit: 1,
    });
    updater.announceRelease("0.2.0");
    await until(() => checks === 2, `the second check (announced ${steps} steps after the first)`);
  }
});

test("a step of the announced check loop that throws is dropped, not restarted without end", async () => {
  let delayThrows = true;
  const { updater, events } = controller({
    checkForUpdates: async () => { events.push("check"); return { isUpdateAvailable: false }; },
    announcementDelayMs: () => {
      if (delayThrows) throw new Error("no random source");
      return 0;
    },
    sleep: async () => {},
  });
  updater.announceRelease("0.2.0");
  // A loop that restarts at once would hold the thread, and this timer would never run.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(events, []);

  delayThrows = false;
  updater.announceRelease("0.2.0");
  await until(() => events.length === 1, "the next announcement to check");
});

test("an unsupported build and an installing update ignore announcements", async () => {
  const unsupported = controller({ supported: false, sleep: async () => {}, announcementDelayMs: () => 0 });
  unsupported.updater.announceRelease("0.2.0");
  await settle();
  assert.deepEqual(unsupported.events, []);

  const installing = controller({
    checkForUpdates: async () => { installing.events.push("check"); return { isUpdateAvailable: true, version: "0.2.0" }; },
    prepareForInstall: () => new Promise<void>(() => {}),
    sleep: async () => {},
    announcementDelayMs: () => 0,
  });
  await installing.updater.check();
  void installing.updater.install();
  assert.equal(installing.updater.getStatus().phase, "installing");
  installing.updater.announceRelease("0.3.0");
  await settle();
  assert.deepEqual(installing.events, ["check", "download"]);
});

test("a ready update is kept when the feed has no newer release or cannot be read", async () => {
  let feed: () => Promise<{ isUpdateAvailable: boolean; version?: string }> = async () => ({ isUpdateAvailable: true, version: "0.2.0" });
  const { updater, events } = controller({
    checkForUpdates: async () => { events.push("check"); return feed(); },
    downloadUpdate: async () => { events.push("download"); },
  });
  await updater.check();
  assert.equal(updater.getStatus().phase, "ready");
  assert.deepEqual(events, ["check", "download"]);

  // The same release again: nothing is downloaded twice.
  const same = await updater.check();
  assert.deepEqual(events, ["check", "download", "check"]);
  assert.equal(same.phase, "ready");
  assert.equal(same.availableVersion, "0.2.0");

  // An older release (a rolled-back feed) never replaces a newer download.
  feed = async () => ({ isUpdateAvailable: true, version: "0.1.5" });
  const older = await updater.check();
  assert.deepEqual(events, ["check", "download", "check", "check"]);
  assert.equal(older.availableVersion, "0.2.0");

  // A failed check leaves the downloaded update ready to install, without an error.
  feed = async () => { throw new Error("missing latest-mac.yml"); };
  const failed = await updater.check();
  assert.equal(failed.phase, "ready");
  assert.equal(failed.error, null);
  assert.equal(failed.canInstall, true);
  assert.equal(failed.canCheck, true);
  assert.equal(failed.availableVersion, "0.2.0");
});

test("a ready update stays installable while the feed is checked again", async () => {
  let answer!: (result: { isUpdateAvailable: boolean; version: string }) => void;
  let checks = 0;
  const { updater, events } = controller({
    checkForUpdates: async () => {
      checks += 1;
      if (checks === 1) return { isUpdateAvailable: true, version: "0.2.0" };
      return new Promise((resolve) => { answer = resolve; });
    },
    downloadUpdate: async () => { events.push("download"); },
  });
  await updater.check();
  const rechecking = updater.check();
  await new Promise((resolve) => setImmediate(resolve));
  const during = updater.getStatus();
  assert.equal(during.phase, "ready");
  assert.equal(during.canInstall, true);
  assert.equal(during.canCheck, false);

  // The person restarts before the feed answers: the newer release is not fetched.
  const installing = await updater.install();
  assert.equal(installing.phase, "installing");
  answer({ isUpdateAvailable: true, version: "0.3.0" });
  const after = await rechecking;
  assert.equal(after.phase, "installing");
  assert.deepEqual(events, ["download", "handoff", "install"]);
});

test("a Windows build counts as signed only when its updater config names a publisher", () => {
  // The config package-artifact.mjs writes today (createDesktopUpdaterConfig): unsigned.
  const unsigned = {
    provider: "generic",
    url: "https://downloads.letagents.chat/desktop/feeds/win32-x64/",
    updaterCacheDirName: "letagents-desktop-updater",
  };
  assert.equal(updaterConfigNamesPublisher(`${JSON.stringify(unsigned, null, 2)}\n`), false);
  assert.equal(updaterConfigNamesPublisher(JSON.stringify({ provider: "generic", publisherName: ["LetAgents"] }, null, 2)), true);
  assert.equal(updaterConfigNamesPublisher(JSON.stringify({ provider: "generic", publisherName: ["LetAgents"] })), true);
  assert.equal(updaterConfigNamesPublisher("provider: generic\npublisherName:\n  - LetAgents\n"), true);
  assert.equal(updaterConfigNamesPublisher("provider: generic\n# publisherName: none yet\n"), false);
});

test("release version comparison stages only a strictly newer release", () => {
  assert.equal(isNewerReleaseVersion("0.1.143", "0.1.142"), true);
  assert.equal(isNewerReleaseVersion("0.2.0", "0.1.999"), true);
  assert.equal(isNewerReleaseVersion("1.0.0", "0.9.9"), true);
  assert.equal(isNewerReleaseVersion("0.1.142", "0.1.142"), false);
  assert.equal(isNewerReleaseVersion("0.1.141", "0.1.142"), false);
  assert.equal(isNewerReleaseVersion("v0.1.143", "0.1.142"), true);
  assert.equal(isNewerReleaseVersion("0.1.143", null), true);
});

test("desktop updater proves daemon handoff before invoking Squirrel installation", async () => {
  const { updater, events } = controller();
  updater.markDownloaded({ releaseName: "LetAgents 0.2.0" });
  const status = await updater.install();
  assert.deepEqual(events, ["handoff", "install"]);
  assert.equal(status.phase, "installing");
  assert.equal(status.canCheck, false);
  assert.equal(status.canInstall, false);
});

test("failed daemon handoff keeps the downloaded update retryable and never quits", async () => {
  const { updater, events } = controller({
    prepareForInstall: async () => {
      events.push("handoff");
      throw new Error("daemon still owns its socket");
    },
  });
  updater.markDownloaded({ releaseName: "LetAgents 0.2.0" });
  const status = await updater.install();
  assert.deepEqual(events, ["handoff"]);
  assert.equal(status.phase, "ready");
  assert.equal(status.canInstall, true);
  assert.match(status.error || "", /still owns its socket/);
});

test("Squirrel launch failure restarts supervision after a completed handoff", async () => {
  const { updater, events } = controller({
    recoverAfterInstallFailure: async () => { events.push("recover"); },
    quitAndInstall: () => {
      events.push("install");
      throw new Error("Squirrel could not relaunch");
    },
  });
  updater.markDownloaded({ releaseName: "LetAgents 0.2.0" });
  const status = await updater.install();
  assert.deepEqual(events, ["handoff", "install", "recover"]);
  assert.equal(status.phase, "ready");
  assert.match(status.error || "", /could not relaunch/);
});

test("asynchronous native staging failure restores supervision once and keeps the update retryable", async () => {
  let releaseRecovery!: () => void;
  const recoveryGate = new Promise<void>((resolve) => { releaseRecovery = resolve; });
  const { updater, events } = controller({
    recoverAfterInstallFailure: async () => {
      events.push("recover");
      await recoveryGate;
    },
  });
  updater.markDownloaded({ releaseName: "LetAgents 0.2.0" });
  const installing = await updater.install();
  assert.equal(installing.phase, "installing");

  const firstFailure = updater.fail(new Error("native staging failed"));
  const duplicateFailure = updater.fail(new Error("duplicate native error"));
  assert.deepEqual(events, ["handoff", "install", "recover"]);
  releaseRecovery();

  const [firstStatus, duplicateStatus] = await Promise.all([firstFailure, duplicateFailure]);
  assert.equal(firstStatus.phase, "ready");
  assert.equal(duplicateStatus.phase, "ready");
  assert.equal(firstStatus.canInstall, true);
  assert.match(firstStatus.error || "", /native staging failed/);
  assert.deepEqual(events, ["handoff", "install", "recover"]);

  const lateDuplicate = await updater.fail(new Error("late duplicate native error"));
  assert.equal(lateDuplicate.phase, "ready");
  assert.match(lateDuplicate.error || "", /native staging failed/);
  assert.deepEqual(events, ["handoff", "install", "recover"]);
});

test("release version parsing accepts stable and prerelease names", () => {
  assert.equal(versionFromReleaseName("LetAgents 2.4.1"), "2.4.1");
  assert.equal(versionFromReleaseName("v2.4.1-beta.2"), "2.4.1-beta.2");
  assert.equal(versionFromReleaseName("August desktop release"), null);
});

test("desktop update feeds are architecture-specific and never use releases/latest", () => {
  assert.equal(
    desktopUpdateFeedBaseUrl("arm64"),
    "https://downloads.letagents.chat/desktop/feeds/arm64",
  );
  assert.equal(
    desktopUpdateFeedBaseUrl("x64"),
    "https://downloads.letagents.chat/desktop/feeds/x64",
  );
  assert.equal(desktopUpdateFeedBaseUrl("ia32"), null);
});

test("the Windows update feed has its own folder, apart from the macOS x64 feed", () => {
  assert.equal(
    desktopUpdateFeedBaseUrl("x64", "win32"),
    "https://downloads.letagents.chat/desktop/feeds/win32-x64",
  );
  assert.equal(desktopUpdateFeedBaseUrl("arm64", "win32"), null);
  assert.equal(desktopUpdateFeedBaseUrl("x64", "darwin"), desktopUpdateFeedBaseUrl("x64"));
  assert.equal(desktopUpdateFeedBaseUrl("x64", "linux"), null);
});

test("a restart the background service refuses keeps the update ready, before the handoff", async () => {
  const records: Array<string | null> = [];
  const { updater, events } = controller({
    checkForUpdates: async () => ({ isUpdateAvailable: true, version: "0.2.0" }),
    prepareForInstall: async () => { throw new Error("Update deferred: agents are still finishing work."); },
    recordInstallAttempt: (version) => { records.push(version); },
  });
  await updater.check();
  const status = await updater.install();
  assert.equal(status.phase, "ready");
  assert.equal(status.failureStage, "install");
  assert.equal(status.installFailure, "before-handoff");
  assert.deepEqual(records, [], "nothing is recorded when the app never quits");
  assert.ok(!events.includes("install"));
});

test("an installer refusal after the handoff takes the agents back and forgets the attempt", async () => {
  const calls: string[] = [];
  const { updater } = controller({
    checkForUpdates: async () => ({ isUpdateAvailable: true, version: "0.2.0" }),
    abandonInstall: () => { calls.push("abandon"); },
    recordInstallAttempt: (version) => { calls.push(`record ${version}`); },
    clearInstallAttempt: () => { calls.push("clear"); },
    recoverAfterInstallFailure: async () => { calls.push("recover"); },
    quitAndInstall: () => { calls.push("quit"); throw new Error("Code signature did not pass validation"); },
  });
  await updater.check();
  const status = await updater.install();
  // The failed restart's installer listener goes too: it must not quit the app later.
  assert.deepEqual(calls, ["record 0.2.0", "quit", "abandon", "clear", "recover"]);
  assert.equal(status.phase, "ready");
  assert.equal(status.installFailure, "after-handoff");
  assert.match(status.error ?? "", /Code signature/);
});

test("a restart the installer never answers is marked stalled and can be cancelled", async () => {
  const timers: Array<() => void> = [];
  const calls: string[] = [];
  const diagnostics: string[] = [];
  const { updater } = controller({
    checkForUpdates: async () => ({ isUpdateAvailable: true, version: "0.2.0" }),
    setTimer: (run) => { timers.push(run); return timers.length; },
    clearTimer: () => { calls.push("clear timer"); },
    recordInstallAttempt: () => { calls.push("record"); },
    clearInstallAttempt: () => { calls.push("forget"); },
    abandonInstall: () => { calls.push("abandon"); },
    recoverAfterInstallFailure: async () => { calls.push("recover"); },
    quitAndInstall: () => { calls.push("quit"); },
    diagnostic: (event) => { diagnostics.push(event.event); },
  });
  await updater.check();
  await updater.install();
  assert.equal(updater.getStatus().phase, "installing");
  assert.equal(updater.getStatus().installStalled, false);

  // Too early: a restart still in progress cannot be cancelled.
  assert.equal((await updater.cancelInstall()).phase, "installing");

  timers[0]!();
  assert.equal(updater.getStatus().installStalled, true);
  assert.ok(diagnostics.includes("install_stalled"));

  const status = await updater.cancelInstall();
  assert.equal(status.phase, "ready");
  assert.equal(status.error, null);
  assert.equal(status.installStalled, false);
  assert.equal(status.canInstall, true);
  // The timer already fired, so there is none left to clear.
  assert.deepEqual(calls, ["record", "quit", "abandon", "forget", "recover"]);
  assert.ok(diagnostics.includes("install_cancelled"));
});

test("a cancelled restart whose recovery fails says so", async () => {
  const timers: Array<() => void> = [];
  const { updater } = controller({
    checkForUpdates: async () => ({ isUpdateAvailable: true, version: "0.2.0" }),
    setTimer: (run) => { timers.push(run); return 1; },
    clearTimer: () => {},
    recoverAfterInstallFailure: async () => { throw new Error("Timed out waiting for the supervisor daemon"); },
    quitAndInstall: () => {},
  });
  await updater.check();
  await updater.install();
  timers[0]!();
  const status = await updater.cancelInstall();
  assert.equal(status.phase, "ready");
  assert.equal(status.installFailure, "after-handoff");
  assert.match(status.error ?? "", /Supervisor recovery also failed/);
});

test("a restart that finishes in time is never marked stalled", async () => {
  const timers: Array<() => void> = [];
  const cleared: unknown[] = [];
  const { updater } = controller({
    checkForUpdates: async () => ({ isUpdateAvailable: true, version: "0.2.0" }),
    setTimer: (run) => { timers.push(run); return 7; },
    clearTimer: (handle) => { cleared.push(handle); },
    quitAndInstall: () => {},
  });
  await updater.check();
  await updater.install();
  // The installer fails late; the app takes its agents back and stops the stall timer.
  await updater.fail(new Error("Squirrel staging failed"));
  assert.deepEqual(cleared, [7]);
  // Even a timer that fires anyway (a race) leaves a recovered restart alone.
  timers[0]!();
  assert.equal(updater.getStatus().phase, "ready");
  assert.equal(updater.getStatus().installStalled, false);
});

test("launch notes name the version updated from, or the one that did not install", () => {
  const diagnostics: string[] = [];
  const { updater } = controller({ diagnostic: (event) => { diagnostics.push(`${event.event} ${event.version ?? ""}`.trim()); } });
  updater.noteLaunch({ updatedFrom: "0.0.9" });
  assert.equal(updater.getStatus().updatedFrom, "0.0.9");
  assert.equal(updater.getStatus().failedInstallVersion, null);
  updater.noteLaunch({ failedInstallVersion: "0.2.0" });
  assert.equal(updater.getStatus().failedInstallVersion, "0.2.0");
  assert.deepEqual(diagnostics, ["install_not_applied 0.2.0"]);
});

test("only the listeners a restart adds are tracked, and removing them stops a late quit", () => {
  const native = new EventEmitter();
  const own = () => {};
  native.on("update-downloaded", own);
  let quits = 0;
  const added = listenersAddedBy(native, "update-downloaded", () => {
    native.on("update-downloaded", () => { quits += 1; });
  });
  assert.equal(added.length, 1);
  for (const listener of added) native.removeListener("update-downloaded", listener);
  native.emit("update-downloaded");
  assert.equal(quits, 0, "a cancelled restart does not quit when Squirrel answers late");
  assert.deepEqual(native.listeners("update-downloaded"), [own], "electron-updater's own listener stays");
});

test("a new download makes the next restart serve the new update to Squirrel", () => {
  const macUpdater = { squirrelDownloadedUpdate: true };
  forgetSquirrelStagedUpdate(macUpdater);
  assert.equal(macUpdater.squirrelDownloadedUpdate, false);
  const nsisUpdater: Record<string, unknown> = {};
  forgetSquirrelStagedUpdate(nsisUpdater);
  assert.equal("squirrelDownloadedUpdate" in nsisUpdater, false, "other updaters are left alone");
});
