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
 * code 0 returns its output, any other code throws as usual. Only a command
 * that was still running throws CommandTimeoutError.
 */
export function finishedCommandOutput(run: () => string): string {
  try {
    return run();
  } catch (error) {
    const failure = error as { code?: unknown; status?: unknown; stdout?: unknown };
    if (failure?.code !== "ETIMEDOUT" || (typeof failure.status === "number" && failure.status !== 0)) throw error;
    if (failure.status === 0) return String(failure.stdout ?? "");
    throw new CommandTimeoutError({ cause: error });
  }
}
