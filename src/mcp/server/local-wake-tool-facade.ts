import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { noteLocalWakeCallMeta } from "./runtime/local-wake/index.js";

function callMeta(args: unknown[]): unknown {
  const extra = args.at(-1);
  return extra && typeof extra === "object" && "signal" in extra ? (extra as { _meta?: unknown })._meta : undefined;
}

/**
 * Every tool call tells local wake which chat app it came from (Codex and
 * Antigravity name the chat in the call's `_meta`), so `wake_up` can say the
 * agent is woken in its chat. Registered for the stdio server only.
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
        const noted = (...args: unknown[]) => {
          noteLocalWakeCallMeta(callMeta(args));
          return callback(...args);
        };
        return value.call(target, name, ...registration.slice(0, -1), noted);
      };
    },
  });
}
