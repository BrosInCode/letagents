#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { LIST, remainingTestFiles } from "./verify-server-test-coverage.mjs";

// Runs every test file under src/ and shared/ that no other step of ci.yml runs
// and that scripts/server-tests-not-in-ci.json does not exclude. A new or split
// test file is picked up here without a change to ci.yml.
//
//   --without-database  the files that never read TEST_DB_URL
//   --with-database     the files that do; TEST_DB_URL must be set
//
// A test that is skipped fails the run. Many database tests skip themselves
// and exit 0 when TEST_DB_URL is missing, which would look like a pass.

const MODES = { "--without-database": "withoutDatabase", "--with-database": "withDatabase" };

function main() {
  const mode = process.argv.length === 3 ? MODES[process.argv[2]] : undefined;
  if (!mode) throw new Error(`Pass one of ${Object.keys(MODES).join(" or ")}.`);
  if (mode === "withDatabase" && !process.env.TEST_DB_URL) throw new Error("--with-database needs TEST_DB_URL.");

  const files = remainingTestFiles(process.cwd())[mode];
  if (files.length === 0) {
    console.log("No remaining test files to run.");
    return;
  }
  console.log(`Running ${files.length} test files that no other CI step runs:`);
  console.log(files.map((file) => `  ${file}`).join("\n"));

  // Only TEST_DB_URL may name a database, so a DB_URL from a developer's shell
  // never reaches a test.
  const env = { ...process.env };
  delete env.DB_URL;
  delete env.NODE_TEST_CONTEXT;
  if (mode === "withoutDatabase") delete env.TEST_DB_URL;

  const folder = mkdtempSync(path.join(tmpdir(), "remaining-server-tests-"));
  try {
    const report = path.join(folder, "skipped.txt");
    const { status, error } = spawnSync(process.execPath, [
      // Only apps/desktop/package.json defines this condition. A server test that
      // imports desktop code then loads its source, not a build CI lacks here.
      "--conditions=letagents-source",
      "--import", "tsx",
      "--test",
      "--test-concurrency=1",
      "--test-reporter=spec", "--test-reporter-destination=stdout",
      `--test-reporter=${new URL("./skipped-test-reporter.mjs", import.meta.url).href}`, `--test-reporter-destination=${report}`,
      ...files,
    ], { env, stdio: "inherit" });
    if (error) throw error;

    const skipped = readFileSync(report, "utf8").trim();
    if (skipped) {
      console.error(`\nThese tests did not run. A test that needs a database must read TEST_DB_URL in its own file or in a helper under __tests__, so that it runs in the database job. If a file cannot run in CI yet, it belongs in ${LIST}:\n${skipped}`);
    }
    process.exitCode = status !== 0 || skipped ? 1 : 0;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
