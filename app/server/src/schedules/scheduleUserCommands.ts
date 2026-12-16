/**
 * The user's writes and reads of Schedules from the web (`docs/schedules.md`,
 * Web and "Who may change what"): edit, on/off, delete, Pause all and the
 * history read. A user write needs no card and has no cardless limit; an edit
 * or on/off moves `controlledBy` to the user and keeps `createdBy` as history.
 *
 * This is the USER's policy, kept apart from the agent tools'
 * (`tools/schedules/scheduleTools.ts`): the two share only the store, its
 * cutovers and the one timing guard. Every write reads, validates and calls the
 * store in one synchronous block, so nothing lands between the check and the
 * write. A refusal throws, before any effect.
 */
// The admission resolver registers when this module loads, so a disable that
// ends an attempted occurrence never runs without it.
import "./scheduledPrompts.ts";
import {
  SCHEDULE_DEVELOPER_TARGET_REFUSAL,
  scheduleTargetSessionId,
  scheduleTimingError,
  scheduleTimingFutureError,
  type ScheduleActor,
  type ScheduleNewSessionPersona,
  type ScheduleNewSessionTarget,
  type ScheduleOccurrenceSummary,
  type ScheduleRetargetRuntimeResponse,
  type ScheduleRuntimeOverrides,
  type ScheduleSummary,
  type ScheduleTiming,
  type ScheduleTimingInput,
  type ScheduleUserPatch,
} from "@assistant/shared/schedules";
import {
  AgentSpawnRefusedError,
  resolveAgentRole,
} from "../agents/agentSpawn.ts";
import { scheduleStore, type ScheduleUpdate } from "../db/scheduleStore.ts";
import { getSettings } from "../settings.ts";
import { saveSettings, settingsPatchForWrites } from "../settingsService.ts";
import { scheduleNewSessionPatchError } from "../validateClientMessage.ts";
import {
  assertEnterprisePin,
  runtimePreviewOf,
} from "./scheduleChangeExecutor.ts";
import {
  resolveScheduleHints,
  type ScheduleHintBase,
  type ScheduleRuntimeHints,
} from "./scheduledRuntime.ts";
import { SCHEDULE_TARGET_KIND_CHANGED } from "./scheduleTargetKindChangedCopy.ts";
import { assertUserTarget } from "./scheduleUserTarget.ts";

/** How many of the newest occurrences the history read answers (U7). */
export const SCHEDULE_USER_HISTORY_LIMIT = 50;

/**
 * A well-formed edit made for one target kind when the Schedule's live target
 * is now the other (an agent changed it meanwhile). A malformed payload keeps
 * its own validation text.
 */
export const SCHEDULE_TARGET_KIND_CHANGED_PENDING_COPY =
  SCHEDULE_TARGET_KIND_CHANGED;

const MINUTE_MS = 60_000;
const USER: ScheduleActor = { kind: "user" };

/** One authoritative Schedule and its state revision as of the write. */
interface ScheduleUserSaved {
  item: ScheduleSummary;
  revision: number;
}

/** A live Schedule's newest occurrences, read in one step with its revision. */
type ScheduleUserHistory =
  { items: ScheduleOccurrenceSummary[]; revision: number } | { items: null };

function graceMs(): number {
  return getSettings().schedules.graceWindowMinutes * MINUTE_MS;
}

function saved(item: ScheduleSummary | undefined, id: string) {
  if (!item) throw new Error(`Schedule not found: ${id}`);
  const revision = scheduleStore.revision(id);
  if (revision === undefined) throw new Error(`Schedule not found: ${id}`);
  return { item, revision };
}

/**
 * A supplied timing in the Schedule's STORED zone, valid and with a future
 * occurrence; a timing equal to a spent stored one is refused the same way.
 */
function userTiming(
  input: ScheduleTimingInput,
  timeZone: string,
  nowMs: number,
): ScheduleTiming {
  // The stored zone wins over anything the input carries.
  const timing = { ...input, timeZone } as ScheduleTiming;
  const reason =
    scheduleTimingError(timing) ?? scheduleTimingFutureError(timing, nowMs);
  if (reason) throw new Error(reason);
  return timing;
}

/**
 * Apply the fields the user changed. Each supplied timing is checked before
 * anything is written or cut over; an unchanged target is not checked again.
 * The store settles the old definition's due times first (its edit cutover).
 *
 * A new-session Schedule's `newSessionTarget` and `runtime` are validated
 * first, which awaits; everything else, and the write, runs in one
 * synchronous block on the Schedule re-read after it (plan M4e). The user's
 * write never captures or clears the enterprise requirement.
 *
 * Only the fields the save names travel, and the last write wins: the target
 * fields it leaves out are the LIVE ones. So when another write changes the
 * target, or raises the requirement, while the save validates, the target the
 * save would now write is validated again from the re-read Schedule, until
 * one validation saw the target as it is at the write. The requirement only
 * rises, so it adds at most one pass. The clock is read at the write: the
 * timing check and the edit cutover use the write instant. A given `nowMs`
 * pins that instant instead (tests).
 */
export async function updateScheduleAsUser(
  id: string,
  patch: ScheduleUserPatch,
  nowMs?: number,
): Promise<ScheduleUserSaved> {
  if (patch.newSessionTarget === undefined && patch.runtime === undefined)
    return writeUserUpdate(id, patch, nowMs ?? Date.now());
  let row = newSessionRow(id);
  let requiresEnterprise = row.requiresEnterprise === true;
  for (;;) {
    const target = await userNewSessionTarget(row, patch, requiresEnterprise);
    // Nothing awaits from here to the write.
    const live = newSessionRow(id);
    const rose = live.requiresEnterprise === true && !requiresEnterprise;
    if (!rose && sameNewSessionTarget(live.target, row.target)) {
      if (live.requiresEnterprise === true) assertEnterprisePin(target.runtime);
      return writeUserUpdate(id, patch, nowMs ?? Date.now(), target);
    }
    row = live;
    requiresEnterprise ||= live.requiresEnterprise === true;
  }
}

/**
 * The runtime a target-only save of `scope` would store now (D11): the save's
 * own derivation and runnability check under the Schedule's stored enterprise
 * requirement, with no write. The detail page shows it for definition →
 * persona, so what it shows is what the server derives, not a browser guess.
 * A deleted Schedule or a kind change refuses as the save does.
 */
export async function previewScheduleRetargetRuntime(
  id: string,
  scope: NonNullable<ScheduleUserPatch["newSessionTarget"]>,
): Promise<ScheduleRuntimeOverrides> {
  const row = newSessionRow(id);
  const target = await userNewSessionTarget(
    row,
    { newSessionTarget: scope },
    row.requiresEnterprise === true,
  );
  return target.runtime;
}

/**
 * `GET /api/schedules/{id}/retarget-runtime?agentType=&projectId=[&taskId=]`:
 * 400 for a malformed scope in the update validator's texts, 422 with the
 * save's refusal text verbatim, else 200 with the runtime.
 */
export async function answerScheduleRetargetRuntime(
  id: string,
  query: URLSearchParams,
): Promise<{
  status: number;
  body: ScheduleRetargetRuntimeResponse | { error: string };
}> {
  const scope: Record<string, string> = {};
  for (const [key, value] of query) scope[key] = value;
  const invalid = scheduleNewSessionPatchError({ newSessionTarget: scope });
  if (invalid) return { status: 400, body: { error: invalid } };
  try {
    const runtime = await previewScheduleRetargetRuntime(
      id,
      scope as unknown as NonNullable<ScheduleUserPatch["newSessionTarget"]>,
    );
    return { status: 200, body: { runtime } };
  } catch (error) {
    return {
      status: 422,
      body: { error: error instanceof Error ? error.message : String(error) },
    };
  }
}

/** Whether two stored new-session targets are the same, field by field. */
function sameNewSessionTarget(
  a: ScheduleNewSessionTarget,
  b: ScheduleNewSessionTarget,
): boolean {
  return (
    a.agentType === b.agentType &&
    a.agent === b.agent &&
    a.projectId === b.projectId &&
    a.taskId === b.taskId &&
    a.runtime.provider === b.runtime.provider &&
    a.runtime.modelId === b.runtime.modelId &&
    a.runtime.thinkingLevel === b.runtime.thinkingLevel &&
    a.runtime.credentialProfileId === b.runtime.credentialProfileId
  );
}

/** The live new-session Schedule a target or runtime edit applies to. */
function newSessionRow(
  id: string,
): ScheduleSummary & { target: ScheduleNewSessionTarget } {
  const row = scheduleStore.get(id);
  if (!row) throw new Error(`Schedule not found: ${id}`);
  // The direct edit never switches a target's kind.
  if (row.target.kind !== "newSession")
    throw new Error(SCHEDULE_TARGET_KIND_CHANGED_PENDING_COPY);
  return row as ScheduleSummary & { target: ScheduleNewSessionTarget };
}

/**
 * The new-session target the user's save shows (D11), proven runnable under
 * `requiresEnterprise`. A `runtime` replaces the whole runtime: an absent
 * field is the agent's default. Without one, definition → definition (the
 * same or another) and persona → persona keep the runtime and pin;
 * persona → definition resets to the definition's defaults and
 * definition → persona takes the definition's current runnable defaults,
 * neither keeping a pin the user no longer sees.
 */
async function userNewSessionTarget(
  row: ScheduleSummary & { target: ScheduleNewSessionTarget },
  patch: ScheduleUserPatch,
  requiresEnterprise: boolean,
): Promise<ScheduleNewSessionTarget> {
  const stored = row.target;
  const scope = patch.newSessionTarget ?? stored;
  const agent = scope.agent;
  let agentType = scope.agentType;
  if (agent !== undefined) {
    const role = await resolveAgentRole(agent).catch((error: unknown) => {
      throw error instanceof AgentSpawnRefusedError
        ? new Error(error.message)
        : error;
    });
    if (role.role.persona === "developer")
      throw new Error(SCHEDULE_DEVELOPER_TARGET_REFUSAL);
    agentType = role.role.persona as ScheduleNewSessionPersona;
  }
  // A definition after a definition, or a persona after a persona.
  const keepsOverrides = (agent === undefined) === (stored.agent === undefined);
  let runtime: ScheduleRuntimeOverrides;
  if (patch.runtime === undefined) {
    runtime = keepsOverrides
      ? stored.runtime
      : agent !== undefined
        ? {}
        : await resolveScheduleHints(
            {},
            {
              kind: "definitionDefaults",
              agent: stored.agent!,
              requiresEnterprise,
            },
          );
  } else {
    const given = patch.runtime;
    const hints: ScheduleRuntimeHints = {
      ...(given.provider !== undefined && given.modelId !== undefined
        ? { model: { provider: given.provider, modelId: given.modelId } }
        : {}),
      ...(given.thinkingLevel !== undefined
        ? { thinkingLevel: given.thinkingLevel }
        : {}),
    };
    const base: ScheduleHintBase =
      agent !== undefined
        ? { kind: "definition" }
        : stored.agent !== undefined
          ? {
              kind: "definitionDefaults",
              agent: stored.agent,
              requiresEnterprise,
            }
          : {
              kind: "runtime",
              provider: stored.runtime.provider!,
              modelId: stored.runtime.modelId!,
              thinkingLevel: stored.runtime.thinkingLevel!,
            };
    runtime = {
      ...(await resolveScheduleHints(hints, base)),
      ...(given.credentialProfileId !== undefined
        ? { credentialProfileId: given.credentialProfileId }
        : {}),
    };
  }
  const target: ScheduleNewSessionTarget = {
    kind: "newSession",
    agentType,
    ...(agent !== undefined ? { agent } : {}),
    projectId: scope.projectId,
    ...(scope.taskId !== undefined ? { taskId: scope.taskId } : {}),
    runtime,
  };
  await runtimePreviewOf(
    {
      after: {
        name: row.name,
        prompt: row.prompt,
        timing: row.timing,
        target,
        enabled: row.enabled,
      },
    },
    target,
    requiresEnterprise,
  );
  return target;
}

/** One synchronous read, check and write. */
function writeUserUpdate(
  id: string,
  patch: ScheduleUserPatch,
  nowMs: number,
  newSessionTarget?: ScheduleNewSessionTarget,
): ScheduleUserSaved {
  const stored = scheduleStore.get(id);
  if (!stored) throw new Error(`Schedule not found: ${id}`);
  const update: ScheduleUpdate = { controlledBy: USER };
  if (patch.prompt !== undefined) update.prompt = patch.prompt;
  if (patch.timing !== undefined)
    update.timing = userTiming(patch.timing, stored.timing.timeZone, nowMs);
  const storedTargetSessionId = scheduleTargetSessionId(stored.target);
  // The direct edit never switches a target's kind.
  if (
    patch.targetSessionId !== undefined &&
    storedTargetSessionId === undefined
  )
    throw new Error(SCHEDULE_TARGET_KIND_CHANGED_PENDING_COPY);
  if (newSessionTarget !== undefined) update.target = newSessionTarget;
  if (
    patch.targetSessionId !== undefined &&
    patch.targetSessionId !== storedTargetSessionId
  ) {
    assertUserTarget(patch.targetSessionId);
    update.target = { kind: "session", sessionId: patch.targetSessionId };
  }
  return saved(
    scheduleStore.update(id, update, { graceMs: graceMs() }, nowMs),
    id,
  );
}

/**
 * The user's on/off: an edit, so control moves to the user even when the
 * enabled state stays. Every path answers with the authoritative Schedule.
 */
export function setScheduleEnabledAsUser(
  id: string,
  enabled: boolean,
  nowMs = Date.now(),
): ScheduleUserSaved {
  return saved(
    scheduleStore.setEnabled(
      id,
      enabled,
      nowMs,
      { graceMs: graceMs() },
      { controlledBy: USER },
    ),
    id,
  );
}

/** Delete a Schedule and its history. */
export function deleteScheduleAsUser(id: string, nowMs = Date.now()): void {
  if (!scheduleStore.delete(id, nowMs))
    throw new Error(`Schedule not found: ${id}`);
}

/** The newest occurrences of a live Schedule, or `items: null` once it is gone. */
export function scheduleHistoryForUser(id: string): ScheduleUserHistory {
  if (!scheduleStore.get(id)) return { items: null };
  const revision = scheduleStore.revision(id);
  if (revision === undefined) return { items: null };
  return {
    items: scheduleStore.history(id).slice(0, SCHEDULE_USER_HISTORY_LIMIT),
    revision,
  };
}

/**
 * Pause all writes `schedules.paused` and nothing else: a path-addressed
 * write, merged into the CURRENT Schedules section when the save runs. A
 * local save runs in the same tick; a gateway-mode save that waits in the
 * settings queue is re-applied to the settings it then finds, so a grace
 * window or limit saved meanwhile survives and is never sent to the gateway,
 * and the store's switch settles under the current grace (F015).
 * Resolves once the save has completed and been announced; rejects with the
 * save's own error, a "Settings saved, but …" effect failure included.
 */
export async function setSchedulesPausedAsUser(
  paused: boolean,
  save: typeof saveSettings = saveSettings,
): Promise<void> {
  await save(
    settingsPatchForWrites([{ path: "schedules.paused", value: paused }]),
  );
}
