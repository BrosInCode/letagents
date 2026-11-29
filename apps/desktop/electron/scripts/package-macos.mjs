import { cp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { notarize } from "@electron/notarize";
import { sign } from "@electron/osx-sign";

import { normalizeBundleTimestamps } from "./archive-timestamps.mjs";
import { createDifferentialBlockmap } from "./differential-blockmap.mjs";
import { releaseNotesFeedText } from "./release-notes.mjs";
import { assertPackagedElectronFuses } from "./electron-fuses.mjs";
import { notarizeWithStapleRecovery, validateStapledTicket } from "./notarization-staple-recovery.mjs";
import { assertPackageArtifactManifest, signMacBundleWithManifest } from "./package-artifact-manifest.mjs";
import { describeArtifact } from "./release-artifacts.mjs";
import {
  assertDesktopArchitecture,
  assertDesktopVersion,
  createDesktopReleaseManifest,
  createElectronUpdaterMacManifest,
  createSquirrelMacReleaseManifest,
  desktopAssetNames,
  desktopMetadataNames,
  normalizeReleaseBaseUrl,
} from "./release-metadata.mjs";

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const release = join(root, "release");
const packagedApp = join(release, "LetAgents-darwin", "LetAgents.app");
const artifactsDirectory = join(release, "artifacts");
const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const version = assertDesktopVersion(packageJson.version);
const arch = assertDesktopArchitecture(process.arch);
const assets = desktopAssetNames({ version, arch });
const metadata = desktopMetadataNames({ arch });
const dmg = join(artifactsDirectory, assets.dmg);
const zip = join(artifactsDirectory, assets.zip);
const blockmap = `${zip}.blockmap`;
const identity = process.env.MACOS_SIGNING_IDENTITY?.trim();
const provisioningProfile = process.env.MACOS_PROVISIONING_PROFILE_PATH?.trim();
const entitlements = join(root, "electron", "entitlements.mac.plist");
const skipSigning = process.env.MACOS_SKIP_SIGNING === "1";
const skipNotarization = skipSigning || process.env.MACOS_SKIP_NOTARIZATION === "1";
const publishedAt = process.env.LETAGENTS_DESKTOP_RELEASE_PUBLISHED_AT?.trim() || new Date().toISOString();
const releaseNotes = process.env.LETAGENTS_DESKTOP_RELEASE_NOTES?.trim()
  || releaseNotesFeedText(version, { required: process.env.LETAGENTS_DESKTOP_REQUIRE_RELEASE_NOTES === "1" });
const releaseBaseUrl = normalizeReleaseBaseUrl(
  process.env.LETAGENTS_DESKTOP_RELEASE_BASE_URL?.trim()
    || `https://downloads.letagents.chat/desktop/v${version}/`,
);

if (process.platform !== "darwin") throw new Error("macOS packaging must run on macOS.");
if (!skipSigning && !identity) {
  throw new Error("MACOS_SIGNING_IDENTITY is required (Developer ID Application identity). Use MACOS_SKIP_SIGNING=1 only for local packaging checks.");
}
if (!skipSigning && !identity.startsWith("Developer ID Application:")) {
  throw new Error("MACOS_SIGNING_IDENTITY must be a Developer ID Application identity.");
}
if (!skipSigning && !provisioningProfile) {
  throw new Error("MACOS_PROVISIONING_PROFILE_PATH is required for APNs entitlement signing.");
}
if (!skipSigning && (await readFile(provisioningProfile)).length === 0) {
  throw new Error("The macOS provisioning profile is empty.");
}

function notarizationCredentials() {
  const keychainProfile = process.env.MACOS_NOTARY_KEYCHAIN_PROFILE?.trim();
  if (keychainProfile) return { keychainProfile };
  const appleApiKey = process.env.MACOS_NOTARY_API_KEY?.trim();
  const appleApiKeyId = process.env.MACOS_NOTARY_API_KEY_ID?.trim();
  const appleApiIssuer = process.env.MACOS_NOTARY_API_ISSUER?.trim();
  if (appleApiKey && appleApiKeyId) {
    return {
      appleApiKey,
      appleApiKeyId,
      ...(appleApiIssuer ? { appleApiIssuer } : {}),
    };
  }
  throw new Error(
    "Notarization requires MACOS_NOTARY_KEYCHAIN_PROFILE or MACOS_NOTARY_API_KEY plus MACOS_NOTARY_API_KEY_ID. Set MACOS_SKIP_NOTARIZATION=1 only for a signed local test build.",
  );
}

await stat(packagedApp).catch(() => {
  throw new Error(`The packaged app does not exist at ${packagedApp}. Run npm run package:artifact first.`);
});
await rm(artifactsDirectory, { recursive: true, force: true });
await mkdir(artifactsDirectory, { recursive: true });

if (!skipSigning) {
  await cp(provisioningProfile, join(packagedApp, "Contents", "embedded.provisionprofile"));
  // Signing rewrites a Mach-O file. So the manifest's Mach-O entries (OpenCode)
  // are signed first, with the arguments osx-sign uses for a nested file, and
  // the manifest records those signed bytes. osx-sign then seals the bundle,
  // the manifest included, and leaves the signed entries as they are. The
  // manifest is checked before the notary submission.
  await signMacBundleWithManifest({
    bundle: packagedApp,
    identity,
    entitlements: fileURLToPath(new URL("../entitlements/default.darwin.plist", import.meta.resolve("@electron/osx-sign"))),
    execFile: execFileAsync,
    signBundle: async ({ ignore }) => {
      await sign({
        app: packagedApp,
        identity,
        platform: "darwin",
        type: "distribution",
        hardenedRuntime: true,
        gatekeeperAssess: false,
        provisioningProfile,
        optionsForFile: (filePath) => filePath === packagedApp
          ? { entitlements }
          : {},
        ignore,
      });
    },
  });
}
// The fuses package-artifact.mjs flipped are in the binary that ships.
await assertPackagedElectronFuses({ bundle: packagedApp, platform: "darwin" });

const credentials = skipNotarization ? undefined : notarizationCredentials();
if (credentials) {
  await notarizeWithStapleRecovery({ appPath: packagedApp, ...credentials }, { notarize, execFile: execFileAsync });
  await validateStapledTicket(packagedApp, { execFile: execFileAsync });
  await execFileAsync("spctl", ["--assess", "--type", "execute", "--verbose=2", packagedApp]);
}

// Every manifest entry describes the file in the final app (signed, notarized
// and stapled). The zip and the DMG copy this app.
await assertPackageArtifactManifest({ bundle: packagedApp, platform: "darwin" });

// The update ZIP holds the same bytes for every file that did not change since
// the last release, so the differential update reuses them: one fixed time on
// every entry, and no extended attributes or resource forks (ditto would add
// an AppleDouble entry for each, stamped with the time it runs). The app needs
// neither: its signature and stapled ticket are files in the bundle.
await normalizeBundleTimestamps(packagedApp);
await execFileAsync("ditto", ["-c", "-k", "--norsrc", "--noextattr", "--noqtn", "--noacl", "--keepParent", packagedApp, zip]);
await createDifferentialBlockmap(zip, blockmap);

const dmgSource = join(release, "dmg-source");
await rm(dmgSource, { recursive: true, force: true });
await mkdir(dmgSource, { recursive: true });
await cp(packagedApp, join(dmgSource, "LetAgents.app"), { recursive: true, verbatimSymlinks: true });
await symlink("/Applications", join(dmgSource, "Applications"));
// hdiutil create -format UDZO straight from a folder writes an image about a
// third larger than the same disk compressed by hdiutil convert (390 MB against
// 245 MB for 0.1.143's app; the disks inside are identical). So the folder goes
// into an uncompressed read-only image first, which convert then compresses.
// This runs before the DMG is signed and notarized.
const dmgUncompressed = join(release, "LetAgents-uncompressed.dmg");
await rm(dmgUncompressed, { force: true });
await execFileAsync("hdiutil", [
  "create",
  "-volname", "LetAgents",
  "-srcfolder", dmgSource,
  "-ov",
  "-format", "UDRO",
  dmgUncompressed,
]);
await rm(dmgSource, { recursive: true, force: true });
await execFileAsync("hdiutil", ["convert", dmgUncompressed, "-format", "UDZO", "-ov", "-o", dmg]);
await rm(dmgUncompressed, { force: true });
await execFileAsync("hdiutil", ["verify", dmg]);

if (!skipSigning) {
  await execFileAsync("codesign", ["--sign", identity, "--force", "--timestamp", dmg]);
  await execFileAsync("codesign", ["--verify", "--verbose=2", dmg]);
}

if (credentials) {
  await notarizeWithStapleRecovery({ appPath: dmg, ...credentials }, { notarize, execFile: execFileAsync });
  await validateStapledTicket(dmg, { execFile: execFileAsync });
  await execFileAsync("spctl", [
    "--assess",
    "--type", "open",
    "--context", "context:primary-signature",
    "--verbose=2",
    dmg,
  ]);
}

const artifacts = [
  await describeArtifact("installer", dmg),
  await describeArtifact("update", zip),
  await describeArtifact("blockmap", blockmap),
];
for (const artifact of artifacts) {
  await writeFile(join(artifactsDirectory, `${artifact.name}.sha256`), `${artifact.sha256}  ${artifact.name}\n`);
}
await writeFile(join(artifactsDirectory, metadata.squirrelManifest), `${JSON.stringify(createSquirrelMacReleaseManifest({
  version,
  arch,
  baseUrl: releaseBaseUrl,
  publishedAt,
  notes: releaseNotes,
}), null, 2)}\n`);
const zipArtifact = artifacts.find((artifact) => artifact.kind === "update");
await writeFile(join(artifactsDirectory, metadata.updaterManifest), `${JSON.stringify(createElectronUpdaterMacManifest({
  version,
  arch,
  baseUrl: releaseBaseUrl,
  publishedAt,
  notes: releaseNotes,
  zipArtifact,
}), null, 2)}\n`);
await writeFile(join(artifactsDirectory, metadata.releaseManifest), `${JSON.stringify(createDesktopReleaseManifest({
  version,
  arch,
  baseUrl: releaseBaseUrl,
  publishedAt,
  signed: !skipSigning,
  notarized: !skipNotarization,
  artifacts,
}), null, 2)}\n`);

console.log(JSON.stringify({
  app: packagedApp,
  version,
  platform: process.platform,
  arch,
  signed: !skipSigning,
  notarized: !skipNotarization,
  artifactsDirectory,
  artifacts,
}, null, 2));
