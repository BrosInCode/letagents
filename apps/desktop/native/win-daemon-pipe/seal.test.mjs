import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { win32 } from "node:path";
import test from "node:test";

import { checkDaemonPipeSeal, compilerVersionFromBanner, sourceDigest } from "./seal.mjs";
import {
  DAEMON_PIPE_ADDON_ENV,
  daemonPipeAddonCandidates,
  findDaemonPipeAddon,
  parseInstallLocation,
  sealedDaemonPipeAddonSha256s,
} from "../../../../shared/daemon-pipe-native.mjs";

const seal = JSON.parse(readFileSync(new URL("../../../../shared/letagents-daemon-pipe.seal.json", import.meta.url), "utf8"));

test("the seal names the committed source", () => {
  assert.equal(sourceDigest(readFileSync(new URL("./letagents-daemon-pipe.c", import.meta.url))), seal.sourceSha256);
});

test("the source digest does not depend on the checkout's line endings", () => {
  assert.equal(sourceDigest(Buffer.from("a\r\nb\r\n")), sourceDigest(Buffer.from("a\nb\n")));
});

test("a build is checked against the seal of its compiler", () => {
  const sealed = { sourceSha256: "s", builds: { x64: { sha256: "d", vcToolsVersion: "14.44.1", compilerVersion: "19.44.1", windowsSdkVersion: "10.0.1" } } };
  const build = { arch: "x64", sourceSha256: "s", sha256: "d", vcToolsVersion: "14.44.1", compilerVersion: "19.44.1", windowsSdkVersion: "10.0.1" };
  assert.equal(checkDaemonPipeSeal(sealed, build).level, "ok");
  // Same compiler, other bytes: not reproducible, or the seal is wrong.
  assert.equal(checkDaemonPipeSeal(sealed, { ...build, sha256: "e" }).level, "error");
  // The source changed without the seal.
  assert.equal(checkDaemonPipeSeal(sealed, { ...build, sourceSha256: "t" }).level, "error");
  // A newer compiler on the runner: reported with the values to reseal.
  const newer = checkDaemonPipeSeal(sealed, { ...build, sha256: "e", vcToolsVersion: "14.45.0", compilerVersion: "19.45.0" });
  assert.equal(newer.level, "warning");
  assert.match(newer.message, /"sha256":"e"/);
  assert.equal(checkDaemonPipeSeal(sealed, { ...build, arch: "arm64" }).level, "warning");
});

test("a seal may name one build for each compiler while a runner image rolls out", () => {
  const old = { sha256: "d", vcToolsVersion: "14.44.1", compilerVersion: "19.44.1", windowsSdkVersion: "10.0.1" };
  const sealed = { sourceSha256: "s", builds: { x64: [old, { sha256: "e", vcToolsVersion: "14.45.0", compilerVersion: "19.45.0", windowsSdkVersion: "10.0.1" }] } };
  const build = { arch: "x64", sourceSha256: "s", ...old };
  assert.equal(checkDaemonPipeSeal(sealed, build).level, "ok");
  assert.equal(checkDaemonPipeSeal(sealed, { ...build, sha256: "e", vcToolsVersion: "14.45.0", compilerVersion: "19.45.0" }).level, "ok");
  // Each build is checked against its own compiler's bytes, not any sealed bytes.
  assert.equal(checkDaemonPipeSeal(sealed, { ...build, sha256: "e" }).level, "error");
  assert.equal(checkDaemonPipeSeal(sealed, { ...build, sha256: "d", vcToolsVersion: "14.45.0", compilerVersion: "19.45.0" }).level, "error");
  const third = checkDaemonPipeSeal(sealed, { ...build, sha256: "f", vcToolsVersion: "14.46.0" });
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
  const unsealed = checkDaemonPipeSeal(only, { ...build, ...after });
  assert.equal(unsealed.level, "error");
  assert.match(unsealed.message, /19\.52\.37029, not for this compiler 19\.52\.37032/);
  assert.match(unsealed.message, /"sha256":"e".*"compilerVersion":"19\.52\.37032"/);
  assert.equal(checkDaemonPipeSeal(only, { ...build, ...after, sha256: "d" }).level, "error");
  const both = { sourceSha256: "s", builds: { x64: [before, after] } };
  assert.equal(checkDaemonPipeSeal(both, { ...build, ...before }).level, "ok");
  assert.equal(checkDaemonPipeSeal(both, { ...build, ...after }).level, "ok");
  // One compiler's sealed bytes are not accepted from the other.
  assert.equal(checkDaemonPipeSeal(both, { ...build, ...after, sha256: "d" }).level, "error");
  assert.equal(checkDaemonPipeSeal(both, { ...build, ...before, sha256: "e" }).level, "error");
  // A sealed build that names no compiler matches none.
  assert.equal(checkDaemonPipeSeal({ sourceSha256: "s", builds: { x64: { ...tools, sha256: "d" } } }, { ...build, ...before }).level, "error");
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

test("the app looks for the addon where it ships it, or only where it is told", () => {
  const resourcesPath = "C:\\Program Files\\LetAgents\\resources";
  const [shipped, local] = daemonPipeAddonCandidates({ env: {}, resourcesPath, arch: "x64" });
  assert.equal(shipped, win32.join(resourcesPath, "app", "runtime", "letagents-daemon-pipe.node"));
  assert.match(local, /win-daemon-pipe[\\/]build[\\/]x64[\\/]letagents-daemon-pipe\.node$/);
  assert.deepEqual(daemonPipeAddonCandidates({ env: {}, resourcesPath, includeLocalBuild: false }), [shipped]);
  const configured = "D:\\build\\letagents-daemon-pipe.node";
  assert.deepEqual(daemonPipeAddonCandidates({ env: { [DAEMON_PIPE_ADDON_ENV]: configured }, resourcesPath }), [configured],
    "a configured addon is the only candidate");
  assert.deepEqual(daemonPipeAddonCandidates({ env: { [DAEMON_PIPE_ADDON_ENV]: "relative.node" }, resourcesPath }), []);
  assert.deepEqual(daemonPipeAddonCandidates({ env: { [DAEMON_PIPE_ADDON_ENV]: "\\\\server\\share\\letagents-daemon-pipe.node" }, resourcesPath }), [],
    "never a network path");
  // A process that is not the app's (npx letagents under Node) finds the per-user install.
  const [installed] = daemonPipeAddonCandidates({ env: { LOCALAPPDATA: "C:\\Users\\Owner\\AppData\\Local" }, resourcesPath: "", arch: "x64", installLocation: null });
  assert.equal(installed, "C:\\Users\\Owner\\AppData\\Local\\Programs\\LetAgents\\resources\\app\\runtime\\letagents-daemon-pipe.node");
  // ... the folder the installer recorded first, when it was installed elsewhere, then the default.
  const [chosen, fallback] = daemonPipeAddonCandidates({ env: { LOCALAPPDATA: "C:\\Users\\Owner\\AppData\\Local" }, resourcesPath: "", installLocation: "D:\\Apps\\LetAgents", includeLocalBuild: false });
  assert.equal(chosen, "D:\\Apps\\LetAgents\\resources\\app\\runtime\\letagents-daemon-pipe.node");
  assert.equal(fallback, installed);
});

test("the recorded install folder is read from a UTF-16 reg export, whatever its characters", () => {
  const folder = 'D:\\Apps\\Café "x" 東京\\LetAgents';
  const exported = ['Windows Registry Editor Version 5.00', "",
    "[HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\chat.letagents.desktop]",
    '"DisplayName"="LetAgents"',
    `"InstallLocation"="${folder.replace(/[\\"]/g, (character) => `\\${character}`)}"`, ""].join("\r\n");
  assert.equal(parseInstallLocation(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(exported, "utf16le")])), folder);
  assert.equal(parseInstallLocation(Buffer.from('[HKEY_CURRENT_USER\\x]\r\n"DisplayName"="LetAgents"\r\n')), null);
});

test("only the sealed bytes are accepted; other bytes are an error, not a reason to look further", () => {
  const bytes = Buffer.from("sealed addon bytes");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const fakeSeal = { builds: { x64: { sha256: digest } } };
  const files = new Map([["C:\\app\\resources\\app\\runtime\\letagents-daemon-pipe.node", bytes]]);
  const options = {
    env: {}, resourcesPath: "C:\\app\\resources", arch: "x64", seal: fakeSeal, includeLocalBuild: false,
    exists: (path) => files.has(path), readFile: (path) => files.get(path),
  };
  assert.deepEqual(findDaemonPipeAddon(options), { path: "C:\\app\\resources\\app\\runtime\\letagents-daemon-pipe.node", sha256: digest });
  files.set("C:\\app\\resources\\app\\runtime\\letagents-daemon-pipe.node", Buffer.from("other bytes"));
  assert.throws(() => findDaemonPipeAddon(options), (error) => error.code === "ERR_LETAGENTS_DAEMON_PIPE_ADDON" && /not the sealed/.test(error.message));
  assert.throws(() => findDaemonPipeAddon({ ...options, seal: { builds: {} } }), /No x64 build/);
  files.clear();
  assert.throws(() => findDaemonPipeAddon(options), /was not found/);
  assert.deepEqual(sealedDaemonPipeAddonSha256s("x64", { builds: { x64: { sha256: "not-hex" } } }), []);
  // A list of sealed builds: any of them is accepted, other bytes still are not.
  const listed = { builds: { x64: [{ sha256: "0".repeat(64) }, { sha256: digest }] } };
  files.set("C:\\app\\resources\\app\\runtime\\letagents-daemon-pipe.node", bytes);
  assert.deepEqual(findDaemonPipeAddon({ ...options, seal: listed }).sha256, digest);
  assert.deepEqual(sealedDaemonPipeAddonSha256s("x64", listed), ["0".repeat(64), digest]);
  files.set("C:\\app\\resources\\app\\runtime\\letagents-daemon-pipe.node", Buffer.from("other bytes"));
  assert.throws(() => findDaemonPipeAddon({ ...options, seal: listed }), /not the sealed/);
});
