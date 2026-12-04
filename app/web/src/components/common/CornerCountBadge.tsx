import type { ReactNode } from "react";
import { cn } from "cn";

/**
 * @component CornerCountBadge
 * @purpose The small count pinned to an icon button's top-right corner
 *   (pending comments, conversation branches, dock badges).
 * @useWhen An icon button carries a count; the button must be `relative`.
 * @intent One size for every such count, small enough not to cover the icon.
 */
export function CornerCountBadge({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "pointer-events-none absolute -top-0.5 -right-0.5 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-1 text-[10px] leading-none font-semibold tabular-nums text-primary-foreground",
        className,
      )}
    >
      {children}
    </span>
  );
}
