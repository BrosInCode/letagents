/**
 * What one stdio tool call carries for local wake: the call's `_meta` (Codex
 * and Antigravity name the chat there), and the worker session the call ran
 * as when it named its worker by worker_id. A leaf module, so the worker call
 * context can note the session without importing local wake.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface LocalWakeCallContext {
  meta: unknown;
  /** Set when the call ran as this chat's own worker (worker_id, or a legacy session of a worker handle). */
  workerSessionId?: string;
}

export const localWakeCallContext = new AsyncLocalStorage<LocalWakeCallContext>();

/** The call runs as this worker session; a no-op outside a stdio tool call. */
export function noteLocalWakeWorkerSession(sessionId: string): void {
  const store = localWakeCallContext.getStore();
  if (store) store.workerSessionId = sessionId;
}
