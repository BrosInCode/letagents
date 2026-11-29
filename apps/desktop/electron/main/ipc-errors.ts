import type { IpcMain, IpcMainInvokeEvent } from "electron";

import {
  desktopIpcErrorCodeForStatus,
  formatDesktopIpcError,
  type DesktopIpcErrorCode,
  type DesktopIpcErrorInfo,
} from "../ipc-error.js";
import { WEBVIEW_IPC_CHANNELS } from "./ipc-sender-guard.js";

const STATUS_MESSAGES: Record<DesktopIpcErrorCode, string> = {
  invalid: "LetAgents could not accept that request.",
  unauthorized: "Your sign-in has expired. Sign in again.",
  forbidden: "Your account cannot do this here.",
  not_found: "That item no longer exists.",
  conflict: "That cannot be done right now. Refresh and try again.",
  rate_limited: "Too many requests. Wait a moment and try again.",
  server: "The LetAgents server had a problem. Try again in a moment.",
  network: "LetAgents could not connect. Check your internet connection and try again.",
  timeout: "The LetAgents server did not answer in time. Try again.",
  failed: "Something went wrong. Try again.",
};
/** A server `error` that is a machine code ("session_not_found"), not a sentence. */
const BARE_CODE = /^[a-z][a-z0-9_]*$/;

type ApiFailure = Error & {
  status: number;
  payload?: { error?: unknown; code?: unknown; message?: unknown } | null;
};

function isApiFailure(error: unknown): error is ApiFailure {
  return error instanceof Error && error.name === "DesktopApiError"
    && typeof (error as { status?: unknown }).status === "number";
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Undici's "fetch failed": the request never reached a server. */
function isNetworkFailure(error: unknown): boolean {
  return error instanceof TypeError && error.message === "fetch failed";
}

/** What main reports to the window for an error a listener threw. */
export function describeDesktopIpcFailure(error: unknown): DesktopIpcErrorInfo {
  if (isApiFailure(error)) {
    const code = desktopIpcErrorCodeForStatus(error.status);
    const serverMessage = text(error.payload?.message);
    const serverError = text(error.payload?.error);
    const serverCode = text(error.payload?.code);
    const errorIsCode = BARE_CODE.test(serverError);
    return {
      code,
      status: error.status,
      reason: serverCode || (errorIsCode ? serverError : "") || null,
      message: serverMessage || (errorIsCode ? "" : serverError) || STATUS_MESSAGES[code],
    };
  }
  if (error instanceof Error && error.name === "DesktopApiTimeoutError") {
    return { code: "timeout", status: null, reason: null, message: STATUS_MESSAGES.timeout };
  }
  // `AbortSignal.timeout` on a request that is not a LetAgents API call.
  if (error instanceof Error && error.name === "TimeoutError") {
    return { code: "timeout", status: null, reason: null, message: "The request did not finish in time. Try again." };
  }
  if (isNetworkFailure(error)) {
    return { code: "network", status: null, reason: null, message: STATUS_MESSAGES.network };
  }
  const message = error instanceof Error ? error.message.trim() : text(error);
  return { code: "failed", status: null, reason: null, message: message || STATUS_MESSAGES.failed };
}

/**
 * What a listener's failure becomes on its way to the window. Electron sends
 * the window `String(error)` and logs the error itself, so the string form is
 * the fixed header from `formatDesktopIpcError` and `cause` keeps the original
 * error (and its stack) in main's log.
 */
export class DesktopIpcFailure extends Error {
  readonly info: DesktopIpcErrorInfo;

  constructor(info: DesktopIpcErrorInfo, cause: unknown) {
    super(info.message, { cause });
    this.name = "DesktopIpcFailure";
    this.info = info;
  }

  override toString(): string {
    return formatDesktopIpcError(this.info);
  }
}

export function toDesktopIpcFailure(error: unknown): DesktopIpcFailure {
  return error instanceof DesktopIpcFailure ? error : new DesktopIpcFailure(describeDesktopIpcFailure(error), error);
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null)?.then === "function";
}

/**
 * The IPC main every registrar gets: the same handlers, except that whatever
 * an invoke listener throws or rejects with reaches the window in the one
 * shape `toDesktopIpcError` reads. `page:call` keeps its own error contract
 * with room pages.
 */
export function reportDesktopIpcFailures(target: IpcMain): IpcMain {
  type InvokeListener = (event: IpcMainInvokeEvent, ...args: any[]) => unknown;
  const report = (channel: string, listener: InvokeListener): InvokeListener => {
    if (WEBVIEW_IPC_CHANNELS.has(channel)) return listener;
    return (event, ...args) => {
      // DEBUG BRANCH ONLY: time every IPC call in the smoke check.
      const debug = process.env.LETAGENTS_DESKTOP_SMOKE_DEBUG === "1";
      const startedAt = Date.now();
      if (debug) console.log(`LETAGENTS_DESKTOP_IPC start ${channel}`);
      const done = (outcome: string) => { if (debug) console.log(`LETAGENTS_DESKTOP_IPC end ${channel} ${outcome} ${Date.now() - startedAt}ms`); };
      let result: unknown;
      try {
        result = listener(event, ...args);
      } catch (error) {
        done("throw");
        throw toDesktopIpcFailure(error);
      }
      if (!isPromiseLike(result)) { done("sync"); return result; }
      return Promise.resolve(result).then((value) => { done("ok"); return value; }, (error: unknown) => {
        done("err");
        throw toDesktopIpcFailure(error);
      });
    };
  };
  const reporting: Partial<IpcMain> = {
    handle: (channel, listener) => target.handle(channel, report(channel, listener)),
    handleOnce: (channel, listener) => target.handleOnce(channel, report(channel, listener)),
  };
  return new Proxy(target, {
    get(object, property) {
      if (typeof property === "string" && Object.hasOwn(reporting, property)) return reporting[property as keyof IpcMain];
      const value = Reflect.get(object, property, object);
      return typeof value === "function" ? value.bind(object) : value;
    },
  });
}
