import { createHash } from "node:crypto";
import { normalizeRoutingHandle, normalizeRoutingSender } from "../../../../shared/routing-aliases.mjs";
import { getLocalStatePath, readLocalStateSnapshot } from "../../local-state/storage.js";
import { heldWorkerConnection } from "../../worker-call-context.js";
import { holdsProcessConnection } from "./process-connection.js";
import { currentSessionScope } from "./session-scope.js";

/** The server reads at most this many proofs from one registration. */
export const MAX_NAME_PROOFS = 8;

/**
 * Proof that this computer had a session: the SHA-256 of the credential it
 * saved for it. The server keeps the same hash, so it can check the proof,
 * and the credential itself never leaves the machine. That matters because
 * a saved session does not record which server issued it.
 */
export interface NameProof {
  session_id: string;
  session_token_sha256: string;
}

function nameKey(name: string): string {
  return normalizeRoutingHandle(name) || normalizeRoutingSender(name);
}

/**
 * Proofs for the sessions this computer registered in `roomId` under one of
 * `displayNames`, which the server may still count as holding that name.
 *
 * An agent without a durable handle is given a new identity by every MCP
 * process it runs in. After a restart the server cannot tell it from another
 * agent that asks for the same name, and gives it another name until the old
 * session is taken for gone, which for an older client is an hour of silence.
 * The saved credential is what shows that the old session was this
 * computer's. The server still refuses a holder that shows that its process
 * is there, so a chat that is running keeps its name.
 *
 * A session this process runs is never offered: it is a chat that is here.
 */
export function collectNameProofs(input: {
  roomId: string;
  displayNames: ReadonlyArray<string | null | undefined>;
  excludeSessionIds?: ReadonlyArray<string | null | undefined>;
}): NameProof[] {
  // A remote session's state is its own, and it has no machine to speak for.
  if (currentSessionScope()) return [];
  const keys = new Set(input.displayNames
    .map((name) => name?.trim() ? nameKey(name.trim()) : "")
    .filter(Boolean));
  const roomId = input.roomId.trim().toLowerCase();
  if (keys.size === 0 || !roomId) return [];
  const excluded = new Set(input.excludeSessionIds?.filter((id): id is string => Boolean(id)) ?? []);
  const statePath = getLocalStatePath();
  return Object.values(readLocalStateSnapshot().state.agent_sessions ?? {})
    .filter((session) => session.session_kind === "worker"
      && !session.ended_at
      && Boolean(session.session_token)
      && !session.session_id.startsWith("local_")
      && session.room_id?.trim().toLowerCase() === roomId
      && !excluded.has(session.session_id)
      && keys.has(nameKey(session.display_name ?? ""))
      && !heldWorkerConnection(statePath, session.session_id)
      && !holdsProcessConnection(session.session_id))
    .sort((left, right) => (right.updated_at ?? "").localeCompare(left.updated_at ?? ""))
    .slice(0, MAX_NAME_PROOFS)
    .map((session) => ({
      session_id: session.session_id,
      session_token_sha256: createHash("sha256").update(session.session_token).digest("hex"),
    }));
}

/**
 * What a chat is told when the room gave it another name than the one it
 * asked for. Without it the chat goes on calling itself by the old name while
 * mentions of that name reach someone else, or no one. A chat that had the
 * given name here already was told when it got it.
 */
export function describeNameChange(input: {
  asked: string | null | undefined;
  given: string;
  /** The name it had here already, if any. */
  previous?: string | null;
  /** The base of a decorated label it asked for, which the room may give back instead. */
  base?: string | null;
}): string | null {
  const asked = input.asked?.trim();
  if (!asked) return null;
  const given = nameKey(input.given);
  if ([asked, input.previous, input.base].some((name) => name?.trim() && nameKey(name.trim()) === given)) return null;
  return `"${asked}" is held by another session in this room, so this chat was registered as "${input.given}". `
    + `Mentions of @${asked} do not reach this chat. Tell the people in the room to write @${input.given}, `
    + `and call yourself ${input.given} from now on.`;
}
