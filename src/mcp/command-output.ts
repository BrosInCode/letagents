/**
 * The limit for one synchronous git read. Such a read ends when the command's
 * output pipe closes, not when the command exits. On Windows another program
 * that this process starts at the same moment (the permissions reader's
 * PowerShell, from its worker thread) can inherit that pipe and hold it open
 * for good, so the wait needs an end.
 */
export const COMMAND_TIMEOUT_MS = 5_000;

/** The command did not finish in time: it gave no answer, which is not the answer "none". */
export class CommandTimeoutError extends Error {
  constructor(options?: ErrorOptions) {
    super("Git did not answer in time. Try again.", options);
    this.name = "CommandTimeoutError";
  }
}

/**
 * Runs a synchronous read that has a time limit and returns its text. When the
 * limit passes, a command that had already finished keeps its result: exit
 * code 0 returns its output, any other code throws as usual. A command that
 * was still running throws CommandTimeoutError. So does code 0 with no output:
 * a command that ends right at the limit may have written text not read yet.
 */
export function finishedCommandOutput(run: () => string): string {
  try {
    return run();
  } catch (error) {
    const failure = error as { code?: unknown; status?: unknown; stdout?: unknown };
    if (failure?.code !== "ETIMEDOUT" || (typeof failure.status === "number" && failure.status !== 0)) throw error;
    const output = failure.status === 0 ? String(failure.stdout ?? "") : "";
    if (output.trim()) return output;
    throw new CommandTimeoutError({ cause: error });
  }
}
