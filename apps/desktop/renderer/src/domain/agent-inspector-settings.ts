import type {
  DesktopManagedAgentEffort,
  DesktopSupervisorAgentConfiguration,
  DesktopSupervisorRoomMove,
} from "../../../electron/ipc-types";
import { errorTextForMatching } from "./user-visible-error";

export type AgentInspectorConfigurationDraft = Pick<
  DesktopSupervisorAgentConfiguration,
  "model" | "reasoningEffort" | "charter" | "permissionProfileId" | "imageInput"
>;

export type AgentInspectorConfigurationResource = {
  status: "idle" | "loading" | "ready" | "refreshing" | "error" | "unavailable";
  configuration: DesktopSupervisorAgentConfiguration | null;
  draft: AgentInspectorConfigurationDraft | null;
  error: string | null;
};

export type AgentInspectorRoomMoveResource = {
  move: DesktopSupervisorRoomMove | null;
  status: "idle" | "loading" | "preparing" | "committing" | "recovering" | "error" | "unavailable";
  error: string | null;
};

export interface AgentInspectorConfigurationSaveSnapshot {
  entryId: string;
  daemonGeneration: number;
  expectedRevision: number;
  draft: AgentInspectorConfigurationDraft;
  draftVersion: number;
}

export interface AgentInspectorConfigurationApplySnapshot {
  entryId: string;
  daemonGeneration: number;
  expectedConfigurationRevision: number;
  preservedDraft: AgentInspectorConfigurationDraft;
}

export interface AgentInspectorSettingsFence {
  entryId: string;
  roomId: string;
  daemonGeneration: number;
  requestToken: number;
}

export interface AgentInspectorSettingsCoordinates {
  entryId: string | null;
  roomId: string;
  daemonGeneration: number | null;
  requestToken: number;
}

export const AGENT_INSPECTOR_RETIRE_CONFIRMATION =
  "This stops the agent. Its history and project files stay available.";

export const AGENT_INSPECTOR_ROOM_MOVE_UNAVAILABLE =
  "Moving agents between rooms is unavailable in this version. Update LetAgents and try again.";

export function snapshotConfigurationSave(
  resource: AgentInspectorConfigurationResource,
  draftVersion: number,
  daemonGeneration: number,
): AgentInspectorConfigurationSaveSnapshot | null {
  const configuration = resource.configuration;
  const draft = resource.draft;
  if (resource.status !== "ready" || !configuration || !draft || configuration.daemonGeneration !== daemonGeneration) return null;
  return {
    entryId: configuration.entryId,
    daemonGeneration,
    expectedRevision: configuration.configRevision,
    draft: { ...draft },
    draftVersion,
  };
}

export function settleConfigurationUpdate(
  resource: AgentInspectorConfigurationResource,
  draftVersion: number,
  snapshot: AgentInspectorConfigurationSaveSnapshot,
  configuration: DesktopSupervisorAgentConfiguration,
): { resource: AgentInspectorConfigurationResource; draftVersion: number } {
  const draftChanged = draftVersion !== snapshot.draftVersion;
  return {
    resource: {
      status: "ready",
      configuration,
      draft: draftChanged && resource.draft ? resource.draft : configurationDraft(configuration),
      error: null,
    },
    draftVersion: draftChanged ? draftVersion : draftVersion + 1,
  };
}

export function settleConfigurationConflict(
  resource: AgentInspectorConfigurationResource,
  snapshot: AgentInspectorConfigurationSaveSnapshot,
  configuration: DesktopSupervisorAgentConfiguration,
): AgentInspectorConfigurationResource {
  return {
    status: "ready",
    configuration,
    draft: resource.draft ?? snapshot.draft,
    error: null,
  };
}

export function agentInspectorSettingsFenceCurrent(
  fence: AgentInspectorSettingsFence,
  coordinates: AgentInspectorSettingsCoordinates,
): boolean {
  return fence.entryId === coordinates.entryId
    && fence.roomId === coordinates.roomId
    && fence.daemonGeneration === coordinates.daemonGeneration
    && fence.requestToken === coordinates.requestToken;
}

export function supervisorGenerationIsCurrent(previousGeneration: number | null, nextGeneration: number): boolean {
  return previousGeneration === null || nextGeneration >= previousGeneration;
}

export function isStaleDaemonGenerationError(error: unknown): boolean {
  const message = errorTextForMatching(error);
  return /stale daemon generation|stale or invalid|changed generation/i.test(message);
}

export function configurationDraft(configuration: DesktopSupervisorAgentConfiguration): AgentInspectorConfigurationDraft {
  return {
    model: configuration.model,
    reasoningEffort: configuration.reasoningEffort,
    charter: configuration.charter,
    permissionProfileId: configuration.permissionProfileId,
    ...(configuration.imageInput === undefined ? {} : { imageInput: configuration.imageInput }),
  };
}

/**
 * A short label for lists and headers: the owner saved another access level
 * that the running agent does not have yet. The title says when it will: an
 * agent that gets its messages from LetAgents switches when its turn ends.
 */
export function permissionPendingBadge(deliveryMode?: string): { label: string; title: string } {
  return {
    label: "Settings pending",
    title: deliveryMode === "daemon_inbox"
      ? "You changed this agent's access level. It applies when the current turn ends, or when the agent restarts."
      : "You changed this agent's access level. It applies the next time the agent starts.",
  };
}

/**
 * What the Permissions section says about when a choice reaches the agent. An
 * agent that gets its messages from LetAgents switches as soon as it is idle,
 * and a turn that is running is not stopped. Any other agent switches when it
 * starts again.
 */
export function permissionTimingNote(deliveryMode: string | undefined, pending = false): string {
  const live = deliveryMode === "daemon_inbox";
  if (pending) {
    return live
      ? "Your new access level is saved. The agent switches to it when its current turn ends, or when it restarts."
      : "Your new access level is saved. The agent gets it the next time it starts.";
  }
  return live
    ? "Choose what the agent can access. A new level applies as soon as the agent is idle. A turn that is running is not stopped."
    : "Choose what the agent can access the next time it starts.";
}

/**
 * Only an Open Model agent asks: its model is whatever the owner set, and a
 * model that cannot read images gets an error text in each image's place.
 */
export const IMAGE_INPUT_TITLE = "This model can read images";
export const IMAGE_INPUT_DESCRIPTION = "When this is on, the agent gets the images that people attach to the message that wakes it. Turn it on only if your model accepts image input. It applies the next time the agent starts.";

export function configurationHasRuntimeLag(configuration: DesktopSupervisorAgentConfiguration | null): boolean {
  return Boolean(configuration && configuration.runtimeConfigurationRevision < configuration.configRevision);
}

/**
 * What changes when the daemon replaces or restarts an agent's runtime. The
 * entry does not carry configuration revisions, so an open Settings panel
 * re-reads its saved configuration when this value changes while it still
 * shows a runtime lag.
 */
export function agentInspectorRuntimeSignature(entry: {
  observedState: string;
  runtimeGenerationId?: string | null;
  executionGenerationId: string | null;
  providerPid: number | null;
  permissionPending?: true;
}): string {
  return JSON.stringify([entry.observedState, entry.runtimeGenerationId ?? null,
    entry.executionGenerationId, entry.providerPid, entry.permissionPending ?? false]);
}

/**
 * Take the runtime revision from a fresh read without touching the draft. A
 * read that shows another saved revision belongs to the conflict flow, not here.
 */
export function settleConfigurationRuntimeRefresh(
  resource: AgentInspectorConfigurationResource,
  fresh: DesktopSupervisorAgentConfiguration,
): AgentInspectorConfigurationResource {
  const current = resource.configuration;
  if (resource.status !== "ready" || !current || current.entryId !== fresh.entryId
    || current.daemonGeneration !== fresh.daemonGeneration || current.configRevision !== fresh.configRevision
    || current.runtimeConfigurationRevision === fresh.runtimeConfigurationRevision) return resource;
  return { ...resource, configuration: { ...current, runtimeConfigurationRevision: fresh.runtimeConfigurationRevision } };
}

export function snapshotConfigurationApply(
  resource: AgentInspectorConfigurationResource,
  entryId: string,
): AgentInspectorConfigurationApplySnapshot | null {
  const configuration = resource.configuration;
  const draft = resource.draft;
  if (resource.status !== "ready" || !configuration || !draft
    || configuration.entryId !== entryId || !configurationHasRuntimeLag(configuration)) return null;
  return {
    entryId,
    daemonGeneration: configuration.daemonGeneration,
    expectedConfigurationRevision: configuration.configRevision,
    preservedDraft: { ...draft },
  };
}

export function settleConfigurationAlreadyApplied(
  resource: AgentInspectorConfigurationResource,
  expectedConfigurationRevision: number,
): AgentInspectorConfigurationResource {
  const configuration = resource.configuration;
  if (!configuration || configuration.configRevision !== expectedConfigurationRevision) return resource;
  return {
    ...resource,
    configuration: {
      ...configuration,
      runtimeConfigurationRevision: expectedConfigurationRevision,
    },
  };
}

export function agentInspectorProviderSupportsEffort(providerId: string | null | undefined): boolean {
  return providerId === "codex" || providerId === "claude-code" || providerId === "antigravity";
}

/**
 * The effort choices the inspector offers. An Antigravity model lists its own
 * thinking levels (`supportedEfforts`); one that lists none takes no effort.
 * The saved effort stays listed so it can be seen and changed.
 */
export function inspectorEffortChoices(
  providerId: string | null | undefined,
  model: { supportedEfforts?: readonly string[] } | null | undefined,
  savedEffort: string | null | undefined,
): Array<{ value: "" | DesktopManagedAgentEffort; label: string }> {
  if (providerId !== "antigravity") return inspectorEffortOptions;
  const supported = new Set(model?.supportedEfforts ?? []);
  return inspectorEffortOptions.filter((option) => option.value === "" || supported.has(option.value) || option.value === savedEffort);
}

export function roomMovePresentation(move: DesktopSupervisorRoomMove): { label: string; detail: string; terminal: boolean } {
  switch (move.phase) {
    case "prepared": return { label: "Move saved", detail: "Ready to move. The agent is still in its current room.", terminal: false };
    case "waiting_for_current_turn": return { label: "Waiting for current work", detail: "The move will continue when the agent can safely pause its current work.", terminal: false };
    case "joining_destination": return { label: "Joining destination", detail: "Connecting to the new room. The agent still belongs to its current room.", terminal: false };
    case "membership_committed": return { label: "Finishing move", detail: "The agent has joined the new room and is getting ready to receive messages.", terminal: false };
    case "rotating_credentials": return { label: "Updating room access", detail: "Removing access to the previous room before starting work in the new one.", terminal: false };
    case "bootstrapping_destination_tail": return { label: "Loading the new room", detail: "Loading recent messages before the agent starts receiving new ones.", terminal: false };
    case "active": return { label: "Moved", detail: "The agent is connected to the new room.", terminal: true };
    case "failed": return { label: "Move failed", detail: move.error || "The move did not complete. Try moving the agent again.", terminal: true };
    case "rollback_required": return { label: "Recovery required", detail: move.error || "LetAgents is checking which room the agent belongs to before continuing.", terminal: false };
  }
}

export function recoveredRoomMoveState(move: DesktopSupervisorRoomMove | null): {
  resource: AgentInspectorRoomMoveResource;
  shouldPoll: boolean;
  refreshAgents: boolean;
} {
  if (!move) return {
    resource: { status: "idle", move: null, error: null },
    shouldPoll: false,
    refreshAgents: false,
  };
  const presentation = roomMovePresentation(move);
  if (move.phase === "active") return {
    resource: { status: "idle", move: null, error: null },
    shouldPoll: false,
    refreshAgents: true,
  };
  return {
    resource: {
      status: presentation.terminal || move.phase === "prepared" ? "idle" : "recovering",
      move,
      error: move.phase === "failed" ? presentation.detail : null,
    },
    shouldPoll: !presentation.terminal && move.phase !== "prepared",
    refreshAgents: false,
  };
}

export const inspectorEffortOptions: Array<{ value: "" | DesktopManagedAgentEffort; label: string }> = [
  { value: "", label: "Provider default" },
  { value: "low", label: "Low" }, { value: "medium", label: "Medium" },
  { value: "high", label: "High" }, { value: "xhigh", label: "Extra high" }, { value: "max", label: "Max" },
];
