/**
 * Schedules: a prompt sent at a wall-clock time, once or repeating
 * (`docs/schedules.md`). This module is the shared model and the ONE
 * recurrence implementation, {@link nextOccurrencesAfter}: the server's
 * schedule clock arms with it, and the web and the agent tools preview with it.
 */
import { clampInt } from "./memoryValidation.ts";
import { isAgentType, type AgentType } from "./protocol.ts";
import { isThinkingLevel, type ThinkingLevel } from "./thinkingLevels.ts";
import {
  addDaysToDate,
  localDateOf,
  localWallTimeMs,
  wallClockMs,
} from "./zonedTime.ts";

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_OF_DAY_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Weekdays in ISO order, Monday first. */
export const SCHEDULE_WEEKDAYS = [
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
  "sun",
] as const;
export type ScheduleWeekday = (typeof SCHEDULE_WEEKDAYS)[number];

/** A local wall-clock time (`HH:MM`) in an explicit IANA zone. */
interface ScheduleWallClock {
  time: string;
  timeZone: string;
}

/**
 * The inclusive local dates (`YYYY-MM-DD`) a repeating Schedule runs between:
 * `startsOn` is the first date that may occur, `endsOn` the last.
 */
interface ScheduleRepeatWindow {
  startsOn?: string;
  endsOn?: string;
}

/**
 * When a Schedule occurs. Every time is a local wall-clock time in the
 * Schedule's own zone, so 11:00 stays 11:00 across a daylight-saving change.
 */
export type ScheduleTiming =
  | ({ kind: "once"; date: string } & ScheduleWallClock)
  | ({ kind: "daily" } & ScheduleWallClock & ScheduleRepeatWindow)
  /** Monday to Friday. */
  | ({ kind: "weekdays" } & ScheduleWallClock & ScheduleRepeatWindow)
  | ({ kind: "weekly"; days: ScheduleWeekday[] } & ScheduleWallClock &
      ScheduleRepeatWindow)
  /** Day 29–31 occurs on the month's last day when the month is shorter. */
  | ({ kind: "monthly"; day: number } & ScheduleWallClock &
      ScheduleRepeatWindow);

/**
 * A timing as a client supplies it: no zone. A Schedule's zone is fixed when it
 * is created; an edit's timing takes the stored one.
 */
export type ScheduleTimingInput = WithoutTimeZone<ScheduleTiming>;

/** `Omit` per union member, so each kind keeps its own fields. */
type WithoutTimeZone<T> = T extends unknown ? Omit<T, "timeZone"> : never;

/**
 * The persona a new-session Schedule starts. Only `developer` is excluded by
 * type; every other persona is left to the ordinary session-creation guard.
 */
export type ScheduleNewSessionPersona = Exclude<AgentType, "developer">;

/**
 * A new-session Schedule's runtime. Each field is set only when it was chosen
 * explicitly; for an agent-definition target an absent field is the
 * definition's default, read at occurrence time.
 */
export interface ScheduleRuntimeOverrides {
  /** Set together with `modelId`, or neither is. */
  provider?: string;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
  /** A pinned account; only the user sets one. Absent means Automatic. */
  credentialProfileId?: string;
}

/** Each occurrence starts a fresh top-level user session. */
export interface ScheduleNewSessionTarget {
  kind: "newSession";
  /** Equals the definition's persona when `agent` is set. */
  agentType: ScheduleNewSessionPersona;
  /** An agent definition's name. */
  agent?: string;
  projectId: string;
  taskId?: string;
  /** Without `agent`, `provider`, `modelId` and `thinkingLevel` are all set. */
  runtime: ScheduleRuntimeOverrides;
}

/** Where an occurrence goes: an existing session, or a new one. */
export type ScheduleTarget =
  { kind: "session"; sessionId: string } | ScheduleNewSessionTarget;

/** The existing session a target names; undefined for a new-session target. */
export function scheduleTargetSessionId(
  target: ScheduleTarget,
): string | undefined {
  return target.kind === "session" ? target.sessionId : undefined;
}

/** Refusal of a developer-persona new-session target, wherever it is checked. */
export const SCHEDULE_DEVELOPER_TARGET_REFUSAL =
  "New-session Schedules can't start developer sessions yet. For developer work, put the Schedule on an existing session.";

/**
 * The recorded reason of a new-session occurrence whose start ended before its
 * opening prompt was durably admitted.
 */
export const SCHEDULE_INTERRUPTED_START_REASON =
  "Interrupted while starting the new session. The scheduled prompt was not sent.";

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Why `runtime` is not a well-formed {@link ScheduleRuntimeOverrides}, or null.
 * With `complete`, the model and effort must both be set (a persona target).
 */
function scheduleRuntimeShapeError(
  runtime: unknown,
  complete: boolean,
): string | null {
  if (typeof runtime !== "object" || runtime === null || Array.isArray(runtime))
    return "target.runtime must be an object";
  const value = runtime as Record<string, unknown>;
  for (const key of ["provider", "modelId", "credentialProfileId"] as const)
    if (value[key] !== undefined && !isNonEmptyString(value[key]))
      return `target.runtime.${key} must be a non-empty string`;
  if ((value.provider === undefined) !== (value.modelId === undefined))
    return "target.runtime.provider and target.runtime.modelId must be set together";
  if (
    value.thinkingLevel !== undefined &&
    !isThinkingLevel(value.thinkingLevel)
  )
    return "target.runtime.thinkingLevel must be a thinking level";
  if (
    complete &&
    (value.provider === undefined || value.thinkingLevel === undefined)
  )
    return "target.runtime needs provider, modelId and thinkingLevel without target.agent";
  return null;
}

/**
 * Why `target` is not a well-formed {@link ScheduleTarget}, or null. Shape
 * only: whether the session, persona, definition, Project, Task or model
 * exists or may be used is decided where the target is used. A developer
 * persona is refused here, with {@link SCHEDULE_DEVELOPER_TARGET_REFUSAL}.
 */
export function scheduleTargetShapeError(target: unknown): string | null {
  if (typeof target !== "object" || target === null)
    return "target must be an object";
  const value = target as Record<string, unknown>;
  if (value.kind === "session")
    return isNonEmptyString(value.sessionId)
      ? null
      : "target.sessionId must be a non-empty string";
  if (value.kind !== "newSession")
    return "target.kind must be session or newSession";
  if (typeof value.agentType !== "string" || !isAgentType(value.agentType))
    return "target.agentType must be a persona";
  if (value.agentType === "developer") return SCHEDULE_DEVELOPER_TARGET_REFUSAL;
  if (value.agent !== undefined && !isNonEmptyString(value.agent))
    return "target.agent must be a non-empty string";
  if (!isNonEmptyString(value.projectId))
    return "target.projectId must be a non-empty string";
  if (value.taskId !== undefined && !isNonEmptyString(value.taskId))
    return "target.taskId must be a non-empty string";
  return scheduleRuntimeShapeError(value.runtime, value.agent === undefined);
}

/**
 * The fields a user edit may change, each only when the user changed it
 * (`updateSchedule`). The name, the zone and every authority field are not
 * among them. `targetSessionId` applies to an existing-session Schedule,
 * `newSessionTarget` and `runtime` to a new-session one; none switches the
 * target's kind.
 */
export interface ScheduleUserPatch {
  prompt?: string;
  timing?: ScheduleTimingInput;
  targetSessionId?: string;
  newSessionTarget?: Pick<
    ScheduleNewSessionTarget,
    "agentType" | "agent" | "projectId" | "taskId"
  >;
  /** Replaces the whole runtime; an absent field is the agent's default. */
  runtime?: ScheduleRuntimeOverrides;
}

/**
 * `GET /api/schedules/{id}/retarget-runtime`: the runtime a target-only save
 * of that new-session scope would store now (D11), derived by the save's own
 * code under the Schedule's enterprise requirement. Nothing is written.
 */
export interface ScheduleRetargetRuntimeResponse {
  runtime: ScheduleRuntimeOverrides;
}

/** Who created a Schedule, or who may change it without a card. */
export type ScheduleActor =
  { kind: "user" } | { kind: "session"; sessionId: string };

/** `claimed` is the one open state: the occurrence is owed. */
export const SCHEDULE_OCCURRENCE_STATES = [
  "claimed",
  "delivered",
  "started",
  "superseded",
  "withdrawn",
  "failed",
  "missed",
] as const;
export type ScheduleOccurrenceState =
  (typeof SCHEDULE_OCCURRENCE_STATES)[number];
export type ScheduleTerminalState = Exclude<ScheduleOccurrenceState, "claimed">;

/** One due time of a Schedule and what became of it. */
export interface ScheduleOccurrenceSummary {
  id: string;
  scheduleId: string;
  state: ScheduleOccurrenceState;
  /** The scheduled instant, never the delivery time. */
  dueAtMs: number;
  /** Absent for an occurrence recorded `missed` without being claimed. */
  claimedAtMs?: number;
  /** When it reached its terminal state. */
  endedAtMs?: number;
  /** The session it was delivered to or started, once known. */
  sessionId?: string;
  error?: string;
}

/** A Schedule as lists and the live projection show it. */
export interface ScheduleSummary {
  id: string;
  name: string;
  prompt: string;
  enabled: boolean;
  timing: ScheduleTiming;
  target: ScheduleTarget;
  createdBy: ScheduleActor;
  controlledBy: ScheduleActor;
  /** Created by an agent without a card; counts toward its cardless limit. */
  cardless: boolean;
  /**
   * The sealed enterprise requirement: sessions this Schedule starts must run
   * on an enterprise account. Read-only; once set it is never cleared.
   */
  requiresEnterprise?: true;
  /** The next instant the clock claims; absent while disabled or when none is left. */
  nextDueAtMs?: number;
  /** When the Schedule became `done`: it can produce nothing more and its last occurrence is terminal. */
  doneAtMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
  lastOccurrence?: ScheduleOccurrenceSummary;
}

/** The Schedules settings section ([Task-1499](pa://task/1499)). */
export interface ScheduleSettings {
  /** How late an occurrence found after downtime may still be claimed. */
  graceWindowMinutes: number;
  /** Active Schedules one session may control that it created without a card. */
  cardlessLimit: number;
  /**
   * Pause all: the clock claims nothing; due times pass as `missed`. Stored by
   * the schedule store; projected here.
   */
  paused: boolean;
}

export const DEFAULT_SCHEDULE_SETTINGS: ScheduleSettings = {
  graceWindowMinutes: 60,
  cardlessLimit: 10,
  paused: false,
};

/** The accepted range of each numeric field, shared with the registry. */
export const SCHEDULE_SETTINGS_RANGES = {
  graceWindowMinutes: { min: 0, max: 1440 },
  cardlessLimit: { min: 0, max: 100 },
} as const;

/**
 * A stored or client-supplied section made usable: an out-of-range number is
 * clamped, anything non-numeric or non-boolean falls back to the default.
 */
export function normalizeScheduleSettings(
  settings: Partial<ScheduleSettings> | undefined,
): ScheduleSettings {
  const range = SCHEDULE_SETTINGS_RANGES;
  return {
    graceWindowMinutes: clampInt(
      settings?.graceWindowMinutes,
      range.graceWindowMinutes.min,
      range.graceWindowMinutes.max,
      DEFAULT_SCHEDULE_SETTINGS.graceWindowMinutes,
    ),
    cardlessLimit: clampInt(
      settings?.cardlessLimit,
      range.cardlessLimit.min,
      range.cardlessLimit.max,
      DEFAULT_SCHEDULE_SETTINGS.cardlessLimit,
    ),
    paused:
      typeof settings?.paused === "boolean"
        ? settings.paused
        : DEFAULT_SCHEDULE_SETTINGS.paused,
  };
}

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/**
 * Which rule an invalid `timing` breaks first, or null when it is a valid
 * {@link ScheduleTiming}. Callers word it for their reader:
 * {@link scheduleTimingError} for agents and the server, the web editor for the
 * user.
 */
export type ScheduleTimingProblem =
  | "notObject"
  | "time"
  | "timeZone"
  | "date"
  | "days"
  | "day"
  | "kind"
  | "startsOn"
  | "endsOn"
  | "endsBeforeStarts";

/** The first rule `timing` breaks, or null when it is valid. */
export function scheduleTimingProblem(
  timing: unknown,
): ScheduleTimingProblem | null {
  if (typeof timing !== "object" || timing === null) return "notObject";
  const value = timing as Record<string, unknown>;
  if (typeof value.time !== "string" || !TIME_OF_DAY_RE.test(value.time))
    return "time";
  if (!isTimeZone(value.timeZone)) return "timeZone";
  switch (value.kind) {
    case "once":
      return isCalendarDate(value.date) ? null : "date";
    case "daily":
    case "weekdays":
      break;
    case "weekly": {
      const days = value.days;
      if (
        !Array.isArray(days) ||
        days.length === 0 ||
        !days.every((day) =>
          (SCHEDULE_WEEKDAYS as readonly unknown[]).includes(day),
        ) ||
        new Set(days).size !== days.length
      )
        return "days";
      break;
    }
    case "monthly":
      if (
        typeof value.day !== "number" ||
        !Number.isInteger(value.day) ||
        value.day < 1 ||
        value.day > 31
      )
        return "day";
      break;
    default:
      return "kind";
  }
  for (const key of ["startsOn", "endsOn"] as const)
    if (value[key] !== undefined && !isCalendarDate(value[key])) return key;
  if (
    typeof value.startsOn === "string" &&
    typeof value.endsOn === "string" &&
    value.startsOn > value.endsOn
  )
    return "endsBeforeStarts";
  return null;
}

const SCHEDULE_TIMING_ERRORS: Record<ScheduleTimingProblem, string> = {
  notObject: "timing must be an object",
  time: "timing.time must be HH:MM (24-hour)",
  timeZone: "timing.timeZone must be an IANA time zone",
  date: "timing.date must be a YYYY-MM-DD date",
  days: `timing.days must be distinct weekdays (${SCHEDULE_WEEKDAYS.join(", ")})`,
  day: "timing.day must be a whole number from 1 to 31",
  kind: "timing.kind must be once, daily, weekdays, weekly or monthly",
  startsOn: "timing.startsOn must be a YYYY-MM-DD date",
  endsOn: "timing.endsOn must be a YYYY-MM-DD date",
  endsBeforeStarts: "timing.endsOn must not be before timing.startsOn",
};

/** Why `timing` is not a valid {@link ScheduleTiming}, or null. */
export function scheduleTimingError(timing: unknown): string | null {
  const problem = scheduleTimingProblem(timing);
  return problem === null ? null : SCHEDULE_TIMING_ERRORS[problem];
}

/**
 * `timing` in its one stored form: only the keys of its kind, in a fixed
 * order, `days` in {@link SCHEDULE_WEEKDAYS} order, and an absent optional
 * date omitted. `timing` must be valid ({@link scheduleTimingError}).
 */
export function canonicalScheduleTiming(
  timing: ScheduleTiming,
): ScheduleTiming {
  const clock = { time: timing.time, timeZone: timing.timeZone };
  if (timing.kind === "once")
    return { kind: "once", date: timing.date, ...clock };
  const window = {
    ...(timing.startsOn !== undefined ? { startsOn: timing.startsOn } : {}),
    ...(timing.endsOn !== undefined ? { endsOn: timing.endsOn } : {}),
  };
  switch (timing.kind) {
    case "daily":
    case "weekdays":
      return { kind: timing.kind, ...clock, ...window };
    case "weekly":
      return {
        kind: "weekly",
        days: SCHEDULE_WEEKDAYS.filter((day) => timing.days.includes(day)),
        ...clock,
        ...window,
      };
    case "monthly":
      return { kind: "monthly", day: timing.day, ...clock, ...window };
  }
}

/** The contract text for a supplied timing that can never occur again. */
export const SCHEDULE_NO_FUTURE_OCCURRENCE =
  "Schedule timing has no future occurrence";

/**
 * Why a supplied, valid `timing` may not be written at `nowMs`, or null: every
 * supplied timing needs an occurrence strictly after now (`docs/schedules.md`,
 * Timing). One rule for the agent tools, the user's commands and the web
 * editor; a timing equal to a stored, spent one is refused the same way.
 */
export function scheduleTimingFutureError(
  timing: ScheduleTiming,
  nowMs: number,
): string | null {
  return nextOccurrencesAfter(canonicalScheduleTiming(timing), nowMs, 1)
    .length === 0
    ? SCHEDULE_NO_FUTURE_OCCURRENCE
    : null;
}

/** Whether two valid timings describe the same occurrences, key order aside. */
export function scheduleTimingsEqual(
  a: ScheduleTiming,
  b: ScheduleTiming,
): boolean {
  return (
    JSON.stringify(canonicalScheduleTiming(a)) ===
    JSON.stringify(canonicalScheduleTiming(b))
  );
}

/** ISO weekday of a calendar date; zone-free. */
function weekdayOf(date: string): ScheduleWeekday {
  // getUTCDay: 0 = Sunday.
  return SCHEDULE_WEEKDAYS[
    (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7
  ]!;
}

function lastDayOfMonth(date: string): number {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Whether `timing` repeats on local calendar `date` (window aside). */
function occursOn(timing: ScheduleTiming, date: string): boolean {
  switch (timing.kind) {
    case "once":
      return date === timing.date;
    case "daily":
      return true;
    case "weekdays": {
      const day = weekdayOf(date);
      return day !== "sat" && day !== "sun";
    }
    case "weekly":
      return timing.days.includes(weekdayOf(date));
    case "monthly":
      return (
        Number(date.slice(8, 10)) === Math.min(timing.day, lastDayOfMonth(date))
      );
  }
}

/**
 * A pattern that matches no date at all would scan forever; every valid one
 * matches within a month, so a scan this long without a match has none left.
 */
const MAX_DAYS_WITHOUT_MATCH = 400;

/**
 * The last date a timing can name: dates have four-digit years, and the day
 * after this one has no such date, so a scan stops here.
 */
const LAST_CALENDAR_DATE = "9999-12-31";

/**
 * The next `n` due instants of `timing` strictly after `afterMs`, ascending.
 *
 * Each due instant is the local wall-clock `time` on a matching local date in
 * `timing.timeZone`: a time the date skips (spring forward) occurs when the gap
 * ends, a time it repeats (fall back) once, at the first pass. `startsOn` and
 * `endsOn` are inclusive local dates. Fewer than `n` come back when the timing
 * runs out, none for a `once` already past; the calendar ends with 9999-12-31.
 */
export function nextOccurrencesAfter(
  timing: ScheduleTiming,
  afterMs: number,
  n: number,
): number[] {
  const out: number[] = [];
  if (n <= 0) return out;
  const { time, timeZone } = timing;
  const window: ScheduleRepeatWindow = timing.kind === "once" ? {} : timing;
  const today = localDateOf(afterMs, timeZone);
  // Past the calendar's end, no date is left.
  if (!ISO_DATE_RE.test(today)) return out;
  // A gap at the end of a local day moves that day's time onto the next one,
  // so the day before afterMs's local date may still hold a later instant.
  let date = addDaysToDate(today, -1);
  if (timing.kind === "once" && date < timing.date) date = timing.date;
  if (window.startsOn && date < window.startsOn) date = window.startsOn;
  let sinceMatch = 0;
  while (out.length < n && sinceMatch <= MAX_DAYS_WITHOUT_MATCH) {
    if (window.endsOn && date > window.endsOn) break;
    if (timing.kind === "once" && date > timing.date) break;
    if (occursOn(timing, date)) {
      sinceMatch = 0;
      const dueAtMs = localWallTimeMs(date, time, timeZone);
      if (dueAtMs > afterMs && dueAtMs > (out.at(-1) ?? -Infinity))
        out.push(dueAtMs);
    } else sinceMatch += 1;
    if (date === LAST_CALENDAR_DATE) break;
    date = addDaysToDate(date, 1);
  }
  return out;
}

const FORMAT_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const FORMAT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const pad2 = (value: number) => String(value).padStart(2, "0");

/**
 * The local wall clock of `atMs` in `timeZone`, field by field. Fixed English
 * names, so the text never depends on the host's locale data.
 */
function scheduleWallClock(atMs: number, timeZone: string) {
  const wall = new Date(wallClockMs(atMs, timeZone));
  return {
    weekday: FORMAT_WEEKDAYS[wall.getUTCDay()]!,
    day: wall.getUTCDate(),
    month: FORMAT_MONTHS[wall.getUTCMonth()]!,
    year: wall.getUTCFullYear(),
    time: `${pad2(wall.getUTCHours())}:${pad2(wall.getUTCMinutes())}`,
    offsetMinutes: Math.round((wall.getTime() - atMs) / 60_000),
  };
}

/**
 * A due time as the scheduled-prompt header shows it, in the occurrence's
 * frozen zone, without the year: `Wed 25 Nov 15:45`.
 */
export function formatScheduleDue(dueAtMs: number, timeZone: string): string {
  const wall = scheduleWallClock(dueAtMs, timeZone);
  return `${scheduleDateText(wall)} ${wall.time}`;
}

function scheduleDateText(wall: ReturnType<typeof scheduleWallClock>): string {
  return `${wall.weekday} ${wall.day} ${wall.month}`;
}

/**
 * The local date of `atMs` in `timeZone`, without the year, as a new-session
 * occurrence's title shows it: `Mon 30 Nov`.
 */
export function formatScheduleDate(atMs: number, timeZone: string): string {
  return scheduleDateText(scheduleWallClock(atMs, timeZone));
}

/**
 * An absolute instant with its zone and UTC offset, so a repeated wall time
 * of a fall-back night stays unambiguous:
 * `Wed 25 Nov 2026 15:45 Europe/Berlin (UTC+01:00)`.
 */
export function formatScheduleInstant(atMs: number, timeZone: string): string {
  const wall = scheduleWallClock(atMs, timeZone);
  const offset = Math.abs(wall.offsetMinutes);
  const sign = wall.offsetMinutes < 0 ? "-" : "+";
  return `${wall.weekday} ${wall.day} ${wall.month} ${wall.year} ${wall.time} ${timeZone} (UTC${sign}${pad2(Math.floor(offset / 60))}:${pad2(offset % 60)})`;
}
