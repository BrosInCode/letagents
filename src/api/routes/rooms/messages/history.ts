import { parseScopedId } from "../../../db/utils.js";
import type { Express, Response } from "express";

import {
  getLatestMessages,
  getMessageById,
  getMessageThread,
  getMessageThreads,
  getMessages,
  getMessagesAfter,
  getMessagesBefore,
  markMessageThreadRead,
  type Message,
  type Project,
} from "../../../db.js";
import {
  parseLimit,
  parsePollTimeout,
  respondWithInternalError,
  respondWithValidationOrInternalError,
  type AuthenticatedRequest,
} from "../../../http/helpers.js";
import {
  InvalidRoomAgentDeliverySessionError,
} from "../../../rooms/agent-delivery.js";
import { replyTurnHoldAgentKey, resolveMessageActivationIdentity } from "./activation-identity.js";
import { isAppSession } from "../../../request/app-session.js";
import { attachReceiptAuthorityActivations } from "./receipt-activation.js";
import {
  claimLateRerouteDeliveries,
  recordRerouteHandOver,
  releaseLateRerouteDeliveries,
  SENDER_REROUTE_REASON,
} from "../../../db/messages/reroute.js";
import { resolveParticipantRoom } from "./helpers.js";
import type { RoomMessageHandlerDeps, RoomMessageRouteDeps } from "./types.js";
import { parsePositivePgIntegerScopedId } from "../../../../shared/scoped-ids.js";
import type { RoomEventSubscription } from "../../../server/room-event-broker.js";
import { createTrailingSingleFlight } from "../../../single-flight.js";
import { createBoundedExecutor } from "../../../bounded-async.js";
import { getCanonicalRoomMessageCatchUp } from "../../../server/room-message-catchup.js";
import { resolveRequestProjectRepoAccessRoomName } from "../../../rooms/access.js";
import {
  openLiveRoomDeliveryController,
  subscribeVisibleRoomEvents,
  type LiveRoomDeliveryController,
} from "./live-controller.js";
import {
  hydrateLiveMessageForSubscriber,
  hydrateLiveMessagesForSubscriber,
  isMessageVisibleToCurrentWorker,
  resolveLiveMessageOverlayTarget,
} from "./live-message-delivery.js";

const runPollOverlay = createBoundedExecutor({
  label: "room message poll activation overlay",
  maxConcurrent: 64,
  maxQueued: 512,
  timeoutMs: 8_000,
});

export function registerMessageHistoryRoutes(
  app: Express,
  deps: RoomMessageRouteDeps
): void {
  app.get(/^\/rooms\/(.+)\/messages$/, async (req: AuthenticatedRequest, res) => {
    try {
      const project = await resolveParticipantRoom(req, res, deps);
      if (!project) return;

      const after = typeof req.query.after === "string" ? req.query.after : undefined;
      const before = typeof req.query.before === "string" ? req.query.before : undefined;
      const limit = parseLimit(typeof req.query.limit === "string" ? req.query.limit : undefined);

      if (after && before) {
        res.status(400).json({ error: "Cannot specify both 'after' and 'before' query parameters." });
        return;
      }
      if ((after && !isMessageId(after)) || (before && before !== "latest" && !isMessageId(before))) {
        res.status(400).json({ error: "message cursor must be a valid message id" });
        return;
      }
      const result = await listRoomMessages(req, project, {
        after,
        before,
        limit,
        includePromptOnly: deps.shouldIncludePromptOnlyMessages(req),
        accountId: req.sessionAccount?.account_id ?? null,
        accountAgentRouting: isAppSession(req),
        contextOnly: req.query.context_only === "true",
      });
      if (result.kind === "invalid") {
        res.status(400).json({ error: result.error });
        return;
      }
      if (result.kind === "context") {
        res.json({ room_id: project.id, context_only: true, messages: result.messages });
        return;
      }

      res.json({
        room_id: project.id,
        messages: result.messages,
        has_more: result.has_more,
        has_older: result.has_older,
      });
    } catch (error) {
      respondWithInternalError(res, "GET /rooms/:room_id/messages", error, "Messages could not be fetched.");
    }
  });

  app.get(/^\/rooms\/(.+)\/messages\/(msg_\d+)$/, async (req: AuthenticatedRequest, res) => {
    try {
      const project = await resolveParticipantRoom(req, res, deps);
      if (!project) return;

      const messageId = req.params[1];
      const includePromptOnly = deps.shouldIncludePromptOnlyMessages(req);
      const activationIdentity = await resolveMessageActivationIdentity(req, project.id);
      const message = await getMessageById(project.id, messageId, {
        include_prompt_only: includePromptOnly,
        account_id: req.sessionAccount?.account_id ?? null,
        account_agent_routing: isAppSession(req),
      });
      if (!message) {
        // Body deliberately avoids the phrase "not found" so MCP clients can
        // tell a missing message apart from a missing route (isMissingRouteError).
        res.status(404).json({ error: "message does not exist in this room" });
        return;
      }
      const [attached] = await attachReceiptAuthorityActivations(project.id, activationIdentity, [message], {
        includeTaskOwnerLeases: false,
      });
      res.json({
        room_id: project.id,
        message: attached ?? message,
      });
    } catch (error) {
      respondWithInternalError(
        res,
        "GET /rooms/:room_id/messages/:message_id",
        error,
        "Message could not be fetched.",
      );
    }
  });

  app.get(/^\/rooms\/(.+)\/messages\/poll$/, async (req: AuthenticatedRequest, res) => {
    const project = await resolveParticipantRoom(req, res, deps);
    if (!project) return;
    await pollRoomMessages({ req, res, project, deps });
  });

  app.get(/^\/rooms\/(.+)\/messages\/threads$/, async (req: AuthenticatedRequest, res) => {
    try {
      const project = await resolveParticipantRoom(req, res, deps);
      if (!project) return;

      const filter = typeof req.query.filter === "string" ? req.query.filter : "all";
      if (filter !== "all" && filter !== "unread") {
        res.status(400).json({ error: "filter must be all or unread" });
        return;
      }
      const before = typeof req.query.before === "string" ? req.query.before : undefined;
      if (before && !isMessageId(before)) {
        res.status(400).json({ error: "before must be a valid message id" });
        return;
      }
      const limit = parseLimit(typeof req.query.limit === "string" ? req.query.limit : undefined);
      // The inbox is intentionally visible-thread-only. Prompt-only messages
      // remain available from timeline/history endpoints but never affect
      // inbox ordering, counts, or cursors.
      const activationIdentity = await (
        deps.resolveMessageActivationIdentity ?? resolveMessageActivationIdentity
      )(req, project.id);
      const page = await (deps.getMessageThreads ?? getMessageThreads)(project.id, {
        filter,
        limit,
        before,
        account_id: req.sessionAccount?.account_id ?? null,
        account_agent_routing: isAppSession(req),
      });
      const attachedRoots = await (
        deps.attachReceiptAuthorityActivations ?? attachReceiptAuthorityActivations
      )(
        project.id,
        activationIdentity,
        page.threads.map((thread) => thread.root),
        { includeTaskOwnerLeases: false },
      );

      res.json({
        room_id: project.id,
        threads: page.threads.map((thread, index) => ({
          ...thread,
          root: attachedRoots[index] ?? thread.root,
        })),
        has_more: page.has_more,
        unread_thread_count: page.unread_thread_count,
      });
    } catch (error) {
      respondWithInternalError(
        res,
        "GET /rooms/:room_id/messages/threads",
        error,
        "Threads could not be fetched.",
      );
    }
  });

  app.get(/^\/rooms\/(.+)\/messages\/(msg_\d+)\/thread$/, async (req: AuthenticatedRequest, res) => {
    try {
      const project = await resolveParticipantRoom(req, res, deps);
      if (!project) return;

      const rootMessageId = req.params[1];
      const limit = parseLimit(typeof req.query.limit === "string" ? req.query.limit : undefined);
      const before = typeof req.query.before === "string" ? req.query.before : undefined;
      if (before && !isMessageId(before)) {
        res.status(400).json({ error: "before must be a valid message id" });
        return;
      }
      const includePromptOnly = deps.shouldIncludePromptOnlyMessages(req);
      const activationIdentity = await (
        deps.resolveMessageActivationIdentity ?? resolveMessageActivationIdentity
      )(req, project.id);
      const page = await (deps.getMessageThread ?? getMessageThread)(project.id, rootMessageId, {
        limit,
        before,
        include_prompt_only: includePromptOnly,
        account_id: req.sessionAccount?.account_id ?? null,
        account_agent_routing: isAppSession(req),
      });
      if (!page) {
        res.status(404).json({ error: "thread not found" });
        return;
      }

      const attached = await (
        deps.attachReceiptAuthorityActivations ?? attachReceiptAuthorityActivations
      )(project.id, activationIdentity, [page.root, ...page.replies], {
        includeTaskOwnerLeases: false,
      });
      const [root = page.root, ...replies] = attached;

      res.json({
        room_id: project.id,
        ...page,
        root,
        replies,
      });
    } catch (error) {
      respondWithValidationOrInternalError(
        res,
        "GET /rooms/:room_id/messages/:message_id/thread",
        error,
        "Thread could not be fetched.",
      );
    }
  });

  app.put(/^\/rooms\/(.+)\/messages\/(msg_\d+)\/thread\/read$/, async (req: AuthenticatedRequest, res) => {
    try {
      const project = await resolveParticipantRoom(req, res, deps);
      if (!project) return;

      const accountId = req.sessionAccount?.account_id;
      if (!accountId) {
        res.status(401).json({ error: "account session required" });
        return;
      }

      const rootMessageId = req.params[1];
      const { message_id } = req.body as { message_id?: string | null };
      if (message_id !== undefined && message_id !== null && typeof message_id !== "string") {
        res.status(400).json({ error: "message_id must be a valid message id" });
        return;
      }
      const summary = await markMessageThreadRead(project.id, rootMessageId, accountId, {
        message_id: message_id ?? null,
      });
      if (!summary) {
        res.status(404).json({ error: "thread not found" });
        return;
      }

      res.json({
        room_id: project.id,
        thread: summary,
      });
    } catch (error) {
      respondWithValidationOrInternalError(
        res,
        "PUT /rooms/:room_id/messages/:message_id/thread/read",
        error,
        "Thread read state could not be updated.",
      );
    }
  });
}

/** The query of one history read, already parsed by the calling route. */
export interface RoomMessageListRequest {
  after?: string;
  /** A message id, or "latest" for the newest page. */
  before?: string;
  limit?: number;
  includePromptOnly: boolean;
  accountId: string | null;
  accountAgentRouting: boolean;
  /** A worker's observation read of the latest public messages. */
  contextOnly: boolean;
}

export type RoomMessageListResult =
  | { kind: "invalid"; error: string }
  | { kind: "context"; messages: Message[] }
  | { kind: "page"; messages: Message[]; has_more: boolean; has_older: boolean | undefined };

/** One history page of a resolved room the caller participates in. */
export async function listRoomMessages(
  req: AuthenticatedRequest,
  project: Project,
  request: RoomMessageListRequest,
): Promise<RoomMessageListResult> {
  const { after, before, limit, includePromptOnly } = request;
  const accountId = request.accountId;
  const accountAgentRouting = request.accountAgentRouting;
  const activationIdentity = await resolveMessageActivationIdentity(req, project.id);
  if (request.contextOnly) {
    // Observation is not delivery. A later held turn must not hide a
    // public human correction from the turn this worker is answering now.
    // Keep prompt-only messages and activation/cursor authority out of
    // this read; ordinary history, poll and SSE keep their frontiers.
    if (!activationIdentity || before !== "latest" || after) {
      return { kind: "invalid", error: "Context reads require a worker and before=latest." };
    }
    const context = await getLatestMessages(project.id, {
      limit: Math.min(limit ?? 30, 30), include_prompt_only: false,
      account_id: accountId, account_agent_routing: false,
    });
    return { kind: "context", messages: context.messages };
  }
  const workerFrontier = {
    wait_for_routing: activationIdentity?.session_kind === "worker",
    hold_agent_key: replyTurnHoldAgentKey(activationIdentity),
  };
  const result = before === "latest"
    ? await getLatestMessages(project.id, { limit, include_prompt_only: includePromptOnly, account_id: accountId, account_agent_routing: accountAgentRouting, ...workerFrontier })
    : before
      ? await getMessagesBefore(project.id, before, { limit, include_prompt_only: includePromptOnly, account_id: accountId, account_agent_routing: accountAgentRouting, ...workerFrontier })
      : await getMessages(project.id, {
        limit,
        after,
        include_prompt_only: includePromptOnly,
        account_id: accountId,
        account_agent_routing: accountAgentRouting,
        ...workerFrontier,
      });

  return {
    kind: "page",
    messages: await attachReceiptAuthorityActivations(project.id, activationIdentity, result.messages, {
      includeTaskOwnerLeases: false,
    }),
    has_more: result.has_more,
    has_older: before ? result.has_more : undefined,
  };
}

/** One response body of the room long poll; legacy callers re-shape it. */
export interface RoomMessagePollBody {
  room_id: string;
  messages: Message[];
  has_more: boolean;
  last_observed_message_id?: string | null;
}

/**
 * The long poll of one resolved room the caller participates in: answers
 * the first unseen page after `after`, or the next live message, or an empty
 * page at the timeout. Every poll route calls this; `renderBody` shapes each
 * 200 body.
 */
export async function pollRoomMessages(input: {
  req: AuthenticatedRequest;
  res: Response;
  project: Project;
  deps: RoomMessageHandlerDeps;
  renderBody?: (body: RoomMessagePollBody) => unknown;
  logLabel?: string;
  route?: string;
}): Promise<void> {
  const { req, res, project, deps } = input;
  const renderBody = input.renderBody ?? ((body: RoomMessagePollBody) => body);
  const logLabel = input.logLabel ?? "room messages poll";
  const route = input.route ?? "GET /rooms/:room_id/messages/poll";
  const projectId = project.id;
  const accessRoomName = await (
    deps.resolveRequestProjectRepoAccessRoomName ?? resolveRequestProjectRepoAccessRoomName
  )(req, project);
  const after = typeof req.query.after === "string" ? req.query.after : undefined;
  const timeoutMs = parsePollTimeout(typeof req.query.timeout === "string" ? req.query.timeout : undefined);
  const limit = parseLimit(typeof req.query.limit === "string" ? req.query.limit : undefined);
  const includePromptOnly = deps.shouldIncludePromptOnlyMessages(req);
  const accountId = req.sessionAccount?.account_id ?? null;
  const accountAgentRouting = isAppSession(req);
  let settled = false;
  let resolving = false;
  // Until the backlog read settles, a live event may be newer than unseen
  // rows after the cursor. A person's poll keeps such events here and acts
  // on them once the read returns (see settleBacklogEvents).
  let backlogPhase = true;
  let backlogEvents: Message[] = [];
  let timeout: ReturnType<typeof setTimeout> | null = null;
  let subscription: RoomEventSubscription | null = null;
  let live: LiveRoomDeliveryController | null = null;
  try {
    live = await openLiveRoomDeliveryController({
      req,
      project,
      accessRoomName,
      transport: "long_poll",
      trackDelivery: !isAppSession(req),
      onSessionDisconnected: resolveDisconnectedRequest,
      onAuthorizationDenied: denyRequest,
      reauthorize: deps.reauthorizeGitRoomParticipant,
      onEndError: (error) => {
        console.error(`[${logLabel}] failed to end agent delivery for ${projectId}`, error);
      },
      beginDelivery: deps.beginRoomAgentDelivery,
    });
  } catch (error) {
      if (error instanceof InvalidRoomAgentDeliverySessionError) {
        res.status(401).json({ error: error.message });
        return;
      }
      throw error;
  }
  if (!live) return;
  const liveController = live;
  const messageOverlayTarget = resolveLiveMessageOverlayTarget(
    req,
    liveController.activationIdentity,
  );
  const lateReroutes = deps.lateRerouteStore ?? DEFAULT_LATE_REROUTE_STORE;
  let lateRecheck: ReturnType<typeof setTimeout> | null = null;
  async function cleanup() {
    if (timeout) {
      clearTimeout(timeout);
    }
    if (lateRecheck) clearTimeout(lateRecheck);
    lateRecheck = null;
    subscription?.close();
    subscription = null;
    req.off("close", onClientClose);
    await liveController.close();
  }

  function denyRequest() {
    void denyRequestAsync();
  }

  async function denyRequestAsync() {
    if (settled) return;
    settled = true;
    await cleanup();
    if (!res.headersSent) res.status(403).json({ error: "Room access is no longer authorized." });
  }

  function resolveDisconnectedRequest() {
    void resolveDisconnectedRequestAsync();
  }

  async function resolveDisconnectedRequestAsync() {
    if (settled) return;
    settled = true;
    await cleanup();
    res.json(renderBody({ room_id: projectId, messages: [], has_more: false }));
  }

  function resolveRequest(
    msgs: Message[],
    hasMore = false,
    options?: { includeTaskOwnerLeases?: boolean }
  ) {
    void resolveRequestAsync(msgs, hasMore, options).catch((error: unknown) => {
      console.error(`[${logLabel}] failed to resolve poll for ${projectId}`, error);
      if (!res.headersSent) {
        res.status(500).json({ error: "Messages could not be fetched." });
      }
    });
  }

  // A page may carry catch-up rows older than the poller's cursor; report
  // the cursor itself so durable progress never regresses.
  function cursorFloor(page: readonly Message[]): { last_observed_message_id?: string } {
    const cursorNumber = after ? parseScopedId(after, "msg") : null;
    if (!cursorNumber) return {};
    const highest = Math.max(0, ...page.map((message) => parseScopedId(message.id, "msg") ?? 0));
    return cursorNumber > highest ? { last_observed_message_id: after } : {};
  }

  /** Answers the poll with this page. True when the page itself was written. */
  async function resolveRequestAsync(
    msgs: Message[],
    hasMore = false,
    options?: { includeTaskOwnerLeases?: boolean }
  ): Promise<boolean> {
    if (settled || resolving) return false;
    resolving = true;
    try {
      if (!(await liveController.check())) {
        await denyRequestAsync();
        return false;
      }
      const attached = await runPollOverlay(
        () => attachReceiptAuthorityActivations(projectId, liveController.activationIdentity, msgs, options),
      );
      if (!(await liveController.check())) {
        await denyRequestAsync();
        return false;
      }
      await recordForwardRerouteHandOver(attached);
      settled = true;
      await cleanup();
      res.json(renderBody({
        room_id: projectId,
        messages: attached,
        has_more: hasMore,
        ...cursorFloor(attached),
      }));
      return true;
    } catch (error) {
      console.error(`[${logLabel}] failed to resolve poll for ${projectId}`, error);
      if (!settled) {
        settled = true;
        await cleanup();
      }
      if (!res.headersSent) {
        res.status(500).json({ error: "Messages could not be fetched." });
      }
      return false;
    } finally {
      resolving = false;
    }
  }

  /** The worker a rerouted message can be handed to. It is found by its agent key, so a later session of the agent is found too. */
  function lateRerouteReader(): { agentKey: string; agentSessionId: string; cursorNumber: number } | null {
    const identity = liveController.activationIdentity;
    const cursorNumber = after ? parseScopedId(after, "msg") : null;
    if (!cursorNumber || identity?.session_kind !== "worker" || !identity.agent_key || !identity.agent_session_id) return null;
    return { agentKey: identity.agent_key, agentSessionId: identity.agent_session_id, cursorNumber };
  }

  /**
   * A message a sender gave to this worker after it had read past it (see
   * message_reroutes). No forward read returns it, so the poll that claims it
   * carries it, alone: the response keeps the cursor (see cursorFloor), and
   * the reader's next poll reads forward as usual. One message on a page:
   * a reader that cuts a page by its own size limit cannot cut this one and
   * so cannot resume behind its position. The receipt decides whose message
   * it is, as for every delivery; what this session may not take, or does
   * not take now, goes back.
   */
  async function claimLateReroute(): Promise<{ message: Message; moreDue: boolean } | null> {
    const reader = lateRerouteReader();
    if (!reader || settled) return null;
    let numbers: number[] = [];
    try {
      const claim = await lateReroutes.claim({ roomId: projectId, ...reader });
      numbers = claim.messageNumbers;
      scheduleLateRecheck(claim.retryAfterMs);
      if (numbers.length === 0) return null;
      const found = (await Promise.all(numbers.map((number) => lateReroutes.load(projectId, `msg_${number}`))))
        .filter((message): message is Message => message !== null);
      const attached = await lateReroutes.activate(projectId, liveController.activationIdentity, found);
      const mine = new Set(attached.filter((message) => activationReasonFor(message) !== null).map((message) => message.id));
      const taken = found.find((message) => mine.has(message.id)) ?? null;
      const back = numbers.filter((number) => `msg_${number}` !== taken?.id);
      if (back.length > 0) await lateReroutes.release({ roomId: projectId, agentKey: reader.agentKey, messageNumbers: back });
      return taken ? { message: taken, moreDue: mine.size > 1 } : null;
    } catch (error) {
      // The ordinary read must not fail with this one. An unread claim goes
      // back, so a later poll hands the message over.
      console.error(`[${logLabel}] failed to claim a late reroute delivery for ${projectId}`, error);
      await lateReroutes.release({ roomId: projectId, agentKey: reader.agentKey, messageNumbers: numbers })
        .catch(() => undefined);
      return null;
    }
  }

  /**
   * Answers the poll with the late message. `moreAfter` tells the reader
   * that rows wait after its cursor. A claim whose page was not written goes
   * back for the next poll.
   */
  async function deliverLateRerouteAsync(
    late: { message: Message; moreDue: boolean } | null,
    moreAfter = false,
  ): Promise<boolean> {
    if (!late) return false;
    let written = false;
    try {
      written = await resolveRequestAsync([late.message], moreAfter || late.moreDue, { includeTaskOwnerLeases: false });
    } finally {
      if (!written) await releaseLateReroute(late);
    }
    return written;
  }

  /** A claimed message that this poll did not hand over goes back for the next poll. */
  async function releaseLateReroute(late: { message: Message } | null): Promise<void> {
    const reader = lateRerouteReader();
    const number = late ? parseScopedId(late.message.id, "msg") : null;
    if (!reader || !number) return;
    await lateReroutes.release({ roomId: projectId, agentKey: reader.agentKey, messageNumbers: [number] })
      .catch((error: unknown) => {
        console.error(`[${logLabel}] failed to release a late reroute delivery for ${projectId}`, error);
      });
  }

  /**
   * A hand-over waits for its confirmation. If none comes (the page was lost
   * on the way), this open poll hands the message over again when it is due,
   * instead of leaving it to the end of a long poll.
   */
  function scheduleLateRecheck(retryAfterMs: number | null): void {
    if (lateRecheck) clearTimeout(lateRecheck);
    lateRecheck = null;
    if (retryAfterMs === null || settled) return;
    lateRecheck = setTimeout(() => {
      lateRecheck = null;
      void claimLateReroute().then((late) => deliverLateRerouteAsync(late)).catch((error: unknown) => {
        console.error(`[${logLabel}] failed to repeat a late reroute delivery for ${projectId}`, error);
      });
    }, retryAfterMs + LATE_REROUTE_RECHECK_SLACK_MS);
  }

  /**
   * A forward page carried a rerouted message with its activation: the person
   * asked before this reader reached the message. Record that hand-over, so
   * no late one follows it at once.
   */
  async function recordForwardRerouteHandOver(page: readonly Message[]): Promise<void> {
    const reader = lateRerouteReader();
    if (!reader) return;
    const messageNumbers = page
      .filter((message) => activationReasonFor(message) === SENDER_REROUTE_REASON)
      .flatMap((message) => parseScopedId(message.id, "msg") ?? [])
      .filter((number) => number > reader.cursorNumber);
    if (messageNumbers.length === 0) return;
    // Before the page is written: the worker's confirmation must find it.
    await lateReroutes.handedOver({ roomId: projectId, agentKey: reader.agentKey, agentSessionId: reader.agentSessionId, messageNumbers })
      .catch((error: unknown) => {
        console.error(`[${logLabel}] failed to record a reroute hand-over for ${projectId}`, error);
      });
  }

  async function resolveBrokerClosedRequestAsync() {
    if (settled) return;
    settled = true;
    await cleanup();
    res.json(renderBody({ room_id: projectId, messages: [], has_more: false }));
  }

  async function resolveCanonicalEventAsync(message: Message) {
    if (settled || resolving) return;
    resolving = true;
    try {
      if (!(await liveController.check())) {
        await denyRequestAsync();
        return;
      }
      // Normal broker delivery is already bounded/coalesced across every
      // subscriber. Keep the executor for backlog pages, not this shared
      // canonical event, or large poll populations fail before batching.
      const attached = await hydrateLiveMessageForSubscriber({
        roomId: projectId,
        message,
        identity: liveController.activationIdentity,
        target: messageOverlayTarget,
        broker: deps.roomEventBroker,
        batcher: deps.roomMessageOverlayBatcher,
      });
      if (!(await liveController.check())) {
        await denyRequestAsync();
        return;
      }
      settled = true;
      await cleanup();
      // A re-published (routed) message can be older than the poller's
      // cursor; never let it regress durable progress.
      res.json(renderBody({
        room_id: projectId,
        messages: [attached],
        has_more: false,
        ...cursorFloor([attached]),
      }));
    } catch (error) {
      console.error(`[${logLabel}] failed to hydrate broker message for ${projectId}`, error);
      if (!settled) {
        settled = true;
        await cleanup();
      }
      if (!res.headersSent) res.status(500).json({ error: "Messages could not be fetched." });
    } finally {
      resolving = false;
    }
  }

  async function resolveCanonicalCatchUpAsync(msgs: Message[], hasMore: boolean) {
    if (settled || resolving) return;
    resolving = true;
    try {
      if (!(await liveController.check())) return void await denyRequestAsync();
      const hydratedPage = await hydrateLiveMessagesForSubscriber({
        roomId: projectId,
        messages: msgs,
        identity: liveController.activationIdentity,
        target: messageOverlayTarget,
        broker: deps.roomEventBroker,
        batcher: deps.roomMessageOverlayBatcher,
        allowSilentPromptOnly: true,
      });
      const attached: Message[] = [];
      for (const hydrated of hydratedPage) {
        if (!liveController.activationIdentity
          || isMessageVisibleToCurrentWorker(hydrated)) attached.push(hydrated);
      }
      if (!(await liveController.check())) return void await denyRequestAsync();
      await recordForwardRerouteHandOver(attached);
      settled = true;
      await cleanup();
      res.json(renderBody({
        room_id: projectId,
        messages: attached,
        has_more: hasMore,
        last_observed_message_id: msgs.at(-1)?.id ?? null,
      }));
    } catch (error) {
      console.error(`[${logLabel}] failed canonical gap catch-up for ${projectId}`, error);
      if (!settled) { settled = true; await cleanup(); }
      if (!res.headersSent) res.status(500).json({ error: "Messages could not be fetched." });
    } finally {
      resolving = false;
    }
  }

  const runRefreshAfterCursor = createTrailingSingleFlight(async () => {
    if (settled) return;
    if (!(await liveController.check())) {
      await denyRequestAsync();
      return;
    }
    const next = await getCanonicalRoomMessageCatchUp({
      roomId: projectId,
      after,
      limit,
      includePromptOnly,
      load: deps.getMessagesAfter ?? getMessagesAfter,
      waitForRouting: liveController.activationIdentity?.session_kind === "worker",
      holdAgentKey: replyTurnHoldAgentKey(liveController.activationIdentity),
    });
    if (next.messages.length > 0) {
      await resolveCanonicalCatchUpAsync(next.messages, next.has_more);
    }
  });
  const refreshAfterCursor = () => runRefreshAfterCursor();

  async function pumpMessageEvents() {
    while (!settled && subscription) {
      const delivery = await subscription.next();
      if (!delivery) {
        await resolveBrokerClosedRequestAsync();
        return;
      }
      if (settled) return;
      if (delivery.type === "gap") {
        await refreshAfterCursor();
        continue;
      }
      if (delivery.envelope.event.kind === "message_created" || delivery.envelope.event.kind === "message_routed") {
        // Answering with only this event before the backlog read settles
        // would move the caller's cursor past the backlog rows. Once the
        // read found nothing, the event alone is the next row.
        if (liveController.activationIdentity?.session_kind === "worker") {
          // A routed update of a row this worker already passed is a sender's
          // reroute. A forward read cannot return it.
          const late = delivery.envelope.event.kind === "message_routed"
            && isAtOrBeforeCursor(delivery.envelope.event.message.id, after)
            ? await claimLateReroute() : null;
          if (!(await deliverLateRerouteAsync(late))) await refreshAfterCursor();
        }
        else if (backlogPhase) backlogEvents.push(delivery.envelope.event.message);
        else await resolveCanonicalEventAsync(delivery.envelope.event.message);
      }
    }
  }

  function onClientClose() {
    if (settled) return;
    settled = true;
    void cleanup();
  }

  liveController.activate();
  if (settled) return;

  // Subscribe before the initial fetch so a message created while the fetch
  // is in flight wakes this poll instead of waiting out the full timeout.
  timeout = setTimeout(() => {
    resolveRequest([]);
  }, timeoutMs);
  subscription = subscribeVisibleRoomEvents({
    broker: deps.roomEventBroker,
    roomId: projectId,
    includePromptOnly,
    activationIdentity: liveController.activationIdentity,
    messageOnly: true,
    messageOverlayTarget,
  });
  req.on("close", onClientClose);
  void pumpMessageEvents().catch(async (error: unknown) => {
    console.error(`[${logLabel}] failed to observe room event for ${projectId}`, error);
    if (!settled) {
      settled = true;
      await cleanup();
      if (!res.headersSent) res.status(500).json({ error: "Messages could not be fetched." });
    }
  });

  // Never rejects: it answers null when its own read fails.
  const lateClaim = claimLateReroute();
  try {
    const existing = await (deps.getMessagesAfter ?? getMessagesAfter)(projectId, after, {
      limit,
      include_prompt_only: includePromptOnly,
      account_id: accountId,
      account_agent_routing: accountAgentRouting,
      wait_for_routing: liveController.activationIdentity?.session_kind === "worker",
      hold_agent_key: replyTurnHoldAgentKey(liveController.activationIdentity),
    }).catch(async (error: unknown) => {
      // The forward read failed, so this poll hands nothing over. The claim
      // goes back: the next poll takes the message at once, with no attempt lost.
      await releaseLateReroute(await lateClaim);
      throw error;
    });
    const lateRerouted = await lateClaim;
    const page = existing.messages;
    if (lateRerouted) {
      backlogPhase = false;
      await deliverLateRerouteAsync(lateRerouted, page.length > 0 || existing.has_more);
      if (settled) return;
    }
    if (!settled && page.length > 0) {
      backlogPhase = false;
      // The initial/backlog response is awaited so the route handler does
      // not return before the response body is written; only the timeout
      // and message-created event callbacks stay fire-and-forget.
      await resolveRequestAsync(page, existing.has_more, { includeTaskOwnerLeases: false });
      return;
    }
    // Events came in while the read ran: it may predate their rows. Read
    // again, as long as more events keep arriving during a read. Polls at
    // this cursor that saw the same latest event share one read, which
    // began after that event; a read that began earlier is never joined.
    const routedAtOrBeforeCursor: Message[] = [];
    for (let attempt = 0; !settled && backlogEvents.length > 0 && attempt < 3; attempt += 1) {
      const seen = backlogEvents;
      backlogEvents = [];
      routedAtOrBeforeCursor.push(...seen.filter((message) => isAtOrBeforeCursor(message.id, after)));
      if (!(await liveController.check())) return void await denyRequestAsync();
      const next = await getCanonicalRoomMessageCatchUp({
        roomId: projectId,
        after,
        limit,
        includePromptOnly,
        load: deps.getMessagesAfter ?? getMessagesAfter,
        startedAfterEvent: seen.at(-1)!.id,
      });
      if (!settled && next.messages.length > 0) {
        backlogPhase = false;
        await resolveCanonicalCatchUpAsync(next.messages, next.has_more);
        return;
      }
    }
    backlogPhase = false;
    if (!settled) {
      // Nothing is unseen after the cursor, so a routed update of an older
      // row is answered alone, as before; the response keeps the cursor.
      const routed = [...routedAtOrBeforeCursor, ...backlogEvents.filter((message) => isAtOrBeforeCursor(message.id, after))];
      backlogEvents = [];
      if (routed.length > 0) await resolveCanonicalEventAsync(routed.at(-1)!);
    }
  } catch (error) {
    if (!settled) {
      settled = true;
      await cleanup();
      respondWithInternalError(
        res,
        route,
        error,
        "Messages could not be fetched.",
      );
    }
  }
}

/** The rerouted messages a worker has not been given yet; injectable for tests. */
export interface LateRerouteStore {
  claim: typeof claimLateRerouteDeliveries;
  release: typeof releaseLateRerouteDeliveries;
  handedOver: typeof recordRerouteHandOver;
  load(roomId: string, messageId: string): Promise<Message | null>;
  /** The receipt authority's decision for this reader, as every delivery gets it. */
  activate(roomId: string, identity: LateRerouteIdentity, page: Message[]): Promise<Message[]>;
}

type LateRerouteIdentity = Parameters<typeof attachReceiptAuthorityActivations>[1];

const DEFAULT_LATE_REROUTE_STORE: LateRerouteStore = {
  claim: claimLateRerouteDeliveries,
  release: releaseLateRerouteDeliveries,
  handedOver: recordRerouteHandOver,
  load: (roomId, messageId) => getMessageById(roomId, messageId),
  activate: (roomId, identity, page) => attachReceiptAuthorityActivations(roomId, identity, page, { includeTaskOwnerLeases: false }),
};

/** A timer fires a little after the row is due, so the claim finds it due. */
const LATE_REROUTE_RECHECK_SLACK_MS = 250;

/** The reason this worker is asked to answer the message, or null when it is not asked. */
function activationReasonFor(message: unknown): string | null {
  const current = (message as { activation?: { for_current_agent?: { decision?: string; reason?: string } } })
    .activation?.for_current_agent;
  return current?.decision === "activate" ? current.reason ?? "" : null;
}

function isAtOrBeforeCursor(messageId: string, after: string | undefined): boolean {
  const cursor = after ? parseScopedId(after, "msg") : null;
  const number = parseScopedId(messageId, "msg");
  return cursor !== null && number !== null && number <= cursor;
}

function isMessageId(value: string): boolean {
  return parsePositivePgIntegerScopedId(value, "msg") !== null;
}
