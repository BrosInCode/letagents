import { EventEmitter } from "node:events";

process.env.DB_URL ??= "postgresql://test:test@127.0.0.1:1/test";
export const { registerRoomMessageRoutes } = await import("../routes/rooms/messages/index.js");
export const { createRoomEventBroker, RoomEventBroker } = await import("../server/room-event-broker.js");

export function createDeps() {
  const unused = async () => {
    throw new Error("not invoked");
  };

  const eventSources = {
    messageEvents: new EventEmitter(),
    taskEvents: new EventEmitter(),
    githubRoomEvents: new EventEmitter(),
    reasoningEvents: new EventEmitter(),
    artifactEvents: new EventEmitter(),
    rentalActivityEvents: new EventEmitter(),
    messageInfoEvents: new EventEmitter(),
    agentWorkEvents: new EventEmitter(),
    agentApprovalEvents: new EventEmitter(),
    executionDelegationEvents: new EventEmitter(),
  };

  return {
    ...eventSources,
    roomEventBroker: createRoomEventBroker(eventSources),
    roomMessageOverlayBatcher: {
      async prepare(input: {
        message: { thread?: { root_message_id: string } | null };
        targets: Array<{ accountId: string; accountAgentRouting: boolean }>;
      }) {
        return new Map(input.targets.map((target) => [target.accountId, {
          ...(input.message.thread ? {
            thread_read: {
              last_read_message_id: null,
              unread_count: 0,
              has_unread: false,
            },
          } : {}),
          ...(target.accountAgentRouting ? {
            account_agent_routing: {
              version: 1 as const,
              authority: "receipts" as const,
              recipient_agent_keys: [],
              recipient_agent_sessions: [],
              control_authorized: false,
            },
          } : {}),
        }]));
      },
      async prepareMany(input: {
        messages: Array<{ id: string; thread?: { root_message_id: string } | null }>;
        targets: Array<{ accountId: string; accountAgentRouting: boolean }>;
      }) {
        return new Map(input.messages.map((message) => [Number(message.id.slice(4)),
          new Map(input.targets.map((target) => [target.accountId, {
            ...(message.thread ? { thread_read: {
              last_read_message_id: null, unread_count: 0, has_unread: false,
            } } : {}),
            ...(target.accountAgentRouting ? { account_agent_routing: {
              version: 1 as const, authority: "receipts" as const,
              recipient_agent_keys: [], recipient_agent_sessions: [], control_authorized: false,
            } } : {}),
          }]))]));
      },
      close() {},
    },
    getMessageStreamCheckpoint: async () => ({ checkpoint: null, cursorExists: true }),
    resolveRequestProjectRepoAccessRoomName: async (_req: unknown, project: { id: string }) => project.id,
    reauthorizeGitRoomParticipant: async () => true,
    resolveCanonicalRoomRequestId: unused,
    resolveRoomOrReply: unused,
    requireParticipant: unused,
    parseOptionalAgentPromptKind: () => null,
    parseOptionalReplyToMessageId: (value: unknown) => typeof value === "string" ? value.trim() || null : null,
    parseOptionalThreadRootMessageId: (value: unknown) => typeof value === "string" ? value.trim() || null : null,
    shouldIncludePromptOnlyMessages: () => false,
    emitProjectMessage: unused,
    rememberRoomParticipantFromMessage: unused,
    rememberAccountRoom: async () => undefined,
  };
}

export const flushAsyncEvents = () => new Promise<void>((resolve) => setImmediate(resolve));

export function responseRecorder() {
  return {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
}
