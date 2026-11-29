import { onScopeDispose, ref, watch } from "vue";
import type { MyWorkCard } from "../../../ticket-connectors.mjs";
import { myWorkCardKey, myWorkRefreshDelay, roomsWithChangedTasks } from "../model";
import type { MyWorkApi, WorkQuery } from "../types";
import { FLOW_DONE_RECENT_MS } from "./model";

/**
 * Reads what the assigned view shows, and nothing it does not: every unfinished item (one
 * request; a person's open work fits in a page or two of 100) and finished items from the
 * last 14 days (the newest page of all work, read further only while it is still that
 * recent). Both reads run at once. Older finished work is never fetched: it is never shown.
 *
 * Mounted only while My work is visible. Reads again after account events, never on a timer.
 */
const OPEN_PAGE = 100;
const RECENT_PAGE = 50;
const MAX_PAGES = 10;

function finished(card: MyWorkCard): boolean {
  return ["done", "merged", "cancelled"].includes(card.work_state) || card.ticket_state === "done";
}

export function useAssignedWork(props: {
  api: MyWorkApi;
  tasksChangedAt?: Readonly<Record<string, string | null>>;
  connected?: boolean;
}) {
  const cards = ref<MyWorkCard[]>([]);
  const loading = ref(false);
  const error = ref("");
  let generation = 0;
  let lastReadAt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerDueAt = 0;
  const query = (cursor: string | null, limit: number, includeCompleted: boolean): WorkQuery => ({
    cursor, limit, includeCompleted, tracker: null, roomId: null, needsMe: false,
  });

  async function readOpen(): Promise<MyWorkCard[]> {
    const all: MyWorkCard[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await props.api.read(query(cursor, OPEN_PAGE, false));
      all.push(...result.cards);
      cursor = result.next_cursor;
      if (!cursor) break;
    }
    return all;
  }

  async function readRecentlyFinished(now: number): Promise<MyWorkCard[]> {
    const all: MyWorkCard[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await props.api.read(query(cursor, RECENT_PAGE, true));
      all.push(...result.cards.filter(finished));
      cursor = result.next_cursor;
      // Newest first: once a page reaches past 14 days, the rest is older still.
      const oldest = result.cards.at(-1);
      if (!cursor || !oldest || now - Date.parse(oldest.updated_at) > FLOW_DONE_RECENT_MS) break;
    }
    return all;
  }

  /** Keep the same object for an unchanged card, so its row is not drawn again. */
  function merge(next: MyWorkCard[]) {
    const old = new Map(cards.value.map((card) => [myWorkCardKey(card), card]));
    const seen = new Set<string>();
    cards.value = next.filter((card) => {
      const key = myWorkCardKey(card);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).map((card) => {
      const previous = old.get(myWorkCardKey(card));
      return previous && JSON.stringify(previous) === JSON.stringify(card) ? previous : card;
    });
  }

  async function reload() {
    if (timer) clearTimeout(timer);
    timer = null;
    const request = ++generation;
    loading.value = true;
    lastReadAt = Date.now();
    try {
      const [open, recent] = await Promise.all([readOpen(), readRecentlyFinished(Date.now())]);
      if (request !== generation) return;
      merge([...open, ...recent]);
      error.value = "";
    } catch (cause) {
      if (request === generation) error.value = cause instanceof Error ? cause.message : "My work could not be loaded.";
    } finally {
      if (request === generation) loading.value = false;
    }
  }

  function schedule(changed: readonly string[]) {
    const delay = myWorkRefreshDelay(changed, new Set(cards.value.map((card) => card.room_id)), lastReadAt, Date.now());
    const due = Date.now() + delay;
    if (timer && timerDueAt <= due) return;
    if (timer) clearTimeout(timer);
    timerDueAt = due;
    timer = setTimeout(() => {
      timer = null;
      void reload();
    }, delay);
  }
  watch(() => props.tasksChangedAt, (stamps, previous) => {
    const changed = roomsWithChangedTasks(stamps || {}, previous);
    if (changed.length) schedule(changed);
  });
  watch(() => props.connected, (connected, previous) => {
    if (connected && previous === false) schedule(cards.value.map((card) => card.room_id));
  });
  void reload();
  onScopeDispose(() => {
    generation++;
    if (timer) clearTimeout(timer);
  });
  return { cards, loading, error, reload };
}
