import { onBeforeUnmount, onMounted, type Ref } from "vue";

/**
 * When the window crosses 640 px in height, scrolls the focused control of the
 * sidebar's navigation back into view.
 */
export function useSidebarFocusOnResize(sidebarElement: Ref<HTMLElement | null>): void {
  let navigationHeightQuery: MediaQueryList | null = null;
  let navigationFocusFrame = 0;
  function revealFocusedNavigationItem(): void {
    cancelAnimationFrame(navigationFocusFrame);
    navigationFocusFrame = requestAnimationFrame(() => {
      navigationFocusFrame = 0;
      const sidebar = sidebarElement.value;
      const focused = document.activeElement;
      if (!sidebar || sidebar.closest("[inert]") || !(focused instanceof HTMLElement)
        || !sidebar.contains(focused) || !focused.closest(".sidebar-navigation")
        || !focused.getClientRects().length) return;
      // Switching scrolling ancestors must not leave keyboard focus offscreen.
      focused.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    });
  }
  onMounted(() => {
    navigationHeightQuery = window.matchMedia("(max-height: 640px)");
    navigationHeightQuery.addEventListener("change", revealFocusedNavigationItem);
  });
  onBeforeUnmount(() => {
    navigationHeightQuery?.removeEventListener("change", revealFocusedNavigationItem);
    cancelAnimationFrame(navigationFocusFrame);
  });

}
