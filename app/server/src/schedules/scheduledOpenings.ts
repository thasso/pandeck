/**
 * The new-session openings this process owes (`docs/schedules.md`, "Admission
 * and crash safety"): an occurrence enters once its start attached the
 * session it created, and leaves when it ends. Only this set makes a lane owe
 * a new-session opening, so after a restart, when it is empty, no lane ever
 * sends one; boot recovery settles it from evidence instead.
 *
 * It also owns the D3 check of a new-session target's Project and Task: the
 * start runs it before each initialization write, and the lane once more in
 * the opening's final synchronous `admit`, so a deletion during ANY earlier
 * await (creation, initialization, the lane's acquisition, the turn door)
 * fails the occurrence before its durable append.
 */
import type { ScheduleNewSessionTarget } from "@assistant/shared/schedules";
import { projectStore } from "../db/projectStore.ts";
import { readTask } from "../tasks.ts";

const owed = new Set<string>();

/** The openings owed in this process, read by the owed queries. */
export const openingsOwedInProcess: ReadonlySet<string> = owed;

/** Owe an attached opening in this process. */
export function oweScheduledOpening(occurrenceId: string): void {
  owed.add(occurrenceId);
}

/** Stop owing an opening: it ended, or its start failed. */
export function dropScheduledOpening(occurrenceId: string): void {
  owed.delete(occurrenceId);
}

/** Test seam: forget every owed opening, as a restart does. */
export function forgetScheduledOpeningsForTests(): void {
  owed.clear();
}

/** The Project's own D3 reason when it is gone; undefined while it exists. */
export function scheduledProjectGone(projectId: string): string | undefined {
  return projectStore.get(projectId)
    ? undefined
    : `Project not found: ${projectId}`;
}

/** The Task's own D3 reason when it is gone; a done or archived Task is not. */
function scheduledTaskGone(taskId: string | undefined): string | undefined {
  if (taskId === undefined) return undefined;
  return readTask(taskId) ? undefined : `Task not found: ${taskId}`;
}

/** The first D3 reason of a new-session target, Project before Task. */
export function scheduledContextGone(
  target: ScheduleNewSessionTarget,
): string | undefined {
  return (
    scheduledProjectGone(target.projectId) ?? scheduledTaskGone(target.taskId)
  );
}
