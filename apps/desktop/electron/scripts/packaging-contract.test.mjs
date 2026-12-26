import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { parse } from "yaml";
import test from "node:test";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { REQUIRE_BUNDLED_RUNTIME_SEALS_ENV } from "./windows-packaging.mjs";

const scriptsDirectory = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptsDirectory, "../..");
const repositoryRoot = resolve(desktopRoot, "../..");

async function source(path) {
  return readFile(path, "utf8");
}

test("manual release builds never publish, even when dispatched on a release tag", async () => {
  const workflow = parse(await source(join(repositoryRoot, ".github/workflows/desktop-release.yml")));
  assert.equal(workflow.jobs.publish.if, "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/desktop-v')");
  assert.deepEqual(workflow.jobs.publish.needs, ["build-macos", "verify-macos-dmg", "build-windows"]);
  assert.deepEqual(workflow.jobs["build-windows"].needs, ["build-macos", "build-native-windows"]);
  for (const job of ["build-macos", "build-windows"]) {
    assert.equal(workflow.jobs[job].permissions.contents, "read");
    assert.doesNotMatch(workflow.jobs[job].steps.map(step => step.run ?? "").join("\n"), /aws s3|gh release|npm publish/);
    assert.ok(workflow.jobs[job].steps.some(step => step.name === "Upload release artifacts to this workflow"));
  }
  assert.ok(workflow.jobs["build-macos"].steps.some(step => step.name === "Build, sign, notarize, and package"));
  assert.ok(workflow.jobs["build-windows"].steps.some(step => step.name === "Build and package the Windows installer"));
});

test("the Windows release job installs, smoke-checks and uploads the installer with no new secrets", async () => {
  const workflow = parse(await source(join(repositoryRoot, ".github/workflows/desktop-release.yml")));
  const job = workflow.jobs["build-windows"];
  // windows-2025 (windows-latest) has no NSIS; windows-2022 ships it.
  assert.equal(job["runs-on"], "windows-2022");
  const steps = job.steps.map(step => step.name ?? step.uses);
  const packageStep = steps.indexOf("Build and package the Windows installer");
  const smokeStep = steps.indexOf("Install, smoke-check, and uninstall the installer");
  const uploadStep = steps.indexOf("Upload release artifacts to this workflow");
  assert.ok(packageStep >= 0 && smokeStep > packageStep && uploadStep > smokeStep, "the installer is uploaded only after it installed and ran");
  assert.equal(job.steps[smokeStep].run, "npm --prefix apps/desktop run smoke:windows-install");
  assert.match(job.steps[packageStep].run, /npm --prefix apps\/desktop run package:win/);
  assert.equal(job.steps[uploadStep].with.name, "desktop-release-win32-x64");
  assert.doesNotMatch(JSON.stringify(job), /secrets\./, "Windows builds are unsigned and need no secrets");
  // The sealed helper and daemon pipe addon come from a windows-latest job
  // (the toolchain their seals name) that installs no package, built with
  // --strict, and the packager checks each against its seal.
  const nativeJob = workflow.jobs["build-native-windows"];
  assert.equal(nativeJob["runs-on"], "windows-latest");
  assert.deepEqual(nativeJob.permissions, { contents: "read" });
  assert.doesNotMatch(nativeJob.steps.map(step => step.run ?? "").join("\n"), /\bnpm\b|\bnpx\b/);
  assert.ok(nativeJob.steps.some(step => step.run === "node apps/desktop/native/win-process-tree/build.mjs --arch x64 --check --strict"));
  assert.ok(nativeJob.steps.some(step => step.run === "node apps/desktop/native/win-daemon-pipe/build.mjs --arch x64 --check --strict"));
  for (const name of ["Download the sealed process-tree helper", "Download the sealed daemon pipe addon"]) {
    const download = steps.indexOf(name);
    assert.ok(download >= 0 && download < packageStep, `${name} before packaging`);
  }
  assert.match(job.steps[packageStep].run, /LETAGENTS_PROCESS_TREE_HELPER_BUILD="\$\{RUNNER_TEMP\}\/process-tree\/letagents-process-tree\.exe"/);
  assert.match(job.steps[packageStep].run, /LETAGENTS_DAEMON_PIPE_ADDON_BUILD="\$\{RUNNER_TEMP\}\/daemon-pipe\/letagents-daemon-pipe\.node"/);
  // The release fails when the bundled MCP runtime would refuse those pieces. It is exported
  // before the packager runs, on every trigger, and the packager reads the same name.
  const packageCommands = job.steps[packageStep].run.split("\n").map(line => line.trim());
  const requireSeals = packageCommands.indexOf(`export ${REQUIRE_BUNDLED_RUNTIME_SEALS_ENV}=1`);
  assert.ok(requireSeals >= 0 && requireSeals < packageCommands.indexOf("npm --prefix apps/desktop run package:win"));
  assert.equal(job.steps[packageStep].if, undefined);
  assert.equal(job.steps[packageStep]["continue-on-error"], undefined);
  const openCode = job.steps.find(step => step.name === "Install the locked OpenCode runtime").run;
  assert.match(openCode, /LETAGENTS_OPENCODE_BIN=\$\{RUNNER_TEMP\}\/opencode\/node_modules\/opencode-ai\/bin\/opencode\.exe/);
});

test("each finished DMG passes its first-launch check on its own architecture before anything is published", async () => {
  const workflow = parse(await source(join(repositoryRoot, ".github/workflows/desktop-release.yml")));
  const job = workflow.jobs["verify-macos-dmg"];
  assert.ok(job, "desktop-release.yml must check the DMGs before publication");
  assert.deepEqual(job.needs, ["build-macos"]);
  assert.ok(workflow.jobs.publish.needs.includes("verify-macos-dmg"), "the publish job must wait for the DMG check");
  assert.equal(job.if, undefined, "the check must not be skipped");
  assert.equal(job["continue-on-error"], undefined, "a failed check must stop publication");
  assert.deepEqual(job.permissions, { contents: "read" });
  // The same runners as the builds, so each DMG starts natively, not under Rosetta.
  assert.equal(job["runs-on"], "${{ matrix.runner }}");
  assert.deepEqual(job.strategy.matrix.include, workflow.jobs["build-macos"].strategy.matrix.include);
  assert.doesNotMatch(JSON.stringify(job), /secrets\./, "the check needs no secrets");
  const download = job.steps.find(step => step.name === "Download the finished release artifacts");
  assert.equal(download.with.name, "desktop-release-${{ matrix.arch }}", "the check uses the uploaded DMG, not a build folder");
  const check = job.steps.find(step => step.name === "Check and first-launch the app from the DMG");
  assert.match(check.run, /node apps\/desktop\/electron\/scripts\/macos-dmg-first-launch\.mjs/);
  assert.match(check.run, /--arch "\$\{EXPECTED_ARCH\}"/);
  assert.match(check.run, /--dmg "\$\{RUNNER_TEMP\}\/desktop-release\/LetAgents-\$\{version\}-darwin-\$\{EXPECTED_ARCH\}\.dmg"/);
  assert.doesNotMatch(check.run, /--unsigned|--keep|--timeout-ms/, "the release check runs every check with the default limit");
  for (const step of job.steps) {
    assert.equal(step.if, undefined, `${step.name ?? step.uses} must not be skipped`);
    assert.equal(step["continue-on-error"], undefined, `${step.name ?? step.uses} must fail the job`);
    assert.doesNotMatch(step.run ?? "", /\bnpm\b|\bnpx\b/, "the check installs no package");
  }
});

test("release ref validation accepts manual candidates while rejecting incorrect pushed tags and architectures", async () => {
  const workflow = parse(await source(join(repositoryRoot, ".github/workflows/desktop-release.yml")));
  const { version } = JSON.parse(await source(join(desktopRoot, "package.json")));
  const temporary = await mkdtemp(join(tmpdir(), "letagents-release-ref-"));
  try {
    for (const job of ["build-macos", "build-windows"]) {
    const script = workflow.jobs[job].steps.find(step => step.name === "Validate release ref, version, and runner architecture").run;
    const cases = [
      ["workflow_dispatch", "branch", "codex/candidate", process.arch, 0],
      ["workflow_dispatch", "tag", `desktop-v${version}`, process.arch, 0],
      ["push", "tag", `desktop-v${version}`, process.arch, 0],
      ["push", "tag", "desktop-v0.0.0", process.arch, 1],
      ["push", "branch", "staging", process.arch, 1],
      ["workflow_dispatch", "branch", "codex/candidate", "wrong-architecture", 1],
    ];
    for (const [event, type, name, arch, status] of cases) {
      const result = spawnSync("bash", ["-c", script], {
        cwd: repositoryRoot,
        env: { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_REF_TYPE: type, GITHUB_REF_NAME: name, EXPECTED_ARCH: arch, GITHUB_ENV: join(temporary, "environment") },
        encoding: "utf8",
      });
      assert.equal(result.status, status, `${job}:${event}:${type}:${name}:${arch}\n${result.stderr}`);
    }
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("packaging preserves APNs plist behavior and rebrands every Electron helper", async () => {
  const [packager, smoke] = await Promise.all([
    source(join(scriptsDirectory, "package-artifact.mjs")),
    source(join(scriptsDirectory, "packaged-supervisor-smoke.mjs")),
  ]);

  assert.match(packager, /\["NSUserNotificationAlertStyle", "alert"\]/);
  assert.match(packager, /rebrandHelper\(\{\}\)/);
  assert.match(packager, /qualifier: " \(GPU\)"/);
  assert.match(packager, /qualifier: " \(Plugin\)"/);
  assert.match(packager, /qualifier: " \(Renderer\)"/);
  assert.match(smoke, /"Contents", "MacOS", "LetAgents"/);
  assert.match(smoke, /daemonTypes\.DAEMON_PROTOCOL_VERSION/);
  assert.doesNotMatch(smoke, /const protocolVersion = \d+/);
});

test("packaging rejects a non-square application icon before generating the iconset", async () => {
  const packager = await source(join(scriptsDirectory, "package-artifact.mjs"));

  assert.match(packager, /"brand", "letagents-app-icon\.png"/);
  assert.doesNotMatch(packager, /"docs", "logo\.png"/);
  assert.match(packager, /sips", \["-g", "pixelWidth", "-g", "pixelHeight"/);
  assert.match(packager, /assertSquareImageDimensions\(parseSipsDimensions\(sourceMetadata\), source\)/);
});

test("signed release packaging requires and embeds the APNs provisioning contract", async () => {
  const [packager, entitlements, workflow] = await Promise.all([
    source(join(scriptsDirectory, "package-macos.mjs")),
    source(join(desktopRoot, "electron", "entitlements.mac.plist")),
    source(join(repositoryRoot, ".github", "workflows", "desktop-release.yml")),
  ]);

  assert.match(entitlements, /<key>com\.apple\.developer\.aps-environment<\/key>\s*<string>production<\/string>/);
  assert.match(packager, /MACOS_PROVISIONING_PROFILE_PATH/);
  assert.match(packager, /"Contents", "embedded\.provisionprofile"/);
  assert.match(packager, /provisioningProfile,/);
  assert.match(packager, /optionsForFile:/);
  assert.match(packager, /entitlements\.mac\.plist/);
  assert.match(workflow, /MACOS_PROVISIONING_PROFILE_BASE64: \$\{\{ secrets\.MACOS_PROVISIONING_PROFILE_BASE64 \}\}/);
  assert.match(workflow, /MACOS_PROVISIONING_PROFILE_PATH=/);
});

test("release DMGs are signed before notarization and Gatekeeper assessment", async () => {
  const packager = await source(join(scriptsDirectory, "package-macos.mjs"));
  const signDmg = packager.indexOf('await execFileAsync("codesign", ["--sign", identity, "--force", "--timestamp", dmg]);');
  const verifyDmg = packager.indexOf('await execFileAsync("codesign", ["--verify", "--verbose=2", dmg]);');
  const notarizeDmg = packager.indexOf("await notarizeWithStapleRecovery({ appPath: dmg, ...credentials }, { notarize, execFile: execFileAsync });");
  const validateDmg = packager.indexOf('await validateStapledTicket(dmg, { execFile: execFileAsync });');
  const assessDmg = packager.indexOf('"context:primary-signature"');

  assert.ok(signDmg >= 0, "the DMG must receive a Developer ID signature");
  assert.ok(verifyDmg > signDmg, "the DMG signature must be verified after signing");
  assert.ok(notarizeDmg > verifyDmg, "the signed DMG must be notarized after verification");
  assert.ok(validateDmg > notarizeDmg, "the stapled ticket must be validated after notarization and recovery");
  assert.ok(assessDmg > validateDmg, "Gatekeeper assessment must run after ticket validation");
});

test("release workflow builds, attests, and publishes independent public R2 feeds", async () => {
  const workflow = await source(join(repositoryRoot, ".github", "workflows", "desktop-release.yml"));

  assert.match(workflow, /arch: arm64\s+runner: macos-15/);
  assert.match(workflow, /arch: x64\s+runner: macos-15-intel/);
  assert.match(
    workflow,
    /uses: actions\/attest@1e69f48acb82d1966a394da916b4c1698aa569d6 # v4/,
    "release provenance must use the reviewed immutable actions/attest v4 commit",
  );
  assert.match(workflow, /github\.event\.repository\.visibility == 'public'/);
  assert.match(workflow, /vars\.ENABLE_DESKTOP_PROVENANCE_ATTESTATION == 'true'/);
  assert.match(workflow, /Report unavailable provenance attestation/);
  assert.match(workflow, /artifact-metadata: write/);
  assert.match(workflow, /R2_ACCESS_KEY_ID: \$\{\{ secrets\.R2_ACCESS_KEY_ID \}\}/);
  assert.match(workflow, /R2_SECRET_ACCESS_KEY: \$\{\{ secrets\.R2_SECRET_ACCESS_KEY \}\}/);
  assert.match(workflow, /desktop\/v\$\{DESKTOP_VERSION\}/);
  assert.match(workflow, /public-release-manifest\.mjs/);
  assert.match(workflow, /current_key="desktop\/current\.json"/);
  assert.match(workflow, /feed_key="desktop\/feeds\/\$\{arch\}\/\$\{public_name\}"/);
  assert.match(workflow, /RELEASES-\$\{arch\}\.json\|RELEASES\.json\|application\/json/);
  assert.match(workflow, /latest-mac-\$\{arch\}\.yml\|latest-mac\.yml\|application\/yaml/);
  // Windows: its own feed folder, read by NsisUpdater as latest.yml.
  assert.match(workflow, /for arch in arm64 x64 win32-x64; do/);
  assert.match(workflow, /win32-\*\) feed_specs=\("latest-\$\{arch\}\.yml\|latest\.yml\|application\/yaml"\)/);
  assert.match(workflow, /\*\.exe\) content_type="application\/vnd\.microsoft\.portable-executable"/);
  assert.match(workflow, /\*\.blockmap\) content_type="application\/octet-stream"/);
  assert.match(workflow, /\*\.txt\) content_type="text\/plain"/);
  assert.match(workflow, /public,max-age=31536000,immutable/);
  assert.match(workflow, /public,max-age=60,must-revalidate/);
  assert.ok(
    workflow.indexOf("Advance public website release pointer")
      > workflow.indexOf("Advance public architecture-specific update feeds"),
    "the website pointer must advance only after every update feed",
  );
  assert.ok(
    workflow.indexOf("Validate mutable release monotonicity")
      < workflow.indexOf("Publish immutable versioned release"),
    "the downgrade guard must run before GitHub or updater feed publication",
  );
  const monotonicityGuard = await readFile(
    new URL("./release-monotonicity.mjs", import.meta.url),
    "utf8",
  );
  assert.match(monotonicityGuard, /Refusing to publish mutable channels/);
  assert.doesNotMatch(workflow, /if aws s3api head-object/);
  assert.match(workflow, /Immutable R2 object/);
  assert.match(workflow, /RELEASES-\$\{arch\}\.json/);
  assert.match(workflow, /GITHUB_REF_NAME}" --draft=false --prerelease --latest=false/);
  assert.doesNotMatch(workflow, /releases\/latest/);
  assert.doesNotMatch(workflow, /--latest(?:\s|$)/);
  assert.doesNotMatch(workflow, /desktop-feed-\$\{arch\}/);
});

test("Windows packaging bundles opencode.exe and points the packaged updater at the Windows feed", async () => {
  const [packager, windowsPackager] = await Promise.all([
    source(join(scriptsDirectory, "package-artifact.mjs")),
    source(join(scriptsDirectory, "package-windows.mjs")),
  ]);
  assert.match(packager, /const bundledOpenCode = windows \? "opencode\.exe" : "opencode";/);
  assert.match(packager, /createDesktopUpdaterConfig\(\{ arch: desktopArch, platform: process\.platform \}\)/);
  assert.match(packager, /assertWindowsExecutableBytes\(await readFile\(openCodePath\), openCodePath\)/);
  assert.match(packager, /brandWindowsExecutable\(/);
  // The MCP runtime is installed and digest-checked by the same code on both platforms.
  assert.equal(packager.match(/installLockedMcpRuntime\(/g)?.length, 1);
  assert.match(packager, /runtimeTreeSha256 !== runtimeIntegrity\.LETAGENTS_MCP_RUNTIME_TREE_SHA256/);
  assert.match(windowsPackager, /signed: false/);
  assert.match(windowsPackager, /createDifferentialBlockmap\(installer, blockmap\)/);
});

test("the installer's shortcuts and the app's process share one AppUserModelID", async () => {
  const [installer, identity, main, windowsPackaging] = await Promise.all([
    source(join(desktopRoot, "electron", "installer", "windows", "installer.nsi")),
    source(join(desktopRoot, "electron", "main", "windows-app-identity.ts")),
    source(join(desktopRoot, "electron", "main.ts")),
    import("./windows-packaging.mjs"),
  ]);
  const installerId = /^!define APP_ID "([^"]+)"$/m.exec(installer)?.[1];
  const processId = /export const WINDOWS_APP_USER_MODEL_ID = "([^"]+)";/.exec(identity)?.[1];
  assert.ok(installerId);
  assert.equal(processId, installerId);
  assert.equal(windowsPackaging.WINDOWS_APP_USER_MODEL_ID, installerId);
  // Each shortcut the installer creates gets the ID right after it is created.
  const shortcuts = [...installer.matchAll(/CreateShortCut "([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(shortcuts, ["$SMPROGRAMS\\${PRODUCT_NAME}.lnk", "$DESKTOP\\${PRODUCT_NAME}.lnk"]);
  for (const shortcut of shortcuts) {
    const created = installer.indexOf(`CreateShortCut "${shortcut}"`);
    const tagged = installer.indexOf(`!insertmacro SET_SHORTCUT_APP_ID "${shortcut}"`);
    assert.ok(tagged > created && installer.slice(created, tagged).split("\n").length <= 2, `${shortcut} gets the AppUserModelID`);
  }
  assert.match(installer, /\$\{IPropertyStore::SetValue\} \$2 '\(\$3,\$6\)'/);
  // The PROPVARIANT block is allocated whole before its fields are written.
  assert.match(installer, /System::Call '\*\(&i\$\{SYSSIZEOF_PROPVARIANT\}\)p\.r6'\s+System::Call '\*\$6\(&i2 \$\{VT_LPWSTR\},&i6,p r5\)'/);
  assert.match(installer, /PKEY_AppUserModel_ID/);
  // The app sets it before notifications are prepared and any window opens.
  const applied = main.indexOf("applyWindowsAppUserModelId(app);");
  assert.ok(applied > 0);
  assert.ok(applied < main.indexOf("prepareDesktopNotifications();\n"));
  assert.ok(applied < main.indexOf("createWindow();"));
});

test("the installer waits for and stops every program the app runs from its folder", async () => {
  const [installer, windowsPackager, windowsPackaging] = await Promise.all([
    source(join(desktopRoot, "electron", "installer", "windows", "installer.nsi")),
    source(join(scriptsDirectory, "package-windows.mjs")),
    import("./windows-packaging.mjs"),
  ]);
  const runtimeDirectory = /^!define RUNTIME_DIR "([^"]+)"$/m.exec(installer)?.[1];
  // The helper lives in RUNTIME_DIR, under resources\app, where the app looks for it.
  assert.equal(`resources\\app\\${windowsPackaging.PROCESS_TREE_HELPER_APP_PATH.replaceAll("/", "\\")}`, `${runtimeDirectory}\\letagents-process-tree.exe`);
  assert.match(windowsPackager, /`\/DHELPER_NAME=\$\{PROCESS_TREE_HELPER_NAME\}`/);
  const checked = [...installer.matchAll(/!insertmacro CHECK_NOT_RUNNING "([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(checked, [
    "$INSTDIR\\${EXE_NAME}",
    "$INSTDIR\\${RUNTIME_DIR}\\${HELPER_NAME}",
    "$INSTDIR\\${RUNTIME_DIR}\\opencode.exe",
  ]);
  // LetAgents.exe by name; the rest only when it runs from this install's
  // resources folder, or by name where PowerShell cannot run the check.
  const stopped = [...installer.matchAll(/taskkill\.exe" \/F \/IM "\$\{(\w+)\}"/g)].map((match) => match[1]);
  assert.deepEqual(stopped, ["HELPER_NAME", "EXE_NAME"]);
  assert.match(installer, /SetEnvironmentVariable\(t "LETAGENTS_STOP_IN", t "\$INSTDIR\\resources"\)/);
  assert.match(installer, /\$\$x\.StartsWith\(\$\$root, \[StringComparison\]::OrdinalIgnoreCase\)/);
  assert.match(installer, /SetEnvironmentVariable\(t "LETAGENTS_STOP_IN", p 0\)/);
  const forcedClose = installer.slice(installer.indexOf("${If} $R1 = 20"), installer.indexOf("${If} $R1 >= 40"));
  assert.match(forcedClose, /!insertmacro STOP_PROGRAMS_IN_INSTDIR/);
  // Counting the installed files took minutes; the build gives the size.
  assert.doesNotMatch(installer, /\$\{GetSize\}/);
  assert.match(windowsPackager, /`\/DINSTALLED_KB=\$\{await payloadSizeKb\(packagedApp\)\}`/);
});

test("live demos ship the protocol and the same exact `ws` the server runs", async () => {
  const [packager, desktopPackage, desktopLock, rootPackage] = await Promise.all([
    source(join(scriptsDirectory, "package-artifact.mjs")),
    source(join(desktopRoot, "package.json")).then(JSON.parse),
    source(join(desktopRoot, "package-lock.json")).then(JSON.parse),
    source(join(repositoryRoot, "package.json")).then(JSON.parse),
  ]);
  // A production dependency, so `npm ci --omit=dev` installs it into the app.
  assert.match(desktopPackage.dependencies.ws, /^\d+\.\d+\.\d+$/);
  assert.equal(desktopPackage.dependencies.ws, rootPackage.dependencies.ws);
  assert.equal(desktopLock.packages["node_modules/ws"].version, desktopPackage.dependencies.ws);
  assert.notEqual(desktopLock.packages["node_modules/ws"].dev, true);
  assert.match(packager, /"node_modules\/ws\/package\.json",\s*"node_modules\/ws\/wrapper\.mjs"/);
  assert.match(packager, /"shared\/live-demo\.mjs"/);
  assert.match(packager, /"live-demo-client\.js"/);
});

test("the macOS app ships Electron's and Chromium's notices, and the package check requires them", async () => {
  const packager = await source(join(scriptsDirectory, "package-artifact.mjs"));
  assert.match(packager, /const ELECTRON_NOTICE_FILES = \["LICENSE", "LICENSES\.chromium\.html"\];/);
  // Copied from beside Electron.app into Contents/Resources...
  assert.match(packager, /for \(const notice of ELECTRON_NOTICE_FILES\) \{\s+await cp\(join\(root, "node_modules", "electron", "dist", notice\), join\(resources, notice\)\);/);
  // ...and required in the finished package: in the macOS manifest, and
  // beside the Windows executable (where Electron's own folder has them).
  assert.match(packager, /\.\.\.\(windows \? \[\] : ELECTRON_NOTICE_FILES\.map\(\(notice\) => \{\s+const absolutePath = join\(resources, notice\);/);
  assert.match(packager, /for \(const notice of ELECTRON_NOTICE_FILES\) \{\s+if \(!\(await stat\(join\(bundle, notice\)\)/);
});

test("a failed R2 upload is retried with a fresh upload and the object's checksum is checked", async () => {
  const workflow = await source(join(repositoryRoot, ".github", "workflows", "desktop-release.yml"));
  const step = workflow.slice(workflow.indexOf("- name: Publish immutable versioned artifacts to R2"), workflow.indexOf("- name: Validate mutable release monotonicity"));
  assert.match(step, /until aws s3 cp "\$\{artifact\}"/);
  assert.match(step, /if \(\( upload_attempt >= 3 \)\); then/);
  // An object left by a failed upload must hold these bytes, and so must the uploaded one.
  assert.match(step, /exists with different bytes after a failed upload/);
  assert.match(step, /done\s+remote_sha256=\$\(remote_sha256_of "\$\{object_key\}"\)\s+if \[\[ "\$\{remote_sha256\}" != "\$\{local_sha256\}" \]\]; then/);
});
