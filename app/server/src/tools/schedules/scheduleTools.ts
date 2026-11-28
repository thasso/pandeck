/**
 * `schedule_read` and `schedule_manage` (`docs/schedules.md`, Agent tools and
 * "Who may change what"): an agent reads every Schedule; each manage row is
 * classified live by the first-match authority table
 * (`classifyScheduleOperation`).
 *
 * - `cardless` rows (a NEAR existing-session target this session controls,
 *   within its cardless limit) are written at once, in one synchronous block
 *   with no await between the live read and the store call.
 * - `grant` and `card` rows are validated and queued, never written; every
 *   queued row of a call goes on ONE `scheduleChange` card, whose executor
 *   re-checks each row at approval. A later row naming an already-queued
 *   Schedule follows it (D6) and can never be cardless: approval makes the
 *   Schedule the user's.
 *
 * Authority is never read from the row. The caller's enterprise requirement
 * is read once per call, before its first await, and sealed onto every
 * cardless create, prompt or target change and onto the card.
 *
 * Rows are independent: each one is written or queued whole, or not at all,
 * and reports its own result, so a call throws only for a bad top level or
 * when every row failed. The row schema is typeless (`tools/CLAUDE.md`);
 * `execute` checks it.
 */
// The admission resolver registers when this module loads, so a store end of
// an attempted occurrence this tool triggers never runs without it.
import "../../schedules/scheduledPrompts.ts";
import type {
  ScheduleChangeApprovalItem,
  ScheduleChangeSnapshot,
  ThinkingLevel,
} from "@assistant/shared";
import {
  nextOccurrencesAfter,
  formatScheduleInstant,
  scheduleTargetSessionId,
  scheduleTargetShapeError,
  scheduleTimingError,
  scheduleTimingFutureError,
  SCHEDULE_DEVELOPER_TARGET_REFUSAL,
  type ScheduleActor,
  type ScheduleNewSessionPersona,
  type ScheduleNewSessionTarget,
  type ScheduleOccurrenceSummary,
  type ScheduleSummary,
  type ScheduleTarget,
  type ScheduleTiming,
} from "@assistant/shared/schedules";
import {
  AgentSpawnRefusedError,
  resolveAgentRole,
} from "../../agents/agentSpawn.ts";
import {
  checkText,
  ScheduleCardlessLimitError,
  scheduleStore,
  type ScheduleUpdate,
} from "../../db/scheduleStore.ts";
import { sessionStore } from "../../db/sessionStore.ts";
import {
  approvalCardReference,
  createApproval,
} from "../../pendingApprovals.ts";
import {
  classifyScheduleOperation,
  isNearTarget,
  liveScheduleAuthority,
  type ScheduleAuthorityOperation,
} from "../../schedules/scheduleAuthority.ts";
import {
  resolveScheduleHints,
  type ScheduleHintBase,
  type ScheduleRuntimeHints,
} from "../../schedules/scheduledRuntime.ts";
import { sourceRequiresEnterprise } from "../../sessionEnterprise.ts";
import { fallbackRuntimeOf } from "../../sessionSpawn.ts";
import { getSettings } from "../../settings.ts";
import { userTimeZone } from "../../userProfile.ts";
import {
  defineAgentTool,
  type AgentTool,
  type ToolResult,
} from "../../mcp/tool.ts";
import { parseOnceAt } from "./timingInput.ts";

const READ_DEFAULT = 50;
const READ_MAX = 100;
const MANAGE_MAX_ROWS = 20;
const LIST_PROMPT_CHARS = 200;
const HISTORY_MAX = 50;
const NEXT_OCCURRENCES = 3;
const MINUTE_MS = 60_000;

const OPERATIONS = ["create", "update", "enable", "disable", "delete"] as const;
type Operation = (typeof OPERATIONS)[number];

/** The fields each operation takes, `operation` aside. */
const ROW_FIELDS: Record<Operation, readonly string[]> = {
  create: [
    "name",
    "prompt",
    "targetSessionId",
    "newSession",
    "timing",
    "enabled",
  ],
  update: ["id", "name", "prompt", "targetSessionId", "newSession", "timing"],
  enable: ["id"],
  disable: ["id"],
  delete: ["id"],
};

const NEW_SESSION_FIELDS = [
  "agentType",
  "agent",
  "projectId",
  "taskId",
  "provider",
  "modelId",
  "thinkingLevel",
];
const USER: ScheduleActor = { kind: "user" };

const ONCE_FIELDS = ["kind", "at"];
const REPEAT_FIELDS = ["kind", "time", "days", "day", "startsOn", "endsOn"];

interface ScheduleToolsOptions {
  /** The instant a call treats as now; the wall clock in production. */
  now?: () => number;
}

export function scheduleTools(options: ScheduleToolsOptions = {}): AgentTool[] {
  const now = options.now ?? Date.now;
  return [readTool(now), manageTool(now)];
}

/* ---------------------------------- read ---------------------------------- */

const READ_STATES = ["enabled", "disabled", "done"] as const;
type ReadState = (typeof READ_STATES)[number];

function readTool(now: () => number) {
  return defineAgentTool<{
    id?: unknown;
    targetSessionId?: unknown;
    createdBy?: unknown;
    state?: unknown;
    maxResults?: unknown;
  }>({
    name: "schedule_read",
    label: "Schedules: Read",
    description:
      "List Schedules, or read one by id with its full prompt, next three occurrences and history. Every Schedule is readable, whoever created it. A list shows each Schedule's next and last occurrence with its prompt clipped.",
    searchHint:
      "schedule schedules timer reminder later recurring cron wall-clock occurrence",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "string", description: "One Schedule by id, e.g. sch_12." },
        targetSessionId: {
          type: "string",
          description: "Only Schedules that deliver into this session.",
        },
        createdBy: {
          type: "string",
          description: 'Only Schedules created by this session id, or "user".',
        },
        state: { type: "string", enum: ["enabled", "disabled", "done"] },
        maxResults: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          default: 50,
        },
      },
    },
    async execute(params) {
      const id = optionalString(params.id, "id");
      if (id !== undefined) {
        const schedule = scheduleStore.get(id);
        if (!schedule) throw new Error(`Schedule not found: ${id}`);
        return compact(
          detailOf(
            schedule,
            now(),
            await targetReadOf(schedule.target, new Map()),
          ),
        );
      }
      const target = optionalString(params.targetSessionId, "targetSessionId");
      const createdBy = optionalString(params.createdBy, "createdBy");
      const state = params.state;
      if (
        state !== undefined &&
        !(READ_STATES as readonly unknown[]).includes(state)
      )
        throw new Error("state must be enabled, disabled or done.");
      const max = params.maxResults ?? READ_DEFAULT;
      if (
        typeof max !== "number" ||
        !Number.isInteger(max) ||
        max < 1 ||
        max > READ_MAX
      )
        throw new Error(
          `maxResults must be a whole number from 1 to ${READ_MAX}.`,
        );
      const matched = scheduleStore
        .list()
        .filter(
          (schedule) =>
            (target === undefined ||
              scheduleTargetSessionId(schedule.target) === target) &&
            (createdBy === undefined ||
              actorText(schedule.createdBy) === createdBy) &&
            (state === undefined || stateOf(schedule) === state),
        );
      const kept = matched.slice(0, max);
      return compact({
        schedules: await listItemsOf(kept),
        count: kept.length,
        truncated: matched.length > kept.length,
      });
    },
  });
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${name} must be a string.`);
  return value;
}

function stateOf(schedule: ScheduleSummary): ReadState {
  if (schedule.doneAtMs !== undefined) return "done";
  return schedule.enabled ? "enabled" : "disabled";
}

/** An actor as the read's `createdBy` filter names it. */
function actorText(actor: ScheduleActor): string {
  return actor.kind === "user" ? "user" : actor.sessionId;
}

function instant(ms: number, schedule: ScheduleSummary): string {
  return formatScheduleInstant(ms, schedule.timing.timeZone);
}

/** The read fields a list and a read by id share, prompt aside. */
function headOf(schedule: ScheduleSummary, target: TargetRead) {
  const last = schedule.lastOccurrence;
  return {
    id: schedule.id,
    name: schedule.name,
    state: stateOf(schedule),
    target,
    timing: schedule.timing,
    ...(schedule.nextDueAtMs !== undefined
      ? { next: instant(schedule.nextDueAtMs, schedule) }
      : {}),
    ...(last
      ? {
          lastOccurrence: {
            state: last.state,
            due: instant(last.dueAtMs, schedule),
            ...(last.error !== undefined ? { error: last.error } : {}),
            ...(last.sessionId !== undefined
              ? { sessionId: last.sessionId }
              : {}),
          },
        }
      : {}),
    createdBy: actorText(schedule.createdBy),
    controlledBy: actorText(schedule.controlledBy),
    cardless: schedule.cardless,
  };
}

/** Each definition is read once per call. */
async function listItemsOf(schedules: readonly ScheduleSummary[]) {
  const defaults: DefaultsCache = new Map();
  return Promise.all(
    schedules.map(async (schedule) => ({
      ...headOf(schedule, await targetReadOf(schedule.target, defaults)),
      prompt: clipPrompt(schedule.prompt),
    })),
  );
}

/** Which runtime values a Schedule sets and which are its agent's defaults. */
interface RuntimeFieldRead<T> {
  /** Absent when the definition's default cannot be read now. */
  value?: T;
  source: "explicit" | "definition";
}

type TargetRead =
  | { sessionId: string }
  | (Omit<ScheduleNewSessionTarget, "runtime"> & {
      runtime: {
        model: RuntimeFieldRead<{ provider: string; modelId: string }>;
        thinkingLevel: RuntimeFieldRead<ThinkingLevel>;
        /** Automatic, or the account the user pinned. */
        account: "automatic" | { credentialProfileId: string };
      };
    });

interface DefinitionDefaults {
  model?: { provider: string; modelId: string };
  thinkingLevel?: ThinkingLevel;
}

type DefaultsCache = Map<string, Promise<DefinitionDefaults>>;

/**
 * A definition's current defaults, as an un-hinted row starts from: its first
 * listed model and effort. A read only shows them, so a definition that
 * cannot be read now leaves the values out.
 */
async function definitionDefaultsOf(
  agent: string,
): Promise<DefinitionDefaults> {
  try {
    const role = await resolveAgentRole(agent);
    const first = role.listed[0]?.runtime;
    return {
      ...(first
        ? {
            model: {
              provider: first.model.provider,
              modelId: first.model.id,
            },
          }
        : {}),
      thinkingLevel: first?.thinkingLevel ?? role.effort,
    };
  } catch {
    return {};
  }
}

/** A target as `schedule_read` shows it, runtime values marked. */
async function targetReadOf(
  target: ScheduleTarget,
  cache: DefaultsCache,
): Promise<TargetRead> {
  if (target.kind === "session") return { sessionId: target.sessionId };
  const { runtime, ...rest } = target;
  let defaults: DefinitionDefaults = {};
  if (target.agent !== undefined) {
    let pending = cache.get(target.agent);
    if (!pending) {
      pending = definitionDefaultsOf(target.agent);
      cache.set(target.agent, pending);
    }
    defaults = await pending;
  }
  const model =
    runtime.provider !== undefined && runtime.modelId !== undefined
      ? { provider: runtime.provider, modelId: runtime.modelId }
      : undefined;
  return {
    ...rest,
    runtime: {
      model: model
        ? { value: model, source: "explicit" }
        : {
            ...(defaults.model ? { value: defaults.model } : {}),
            source: "definition",
          },
      thinkingLevel:
        runtime.thinkingLevel !== undefined
          ? { value: runtime.thinkingLevel, source: "explicit" }
          : {
              ...(defaults.thinkingLevel !== undefined
                ? { value: defaults.thinkingLevel }
                : {}),
              source: "definition",
            },
      account:
        runtime.credentialProfileId !== undefined
          ? { credentialProfileId: runtime.credentialProfileId }
          : "automatic",
    },
  };
}

function clipPrompt(prompt: string): string {
  const chars = Array.from(prompt);
  return chars.length <= LIST_PROMPT_CHARS
    ? prompt
    : `${chars.slice(0, LIST_PROMPT_CHARS).join("")}…`;
}

function detailOf(
  schedule: ScheduleSummary,
  nowMs: number,
  target: TargetRead,
) {
  return {
    ...headOf(schedule, target),
    prompt: schedule.prompt,
    nextOccurrences: nextOccurrencesOf(schedule, nowMs),
    history: scheduleStore
      .history(schedule.id)
      .slice(0, HISTORY_MAX)
      .map((occurrence) => historyItemOf(occurrence, schedule)),
  };
}

function historyItemOf(
  occurrence: ScheduleOccurrenceSummary,
  schedule: ScheduleSummary,
) {
  return {
    id: occurrence.id,
    state: occurrence.state,
    due: instant(occurrence.dueAtMs, schedule),
    ...(occurrence.claimedAtMs !== undefined
      ? { claimed: instant(occurrence.claimedAtMs, schedule) }
      : {}),
    ...(occurrence.endedAtMs !== undefined
      ? { ended: instant(occurrence.endedAtMs, schedule) }
      : {}),
    ...(occurrence.sessionId !== undefined
      ? { sessionId: occurrence.sessionId }
      : {}),
    ...(occurrence.error !== undefined ? { error: occurrence.error } : {}),
  };
}

/** The next three occurrences after `nowMs`; none for a disabled or done Schedule. */
function nextOccurrencesOf(schedule: ScheduleSummary, nowMs: number): string[] {
  if (!schedule.enabled || schedule.doneAtMs !== undefined) return [];
  return nextOccurrencesAfter(schedule.timing, nowMs, NEXT_OCCURRENCES).map(
    (ms) => instant(ms, schedule),
  );
}

/** A compact JSON answer: the text is the payload, also kept as details. */
function compact(payload: unknown): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    details: payload,
  };
}

/* --------------------------------- manage --------------------------------- */

/*
 * The row schema is deliberately TYPELESS, as `session_send_prompt`'s is: pi
 * validates a call against the schema before `execute` and refuses the WHOLE
 * call on a failure, so one malformed row would fail its siblings. The types
 * live in the descriptions; `execute` checks each row.
 */
const ROW = {
  description: "One operation.",
  properties: {
    operation: {
      description: "string — create, update, enable, disable or delete.",
    },
    id: {
      description: "string — the Schedule, for every operation but create.",
    },
    name: {
      description:
        "string — create (required), update. A short label; the target sees it in the prompt's header.",
    },
    prompt: {
      description:
        "string — create (required), update. Plain Markdown; no attachments, /skill commands or placeholders.",
    },
    targetSessionId: {
      description:
        "string — create, update: an existing session to deliver into. A create takes this or newSession.",
    },
    newSession: {
      description:
        "object — create, update: each occurrence starts a new session instead. {agent?, agentType?, projectId, taskId?, provider?, modelId?, thinkingLevel?}. agent is an agent definition; without it agentType is the persona (default \"assistant\"). provider+modelId and thinkingLevel are exact hints, never substituted; with agent, unhinted fields stay the agent's defaults; a persona fills unhinted fields from the runtime it had, else this session's. Switching from a persona to an agent drops earlier overrides. The account is chosen automatically.",
    },
    timing: {
      description:
        'object — create (required), update (replaces the whole timing). {kind:"once", at} where at is a local date-time "2026-11-25 15:45", an ISO time with offset "2026-11-25T15:45+01:00", or a relative "in 45m", "in 2h", "in 1d" (1d is 24 hours); seconds round up to the minute. Repeating: {kind:"daily"|"weekdays", time:"HH:MM"}, {kind:"weekly", days:["mon",…], time}, {kind:"monthly", day:1–31, time} (a shorter month uses its last day); each may add startsOn and endsOn, inclusive YYYY-MM-DD dates.',
    },
    enabled: { description: "boolean — create only; default true." },
  },
} as const;

type RowResult =
  | { operation: string; ok: true; schedule: ScheduleEcho }
  | {
      operation: string;
      ok: true;
      pending: "approval";
      rowId: string;
      id?: string;
    }
  | { operation: "delete"; ok: true; id: string; deleted: true }
  | { operation?: string; ok: false; id?: string; error: string };

interface ScheduleEcho {
  id: string;
  name: string;
  enabled: boolean;
  target: TargetEcho;
  timing: ScheduleTiming;
  timeZone: string;
  nextOccurrences: string[];
}

type TargetEcho = { sessionId: string } | ScheduleNewSessionTarget;

/** A target as the tools echo it: an existing session by id, a new one as stored. */
function targetEchoOf(target: ScheduleTarget): TargetEcho {
  return target.kind === "session" ? { sessionId: target.sessionId } : target;
}

function manageTool(now: () => number) {
  return defineAgentTool<{ operations?: unknown }>({
    name: "schedule_manage",
    label: "Schedules: Manage",
    description:
      'Create, change, enable, disable or delete Schedules: a prompt delivered at a wall-clock time, once or repeating (daily, weekdays, weekly or monthly; never more often than daily), into an existing session or as a new session. A Schedule is for a time; to wait for a condition use Monitor or background work. Write the prompt so it stands on its own: by the time it arrives, compaction may have removed why it was set ("check CI for PR #382 in pandeck; merge if green", not "check it"). You apply directly only rows for this session or a session you spawned and still own, on Schedules this session controls, within a limited number. Every other row, and every new-session create or prompt, target or runtime change, goes on one approval card for the call; then end your turn. Times are in the user\'s time zone. Results echo the next three occurrences.',
    searchHint:
      "schedule later remind at time tomorrow every day weekly monthly recurring prompt cron new session agent",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["operations"],
      properties: {
        operations: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          description:
            "Applied in order; each one is written or proposed whole, or fails alone.",
          items: ROW,
        },
      },
    },
    async execute(params, ctx) {
      const rows = topLevelRows(params);
      const caller = ctx.session.sessionId;
      // Captured before the first await of the call and sealed onto every
      // write and the card, so nothing a later await sees can lower it.
      const requiresEnterprise = sourceRequiresEnterprise([caller]);
      const proposer = fallbackRuntimeOf(sessionStore.get(caller));
      const author: CallAuthor = {
        caller,
        requiresEnterprise,
        proposer,
        ...(await approvalSide()),
      };
      const queue: Item[] = [];
      const results: RowResult[] = [];
      for (const [index, raw] of rows.entries())
        results.push(await runRow(raw, `r${index + 1}`, author, queue, now));
      const failed = results.find((result) => !result.ok);
      if (failed && results.every((result) => !result.ok))
        throw new Error(failed.error);
      if (queue.length === 0) return compact({ results });
      const card = createApproval({
        sessionId: caller,
        kind: "scheduleChange",
        title: cardTitle(queue),
        summary: queue.map((item) => item.after.name).join(", "),
        sourceToolCallId: ctx.toolCallId,
        body: {
          kind: "scheduleChange",
          ...(author.requiresEnterprise ? { requiresEnterprise: true } : {}),
          items: queue,
        },
      });
      return {
        ...compact({
          results,
          approvalCardReference: approvalCardReference(card),
        }),
        terminate: true,
      };
    },
  });
}

/** D8's card titles. */
function cardTitle(queue: readonly Item[]): string {
  if (queue.length > 1) return `Change ${queue.length} Schedules`;
  return queue[0]?.operation === "create"
    ? "Create a Schedule"
    : "Change a Schedule";
}

function topLevelRows(params: Record<string, unknown>): unknown[] {
  const stray = Object.keys(params).filter(
    (key) => key !== "operations" && params[key] !== undefined,
  );
  if (stray.length > 0)
    throw new Error(
      `schedule_manage takes only operations; got ${stray.join(", ")}.`,
    );
  const rows = params.operations;
  if (!Array.isArray(rows))
    throw new Error("operations must be an array of operation objects.");
  if (rows.length === 0 || rows.length > MANAGE_MAX_ROWS)
    throw new Error(
      `operations takes 1 to ${MANAGE_MAX_ROWS} operations; got ${rows.length}.`,
    );
  return rows;
}

/**
 * The card side, loaded late: the executor and the user's target check reach
 * the hub, which reaches the tool catalog that holds this module. Loading the
 * executor registers it (production also registers it at startup).
 */
async function approvalSide() {
  const { runtimePreviewOf } =
    await import("../../schedules/scheduleChangeExecutor.ts");
  const { assertUserTarget } =
    await import("../../schedules/scheduleUserCommands.ts");
  return { runtimePreviewOf, assertUserTarget };
}

/** Who writes or proposes a call's rows; the requirement is fixed before the call's first await. */
interface CallAuthor extends Awaited<ReturnType<typeof approvalSide>> {
  caller: string;
  /** Sealed, never cleared. */
  requiresEnterprise: boolean;
  /** A new persona target's base for unnamed runtime fields. */
  proposer: ReturnType<typeof fallbackRuntimeOf>;
}

type Item = ScheduleChangeApprovalItem;

/**
 * One row. Any await (a new-session target's resolution) comes first; the
 * live read, classification, checks and the write or queueing then run in
 * one synchronous block. A queued row may await its runtime preview after
 * that block, since it writes nothing.
 */
async function runRow(
  raw: unknown,
  rowId: string,
  author: CallAuthor,
  queue: Item[],
  now: () => number,
): Promise<RowResult> {
  const row =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : undefined;
  const operation =
    typeof row?.operation === "string" ? row.operation : undefined;
  const id = typeof row?.id === "string" ? row.id : undefined;
  try {
    if (!row) throw new Error("An operation must be an object.");
    if (!(OPERATIONS as readonly unknown[]).includes(operation))
      throw new Error(
        "operation must be create, update, enable, disable or delete.",
      );
    const op = operation as Operation;
    const unknown = Object.keys(row).filter(
      (key) =>
        key !== "operation" &&
        row[key] !== undefined &&
        !ROW_FIELDS[op].includes(key),
    );
    if (unknown.length > 0)
      throw new Error(
        `${anOperation(op)} does not take ${unknown.join(", ")}.`,
      );
    if (op === "create") return await createRow(row, rowId, author, queue, now);
    if (row.id === undefined) throw new Error(`${anOperation(op)} needs id.`);
    if (typeof row.id !== "string") throw new Error("id must be a string.");
    return await changeRow(op, row.id, row, rowId, author, queue, now);
  } catch (err) {
    return {
      ...(operation !== undefined ? { operation } : {}),
      ok: false,
      ...(id !== undefined ? { id } : {}),
      error: rowError(err),
    };
  }
}

function anOperation(op: Operation): string {
  return `${/^[aeiou]/.test(op) ? "An" : "A"} ${op} operation`;
}

function rowError(err: unknown): string {
  if (err instanceof ScheduleCardlessLimitError)
    return `This session already controls ${err.count} Schedules it created (limit ${err.limit}, disabled ones included); delete one or ask the user.`;
  return err instanceof Error ? err.message : String(err);
}

function writePolicy() {
  const settings = getSettings().schedules;
  return {
    graceMs: settings.graceWindowMinutes * MINUTE_MS,
    cardlessLimit: settings.cardlessLimit,
  };
}

async function createRow(
  row: Record<string, unknown>,
  rowId: string,
  author: CallAuthor,
  queue: Item[],
  now: () => number,
): Promise<RowResult> {
  if (row.targetSessionId === undefined && row.newSession === undefined)
    throw new Error("A create operation needs targetSessionId or newSession.");
  const target = await rowTarget(row, undefined, author, false);
  if (!target) throw new Error("A create operation needs targetSessionId.");
  if (row.enabled !== undefined && typeof row.enabled !== "boolean")
    throw new Error("enabled must be a boolean.");
  const nowMs = now();
  const timing = timingOf(row.timing, userTimeZone(), nowMs);
  const { caller, requiresEnterprise } = author;
  const authority = classifyScheduleOperation(
    { operation: "create", target },
    liveScheduleAuthority,
    caller,
  );
  if (authority === "cardless" && target.kind === "session") {
    assertTargetExists(target.sessionId);
    const self: ScheduleActor = { kind: "session", sessionId: caller };
    const schedule = scheduleStore.create(
      {
        name: row.name as string,
        prompt: row.prompt as string,
        timing,
        target,
        createdBy: self,
        controlledBy: self,
        cardless: true,
        requiresEnterprise,
        ...(row.enabled !== undefined
          ? { enabled: row.enabled as boolean }
          : {}),
      },
      nowMs,
      { cardlessLimit: writePolicy().cardlessLimit },
    );
    return { operation: "create", ok: true, schedule: echoOf(schedule, nowMs) };
  }
  if (target.kind === "session") author.assertUserTarget(target.sessionId);
  const item: Item = {
    rowId,
    operation: "create",
    authority: authority === "card" ? "card" : "grant",
    after: {
      name: checkText(row.name, "name"),
      prompt: checkText(row.prompt, "prompt"),
      timing,
      target,
      enabled: row.enabled !== false,
    },
    nextOccurrences: nextOccurrencesAfter(timing, nowMs, NEXT_OCCURRENCES),
  };
  if (target.kind === "newSession")
    item.runtimePreview = await author.runtimePreviewOf(
      item,
      target,
      requiresEnterprise,
    );
  queue.push(item);
  return { operation: "create", ok: true, pending: "approval", rowId };
}

async function changeRow(
  op: Exclude<Operation, "create">,
  id: string,
  row: Record<string, unknown>,
  rowId: string,
  author: CallAuthor,
  queue: Item[],
  now: () => number,
): Promise<RowResult> {
  const { caller, requiresEnterprise } = author;
  // D6: the Schedule as this call's queued rows leave it, once approved.
  const followed = queue.findLast((item) => item.scheduleId === id);
  if (followed?.operation === "delete")
    throw new Error(`Schedule not found: ${id}`);
  const first = followed ? undefined : scheduleStore.get(id);
  if (!followed && !first) throw new Error(`Schedule not found: ${id}`);
  const current = followed ? followed.after : snapshotOf(first!);
  const sealed = () =>
    requiresEnterprise || scheduleStore.get(id)?.requiresEnterprise === true;
  const target =
    op === "update"
      ? await rowTarget(row, current.target, author, sealed())
      : undefined;
  // From here to the write or the queueing, nothing awaits.
  const nowMs = now();
  const stored = scheduleStore.get(id);
  if (!stored) throw new Error(`Schedule not found: ${id}`);
  const timing =
    op === "update" && row.timing !== undefined
      ? timingOf(row.timing, stored.timing.timeZone, nowMs)
      : undefined;
  const authored: ScheduleAuthorityOperation =
    op === "update"
      ? {
          operation: "update",
          id,
          ...(row.name !== undefined ? { name: row.name as string } : {}),
          ...(row.prompt !== undefined ? { prompt: row.prompt as string } : {}),
          ...(timing ? { timing } : {}),
          ...(target ? { target } : {}),
        }
      : { operation: op, id };
  // A followed row has made the Schedule the user's by the time this runs.
  const live = followed
    ? {
        schedule: () => ({ target: followed.after.target, controlledBy: USER }),
        isNear: isNearTarget,
      }
    : liveScheduleAuthority;
  const authority = classifyScheduleOperation(authored, live, caller);
  if (authority === "cardless")
    return writeCardless(op, stored, authored, author, nowMs);
  if (
    target?.kind === "session" &&
    !(
      current.target.kind === "session" &&
      current.target.sessionId === target.sessionId
    )
  )
    author.assertUserTarget(target.sessionId);
  const changes = (["name", "prompt", "timing", "target"] as const).filter(
    (field) => field in authored,
  );
  const after = {
    ...current,
    ...(row.name !== undefined ? { name: checkText(row.name, "name") } : {}),
    ...(row.prompt !== undefined
      ? { prompt: checkText(row.prompt, "prompt") }
      : {}),
    ...(timing ? { timing } : {}),
    ...(target ? { target } : {}),
    ...(op === "enable" || op === "disable"
      ? { enabled: op === "enable" }
      : {}),
  };
  const item: Item = {
    rowId,
    operation: op,
    scheduleId: id,
    authority: authority === "card" ? "card" : "grant",
    ...(followed ? { followsRowId: followed.rowId } : {}),
    ...(op === "update" ? { changes } : {}),
    before: current,
    after,
    nextOccurrences: nextOccurrencesAfter(
      after.timing,
      nowMs,
      NEXT_OCCURRENCES,
    ),
  };
  const sealsRequirement = changes.includes("prompt") || target !== undefined;
  if (after.target.kind === "newSession" && sealsRequirement)
    item.runtimePreview = await author.runtimePreviewOf(
      item,
      after.target,
      sealed(),
    );
  else if (after.target.kind === "newSession" && followed?.runtimePreview)
    item.runtimePreview = followed.runtimePreview;
  queue.push(item);
  return { operation: op, ok: true, pending: "approval", rowId, id };
}

/** A Schedule as a card row shows it. */
function snapshotOf(schedule: ScheduleSummary): ScheduleChangeSnapshot {
  return {
    name: schedule.name,
    prompt: schedule.prompt,
    timing: schedule.timing,
    target: schedule.target,
    enabled: schedule.enabled,
  };
}

/**
 * A cardless change, in the caller's synchronous block: its classification
 * proved the stored and any new target near and this session the controller.
 */
function writeCardless(
  op: Exclude<Operation, "create">,
  stored: ScheduleSummary,
  authored: ScheduleAuthorityOperation,
  { requiresEnterprise }: CallAuthor,
  nowMs: number,
): RowResult {
  const id = stored.id;
  const storedTargetSessionId = scheduleTargetSessionId(stored.target);
  if (storedTargetSessionId !== undefined)
    assertTargetExists(storedTargetSessionId);
  if (op === "delete") {
    if (!scheduleStore.delete(id, nowMs))
      throw new Error(`Schedule not found: ${id}`);
    return { operation: "delete", ok: true, id, deleted: true };
  }
  const policy = writePolicy();
  let schedule: ScheduleSummary | undefined;
  if (authored.operation === "update") {
    const patch: ScheduleUpdate = {};
    if (authored.name !== undefined) patch.name = authored.name;
    if (authored.prompt !== undefined) patch.prompt = authored.prompt;
    if (authored.target?.kind === "session") {
      if (authored.target.sessionId !== storedTargetSessionId)
        assertTargetExists(authored.target.sessionId);
      patch.target = authored.target;
    }
    if (authored.timing !== undefined) patch.timing = authored.timing;
    // What the agent wrote is sent with its requirement; the store only ORs.
    if (patch.prompt !== undefined || patch.target !== undefined)
      patch.requiresEnterprise = requiresEnterprise;
    schedule = scheduleStore.update(id, patch, policy, nowMs);
  } else
    schedule = scheduleStore.setEnabled(id, op === "enable", nowMs, policy);
  if (!schedule) throw new Error(`Schedule not found: ${id}`);
  return { operation: op, ok: true, schedule: echoOf(schedule, nowMs) };
}

/**
 * The target a row sets, or undefined when it sets none: an existing session
 * by id, or a new session resolved against the Schedule's `current` target
 * (D11). `requiresEnterprise` is the captured-OR-stored requirement the
 * definition's defaults are read under.
 */
async function rowTarget(
  row: Record<string, unknown>,
  current: ScheduleTarget | undefined,
  author: CallAuthor,
  requiresEnterprise: boolean,
): Promise<ScheduleTarget | undefined> {
  if (row.targetSessionId !== undefined && row.newSession !== undefined)
    throw new Error("An operation takes targetSessionId or newSession.");
  if (row.targetSessionId !== undefined) {
    if (typeof row.targetSessionId !== "string")
      throw new Error("targetSessionId must be a string.");
    return { kind: "session", sessionId: row.targetSessionId };
  }
  if (row.newSession === undefined) return undefined;
  return newSessionTarget(row.newSession, current, author, requiresEnterprise);
}

/**
 * A `newSession` row field as the target a Schedule stores. With `agent` the
 * persona is the definition's; hints are exact (D13), never substituted.
 * D11: a definition after a definition keeps the overrides; after anything
 * else it starts from the agent defaults. A persona after a definition starts
 * from the definition's current defaults, after a persona from its runtime,
 * otherwise from the proposer's.
 */
async function newSessionTarget(
  value: unknown,
  current: ScheduleTarget | undefined,
  { proposer }: CallAuthor,
  requiresEnterprise: boolean,
): Promise<ScheduleNewSessionTarget> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("newSession must be an object.");
  const raw = value as Record<string, unknown>;
  const unknown = Object.keys(raw).filter(
    (key) => raw[key] !== undefined && !NEW_SESSION_FIELDS.includes(key),
  );
  if (unknown.length > 0)
    throw new Error(`newSession does not take ${unknown.join(", ")}.`);
  const hinted = {
    ...(raw.provider !== undefined ? { provider: raw.provider } : {}),
    ...(raw.modelId !== undefined ? { modelId: raw.modelId } : {}),
    ...(raw.thinkingLevel !== undefined
      ? { thinkingLevel: raw.thinkingLevel }
      : {}),
  };
  // The shape of what was given, in the shared validator's own texts; a
  // persona's missing runtime fields are filled from its base below.
  const agent = raw.agent;
  const given = {
    kind: "newSession",
    agentType:
      agent === undefined ? (raw.agentType ?? "assistant") : "assistant",
    agent: agent ?? "probe",
    projectId: raw.projectId,
    ...(raw.taskId !== undefined ? { taskId: raw.taskId } : {}),
    runtime: hinted,
  };
  const givenShape = scheduleTargetShapeError(given);
  if (givenShape !== null) throw new Error(givenShape);
  const hints: ScheduleRuntimeHints = {
    ...(typeof raw.provider === "string" && typeof raw.modelId === "string"
      ? { model: { provider: raw.provider, modelId: raw.modelId } }
      : {}),
    ...(raw.thinkingLevel !== undefined
      ? { thinkingLevel: raw.thinkingLevel as ThinkingLevel }
      : {}),
  };
  const previous = current?.kind === "newSession" ? current : undefined;
  const scope = {
    projectId: raw.projectId as string,
    ...(raw.taskId !== undefined ? { taskId: raw.taskId as string } : {}),
  };
  let target: ScheduleNewSessionTarget;
  if (typeof agent === "string") {
    const role = await resolveAgentRole(agent).catch((error: unknown) => {
      throw error instanceof AgentSpawnRefusedError
        ? new Error(error.message)
        : error;
    });
    if (role.role.persona === "developer")
      throw new Error(SCHEDULE_DEVELOPER_TARGET_REFUSAL);
    const named = await resolveScheduleHints(hints, { kind: "definition" });
    target = {
      kind: "newSession",
      agentType: role.role.persona as ScheduleNewSessionPersona,
      agent,
      ...scope,
      runtime:
        previous?.agent !== undefined
          ? { ...previous.runtime, ...named }
          : named,
    };
  } else {
    const base: ScheduleHintBase | undefined =
      previous?.agent !== undefined
        ? {
            kind: "definitionDefaults",
            agent: previous.agent,
            requiresEnterprise,
          }
        : previous
          ? runtimeBase(previous.runtime)
          : proposer && { kind: "runtime", ...proposer };
    const complete = hints.model && hints.thinkingLevel !== undefined;
    if (!base && !complete)
      throw new Error(
        scheduleTargetShapeError({ ...given, agent: undefined }) ??
          "target.runtime needs provider, modelId and thinkingLevel without target.agent",
      );
    const runtime = await resolveScheduleHints(
      hints,
      base ?? { kind: "definition" },
    );
    target = {
      kind: "newSession",
      agentType: given.agentType as ScheduleNewSessionPersona,
      ...scope,
      runtime: {
        ...runtime,
        // The user's pin stays with a persona that stays a persona.
        ...(previous && previous.agent === undefined
          ? pinOf(previous.runtime)
          : {}),
      },
    };
  }
  const shape = scheduleTargetShapeError(target);
  if (shape !== null) throw new Error(shape);
  return target;
}

function runtimeBase(
  runtime: ScheduleNewSessionTarget["runtime"],
): ScheduleHintBase | undefined {
  const { provider, modelId, thinkingLevel } = runtime;
  return provider !== undefined &&
    modelId !== undefined &&
    thinkingLevel !== undefined
    ? { kind: "runtime", provider, modelId, thinkingLevel }
    : undefined;
}

function pinOf(runtime: ScheduleNewSessionTarget["runtime"]) {
  return runtime.credentialProfileId !== undefined
    ? { credentialProfileId: runtime.credentialProfileId }
    : {};
}

/**
 * A cardless row's existing target must exist and not be deleted; its
 * classification already proved it near. An archived one is near (delivery
 * unarchives it).
 */
function assertTargetExists(targetId: string): void {
  if (!sessionStore.get(targetId))
    throw new Error(`Session not found: ${targetId}`);
}

/**
 * A row's timing in the stored shape, in `timeZone`: the profile zone on
 * create, the Schedule's stored zone on update. A row never names a zone.
 * Every supplied timing needs a future occurrence, checked before any write:
 * the store would take a spent one on update, cutting over the old dues and
 * leaving the Schedule done, and an agent ends a Schedule by disabling or
 * deleting it instead.
 */
function timingOf(
  value: unknown,
  timeZone: string,
  nowMs: number,
): ScheduleTiming {
  const timing = suppliedTiming(value, timeZone, nowMs);
  // The store's own validation message, for a timing it would refuse anyway.
  const reason =
    scheduleTimingError(timing) ?? scheduleTimingFutureError(timing, nowMs);
  if (reason) throw new Error(reason);
  return timing;
}

function suppliedTiming(
  value: unknown,
  timeZone: string,
  nowMs: number,
): ScheduleTiming {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("timing must be an object");
  const timing = value as Record<string, unknown>;
  const fields = timing.kind === "once" ? ONCE_FIELDS : REPEAT_FIELDS;
  const unknown = Object.keys(timing).filter(
    (key) => timing[key] !== undefined && !fields.includes(key),
  );
  if (unknown.length > 0)
    throw new Error(`timing does not take ${unknown.join(", ")}.`);
  if (timing.kind === "once")
    return {
      kind: "once",
      ...parseOnceAt(timing.at, timeZone, nowMs),
      timeZone,
    };
  // The store validates the repeating shape and gives its own message.
  return { ...timing, timeZone } as ScheduleTiming;
}

function echoOf(schedule: ScheduleSummary, nowMs: number): ScheduleEcho {
  return {
    id: schedule.id,
    name: schedule.name,
    enabled: schedule.enabled,
    target: targetEchoOf(schedule.target),
    timing: schedule.timing,
    timeZone: schedule.timing.timeZone,
    nextOccurrences: nextOccurrencesOf(schedule, nowMs),
  };
}
