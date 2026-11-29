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
  }, connectors: { rules: {
    save: () => Promise.reject(new Error("Error invoking remote method 'desktop:connectors:rules:create': DesktopIpcError[invalid;400]: A rule needs a name.")),
  } } } } as unknown as typeof globalThis.window;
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
    // A nested group of calls is wrapped too.
    const rules = (desktopIpc as unknown as { connectors: { rules: { save(): Promise<void> } } }).connectors.rules;
    const nested = await rules.save().then(() => null, (cause: unknown) => cause);
    assert.ok(nested instanceof DesktopIpcError);
    assert.equal(nested.message, "A rule needs a name.");
    assert.equal(nested.code, "invalid");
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
const BANNED = [
  // `x instanceof Error ? x.message : …`, also split over lines or with `&& x.message`.
  /instanceof Error\s*(?:&&\s*[\w.]+\.message\s*)?\?\s*[\w.]+\.message\b/g,
  // "DesktopIpcError: …" or "Error: Error invoking remote method …" on screen.
  /String\((?:error|cause|err|caught|reason)\)/g,
  // A private copy of Electron's transport prefix.
  /invoking remote method '/g,
];

test("renderer code shows errors only through the shared helpers", () => {
  const src = fileURLToPath(new URL("../src", import.meta.url));
  const helper = join(src, "domain", "user-visible-error.ts");
  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { walk(path); continue; }
      if (!/\.(ts|vue)$/.test(name) || path === helper) continue;
      const text = readFileSync(path, "utf8");
      for (const pattern of BANNED) {
        for (const match of text.matchAll(pattern)) {
          offenders.push(`${relative(src, path)}:${text.slice(0, match.index).split("\n").length}`);
        }
      }
    }
  };
  walk(src);
  assert.deepEqual(offenders, [], "Use safeUserVisibleErrorDetail (display) or errorTextForMatching (matching).");
});
