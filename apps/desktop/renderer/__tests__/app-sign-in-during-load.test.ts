import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { mountApp } from "./mount-app";

// Coming back to the window while signed out starts a full load. The sign-in
// can go on while the room of that load is still being read. The load asked
// for the sign-in state before that, so its answer is old.

const apiUrl = "https://example.test";
const account = { id: "ana", login: "ana", displayName: "Ana", avatarUrl: null };
const signedOut = { authenticated: false, account: null, pendingDeviceAuth: null, apiUrl, tokenStored: false, error: null };
const signedIn = { ...signedOut, authenticated: true, account, tokenStored: true };
const waiting = () => ({
  ...signedOut,
  pendingDeviceAuth: {
    requestId: "request_1", userCode: "ABCD-1234", verificationUri: `${apiUrl}/device`, intervalSeconds: 2, roomIdentifier: null,
    startedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(),
  },
});
const room = (roomIdentifier: string) => ({
  roomIdentifier,
  access: { status: "ready", title: "", message: "", roomIdentifier, deviceFlowUrl: null, code: null, httpStatus: null },
  room: { identifier: roomIdentifier, code: "", name: roomIdentifier, displayName: roomIdentifier, kind: "main" },
  storage: { roomIdentifier, effectiveMode: "cloud", localRoom: null },
  focusRooms: [], tasks: [], participants: [], participantHiddenCount: 0, presence: [], reasoningSessions: [],
  recentActivity: [], roomArtifacts: [], messages: [], githubEvents: null,
});

async function openApp(start: object) {
  const main = { auth: start as Record<string, unknown>, approved: false };
  const reads: Array<() => void> = [];
  let slow = false;
  const mounted = await mountApp({
    "app.getInfo": () => ({ workspaceRoot: "/work", supervisedAgentsSupported: true }),
    "repos.getStatus": () => null,
    "workers.list": () => [],
    "room.getLatestMessages": () => [],
    "setup.getMcpInstallState": () => ({ completed: true, completedAt: null, selectedTargetId: null, targets: [] }),
    "auth.getStatus": () => main.auth,
    "auth.startDeviceFlow": () => { main.auth = waiting(); return { pendingDeviceAuth: main.auth.pendingDeviceAuth, authStatus: main.auth }; },
    "auth.pollDeviceFlow": () => {
      if (main.approved) main.auth = signedIn;
      return { status: main.approved ? "authorized" : "pending", intervalSeconds: 2, expiresInSeconds: 500, authStatus: main.auth, error: null };
    },
    "auth.signOut": () => { main.auth = signedOut; return main.auth; },
    "room.listAccountRooms": () => main.auth.authenticated
      ? [{ roomIdentifier: "main", displayName: "main", name: "main", kind: "main", archived: false, source: "joined", focusRooms: [] }] : [],
    "room.getSnapshot": () => slow
      ? new Promise((resolve) => reads.push(() => resolve(room("main")))) : room("main"),
  });
  const settle = async () => { for (let index = 0; index < 30; index += 1) await new Promise((resolve) => setImmediate(resolve)); };
  await settle();
  return {
    ...mounted,
    main,
    settle,
    /** Starts a full load whose room read waits until `endLoad`; every other read answers at once. */
    async startLoad(start: () => unknown): Promise<void> {
      slow = true;
      void start();
      await settle();
      slow = false;
      assert.ok(reads.length, "the load reads the room");
    },
    async endLoad(): Promise<void> {
      for (const answer of reads.splice(0)) answer();
      await settle();
    },
    async poll(): Promise<void> {
      mock.timers.tick(2_350);
      await settle();
    },
  };
}

test("a load that began signed out does not undo the sign-in that came while it ran", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  // The app was restarted while the sign-in waited for the approval, or the person starts it now.
  for (const start of ["restarted", "started now"]) {
    const app = await openApp(start === "restarted" ? waiting() : signedOut);
    try {
      assert.equal(app.state.showSignedOutGate, true);
      await app.startLoad(() => app.window.dispatchEvent(new Event("focus")));
      if (start === "started now") void app.state.startSignedOutAuthFlow();
      await app.settle();
      app.main.approved = true;
      await app.poll();
      const shown = () => [app.state.showSignedOutGate, app.state.authStatus.account?.id, app.state.accountRooms.map((entry: { roomIdentifier: string }) => entry.roomIdentifier)];
      assert.deepEqual(shown(), [false, "ana", ["main"]], start);
      await app.endLoad();
      assert.deepEqual(shown(), [false, "ana", ["main"]], `${start}: the old load ended`);
      assert.equal(app.state.loading, false);
    } finally {
      app.unmount();
      await app.close();
    }
  }
});

test("a load that began before the sign-in does not remove its code, and the approval still signs in", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const app = await openApp(signedOut);
  try {
    await app.startLoad(() => app.window.dispatchEvent(new Event("focus")));
    void app.state.startSignedOutAuthFlow();
    await app.settle();
    assert.equal(app.state.authStatus.pendingDeviceAuth?.userCode, "ABCD-1234");
    await app.endLoad();
    assert.equal(app.state.authStatus.pendingDeviceAuth?.userCode, "ABCD-1234");
    app.main.approved = true;
    await app.poll();
    assert.equal(app.state.showSignedOutGate, false);
    assert.equal(app.state.authStatus.account?.id, "ana");
  } finally {
    app.unmount();
    await app.close();
  }
});

test("a sign-out wins over a load that began signed in", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const app = await openApp(signedIn);
  try {
    assert.equal(app.state.showSignedOutGate, false);
    await app.startLoad(() => app.state.refresh());
    void app.state.signOut();
    await app.settle();
    await app.endLoad();
    assert.equal(app.state.showSignedOutGate, true);
    assert.equal(app.state.authStatus.authenticated, false);
    assert.deepEqual(app.state.accountRooms, []);
    assert.equal(app.state.rootRoomSnapshot, null);
  } finally {
    app.unmount();
    await app.close();
  }
});
