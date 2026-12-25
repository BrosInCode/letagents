import { Worker } from "node:worker_threads";
import { RoomLatencyTrace } from "./room-latency-trace.js";
import { releaseWorkspaceTree, type captureSettledTurn, type captureWorkspacePair, type captureWorkspaceTree, type SettledWorkspacePair } from "../../../shared/workspace-turn-capture.mjs";

/** One short-lived capture worker per publisher; never one per agent at once.
 * File IO must not yield thousands of times to the daemon's synchronous stores.
 * A queued capture still finishes before its caller may dispatch or ACK a turn.
 * The queue is one for all agents, so nothing in it may wait for a remote.
 */
export class WorkspaceCapture {
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;
  private worker: Worker | null = null;
  private pending = 0;
  /** Ends one open wait for a remote. Each wait removes its own entry, so that no answer is kept after it was used. */
  private readonly openWaits = new Set<() => void>();

  begin(...args: Parameters<typeof captureWorkspaceTree>): ReturnType<typeof captureWorkspaceTree> {
    return this.run("begin", args);
  }

  /**
   * 1. In the queue: the settled files are pinned. A turn that did not move HEAD is complete here.
   * 2. Outside the queue: the wait for what the remote held (`remoteTips`). Other agents' captures run.
   * 3. In the queue: the turn's own changes are compared with the pinned files.
   */
  async settle(...[workspace, startingRevision, baseline, identity, startingHead = null, remoteTips = null, workSince = null]: Parameters<typeof captureWorkspacePair>): Promise<SettledWorkspacePair> {
    // A question that fails in any way is no answer, also while nothing waits for it yet.
    const answer = Promise.resolve(remoteTips).catch(() => null);
    const { pair, pending } = await this.run<Awaited<ReturnType<typeof captureSettledTurn>>>("settle", [workspace, startingRevision, baseline, identity, startingHead]);
    if (pair) return pair;
    try {
      return await this.run<SettledWorkspacePair>("compare", [pending, await this.answerOrClose(answer), workSince]);
    } catch (error) {
      // A comparison that never ran did not release the pinned files.
      await releaseWorkspaceTree(workspace, `${identity}:settled`);
      if (this.closed) await releaseWorkspaceTree(workspace, identity);
      throw error;
    }
  }

  /** The answer, or null as soon as this closes. `answer` never rejects. */
  private answerOrClose<T>(answer: Promise<T>): Promise<T | null> {
    if (this.closed) return Promise.resolve(null);
    return new Promise(resolve => {
      const finish = (value: T | null) => { this.openWaits.delete(end); resolve(value); };
      const end = () => finish(null);
      this.openWaits.add(end);
      void answer.then(finish);
    });
  }

  close(): void {
    this.closed = true;
    for (const end of this.openWaits) end();
    // Let the bounded Git calls finish their cleanup. Terminating a thread in
    // the middle of a child process would abandon its scratch index and refs.
  }

  private run<T>(operation: "begin" | "settle" | "compare", args: unknown[]): Promise<T> {
    // A comparison finishes a capture that was already admitted. A busy queue delays it, but
    // never refuses it: the turn's pinned work would be lost.
    const admitted = operation === "compare";
    if (this.closed || (!admitted && this.pending >= 8)) return Promise.reject(new Error("Workspace capture is unavailable."));
    const timing = new RoomLatencyTrace(operation === "begin" ? "workspace_begin" : "workspace_settle");
    this.pending++;
    let expired = false;
    let queueTimer: NodeJS.Timeout | undefined;
    const queueDeadline = new Promise<never>((_resolve, reject) => {
      if (admitted) return;
      queueTimer = setTimeout(() => {
        expired = true;
        timing.mark("queue_wait");
        timing.finish();
        reject(new Error("Workspace capture queue is busy."));
      }, 30_000);
    });
    const result = this.tail.then(async () => {
      clearTimeout(queueTimer);
      timing.mark("queue_wait");
      if (this.closed || expired) throw new Error("Workspace capture is closed or expired.");
      const worker = new Worker(new URL("../../../shared/workspace-turn-capture-worker.mjs", import.meta.url), {
        execArgv: [], workerData: { operation, args },
      });
      this.worker = worker;
      try {
        return await new Promise<T>((resolve, reject) => {
          worker.once("message", message => { message.error ? reject(new Error(message.error)) : resolve(message.result); });
          worker.once("error", reject);
          worker.once("exit", () => reject(new Error("Workspace capture stopped before completion.")));
        });
      } finally {
        timing.mark("worker");
        await worker.terminate();
        if (this.worker === worker) this.worker = null;
        if (this.closed && operation !== "compare") await releaseWorkspaceTree(String(args[0]), String(args[operation === "begin" ? 1 : 3]));
        timing.mark("cleanup");
      }
    }).finally(() => { this.pending--; clearTimeout(queueTimer); timing.finish(); });
    this.tail = result.catch(() => undefined);
    return Promise.race([result, queueDeadline]);
  }
}
