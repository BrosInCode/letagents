import assert from "node:assert/strict";
import { test } from "node:test";

import { createInkScene, isSoftwareWebGlRenderer } from "../../../../shared/ui/ink/ink-scene";
import { catchUpTooSlow } from "../../../../shared/ui/ink/useInkScene";

const frames = (count: number, ms: number) => Array.from({ length: count }, () => ms);

test("a fast GPU keeps the ink through a busy start-up", () => {
  // 38 catch-up frames at 60 fps, plus three 500 ms app tasks (sidebar, first IPC answers),
  // late or at the very start, where the first-load loader meets them. Checked frame by frame.
  for (const gaps of [
    [...frames(18, 16.7), 500, 500, 500, ...frames(17, 16.7)],
    [500, 500, 500, ...frames(35, 16.7)],
    [16.7, 120, 130, 110, 16.7, ...frames(33, 16.7)],
    [500, 500, 500, 500, ...frames(34, 16.7)],
  ]) {
    for (let count = 1; count <= gaps.length; count++) {
      assert.equal(catchUpTooSlow(gaps.slice(0, count)), false, `${gaps.slice(0, 6).join(",")}… at frame ${count}`);
    }
  }
});

test("phones at 30 and 24 fps keep the ink (light mode: 59 frames)", () => {
  assert.equal(catchUpTooSlow(frames(59, 33.3)), false);
  assert.equal(catchUpTooSlow(frames(59, 41.7)), false);
});

test("a device drawing WebGL on its CPU gives up after 5 slow frames", () => {
  assert.equal(catchUpTooSlow(frames(4, 450)), false);
  assert.equal(catchUpTooSlow(frames(5, 450)), true);
  assert.equal(catchUpTooSlow([16, 16, ...frames(6, 450)]), true);
});

test("a device slower than 1 s a frame is still judged", () => {
  assert.equal(catchUpTooSlow(frames(5, 1200)), true);
});

test("a few long gaps (a laptop lid, a long task) are not a slow device", () => {
  assert.equal(catchUpTooSlow([16, 4000, 16, 16, 3000, 16, 16, 1500, 16]), false);
});

// Renderer names as Chromium's WebGL reports them (WEBGL_debug_renderer_info).
const SOFTWARE = [
  // A GitHub Windows runner, or any Windows PC without a usable GPU (WARP).
  "ANGLE (Microsoft, Microsoft Basic Render Driver (0x0000008C) Direct3D11 vs_5_0 ps_5_0, D3D11)",
  "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)",
  "Google SwiftShader",
  "llvmpipe (LLVM 15.0.7, 256 bits)",
  "ANGLE (Mesa, lavapipe (LLVM 17.0.6, 256 bits), Vulkan 1.3.255)",
];
const HARDWARE = [
  "ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)",
  "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 (0x00002786) Direct3D11 vs_5_0 ps_5_0, D3D11)",
  "ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)",
  "ANGLE (Parallels, Parallels Display Adapter (WDDM) Direct3D11 vs_5_0 ps_5_0, D3D11)",
  "WebKit WebGL",
];

test("software WebGL renderers are recognised", () => {
  for (const name of SOFTWARE) assert.equal(isSoftwareWebGlRenderer(name), true, name);
});

test("GPU renderers and unknown names keep the ink", () => {
  for (const name of HARDWARE) assert.equal(isSoftwareWebGlRenderer(name), false, name);
  assert.equal(isSoftwareWebGlRenderer(null), false);
  assert.equal(isSoftwareWebGlRenderer(""), false);
});

function fakeCanvas(renderer: string) {
  let lost = false;
  const gl = {
    RENDERER: 0x1f01,
    getExtension(name: string) {
      if (name === "WEBGL_debug_renderer_info") return { UNMASKED_RENDERER_WEBGL: 0x9246 };
      if (name === "WEBGL_lose_context") return { loseContext: () => { lost = true; } };
      return null;
    },
    getParameter(parameter: number) {
      return parameter === 0x9246 ? renderer : null;
    },
  };
  const canvas = { getContext: (kind: string) => (kind === "webgl2" ? gl : null) } as unknown as HTMLCanvasElement;
  return { canvas, lost: () => lost };
}

test("the scene is not made on software WebGL, and its context is given back", () => {
  const { canvas, lost } = fakeCanvas(SOFTWARE[0]!);
  assert.equal(createInkScene(canvas), null);
  assert.equal(lost(), true);
});

test("a GPU renderer goes on to the half-float check", () => {
  // The fake has no half-float extension, so a GPU name ends at that check: not made, context kept.
  const { canvas, lost } = fakeCanvas(HARDWARE[0]!);
  assert.equal(createInkScene(canvas), null);
  assert.equal(lost(), false);
});
