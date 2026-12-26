import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { LIST, WORKFLOW } from "./verify-server-test-coverage.mjs";

const runner = fileURLToPath(new URL("./run-remaining-server-tests.mjs", import.meta.url));
const modules = fileURLToPath(new URL("../node_modules", import.meta.url));
const FILE = "src/api/__tests__/a.test.ts";
const PASSES = 'import test from "node:test";\ntest("works", () => {});\n';
const DATABASE_TEST = 'import test from "node:test";\nconst skip = process.env.TEST_DB_URL ? false : "set TEST_DB_URL";\ntest("reads rows", { skip }, () => {});\n';

function run(t, sources, mode, { env = {}, list = [] } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "run-remaining-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = { ...sources, [LIST]: JSON.stringify(list), [WORKFLOW]: "on:\n  pull_request: {}\n  push: {}\njobs: {}\n" };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  symlinkSync(modules, path.join(root, "node_modules"), "junction");
  const inherited = { ...process.env };
  delete inherited.TEST_DB_URL;
  const result = spawnSync(process.execPath, [runner, mode], { cwd: root, encoding: "utf8", env: { ...inherited, ...env } });
  return { status: result.status, output: result.stdout + result.stderr };
}

test("a passing run exits 0 and names its files", (t) => {
  const { status, output } = run(t, { [FILE]: PASSES }, "--without-database");
  assert.equal(status, 0, output);
  assert.match(output, /Running 1 test files .*\n {2}src\/api\/__tests__\/a\.test\.ts/);
});

test("tests inside nested describes count", (t) => {
  const source = 'import test from "node:test";\ntest.describe("outer", () => { test.describe("inner", () => { test("works", () => {}); }); });\n';
  const { status, output } = run(t, { [FILE]: source }, "--without-database");
  assert.equal(status, 0, output);
});

test("a failing test fails the run", (t) => {
  assert.equal(run(t, { [FILE]: 'import test from "node:test";\ntest("breaks", () => { throw new Error("no"); });\n' }, "--without-database").status, 1);
});

test("a test that does not run fails the run, and is named", (t) => {
  for (const [body, message] of [
    ['test("later", { skip: "not here" }, () => {});', /a\.test\.ts: "later" was skipped \(not here\)/],
    ['test("later", (t) => t.skip());', /"later" was skipped/],
    ['test.describe("group", { skip: true }, () => { test("inside", () => {}); });', /"group" was skipped/],
    ['test("outer", async (t) => { await t.test("inner", { skip: true }, () => {}); });', /"inner" was skipped/],
    ['test("later", { todo: true }, () => { throw new Error("no"); });', /"later" is marked todo/],
    ['test.describe("full", () => { test("inside", () => {}); });\ntest.describe("empty", () => {});', /"empty" holds no test/],
    ["void test;", /a\.test\.ts: the file ran no test/],
  ]) {
    const { status, output } = run(t, { [FILE]: `${PASSES}${body}\n`.replace(/^[\s\S]*void test;/, "void 0;") }, "--without-database");
    assert.equal(status, 1, body);
    assert.match(output, message);
  }
});

test("a database file runs only in the database run, which needs TEST_DB_URL", (t) => {
  const sources = { [FILE]: DATABASE_TEST };
  assert.match(run(t, sources, "--without-database").output, /No remaining test files/);

  const without = run(t, sources, "--with-database");
  assert.equal(without.status, 1);
  assert.match(without.output, /--with-database needs TEST_DB_URL/);

  const withDatabase = run(t, sources, "--with-database", { env: { TEST_DB_URL: "postgres://unused" } });
  assert.equal(withDatabase.status, 0, withDatabase.output);
});

test("a database need that the source does not show still fails, because the test skips", (t) => {
  const hidden = DATABASE_TEST.replace("process.env.TEST_DB_URL", 'process.env[["TEST", "DB", "URL"].join("_")]').replace("set TEST_DB_URL", "no database");
  const { status, output } = run(t, { [FILE]: hidden }, "--without-database", { env: { TEST_DB_URL: "postgres://unused" } });
  assert.equal(status, 1);
  assert.match(output, /"reads rows" was skipped \(no database\)/);
});

test("DB_URL from the caller's shell never reaches a test", (t) => {
  const source = 'import assert from "node:assert";\nimport test from "node:test";\ntest("sees no DB_URL", () => assert.equal(process.env.DB_URL, undefined));\n';
  const { status, output } = run(t, { [FILE]: source }, "--without-database", { env: { DB_URL: "postgres://real" } });
  assert.equal(status, 0, output);
});

test("listed files do not run, and an unknown mode is refused", (t) => {
  assert.match(run(t, { [FILE]: PASSES }, "--without-database", { list: [FILE] }).output, /No remaining test files/);
  assert.equal(run(t, { [FILE]: PASSES }, "--all").status, 1);
});
