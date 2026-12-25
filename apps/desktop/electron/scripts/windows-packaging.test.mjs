import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { win32 } from "node:path";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

import {
  DAEMON_PIPE_ADDON_APP_PATH,
  PROCESS_TREE_HELPER_APP_PATH,
  REQUIRE_BUNDLED_RUNTIME_SEALS_ENV,
  WINDOWS_BACKUP_DIR,
  WINDOWS_EXECUTABLE_NAME,
  WINDOWS_INSTALL_MANIFEST_NAME,
  WINDOWS_LONGEST_STAGE_ROOT,
  WINDOWS_MAX_PATH_LENGTH,
  WINDOWS_STAGE_DIR,
  WINDOWS_UNINSTALLER_NAME,
  assertBundledRuntimeSeals,
  assertPayloadPathsFit,
  assertWindowsExecutableBytes,
  buildDaemonPipeAddon,
  buildProcessTreeHelper,
  createIcoFile,
  createInstallManifest,
  createNsisPayloadInclude,
  findMakensis,
  listPayloadPaths,
  longestPayloadPath,
  payloadSizeKb,
  readPngDimensions,
  resolveWindowsOpenCodeExecutable,
  stageDaemonPipeAddon,
  stageProcessTreeHelper,
  windowsFileVersion,
} from "./windows-packaging.mjs";

const scriptsDirectory = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptsDirectory, "../..");

function crc32(bytes) {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** A real, decodable RGBA PNG of one colour. */
function solidPng(size) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.writeUInt8(8, 8);
  header.writeUInt8(6, 9);
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < size; column += 1) {
      rows.writeUInt32BE(0x3366ccff, row * (size * 4 + 1) + 1 + column * 4);
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("the Windows icon is a PNG-entry .ico that resedit reads back size for size", async () => {
  const images = [16, 32, 256].map((size) => ({ size, png: solidPng(size) }));
  const ico = createIcoFile(images);
  assert.equal(ico.readUInt16LE(2), 1, "type 1 is an icon");
  assert.equal(ico.readUInt16LE(4), 3);
  assert.equal(ico.readUInt8(6 + 32), 0, "256 is stored as 0");
  assert.deepEqual(readPngDimensions(ico.subarray(ico.readUInt32LE(6 + 32 + 12))), { width: 256, height: 256 });

  const ResEdit = await import("resedit");
  const parsed = ResEdit.Data.IconFile.from(ico);
  // The directory's one-byte width keeps 0 for 256, as Windows reads it.
  assert.deepEqual(parsed.icons.map((icon) => icon.width), [16, 32, 0]);
  assert.deepEqual(parsed.icons.map((icon) => icon.data.isRaw() && Buffer.from(icon.data.bin).equals(images.find(({ size }) => size === (icon.width || 256)).png)), [true, true, true]);
});

test("the Windows icon refuses entries that are not the size they claim", () => {
  assert.throws(() => createIcoFile([]), /at least one image/);
  assert.throws(() => createIcoFile([{ size: 32, png: solidPng(16) }]), /32x32 PNG/);
  assert.throws(() => createIcoFile([{ size: 512, png: solidPng(512) }]), /at most 256/);
  assert.throws(() => createIcoFile([{ size: 16, png: Buffer.from("not a png") }]), /must be PNG images/);
});

test("Windows version metadata uses the four-part form of the desktop version", () => {
  assert.equal(windowsFileVersion("0.1.130"), "0.1.130.0");
  assert.throws(() => windowsFileVersion("0.1.130-beta.1"), /numeric x\.y\.z/);
  assert.throws(() => windowsFileVersion("0.70000.0"), /at most 65535/);
});

test("the bundled OpenCode is the real opencode.exe behind npm's Windows shim", () => {
  const prefix = "C:\\Users\\runner\\opencode";
  const installed = win32.join(prefix, "node_modules", "opencode-ai", "bin", "opencode.exe");
  const files = new Set([win32.join(prefix, "opencode.cmd"), installed]);
  const exists = (path) => files.has(path);
  assert.equal(resolveWindowsOpenCodeExecutable({ env: { PATH: `C:\\Windows;${prefix}` }, exists }), installed);
  assert.equal(
    resolveWindowsOpenCodeExecutable({ env: { Path: "C:\\tools" }, exists: (path) => path === "C:\\tools\\opencode.exe" }),
    "C:\\tools\\opencode.exe",
  );
  assert.equal(resolveWindowsOpenCodeExecutable({ requested: installed, exists }), installed);
  assert.throws(() => resolveWindowsOpenCodeExecutable({ requested: win32.join(prefix, "opencode.cmd") }), /must name opencode\.exe/);
  assert.throws(() => resolveWindowsOpenCodeExecutable({ env: { PATH: "C:\\Windows" }, exists }), /not found on PATH/);
  // npm's placeholder (a shell script) is what is left when postinstall did not run.
  assert.throws(() => assertWindowsExecutableBytes(Buffer.from("echo \"Error: opencode-ai's postinstall"), "opencode.exe"), /not a Windows executable/);
  assert.doesNotThrow(() => assertWindowsExecutableBytes(Buffer.from([0x4d, 0x5a, 0x90, 0]), "opencode.exe"));
});

test("makensis comes from LETAGENTS_MAKENSIS, PATH, or the NSIS install folder", () => {
  const default32 = "C:\\Program Files (x86)\\NSIS\\makensis.exe";
  assert.equal(findMakensis({ env: { "ProgramFiles(x86)": "C:\\Program Files (x86)", PATH: "" }, exists: (path) => path === default32 }), default32);
  assert.equal(findMakensis({ env: { PATH: "D:\\nsis" }, exists: (path) => path === "D:\\nsis\\makensis.exe" }), "D:\\nsis\\makensis.exe");
  assert.equal(findMakensis({ env: { LETAGENTS_MAKENSIS: "E:\\makensis.exe" }, exists: () => true }), "E:\\makensis.exe");
  assert.throws(() => findMakensis({ env: { LETAGENTS_MAKENSIS: "E:\\missing.exe" }, exists: () => false }), /does not exist/);
  assert.throws(() => findMakensis({ env: { PATH: "" }, exists: () => false }), /NSIS \(makensis\.exe\) was not found/);
});

test("the installer removes and moves exactly the packaged top-level entries", () => {
  const include = createNsisPayloadInclude([
    { name: "resources", directory: true },
    { name: WINDOWS_EXECUTABLE_NAME, directory: false },
    { name: "ffmpeg.dll", directory: false },
    { name: "locales", directory: true },
    { name: "shared", directory: true },
  ]);
  assert.equal(include, [
    "; Generated by electron/scripts/package-windows.mjs. Do not edit.",
    "!macro REMOVE_LETAGENTS_PAYLOAD",
    '  Delete "$INSTDIR\\ffmpeg.dll"',
    '  Delete "$INSTDIR\\LetAgents.exe"',
    '  RMDir /r "$INSTDIR\\locales"',
    '  RMDir /r "$INSTDIR\\resources"',
    '  RMDir /r "$INSTDIR\\shared"',
    '  Delete "$INSTDIR\\LetAgents.install-manifest"',
    "!macroend",
    "!macro LETAGENTS_PAYLOAD_ENTRIES MACRO",
    '  !insertmacro ${MACRO} "ffmpeg.dll"',
    '  !insertmacro ${MACRO} "LetAgents.exe"',
    '  !insertmacro ${MACRO} "locales"',
    '  !insertmacro ${MACRO} "resources"',
    '  !insertmacro ${MACRO} "shared"',
    '  !insertmacro ${MACRO} "LetAgents.install-manifest"',
    "!macroend",
    "",
  ].join("\r\n"));
  assert.throws(() => createNsisPayloadInclude([{ name: "resources", directory: true }]), /must contain LetAgents\.exe/);
  // A dot first is refused too: the installer's staging folders start with one.
  // The install manifest is the installer's own entry, not the payload's.
  for (const name of ['bad"name', "$PLUGINSDIR", "..", ".letagents-new", "Uninstall LetAgents.exe", WINDOWS_INSTALL_MANIFEST_NAME]) {
    assert.throws(
      () => createNsisPayloadInclude([{ name: WINDOWS_EXECUTABLE_NAME, directory: false }, { name, directory: false }]),
      /Unexpected top-level entry/,
    );
  }
});

test("the NSIS script honours electron-updater's installer flags and stays per-user", async () => {
  const script = await readFile(join(desktopRoot, "electron", "installer", "windows", "installer.nsi"), "utf8");
  assert.match(script, /^RequestExecutionLevel user$/m);
  assert.match(script, /^InstallDir "\$LOCALAPPDATA\\Programs\\\$\{PRODUCT_NAME\}"$/m);
  assert.match(script, /\$\{GetOptions\} \$R0 "--updated" \$R1/);
  assert.match(script, /\$\{GetOptions\} \$R0 "--force-run" \$R1/);
  // Not solid, so unchanged files keep their compressed bytes for the blockmap.
  assert.match(script, /^SetCompressor lzma$/m);
  // The cache name and file electron-updater's differential download reads.
  assert.match(script, /!define UPDATER_CACHE "letagents-desktop-updater"/);
  assert.match(script, /"\$LOCALAPPDATA\\\$\{UPDATER_CACHE\}\\installer\.exe"/);
  assert.match(script, /WriteRegStr HKCU "\$\{URL_KEY\}\\shell\\open\\command" "" '"\$INSTDIR\\\$\{EXE_NAME\}" "%1"'/);
  // The uninstaller removes the payload only from the folder the install is registered in.
  const guarded = /Call un\.IsRegisteredInstall\s+(?:;[^\n]*\s+)*\$\{If\} \$InstalledHere == "1"\s+Call un\.RemoveInstalledPayload/g;
  assert.equal(script.match(guarded)?.length, 1);
  assert.match(script, /ReadRegStr \$R0 HKCU "\$\{UNINSTALL_KEY\}" "InstallLocation"/);
  assert.match(script, /^InstallDirRegKey HKCU "\$\{UNINSTALL_KEY\}" "InstallLocation"$/m);
  assert.doesNotMatch(script, /RMDir \/r "\$INSTDIR"/);
  // electron-updater starts the installer as a child of LetAgents.exe, so no tree kill.
  assert.match(script, /taskkill\.exe" \/F \/IM "\$\{EXE_NAME\}"/);
  assert.doesNotMatch(script, /taskkill[^\n]*\/T/);
  assert.match(script, /Delete "\$LOCALAPPDATA\\\$\{UPDATER_CACHE\}\\current\.blockmap"/);
  // An unregistered copy's uninstaller leaves the registered install's registration alone.
  const uninstall = script.slice(script.indexOf('Section "Uninstall"'));
  const registeredOnly = uninstall.slice(uninstall.indexOf('${If} $InstalledHere == "1"'), uninstall.indexOf("${EndIf}"));
  for (const removal of ['DeleteRegKey HKCU "${UNINSTALL_KEY}"', 'DeleteRegKey HKCU "${URL_KEY}"', 'RMDir /r "$LOCALAPPDATA\\${UPDATER_CACHE}"', 'Delete "$SMPROGRAMS\\${PRODUCT_NAME}.lnk"']) {
    assert.ok(registeredOnly.includes(removal), removal);
  }
});

/** The text from `start` to the first `end` after it. */
function between(text, start, end) {
  const from = text.indexOf(start);
  assert.notEqual(from, -1, start);
  const to = text.indexOf(end, from);
  assert.notEqual(to, -1, end);
  return text.slice(from, to);
}

test("the install manifest lists every file, then every folder deepest first, in UTF-16LE", () => {
  const manifest = createInstallManifest({
    files: ["resources/app/main.js", WINDOWS_EXECUTABLE_NAME, "shared/process-tree.mjs", "locales/en-US.pak"],
    directories: ["resources", "shared", "resources/app", "locales"],
  });
  assert.notEqual(manifest[0], 0xff, "no byte-order mark: FileReadUTF16LE would read it into the first path");
  assert.equal(manifest.toString("utf16le"), [
    "F LetAgents.exe",
    "F locales\\en-US.pak",
    "F resources\\app\\main.js",
    "F shared\\process-tree.mjs",
    "D resources\\app",
    "D locales",
    "D resources",
    "D shared",
    "",
  ].join("\r\n"));
  const files = [WINDOWS_EXECUTABLE_NAME];
  assert.throws(() => createInstallManifest({ files: ["resources/x"], directories: [] }), /must contain LetAgents\.exe/);
  for (const path of ["a/../b", "..", "a/..b", "C:/x", "a\\b", "/abs", "a//b", "a/./b", "x\u0001", "a*b", "x".repeat(901)]) {
    assert.throws(() => createInstallManifest({ files: [...files, path], directories: [] }), /cannot hold/, path);
  }
  for (const path of [WINDOWS_UNINSTALLER_NAME, WINDOWS_INSTALL_MANIFEST_NAME.toUpperCase()]) {
    assert.throws(() => createInstallManifest({ files: [...files, path], directories: [] }), /must not contain/, path);
  }
});

test("the payload paths are every file and folder, relative, with forward slashes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "letagents-payload-paths-"));
  try {
    await mkdir(join(directory, "resources", "app"), { recursive: true });
    await mkdir(join(directory, "empty"));
    await writeFile(join(directory, WINDOWS_EXECUTABLE_NAME), "MZ");
    await writeFile(join(directory, "resources", "app", "main.js"), "1");
    const { files, directories } = await listPayloadPaths(directory);
    assert.deepEqual(files.sort(), [WINDOWS_EXECUTABLE_NAME, "resources/app/main.js"]);
    assert.deepEqual(directories.sort(), ["empty", "resources", "resources/app"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an update and the uninstaller delete only what the install manifest lists", async () => {
  const script = await readFile(join(desktopRoot, "electron", "installer", "windows", "installer.nsi"), "utf8");
  assert.match(script, new RegExp(`^!define INSTALL_MANIFEST "${WINDOWS_INSTALL_MANIFEST_NAME.replaceAll(".", "\\.")}"$`, "m"));
  // The manifest is written before the payload, into the same folder.
  const install = between(script, 'Section "Install"', "SectionEnd");
  assert.match(install, /SetOutPath "\$R0"[\s\S]*File "\/oname=\$\{INSTALL_MANIFEST\}" "\$\{MANIFEST_FILE\}"\s+File \/r "\$\{SOURCE_DIR\}\\\*"/);
  // Files, then folders that are empty by then; unsafe paths are skipped.
  const listed = between(script, "Function ${PREFIX}RemoveListedPayload", "FunctionEnd");
  assert.match(listed, /FileReadUTF16LE \$R3 \$R4/);
  assert.match(listed, /StrStrW\(w R6, w "\.\."\)/);
  assert.match(listed, /StrChrW\(w R6, i 58\)/);
  assert.match(listed, /\$\{If\} \$R5 S== "F "\s+Delete "\$PayloadRoot\\\$R6"\s+\$\{ElseIf\} \$R5 S== "D "\s+RMDir "\$PayloadRoot\\\$R6"/);
  assert.doesNotMatch(listed, /RMDir \/r/);
  // The manifest stays until its caller is done, so a stopped run finds it again.
  assert.doesNotMatch(listed, /Delete "\$PayloadRoot\\\$\{INSTALL_MANIFEST\}"/);
  assert.match(between(script, "Function ${PREFIX}MergeBackLeftovers", "FunctionEnd"), /\$\{AndIf\} "\$0\$2" != "\$\{INSTALL_MANIFEST\}"/);
  // The old version in the backup folder: listed files go, the rest moves back,
  // except a pre-manifest install in the default folder, which goes whole.
  const discard = between(script, "Function ${PREFIX}DiscardOldVersion", "FunctionEnd");
  const discardSteps = [
    'StrCpy $PayloadRoot "$INSTDIR\\${BACKUP_DIR}"',
    "Call ${PREFIX}RemoveListedPayload",
    '${OrIf} $INSTDIR != "$LOCALAPPDATA\\Programs\\${PRODUCT_NAME}"',
    "Call ${PREFIX}MergeBackLeftovers",
    'RMDir /r "$INSTDIR\\${BACKUP_DIR}"',
  ];
  const discardAt = discardSteps.map((step) => discard.indexOf(step));
  assert.ok(discardAt.every((index) => index > 0), JSON.stringify(discardAt));
  assert.deepEqual(discardAt, [...discardAt].sort((a, b) => a - b));
  // An update stopped after its commit discards the old version the same way.
  const recover = between(script, "Function ${PREFIX}RecoverInterruptedUpdate", "FunctionEnd");
  assert.match(recover, /\$\{AndIfNot\} \$\{FileExists\} "\$INSTDIR\\\$\{STAGE_DIR\}\\\*\.\*"\s+(?:;[^\n]*\s+)*Call \$\{PREFIX\}DiscardOldVersion/);
  // The uninstaller: the manifest, and the recursive legacy removal only without one in the default folder.
  const uninstallPayload = between(script, "Function un.RemoveInstalledPayload", "FunctionEnd");
  assert.match(uninstallPayload, /StrCpy \$PayloadRoot "\$INSTDIR"\s+Call un\.RemoveListedPayload\s+\$\{If\} \$R9 == "0"\s+\$\{AndIf\} \$INSTDIR == "\$LOCALAPPDATA\\Programs\\\$\{PRODUCT_NAME\}"\s+!insertmacro REMOVE_LETAGENTS_PAYLOAD/);
  assert.match(uninstallPayload, /!insertmacro REMOVE_LETAGENTS_PAYLOAD\s+\$\{EndIf\}\s+Delete "\$INSTDIR\\\$\{INSTALL_MANIFEST\}"/);
  assert.equal(script.match(/!insertmacro REMOVE_LETAGENTS_PAYLOAD/g)?.length, 1);
});

test("an update writes the new version beside the installed one and swaps it in only when it is complete", async () => {
  const script = await readFile(join(desktopRoot, "electron", "installer", "windows", "installer.nsi"), "utf8");
  const install = between(script, 'Section "Install"', "SectionEnd");
  // Both folders are in $INSTDIR, so every rename stays on one volume; a dot
  // first, which no payload entry has, so they never clash with one. The
  // build's MAX_PATH check uses the same names.
  assert.equal(/^!define STAGE_DIR "([^"]+)"$/m.exec(script)?.[1], WINDOWS_STAGE_DIR);
  assert.equal(/^!define BACKUP_DIR "([^"]+)"$/m.exec(script)?.[1], WINDOWS_BACKUP_DIR);
  assert.match(WINDOWS_STAGE_DIR, /^\./);
  assert.match(WINDOWS_BACKUP_DIR, /^\./);
  // The old payload is not deleted before the new one is written.
  assert.doesNotMatch(install, /REMOVE_LETAGENTS_PAYLOAD/);
  // One copy of the payload in the installer, written to the staging folder
  // only for the registered install (a first install writes into $INSTDIR).
  assert.equal(script.match(/File \/r "\$\{SOURCE_DIR\}\\\*"/g)?.length, 1);
  assert.match(install, /Call IsRegisteredInstall\s+\$\{If\} \$InstalledHere == "1"\s+StrCpy \$RestartAfterFailure "1"\s+StrCpy \$Staging "1"\s+StrCpy \$R0 "\$INSTDIR\\\$\{STAGE_DIR\}"\s+\$\{Else\}\s+StrCpy \$R0 "\$INSTDIR"/);
  // An extraction error stops the install before anything moves, with the
  // staging folder removed and a non-zero exit code also in silent mode.
  assert.match(install, /ClearErrors\s+File "\/oname=\$\{INSTALL_MANIFEST\}" "\$\{MANIFEST_FILE\}"\s+File \/r "\$\{SOURCE_DIR\}\\\*"\s+StrCpy \$R1 "0"\s+\$\{If\} \$\{Errors\}\s+StrCpy \$R1 "1"/);
  const failed = between(install, '${If} $R1 == "1"', "Call SwapInStagedPayload");
  assert.match(failed, /\$\{If\} \$Staging == "1"\s+RMDir \/r "\$INSTDIR\\\$\{STAGE_DIR\}"[\s\S]*!insertmacro FAIL_INSTALL/);
  assert.match(between(script, "!macro FAIL_INSTALL", "!macroend"), /MessageBox [^\n]* \/SD IDOK\s+SetErrorLevel 2\s+Abort/);
  // Windows does not rename or delete a folder that is the working folder.
  assert.ok(install.indexOf('SetOutPath "$INSTDIR"', install.indexOf('File /r "')) < install.indexOf("Call SwapInStagedPayload"));
  // The order: close the app, recover an interrupted update, write, swap, then the rest.
  const order = ["Call CloseRunningApp", "Call RecoverInterruptedUpdate", "Call IsRegisteredInstall", 'File /r "', "Call SwapInStagedPayload", "WriteUninstaller"];
  assert.ok(order.every((step) => install.includes(step)));
  assert.deepEqual(order.map((step) => install.indexOf(step)), order.map((step) => install.indexOf(step)).sort((a, b) => a - b));

  // The swap: old entries aside (stopping at the first that does not move),
  // the list of what moves in, new entries in, the commit (the empty staging
  // folder goes), then the old entries go. Otherwise it rolls back.
  const swap = between(script, "Function SwapInStagedPayload", "FunctionEnd");
  const steps = [
    'StrCpy $MoveStopAtFailure "1"',
    'StrCpy $MoveTo "$INSTDIR\\${BACKUP_DIR}"',
    'FileOpen $R4 "$INSTDIR\\${BACKUP_DIR}\\${MOVED_IN_LIST}" w',
    "!insertmacro LETAGENTS_PAYLOAD_ENTRIES LIST_LETAGENTS_ENTRY",
    'StrCpy $MoveFrom "$INSTDIR\\${STAGE_DIR}"',
    'RMDir "$INSTDIR\\${STAGE_DIR}"',
    "Call DiscardOldVersion",
    "Call RestoreOldVersion",
  ];
  const at = steps.map((step) => swap.indexOf(step));
  assert.ok(at.every((index) => index > 0), JSON.stringify(at));
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
  // When the old version cannot be put back whole, both folders stay, so the
  // next run sees a swap that was not committed and puts it back.
  const rollbackFailed = between(swap.slice(swap.indexOf("Call RestoreOldVersion")), "${If} $MoveFailures <> 0", "${EndIf}");
  assert.doesNotMatch(rollbackFailed, /RMDir/);
  assert.match(rollbackFailed, /!insertmacro FAIL_INSTALL/);
  assert.doesNotMatch(script, /CopyFiles[^\n]*(?:STAGE_DIR|BACKUP_DIR)/);
  const move = between(script, "Function ${PREFIX}MoveLetAgentsEntry", "FunctionEnd");
  assert.match(move, /^Function \$\{PREFIX\}MoveLetAgentsEntry\s+\$\{If\} \$MoveStopAtFailure == "1"\s+\$\{AndIf\} \$MoveFailures <> 0\s+Return/);
  assert.match(move, /Rename "\$MoveFrom\\\$MoveName" "\$MoveTo\\\$MoveName"/);

  // Restoring: first the listed (new) entries go, then the list, then every old entry comes back.
  const restore = between(script, "Function ${PREFIX}RestoreOldVersion", "FunctionEnd");
  const restoreSteps = ['StrCpy $MoveStopAtFailure "0"', "Call ${PREFIX}DeleteLetAgentsEntry", 'Delete "$INSTDIR\\${BACKUP_DIR}\\${MOVED_IN_LIST}"', 'FindFirst $R1 $R2 "$INSTDIR\\${BACKUP_DIR}\\*"', "Call ${PREFIX}MoveLetAgentsEntry"];
  const restoreAt = restoreSteps.map((step) => restore.indexOf(step));
  assert.ok(restoreAt.every((index) => index > 0), JSON.stringify(restoreAt));
  assert.deepEqual(restoreAt, [...restoreAt].sort((a, b) => a - b));
  // Recovery, only in the registered folder: both folders mean not committed,
  // so the old version is put back; then the backup goes before the staging folder.
  const recover = between(script, "Function ${PREFIX}RecoverInterruptedUpdate", "FunctionEnd");
  assert.match(recover, /^Function \$\{PREFIX\}RecoverInterruptedUpdate\s+ReadRegStr \$R0 HKCU "\$\{UNINSTALL_KEY\}" "InstallLocation"\s+\$\{If\} \$R0 != \$INSTDIR\s+Return/);
  assert.match(recover, /\$\{If\} \$\{FileExists\} "\$INSTDIR\\\$\{STAGE_DIR\}\\\*\.\*"\s+\$\{AndIf\} \$\{FileExists\} "\$INSTDIR\\\$\{BACKUP_DIR\}\\\*\.\*"\s+Call \$\{PREFIX\}RestoreOldVersion/);
  assert.ok(recover.indexOf('RMDir /r "$INSTDIR\\${BACKUP_DIR}"') < recover.indexOf('RMDir /r "$INSTDIR\\${STAGE_DIR}"'));
  assert.match(script, /^!insertmacro DEFINE_UPDATE_RECOVERY ""$/m);
  assert.match(script, /^!insertmacro DEFINE_UPDATE_RECOVERY "un\."$/m);
  // A failed install removes the staging folder only when no backup exists:
  // with both there, removing it would commit a swap that was not committed.
  const onFailed = between(script, "Function .onInstFailed", "FunctionEnd");
  assert.match(onFailed, /\$\{If\} \$Staging == "1"\s+\$\{AndIfNot\} \$\{FileExists\} "\$INSTDIR\\\$\{BACKUP_DIR\}\\\*\.\*"\s+SetOutPath "\$INSTDIR"\s+RMDir \/r "\$INSTDIR\\\$\{STAGE_DIR\}"/);
  // With --force-run, a failed update starts the old version again.
  assert.match(onFailed, /\$RestartAfterFailure == "1"\s+\$\{AndIf\} \$ForceRun == "1"\s+\$\{AndIf\} \$\{FileExists\} "\$INSTDIR\\\$\{EXE_NAME\}"\s+Exec/);
  // The uninstaller recovers first: LetAgents.exe can be in the backup folder.
  const uninstall = between(script, 'Section "Uninstall"', "SectionEnd");
  assert.match(uninstall, /Call un\.CloseRunningApp\s+(?:;[^\n]*\s+)*Call un\.RecoverInterruptedUpdate\s+Call un\.IsRegisteredInstall/);
});

test("only the Windows installer test builds with its own names", async () => {
  const script = await readFile(join(desktopRoot, "electron", "installer", "windows", "installer.nsi"), "utf8");
  const release = between(script, "!ifndef TEST_INSTANCE", "!else");
  const testBuild = between(script, "!else", "!endif");
  for (const name of ["PRODUCT_NAME", "APP_ID", "URL_SCHEME", "UPDATER_CACHE"]) {
    const value = (text) => new RegExp(`^\\s*!define ${name} "([^"]+)"$`, "m").exec(text)?.[1];
    assert.ok(value(release), name);
    assert.ok(value(testBuild)?.includes("${TEST_INSTANCE}"), `${name} must differ in a test build`);
  }
  assert.match(script, /^!define URL_KEY "Software\\Classes\\\$\{URL_SCHEME\}"$/m);
  assert.doesNotMatch(await readFile(join(scriptsDirectory, "package-windows.mjs"), "utf8"), /TEST_INSTANCE/);
});

test("the build fails when a payload path would not fit in MAX_PATH below the staging folder", async () => {
  assert.equal(WINDOWS_LONGEST_STAGE_ROOT, `C:\\Users\\${"u".repeat(32)}\\AppData\\Local\\Programs\\LetAgents\\.letagents-new`);
  assert.equal(WINDOWS_LONGEST_STAGE_ROOT.length, 89);
  const room = WINDOWS_MAX_PATH_LENGTH - WINDOWS_LONGEST_STAGE_ROOT.length - 1;
  assert.equal(assertPayloadPathsFit("x".repeat(room)), 259);
  assert.throws(() => assertPayloadPathsFit("x".repeat(room + 1)), /is 260 characters below .*no path longer than 259/);
  const directory = await mkdtemp(join(tmpdir(), "letagents-payload-path-"));
  try {
    await mkdir(join(directory, "resources", "app", "node_modules", "pkg"), { recursive: true });
    await writeFile(join(directory, "LetAgents.exe"), "");
    await writeFile(join(directory, "resources", "app", "node_modules", "pkg", "index.js"), "");
    assert.equal(await longestPayloadPath(directory), "resources\\app\\node_modules\\pkg\\index.js");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  // package-windows.mjs checks the packaged app before it compiles the installer.
  const packager = await readFile(join(scriptsDirectory, "package-windows.mjs"), "utf8");
  assert.ok(packager.indexOf("assertPayloadPathsFit(await longestPayloadPath(packagedApp));") > 0);
  assert.ok(packager.indexOf("assertPayloadPathsFit(") < packager.indexOf("execFileAsync(makensis, ["));
});

test("the process-tree helper ships at the path the app looks for it, built strictly unless one is given", () => {
  assert.equal(PROCESS_TREE_HELPER_APP_PATH, "runtime/letagents-process-tree.exe");
  const runs = [];
  const run = (file, args) => { runs.push([file, args]); return { status: 0 }; };
  const built = buildProcessTreeHelper({ arch: "x64", env: {}, run });
  assert.equal(runs.length, 1);
  assert.equal(runs[0][0], process.execPath);
  assert.match(runs[0][1][0], /native[\\/]win-process-tree[\\/]build\.mjs$/);
  assert.deepEqual(runs[0][1].slice(1), ["--arch", "x64", "--check", "--strict"]);
  assert.match(built, /native[\\/]win-process-tree[\\/]build[\\/]x64[\\/]letagents-process-tree\.exe$/);
  // A helper another job built on the sealed compiler is used as given (and still checked when staged).
  assert.equal(buildProcessTreeHelper({ arch: "x64", env: { LETAGENTS_PROCESS_TREE_HELPER_BUILD: " C:\\built\\helper.exe " }, run }), "C:\\built\\helper.exe");
  assert.equal(runs.length, 1);
  // A failed or not-sealed build is a build error.
  assert.throws(() => buildProcessTreeHelper({ arch: "x64", env: {}, run: () => ({ status: 1 }) }), /--strict failed \(exit 1\)/);
});

test("only the sealed helper bytes are staged; any other bytes fail the build", async () => {
  const folder = await mkdtemp(join(tmpdir(), "letagents-helper-stage-"));
  try {
    const helper = join(folder, "letagents-process-tree.exe");
    const bytes = Buffer.from("MZ a helper build");
    await writeFile(helper, bytes);
    const seal = { builds: { x64: { sha256: createHash("sha256").update(bytes).digest("hex") } } };
    const destination = join(folder, "app", "runtime", "letagents-process-tree.exe");
    assert.deepEqual(await stageProcessTreeHelper({ helper, destination, arch: "x64", seal }), { sha256: seal.builds.x64.sha256, bytes: bytes.length });
    assert.deepEqual(await readFile(destination), bytes);

    const elsewhere = join(folder, "refused", "letagents-process-tree.exe");
    await assert.rejects(
      stageProcessTreeHelper({ helper, destination: elsewhere, arch: "x64", seal: { builds: { x64: { sha256: "0".repeat(64) } } } }),
      /is not the sealed letagents-process-tree\.exe .*so the app would refuse it/,
    );
    await assert.rejects(stageProcessTreeHelper({ helper, destination: elsewhere, arch: "arm64", seal }), /No arm64 build/);
    await writeFile(helper, "not an executable");
    await assert.rejects(stageProcessTreeHelper({ helper, destination: elsewhere, arch: "x64", seal }), /is not a Windows executable/);
    await assert.rejects(readFile(elsewhere), { code: "ENOENT" });
    // Without a seal given, the committed one decides: these bytes are not its build.
    await writeFile(helper, bytes);
    await assert.rejects(stageProcessTreeHelper({ helper, destination: elsewhere, arch: "x64" }), /is not the sealed/);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("the packaged app gets the helper and the daemon pipe addon, and their runtime sides and seals are required files", async () => {
  const packager = await readFile(join(scriptsDirectory, "package-artifact.mjs"), "utf8");
  assert.match(packager, /stageProcessTreeHelper\(\{\s*helper: buildProcessTreeHelper\(\{ arch: desktopArch \}\),\s*destination: join\(app, PROCESS_TREE_HELPER_APP_PATH\)/);
  assert.match(packager, /stageDaemonPipeAddon\(\{\s*addon: buildDaemonPipeAddon\(\{ arch: desktopArch \}\),\s*destination: join\(app, DAEMON_PIPE_ADDON_APP_PATH\)/);
  // Both staged digests are checked against the bundled runtime's seals; the mode comes from the environment alone.
  assert.match(packager, /const \{ sha256: helperSha256 \} = await stageProcessTreeHelper\([\s\S]*const \{ sha256: addonSha256 \} = await stageDaemonPipeAddon\([\s\S]*await assertBundledRuntimeSeals\(\{ runtimeNodeModules, arch: desktopArch, helperSha256, addonSha256 \}\);/);
  assert.match(packager, /windows \? \[PROCESS_TREE_HELPER_APP_PATH, DAEMON_PIPE_ADDON_APP_PATH\] : \[\]/);
  assert.match(packager, /"shared\/letagents-process-tree\.seal\.json"/);
  assert.match(packager, /"shared\/daemon-endpoint\.mjs", "shared\/daemon-pipe-native\.mjs", "shared\/letagents-daemon-pipe\.seal\.json"/);
});

test("the installer ships only the sealed daemon pipe addon, where the app looks for it", async () => {
  assert.equal(DAEMON_PIPE_ADDON_APP_PATH, "runtime/letagents-daemon-pipe.node");
  const folder = await mkdtemp(join(tmpdir(), "letagents-daemon-pipe-stage-"));
  try {
    const addon = join(folder, "built.node");
    const bytes = Buffer.from([0x4d, 0x5a, 0x90, 0, 1, 2, 3]);
    await writeFile(addon, bytes);
    const seal = { builds: { x64: { sha256: createHash("sha256").update(bytes).digest("hex") } } };
    const destination = join(folder, "app", ...DAEMON_PIPE_ADDON_APP_PATH.split("/"));
    assert.deepEqual(await stageDaemonPipeAddon({ addon, destination, arch: "x64", seal }), { sha256: seal.builds.x64.sha256, bytes: bytes.length });
    assert.deepEqual(await readFile(destination), bytes);
    await rm(destination);
    await assert.rejects(() => stageDaemonPipeAddon({ addon, destination, arch: "x64", seal: { builds: { x64: { sha256: "0".repeat(64) } } } }), /not the sealed/);
    await assert.rejects(() => stageDaemonPipeAddon({ addon, destination, arch: "x64", seal: { builds: {} } }), /No x64 build/);
    await writeFile(addon, "not a DLL");
    await assert.rejects(() => stageDaemonPipeAddon({ addon, destination, arch: "x64", seal }), /not a Windows executable/);
    await assert.rejects(() => readFile(destination), { code: "ENOENT" }, "nothing is written for refused bytes");
  } finally { await rm(folder, { recursive: true, force: true }); }
  // A prebuilt addon from the release job is used as given; otherwise build.mjs runs strict.
  assert.equal(buildDaemonPipeAddon({ arch: "x64", env: { LETAGENTS_DAEMON_PIPE_ADDON_BUILD: "D:\\a\\addon.node" } }), "D:\\a\\addon.node");
  const calls = [];
  const built = buildDaemonPipeAddon({ arch: "x64", env: {}, run: (command, args) => { calls.push(args.slice(1)); return { status: 0 }; } });
  assert.deepEqual(calls, [["--arch", "x64", "--check", "--strict"]]);
  assert.match(built, /win-daemon-pipe[\\/]build[\\/]x64[\\/]letagents-daemon-pipe\.node$/);
  assert.throws(() => buildDaemonPipeAddon({ arch: "x64", env: {}, run: () => ({ status: 1 }) }), /--strict failed/);
});

test("a release refuses native pieces that the bundled MCP runtime's own seals do not name; other builds warn", async () => {
  const runtimeNodeModules = await mkdtemp(join(tmpdir(), "letagents-runtime-seals-"));
  try {
    const shared = join(runtimeNodeModules, "letagents", "shared");
    await mkdir(shared, { recursive: true });
    const [helper, addon, newer] = ["a", "b", "c"].map((digit) => digit.repeat(64));
    const writeSeal = (name, builds) => writeFile(join(shared, name), JSON.stringify({ builds }));
    await writeSeal("letagents-process-tree.seal.json", { x64: [{ sha256: helper }] });
    await writeSeal("letagents-daemon-pipe.seal.json", { x64: [{ sha256: "d".repeat(64) }, { sha256: addon }] });
    const warnings = [];
    const check = (options) => assertBundledRuntimeSeals({
      runtimeNodeModules, arch: "x64", helperSha256: helper, addonSha256: addon, warn: (line) => warnings.push(line), ...options,
    });

    assert.deepEqual(await check({ required: true }), { accepted: true });
    assert.deepEqual(await check({ required: false }), { accepted: true });
    assert.deepEqual(warnings, []);

    // Each piece alone is enough to fail a release, and the error names the fix.
    await assert.rejects(check({ required: true, addonSha256: newer }), (error) => {
      assert.match(error.message, /would refuse letagents-daemon-pipe\.node \(sha256 c{64};/);
      assert.doesNotMatch(error.message, /process-tree\.exe/);
      assert.match(error.message, /Publish a letagents npm version .*letagentsRuntime\.mcpVersion .*lockfile .*digest/);
      return true;
    });
    await assert.rejects(check({ required: true, helperSha256: newer }), /would refuse letagents-process-tree\.exe/);
    assert.deepEqual(warnings, []);

    // Ordinary CI: one clear warning line, no failure.
    assert.deepEqual(await check({ required: false, helperSha256: newer, addonSha256: newer }), { accepted: false });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^::warning title=Bundled MCP runtime seals::[^\n]*process-tree\.exe[^\n]*daemon-pipe\.node[^\n]*A release fails on this\.$/);

    // The release turns the check on through the environment; only "1" does.
    const saved = process.env[REQUIRE_BUNDLED_RUNTIME_SEALS_ENV];
    try {
      process.env[REQUIRE_BUNDLED_RUNTIME_SEALS_ENV] = "1";
      await assert.rejects(check({ addonSha256: newer }), /would refuse/);
      delete process.env[REQUIRE_BUNDLED_RUNTIME_SEALS_ENV];
      assert.deepEqual(await check({ addonSha256: newer }), { accepted: false });
    } finally {
      if (saved === undefined) delete process.env[REQUIRE_BUNDLED_RUNTIME_SEALS_ENV];
      else process.env[REQUIRE_BUNDLED_RUNTIME_SEALS_ENV] = saved;
    }

    // A seal that cannot be checked fails in both modes.
    for (const name of ["letagents-process-tree.seal.json", "letagents-daemon-pipe.seal.json"]) {
      const good = await readFile(join(shared, name), "utf8");
      for (const required of [true, false]) {
        await rm(join(shared, name), { force: true });
        await assert.rejects(check({ required }), /seal of .* could not be read .*ENOENT/, `${name} missing`);
        await writeFile(join(shared, name), "{");
        await assert.rejects(check({ required }), /could not be read/, `${name} malformed`);
        await writeSeal(name, {});
        await assert.rejects(check({ required }), /names no x64 build/, `${name} empty`);
      }
      await writeFile(join(shared, name), good);
    }
  } finally {
    await rm(runtimeNodeModules, { recursive: true, force: true });
  }
});

test("the payload size counts every file in every folder, in KiB rounded up", async () => {
  const directory = await mkdtemp(join(tmpdir(), "letagents-payload-size-"));
  try {
    await mkdir(join(directory, "resources", "app"), { recursive: true });
    await writeFile(join(directory, "LetAgents.exe"), Buffer.alloc(2048));
    await writeFile(join(directory, "resources", "app", "main.js"), Buffer.alloc(1025));
    assert.equal(await payloadSizeKb(directory), 4);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
