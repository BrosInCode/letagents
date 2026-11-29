import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { DesktopIpcError } from "../../electron/ipc-error";
import { desktopIpc, getRoomBridge } from "../src/ipc";
import { errorTextForMatching, safeUserVisibleErrorDetail } from "../src/domain/user-visible-error";

const REFUSAL = "Error invoking remote method 'desktop:room:delete-content': DesktopIpcError[conflict;409]: Cancel the task before deleting it.";

test("the IPC client rejects with a DesktopIpcError that carries a clean message", async () => {
  const originalWindow = globalThis.window;
  globalThis.window = { letagentsDesktop: { room: {
    deleteContent: () => Promise.reject(new Error(REFUSAL)),
    getStatus: () => Promise.resolve("ok"),
  } } } as unknown as typeof globalThis.window;
  try {
    for (const call of [
      () => desktopIpc.room.deleteContent("room", { kind: "task", id: "task_1" }),
      () => getRoomBridge()!.deleteContent!("room", { kind: "task", id: "task_1" }),
    ]) {
      const error = await call().then(() => null, (cause: unknown) => cause);
      assert.ok(error instanceof DesktopIpcError);
      assert.equal(error.message, "Cancel the task before deleting it.");
      assert.equal(error.code, "conflict");
      assert.equal(error.status, 409);
    }
    assert.equal(await (desktopIpc.room as unknown as { getStatus(): Promise<string> }).getStatus(), "ok");
  } finally {
    globalThis.window = originalWindow;
  }
});

test("text helpers drop the transport prefix and the header", () => {
  assert.equal(safeUserVisibleErrorDetail(new Error(REFUSAL), "Fallback."), "Cancel the task before deleting it.");
  assert.equal(safeUserVisibleErrorDetail(REFUSAL, "Fallback."), "Cancel the task before deleting it.");
  assert.equal(errorTextForMatching(new Error(REFUSAL)), "Cancel the task before deleting it.");
  assert.equal(errorTextForMatching({ not: "an error" }), "");
});

/**
 * Showing `error.message` directly puts transport noise and secrets in front
 * of people. Screens use `safeUserVisibleErrorDetail` to show an error and
 * `errorTextForMatching` to match one.
 */
test("renderer code shows errors only through the shared helpers", () => {
  const src = fileURLToPath(new URL("../src", import.meta.url));
  const helper = join(src, "domain", "user-visible-error.ts");
  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { walk(path); continue; }
      if (!/\.(ts|vue)$/.test(name) || path === helper) continue;
      readFileSync(path, "utf8").split("\n").forEach((line, index) => {
        if (/instanceof Error\s*\?\s*[\w.]+\.message\b/.test(line) || /invoking remote method '/.test(line)) {
          offenders.push(`${relative(src, path)}:${index + 1}`);
        }
      });
    }
  };
  walk(src);
  assert.deepEqual(offenders, [], "Use safeUserVisibleErrorDetail (display) or errorTextForMatching (matching).");
});
