import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { createRenderer, ssrContextKey } from "vue";

/** Answers of the desktop bridge by name, such as `auth.getStatus`; every other call resolves empty. */
export type BridgeAnswers = Record<string, (...args: any[]) => unknown>;

/** Mounts the real App.vue on a stub desktop bridge. It draws nothing: `state` holds the names of its setup. */
export async function mountApp(answers: BridgeAnswers = {}) {
  const calls: string[] = [];
  // Subscriptions (onX) hand back an unsubscribe function.
  const method = (path: string) => new Proxy(function () {}, {
    apply: (_target, _this, args) => {
      calls.push(path);
      return /\.on[A-Z]/.test(path) ? () => {} : Promise.resolve(answers[path]?.(...args));
    },
  });
  const namespace = (path: string) => new Proxy({}, {
    get: (_target, key) => (typeof key === "symbol" || key === "then" ? undefined : method(`${path}.${String(key)}`)),
    has: () => true,
  });
  const bridge = new Proxy({}, {
    get: (_target, key) => (typeof key === "symbol" || key === "then" ? undefined : namespace(String(key))),
    has: () => true,
  });
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  };
  const element = () => ({ style: {}, setAttribute() {}, appendChild() {}, content: {}, classList: { add() {}, remove() {} } });
  const globals = globalThis as Record<string, unknown>;
  const previous = { window: globals.window, document: globals.document, localStorage: globals.localStorage };
  const onUnhandled = () => {};
  process.on("unhandledRejection", onUnhandled);
  const window = Object.assign(new EventTarget(), {
    letagentsDesktop: bridge, localStorage,
    setInterval: () => 1, clearInterval: () => {}, setTimeout, clearTimeout,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  Object.assign(globals, {
    window,
    document: {
      hasFocus: () => true, hidden: false, visibilityState: "visible",
      addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
      documentElement: { style: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, dataset: {} },
      body: { style: {}, appendChild() {}, classList: { add() {}, remove() {} } }, head: { appendChild() {} },
      createElement: element, createElementNS: element, createTextNode: () => ({}), createComment: () => ({}),
    },
    localStorage,
  });
  const vite = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), appType: "custom", logLevel: "silent", server: { middlewareMode: true } });
  const close = async () => {
    await vite.close();
    process.off("unhandledRejection", onUnhandled);
    Object.assign(globals, previous);
  };
  try {
    const App = (await vite.ssrLoadModule("/renderer/src/App.vue")).default;
    const errors: string[] = [];
    const renderer = createRenderer<any, any>({
      patchProp() {}, insert() {}, remove() {}, createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
      setText() {}, setElementText() {}, parentNode: () => null, nextSibling: () => null, setScopeId() {}, cloneNode: (node: unknown) => node,
    });
    const app = renderer.createApp(App);
    app.provide(ssrContextKey, { modules: new Set() });
    app.config.errorHandler = (error, _instance, info) => { errors.push(`${info}: ${error instanceof Error ? error.message : String(error)}`); };
    app.config.warnHandler = () => {};
    app.mount({});
    const state = (app as unknown as { _instance: { setupState: Record<string, any> } })._instance.setupState;
    return { calls, close, errors, state, unmount: () => app.unmount(), window };
  } catch (error) {
    await close();
    throw error;
  }
}
