import { AsyncLocalStorage } from "node:async_hooks";
import type { StoredAgentSessionState } from "./local-state/types.js";
import { readLocalStateSnapshot, withLocalStateReadLock, type LocalStateSnapshot } from "./local-state/storage.js";
import { isMcpWorkerId } from "../shared/mcp-worker.js";
import { currentSessionScope } from "./server/runtime/session-scope.js";
import { noteLocalWakeWorkerSession } from "./server/runtime/local-wake/call-context.js";

const calls = new AsyncLocalStorage<StoredAgentSessionState>();
const connections = new Map<string, StoredAgentSessionState>();

export function withWorkerCall<T>(session: StoredAgentSessionState, callback: () => T): T {
  // A stdio call that runs as this chat's own worker: local wake may set the chat's mention rule for it.
  noteLocalWakeWorkerSession(session.session_id);
  return calls.run(session, callback);
}

export function currentWorkerCall(): StoredAgentSessionState | undefined {
  return calls.getStore();
}

function checkConnection(snapshot: LocalStateSnapshot, session: StoredAgentSessionState, allowEnded: boolean): void {
  const current = snapshot.state.agent_sessions?.[session.session_id];
  if (!snapshot.complete || !current || current.session_token !== session.session_token
    || (!allowEnded && current.ended_at)
    || snapshot.state.mcp_workers?.[session.agent_instance_id!]?.rooms[session.room_id]?.pending) {
    throw new Error("This worker connection was replaced or disconnected. Reconnect explicitly with its worker_id.");
  }
}

export function assertWorkerConnection(session = currentWorkerCall(), allowEnded = false): void {
  if (session && isMcpWorkerId(session.agent_instance_id)) checkConnection(readLocalStateSnapshot(), session, allowEnded);
}

export function withWorkerStateFence<T>(callback: () => T): T {
  const session = currentWorkerCall();
  if (!session || !isMcpWorkerId(session.agent_instance_id)) return callback();
  return withLocalStateReadLock((snapshot) => {
    checkConnection(snapshot, session, false);
    return callback();
  });
}

export function pinWorkerConnection(statePath: string, session: StoredAgentSessionState): void {
  const scope = currentSessionScope();
  if (scope) {
    // A remote session is the holder; it keeps its connections in saved state.
    scope.state.pinnedConnections[session.session_id] = structuredClone(session);
    scope.dirty = true;
    return;
  }
  connections.set(`${statePath}\n${session.session_id}`, structuredClone(session));
}

/** The connection this process (or remote session) registered for a session, if it did. */
export function heldWorkerConnection(statePath: string, sessionId: string): StoredAgentSessionState | null {
  const scope = currentSessionScope();
  if (scope) return scope.state.pinnedConnections[sessionId] ?? null;
  return connections.get(`${statePath}\n${sessionId}`) ?? null;
}

export function pinnedWorkerConnection(statePath: string, sessionId: string): StoredAgentSessionState | null {
  const call = currentWorkerCall();
  return call?.session_id === sessionId ? call : heldWorkerConnection(statePath, sessionId);
}
