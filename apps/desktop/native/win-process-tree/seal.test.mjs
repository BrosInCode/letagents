import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { checkProcessTreeSeal, compilerVersionFromBanner, sourceDigest } from "./seal.mjs";

const seal = JSON.parse(readFileSync(new URL("../../../../shared/letagents-process-tree.seal.json", import.meta.url), "utf8"));

test("the seal names the committed source", () => {
  assert.equal(sourceDigest(readFileSync(new URL("./letagents-process-tree.c", import.meta.url))), seal.sourceSha256);
});

test("the source digest does not depend on the checkout's line endings", () => {
  assert.equal(sourceDigest(Buffer.from("a\r\nb\r\n")), sourceDigest(Buffer.from("a\nb\n")));
});

test("a build is checked against the seal of its compiler", () => {
  const sealed = { sourceSha256: "s", builds: { x64: { sha256: "d", vcToolsVersion: "14.44.1", compilerVersion: "19.44.1", windowsSdkVersion: "10.0.1" } } };
  const build = { arch: "x64", sourceSha256: "s", sha256: "d", vcToolsVersion: "14.44.1", compilerVersion: "19.44.1", windowsSdkVersion: "10.0.1" };
  assert.equal(checkProcessTreeSeal(sealed, build).level, "ok");
  // Same compiler, other bytes: not reproducible, or the seal is wrong.
  assert.equal(checkProcessTreeSeal(sealed, { ...build, sha256: "e" }).level, "error");
  // The source changed without the seal.
  assert.equal(checkProcessTreeSeal(sealed, { ...build, sourceSha256: "t" }).level, "error");
  // A newer compiler on the runner: reported with the values to reseal.
  const newer = checkProcessTreeSeal(sealed, { ...build, sha256: "e", vcToolsVersion: "14.45.0", compilerVersion: "19.45.0" });
  assert.equal(newer.level, "warning");
  assert.match(newer.message, /"sha256":"e"/);
  assert.equal(checkProcessTreeSeal(sealed, { ...build, arch: "arm64" }).level, "warning");
});

test("a seal may name one build for each compiler while a runner image rolls out", () => {
  const old = { sha256: "d", vcToolsVersion: "14.44.1", compilerVersion: "19.44.1", windowsSdkVersion: "10.0.1" };
  const sealed = { sourceSha256: "s", builds: { x64: [old, { sha256: "e", vcToolsVersion: "14.45.0", compilerVersion: "19.45.0", windowsSdkVersion: "10.0.1" }] } };
  const build = { arch: "x64", sourceSha256: "s", ...old };
  assert.equal(checkProcessTreeSeal(sealed, build).level, "ok");
  assert.equal(checkProcessTreeSeal(sealed, { ...build, sha256: "e", vcToolsVersion: "14.45.0", compilerVersion: "19.45.0" }).level, "ok");
  // Each build is checked against its own compiler's bytes, not any sealed bytes.
  assert.equal(checkProcessTreeSeal(sealed, { ...build, sha256: "e" }).level, "error");
  assert.equal(checkProcessTreeSeal(sealed, { ...build, sha256: "d", vcToolsVersion: "14.45.0", compilerVersion: "19.45.0" }).level, "error");
  const third = checkProcessTreeSeal(sealed, { ...build, sha256: "f", vcToolsVersion: "14.46.0" });
  assert.equal(third.level, "warning");
  assert.match(third.message, /14\.44\.1.*14\.45\.0/);
});

test("a serviced compiler inside one toolset needs its own sealed build", () => {
  // Visual Studio 18.13 put compiler 19.52.37032 in the folder of MSVC 14.52.37025, which had 19.52.37029.
  const tools = { vcToolsVersion: "14.52.37025", windowsSdkVersion: "10.0.26100.0" };
  const before = { ...tools, sha256: "d", compilerVersion: "19.52.37029" };
  const after = { ...tools, sha256: "e", compilerVersion: "19.52.37032" };
  const build = { arch: "x64", sourceSha256: "s" };
  const only = { sourceSha256: "s", builds: { x64: [before] } };
  // Not sealed yet: an error that names both compilers and the build to add, whatever the bytes.
  const unsealed = checkProcessTreeSeal(only, { ...build, ...after });
  assert.equal(unsealed.level, "error");
  assert.match(unsealed.message, /19\.52\.37029, not for this compiler 19\.52\.37032/);
  assert.match(unsealed.message, /"sha256":"e".*"compilerVersion":"19\.52\.37032"/);
  assert.equal(checkProcessTreeSeal(only, { ...build, ...after, sha256: "d" }).level, "error");
  const both = { sourceSha256: "s", builds: { x64: [before, after] } };
  assert.equal(checkProcessTreeSeal(both, { ...build, ...before }).level, "ok");
  assert.equal(checkProcessTreeSeal(both, { ...build, ...after }).level, "ok");
  // One compiler's sealed bytes are not accepted from the other.
  assert.equal(checkProcessTreeSeal(both, { ...build, ...after, sha256: "d" }).level, "error");
  assert.equal(checkProcessTreeSeal(both, { ...build, ...before, sha256: "e" }).level, "error");
  // A sealed build that names no compiler matches none.
  assert.equal(checkProcessTreeSeal({ sourceSha256: "s", builds: { x64: { ...tools, sha256: "d" } } }, { ...build, ...before }).level, "error");
});

test("the compiler version is read from cl.exe's banner in any language", () => {
  assert.equal(compilerVersionFromBanner("Microsoft (R) C/C++ Optimizing Compiler Version 19.52.37032 for x64\r\nCopyright (C) Microsoft Corporation."), "19.52.37032");
  assert.equal(compilerVersionFromBanner("Microsoft(R) C/C++ Optimizing Compiler Version 19.52.37032.1(x64)"), "19.52.37032.1");
  assert.equal(compilerVersionFromBanner("Version 19.52.37032.0 for x64"), "19.52.37032");
  assert.equal(compilerVersionFromBanner("VCToolsVersion=14.52.37025\nWindowsSDKVersion=10.0.26100.0\\"), "unknown");
  assert.equal(compilerVersionFromBanner(undefined), "unknown");
});

test("the committed seal has a well-formed build for each compiler it names", () => {
  for (const [arch, entry] of Object.entries(seal.builds)) {
    const builds = Array.isArray(entry) ? entry : [entry];
    assert.ok(builds.length > 0, arch);
    for (const build of builds) {
      assert.match(build.sha256, /^[0-9a-f]{64}$/);
      assert.match(build.vcToolsVersion, /^\d+\.\d+\.\d+$/);
      assert.match(build.compilerVersion, /^19\.\d+\.\d+(\.[1-9]\d*)?$/);
      assert.match(build.windowsSdkVersion, /^\d+\.\d+\.\d+\.\d+$/);
    }
    const tools = builds.map((build) => `${build.vcToolsVersion} ${build.compilerVersion} ${build.windowsSdkVersion}`);
    assert.equal(new Set(tools).size, tools.length, `${arch}: one build for each toolset, compiler and SDK`);
    assert.equal(new Set(builds.map((build) => build.sha256)).size, builds.length, `${arch}: no build twice`);
  }
});
