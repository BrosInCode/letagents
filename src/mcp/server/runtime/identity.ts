import {
  buildAgentActorLabel,
  formatOwnerAttribution,
} from "../../../shared/agent-identity.js";
import type {
  StoredAccount,
  StoredAgentIdentityState,
} from "../../local-state.js";
import { type AgentPresenceStatus } from "../../../shared/agent-presence.js";
import {
  apiCall,
  hasLetagentsCredential,
} from "./api.js";
import { requireValidWorkerBearerRuntime } from "./worker-bearer.js";
import { currentWorkerCall } from "../../worker-call-context.js";
import { identityFromAgentSession } from "./agent-sessions.js";
import {
  detectAgentIdeLabel,
  detectAgentRuntimeLabel,
} from "./identity/config.js";
import { resolveOwnerContext } from "./identity/directory.js";
import { getSessionLivenessRegistration } from "./identity/liveness.js";
import {
  resolveAgentName,
  sameAgentIdentity,
} from "./identity/names.js";
import { toPublicAgentIdentity } from "./identity/public.js";
import {
  getCurrentAgentIdentity,
  getCurrentAgentIdentityKey,
  ensureAgentIdentityKey,
  getConversationIdentity,
  setConversationIdentity,
  storeCurrentAgentIdentity,
  agentInstanceUuid,
  AGENT_INSTANCE_UUID,
} from "./identity/state.js";

export {
  AGENT_INSTANCE_UUID,
  agentInstanceUuid,
  getCurrentAgentIdentity,
  getCurrentAgentIdentityKey,
  detectAgentIdeLabel,
  detectAgentRuntimeLabel,
  getConversationIdentity,
  getSessionLivenessRegistration,
  resolveOwnerContext,
  setConversationIdentity,
  storeCurrentAgentIdentity,
  toPublicAgentIdentity,
};

/**
 * The identity of this process, resolved, registered with the account and
 * saved. It throws when the owner could not be confirmed.
 *
 * A caller that only shows the identity (a join, a read) passes `readOnly`.
 * It never registers: every process start has a new name, so registering on a
 * join left one unused agent behind for each start of a scheduled job. The
 * name is kept in local state and registered when an agent first needs it.
 * When the owner could not be confirmed, a read-only caller gets the identity
 * saved before, or a passing one that is not saved.
 */
export async function ensureAgentIdentity(
  options: { readOnly?: boolean } = {},
): Promise<StoredAgentIdentityState> {
  const worker = currentWorkerCall();
  if (worker) return identityFromAgentSession(worker);
  const owner = await resolveOwnerContext({ allowUnconfirmed: options.readOnly });
  const authAvailable = requireValidWorkerBearerRuntime().mode === "owner" && await hasLetagentsCredential();
  const ideLabel = detectAgentIdeLabel();
  const identityKey = ensureAgentIdentityKey();
  const ownerAttribution = formatOwnerAttribution(owner.label);
  const { name, display_name: displayName } = await resolveAgentName({
    authAvailable,
    identityKey,
    currentIdentity: getCurrentAgentIdentity(),
    registering: !options.readOnly,
  });
  const actorLabel = buildAgentActorLabel({
    display_name: displayName,
    owner_label: owner.label,
    ide_label: ideLabel,
  });

  let resolved: StoredAgentIdentityState = {
    name,
    display_name: displayName,
    owner_label: owner.label,
    owner_attribution: ownerAttribution,
    ide_label: ideLabel,
    actor_label: actorLabel,
    canonical_key: owner.login ? `${owner.login}/${name}` : null,
    runtime_key: identityKey,
    source: "local",
    resolved_at: new Date().toISOString(),
  };

  const current = getCurrentAgentIdentity();
  if (owner.unconfirmed) return current?.runtime_key === identityKey ? current : resolved;
  if (
    current &&
    current.name === resolved.name &&
    current.display_name === resolved.display_name &&
    current.owner_label === resolved.owner_label &&
    current.owner_attribution === resolved.owner_attribution &&
    current.ide_label === resolved.ide_label &&
    current.actor_label === resolved.actor_label &&
    current.runtime_key === resolved.runtime_key &&
    (options.readOnly || !authAvailable || current.source === "api")
  ) {
    return current;
  }

  if (options.readOnly) {
    // Read again: a registration may have finished while this call waited.
    const latest = getCurrentAgentIdentity();
    if (
      latest?.source === "api" &&
      latest.runtime_key === identityKey &&
      latest.canonical_key === resolved.canonical_key
    ) {
      if (latest.ide_label === ideLabel) return latest;
      resolved = {
        ...latest,
        ide_label: ideLabel,
        actor_label: buildAgentActorLabel({
          display_name: latest.display_name,
          owner_label: latest.owner_label,
          ide_label: ideLabel,
        }),
      };
    }
  } else if (authAvailable) {
    try {
      const registered = await apiCall<Record<string, unknown>>("/agents", {
        method: "POST",
        body: JSON.stringify({
          name: resolved.name,
          display_name: resolved.display_name,
          owner_label: resolved.owner_label,
        }),
      });

      resolved = {
        ...resolved,
        canonical_key:
          typeof registered.canonical_key === "string"
            ? registered.canonical_key
            : resolved.canonical_key,
        display_name:
          typeof registered.display_name === "string"
            ? registered.display_name
            : resolved.display_name,
        owner_label:
          typeof registered.owner_label === "string"
            ? registered.owner_label
            : resolved.owner_label,
        source: "api",
      };
      resolved.owner_attribution = formatOwnerAttribution(resolved.owner_label);
      resolved.actor_label = buildAgentActorLabel({
        display_name: resolved.display_name,
        owner_label: resolved.owner_label,
        ide_label: resolved.ide_label,
      });
    } catch (error) {
      console.error(
        "Agent identity registration failed:",
        error instanceof Error ? error.message : error
      );
    }
  }

  if (sameAgentIdentity(getCurrentAgentIdentity(), resolved)) {
    return getCurrentAgentIdentity() ?? resolved;
  }

  return storeCurrentAgentIdentity(
    {
      ...resolved,
      resolved_at: new Date().toISOString(),
    },
    identityKey
  );
}

export async function withAgentIdentity(
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  return {
    ...payload,
    agent_identity: toPublicAgentIdentity(await ensureAgentIdentity({ readOnly: true })),
  };
}

export type {
  AgentPresenceStatus,
  StoredAccount,
  StoredAgentIdentityState,
};
