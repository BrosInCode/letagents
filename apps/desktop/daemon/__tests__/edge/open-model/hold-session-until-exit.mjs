// Loaded into the daemon under test before its own code (`node --import`).
//
// The adapter gets the answer to "create a session" only after the process that
// sent it has exited. So the process always ends before the adapter returns its
// handle, as on a slow computer, with no fixed wait to win or lose.
//
// It is a test tool. Nothing in the product loads it.

const realFetch = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const response = await realFetch(input, init);
  const url = new URL(input instanceof Request ? input.url : input);
  if (init?.method !== "POST" || url.pathname !== "/session" || !response.ok) return response;
  const body = await response.text();
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      await (await realFetch(url.origin, { signal: AbortSignal.timeout(1_000) })).arrayBuffer();
    } catch {
      // The port is closed. The exit event of the child follows it.
      await new Promise((resolve) => setTimeout(resolve, 250));
      break;
    }
  }
  return new Response(body, { status: response.status, headers: { "content-type": "application/json" } });
};
