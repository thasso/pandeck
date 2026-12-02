import type { ReactNode } from "react";

type UnreadDotPlacement = "toolbar" | "avatar" | "icon";

const placementClasses: Record<UnreadDotPlacement, string> = {
  toolbar: "right-1 top-1 size-1.5",
  avatar: "-right-0.5 -top-0.5 size-2.5 border-2 border-card",
  icon: "-right-0.5 -top-0.5 size-1.5",
};

/**
 * @component UnreadDot
 * @purpose Tiny accent dot used to indicate unread or pending attention without showing a count.
 * @useWhen A compact icon, avatar, or toolbar action needs a binary "something needs attention" marker.
 * @avoidWhen The exact number, severity, or progress amount is essential to the user's next action; use local text or a richer badge near the content instead.
 * @intent Shared visual language for low-space unread indicators. Toolbar dots sit inside a size-8 button; icon dots sit just outside the glyph; avatar dots add a panel-colored border.
 */
export function UnreadDot({
  title = "Unread",
  placement = "toolbar",
  className = "",
}: {
  title?: string;
  placement?: UnreadDotPlacement;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      title={title}
      className={`absolute z-20 rounded-full bg-primary ${placementClasses[placement]} ${className}`}
    />
  );
}

/** An icon-sized overlay: the marker never participates in slot sizing. */
export function UnreadIcon({
  icon,
  unread,
}: {
  icon: ReactNode;
  unread: boolean;
}) {
  return (
    <span className="relative inline-flex shrink-0">
      {icon}
      {unread ? <UnreadDot placement="icon" /> : null}
    </span>
  );
}

/** The count's chip, shared by the overlay and the inline form. */
const COUNT_CHIP =
  "flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-xs font-medium text-primary-foreground tabular-nums";

/**
 * An icon-sized count overlay, the numeric sibling of `UnreadIcon`: absolute,
 * so the slot it sits in keeps its width whatever the number. Nothing renders
 * at 0. The host names the count in its own accessible label. Only for an icon
 * with no label beside it: the overlay reaches past the glyph and would cover
 * the label's start, so a labelled row puts `InlineCount` after its label.
 */
export function CountIcon({ icon, count }: { icon: ReactNode; count: number }) {
  return (
    <span className="relative inline-flex shrink-0">
      {icon}
      {count > 0 ? (
        <span
          aria-hidden="true"
          data-nav-count=""
          className={`absolute -top-1.5 -right-2 z-20 ${COUNT_CHIP}`}
        >
          {count}
        </span>
      ) : null}
    </span>
  );
}

/**
 * The same count as a chip in the flow, for a row that shows its label: it
 * follows the label instead of overlaying the icon. Nothing renders at 0, and
 * the host names the count in its own accessible label.
 */
export function InlineCount({
  count,
  className = "",
}: {
  count: number;
  className?: string;
}) {
  if (count <= 0) return null;
  return (
    <span
      aria-hidden="true"
      data-nav-count=""
      className={`shrink-0 ${COUNT_CHIP} ${className}`}
    >
      {count}
    </span>
  );
}
