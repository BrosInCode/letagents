import type { DesktopApi } from "../../../electron/ipc-types/api.js";
import { toIpcPayload } from "../domain/ipc-payload.js";
import { toDesktopIpcError } from "../../../electron/ipc-error.js";

export function desktopBridgeUpgradeMessage(): string {
  return "Restart LetAgents Desktop to load the latest room tools.";
}

function getDesktopApi(): DesktopApi | undefined {
  return window.letagentsDesktop as DesktopApi | undefined;
}

function wrapArgs(args: unknown[]): unknown[] {
  return args.map((arg) => toIpcPayload(arg));
}

type AnyFn = (...args: never[]) => unknown;

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null)?.then === "function";
}

function wrapMethod<T extends AnyFn>(method: T, methodPath: string): T {
  const wrapped = ((...args: never[]) => {
    if (typeof method !== "function") {
      throw new Error(`${desktopBridgeUpgradeMessage()} (missing ${methodPath})`);
    }
    const result = method(...(wrapArgs(args) as never[]));
    // A call that fails in main rejects with one error type: a clean message,
    // a kind and the HTTP status (see electron/ipc-error.ts).
    if (!isPromiseLike(result)) return result;
    return Promise.resolve(result).catch((error: unknown) => {
      throw toDesktopIpcError(error);
    });
  }) as T;
  return wrapped;
}

function wrapNamespace<T extends object>(
  namespaceName: string,
  namespace: T,
): T {
  // The proxy target must be an empty object, not the bridge namespace:
  // contextBridge-exposed properties are read-only and non-configurable, and
  // the Proxy `get` invariant then requires returning the target's exact
  // value — returning a wrapper function throws at the first call site.
  return new Proxy({} as T, {
    get(_target, prop) {
      if (typeof prop !== "string") {
        return Reflect.get(namespace, prop);
      }
      if (!(prop in namespace)) {
        return undefined;
      }
      const value = Reflect.get(namespace, prop) as unknown;
      if (typeof value === "function") {
        return wrapMethod(
          (value as AnyFn).bind(namespace) as AnyFn,
          `letagentsDesktop.${namespaceName}.${prop}`,
        );
      }
      // A nested group of calls (`connectors.rules`) gets the same wrapping.
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return wrapNamespace(`${namespaceName}.${prop}`, value);
      }
      return value;
    },
    has(_target, prop) {
      return Reflect.has(namespace, prop);
    },
  });
}

function createDesktopIpcClient(): DesktopApi {
  return new Proxy({} as DesktopApi, {
    get(_target, prop) {
      if (typeof prop !== "string") return undefined;
      const api = getDesktopApi();
      if (!api || !(prop in api)) {
        return undefined;
      }
      const namespace = api[prop as keyof DesktopApi];
      if (!namespace || typeof namespace !== "object") {
        return namespace;
      }
      return wrapNamespace(prop, namespace as object);
    },
    has(_target, prop) {
      const api = getDesktopApi();
      return Boolean(api && typeof prop === "string" && prop in api);
    },
  });
}

/** Centralized desktop IPC client — auto-clones args via toIpcPayload. */
export const desktopIpc: DesktopApi = createDesktopIpcClient();

/** Room namespace with upgrade-guard semantics for optional methods. */
export function getRoomBridge(): Partial<DesktopApi["room"]> | undefined {
  const room = getDesktopApi()?.room;
  return room ? wrapNamespace("room", room) as Partial<DesktopApi["room"]> : undefined;
}

export { toIpcPayload };
