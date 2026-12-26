import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileScript, compileTemplate, parse } from "@vue/compiler-sfc";
import { renderToString } from "@vue/server-renderer";
import { transformSync } from "esbuild";
import * as Vue from "vue";
import { createRenderer, createSSRApp, defineComponent, h, nextTick, ssrContextKey, type Component } from "vue";
import { createServer, type ViteDevServer } from "vite";
import {
  repoCollaboratorRequiredBody,
  roomMembershipRequiredBody,
} from "../../../../shared/room-membership.mjs";
import type {
  DesktopAccountRoomJoinRequest,
  DesktopRoomAccess,
  RoomJoinRequestSummary,
} from "../../electron/ipc-types";

// The 403 bodies come from the shared module, as the server builds them; the
// real refusals only reach the app once the server turns the rule on.

interface HostNode {
  type?: string; text: string; children: HostNode[]; parent: HostNode | null; props: Record<string, unknown>;
  nodeType: number; readonly parentNode: HostNode | null; style: Record<string, string>;
  addEventListener: () => void; removeEventListener: () => void; focus: () => void;
}
function hostNode(type?: string, text = ""): HostNode {
  const node: HostNode = { type, text, children: [], parent: null, props: {}, nodeType: type ? 1 : 3,
    get parentNode() { return node.parent; }, style: {}, addEventListener: () => undefined, removeEventListener: () => undefined, focus: () => undefined };
  return node;
}
const renderer = createRenderer<HostNode, HostNode>({
  patchProp(node, key, _previous, next) { node.props[key] = next; },
  insert(child, parent, anchor) {
    if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1);
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    if (index >= 0) parent.children.splice(index, 0, child); else parent.children.push(child);
    child.parent = parent;
  },
  remove(child) { child.parent?.children.splice(child.parent.children.indexOf(child), 1); child.parent = null; },
  createElement: (type) => hostNode(type),
  createText: (text) => hostNode(undefined, text),
  createComment: (text) => hostNode(undefined, text),
  setText(node, text) { node.text = text; },
  setElementText(node, text) { node.children = [hostNode(undefined, text)]; },
  parentNode: (node) => node.parent,
  nextSibling: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
});
const descendants = (node: HostNode): HostNode[] => [node, ...node.children.flatMap(descendants)];
const text = (node: HostNode) => descendants(node).map((child) => child.text).join("");
const button = (root: HostNode, label: string) => descendants(root).find((node) => node.type === "button" && text(node).trim() === label);
async function click(root: HostNode, label: string): Promise<void> {
  const target = button(root, label);
  assert.ok(target, `the ${label} button is shown`);
  await (target.props.onClick as () => Promise<void> | void)();
  for (let tick = 0; tick < 6; tick += 1) await nextTick();
}
const flush = async () => { for (let tick = 0; tick < 6; tick += 1) { await new Promise((resolve) => setImmediate(resolve)); await nextTick(); } };

let vite: ViteDevServer;
let AuthOnboardingView: Component;
let RoomJoinAccess: Component;
let RoomMembers: Component;
let InboxView: Component;
let joinRequestsStore: typeof import("../src/composables/useRoomJoinRequests");
let roomAccessChangedKey: symbol;
let sessionModule: typeof import("../src/composables/app/useAppSession");

/** Gives a component loaded for SSR the client render function this host renderer needs. */
async function useClientRender(component: Component, path: string, vue: Record<string, unknown> = Vue): Promise<void> {
  const source = await readFile(path, "utf8");
  const descriptor = parse(source, { filename: path }).descriptor;
  const script = compileScript(descriptor, { id: path });
  const compiled = compileTemplate({ source: descriptor.template!.content, filename: path, id: path,
    compilerOptions: { bindingMetadata: script.bindings } });
  assert.deepEqual(compiled.errors, []);
  const code = compiled.code
    .replace(/^import \{([\s\S]*?)\} from "vue"\n/, (_match, bindings: string) => `const {${bindings.replace(/\s+as\s+/g, ": ")}} = vue\n`)
    .replace("export function render", "function render");
  (component as { render?: unknown }).render = Function("vue", `${transformSync(code, { loader: "ts" }).code}\nreturn render;`)(vue);
}

const desktopRoot = (relative: string) => fileURLToPath(new URL(`../${relative}`, import.meta.url));

before(async () => {
  Object.assign(globalThis, { document: { addEventListener: () => undefined, removeEventListener: () => undefined, hidden: false } });
  vite = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), appType: "custom", logLevel: "silent", server: { middlewareMode: true } });
  AuthOnboardingView = (await vite.ssrLoadModule("/renderer/src/components/desktop/content/AuthOnboardingView.vue")).default;
  RoomJoinAccess = (await vite.ssrLoadModule("/renderer/src/components/desktop/content/RoomJoinAccess.vue")).default;
  RoomMembers = (await vite.ssrLoadModule("/renderer/src/components/desktop/content/room-shell/RoomMembers.vue")).default;
  InboxView = (await vite.ssrLoadModule("/renderer/src/components/desktop/content/InboxView.vue")).default;
  joinRequestsStore = await vite.ssrLoadModule("/renderer/src/composables/useRoomJoinRequests.ts") as typeof joinRequestsStore;
  roomAccessChangedKey = (await vite.ssrLoadModule("/renderer/src/composables/roomAccessChanged.ts")).roomAccessChangedKey;
  sessionModule = await vite.ssrLoadModule("/renderer/src/composables/app/useAppSession.ts") as typeof sessionModule;
  const ChatAvatar = (await vite.ssrLoadModule(fileURLToPath(new URL("../../../../shared/ui/ChatAvatar.vue", import.meta.url)))).default;
  await useClientRender(ChatAvatar, fileURLToPath(new URL("../../../../shared/ui/ChatAvatar.vue", import.meta.url)));
  await useClientRender(RoomJoinAccess, desktopRoot("src/components/desktop/content/RoomJoinAccess.vue"));
  const TransitionPassThrough = defineComponent((_props, { slots }) => () => slots.default?.());
  await useClientRender(AuthOnboardingView, desktopRoot("src/components/desktop/content/AuthOnboardingView.vue"), { ...Vue, Transition: TransitionPassThrough });
  await useClientRender(RoomMembers, desktopRoot("src/components/desktop/content/room-shell/RoomMembers.vue"));
  for (const relative of ["inbox/InboxLayout.vue", "inbox/InboxResponse.vue"]) {
    const path = fileURLToPath(new URL(`../../../../shared/ui/${relative}`, import.meta.url));
    await useClientRender((await vite.ssrLoadModule(path)).default, path);
  }
  const ListPassThrough = defineComponent((_props, { slots }) => () => h("div", slots.default?.()));
  await useClientRender(InboxView, desktopRoot("src/components/desktop/content/InboxView.vue"), { ...Vue, TransitionGroup: ListPassThrough });
});

after(async () => { await vite?.close(); });

function membershipAccess(joinRequest: RoomJoinRequestSummary | null, displayName = "Design room"): DesktopRoomAccess {
  const body = roomMembershipRequiredBody({ room_id: "design-room", display_name: displayName, join_request: joinRequest });
  return { status: "membership_required", title: "Ask to join this room", message: body.message, roomIdentifier: body.room_id,
    deviceFlowUrl: null, code: body.code, httpStatus: 403, displayName: body.display_name, joinRequest: body.join_request };
}

const account = { id: "acct_me", provider: "github", providerUserId: "1", login: "ada", displayName: "Ada", avatarUrl: null };
const authStatus = { authenticated: true, account, pendingDeviceAuth: null, error: null };
const pending: RoomJoinRequestSummary = { id: "rjr_1", state: "pending", created_at: new Date(Date.now() - 5 * 60_000).toISOString(), decided_at: null, retry_after: null };

async function renderGate(access: DesktopRoomAccess, roomLabel: string | null = "design-room"): Promise<string> {
  const app = createSSRApp({ render: () => h(AuthOnboardingView, { access, authStatus, busy: false, feedback: null, roomLabel, sidebarMode: "expanded" }) });
  return renderToString(app);
}

test("the gate names a members-only room by its own name and offers Ask to join", async () => {
  const html = await renderGate(membershipAccess(null));
  assert.match(html, /data-access-state="membership"/);
  assert.match(html, /Design room/, "the refusal's room name replaces the bare identifier");
  assert.match(html, /members only/);
  assert.match(html, /Ask to join this room/);
  assert.match(html, /Only members can open this room/);
  assert.match(html, />\s*Ask to join\s*</);
  assert.match(html, />\s*Check again\s*</);
});

test("the gate shows a pending request with Cancel, and a declined one with its wait", async () => {
  const waiting = await renderGate(membershipAccess(pending));
  assert.match(waiting, /Waiting for an admin/);
  assert.match(waiting, /You asked to join 5 min ago/);
  assert.match(waiting, /Cancel request/);
  assert.doesNotMatch(waiting, />\s*Ask to join\s*</);

  const declinedAt = new Date().toISOString();
  const retryAfter = new Date(Date.now() + 30 * 60_000).toISOString();
  const declined = await renderGate(membershipAccess({ ...pending, state: "declined", decided_at: declinedAt, retry_after: retryAfter }));
  assert.match(declined, /An admin declined your request/);
  assert.match(declined, /You can ask again in (30|29) min/);
  assert.match(declined, /<button[^>]*disabled[^>]*>\s*Ask again\s*</, "Ask again waits for the end of the wait");

  const over = await renderGate(membershipAccess({ ...pending, state: "declined", decided_at: declinedAt, retry_after: new Date(Date.now() - 1000).toISOString() }));
  assert.match(over, /An admin declined your last request. You can ask again./);
  assert.match(over, /<button(?![^>]*disabled)[^>]*>\s*Ask again\s*</);
});

test("a public-repo refusal sends the person to a repository admin, with no join request", async () => {
  const body = repoCollaboratorRequiredBody({ room_id: "github.com/acme/app" });
  const html = await renderGate({ status: "repo_collaborator_required", title: "", message: body.message, roomIdentifier: body.room_id,
    deviceFlowUrl: null, code: body.code, httpStatus: 403 }, "github.com/acme/app");
  assert.match(html, /data-access-state="repo_collaborator"/);
  assert.match(html, /Ask a repository admin to add you on GitHub/);
  assert.match(html, /Only people with a role on this GitHub repository can open its room/);
  assert.doesNotMatch(html, /Ask to join/);
  assert.match(html, />\s*Check again\s*</);
});

test("a focus room refused to a non-member asks for the main room's link instead of a request", async () => {
  const body = roomMembershipRequiredBody({ room_id: "focus_61" });
  const html = await renderGate({ status: "membership_required", title: "", message: body.message, roomIdentifier: "focus_61",
    deviceFlowUrl: null, code: body.code, httpStatus: 403, displayName: null, joinRequest: null }, "focus_61");
  assert.match(html, /Ask for the main room&#39;s link|Ask for the main room's link/);
  assert.doesNotMatch(html, /Ask to join/);
  assert.match(html, />\s*Check again\s*</);
});

const githubUnavailable = (): DesktopRoomAccess => ({ status: "unavailable", title: "GitHub is not answering",
  message: "GitHub did not answer the repository access check. Please retry.", roomIdentifier: "github.com/acme/app",
  deviceFlowUrl: null, code: "REPO_ACCESS_UNAVAILABLE", httpStatus: 503 });

test("GitHub not answering shows its own words and a 30 s retry", async () => {
  const html = await renderGate(githubUnavailable(), "github.com/acme/app");
  assert.match(html, /GitHub is not answering/);
  assert.match(html, /because GitHub did not answer/);
  // The view reads its clock before it sets the deadline, so the seconds can round up by one.
  assert.match(html, /retrying in\s*<b[^>]*>(30|31)<\/b>/, "the first check waits the 30 s the server asks for");
  assert.doesNotMatch(html, /couldn&#39;t reach the room server|couldn't reach the room server/);
  assert.doesNotMatch(html, /Ask a repository admin/);
  const other = await renderGate({ ...githubUnavailable(), title: "Room unavailable", code: null, httpStatus: 502 }, "github.com/acme/app");
  assert.match(other, /retrying in\s*<b[^>]*>(8|9)<\/b>/, "other failures keep their 8 s first retry");
});

test("a retry whose answer is GitHub not answering starts the 30 s backoff", async () => {
  Object.assign(globalThis, { window: { setInterval: () => 0, clearInterval: () => undefined, matchMedia: () => ({ matches: false }) } });
  const access = Vue.ref<DesktopRoomAccess>({ ...githubUnavailable(), title: "Room unavailable", code: null, httpStatus: 502 });
  const { root, app } = mount(AuthOnboardingView, () => ({ access: access.value, authStatus, busy: false, feedback: null,
    roomLabel: "github.com/acme/app", sidebarMode: "expanded" }));
  try {
    await flush();
    const countdown = () => text(descendants(root).find((node) => node.props["data-testid"] === "auth-retry-countdown")!);
    // The view's clock does not tick here, so a second may round up.
    assert.match(countdown(), /^(8|9)$/);
    access.value = githubUnavailable();
    await flush();
    assert.match(countdown(), /^(30|31)$/, "the 503 answer re-arms the retry with its own 30 s backoff");
  } finally { app.unmount(); }
});

test("a retry keeps the failed room's card on screen and says it is retrying", async () => {
  Object.assign(globalThis, { window: { setInterval: () => 0, clearInterval: () => undefined, matchMedia: () => ({ matches: false }) } });
  const access = Vue.ref<DesktopRoomAccess>({ ...githubUnavailable(), title: "Room unavailable", code: null, httpStatus: 502 });
  const pending = Vue.ref(false);
  const { root, app } = mount(AuthOnboardingView, () => ({ access: access.value, authStatus, busy: false, feedback: null,
    snapshotPending: pending.value, roomLabel: "github.com/acme/app", sidebarMode: "expanded" }));
  const byTestId = (id: string) => descendants(root).find((node) => node.props["data-testid"] === id);
  try {
    await flush();
    assert.ok(byTestId("auth-access-panel"), "the failure shows its card");
    pending.value = true;
    await flush();
    assert.ok(byTestId("auth-access-panel"), "the retry does not swap the card for the first-load ink");
    assert.equal(byTestId("ink-room-loader"), undefined);
    assert.match(text(root), /This room didn.t load/);
    assert.match(text(root), /Retrying…/);
  } finally { app.unmount(); }
});

test("the Join room window opens a members-only room, so its card can ask to join", async () => {
  const { useDesktopNewRoomModal } = await vite.ssrLoadModule("/renderer/src/composables/useDesktopNewRoomModal.ts") as typeof import("../src/composables/useDesktopNewRoomModal");
  const refused = { roomIdentifier: "design-room", access: membershipAccess(null), room: null };
  const opened: unknown[] = [];
  Object.assign(globalThis, { window: { matchMedia: () => ({ matches: false }), letagentsDesktop: { room: {
    getSnapshot: async () => refused,
  } } } });
  const modal = useDesktopNewRoomModal({ openRoomSnapshot: (snapshot) => opened.push(snapshot), setRepoStatus: () => undefined });
  modal.newRoomModalOpen.value = true;
  modal.newRoomJoinCode.value = "ABCX-7291";
  await modal.joinRoomCodeFromModal();
  assert.equal(opened.length, 1, "the refused room opens, and its card offers Ask to join");
  assert.equal((opened[0] as typeof refused).access.status, "membership_required");
  assert.equal(modal.newRoomModalOpen.value, false);
  assert.notEqual(modal.newRoomStep.value, "error", "no dead-end error step");
});

function installBridge(roomMembers: Record<string, (...args: never[]) => unknown>): void {
  Object.assign(globalThis, { window: { matchMedia: () => ({ matches: false }), letagentsDesktop: { roomMembers } } });
}

function mount(component: Component, props: () => Record<string, unknown>, provides: Array<[symbol | string, unknown]> = []) {
  const root = hostNode("root");
  const app = renderer.createApp(defineComponent(() => () => h(component, props())));
  app.provide(ssrContextKey, { modules: new Set<string>() });
  for (const [key, value] of provides) app.provide(key, value);
  app.mount(root);
  return { root, app };
}

test("Ask to join shows Waiting at once, and Cancel brings Ask back", async () => {
  const calls: unknown[][] = [];
  installBridge({
    requestJoin: (async (...args: unknown[]) => { calls.push(["requestJoin", ...args]); return { ok: true, joinRequest: pending }; }) as never,
    decideJoinRequest: (async (...args: unknown[]) => {
      calls.push(["decideJoinRequest", ...args]);
      return { ok: true, joinRequest: { ...pending, state: "cancelled", decided_at: new Date().toISOString() } };
    }) as never,
  });
  const { root, app } = mount(RoomJoinAccess, () => ({ access: membershipAccess(null), account, busy: false, now: Date.now() }));
  try {
    await click(root, "Ask to join");
    assert.match(text(root), /Waiting for an admin/);
    await click(root, "Cancel request");
    assert.match(text(root), /Ask to join this room/);
    assert.deepEqual(calls, [["requestJoin", "design-room"], ["decideJoinRequest", "design-room", "rjr_1", "cancel"]]);
  } finally { app.unmount(); }
});

test("the server's main-room-only answer turns the card to the main room's link", async () => {
  installBridge({ requestJoin: (async () => ({ ok: false, status: 400, code: "ROOM_JOIN_REQUEST_MAIN_ROOM_ONLY",
    message: "Ask to join the main room, not one of its focus rooms.", joinRequest: null })) as never });
  // A focus room the server still named (an older server): the card offers a request until the server says no.
  const { root, app } = mount(RoomJoinAccess, () => ({ access: { ...membershipAccess(null), roomIdentifier: "focus_61" }, account, busy: false, now: Date.now() }));
  try {
    await click(root, "Ask to join");
    assert.match(text(root), /Ask for the main room's link/);
    assert.equal(button(root, "Ask to join"), undefined);
    assert.equal(descendants(root).some((node) => node.props["data-testid"] === "room-join-error"), false);
  } finally { app.unmount(); }
});

test("a cooldown answer shows the decline and its wait; a member answer opens the room", async () => {
  const retryAfter = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
  let answer: unknown = { ok: false, status: 429, code: "ROOM_JOIN_REQUEST_COOLDOWN", message: "Wait.",
    joinRequest: { ...pending, state: "declined", retry_after: retryAfter } };
  installBridge({ requestJoin: (async () => answer) as never });
  const refreshes: number[] = [];
  const root = hostNode("root");
  const app = renderer.createApp(defineComponent(() => () => h(RoomJoinAccess, {
    access: membershipAccess(null), account, busy: false, now: Date.now(), "onRefresh-room": () => refreshes.push(1),
  })));
  app.provide(ssrContextKey, { modules: new Set<string>() });
  app.mount(root);
  try {
    await click(root, "Ask to join");
    assert.match(text(root), /An admin declined your request/);
    assert.match(text(root), /You can ask again in 3 h/);
    app.unmount();

    answer = { ok: false, status: 409, code: "ROOM_ALREADY_MEMBER", message: "Already a member.", joinRequest: null };
    const again = renderer.createApp(defineComponent(() => () => h(RoomJoinAccess, {
      access: membershipAccess(null), account, busy: false, now: Date.now(), "onRefresh-room": () => refreshes.push(2),
    })));
    again.provide(ssrContextKey, { modules: new Set<string>() });
    const second = hostNode("root");
    again.mount(second);
    await click(second, "Ask to join");
    assert.deepEqual(refreshes, [2], "an existing member is sent straight to the room");
    again.unmount();
  } catch (error) { app.unmount(); throw error; }
});

const member = (accountId: string, login: string, role: "admin" | "member") => ({
  account_id: accountId, login, display_name: null, avatar_url: null, role, added_via: "seed", joined_at: "2026-10-01T00:00:00.000Z",
});
const joinRequest = (id: string, login: string): DesktopAccountRoomJoinRequest => ({
  id, state: "pending", created_at: new Date(Date.now() - 2 * 60 * 60_000).toISOString(), decided_at: null, retry_after: null,
  room_id: "design-room", account_id: `acct_${login}`, login, display_name: null, avatar_url: null, decided_by_login: null,
  room_display_name: "Design room",
});

test("an admin sees members and requests, approves one, and meets the last-admin refusal", async () => {
  let members = [member("acct_me", "ada", "admin"), member("acct_bo", "bo", "member")];
  const calls: unknown[][] = [];
  installBridge({
    list: (async () => ({ ok: true, roomId: "design-room", accessRoomId: "design-room", managedBy: "letagents", canManage: true, members, viewerAccountId: "acct_me" })) as never,
    listJoinRequests: (async () => ({ ok: true, joinRequests: [joinRequest("rjr_7", "cy")] })) as never,
    listAccountJoinRequests: (async () => ({ ok: true, joinRequests: [] })) as never,
    decideJoinRequest: (async (...args: unknown[]) => {
      calls.push(["decide", ...args]);
      members = [...members, member("acct_cy", "cy", "member")];
      return { ok: true, joinRequest: { ...joinRequest("rjr_7", "cy"), state: "approved" } };
    }) as never,
    remove: (async (...args: unknown[]) => {
      calls.push(["remove", ...args]);
      return { ok: false, status: 409, code: "ROOM_LAST_ADMIN", message: "room_last_admin", joinRequest: null };
    }) as never,
  });
  const summaries: Array<string | null> = [];
  const { root, app } = mount(RoomMembers, () => ({ roomIdentifier: "design-room", onSummary: (value: string | null) => summaries.push(value) }));
  try {
    await flush();
    const page = text(root);
    assert.match(page, /cy asks to join/);
    assert.match(page, /@cy · asked 2 h ago/);
    assert.match(page, /ada\s*You/);
    assert.match(page, /@bo · Member/);
    assert.ok(button(root, "Make admin"), "an admin can promote a member");
    assert.ok(button(root, "Leave"), "everyone can leave");
    assert.equal(summaries.at(-1), "2 · 1 waiting");

    await click(root, "Approve");
    await flush();
    assert.doesNotMatch(text(root), /cy asks to join/);
    assert.match(text(root), /@cy · Member/, "the approved person is listed as a member");
    assert.deepEqual(calls[0], ["decide", "design-room", "rjr_7", "approve"]);

    await click(root, "Leave");
    await click(root, "Leave room");
    assert.deepEqual(calls.at(-1), ["remove", "design-room", "acct_me"]);
    assert.match(text(root), /A room needs at least one admin. Make another member an admin first./);
  } finally { app.unmount(); }
});

test("a member sees no admin actions, and a repo room says GitHub manages members", async () => {
  installBridge({
    list: (async () => ({ ok: true, roomId: "design-room", accessRoomId: "design-room", managedBy: "letagents", canManage: false,
      members: [member("acct_me", "ada", "member"), member("acct_bo", "bo", "admin")], viewerAccountId: "acct_me" })) as never,
    listAccountJoinRequests: (async () => ({ ok: true, joinRequests: [] })) as never,
  });
  const plain = mount(RoomMembers, () => ({ roomIdentifier: "design-room" }));
  try {
    await flush();
    assert.equal(button(plain.root, "Make admin"), undefined);
    assert.equal(button(plain.root, "Remove"), undefined);
    assert.ok(button(plain.root, "Leave"));
    assert.match(text(plain.root), /Only room admins can let people in or remove them./);
  } finally { plain.app.unmount(); }

  installBridge({
    list: (async () => ({ ok: true, roomId: "github.com/acme/app", accessRoomId: "github.com/acme/app", managedBy: "github", canManage: false, members: [], viewerAccountId: "acct_me" })) as never,
    listAccountJoinRequests: (async () => ({ ok: true, joinRequests: [] })) as never,
  });
  const repo = mount(RoomMembers, () => ({ roomIdentifier: "github.com/acme/app" }));
  try {
    await flush();
    assert.match(text(repo.root), /Members are managed on GitHub/);
    assert.equal(button(repo.root, "Leave"), undefined);
  } finally { repo.app.unmount(); }
});

test("in a focus room the list is the parent's, and Leave asks the app to check the room", async () => {
  const calls: unknown[][] = [];
  installBridge({
    list: (async () => ({ ok: true, roomId: "focus_9", accessRoomId: "design-room", managedBy: "letagents", canManage: false,
      members: [member("acct_me", "ada", "member"), member("acct_bo", "bo", "admin")], viewerAccountId: "acct_me" })) as never,
    listAccountJoinRequests: (async () => ({ ok: true, joinRequests: [] })) as never,
    remove: (async (...args: unknown[]) => { calls.push(args); return { ok: true, accountId: "acct_me" }; }) as never,
  });
  let rechecks = 0;
  const { root, app } = mount(RoomMembers, () => ({ roomIdentifier: "focus_9" }), [[roomAccessChangedKey, () => { rechecks += 1; }]]);
  try {
    await flush();
    assert.match(text(root), /This focus room uses the members of its parent room/);
    await click(root, "Leave");
    await click(root, "Leave parent room");
    assert.deepEqual(calls, [["focus_9", "acct_me"]]);
    assert.match(text(root), /You left the parent room and all of its focus rooms/);
    assert.equal(rechecks, 1, "the app checks the room again after Leave");
  } finally { app.unmount(); }
});

test("a server without member routes hides the section", async () => {
  installBridge({
    list: (async () => ({ ok: false, status: 404, code: null, message: "Not found", joinRequest: null })) as never,
    listAccountJoinRequests: (async () => ({ ok: true, joinRequests: [] })) as never,
  });
  const summaries: Array<string | null> = [];
  const { root, app } = mount(RoomMembers, () => ({ roomIdentifier: "design-room", onSummary: (value: string | null) => summaries.push(value) }));
  try {
    await flush();
    assert.equal(descendants(root).some((node) => node.type === "section"), false);
    assert.equal(summaries.at(-1), null);
  } finally { app.unmount(); }
});

test("an Inbox join request is approved in place and leaves Needs you", async () => {
  const calls: unknown[][] = [];
  let pendingRequests = [joinRequest("rjr_9", "dee")];
  installBridge({
    listAccountJoinRequests: (async () => ({ ok: true, joinRequests: pendingRequests })) as never,
    decideJoinRequest: (async (...args: unknown[]) => {
      calls.push(args);
      pendingRequests = [];
      return { ok: true, joinRequest: { ...joinRequest("rjr_9", "dee"), state: "approved" } };
    }) as never,
  });
  joinRequestsStore.roomJoinRequests.reset();
  await joinRequestsStore.roomJoinRequests.refresh();
  const data = { rooms: [], failures: [], limited: false, signedOut: false, cloudUnavailable: false };
  const { root, app } = mount(InboxView, () => ({ data, loading: false, error: "", joinRequests: joinRequestsStore.roomJoinRequests.items.value }));
  try {
    await flush();
    assert.match(text(root), /dee asks to join/);
    assert.match(text(root), /Join request/);
    assert.match(text(root), /Design room/);
    await click(root, "Approve");
    await flush();
    assert.deepEqual(calls, [["design-room", "rjr_9", "approve"]]);
    assert.equal(joinRequestsStore.roomJoinRequests.items.value.length, 0, "the request leaves Needs you");
    assert.match(text(root), /Approved/);
  } finally { app.unmount(); joinRequestsStore.roomJoinRequests.reset(); }
});

/**
 * The app's real refusal handling, with a small app context. Every room check
 * opens the room's stream before its snapshot, so the refresh below sends the
 * refusal while it runs, as the real one does.
 */
function mountSession(status: DesktopRoomAccess["status"] = "ready", duringCheck: () => void = () => undefined) {
  const loading = Vue.ref(false);
  const access = Vue.ref({ ...membershipAccess(null), status });
  const refreshes: number[] = [];
  const syncs: Array<string | null> = [];
  const app: Record<string, unknown> = {
    accountRooms: Vue.ref([]), attentionIntent: Vue.ref(null), authDialogOpen: Vue.ref(false), authStatus: Vue.ref(authStatus),
    firstRunStage: Vue.ref(null), inboxRentalError: Vue.ref(""), inboxRentals: Vue.ref([]), inboxSection: Vue.ref("needs-you"),
    loading, notificationRevealMessageId: Vue.ref(null), notificationRevealNonce: Vue.ref(0), rentalRequestCount: Vue.ref(0),
    repoStatus: Vue.ref(null), rootRoomSnapshot: Vue.ref(null), selectedSnapshot: Vue.ref({ roomIdentifier: "design-room" }),
    settingsAccountRooms: Vue.ref([]), sidebarLatestMessages: Vue.ref({}), windowFocused: Vue.ref(true), windowHidden: Vue.ref(false),
    workers: Vue.ref([]),
    activeEntry: Vue.ref({ type: "room" }),
    selectedAccess: access,
    selectedRoomIdentifier: Vue.computed(() => access.value.status === "ready" ? "design-room" : null),
    syncSelectedRoomStream: async (room: string | null) => { syncs.push(room); },
    handleRoomStreamEvent: () => undefined,
  };
  let session!: ReturnType<typeof sessionModule.useAppSessionActions>;
  let accessChanged!: () => void;
  const refuse = () => session.handleDesktopRoomStreamEvent({ type: "access_refused", roomIdentifier: "design-room", code: "ROOM_MEMBERSHIP_REQUIRED", httpStatus: 403 });
  app.refresh = async () => {
    refreshes.push(1);
    // A loop fails the count below instead of hanging the test.
    if (refreshes.length > 5) return;
    loading.value = true;
    await nextTick();
    refuse();
    duringCheck();
    await nextTick();
    loading.value = false;
  };
  // The session provides the access-changed hook to the components below it, as App.vue does.
  const Consumer = defineComponent(() => { accessChanged = Vue.inject(roomAccessChangedKey as Vue.InjectionKey<() => void>)!; return () => h("div"); });
  const Provider = defineComponent(() => { session = sessionModule.useAppSessionActions(app); return () => h(Consumer); });
  const mounted = renderer.createApp(Provider);
  mounted.provide(ssrContextKey, { modules: new Set<string>() });
  mounted.mount(hostNode("root"));
  const decide = (state: "approved" | "declined" = "approved") => session.handleDesktopRoomStreamEvent({
    type: "join_request_decision", roomIdentifier: "design-room",
    event: { room_id: "design-room", request: { id: "rjr_1", state, created_at: "2026-11-18T09:00:00.000Z", decided_at: "2026-11-18T09:01:00.000Z", retry_after: null } },
  });
  return { loading, access, reconnect: () => session.recheckJoinCardAfterAccountStreamReconnect(), refreshes, syncs, refuse, decide, accessChanged: () => accessChanged(), unmount: () => mounted.unmount() };
}

test("a refusal checks an open room once, and the check's own refusal starts no loop", async () => {
  const session = mountSession("ready");
  try {
    session.refuse();
    await flush();
    assert.equal(session.refreshes.length, 1, "one check, though its own stream was refused during it");
    session.refuse();
    await flush();
    assert.equal(session.refreshes.length, 1, "a refusal within 10 s does not reload the room");
  } finally { session.unmount(); }
});

test("a check slower than the gap still never chains the next one", async (context) => {
  // A server can keep answering the join while it refuses the stream; each check then takes 11 s here.
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-04T10:00:00.000Z") });
  const session = mountSession("ready", () => context.mock.timers.tick(11_000));
  try {
    session.refuse();
    await flush();
    await flush();
    assert.equal(session.refreshes.length, 1, "the check's own refusal starts nothing, however long it took");
    context.mock.timers.tick(9_000);
    session.refuse();
    await flush();
    assert.equal(session.refreshes.length, 1, "the gap counts from the end of the last check");
    context.mock.timers.tick(2_000);
    session.refuse();
    await flush();
    await flush();
    assert.equal(session.refreshes.length, 2, "a later refusal in an open room checks it again, once");
  } finally { session.unmount(); }
});

test("a refusal during a check that the app did not start waits for it, then checks once", async () => {
  const session = mountSession("ready");
  try {
    session.loading.value = true;
    await nextTick();
    session.refuse();
    await flush();
    assert.equal(session.refreshes.length, 0, "nothing starts while a check runs");
    session.loading.value = false;
    await flush();
    assert.equal(session.refreshes.length, 1, "the deferred refusal checks the room once");
  } finally { session.unmount(); }
});

test("a room already on the join card is not reloaded by a refusal; Leave asks for one check", async () => {
  const session = mountSession("membership_required");
  try {
    session.refuse();
    await flush();
    assert.equal(session.refreshes.length, 0);
    session.accessChanged();
    await flush();
    assert.equal(session.refreshes.length, 1, "Leave checks the room again");
  } finally { session.unmount(); }
});

test("an approval checks the room on the join card at once, so the room opens without a click", async () => {
  const session = mountSession("membership_required");
  try {
    session.decide("approved");
    await flush();
    // The mock check fires the room's stream refusal while it runs, as the real one does.
    assert.equal(session.refreshes.length, 1, "one check, and its own stream refusal starts no other");
    // A decline also checks once, so the card shows it and when to ask again.
    session.decide("declined");
    await flush();
    assert.equal(session.refreshes.length, 2);
  } finally { session.unmount(); }
});

test("a decision that lands during a running check waits for it, then checks once", async () => {
  const session = mountSession("membership_required");
  try {
    session.loading.value = true;
    await nextTick();
    session.decide();
    session.decide();
    await flush();
    assert.equal(session.refreshes.length, 0, "nothing starts while a check runs");
    session.loading.value = false;
    await flush();
    assert.equal(session.refreshes.length, 1, "the check that may predate the approval is followed by one more");
  } finally { session.unmount(); }
});

test("a decision does not reload a room that is already open", async () => {
  const session = mountSession("ready");
  try {
    session.decide();
    await flush();
    assert.equal(session.refreshes.length, 0);
  } finally { session.unmount(); }
});

test("a join card checks the room once when the account stream comes back, since a missed decision is not replayed", async () => {
  const session = mountSession("membership_required");
  try {
    session.reconnect();
    await flush();
    assert.equal(session.refreshes.length, 1, "a reconnect checks the card's room once");
    session.reconnect();
    await flush();
    assert.equal(session.refreshes.length, 1, "a quick second reconnect waits for the re-check gap");
  } finally { session.unmount(); }
});

test("a reconnect does not reload a room that is already open", async () => {
  const session = mountSession("ready");
  try {
    session.reconnect();
    await flush();
    assert.equal(session.refreshes.length, 0);
  } finally { session.unmount(); }
});

test("the account activity feed asks a join card to check on a reconnect, not on the first connection", async () => {
  const feedModule = await vite.ssrLoadModule("/renderer/src/composables/app/useAppSidebarMessages.ts") as {
    useAppAccountActivityFeed(app: unknown): { accountActivity: { state: Vue.Ref<{ connected: boolean; rooms: Record<string, unknown> }> } };
  };
  const reconnects: number[] = [];
  const app = {
    accountRooms: Vue.ref([]), authStatus: Vue.ref(authStatus), refreshSidebarRoomMetadata: async () => undefined,
    recheckJoinCardAfterAccountStreamReconnect: () => { reconnects.push(1); },
  };
  const scope = Vue.effectScope();
  const feed = scope.run(() => feedModule.useAppAccountActivityFeed(app))!;
  const connect = async (connected: boolean) => {
    feed.accountActivity.state.value = { connected, rooms: {} };
    await flush();
  };
  try {
    await connect(true);
    assert.equal(reconnects.length, 0, "the first connection is the app starting, which checks its rooms anyway");
    await connect(false);
    await connect(true);
    assert.equal(reconnects.length, 1, "a reconnect asks once");
  } finally { scope.stop(); }
});

test("a folder-derived local- id is cloud only when the server lists it and no local record shares the id", async () => {
  const module = await vite.ssrLoadModule("/renderer/src/composables/app/useAppSidebarMessages.ts") as {
    useAppSidebarMessages(app: unknown): {
      roomHistoryMode(id: string): "cloud" | "local";
      withRoomUnreadState(entry: Record<string, unknown>): { localOnly?: boolean };
    };
  };
  const { sidebarRoomIsLocalOnly } = await vite.ssrLoadModule("/renderer/src/domain/sidebar-rooms.ts") as {
    sidebarRoomIsLocalOnly(entry: Record<string, unknown>): boolean;
  };
  const serverRoom = "local-autodownloader-7d47027e95";
  const listedWithRecord = "local-project-0123456789";
  const accountRooms = Vue.ref([
    { roomIdentifier: serverRoom, source: "account", focusRooms: [] },
    { roomIdentifier: listedWithRecord, source: "account", localRecord: true, focusRooms: [] },
    { roomIdentifier: "local_5c489963-1111-2222-3333-444444444444", source: "account", focusRooms: [] },
    { roomIdentifier: "git-room:local:abc123", source: "account", focusRooms: [] },
    { roomIdentifier: "Local-Mixed-0123456789", source: "account", focusRooms: [] },
  ]);
  const app = {
    accountRooms, authStatus: Vue.ref(authStatus), chatStorageSettings: Vue.ref({ mode: "cloud", roomOverrides: {} }),
    readRoomMessageIds: Vue.ref({}), selectedSnapshot: Vue.ref(null), sessionGeneration: Vue.ref(1),
    sidebarLatestMessages: Vue.ref({}), sidebarMetadataRefresh: {}, windowFocused: Vue.ref(true), windowHidden: Vue.ref(false),
    activeEntry: Vue.ref({ type: "system" }), projectEntries: Vue.ref([]),
    accountActivity: { index: Vue.ref(new Map()) }, unreadRoomCounts: Vue.ref({}), unreadRoomMentionCounts: Vue.ref({}),
  };
  const scope = Vue.effectScope();
  const sidebar = scope.run(() => module.useAppSidebarMessages(app))!;
  try {
    assert.equal(sidebar.roomHistoryMode(serverRoom), "cloud");
    const entry = sidebar.withRoomUnreadState({ roomIdentifier: serverRoom });
    assert.equal(entry.localOnly, false);
    assert.equal(sidebarRoomIsLocalOnly(entry as never), false, "the sidebar menu offers notification settings");
    for (const local of [listedWithRecord, "local_5c489963-1111-2222-3333-444444444444", "git-room:local:abc123", "Local-Mixed-0123456789", "local-unlisted-abcdef0123"]) {
      assert.equal(sidebar.roomHistoryMode(local), "local", local);
      const row = sidebar.withRoomUnreadState({ roomIdentifier: local });
      assert.equal(row.localOnly, true, local);
      assert.equal(sidebarRoomIsLocalOnly(row as never), true, local);
    }
    // A row that never passed the app's unread state falls back to the id prefix and the git room mode.
    assert.equal(sidebarRoomIsLocalOnly({ roomIdentifier: "local_x" }), true);
    assert.equal(sidebarRoomIsLocalOnly({ roomIdentifier: "github.com/a/b", gitRoom: { accessMode: "local" } }), true);
    assert.equal(sidebarRoomIsLocalOnly({ roomIdentifier: "github.com/a/b" }), false);
  } finally { scope.stop(); }
});

test("a room listed without an access answer gets its unread baseline only when its latest message is known", async () => {
  const module = await vite.ssrLoadModule("/renderer/src/composables/app/useAppSidebarMessages.ts") as {
    useAppSidebarMessages(app: unknown): { seedReadMarkersForKnownRooms(): void };
  };
  const accountRooms = Vue.ref<Array<Record<string, unknown>>>([
    { roomIdentifier: "undecided", source: "account", focusRooms: [], latestMessageId: null, accessUnconfirmed: true },
    { roomIdentifier: "empty", source: "account", focusRooms: [], latestMessageId: null },
  ]);
  const readRoomMessageIds = Vue.ref<Record<string, string>>({});
  const entry = (roomIdentifier: string, latestMessageId: string | null) => ({ parent: { roomIdentifier, latestMessageId }, branchRooms: [], focusRooms: [] });
  const projectEntries = Vue.ref([entry("undecided", null), entry("empty", null)]);
  const scope = Vue.effectScope();
  const sidebar = scope.run(() => module.useAppSidebarMessages({
    accountRooms, authStatus: Vue.ref(authStatus), chatStorageSettings: Vue.ref({ mode: "cloud", roomOverrides: {} }),
    readRoomMessageIds, rememberRoomMessageIds() {}, selectedSnapshot: Vue.ref(null), sessionGeneration: Vue.ref(1),
    sidebarLatestMessages: Vue.ref({}), sidebarMetadataRefresh: {}, windowFocused: Vue.ref(true), windowHidden: Vue.ref(false),
    activeEntry: Vue.ref({ type: "system" }), projectEntries,
    accountActivity: { index: Vue.ref(new Map()) }, unreadRoomCounts: Vue.ref({}), unreadRoomMentionCounts: Vue.ref({}),
  }))!;
  try {
    sidebar.seedReadMarkersForKnownRooms();
    assert.deepEqual(readRoomMessageIds.value, { empty: "__none__" });
    accountRooms.value = [{ roomIdentifier: "undecided", source: "account", focusRooms: [], latestMessageId: "msg_9" }];
    projectEntries.value = [entry("undecided", "msg_9")];
    sidebar.seedReadMarkersForKnownRooms();
    assert.equal(readRoomMessageIds.value.undecided, "msg_9");
  } finally { scope.stop(); }
});
