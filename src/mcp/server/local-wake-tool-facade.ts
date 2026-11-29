import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runWithLocalWakeCallMeta } from "./runtime/local-wake/index.js";

function callMeta(args: unknown[]): unknown {
  const extra = args.at(-1);
  return extra && typeof extra === "object" && "signal" in extra ? (extra as { _meta?: unknown })._meta : undefined;
}

/**
 * Every tool call runs with its `_meta` in reach of local wake (Codex and
 * Antigravity name the chat there): `wake_up` learns the host, and one chat's
 * reads are told apart from another's. Registered for the stdio server only.
 */
export function localWakeCallMetaToolServer(server: McpServer): McpServer {
  return new Proxy(server, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      if (property !== "tool" && property !== "registerTool") return value.bind(target);
      return (name: string, ...registration: unknown[]) => {
        const callback = registration.at(-1);
        if (typeof callback !== "function") return value.call(target, name, ...registration);
        const noted = (...args: unknown[]) => runWithLocalWakeCallMeta(callMeta(args), () => callback(...args));
        return value.call(target, name, ...registration.slice(0, -1), noted);
      };
    },
  });
}
