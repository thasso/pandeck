/**
 * The new-session openings this process owes (`docs/schedules.md`, "Admission
 * and crash safety"): an occurrence enters once its start attached the
 * session it created, and leaves when it ends. Only this set makes a lane owe
 * a new-session opening, so after a restart, when it is empty, no lane ever
 * sends one; boot recovery settles it from evidence instead.
 */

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
