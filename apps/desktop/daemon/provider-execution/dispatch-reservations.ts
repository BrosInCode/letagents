import type { ProviderExecutionCoordinatorOptions } from "./ports.js";

export type DispatchReservation = {
  entryId: string;
  executionGenerationId: string;
  daemonGeneration: number;
};

/**
 * Native provider calls whose result is not saved yet. A handoff waits for
 * them. One that could neither be saved nor ended fails every later wait.
 */
export class DispatchReservations {
  private readonly reservations = new Map<Promise<void>, string>();
  private readonly activeByToken = new Map<symbol, DispatchReservation>();
  private fatalError: unknown = null;

  constructor(
    private readonly options: { authority: Pick<ProviderExecutionCoordinatorOptions["authority"], "currentDaemonGeneration"> },
  ) {}

  reserve(
    entryId: string,
    executionGenerationId: string,
  ): { token: symbol; release(error?: unknown): void } {
    const token = Symbol(`provider-dispatch:${entryId}`);
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const reservation = new Promise<void>((resolveReservation, rejectReservation) => {
      resolve = resolveReservation;
      reject = rejectReservation;
    });
    void reservation.catch(() => undefined);
    this.reservations.set(reservation, entryId);
    this.activeByToken.set(token, {
      entryId,
      executionGenerationId,
      daemonGeneration: this.options.authority.currentDaemonGeneration(),
    });
    return {
      token,
      release: (error) => {
        this.activeByToken.delete(token);
        this.reservations.delete(reservation);
        if (error === undefined) resolve();
        else {
          this.fatalError ??= error;
          reject(error);
        }
      },
    };
  }

  /** The reservation behind a token while its native call is unsettled. */
  active(token: symbol): DispatchReservation | undefined {
    return this.activeByToken.get(token);
  }

  async drain(entryIds?: readonly string[]): Promise<void> {
    if (this.fatalError) throw this.fatalError;
    await Promise.all([...this.reservations]
      .filter(([, entryId]) => !entryIds || entryIds.includes(entryId))
      .map(([reservation]) => reservation));
    if (this.fatalError) throw this.fatalError;
  }
}
