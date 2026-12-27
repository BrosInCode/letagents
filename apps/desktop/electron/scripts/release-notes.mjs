import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The person-facing notes of each desktop release live in
// apps/desktop/release-notes.json. The app ships the file (What's new and
// Settings → Updates read it), and the release puts the new version's entry
// into the update feed's releaseNotes as JSON, so an app that has downloaded
// the update can show what it brings before the restart.

const NOTES_PATH = fileURLToPath(new URL("../../release-notes.json", import.meta.url));
const VERSION = /^\d+\.\d+\.\d+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const KINDS = new Set(["new", "improved", "fixed"]);
const TARGETS = new Set(["my-work", "settings:updates", "settings:styling"]);

function compareVersions(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

/** Every problem in a notes file, as sentences. Empty when it is valid. */
export function releaseNotesProblems(notes) {
  const problems = [];
  if (notes?.format !== 1 || !Array.isArray(notes.releases)) return ["release-notes.json needs format 1 and a releases list."];
  const seen = new Set();
  notes.releases.forEach((release, index) => {
    const where = `releases[${index}]${typeof release?.version === "string" ? ` (${release.version})` : ""}`;
    if (typeof release?.version !== "string" || !VERSION.test(release.version)) problems.push(`${where}: version must be x.y.z.`);
    else if (seen.has(release.version)) problems.push(`${where}: version appears twice.`);
    else seen.add(release.version);
    if (index > 0 && typeof release?.version === "string" && typeof notes.releases[index - 1]?.version === "string"
      && compareVersions(notes.releases[index - 1].version, release.version) <= 0) {
      problems.push(`${where}: releases must be listed newest first.`);
    }
    if (typeof release?.date !== "string" || !DATE.test(release.date)) problems.push(`${where}: date must be YYYY-MM-DD.`);
    if (typeof release?.headline !== "string" || !release.headline.trim()) problems.push(`${where}: headline is missing.`);
    if (!Array.isArray(release?.items) || release.items.length === 0) {
      problems.push(`${where}: needs at least one item.`);
      return;
    }
    release.items.forEach((item, itemIndex) => {
      const at = `${where}.items[${itemIndex}]`;
      if (!KINDS.has(item?.kind)) problems.push(`${at}: kind must be new, improved or fixed.`);
      if (typeof item?.title !== "string" || !item.title.trim()) problems.push(`${at}: title is missing.`);
      if (typeof item?.body !== "string" || !item.body.trim()) problems.push(`${at}: body is missing.`);
      if (item?.action !== undefined && (typeof item.action?.label !== "string" || !TARGETS.has(item.action?.target))) {
        problems.push(`${at}: action needs a label and a known target (${[...TARGETS].join(", ")}).`);
      }
    });
  });
  return problems;
}

export function readReleaseNotes(path = NOTES_PATH) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * The update feed's releaseNotes for `version`: the release's entry as JSON.
 * Without an entry a release fails when `required` is set (the release
 * workflow sets it); local and preview packaging fall back to plain text.
 */
export function releaseNotesFeedText(version, { required = false, notes = readReleaseNotes() } = {}) {
  const problems = releaseNotesProblems(notes);
  if (problems.length) throw new Error(`release-notes.json is not valid:\n${problems.join("\n")}`);
  const release = notes.releases.find((entry) => entry.version === version);
  if (release) return JSON.stringify(release);
  if (required) {
    throw new Error(`release-notes.json has no entry for ${version}. Add what this release changes for people before releasing it.`);
  }
  return `LetAgents desktop ${version}`;
}
