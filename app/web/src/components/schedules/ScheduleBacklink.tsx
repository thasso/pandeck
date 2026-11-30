import { useEffect } from "react";
import type { ScheduleSummary } from "@assistant/shared/schedules";
import { schedulePath } from "../../hooks/useSessionRouting.ts";
import {
  scheduleBacklinkOf,
  type ScheduleHistoryEntry,
} from "../../lib/schedules.ts";
import { openInApp } from "./scheduleLinks.ts";

/**
 * @component ScheduleBacklink
 * @purpose The session inspector's `Started by Schedule {name}` line for a
 *   session a new-session Schedule started, with `· interrupted` when that
 *   start was interrupted (`docs/schedules.md`, Web).
 * @useWhen The session state carries `startedBySchedule`.
 * @intent Interrupted is derived from the occurrence naming this session
 *   (`scheduleBacklinkOf`), never a stored flag. When `lastOccurrence` is not
 *   that occurrence, this line holds the Schedule's history read open, as the
 *   detail page does, and releases it when it leaves or no longer needs it.
 */
export function ScheduleBacklink({
  sessionId,
  startedBy,
  schedule,
  history,
  onOpenHistory,
  onCloseHistory,
  onOpen,
}: {
  sessionId: string;
  startedBy: { scheduleId: string };
  /** The held summary of that Schedule, if any. */
  schedule: ScheduleSummary | undefined;
  /** Its history read (`state.scheduleHistory[id]`). */
  history: ScheduleHistoryEntry | undefined;
  onOpenHistory: (id: string) => void;
  onCloseHistory: (id: string) => void;
  onOpen: (path: string) => void;
}) {
  const { scheduleId } = startedBy;
  const { name, interrupted, readsHistory } = scheduleBacklinkOf(
    sessionId,
    scheduleId,
    schedule,
    history,
  );
  useEffect(() => {
    if (!readsHistory) return;
    onOpenHistory(scheduleId);
    return () => onCloseHistory(scheduleId);
  }, [readsHistory, scheduleId, onOpenHistory, onCloseHistory]);
  const path = schedulePath(scheduleId);
  return (
    <p className="pb-2 text-xs text-muted-foreground">
      Started by Schedule{" "}
      <a
        href={path}
        className="font-medium text-foreground hover:underline"
        onClick={(event) => openInApp(event, path, onOpen)}
      >
        {name}
      </a>
      {interrupted ? " · interrupted" : null}
    </p>
  );
}
