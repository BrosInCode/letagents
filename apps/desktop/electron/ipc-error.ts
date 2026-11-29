/**
 * The one shape a failed desktop IPC call has in the app window.
 *
 * Electron gives the window only `String(error)` from an `ipcMain.handle`
 * listener, behind "Error invoking remote method '<channel>': ". The status,
 * the server's reason and the error class are lost on the way. So main throws
 * a `DesktopIpcFailure`, whose string form puts the kind, status and reason in
 * a fixed header before the message, and the window's IPC client reads that
 * string back into a `DesktopIpcError` whose `message` is only the sentence
 * for the person.
 *
 * This module has no Electron or Node imports: main and the window share it.
 */

export type DesktopIpcErrorCode =
  /** The request was refused as malformed (HTTP 400, 422). */
  | "invalid"
  /** Sign-in is missing or expired (HTTP 401). */
  | "unauthorized"
  /** The account may not do this (HTTP 403). */
  | "forbidden"
  /** The thing is gone or never existed (HTTP 404, 410). */
  | "not_found"
  /** The current state does not allow it yet (HTTP 409, 412). */
  | "conflict"
  /** Too many requests (HTTP 429). */
  | "rate_limited"
  /** The server failed (HTTP 5xx). */
  | "server"
  /** LetAgents could not reach the server. */
  | "network"
  /** The server did not answer in time. */
  | "timeout"
  /** Anything else main reported. */
  | "failed";

export interface DesktopIpcErrorInfo {
  code: DesktopIpcErrorCode;
  /** The HTTP status when the failure came from the LetAgents API. */
  status: number | null;
  /** The server's machine-readable reason (its `code` field), when it gave one. */
  reason: string | null;
  /** One sentence for the person, without transport or class prefixes. */
  message: string;
}

const CODES: ReadonlySet<string> = new Set<DesktopIpcErrorCode>([
  "invalid", "unauthorized", "forbidden", "not_found", "conflict",
  "rate_limited", "server", "network", "timeout", "failed",
]);
const ELECTRON_INVOKE_PREFIX = /^Error invoking remote method '([^']*)':\s*/;
const HEADER = /^DesktopIpcError\[([a-z_]+)(?:;(\d{3})?)?(?:;([A-Za-z0-9_.:-]{1,80}))?\]:[ \t]?/;
const REASON = /^[A-Za-z0-9_.:-]{1,80}$/;
/** "Error: ", "TypeError: ", "DesktopApiError: " and the like, as `String(error)` writes them. */
const ERROR_CLASS_PREFIX = /^(?:(?:[A-Z][A-Za-z]*)?Error:\s*)+/;

export function desktopIpcErrorCodeForStatus(status: number): DesktopIpcErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404 || status === 410) return "not_found";
  if (status === 409 || status === 412) return "conflict";
  if (status === 429) return "rate_limited";
  if (status === 408 || status === 504) return "timeout";
  if (status >= 500) return "server";
  return "invalid";
}

/** The string main sends for a failure: a fixed header, then the message. */
export function formatDesktopIpcError(info: DesktopIpcErrorInfo): string {
  const status = info.status !== null && info.status >= 100 && info.status <= 999 ? String(info.status) : "";
  const reason = info.reason && REASON.test(info.reason) ? info.reason : "";
  const fields = reason ? `;${status};${reason}` : status ? `;${status}` : "";
  return `DesktopIpcError[${info.code}${fields}]: ${info.message}`;
}

/**
 * Reads a failure string from main. `null` when the text has no header: a
 * listener outside the IPC hub, or a value that never crossed IPC.
 */
export function parseDesktopIpcError(text: string): (DesktopIpcErrorInfo & { channel: string | null }) | null {
  const invoke = ELECTRON_INVOKE_PREFIX.exec(text);
  const rest = invoke ? text.slice(invoke[0].length) : text;
  const header = HEADER.exec(rest);
  if (!header || !CODES.has(header[1])) return null;
  return {
    channel: invoke?.[1] || null,
    code: header[1] as DesktopIpcErrorCode,
    status: header[2] ? Number(header[2]) : null,
    reason: header[3] || null,
    message: rest.slice(header[0].length).trim(),
  };
}

/**
 * The message alone: no Electron transport prefix, no header, no error class
 * name. Use it on any text that may have come through IPC.
 */
export function desktopIpcErrorText(text: string): string {
  const parsed = parseDesktopIpcError(text);
  if (parsed) return parsed.message;
  return text.replace(ELECTRON_INVOKE_PREFIX, "").replace(ERROR_CLASS_PREFIX, "").trim();
}

/** What a desktop IPC call rejects with in the window. */
export class DesktopIpcError extends Error {
  readonly code: DesktopIpcErrorCode;
  readonly status: number | null;
  readonly reason: string | null;
  readonly channel: string | null;

  constructor(info: DesktopIpcErrorInfo & { channel?: string | null }, options?: { cause?: unknown }) {
    super(info.message);
    // Set by hand: the web build compiles this file with an ES2020 library.
    if (options && "cause" in options) Object.defineProperty(this, "cause", { value: options.cause, configurable: true, writable: true });
    this.name = "DesktopIpcError";
    this.code = info.code;
    this.status = info.status;
    this.reason = info.reason;
    this.channel = info.channel ?? null;
  }
}

export function isDesktopIpcError(error: unknown): error is DesktopIpcError {
  return error instanceof DesktopIpcError;
}

/**
 * Turns a rejection from the preload bridge into a `DesktopIpcError`. Other
 * values (a bug in the window, a value that never crossed IPC) come back as
 * they are.
 */
export function toDesktopIpcError(error: unknown): unknown {
  if (error instanceof DesktopIpcError || !(error instanceof Error)) return error;
  const parsed = parseDesktopIpcError(error.message);
  if (parsed) return new DesktopIpcError(parsed, { cause: error });
  const invoke = ELECTRON_INVOKE_PREFIX.exec(error.message);
  if (!invoke) return error;
  return new DesktopIpcError({
    channel: invoke[1] || null,
    code: "failed",
    status: null,
    reason: null,
    message: desktopIpcErrorText(error.message),
  }, { cause: error });
}
