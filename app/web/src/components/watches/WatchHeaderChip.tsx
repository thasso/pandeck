import { memo } from "react";
import { Eye } from "lucide-react";
import type { WatchSummary } from "@assistant/shared/watches";
import { WATCHES_PATH, watchPath } from "../../hooks/useSessionRouting.ts";
import { watchSourceLabel } from "../../lib/watches.ts";
import { openInApp } from "../schedules/scheduleLinks.ts";

/**
 * @component WatchHeaderChip
 * @purpose The session header's sign that active Watches can prompt this
 *   session (`docs/watches.md`), linked to the Watch, or to the Watches page
 *   when there are several.
 * @useWhen Beside the session title, as a sibling of the title block's links,
 *   only while the session has an active Watch.
 * @intent The count shows from `md` up; on a phone the chip is the icon alone,
 *   and the label names the Watches at every width.
 */
export const WatchHeaderChip = memo(function WatchHeaderChip({
  watches,
  onOpen,
}: {
  /** The session's active Watches; at least one. */
  watches: readonly WatchSummary[];
  onOpen: (path: string) => void;
}) {
  const only = watches.length === 1 ? watches[0] : undefined;
  const href = only ? watchPath(only.id) : WATCHES_PATH;
  const label = only
    ? `Active Watch: ${only.name} (${watchSourceLabel(only.source)})`
    : `${watches.length} active Watches: ${watches.map((watch) => (watch.source.kind === "jiraComment" ? watch.name : `${watch.name} (${watchSourceLabel(watch.source)})`)).join(", ")}`;
  return (
    <a
      href={href}
      onClick={(event) => openInApp(event, href, onOpen)}
      aria-label={label}
      title={label}
      className="inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground"
    >
      <Eye aria-hidden className="size-3 shrink-0" />
      <span className="hidden tabular-nums md:inline">{watches.length}</span>
    </a>
  );
});
