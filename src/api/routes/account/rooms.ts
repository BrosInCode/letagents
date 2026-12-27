import { ContentDeletionError } from "../../db/content-deletion.js";
import { drainAttachmentDeletions } from "../../messages/attachment-deletion.js";
import { contentDeletionEvents } from "../../server/events.js";
import { respondWithInternalError } from "../../http/helpers.js";
import type { Express } from "express";
import { resolveRoomDisplayName } from "../../rooms/display-name.js";

import {
  archiveAccountRoomForAccount,
  deleteAccountRoomForAccount,
  getAccountRoomsForAccount,
  updateAccountRoomPreferences,
  type AccountRoomListEntry,
  type AccountRoomListFocusRoom,
} from "../../account-room-membership.js";
import {
  getGitRoomBindingsForRooms,
  type GitRoomBinding,
} from "../../db.js";
import type { AuthenticatedRequest } from "../../http/helpers.js";
import {
  formatGitRoomSummary,
  formatManualGitRoomSummaryForRoomId,
} from "../../rooms/formatting.js";

export interface AccountRoomRouteDeps {
  getAccountRoomsForAccount(
    accountId: string,
    options?: {
      login?: string | null;
      limit?: number;
      includeArchived?: boolean;
    }
  ): Promise<AccountRoomListEntry[]>;
  archiveAccountRoomForAccount(input: {
    accountId: string;
    roomId: string;
    login?: string | null;
  }): Promise<{ room_id: string; archived: true; pinned: boolean } | null>;
  deleteAccountRoomForAccount(input: {
    accountId: string;
    roomId: string;
  }): Promise<{
    room_id: string;
    deleted: boolean;
    deleted_room_ids?: string[];
    parent_room_id?: string | null;
    error?: "not_found" | "forbidden";
    reason?: string;
  }>;
  updateAccountRoomPreferences(input: {
    accountId: string;
    roomId: string;
    login?: string | null;
    pinned?: boolean;
    archived?: boolean;
  }): Promise<{ room_id: string; pinned: boolean; archived: boolean } | null>;
  getGitRoomBindingsForRooms?(
    roomIds: string[]
  ): Promise<Map<string, GitRoomBinding>>;
}

const defaultDeps: AccountRoomRouteDeps = {
  archiveAccountRoomForAccount,
  deleteAccountRoomForAccount,
  getGitRoomBindingsForRooms,
  getAccountRoomsForAccount,
  updateAccountRoomPreferences,
};

function toAccountFocusRoomResponse(
  room: AccountRoomListFocusRoom,
  gitRoomBinding?: GitRoomBinding
): Record<string, unknown> {
  const gitRoomSummary =
    formatGitRoomSummary(gitRoomBinding ?? null) ??
    formatManualGitRoomSummaryForRoomId(room.room_id);

  return {
    room_id: room.room_id,
    id: room.room_id,
    display_name: room.display_name,
    name: room.room_id,
    archived: room.archived ?? false,
    kind: room.kind,
    parent_room_id: room.parent_room_id,
    focus_key: room.focus_key,
    source_task_id: room.source_task_id,
    focus_status: room.focus_status,
    role: room.role,
    source: room.source,
    first_opened_at: room.first_opened_at,
    last_opened_at: room.last_opened_at,
    latest_message_id: room.latest_message_id,
    latest_message_at: room.latest_message_at,
    ...(gitRoomSummary
      ? { git_room: gitRoomSummary }
      : {}),
  };
}

function toAccountRoomResponse(
  room: AccountRoomListEntry,
  gitRoomBinding?: GitRoomBinding | null,
  gitRoomBindings?: Map<string, GitRoomBinding>
): Record<string, unknown> {
  const gitRoomSummary =
    formatGitRoomSummary(gitRoomBinding ?? null) ??
    formatManualGitRoomSummaryForRoomId(room.room_id);
  const displayName = resolveRoomDisplayName(room.room_id, room.display_name, room.kind);

  return {
    room_id: room.room_id,
    id: room.room_id,
    display_name: displayName,
    // Released desktop clients recover old selections through display_name or
    // name. Retain the exact former generated label in that compatibility lane;
    // identity and all actions continue to use the canonical room_id/id.
    name: displayName !== room.display_name ? room.display_name : room.room_id,
    kind: room.kind,
    parent_room_id: null,
    focus_key: null,
    source_task_id: null,
    focus_status: null,
    role: room.role,
    source: room.source,
    pinned: room.pinned,
    archived: room.archived,
    can_leave: room.can_leave,
    can_delete: room.can_delete,
    delete_reason: room.delete_reason,
    first_opened_at: room.first_opened_at,
    last_opened_at: room.last_opened_at,
    latest_message_id: room.latest_message_id,
    latest_message_at: room.latest_message_at,
    ...(gitRoomBinding !== undefined
      ? { git_room: gitRoomSummary }
      : {}),
    focus_rooms: room.focus_rooms.map((focusRoom) =>
      toAccountFocusRoomResponse(
        focusRoom,
        gitRoomBindings?.get(focusRoom.room_id)
      )
    ),
    ...(room.access_unconfirmed ? { access_unconfirmed: true } : {}),
    ...(room.access_needs_credential ? { access_needs_credential: true } : {}),
  };
}

function accountRoomBindingIds(rooms: AccountRoomListEntry[]): string[] {
  const roomIds = new Set<string>();
  for (const room of rooms) {
    roomIds.add(room.room_id);
    for (const focusRoom of room.focus_rooms) {
      roomIds.add(focusRoom.room_id);
    }
  }
  return Array.from(roomIds);
}

function accountRoomIdParam(req: AuthenticatedRequest): string {
  return decodeURIComponent((req.params as Record<string, string>)[0] || "").trim();
}

function booleanBodyValue(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  return undefined;
}

export function registerAccountRoomRoutes(
  app: Express,
  deps: AccountRoomRouteDeps = defaultDeps
): void {
  app.get("/account/rooms", async (req: AuthenticatedRequest, res) => {
    if (!req.sessionAccount) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const limit = Number.parseInt(String(req.query.limit || "50"), 10);
    const rooms = await deps.getAccountRoomsForAccount(req.sessionAccount.account_id, {
      login: req.sessionAccount.login,
      limit: Number.isFinite(limit) ? limit : 50,
      includeArchived: String(req.query.include_archived || "").toLowerCase() === "true",
    });
    const gitRoomBindings = deps.getGitRoomBindingsForRooms
      ? await deps.getGitRoomBindingsForRooms(accountRoomBindingIds(rooms))
      : null;

    res.json({
      rooms: rooms.map((room) =>
        gitRoomBindings
          ? toAccountRoomResponse(
              room,
              gitRoomBindings.get(room.room_id) ?? null,
              gitRoomBindings
            )
          : toAccountRoomResponse(room)
      ),
    });
  });

  app.post(/^\/account\/rooms\/(.+)\/leave$/, async (req: AuthenticatedRequest, res) => {
    if (!req.sessionAccount) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const roomId = accountRoomIdParam(req);
    if (!roomId) {
      res.status(400).json({ error: "Room identifier is required" });
      return;
    }

    const result = await deps.archiveAccountRoomForAccount({
      accountId: req.sessionAccount.account_id,
      roomId,
      login: req.sessionAccount.login,
    });

    if (!result) {
      res.status(404).json({ error: "Room not found" });
      return;
    }

    res.json(result);
  });

  app.patch(/^\/account\/rooms\/(.+)$/, async (req: AuthenticatedRequest, res) => {
    if (!req.sessionAccount) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const roomId = accountRoomIdParam(req);
    if (!roomId) {
      res.status(400).json({ error: "Room identifier is required" });
      return;
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const pinned = booleanBodyValue(body.pinned);
    const archived = booleanBodyValue(body.archived);
    if (typeof pinned !== "boolean" && typeof archived !== "boolean") {
      res.status(400).json({ error: "No account room preference updates provided" });
      return;
    }

    const result = await deps.updateAccountRoomPreferences({
      accountId: req.sessionAccount.account_id,
      roomId,
      login: req.sessionAccount.login,
      pinned,
      archived,
    });

    if (!result) {
      res.status(404).json({ error: "Room not found" });
      return;
    }

    res.json(result);
  });

  app.delete(/^\/account\/rooms\/(.+)$/, async (req: AuthenticatedRequest, res) => {
    if (!req.sessionAccount || !["session", "owner_token"].includes(req.authKind ?? "")) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const roomId = accountRoomIdParam(req);
    if (!roomId) {
      res.status(400).json({ error: "Room identifier is required" });
      return;
    }

    if (req.body?.confirmation !== roomId) {
      res.status(400).json({ error: "Permanent room deletion requires the exact room identifier as confirmation." });
      return;
    }
    try {
    const result = await deps.deleteAccountRoomForAccount({
      accountId: req.sessionAccount.account_id,
      roomId,
    });

    if (result.error === "not_found") {
      res.status(404).json({ error: result.reason || "Room not found" });
      return;
    }

    if (result.error === "forbidden") {
      res.status(403).json({ error: result.reason || "Room cannot be deleted" });
      return;
    }

    res.json(result);
    if (result.deleted) {
      for (const roomId of [...(result.deleted_room_ids ?? [result.room_id]), ...(result.parent_room_id ? [result.parent_room_id] : [])]) {
        contentDeletionEvents.emit("loss", { roomId, projectId: roomId });
      }
      void drainAttachmentDeletions().catch(() => undefined);
    }
    } catch (error) {
      if (error instanceof ContentDeletionError) { res.status(error.status).json({ error: error.message }); return; }
      respondWithInternalError(res, "account.room.delete", error, "Room could not be deleted.");
    }
  });
}
