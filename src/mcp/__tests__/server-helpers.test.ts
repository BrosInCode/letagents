import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { execSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join, resolve, sep } from "path";
import { tmpdir } from "os";
import { findExistingConfig, resolveGitRoot } from "../server/repo-context.js";
import { readCommandOutput } from "../server/runtime/identity/config.js";

function makeTempGitRepo(): string {
  const dir = join(tmpdir(), `letagents-test-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  execSync("git init", { cwd: dir, stdio: "pipe" });
  execSync(
    "git -c user.name=LetAgents -c user.email=letagents@example.com commit --allow-empty -m init",
    { cwd: dir, stdio: "pipe" }
  );
  return dir;
}

function cleanup(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

describe("readCommandOutput", () => {
  it("ends when another process keeps the finished command's output pipe open", () => {
    const dir = mkdtempSync(join(tmpdir(), "letagents-command-output-"));
    const script = join(dir, "command.cjs");
    const pidFile = join(dir, "holder.pid");
    // The command exits at once; the program it leaves behind holds its stdout for 20 seconds.
    writeFileSync(script, `
      const holder = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], {
        cwd: require("node:os").tmpdir(), detached: true, stdio: ["ignore", "inherit", "ignore"], windowsHide: true,
      });
      require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(holder.pid));
      holder.unref();
    `);
    const startedAt = Date.now();
    try {
      assert.equal(readCommandOutput(`"${process.execPath}" "${script}"`), null);
      assert.ok(Date.now() - startedAt < 15_000, `waited ${Date.now() - startedAt} ms`);
    } finally {
      try { process.kill(Number(readFileSync(pidFile, "utf8"))); } catch { /* already gone */ }
      cleanup(dir);
    }
  });
});

describe("resolveGitRoot", () => {
  let repoDir = "";

  before(() => {
    repoDir = makeTempGitRepo();
  });

  after(() => cleanup(repoDir));

  // git prints the long, real path; on Windows the temp directory is handed
  // out under its short 8.3 name, which only the native realpath expands.
  const realRepoDir = () => realpathSync.native(repoDir);

  it("returns the repo root when called from repo root", () => {
    assert.equal(resolveGitRoot(repoDir), realRepoDir());
  });

  it("returns the repo root when called from a subdirectory", () => {
    const subDir = join(repoDir, "src", "deep", "path");
    mkdirSync(subDir, { recursive: true });
    assert.equal(resolveGitRoot(subDir), realRepoDir());
  });

  it("returns git's forward-slash output as a native path", () => {
    const printed = "C:/Users/owner/repo\n";
    const root = resolveGitRoot(repoDir, () => printed);
    assert.equal(root, resolve("C:/Users/owner/repo"));
    if (process.platform === "win32") assert.equal(root, ["C:", "Users", "owner", "repo"].join(sep));
    assert.equal(resolveGitRoot(repoDir, () => "\n"), null);
    assert.equal(resolveGitRoot(repoDir, () => { throw new Error("not a git repository"); }), null);
  });

  it("returns null when not inside a git repo", () => {
    const nonRepoDir = join(tmpdir(), `no-git-${Date.now()}`);
    mkdirSync(nonRepoDir, { recursive: true });
    try {
      assert.equal(resolveGitRoot(nonRepoDir), null);
    } finally {
      cleanup(nonRepoDir);
    }
  });

  it("returns null for a non-existent directory", () => {
    assert.equal(resolveGitRoot(join(tmpdir(), "does-not-exist-12345")), null);
  });
});

describe("findExistingConfig", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = join(tmpdir(), `letagents-cfg-test-${Date.now()}`);
    mkdirSync(tempDir, { recursive: true });
  });

  afterEach(() => cleanup(tempDir));

  it("returns null when no .letagents.json exists anywhere", () => {
    const subDir = join(tempDir, "a", "b", "c");
    mkdirSync(subDir, { recursive: true });
    assert.equal(findExistingConfig(subDir), null);
  });

  it("finds config in the start directory", () => {
    writeFileSync(join(tempDir, ".letagents.json"), JSON.stringify({ room: "test" }));
    assert.equal(findExistingConfig(tempDir), tempDir);
  });

  it("finds config in a parent directory when called from subdirectory", () => {
    const subDir = join(tempDir, "nested", "path");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(tempDir, ".letagents.json"), JSON.stringify({ room: "test" }));
    assert.equal(findExistingConfig(subDir), tempDir);
  });

  it("returns the closest config when multiple exist in the tree", () => {
    const subDir = join(tempDir, "nested");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(tempDir, ".letagents.json"), JSON.stringify({ room: "root" }));
    writeFileSync(join(subDir, ".letagents.json"), JSON.stringify({ room: "nested" }));
    assert.equal(findExistingConfig(subDir), subDir);
  });
});
