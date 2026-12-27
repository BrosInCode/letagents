import { desktopIpcErrorText } from "../../../electron/ipc-error.js";

const AUTHORIZATION_HEADER = /\bauthorization\s*([:=])\s*(?:"[^"]*"|'[^']*'|(?:bearer\s+)?[^\s,;]+)/gi;
const BEARER_CREDENTIAL = /\bbearer\s+[A-Za-z0-9._~+/=-]+/gi;
const AUTH_SCHEME_CREDENTIAL = /\b(bearer|basic)\s+[A-Za-z0-9._~+/-]{8,}={0,2}/gi;
const NAMED_CREDENTIAL = /\b((?:[A-Za-z][A-Za-z0-9_-]*[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password))\s*([:=]|\s+)\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
const PROVIDER_KEY = /\b(?:sk|pk)-(?:proj-)?[A-Za-z0-9_-]{6,}\b/g;
const KNOWN_SECRET = /\b(?:las(?:b|hg)_[A-Za-z0-9_-]{20,}|github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})\b/gi;
const URL_USERINFO = /\b(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi;
const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;
// eslint-disable-next-line no-control-regex
const C0_C1_CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * The error's own text without transport prefixes, for matching against known
 * messages. Not for display: show `safeUserVisibleErrorDetail` instead.
 */
export function errorTextForMatching(error: unknown): string {
  if (error instanceof Error) return desktopIpcErrorText(error.message);
  return typeof error === "string" ? desktopIpcErrorText(error) : "";
}

/** Project an arbitrary provider/daemon error into bounded, credential-safe UI copy. */
export function safeUserVisibleErrorDetail(error: unknown, fallback: string): string {
  const raw = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : "";
  const detail = desktopIpcErrorText(raw
    .replace(DEFAULT_IGNORABLE, "")
    .replace(C0_C1_CONTROL, " ")
    .trim())
    .replace(AUTHORIZATION_HEADER, (_match, separator: string) => `Authorization${separator}[redacted]`)
    .replace(AUTH_SCHEME_CREDENTIAL, (_match, scheme: string) => `${scheme} [redacted]`)
    .replace(BEARER_CREDENTIAL, "Bearer [redacted]")
    .replace(NAMED_CREDENTIAL, (_match, label: string, separator: string) => `${label}${separator}[redacted]`)
    .replace(PROVIDER_KEY, "[redacted]")
    .replace(KNOWN_SECRET, "[redacted]")
    .replace(URL_USERINFO, "$1[redacted]@")
    .replace(/\s+/g, " ")
    .trim();
  if (!detail) return fallback;
  return detail.length > 800 ? `${detail.slice(0, 797)}...` : detail;
}
