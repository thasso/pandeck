/** Base UI's own default gap between a popup and the viewport edge. */
const EDGE_GAP_PX = 5;

export interface CollisionPadding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

const NO_INSETS: CollisionPadding = {
  top: EDGE_GAP_PX,
  right: EDGE_GAP_PX,
  bottom: EDGE_GAP_PX,
  left: EDGE_GAP_PX,
};

/**
 * Resolve the app's `--app-safe-area-*` insets to pixels. An installed iOS PWA
 * draws under the status bar and home indicator, and a popup positioned
 * against the bare viewport lands its first or last items there, where taps do
 * not reach the page.
 */
export function readSafeAreaCollisionPadding(): CollisionPadding {
  if (typeof document === "undefined" || !document.body) return NO_INSETS;
  const probe = document.createElement("div");
  probe.style.cssText =
    "position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;pointer-events:none;" +
    "padding:var(--app-safe-area-top,0px) var(--app-safe-area-right,0px) var(--app-safe-area-bottom,0px) var(--app-safe-area-left,0px)";
  document.body.appendChild(probe);
  const style = getComputedStyle(probe);
  const px = (value: string) => EDGE_GAP_PX + (Number.parseFloat(value) || 0);
  const padding = {
    top: px(style.paddingTop),
    right: px(style.paddingRight),
    bottom: px(style.paddingBottom),
    left: px(style.paddingLeft),
  };
  probe.remove();
  return padding;
}
