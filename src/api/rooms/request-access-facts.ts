import type { RoomAccessFacts } from "../db/room-access-read.js";
import type { Project } from "../db/types.js";

/**
 * The access facts read together with a request's room. They belong to one
 * request and serve one entry check: taking them removes them, so a later
 * check of the same request (a live stream's recheck) reads the database again.
 */
const factsByRequest = new WeakMap<object, { project: Project; facts: RoomAccessFacts }>();

export function rememberRoomAccessFacts(req: object, project: Project, facts: RoomAccessFacts): void {
  factsByRequest.set(req, { project, facts });
}

/** The facts for exactly this room object and account, once; undefined means "read the database". */
export function takeRoomAccessFacts(
  req: object,
  project: Project,
  accountId: string | null | undefined,
): RoomAccessFacts | undefined {
  const held = factsByRequest.get(req);
  factsByRequest.delete(req);
  return held && held.project === project && held.facts.accountId === accountId ? held.facts : undefined;
}
