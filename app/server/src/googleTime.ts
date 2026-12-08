import {
  formatLocalDateTime as formatZonedDateTime,
  localDateOf as zonedLocalDateOf,
  localDayRange as zonedLocalDayRange,
} from "./googleReadTime.ts";
import { userTimeZone } from "./userProfile.ts";

export { normalizeRfc3339 } from "./googleReadTime.ts";

/** RFC3339 [from, to) bounds of a local calendar day in `timeZone`. */
export function localDayRange(
  date: string,
  timeZone = userTimeZone(),
): { from: string; to: string } {
  return zonedLocalDayRange(date, timeZone);
}

/** The local calendar date (YYYY-MM-DD) an instant falls on in `timeZone`. */
export function localDateOf(value: string, timeZone = userTimeZone()): string {
  return zonedLocalDateOf(value, timeZone);
}

/** An instant as a local "DD.MM.YYYY, HH:MM" wall-clock string in `timeZone`. */
export function formatLocalDateTime(
  value: string | null | undefined,
  timeZone = userTimeZone(),
): string | null {
  return formatZonedDateTime(value, timeZone);
}
