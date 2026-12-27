import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { stringify } from "yaml";

import { findProblems, LIST, readWorkflowCoverage, remainingTestFiles, WORKFLOW } from "./verify-server-test-coverage.mjs";

const A = "src/api/__tests__/a.test.ts";
const B = "src/api/__tests__/b.test.ts";

// Makes a small repository. `steps` are the steps of one job; a string is a
// `run:` step. `job` and `workflow` add keys at those levels. `sources` gives
// some files a content.
function repository(t, { steps = [], job = {}, jobs = {}, workflow = {}, scripts = {}, desktopScripts = {}, list = [], files = [A, B], sources = {} }) {
  const root = mkdtempSync(path.join(tmpdir(), "server-test-coverage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  mkdirSync(path.join(root, "src"), { recursive: true });
  for (const file of files) write(file, "");
  for (const [file, source] of Object.entries(sources)) write(file, source);
  write("package.json", JSON.stringify({ scripts }));
  write("apps/desktop/package.json", JSON.stringify({ scripts: desktopScripts }));
  write(LIST, JSON.stringify(list));
  write(WORKFLOW, stringify({
    on: { pull_request: { branches: ["staging"] } },
    jobs: {
      checks: { "runs-on": "ubuntu-latest", steps: steps.map((step) => (typeof step === "string" ? { run: step } : step)), ...job },
      ...jobs,
    },
    ...workflow,
  }));
  return root;
}

function coveredBy(t, options) {
  const { covered, unreadable } = readWorkflowCoverage(repository(t, options));
  assert.deepEqual(unreadable, []);
  return [...covered].sort();
}

function problemsOf(t, options) {
  return findProblems(repository(t, options)).problems.join("\n\n");
}

test("a repository whose tests all run, or are listed, has no problems", (t) => {
  assert.equal(problemsOf(t, { steps: [`node --import tsx --test ${A}`], list: [B] }), "");
});

test("an uncovered file that is not listed fails and says where to add it", (t) => {
  const problems = problemsOf(t, { steps: [`node --test ${A}`] });
  assert.match(problems, /run in no CI job\. .* must run `node scripts\/run-remaining-server-tests\.mjs`/);
  assert.match(problems, /- src\/api\/__tests__\/b\.test\.ts$/);
  assert.doesNotMatch(problems, /a\.test\.ts/);
});

test("a listed file that CI now runs fails, so the list only shrinks", (t) => {
  assert.match(problemsOf(t, { steps: [`node --test ${A} ${B}`], list: [B] }), /CI now runs these test files\. Remove them from .*\n {2}- src\/api\/__tests__\/b\.test\.ts$/);
});

test("a listed file that does not exist fails", (t) => {
  assert.match(problemsOf(t, { steps: [`node --test ${A} ${B}`], list: ["src/api/__tests__/gone.test.ts"] }), /are not test files under src\/ or shared\/.*\n {2}- src\/api\/__tests__\/gone\.test\.ts$/);
});

test("a workflow step that names a missing file fails, also in a conditional step", (t) => {
  const missing = "src/api/__tests__/typo.test.ts";
  for (const step of [`node --test ${missing}`, { if: "false", run: `node --test ${missing}` }]) {
    assert.match(problemsOf(t, { steps: [`node --test ${A} ${B}`, step] }), /names test files that do not exist.*\n {2}- src\/api\/__tests__\/typo\.test\.ts \(job "checks", step "2"\)$/);
  }
});

test("a broken list fails", (t) => {
  for (const list of [{}, [1], [B, B]]) {
    assert.throws(() => problemsOf(t, { steps: [`node --test ${A}`], list }), /must be a JSON array/);
  }
});

test("the shapes ci.yml uses are resolved", (t) => {
  for (const [name, options] of Object.entries({
    "a glob": { steps: ["node --test src/api/__tests__/*.test.ts"] },
    "a folded or continued command": { steps: [`node \\\n --import ./node_modules/tsx/dist/loader.mjs\\\n --test --test-concurrency=1 ${A} ${B}`] },
    "npm scripts that call npm scripts": { steps: ["npm run outer"], scripts: { outer: "node build.mjs && npm run inner -- src/api/__tests__/b.test.ts", inner: `node --test ${A}` } },
    "a pre script": { steps: ["npm test"], scripts: { pretest: `node --test ${A}`, test: `node --test ${B}` } },
    "cd": { steps: ["cd src/api && node --test __tests__/a.test.ts __tests__/b.test.ts"] },
    "working-directory": { steps: [{ "working-directory": "src/api", run: "node --test __tests__/*.test.ts" }] },
    "a guarded command on another line": { steps: [`git fetch origin "+x:y" \\\n  || echo "not fetched"\nBASE="origin/\${BASE}" node --test ${A} ${B}`] },
    "a matrix group": {
      job: { strategy: { matrix: { group: [1, 2] } } },
      steps: [{ if: "matrix.group == 1", run: `node --test ${A}` }, { if: "${{ matrix.group == 2 }}", run: `node --test ${B}` }],
    },
    "the always-true job condition": { job: { if: "inputs.purpose != 'room-ack-evaluation'" }, steps: [`node --test ${A} ${B}`] },
  })) {
    assert.deepEqual(coveredBy(t, options), [A, B], name);
  }
});

test("a name that no job certainly runs is not coverage", (t) => {
  const run = `node --test ${A}`;
  for (const [name, options] of Object.entries({
    "a shell comment": { steps: [`echo ok # ${run}\n# ${run}`] },
    "a step name": { steps: [{ name: run, run: "echo ok" }] },
    "a step that is off": { steps: [{ if: false, run }] },
    "a conditional step": { steps: [{ if: "steps.changes.outputs.run == 'true'", run }] },
    "a matrix group that does not exist": { job: { strategy: { matrix: { group: [1, 2] } } }, steps: [{ if: "matrix.group == 3", run }] },
    "an excluded matrix": { job: { strategy: { matrix: { group: [1], exclude: [{ group: 1 }] } } }, steps: [{ if: "matrix.group == 1", run }] },
    "a non-blocking step": { steps: [{ "continue-on-error": true, run }] },
    "a non-blocking job": { job: { "continue-on-error": true }, steps: [run] },
    "a conditional job": { job: { if: "github.ref == 'refs/heads/staging'" }, steps: [run] },
    "a job that waits for a conditional job": { job: { needs: "gate" }, jobs: { gate: { if: "false", steps: [] } }, steps: [run] },
  })) {
    assert.deepEqual(coveredBy(t, options), [], name);
  }
  assert.match(
    problemsOf(t, { steps: [{ if: "false", run }], list: [B] }),
    /a\.test\.ts \(named, but it does not count: job "checks", step "1": the step has the condition "false"\)/,
  );
});

test("a test command that cannot be followed is an error, not coverage", (t) => {
  for (const step of [
    `npx tsx --test ${A}`,
    "npx vitest",
    `bash -c "node --test ${A}"`,
    `node ${A}`,
    `FILES="${A}"\nnode --test $FILES`,
    "node --test $(ls src/api/__tests__/*.ts)",
    "node --test",
    "node --test src/api/__tests__",
    "node --test src/api/**/*.test.ts",
    "node --test src/*/__tests__/a.test.ts",
    "node --test src/api/__tests__/[ab].test.ts",
    "node --test src/api/__tests__/nothing*.test.ts",
    `node --test --test-name-pattern=x ${A}`,
    `node --test --test-shard=1/2 ${A}`,
    `node --test ${A} --test-only`,
    `node --test ${A} || true`,
    `node --test ${A} | tee log`,
    `node --test ${A} &`,
    `true && node --test ${A}\necho done`,
    `if [ -n "$X" ]; then node --test ${A}; fi`,
    `case "$X" in a) node --test ${A} ;; esac`,
    `exit 0\nnode --test ${A}`,
    `set +e\nnode --test ${A}\necho done`,
    `cd "$DIR" && node --test a.test.ts`,
    `NODE_OPTIONS=--test-only node --test ${A}`,
    `cat <<EOF\nnode --test ${A}\nEOF`,
    `echo "node --test ${A}`,
    "npm run missing",
    "npm run loop",
    "npm run masked",
    "npm run --if-present ok",
    'npm run "$SCRIPT"',
    "node scripts/retry.mjs npm run ok",
    "node scripts/run-remaining-server-tests.mjs",
    "node scripts/run-remaining-server-tests.mjs --with-database",
    "node scripts/run-remaining-server-tests.mjs --without-database || true",
    "cd src && node scripts/run-remaining-server-tests.mjs --without-database",
    { shell: "pwsh", run: `node --test ${A}` },
    { env: { NODE_OPTIONS: "--test-only" }, run: `node --test ${A}` },
  ]) {
    const { covered, unreadable } = readWorkflowCoverage(repository(t, {
      steps: [step],
      scripts: { ok: `node --test ${A}`, masked: `node --test ${A}; echo done`, loop: "npm run loop" },
    }));
    assert.deepEqual([...covered], [], JSON.stringify(step));
    assert.equal(unreadable.length, 1, `${JSON.stringify(step)} must be an error`);
    assert.match(unreadable[0], /^job "checks", step "1": ./);
  }
});

test("an unreadable step fails the check even when every file is covered", (t) => {
  assert.match(problemsOf(t, { steps: [`node --test ${A} ${B}`, "npx vitest"] }), /cannot tell which tests these parts of .* run/);
});

test("a paths filter, shared defaults or NODE_OPTIONS fail the check", (t) => {
  const steps = [`node --test ${A} ${B}`];
  for (const options of [
    { workflow: { on: { pull_request: { paths: ["src/**"] } } } },
    { workflow: { on: { push: {} } } },
    { workflow: { defaults: { run: { shell: "sh" } } } },
    { workflow: { env: { NODE_OPTIONS: "--test-only" } } },
    { job: { defaults: { run: { "working-directory": "src" } } } },
    { job: { env: { NODE_OPTIONS: "--test-only" } } },
  ]) {
    assert.match(problemsOf(t, { steps, ...options }), /cannot tell which tests/, JSON.stringify(options));
  }
});

test("the desktop suites' computed file lists are allowed and count for nothing", (t) => {
  assert.deepEqual(coveredBy(t, {
    steps: [`case "\${SUITE}" in\n  one)\n    npm --prefix apps/desktop run test:one || status=1\n    ;;\n  "two "*)\n    cd apps/desktop\n    mapfile -t files < <(tr -d '\\r' < list.txt)\n    npm run test:files -- "\${files[@]}"\n    ;;\n  *)\n    npm --prefix apps/desktop run test:one\n    ;;\nesac`],
    desktopScripts: { "test:one": "npm run test:files -- one/*.test.ts", "test:files": "node --import tsx --test" },
  }), []);
});

const WITHOUT_DATABASE = "node scripts/run-remaining-server-tests.mjs --without-database";
const WITH_DATABASE = "node scripts/run-remaining-server-tests.mjs --with-database";
const READS_DATABASE = "const url = process.env.TEST_DB_URL;";
const DATABASE_ENV = { TEST_DB_URL: "postgres://test:test@localhost:5432/test" };

test("a file that reads TEST_DB_URL does not count in a job without it", (t) => {
  const steps = [`node --test ${A} ${B}`];
  const problems = problemsOf(t, { steps, sources: { [B]: READS_DATABASE } });
  assert.match(problems, /- src\/api\/__tests__\/b\.test\.ts \(named, but it does not count: .*the file reads TEST_DB_URL, which the job does not set\)$/);
  assert.doesNotMatch(problems, /a\.test\.ts/);

  const helper = "src/api/__tests__/db/harness.ts";
  const throughHelper = { [B]: 'import { pool } from "./db/harness.js";', [helper]: 'export * from "./pool.js";', "src/api/__tests__/db/pool.ts": READS_DATABASE };
  assert.deepEqual(coveredBy(t, { steps, sources: throughHelper }), [A], "through helpers");

  assert.deepEqual(coveredBy(t, { steps, sources: throughHelper, job: { env: DATABASE_ENV } }), [A, B], "the job sets it");
  assert.deepEqual(coveredBy(t, { steps: [{ env: DATABASE_ENV, run: steps[0] }], sources: throughHelper }), [A, B], "the step sets it");
  assert.deepEqual(coveredBy(t, { steps: [{ env: { TEST_DB_URL: "" }, run: steps[0] }], sources: throughHelper, job: { env: DATABASE_ENV } }), [A], "the step clears it");
});

test("the remaining-tests runner covers the files no other step runs, by database need", (t) => {
  const C = "src/shared/c.test.ts";
  const D = "shared/d.test.mjs";
  const options = {
    files: [A, B, C, D],
    sources: { [B]: READS_DATABASE },
    steps: [`node --test ${A}`, WITHOUT_DATABASE],
    jobs: { database: { env: DATABASE_ENV, steps: [WITH_DATABASE].map((run) => ({ run })) } },
  };
  assert.equal(problemsOf(t, options), "");
  assert.deepEqual(remainingTestFiles(repository(t, options)), { withoutDatabase: [D, C], withDatabase: [B] });
  assert.deepEqual(remainingTestFiles(repository(t, { ...options, list: [C] })), { withoutDatabase: [D], withDatabase: [B] });

  const withoutDatabaseJob = problemsOf(t, { ...options, jobs: {} });
  assert.match(withoutDatabaseJob, /- src\/api\/__tests__\/b\.test\.ts$/);
  assert.doesNotMatch(withoutDatabaseJob, /[acd]\.test/);
  assert.match(problemsOf(t, { ...options, steps: [`node --test ${A}`] }), /- shared\/d\.test\.mjs\n {2}- src\/shared\/c\.test\.ts$/);
  assert.match(problemsOf(t, { ...options, steps: [`node --test ${A}`, { if: "false", run: WITHOUT_DATABASE }] }), /- shared\/d\.test\.mjs\n/);
  assert.match(problemsOf(t, { ...options, steps: [...options.steps, WITH_DATABASE], jobs: {} }), /--with-database needs TEST_DB_URL, which the job does not set/);
});

test("the remaining-tests runner refuses to guess when a step cannot be followed", (t) => {
  assert.throws(() => remainingTestFiles(repository(t, { steps: ["npx vitest"] })), /Cannot tell which tests/);
});
