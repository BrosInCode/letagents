// The seal of letagents-daemon-pipe.node: the digest of its source and of
// each build, with the compiler and SDK that made it. The app reads the same
// file (shared/letagents-daemon-pipe.seal.json) at run time and loads only
// the sealed bytes. Pure, so the packaging tests check it on any platform.
import { createHash } from "node:crypto";

export const DAEMON_PIPE_SEAL_FILE = "shared/letagents-daemon-pipe.seal.json";

/** sha256 of the source with LF line endings, whatever the checkout wrote. */
export function sourceDigest(bytes) {
  return createHash("sha256").update(Buffer.from(bytes).toString("utf8").replace(/\r\n/g, "\n")).digest("hex");
}

/**
 * The compiler's own version from the banner cl.exe prints ("... Compiler
 * Version 19.52.37032 for x64"; the words are localized, the number is not),
 * or "unknown". VCToolsVersion names only the toolset folder: a Visual Studio
 * servicing update replaces the compiler in it and keeps that name.
 */
export function compilerVersionFromBanner(text) {
  return /(?<![\d.])(19\.\d+\.\d+(?:\.\d+)?)(?![\d.])/.exec(text ?? "")?.[1].replace(/^(\d+\.\d+\.\d+)\.0$/, "$1") ?? "unknown";
}

/**
 * Compare one build with the seal. `builds.<arch>` is one build or a list of
 * builds, one for each toolset (vcToolsVersion), compiler (compilerVersion)
 * and SDK that is sealed: GitHub rolls a new runner image out over days, so
 * CI and the release may run on either the old or the new compiler. An error
 * when a sealed toolset and SDK made bytes that are not sealed for exactly
 * this compiler (or the source no longer matches the seal); a warning with
 * the values to add when no sealed build used this toolset and SDK.
 */
export function checkDaemonPipeSeal(seal, build) {
  if (build.sourceSha256 !== seal.sourceSha256) {
    return { level: "error", message: `The source digest ${build.sourceSha256} is not the sealed ${seal.sourceSha256}.` };
  }
  const entry = seal.builds?.[build.arch];
  const sealed = (Array.isArray(entry) ? entry : [entry]).filter(Boolean);
  const reseal = `Add to builds.${build.arch} in ${DAEMON_PIPE_SEAL_FILE}: `
    + JSON.stringify({
      sha256: build.sha256, vcToolsVersion: build.vcToolsVersion, compilerVersion: build.compilerVersion, windowsSdkVersion: build.windowsSdkVersion,
    }) + ".";
  if (sealed.length === 0) return { level: "warning", message: `No sealed ${build.arch} build. ${reseal}` };
  const sameTools = sealed.filter((each) => each.vcToolsVersion === build.vcToolsVersion && each.windowsSdkVersion === build.windowsSdkVersion);
  if (sameTools.length === 0) {
    return {
      level: "warning",
      message: `This build used MSVC ${build.vcToolsVersion} and SDK ${build.windowsSdkVersion}; the seal names `
        + sealed.map((each) => `MSVC ${each.vcToolsVersion} and SDK ${each.windowsSdkVersion}`).join(", ") + `. ${reseal}`,
    };
  }
  const sameCompiler = sameTools.filter((each) => each.compilerVersion === build.compilerVersion);
  if (sameCompiler.length === 0) {
    return {
      level: "error",
      message: `MSVC ${build.vcToolsVersion} and SDK ${build.windowsSdkVersion} are sealed for compiler `
        + `${sameTools.map((each) => each.compilerVersion).join(" and ")}, not for this compiler ${build.compilerVersion}, which built ${build.sha256}. `
        + `A Visual Studio update can replace the compiler and keep the MSVC version: find out why it changed before sealing it. ${reseal}`,
    };
  }
  if (!sameCompiler.some((each) => each.sha256 === build.sha256)) {
    return {
      level: "error",
      message: `The same MSVC ${build.vcToolsVersion}, compiler ${build.compilerVersion} and SDK ${build.windowsSdkVersion} built ${build.sha256}, `
        + `not the sealed ${sameCompiler.map((each) => each.sha256).join(" or ")}. The build is not reproducible or the seal is wrong.`,
    };
  }
  return { level: "ok", message: `letagents-daemon-pipe.node (${build.arch}) matches its seal ${build.sha256}.` };
}
