import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { readReleaseNotes, releaseNotesFeedText, releaseNotesProblems } from "./release-notes.mjs";

const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

test("release-notes.json is valid", () => {
  assert.deepEqual(releaseNotesProblems(readReleaseNotes()), []);
});

test("the desktop version being built has release notes", () => {
  // What's new and the update feed read this entry. Bump the version and add
  // what changed for people in the same change.
  const notes = readReleaseNotes();
  assert.ok(
    notes.releases.some((release) => release.version === packageJson.version),
    `apps/desktop/release-notes.json has no entry for ${packageJson.version}`,
  );
});

test("the feed carries the release's entry as JSON", () => {
  const notes = {
    format: 1,
    releases: [{ version: "1.2.3", date: "2026-11-29", headline: "A headline", items: [{ kind: "new", title: "A", body: "B" }] }],
  };
  assert.deepEqual(JSON.parse(releaseNotesFeedText("1.2.3", { notes })), notes.releases[0]);
  assert.equal(releaseNotesFeedText("1.2.4", { notes }), "LetAgents desktop 1.2.4", "local packaging falls back");
  assert.throws(() => releaseNotesFeedText("1.2.4", { notes, required: true }), /no entry for 1\.2\.4/);
});

test("malformed notes are refused with every problem named", () => {
  const problems = releaseNotesProblems({
    format: 1,
    releases: [
      { version: "1.2.3", date: "2026-11-29", headline: "", items: [{ kind: "shiny", title: "", body: "x", action: { label: "Go", target: "nowhere" } }] },
      { version: "1.2.4", date: "29 Nov", headline: "h", items: [] },
    ],
  });
  assert.ok(problems.some((problem) => /headline is missing/.test(problem)));
  assert.ok(problems.some((problem) => /kind must be/.test(problem)));
  assert.ok(problems.some((problem) => /title is missing/.test(problem)));
  assert.ok(problems.some((problem) => /known target/.test(problem)));
  assert.ok(problems.some((problem) => /newest first/.test(problem)));
  assert.ok(problems.some((problem) => /YYYY-MM-DD/.test(problem)));
  assert.ok(problems.some((problem) => /at least one item/.test(problem)));
  assert.throws(() => releaseNotesFeedText("1.2.3", { notes: { format: 1, releases: [{}] } }), /not valid/);
});
