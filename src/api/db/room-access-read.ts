import { eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { db } from "./client.js";
import { toGitRoomBinding, toProject } from "./mappers.js";
import { room_git_bindings, rooms } from "./schema.js";
import type { GitRoomBinding, Project } from "./types.js";

/** What the access decision of one account on one room reads from the database. */
export interface RoomAccessFacts {
  accountId: string;
  /** The room, or the parent of a focus room: the room `memberRole` is about. */
  accessRoomId: string;
  /** The same answer as getRoomMemberRole on the access room. */
  memberRole: "admin" | "member" | null;
  /** The bindings of the room and of its access room, by room id. */
  bindings: ReadonlyMap<string, GitRoomBinding>;
}

const accessBindings = alias(room_git_bindings, "access_room_git_bindings");

const accessRoomId = sql`COALESCE(${rooms.parent_room_id}, ${rooms.id})`;
const accountParam = sql.placeholder("accountId");

// Nearly every room request runs this, so Drizzle builds the SQL text once.
// The empty name keeps it an unnamed statement: PostgreSQL stores nothing.
const roomWithAccessFacts = db
  .select({
    room: rooms,
    deleted: sql<boolean>`EXISTS (SELECT 1 FROM deleted_rooms WHERE room_id = ${rooms.id})`,
    binding: room_git_bindings,
    accessBinding: accessBindings,
    admin: sql<boolean>`EXISTS (SELECT 1 FROM project_admins pa WHERE pa.project_id = ${accessRoomId} AND pa.account_id = ${accountParam})`,
    member: sql<boolean>`EXISTS (SELECT 1 FROM room_members rm WHERE rm.room_id = ${accessRoomId} AND rm.account_id = ${accountParam})`,
  })
  .from(rooms)
  .leftJoin(room_git_bindings, eq(room_git_bindings.room_id, rooms.id))
  .leftJoin(accessBindings, eq(accessBindings.room_id, rooms.parent_room_id))
  .where(eq(rooms.id, sql.placeholder("id")))
  .limit(1)
  .prepare("");

/**
 * getRoomWithTombstoneByExactId, plus what getGitRoomBindingForRoom and
 * getRoomMemberRole answer for this account, in one statement.
 */
export async function getRoomWithAccessFactsByExactId(
  id: string,
  accountId: string,
): Promise<{ project: Project; deleted: boolean; access: RoomAccessFacts } | undefined> {
  const [row] = await roomWithAccessFacts.execute({ id, accountId });
  if (!row) return undefined;

  const bindings = new Map<string, GitRoomBinding>();
  for (const binding of [row.binding, row.accessBinding]) {
    if (binding) bindings.set(binding.room_id, toGitRoomBinding(binding));
  }
  return {
    project: toProject(row.room),
    deleted: row.deleted === true,
    access: {
      accountId,
      accessRoomId: row.room.parent_room_id ?? row.room.id,
      memberRole: row.admin === true ? "admin" : row.member === true ? "member" : null,
      bindings,
    },
  };
}
