import { useMemo } from "react";
import { Eye, TriangleAlert } from "lucide-react";
import type { ScheduleSummary } from "@assistant/shared/schedules";
import { watchEnded, type WatchSummary } from "@assistant/shared/watches";
import { ListRow } from "../common/ListRow.tsx";
import { EmptyBox, ErrorNote, PaneLoading } from "../common/load.tsx";
import type { RowDensity } from "../../lib/rowDensity.ts";
import { scheduleNextLabel, visibleSchedules } from "../../lib/schedules.ts";
import { watchNeedsAttention } from "../../lib/watches.ts";

/**
 * @component SchedulesBrowser
 * @purpose The Schedules section's browser: the active Schedules, each with
 *   its next due time and a marker when its last occurrence failed (U2),
 *   under an "All Watches" row that opens the Watches page (`docs/watches.md`).
 * @useWhen The sidebar's Schedules section on a wide layout; a phone's
 *   browser screen shows the full page instead.
 * @intent Minimal on purpose: on/off, delete, Pause all and the Done filter
 *   live on the page. The host's scroll container keeps position by row id.
 */
export function SchedulesBrowser({
  schedules,
  answered,
  listError,
  onRetry,
  selectedId,
  density,
  onOpen,
  watches,
  watchesSelected,
  onOpenWatches,
}: {
  schedules: readonly ScheduleSummary[];
  answered: boolean;
  listError: string | null;
  onRetry: () => void;
  selectedId: string | null;
  density: RowDensity;
  onOpen: (id: string) => void;
  watches: readonly WatchSummary[];
  /** The Watches page or a Watch's detail is open. */
  watchesSelected: boolean;
  onOpenWatches: () => void;
}) {
  const rows = useMemo(
    () => visibleSchedules(schedules, "active"),
    [schedules],
  );
  const current = watches.filter((watch) => !watchEnded(watch));
  const attention = current.some(watchNeedsAttention);
  return (
    <div className="flex flex-col gap-2">
      <ListRow
        density={density}
        active={watchesSelected}
        aria-current={watchesSelected ? "page" : undefined}
        rowProps={{ "data-list-row-id": "watches" }}
        onOpen={onOpenWatches}
        leading={
          attention ? (
            <TriangleAlert className="size-3.5 text-destructive" aria-hidden />
          ) : (
            <Eye className="size-3.5 text-muted-foreground" aria-hidden />
          )
        }
        title={
          <span className="truncate">
            All Watches
            {attention ? (
              <span className="sr-only"> need attention</span>
            ) : null}
          </span>
        }
        trailing={
          current.length ? (
            <span className="text-xs text-muted-foreground tabular-nums">
              {current.length}
            </span>
          ) : undefined
        }
      />
      {listError ? <ErrorNote message={listError} onRetry={onRetry} /> : null}
      {!answered ? (
        listError ? null : (
          <PaneLoading className="flex-none p-3" />
        )
      ) : rows.length === 0 ? (
        <EmptyBox>
          No Schedules. Agents create them for their sessions.
        </EmptyBox>
      ) : (
        <div className="flex flex-col">
          {rows.map((schedule) => {
            const failed = schedule.lastOccurrence?.state === "failed";
            return (
              <ListRow
                key={schedule.id}
                density={density}
                active={schedule.id === selectedId}
                aria-current={schedule.id === selectedId ? "page" : undefined}
                rowProps={{ "data-list-row-id": schedule.id }}
                onOpen={() => onOpen(schedule.id)}
                leading={
                  failed ? (
                    <TriangleAlert
                      className="size-3.5 text-destructive"
                      aria-hidden
                    />
                  ) : undefined
                }
                title={
                  <span className="truncate">
                    {schedule.name}
                    {failed ? <span className="sr-only"> failed</span> : null}
                  </span>
                }
                trailing={
                  <span className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                    {scheduleNextLabel(schedule)}
                  </span>
                }
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
