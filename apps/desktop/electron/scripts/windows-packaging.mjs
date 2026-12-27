import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { DAEMON_PIPE_ADDON_NAME, sealedDaemonPipeAddonSha256s } from "../../../../shared/daemon-pipe-native.mjs";
import { PROCESS_TREE_HELPER_NAME, sealedProcessTreeHelperSha256s } from "../../../../shared/process-tree.mjs";

const execFileAsync = promisify(execFile);
const processTreeSource = fileURLToPath(new URL("../../native/win-process-tree/", import.meta.url));
const daemonPipeSource = fileURLToPath(new URL("../../native/win-daemon-pipe/", import.meta.url));
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Sizes Windows picks from for the taskbar, Start menu, Explorer and Alt+Tab. */
export const WINDOWS_ICON_SIZES = [16, 24, 32, 48, 64, 128, 256];
export const WINDOWS_EXECUTABLE_NAME = "LetAgents.exe";
/** The installer's APP_ID and the app's WINDOWS_APP_USER_MODEL_ID (electron/main/windows-app-identity.ts). */
export const WINDOWS_APP_USER_MODEL_ID = "chat.letagents.desktop";
export const WINDOWS_UNINSTALLER_NAME = "Uninstall LetAgents.exe";

/** Width and height from a PNG's IHDR chunk. */
export function readPngDimensions(png) {
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE) || png.toString("latin1", 12, 16) !== "IHDR") {
    throw new Error("Windows icon entries must be PNG images.");
  }
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/**
 * An .ico file whose entries are PNG images (supported since Windows Vista).
 * `images` are `{ size, png }` with square PNGs of at most 256 pixels.
 */
export function createIcoFile(images) {
  if (images.length === 0) throw new Error("A Windows icon needs at least one image.");
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const directory = Buffer.alloc(16 * images.length);
  let offset = header.length + directory.length;
  images.forEach(({ size, png }, index) => {
    const { width, height } = readPngDimensions(png);
    if (width !== size || height !== size || size < 1 || size > 256) {
      throw new Error(`Windows icon entry ${index} must be a ${size}x${size} PNG of at most 256 pixels; found ${width}x${height}.`);
    }
    const entry = index * 16;
    // 0 means 256 in the one-byte width and height fields.
    directory.writeUInt8(size === 256 ? 0 : size, entry);
    directory.writeUInt8(size === 256 ? 0 : size, entry + 1);
    directory.writeUInt8(0, entry + 2);
    directory.writeUInt8(0, entry + 3);
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(png.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, directory, ...images.map(({ png }) => png)]);
}

/** The four-part version Windows resources and NSIS require: 0.1.130 -> 0.1.130.0. */
export function windowsFileVersion(version) {
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Windows version metadata requires a numeric x.y.z version; received '${version ?? ""}'.`);
  }
  for (const part of version.split(".")) {
    if (Number(part) > 65535) throw new Error(`Windows version parts must be at most 65535; received '${version}'.`);
  }
  return `${version}.0`;
}

/**
 * Resize the square brand PNG to each Windows icon size with the .NET image
 * classes every Windows PowerShell has (the macOS packager uses sips the same
 * way). The paths travel as environment variables, so no quoting is needed.
 */
export async function renderWindowsIconPngs(source, { sizes = WINDOWS_ICON_SIZES, run = execFileAsync, env = process.env } = {}) {
  const directory = await mkdtemp(win32.join(tmpdir(), "letagents-icon-"));
  try {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.Drawing",
      "$source = [System.Drawing.Image]::FromFile($env:LETAGENTS_ICON_SOURCE)",
      "try {",
      "  foreach ($size in ($env:LETAGENTS_ICON_SIZES -split ',')) {",
      "    $pixels = [int]$size",
      "    $bitmap = New-Object System.Drawing.Bitmap $pixels, $pixels, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)",
      "    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)",
      "    $graphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality",
      "    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic",
      "    $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality",
      "    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality",
      "    $graphics.DrawImage($source, 0, 0, $pixels, $pixels)",
      "    $graphics.Dispose()",
      "    $bitmap.Save((Join-Path $env:LETAGENTS_ICON_OUTPUT \"$pixels.png\"), [System.Drawing.Imaging.ImageFormat]::Png)",
      "    $bitmap.Dispose()",
      "  }",
      "} finally { $source.Dispose() }",
    ].join("\n");
    await run(windowsPowerShell(env), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
      env: {
        ...env,
        LETAGENTS_ICON_SOURCE: source,
        LETAGENTS_ICON_OUTPUT: directory,
        LETAGENTS_ICON_SIZES: sizes.join(","),
      },
      maxBuffer: 8 * 1024 * 1024,
    });
    return await Promise.all(sizes.map(async (size) => ({ size, png: await readFile(win32.join(directory, `${size}.png`)) })));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function windowsPowerShell(env) {
  const systemRoot = env.SystemRoot || env.SYSTEMROOT || "C:\\Windows";
  return win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/**
 * Brand the copied electron.exe: the LetAgents icon and version metadata
 * (Explorer's Details tab, Task Manager and the SmartScreen prompt show
 * these). Electron's own Authenticode signature is dropped, because a changed
 * file would fail it anyway; LetAgents builds ship unsigned for now.
 */
export async function brandWindowsExecutable({ executable, icon, version, copyright }) {
  const ResEdit = await import("resedit");
  const fileVersion = windowsFileVersion(version);
  const image = ResEdit.NtExecutable.from(await readFile(executable), { ignoreCert: true });
  const resources = ResEdit.NtExecutableResource.from(image);
  const iconFile = ResEdit.Data.IconFile.from(icon);
  const [iconGroup] = ResEdit.Resource.IconGroupEntry.fromEntries(resources.entries);
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    resources.entries,
    iconGroup?.id ?? 1,
    iconGroup?.lang ?? 1033,
    iconFile.icons.map((item) => item.data),
  );
  const [versionInfo = ResEdit.Resource.VersionInfo.createEmpty()] = ResEdit.Resource.VersionInfo.fromEntries(resources.entries);
  const languages = versionInfo.getAllLanguagesForStringValues();
  for (const language of languages.length > 0 ? languages : [{ lang: 1033, codepage: 1200 }]) {
    versionInfo.setStringValues(language, {
      CompanyName: "LetAgents",
      FileDescription: "LetAgents",
      FileVersion: fileVersion,
      InternalName: "LetAgents",
      LegalCopyright: copyright,
      OriginalFilename: WINDOWS_EXECUTABLE_NAME,
      ProductName: "LetAgents",
      ProductVersion: version,
    });
  }
  versionInfo.setFileVersion(fileVersion);
  versionInfo.setProductVersion(fileVersion);
  versionInfo.outputToResourceEntries(resources.entries);
  resources.outputResource(image);
  await writeFile(executable, Buffer.from(image.generate()));
}

/** The four-part file version a branded executable reports, for the packager's own check. */
export async function readWindowsExecutableVersion(executable) {
  const ResEdit = await import("resedit");
  const image = ResEdit.NtExecutable.from(await readFile(executable), { ignoreCert: true });
  const [versionInfo] = ResEdit.Resource.VersionInfo.fromEntries(ResEdit.NtExecutableResource.from(image).entries);
  if (!versionInfo) return null;
  const { fileVersionMS, fileVersionLS } = versionInfo.fixedInfo;
  return [fileVersionMS >>> 16, fileVersionMS & 0xffff, fileVersionLS >>> 16, fileVersionLS & 0xffff].join(".");
}

function isPathLike(value) {
  return /[\\/]/.test(value) || /^[A-Za-z]:/.test(value);
}

/**
 * The real opencode.exe to bundle. npm's global install on Windows puts
 * `opencode.cmd` (a script shim) on PATH and the binary at
 * `node_modules/opencode-ai/bin/opencode.exe` beside it; `where` finds the shim,
 * which the packaged app could not run directly.
 */
export function resolveWindowsOpenCodeExecutable({ requested = "opencode", env = process.env, exists = existsSync } = {}) {
  if (isPathLike(requested)) {
    if (!/\.exe$/i.test(requested)) {
      throw new Error(`LETAGENTS_OPENCODE_BIN must name opencode.exe on Windows; received '${requested}'.`);
    }
    return requested;
  }
  const directories = (env.PATH ?? env.Path ?? "").split(win32.delimiter).filter(Boolean);
  for (const directory of directories) {
    const executable = win32.join(directory, `${requested}.exe`);
    if (exists(executable)) return executable;
    if (exists(win32.join(directory, `${requested}.cmd`))) {
      const installed = win32.join(directory, "node_modules", "opencode-ai", "bin", "opencode.exe");
      if (exists(installed)) return installed;
    }
  }
  throw new Error(`OpenCode was not found on PATH; set LETAGENTS_OPENCODE_BIN to opencode.exe.`);
}

/** A Windows executable starts with the DOS header `MZ`; npm's placeholder and shims do not. */
export function assertWindowsExecutableBytes(bytes, label) {
  if (bytes.length < 2 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) {
    throw new Error(`${label} is not a Windows executable.`);
  }
}

// The sealed native pieces the installer ships under resources/app/runtime:
// the process-tree helper and the daemon pipe addon. Each is built where its
// seal was made (a release job on windows-latest, `build.mjs --check
// --strict`), and written into the app only when its bytes are the sealed
// build that the app itself checks before it uses them.

/** Where shared/process-tree.mjs looks for the helper in the packaged app, under resources/app. */
export const PROCESS_TREE_HELPER_APP_PATH = `runtime/${PROCESS_TREE_HELPER_NAME}`;
/** Where shared/daemon-pipe-native.mjs looks for the daemon pipe addon in the packaged app, under resources/app. */
export const DAEMON_PIPE_ADDON_APP_PATH = `runtime/${DAEMON_PIPE_ADDON_NAME}`;

/** `prebuilt` when another job built it, else `build.mjs --arch <arch> --check --strict` in `source`. */
function buildSealedPiece({ source, name, arch, prebuilt, run }) {
  if (prebuilt?.trim()) return prebuilt.trim();
  const built = run(process.execPath, [join(source, "build.mjs"), "--arch", arch, "--check", "--strict"], { stdio: "inherit" });
  if (built.status !== 0) {
    throw new Error(`build.mjs --arch ${arch} --check --strict failed (exit ${built.status ?? built.signal ?? built.error?.message}).`);
  }
  return join(source, "build", arch, name);
}

/** Write `from` to `destination` only when its bytes are a Windows image with the sealed sha256. */
async function stageSealedPiece({ from, destination, arch, name, expected, sealFile }) {
  const bytes = await readFile(from);
  assertWindowsExecutableBytes(bytes, from);
  if (expected.length === 0) throw new Error(`No ${arch} build of ${name} is sealed in ${sealFile}.`);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (!expected.includes(sha256)) {
    throw new Error(
      `${from} (sha256 ${sha256}) is not the sealed ${name} (${expected.join(" or ")}), so the app would refuse it. `
        + `Build it with the MSVC and SDK the seal names, or reseal ${sealFile}.`,
    );
  }
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, bytes);
  return { sha256, bytes: bytes.length };
}

/**
 * The process-tree helper to ship: LETAGENTS_PROCESS_TREE_HELPER_BUILD when
 * set (a helper another job built with build.mjs on the sealed compiler),
 * else a build here with `build.mjs --arch <arch> --check --strict`, which
 * fails unless this machine built the sealed bytes.
 */
export function buildProcessTreeHelper({ arch, env = process.env, run = spawnSync } = {}) {
  return buildSealedPiece({ source: processTreeSource, name: PROCESS_TREE_HELPER_NAME, arch, prebuilt: env.LETAGENTS_PROCESS_TREE_HELPER_BUILD, run });
}

/**
 * Write the helper into the app only when its bytes are the sealed build for
 * `arch` (shared/letagents-process-tree.seal.json, read by the same function
 * the app uses at run time). Any other bytes fail the build: the app would
 * refuse them. The checked bytes are the ones written.
 */
export function stageProcessTreeHelper({ helper, destination, arch, seal }) {
  const expected = seal === undefined ? sealedProcessTreeHelperSha256s(arch) : sealedProcessTreeHelperSha256s(arch, seal);
  return stageSealedPiece({ from: helper, destination, arch, name: PROCESS_TREE_HELPER_NAME, expected, sealFile: "shared/letagents-process-tree.seal.json" });
}

/** The daemon pipe addon to ship: LETAGENTS_DAEMON_PIPE_ADDON_BUILD when set, else a strict build here, as for the helper. */
export function buildDaemonPipeAddon({ arch, env = process.env, run = spawnSync } = {}) {
  return buildSealedPiece({ source: daemonPipeSource, name: DAEMON_PIPE_ADDON_NAME, arch, prebuilt: env.LETAGENTS_DAEMON_PIPE_ADDON_BUILD, run });
}

/**
 * Write the daemon pipe addon into the app only when its bytes are the
 * sealed build (shared/letagents-daemon-pipe.seal.json, read by the same
 * function the app uses before it loads the addon). Other bytes fail the
 * build: the app would refuse them, and no daemon client could connect.
 */
export function stageDaemonPipeAddon({ addon, destination, arch, seal }) {
  const expected = seal === undefined ? sealedDaemonPipeAddonSha256s(arch) : sealedDaemonPipeAddonSha256s(arch, seal);
  return stageSealedPiece({ from: addon, destination, arch, name: DAEMON_PIPE_ADDON_NAME, expected, sealFile: "shared/letagents-daemon-pipe.seal.json" });
}

/** Set to 1 by the release: native pieces the bundled MCP runtime refuses fail the build instead of printing a warning. */
export const REQUIRE_BUNDLED_RUNTIME_SEALS_ENV = "LETAGENTS_DESKTOP_REQUIRE_BUNDLED_RUNTIME_SEALS";

/**
 * Check the staged native pieces against the bundled MCP runtime's own seals.
 * The runtime is a published npm `letagents` with its own copy of shared/, and
 * its code opens the daemon pipe and starts process trees through the pieces
 * the app ships. A piece that only this checkout's seal names passes every
 * check above, but the agents' runtime refuses it on the user's machine.
 *
 * Such a piece is an error when `required` (a release). Otherwise it is a
 * warning: a new build is sealed here before an npm version can carry it. A
 * seal that is missing, unreadable or empty is always an error.
 */
export async function assertBundledRuntimeSeals({
  runtimeNodeModules, arch, helperSha256, addonSha256,
  required = process.env[REQUIRE_BUNDLED_RUNTIME_SEALS_ENV] === "1", warn = console.log,
}) {
  const refused = [];
  for (const [name, sha256, sealName, sealedSha256s] of [
    [PROCESS_TREE_HELPER_NAME, helperSha256, "letagents-process-tree.seal.json", sealedProcessTreeHelperSha256s],
    [DAEMON_PIPE_ADDON_NAME, addonSha256, "letagents-daemon-pipe.seal.json", sealedDaemonPipeAddonSha256s],
  ]) {
    const sealPath = join(runtimeNodeModules, "letagents", "shared", sealName);
    let expected;
    try {
      expected = sealedSha256s(arch, JSON.parse(await readFile(sealPath, "utf8")));
    } catch (error) {
      throw new Error(`The bundled MCP runtime's seal of ${name} could not be read (${sealPath}): ${error?.message ?? error}`);
    }
    if (expected.length === 0) throw new Error(`The bundled MCP runtime's seal names no ${arch} build of ${name} (${sealPath}).`);
    if (!expected.includes(sha256)) refused.push(`${name} (sha256 ${sha256}; its seal names ${expected.join(" or ")})`);
  }
  if (refused.length === 0) return { accepted: true };
  const message = `The bundled MCP runtime would refuse ${refused.join(" and ")}, so agents could not use it on Windows. `
    + "Publish a letagents npm version whose shared/*.seal.json name these builds, then move letagentsRuntime.mcpVersion in apps/desktop/package.json, "
    + "the lockfile in apps/desktop/electron/runtime/letagents and the runtime digest to it.";
  if (required) throw new Error(message);
  warn(`::warning title=Bundled MCP runtime seals::${message} A release fails on this.`);
  return { accepted: false };
}

/**
 * makensis from LETAGENTS_MAKENSIS, PATH, or NSIS's default install folders.
 * GitHub's windows-2022 image has NSIS 3.10 preinstalled at the first of these.
 */
export function findMakensis({ env = process.env, exists = existsSync } = {}) {
  const configured = env.LETAGENTS_MAKENSIS?.trim();
  if (configured) {
    if (!exists(configured)) throw new Error(`LETAGENTS_MAKENSIS does not exist: ${configured}`);
    return configured;
  }
  const candidates = [
    ...(env.PATH ?? env.Path ?? "").split(win32.delimiter).filter(Boolean).map((directory) => win32.join(directory, "makensis.exe")),
    ...[env["ProgramFiles(x86)"], env.ProgramFiles].filter(Boolean).map((directory) => win32.join(directory, "NSIS", "makensis.exe")),
  ];
  const found = candidates.find((candidate) => exists(candidate));
  if (!found) {
    throw new Error("NSIS (makensis.exe) was not found. Install NSIS 3 or set LETAGENTS_MAKENSIS to makensis.exe.");
  }
  return found;
}

const SAFE_PAYLOAD_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._()+-]*$/;

/** The file in the install folder that lists what the install wrote (installer.nsi's INSTALL_MANIFEST). */
export const WINDOWS_INSTALL_MANIFEST_NAME = "LetAgents.install-manifest";
// Below NSIS's 1024-character string limit, so a line is never read in parts.
const MAX_MANIFEST_PATH_LENGTH = 900;

/**
 * The NSIS include that names each top-level entry the packaged app has, so
 * an install or uninstall never moves or deletes anything else in its folder.
 * REMOVE_LETAGENTS_PAYLOAD deletes those entries from $INSTDIR (uninstall, and
 * an update's rollback). LETAGENTS_PAYLOAD_ENTRIES inserts the macro it is
 * given once for each entry name: an update renames the entries one by one.
 * Both include the install manifest, which the installer writes beside the
 * payload.
 */
export function createNsisPayloadInclude(entries) {
  const sorted = [...entries].sort((left, right) => left.name.localeCompare(right.name, "en"));
  if (!sorted.some((entry) => entry.name === WINDOWS_EXECUTABLE_NAME && !entry.directory)) {
    throw new Error(`The packaged Windows app must contain ${WINDOWS_EXECUTABLE_NAME}.`);
  }
  for (const { name } of sorted) {
    if (!SAFE_PAYLOAD_NAME.test(name) || [WINDOWS_UNINSTALLER_NAME, WINDOWS_INSTALL_MANIFEST_NAME].includes(name)) {
      throw new Error(`Unexpected top-level entry in the packaged Windows app: '${name}'.`);
    }
  }
  sorted.push({ name: WINDOWS_INSTALL_MANIFEST_NAME, directory: false });
  return [
    "; Generated by electron/scripts/package-windows.mjs. Do not edit.",
    "!macro REMOVE_LETAGENTS_PAYLOAD",
    ...sorted.map(({ name, directory }) => (directory ? `  RMDir /r "$INSTDIR\\${name}"` : `  Delete "$INSTDIR\\${name}"`)),
    "!macroend",
    "!macro LETAGENTS_PAYLOAD_ENTRIES MACRO",
    ...sorted.map(({ name }) => `  !insertmacro \${MACRO} "${name}"`),
    "!macroend",
    "",
  ].join("\r\n");
}

/** The installer's STAGE_DIR and BACKUP_DIR (installer.nsi): an update writes every payload file below one of them. */
export const WINDOWS_STAGE_DIR = ".letagents-new";
export const WINDOWS_BACKUP_DIR = ".letagents-old";
/**
 * The longest folder an update writes the payload below: the default install
 * folder under a long profile folder name (a local account name has at most
 * 20 characters; a domain or a second profile adds a suffix such as
 * ".CONTOSO.001", so 32), then the staging folder.
 */
export const WINDOWS_LONGEST_STAGE_ROOT = `C:\\Users\\${"u".repeat(32)}\\AppData\\Local\\Programs\\LetAgents\\${WINDOWS_STAGE_DIR}`;
/** MAX_PATH counts the closing NUL: NSIS writes no longer path without long-path support. */
export const WINDOWS_MAX_PATH_LENGTH = 259;

/** The payload file or folder with the longest path, as Windows writes it (backslashes), relative to the payload. */
export async function longestPayloadPath(directory) {
  let longest = "";
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    const relative = win32.join(...join(entry.parentPath, entry.name).slice(directory.length).split(/[\\/]/).filter(Boolean));
    if (relative.length > longest.length) longest = relative;
  }
  return longest;
}

/**
 * Fail the build when a payload path below WINDOWS_LONGEST_STAGE_ROOT would
 * be longer than MAX_PATH: every update would then stop at the extraction
 * (exit 2) and keep the old version, so no update could ever install.
 */
export function assertPayloadPathsFit(longestRelativePath) {
  const length = WINDOWS_LONGEST_STAGE_ROOT.length + 1 + longestRelativePath.length;
  if (length > WINDOWS_MAX_PATH_LENGTH) {
    throw new Error(
      `The Windows payload path '${longestRelativePath}' is ${length} characters below ${WINDOWS_LONGEST_STAGE_ROOT}; ` +
        `an update writes no path longer than ${WINDOWS_MAX_PATH_LENGTH}. Shorten the path or flatten the folder.`,
    );
  }
  return length;
}

/**
 * The install manifest: every file the installer writes ("F <path>"), then
 * every folder ("D <path>"), deepest first, paths relative to the install
 * folder with backslashes, one per CRLF line, UTF-16LE without a BOM (NSIS's
 * FileReadUTF16LE). An update and the uninstaller delete exactly these files
 * and then remove each folder only when it is empty, so files the user keeps
 * in the same folder stay. `paths` are the payload's relative paths with "/"
 * (listPayloadPaths).
 */
export function createInstallManifest({ files, directories }) {
  const check = (path) => {
    const segments = path.split("/");
    if (
      !path || path.length > MAX_MANIFEST_PATH_LENGTH
      || segments.some((segment) => !segment || segment === "." || segment === "..")
      || path.includes("..") || /[\u0000-\u001f\u007f:\\"*?<>|]/.test(path)
      || path.startsWith("/")
    ) {
      throw new Error(`The packaged Windows app has a path the install manifest cannot hold: '${path}'.`);
    }
    return path.replaceAll("/", "\\");
  };
  const topLevel = new Set([WINDOWS_UNINSTALLER_NAME, WINDOWS_INSTALL_MANIFEST_NAME].map((name) => name.toLowerCase()));
  for (const path of [...files, ...directories]) {
    if (topLevel.has(path.toLowerCase())) throw new Error(`The packaged Windows app must not contain '${path}'.`);
  }
  if (!files.some((path) => path === WINDOWS_EXECUTABLE_NAME)) {
    throw new Error(`The packaged Windows app must contain ${WINDOWS_EXECUTABLE_NAME}.`);
  }
  const depth = (path) => path.split("/").length;
  const sortedFiles = [...files].sort();
  // Children before parents, so each folder is empty when its turn comes.
  const sortedDirectories = [...directories].sort((left, right) => depth(right) - depth(left) || (left < right ? -1 : left > right ? 1 : 0));
  const lines = [
    ...sortedFiles.map((path) => `F ${check(path)}`),
    ...sortedDirectories.map((path) => `D ${check(path)}`),
  ];
  return Buffer.from(`${lines.join("\r\n")}\r\n`, "utf16le");
}

/** Every file and folder under `directory`, as relative paths with "/". Links are refused: the installer copies files only. */
export async function listPayloadPaths(directory) {
  const files = [];
  const directories = [];
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    const path = relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/");
    if (entry.isDirectory()) directories.push(path);
    else if (entry.isFile()) files.push(path);
    else throw new Error(`The packaged Windows app has an entry that is not a file or folder: '${path}'.`);
  }
  return { files, directories };
}

export async function listPayloadEntries(directory) {
  return (await readdir(directory, { withFileTypes: true })).map((entry) => ({
    name: entry.name,
    directory: entry.isDirectory(),
  }));
}

/** The payload's size in KiB, for Installed apps: the installer would take minutes to count its files. */
export async function payloadSizeKb(directory) {
  let bytes = 0;
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) bytes += (await lstat(join(entry.parentPath, entry.name))).size;
  }
  return Math.ceil(bytes / 1024);
}
