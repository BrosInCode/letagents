import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  clearInstallAttempt,
  previousLaunchVersion,
  readInstallAttempt,
  resolveInstallAttempt,
  writeInstallAttempt,
} from "../main/update-install-record.js";

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), "letagents-install-record-"));
}

test("an install attempt is written whole, owner-only, and read back", async () => {
  const folder = await scratch();
  try {
    const path = join(folder, "update-install-attempt.json");
    writeInstallAttempt(path, { version: "0.1.146", fromVersion: "0.1.145", at: "2026-11-29T15:00:00.000Z" });
    assert.deepEqual(readInstallAttempt(path), { version: "0.1.146", fromVersion: "0.1.145", at: "2026-11-29T15:00:00.000Z" });
    if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
    clearInstallAttempt(path);
    assert.equal(readInstallAttempt(path), null);
    clearInstallAttempt(path);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("a malformed record reads as none", async () => {
  const folder = await scratch();
  try {
    const path = join(folder, "attempt.json");
    for (const body of ["{", "{}", JSON.stringify({ version: "latest", fromVersion: "0.1.145", at: "2026-11-29T15:00:00Z" })]) {
      await writeFile(path, body);
      assert.equal(readInstallAttempt(path), null, body);
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("the launch after a restart tells installed, not applied and stale apart", () => {
  const attempt = { version: "0.1.146", fromVersion: "0.1.145", at: "2026-11-29T15:00:00.000Z" };
  const soon = Date.parse("2026-11-29T15:01:00.000Z");
  assert.deepEqual(resolveInstallAttempt(attempt, "0.1.146", soon), { kind: "installed", fromVersion: "0.1.145" });
  assert.deepEqual(resolveInstallAttempt(attempt, "0.1.147", soon), { kind: "installed", fromVersion: "0.1.145" });
  assert.deepEqual(resolveInstallAttempt(attempt, "0.1.145", soon), { kind: "not-applied", version: "0.1.146" });
  assert.deepEqual(resolveInstallAttempt(attempt, "0.1.145", Date.parse("2026-12-07T15:00:00.000Z")), { kind: "stale" });
  assert.deepEqual(resolveInstallAttempt(null, "0.1.145", soon), { kind: "none" });
});

test("the previous launch's version comes from the last line of the update log", async () => {
  const folder = await scratch();
  try {
    const log = join(folder, "desktop-updater.jsonl");
    const line = (version: string, event: string) => JSON.stringify({ at: "2026-11-29T15:00:00.000Z", current_version: version, event });
    await writeFile(log, `${line("0.1.144", "check_started")}\n${line("0.1.145", "install_started")}\n`);
    assert.equal(previousLaunchVersion([log]), "0.1.145");
    // A missing or empty log falls back to the rotated one.
    await writeFile(log, "");
    await writeFile(`${log}.previous`, `${line("0.1.143", "update_not_available")}\n`);
    assert.equal(previousLaunchVersion([log, `${log}.previous`]), "0.1.143");
    assert.equal(previousLaunchVersion([join(folder, "missing.jsonl")]), null);
    // The first line of the tail may be cut: it is skipped, not trusted.
    const long = `${"x".repeat(20_000)}\n${line("0.1.140", "check_started")}\n`;
    await writeFile(log, long);
    assert.equal(previousLaunchVersion([log]), "0.1.140");
    assert.ok((await readFile(log, "utf8")).length > 16_384);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
