/**
 * A sender gives one of their own messages to another agent after
 * conversation routing chose for it: POST /rooms/:room/messages/:id/reroute.
 * The message is not sent again. The chosen agent gets a receipt for the same
 * message and is woken; agents named in `replaces` keep theirs, marked
 * `replaced`. Only the person who sent the message can do this.
 */
import type { Express, Response } from "express";

import { getMessageById } from "../../../db/messages/history.js";
import { rerouteMessageToAgent, type RerouteMessageResult } from "../../../db/messages/reroute.js";
import { queueReplyTurnWakes } from "../../../db/messages/reply-turns.js";
import { parseScopedId } from "../../../db/utils.js";
import type { AuthenticatedRequest } from "../../../http/helpers.js";
import { CROSS_SITE_WRITE_REFUSED, isAppSession, isSameOriginCookieWrite } from "../../../request/app-session.js";
import { messageEvents } from "../../../server/events.js";
import { wakeJobQueue } from "../../../server/job-queue-wakes.js";
import { queueMessageInfoInvalidation } from "../../../server/message-info-events.js";
import { MAX_ACCOUNT_ROUTING_TARGETS } from "../../../db/messages/account-agent-routing.js";
import { resolveParticipantRoom, routeParam } from "./helpers.js";
import type { RoomMessageRouteDeps } from "./types.js";

const MAX_AGENT_KEY_LENGTH = 512;

function agentKeyOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const key = value.trim();
  return key && key.length <= MAX_AGENT_KEY_LENGTH ? key : null;
}

const REFUSALS: Record<Exclude<RerouteMessageResult["status"], "rerouted">, { status: number; error: string }> = {
  not_found: { status: 404, error: "That message is not available." },
  not_routed: { status: 409, error: "This message was not routed by conversation routing." },
  already_asked: { status: 409, error: "That agent already has this message." },
  agent_unavailable: { status: 409, error: "That agent is not running in this room now." },
};

export function registerMessageRerouteRoute(app: Express, deps: RoomMessageRouteDeps): void {
  const reroute = deps.rerouteMessageToAgent ?? rerouteMessageToAgent;
  app.post(/^\/rooms\/(.+)\/messages\/(msg_\d+)\/reroute$/, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const room = await resolveParticipantRoom(req, res, deps);
      if (!room) return;
      if (!isAppSession(req)) {
        res.status(req.authKind ? 403 : 401).json({
          code: "person_required", error: "Only the person who sent a message can give it to another agent.",
        });
        return;
      }
      if (!isSameOriginCookieWrite(req)) {
        res.status(403).json({ error: CROSS_SITE_WRITE_REFUSED });
        return;
      }
      const messageNumber = parseScopedId(routeParam(req, 1), "msg");
      const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
      const agentKey = agentKeyOrNull(body.agent_key);
      const rawReplaces = body.replaces === undefined ? [] : body.replaces;
      const replaces = Array.isArray(rawReplaces) ? rawReplaces.map(agentKeyOrNull) : null;
      if (!messageNumber) {
        res.status(404).json({ code: "not_found", error: REFUSALS.not_found.error });
        return;
      }
      if (!agentKey) {
        res.status(400).json({ code: "invalid_agent", error: "agent_key is required." });
        return;
      }
      if (!replaces || replaces.includes(null) || replaces.length > MAX_ACCOUNT_ROUTING_TARGETS) {
        res.status(400).json({ code: "invalid_replaces", error: "replaces must be a short list of agent keys." });
        return;
      }

      const result = await reroute({
        roomId: room.id,
        messageNumber,
        agentKey,
        replaces: replaces as string[],
        requesterAccountId: req.sessionAccount!.account_id,
      });
      if (result.status !== "rerouted") {
        res.status(REFUSALS[result.status].status).json({ code: result.status, error: REFUSALS[result.status].error });
        return;
      }

      if (result.wake_rule_deliveries > 0) wakeJobQueue("wake_delivery");
      queueReplyTurnWakes(result.released_reply_turns);
      // The agent's reading position is past this message. The routed event
      // reaches its open poll or stream now; a poll that starts later claims
      // the delivery from message_reroutes. Nobody else's view of the message
      // text changed, so only that agent's workers get the event.
      const message = await getMessageById(room.id, `msg_${messageNumber}`);
      if (message) {
        messageEvents.emit("message:routed", {
          projectId: room.id,
          message,
          recipientAgentTargets: [result.target],
          wakeAgentKeys: [result.target.agent_key],
        });
      }
      queueMessageInfoInvalidation(room.id, null);
      res.json({
        message_id: `msg_${messageNumber}`,
        agent_key: result.target.agent_key,
        replaced_agent_keys: result.replaced_agent_keys,
      });
    } catch (error) {
      console.error("[message reroute]", error);
      if (!res.headersSent) res.status(500).json({ error: "The message could not be given to that agent. Please retry." });
    }
  });
}
