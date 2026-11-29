import assert from "node:assert/strict";
import test from "node:test";
import type { IpcMain, IpcMainInvokeEvent } from "electron";

import { DesktopIpcError, toDesktopIpcError } from "../ipc-error.js";
import { describeDesktopIpcFailure, reportDesktopIpcFailures } from "../main/ipc-errors.js";

/** Mirrors `DesktopApiError` in main/auth.ts without loading Electron. */
class DesktopApiError extends Error {
  constructor(readonly status: number, readonly payload: Record<string, unknown> | null) {
    super(String(payload?.message || payload?.error || `API request failed: ${status}`));
    this.name = "DesktopApiError";
  }
}

type Listener = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

function fakeIpcMain() {
  const handlers = new Map<string, Listener>();
  const target = {
    handle(channel: string, listener: Listener) { handlers.set(channel, listener); },
    handleOnce(channel: string, listener: Listener) { handlers.set(channel, listener); },
    removeHandler(channel: string) { handlers.delete(channel); },
  } as unknown as IpcMain;
  return { target, handlers };
}

/**
 * What the window receives, as Electron builds it: main sends
 * `error.toString()` and the window's `ipcRenderer.invoke` rejects with
 * "Error invoking remote method '<channel>': <that string>".
 */
async function invokeLikeElectron(handlers: Map<string, Listener>, channel: string, ...args: unknown[]): Promise<unknown> {
  try {
    return await handlers.get(channel)!({} as IpcMainInvokeEvent, ...args);
  } catch (error) {
    throw new Error(`Error invoking remote method '${channel}': ${String(error)}`);
  }
}

test("a server refusal reaches the window as its own sentence with kind and status", async () => {
  const { target, handlers } = fakeIpcMain();
  const ipc = reportDesktopIpcFailures(target);
  ipc.handle("desktop:room:delete-content", async () => {
    throw new DesktopApiError(409, { error: "Cancel the task before deleting it." });
  });

  const rejection = await invokeLikeElectron(handlers, "desktop:room:delete-content").catch(error => error);
  assert.match(String((rejection as Error).message), /^Error invoking remote method 'desktop:room:delete-content': DesktopIpcError\[conflict;409\]: /);

  const error = toDesktopIpcError(rejection);
  assert.ok(error instanceof DesktopIpcError);
  assert.equal(error.message, "Cancel the task before deleting it.");
  assert.equal(error.code, "conflict");
  assert.equal(error.status, 409);
  assert.equal(error.channel, "desktop:room:delete-content");
});

test("sync throws are reported too, and results pass through unchanged", async () => {
  const { target, handlers } = fakeIpcMain();
  const ipc = reportDesktopIpcFailures(target);
  ipc.handle("desktop:app:sync-throw", () => { throw new Error("Choose a folder first."); });
  ipc.handle("desktop:app:value", () => ({ ok: true }));
  ipc.handle("desktop:app:async-value", async () => 42);

  const error = toDesktopIpcError(await invokeLikeElectron(handlers, "desktop:app:sync-throw").catch(e => e));
  assert.ok(error instanceof DesktopIpcError);
  assert.equal(error.message, "Choose a folder first.");
  assert.equal(error.code, "failed");
  assert.equal(error.status, null);
  assert.deepEqual(await invokeLikeElectron(handlers, "desktop:app:value"), { ok: true });
  assert.equal(await invokeLikeElectron(handlers, "desktop:app:async-value"), 42);
});

test("page:call keeps its own error contract with room pages", async () => {
  const { target, handlers } = fakeIpcMain();
  const ipc = reportDesktopIpcFailures(target);
  const original = new Error("Page refused.");
  ipc.handle("page:call", () => { throw original; });
  assert.throws(() => handlers.get("page:call")!({} as IpcMainInvokeEvent), error => error === original);
});

test("each failure kind gets a plain sentence", () => {
  assert.deepEqual(describeDesktopIpcFailure(new DesktopApiError(404, { error: "Task not found." })), {
    code: "not_found", status: 404, reason: null, message: "Task not found.",
  });
  // A machine code alone is kept as the reason, not shown as the message.
  assert.deepEqual(describeDesktopIpcFailure(new DesktopApiError(401, { error: "auth_required" })), {
    code: "unauthorized", status: 401, reason: "auth_required", message: "Your sign-in has expired. Sign in again.",
  });
  assert.deepEqual(describeDesktopIpcFailure(new DesktopApiError(409, { error: "Requesting changes can only update task status.", code: "coordination_review_decision_only" })), {
    code: "conflict", status: 409, reason: "coordination_review_decision_only", message: "Requesting changes can only update task status.",
  });
  assert.deepEqual(describeDesktopIpcFailure(new DesktopApiError(503, null)), {
    code: "server", status: 503, reason: null, message: "The LetAgents server had a problem. Try again in a moment.",
  });
  const timeout = new Error("LetAgents API request to /rooms/x timed out after 15000 ms.");
  timeout.name = "DesktopApiTimeoutError";
  assert.equal(describeDesktopIpcFailure(timeout).code, "timeout");
  assert.doesNotMatch(describeDesktopIpcFailure(timeout).message, /\/rooms\//);
  const localTimeout = new Error("The operation was aborted due to timeout");
  localTimeout.name = "TimeoutError";
  assert.deepEqual(describeDesktopIpcFailure(localTimeout), {
    code: "timeout", status: null, reason: null, message: "The request did not finish in time. Try again.",
  });
  assert.equal(describeDesktopIpcFailure(new TypeError("fetch failed")).code, "network");
  assert.deepEqual(describeDesktopIpcFailure("plain text"), { code: "failed", status: null, reason: null, message: "plain text" });
  assert.equal(describeDesktopIpcFailure(undefined).message, "Something went wrong. Try again.");
});

test("a rejection without a header still loses Electron's prefix", () => {
  const error = toDesktopIpcError(new Error("Error invoking remote method 'desktop:x': Error: Restart LetAgents Desktop."));
  assert.ok(error instanceof DesktopIpcError);
  assert.equal(error.message, "Restart LetAgents Desktop.");
  assert.equal(error.code, "failed");

  const local = new Error("A bug in the window");
  assert.equal(toDesktopIpcError(local), local);
});
