import {
  defineComponent, getCurrentInstance, getTransitionRawChildren, h, onUpdated,
  resolveTransitionHooks, setTransitionHooks, useTransitionState, type BaseTransitionProps, type PropType, type VNode,
} from "vue";

/*
 * A room list with TransitionGroup's move transition, without its cost on
 * every update. TransitionGroup reads the position of every row
 * (getBoundingClientRect) in each render and again after it, and it renders
 * on every room switch and unread change: that forced layout once per list,
 * in the middle of the update. This list reads positions only in an update
 * in which its row keys, or a row's `rowLayout` (which child rooms a project
 * shows), changed, and then plays the same `<name>-move` transition. A
 * removed row stays two frames, as it does in TransitionGroup without leave
 * styles, so the rows below it do not slide.
 */
const roomOrderMoveDone = new WeakMap<HTMLElement, () => void>();
export const SidebarRoomOrderList = defineComponent({
  name: "SidebarRoomOrderList",
  props: {
    name: { type: String, required: true },
    tag: { type: String, default: "div" },
    rowLayout: { type: Function as PropType<(key: string) => string>, default: null },
    /** A row that leaves goes at once: the list's name field took its place. */
    instantLeave: { type: Boolean, default: false },
    /** A row that comes back fades in: the name field that held its place just closed. */
    fadeEnter: { type: Boolean, default: false },
  },
  setup(listProps, { slots }) {
    const instance = getCurrentInstance()!;
    const state = useTransitionState();
    const hooks: BaseTransitionProps<Element> = {
      // The typed focus-room row fades itself out, or the real row takes its place in the same render.
      onLeave: (element, done) => listProps.instantLeave || (element as HTMLElement).dataset?.instantLeave
        ? done()
        : requestAnimationFrame(() => requestAnimationFrame(done)),
      onEnter: (element, done) => {
        if (!listProps.fadeEnter || typeof element.animate !== "function"
          || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
          done();
          return;
        }
        element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" })
          .finished.then(done, done);
      },
    };
    let children: VNode[] = [];
    let order: string | null = null;
    let positions: Map<HTMLElement, DOMRect> | null = null;
    onUpdated(() => {
      const before = positions;
      positions = null;
      if (before) playRoomOrderMove(before, `${listProps.name}-move`);
    });
    return () => {
      const next = getTransitionRawChildren(slots.default?.() ?? []);
      for (const child of next) {
        if (child.key != null) setTransitionHooks(child, resolveTransitionHooks(child, hooks, state, instance));
      }
      const nextOrder = next.map((child) => `${String(child.key)}:${listProps.rowLayout?.(String(child.key)) ?? ""}`).join("\n");
      if (order !== null && nextOrder !== order) {
        positions = new Map();
        for (const child of children) {
          const element = child.el as HTMLElement | null;
          if (element && typeof element.getBoundingClientRect === "function") positions.set(element, element.getBoundingClientRect());
        }
      }
      order = nextOrder;
      children = next;
      return h(listProps.tag, null, next);
    };
  },
});

/** True when `moveClass` gives the row a transition of its transform (Vue's hasCSSTransform, on a hidden copy). */
function hasMoveTransition(element: HTMLElement, moveClass: string): boolean {
  const container = element.parentNode;
  if (!container) return false;
  const copy = element.cloneNode() as HTMLElement;
  copy.classList.remove(moveClass);
  copy.classList.add(moveClass);
  copy.style.display = "none";
  container.appendChild(copy);
  // A computed style is live: read it while the copy is attached (a detached copy reads "").
  const style = window.getComputedStyle(copy);
  const properties = (style.transitionProperty || "").split(", ");
  const durations = (style.transitionDuration || "").split(", ");
  const delays = (style.transitionDelay || "").split(", ");
  container.removeChild(copy);
  const seconds = (value: string | undefined) => Number.parseFloat(value || "0") * (value?.trim().endsWith("ms") ? 0.001 : 1) || 0;
  return properties.some((property, index) => /^(transform|all)$/.test(property.trim())
    && seconds(durations[index % durations.length]) + seconds(delays[index % delays.length]) > 0);
}

/** Slides each row that moved from its old place to its new one (TransitionGroup's move). */
function playRoomOrderMove(before: Map<HTMLElement, DOMRect>, moveClass: string): void {
  for (const element of before.keys()) roomOrderMoveDone.get(element)?.();
  // As TransitionGroup does: no move without a CSS transform transition (reduced motion has `transition: none`).
  const first = [...before.keys()].find((element) => element.isConnected);
  if (!first || !hasMoveTransition(first, moveClass)) return;
  const moved: HTMLElement[] = [];
  for (const [element, old] of before) {
    if (!element.isConnected) continue;
    const rect = element.getBoundingClientRect();
    const dx = old.left - rect.left;
    const dy = old.top - rect.top;
    if (!dx && !dy) continue;
    let scaleX = element.offsetWidth ? rect.width / element.offsetWidth : 1;
    let scaleY = element.offsetHeight ? rect.height / element.offsetHeight : 1;
    if (!Number.isFinite(scaleX) || !scaleX || Math.abs(scaleX - 1) < 0.01) scaleX = 1;
    if (!Number.isFinite(scaleY) || !scaleY || Math.abs(scaleY - 1) < 0.01) scaleY = 1;
    element.style.transform = `translate(${dx / scaleX}px,${dy / scaleY}px)`;
    element.style.transitionDuration = "0s";
    moved.push(element);
  }
  if (!moved.length) return;
  void document.body.offsetHeight;
  for (const element of moved) {
    element.classList.add(moveClass);
    element.style.transform = element.style.transitionDuration = "";
    const done = (event?: TransitionEvent) => {
      if (event && (event.target !== element || !event.propertyName.endsWith("transform"))) return;
      element.removeEventListener("transitionend", done);
      roomOrderMoveDone.delete(element);
      element.classList.remove(moveClass);
    };
    roomOrderMoveDone.set(element, done);
    element.addEventListener("transitionend", done);
  }
}
