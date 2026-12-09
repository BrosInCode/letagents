import assert from "node:assert/strict";
import test from "node:test";

import { parseGitHubRepository, repositoryNameForFolder } from "../main/rooms/share-project.js";

test("Share reads a GitHub repository from every remote form and refuses the rest", () => {
  for (const value of [
    "octo/notes",
    "https://github.com/octo/notes",
    "https://github.com/octo/notes.git",
    "https://github.com/octo/notes/",
    "git@github.com:octo/notes.git",
    "ssh://git@github.com/octo/notes.git",
  ]) assert.equal(parseGitHubRepository(value), "octo/notes", value);
  for (const value of ["notes", "https://gitlab.com/octo/notes", "octo/../notes", "octo/notes/extra", "-octo/notes", ""]) {
    assert.equal(parseGitHubRepository(value), null, value);
  }
});

test("a folder name becomes a repository name GitHub accepts", () => {
  assert.equal(repositoryNameForFolder("My Project"), "My-Project");
  assert.equal(repositoryNameForFolder("  notes (2026) "), "notes-2026");
  assert.equal(repositoryNameForFolder("café"), "caf");
  assert.equal(repositoryNameForFolder("🙂"), "project");
});
