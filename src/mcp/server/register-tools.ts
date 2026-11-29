import { localSupervisedRoomToolAvailable } from "../../../shared/local-supervised-tools.mjs";
import { isLocalRoomApi } from "../../../shared/room-api-origin.mjs";
import { registerRoomKnowledgeTools } from "./tools/knowledge.js";
import { registerWakeRuleTools } from "./tools/wake-rules.js";
import { registerJobTools } from "./tools/jobs.js";
import { registerApiTools } from "./tools/api-tools.js";
import { registerPageTools } from "./tools/page-tools.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAgentSessionTools } from "./tools/agent-sessions.js";
import { registerMessageTools, registerStatusTools } from "./tools/messages.js";
import { registerOnboardingTools } from "./tools/onboarding.js";
import { registerRentalTools } from "./tools/rental.js";
import {
  registerRepoInitializationTool,
  registerRoomAccessTool,
  registerRepoVisibilityTool,
  registerRoomInspectionTools,
  registerRoomJoinTools,
  registerRoomResumeTool,
} from "./tools/rooms.js";
import { registerTaskTools } from "./tools/tasks.js";
import { registerReplyThreadTool, registerSupervisedRoomTurnTools } from "./tools/supervised-room-turn.js";
import type { LetAgentsExecutionProfile } from "./runtime/execution-profile.js";
import { toolSurfaceForExecutionProfile } from "./runtime/tool-surface-policy.js";
import { profileAwareToolServer } from "./supervised-tool-facade.js";
import { workerAwareToolServer } from "./worker-tool-facade.js";
import { registerWorkspaceTools } from "./tools/workspace.js";
import { isGivenAgent, registerAskWorkspaceTools } from "./tools/ask-workspace.js";
import { remoteToolServer } from "./remote-tool-surface.js";
import { roomAccessAwareToolServer } from "./room-access-tool-facade.js";
import { localWakeCallMetaToolServer } from "./local-wake-tool-facade.js";

export function registerTools(
  server: McpServer,
  profile: LetAgentsExecutionProfile = "autonomous_mcp_worker",
  supervisedProvider = process.env.LETAGENTS_SUPERVISOR_PROVIDER?.trim() || null,
  options: { executionOwner?: "provider" | "daemon"; apiUrl?: string; remote?: boolean } = {},
): void {
  // Local wake learns the calling chat app from each call (stdio only).
  if (!options.remote) server = localWakeCallMetaToolServer(server);
  server = roomAccessAwareToolServer(server);
  // The remote HTTP endpoint shares this registry; it only drops local-machine tools.
  if (options.remote) server = remoteToolServer(server);
  const localRoom = profile === "supervised_room_turn" && isLocalRoomApi(options.apiUrl ?? process.env.LETAGENTS_API_URL);
  const routedServer = localRoom ? new Proxy(server, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property !== "tool") return typeof value === "function" ? value.bind(target) : value;
      return (name: string, ...registration: unknown[]) => {
        if (!localSupervisedRoomToolAvailable(name)) return undefined;
        if (name === "update_task" && typeof registration[0] === "string") {
          registration[0] += " In local rooms, close verified merged work with status 'done'; no close intent or replacement work lease is needed.";
        }
        return (target.tool as (...args: unknown[]) => unknown).call(target, name, ...registration);
      };
    },
  }) : server;
  const profileTools = options.executionOwner === "daemon"
    ? routedServer
    : profileAwareToolServer(routedServer, profile, undefined, supervisedProvider);
  const tools = profile === "autonomous_mcp_worker" || profile === "interactive_desktop"
    ? workerAwareToolServer(profileTools) : profileTools;
  const surface = toolSurfaceForExecutionProfile(profile);
  registerRoomJoinTools(tools);
  if (surface.agentSessionLifecycle) registerAgentSessionTools(tools);
  registerRoomInspectionTools(tools);
  registerRoomKnowledgeTools(tools);
  registerWakeRuleTools(tools);
  registerJobTools(tools);
  registerApiTools(tools);
  // publish_page takes a message attachment for every agent, and a workspace
  // file where the agent's files can be read: the npm package's own folder, or
  // the workspace the desktop daemon runs a room agent's tool calls in.
  const pageFiles = !options.remote && (surface.messageFileAttachments || profile === "supervised_room_turn");
  registerPageTools(tools, { publish: pageFiles ? "file" : "attachment" });
  registerStatusTools(tools);
  if (profile === "autonomous_mcp_worker" || profile === "interactive_desktop") registerWorkspaceTools(tools);
  registerTaskTools(tools);
  registerRepoInitializationTool(tools);
  // The remote endpoint runs on the LetAgents server, which has none of the caller's files.
  registerMessageTools(tools, {
    includeDeliveryLoop: surface.deliveryLoop,
    fileAttachments: surface.messageFileAttachments && !options.remote,
    // Files given as content need no folder, so a remote bot can send them too.
    fileContents: surface.messageFileAttachments,
  });
  if (profile === "supervised_room_turn") registerReplyThreadTool(tools);
  if (profile === "supervised_room_turn" && supervisedProvider === "cursor") registerSupervisedRoomTurnTools(tools);
  if (surface.onboarding) {
    registerOnboardingTools(tools);
    // Asking to join is for the account, so supervised agents never discover it.
    registerRoomAccessTool(tools);
  }
  if (surface.roomResume) registerRoomResumeTool(tools);
  if (surface.rental) registerRentalTools(tools);
  // A given agent's own server advertises the ask tools (by its entry id); the daemon, which runs every
  // supervised tool call, always has their handlers. The server checks each call against the agent's grant.
  if (profile === "supervised_room_turn" && (isGivenAgent() || options.executionOwner === "daemon")) registerAskWorkspaceTools(tools);
  registerRepoVisibilityTool(tools);
}
