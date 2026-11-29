import assert from "node:assert/strict";
import test from "node:test";

import notes from "../../release-notes.json";
import { classifyInstallFailure, describeUpdateError } from "../src/domain/update-errors";
import {
  compareVersions,
  nextPendingWhatsNew,
  parseFeedReleaseNotes,
  parsePendingWhatsNew,
  parseWhatsNewReleases,
  releasesSince,
  whatsNewOffer,
} from "../src/domain/whats-new";

const releases = parseWhatsNewReleases(notes);

test("the shipped notes parse, newest first, every release with changes", () => {
  assert.ok(releases.length >= 3);
  for (let index = 1; index < releases.length; index += 1) {
    assert.ok(compareVersions(releases[index - 1]!.version, releases[index]!.version) > 0);
  }
  assert.ok(releases.every((release) => release.items.length > 0 && release.headline));
});

test("What's new is offered once after an update, for every release since the old version", () => {
  const pending = { from: "0.1.143", to: "0.1.146" };
  const offer = whatsNewOffer(releases, pending, null, "0.1.146");
  assert.ok(offer);
  assert.equal(offer.version, "0.1.146");
  assert.deepEqual(offer.releases.map((release) => release.version), ["0.1.146", "0.1.145", "0.1.144"]);
  // Seen, or a pending note left from another version: nothing to offer.
  assert.equal(whatsNewOffer(releases, pending, "0.1.146", "0.1.146"), null);
  assert.equal(whatsNewOffer(releases, { from: "0.1.143", to: "0.1.145" }, null, "0.1.146"), null);
  // A fresh install has no pending update.
  assert.equal(whatsNewOffer(releases, null, null, "0.1.146"), null);
  // An update into a version without notes offers nothing rather than an empty sheet.
  assert.equal(whatsNewOffer(releases, { from: "9.0.0", to: "9.0.1" }, null, "9.0.1"), null);
});

test("an update that was never opened keeps its notes when the next one arrives", () => {
  // Updated to 0.1.145 but never opened What's new; then updated to 0.1.146.
  const pending = nextPendingWhatsNew({ from: "0.1.144", to: "0.1.145" }, "0.1.145", "0.1.146");
  assert.deepEqual(pending, { from: "0.1.144", to: "0.1.146" });
  assert.deepEqual(whatsNewOffer(releases, pending, null, "0.1.146")?.releases.map((release) => release.version), ["0.1.146", "0.1.145"]);
  assert.deepEqual(nextPendingWhatsNew(null, "0.1.145", "0.1.146"), { from: "0.1.145", to: "0.1.146" });
});

test("pending What's new survives storage only in its own shape", () => {
  assert.deepEqual(parsePendingWhatsNew(JSON.stringify({ from: "0.1.145", to: "0.1.146" })), { from: "0.1.145", to: "0.1.146" });
  for (const text of [null, "", "{", JSON.stringify({ from: "latest", to: "0.1.146" }), JSON.stringify({ to: "0.1.146" })]) {
    assert.equal(parsePendingWhatsNew(text), null, String(text));
  }
});

test("a downloaded update's feed notes become its release, and plain-text feeds give none", () => {
  const entry = notes.releases.find((release) => release.version === "0.1.146");
  assert.ok(entry);
  const parsed = parseFeedReleaseNotes(JSON.stringify(entry), "0.1.146");
  assert.equal(parsed?.headline, entry.headline);
  assert.equal(parsed?.items.length, entry.items.length);
  assert.equal(parseFeedReleaseNotes("LetAgents desktop 0.1.143", "0.1.143"), null);
  assert.equal(parseFeedReleaseNotes(JSON.stringify(entry), "0.1.147"), null, "notes of another version are not shown");
  assert.equal(parseFeedReleaseNotes(null, "0.1.146"), null);
  assert.deepEqual(releasesSince(releases, "0.1.145", "0.1.146").map((release) => release.version), ["0.1.146"]);
});

// The restart failures an installed LetAgents logged between 0.1.83 and 0.1.143
// (desktop-updater.jsonl), with the home folder replaced.
const LOGGED_RESTART_FAILURES: Array<[string, "deferred" | "service" | "installer", RegExp]> = [
  ["Code signature at URL file:///Users/you/Library/Caches/chat.letagents.desktop.ShipIt/update.EvSfPWg/LetAgents.app/ did not pass validation: code failed to satisfy specified code requirement(s)", "installer", /signature could not be verified/],
  ["Supervisor daemon request timed out: daemon.negotiate", "service", /background service did not respond/],
  ["The supervisor has not confirmed database preparation yet. It may still be preparing; retry shortly or check the local service diagnostics. The upgrade has not been cancelled.", "service", /background service/],
  ["Timed out waiting for the supervisor daemon: connect ECONNREFUSED /Users/you/.letagents/daemon.sock", "service", /background service/],
  ["Update deferred: NorthMeadow (supervised_7c8fe52a-d16f-4e63-8735-8037d123d552)'s native connection could not be confirmed (custody: unknown). Its work has been preserved.", "deferred", /could not confirm NorthMeadow's connection/],
  ["Update deferred: StoneGranite (supervised_549dab57-5dac-4ed2-a110-0d4c1b2ac73f)'s current turn has no confirmed completion (terminal evidence unavailable). Resolve its blocked work before updating.", "deferred", /StoneGranite has a turn that has not finished/],
  ["Update deferred: agents are still finishing work. Their current turns and approvals remain available; try again when they finish.", "deferred", /still finishing their turns/],
  ["Update deferred: an agent still has work that cannot survive a background-service restart. Try again after it finishes.", "deferred", /would not survive a restart/],
  ["Update deferred: an agent's current turn has no confirmed completion. Resolve its blocked work before updating.", "deferred", /An agent has a turn that has not finished/],
];

test("every logged restart failure reads as its real cause", () => {
  for (const [raw, kind, detail] of LOGGED_RESTART_FAILURES) {
    const failure = classifyInstallFailure(raw);
    assert.equal(failure.kind, kind, raw);
    assert.match(failure.detail, detail, raw);
  }
});

test("the handoff side decides between a waiting agent and a refusing installer", () => {
  // After the handoff only the installer can have refused, whatever it said.
  assert.equal(classifyInstallFailure("Something unexpected", "after-handoff").kind, "installer");
  // Before it, only the service's own "Update deferred" means an agent asked to wait;
  // anything else is the service failing to hand over, which Force restart can fix.
  assert.equal(classifyInstallFailure("Something unexpected", "before-handoff").kind, "service");
  assert.equal(classifyInstallFailure("Retired daemon process ended without releasing its control socket.", "before-handoff").kind, "service");
  assert.equal(classifyInstallFailure("Refusing daemon handoff because the serving daemon process identity is unverifiable.", "before-handoff").kind, "service");
  assert.equal(classifyInstallFailure("Update deferred: agents are still finishing work.", "before-handoff").kind, "deferred");
  // A failed recovery is the service, on either side.
  assert.equal(classifyInstallFailure("Code signature did not pass validation. Supervisor recovery also failed: timeout", "after-handoff").kind, "service");
  assert.equal(classifyInstallFailure("Agent supervision is paused for service maintenance. Resume it in Settings → Updates.").kind, "maintenance");
});

test("download and check failures name their cause and offer the website only where it helps", () => {
  assert.deepEqual(describeUpdateError("ENOSPC: no space left on device, write", "download"), {
    detail: "Your disk is full. Free some space, then try again.",
    manualDownload: false,
  });
  assert.equal(describeUpdateError("sha512 checksum mismatch, expected abc, got def", "download").manualDownload, true);
  assert.equal(describeUpdateError("net::ERR_INTERNET_DISCONNECTED", "check").manualDownload, false);
  assert.match(describeUpdateError("net::ERR_INTERNET_DISCONNECTED", "check").detail, /could not reach the update server/);
  assert.match(describeUpdateError("Cannot update while running on a read-only volume /Volumes/LetAgents", "install").detail, /Move it to Applications/);
  assert.match(describeUpdateError("something new", "check").detail, /did not finish/);
});
