import type { RoomMessage } from '@/composables/useRoom'
import { timestampValue } from './activity/time'

const messageNumber = (id: string) => Number(/^msg_(\d+)$/.exec(id)?.[1] || 0)

/**
 * Oldest first. Live messages can carry ISO time text while stored ones carry
 * Postgres time text, so compare instants; equal times follow message number.
 */
export function compareMessages(
  a: Pick<RoomMessage, 'id' | 'timestamp'>,
  b: Pick<RoomMessage, 'id' | 'timestamp'>,
): number {
  return timestampValue(a.timestamp) - timestampValue(b.timestamp)
    || messageNumber(a.id) - messageNumber(b.id)
}
