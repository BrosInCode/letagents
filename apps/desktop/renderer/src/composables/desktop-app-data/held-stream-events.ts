import type { DesktopRoomStreamEvent } from "../../../../electron/ipc-types";
import { normalizeRoomIdentifier } from "../../domain/sidebar-rooms";
import type { DesktopAppDataOptions } from "./options";

const defaultStreamBufferMaxEvents = 256;
const defaultStreamBufferMaxBytes = 1024 * 1024;

export type HeldStreamEvents = ReturnType<typeof createHeldStreamEvents>;

/**
 * Holds a room's stream events back while a read of that room runs, so they
 * can be applied over the read. Each read gets a number; only the newest read
 * holds events, and an older one that ends late has nothing to release.
 *
 * `generation` and `room` are getters: read them from the object each time.
 */
export function createHeldStreamEvents(
  options: Pick<DesktopAppDataOptions, "streamBufferMaxBytes" | "streamBufferMaxEvents">,
) {
  let streamReconcileGeneration = 0;
  let streamReconcileRoom: string | null = null;
  let bufferedStreamEvents: DesktopRoomStreamEvent[] = [];
  let bufferedStreamEventBytes = 0;
  let streamBufferOverflow = false;
  // The barrier token whose stream start is still awaited: its read has not
  // started yet, so every open the stream reports now precedes that read.
  let barrierAwaitingStream: number | null = null;

  function resetBufferedStreamEvents(): void {
    bufferedStreamEvents = [];
    bufferedStreamEventBytes = 0;
    streamBufferOverflow = false;
  }

  function serializedStreamEventBytes(event: DesktopRoomStreamEvent): number {
    try {
      return new TextEncoder().encode(JSON.stringify(event)).byteLength;
    } catch {
      return (options.streamBufferMaxBytes ?? defaultStreamBufferMaxBytes) + 1;
    }
  }

  function bufferStreamEvent(event: DesktopRoomStreamEvent): void {
    if (streamBufferOverflow) return;
    const bytes = serializedStreamEventBytes(event);
    if (
      bufferedStreamEvents.length >= (options.streamBufferMaxEvents ?? defaultStreamBufferMaxEvents)
      || bufferedStreamEventBytes + bytes > (options.streamBufferMaxBytes ?? defaultStreamBufferMaxBytes)
    ) {
      bufferedStreamEvents = [];
      bufferedStreamEventBytes = 0;
      streamBufferOverflow = true;
      return;
    }
    bufferedStreamEvents.push(event);
    bufferedStreamEventBytes += bytes;
  }

  /** A read of this room begins: its events are held from now on. Returns the number of the read. */
  function hold(roomIdentifier: string): number {
    const generation = ++streamReconcileGeneration;
    streamReconcileRoom = roomIdentifier;
    resetBufferedStreamEvents();
    return generation;
  }

  /** The stream turned to another room, or stopped: the read that runs now is out of date, and what it held is dropped. */
  function drop(): number {
    streamReconcileRoom = null;
    resetBufferedStreamEvents();
    return ++streamReconcileGeneration;
  }

  /** Ends the hold and gives back what was held: nothing when there was too much of it. */
  function release(): { pending: DesktopRoomStreamEvent[]; overflowed: boolean } {
    const pending = streamBufferOverflow ? [] : bufferedStreamEvents;
    const overflowed = streamBufferOverflow;
    resetBufferedStreamEvents();
    streamReconcileRoom = null;
    return { pending, overflowed };
  }

  function awaitStream(generation: number): void {
    barrierAwaitingStream = generation;
  }

  function streamAnswered(generation: number): void {
    if (barrierAwaitingStream === generation) barrierAwaitingStream = null;
  }

  return {
    get generation() { return streamReconcileGeneration; },
    get room() { return streamReconcileRoom; },
    awaitStream,
    /** The newest read still waits for its stream, so it begins after everything the stream says now. */
    awaitsStream: () => barrierAwaitingStream === streamReconcileGeneration,
    bufferStreamEvent,
    drop,
    hold,
    holdsRoom: (roomIdentifier: string | null) =>
      normalizeRoomIdentifier(streamReconcileRoom) === normalizeRoomIdentifier(roomIdentifier),
    release,
    streamAnswered,
  };
}
