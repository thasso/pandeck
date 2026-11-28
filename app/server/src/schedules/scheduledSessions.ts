/**
 * Starting a new-session occurrence (`docs/schedules.md` "New sessions"): the
 * one place that resolves, creates, initializes and attaches the session a
 * claimed occurrence starts, then offers its opening prompt to the scheduled
 * prompts lane.
 *
 * Fail-closed and in-process only: it runs from the clock's `claimed` hook,
 * never from boot, at most once per occurrence in this process. Creation and
 * initialization run straight through with no markers and no retry; an error
 * after the session row exists fails the occurrence as interrupted and keeps
 * that session linked, never re-initialized or re-sent. A step that finds the
 * occurrence no longer `claimed` stops without settling: whatever ended it
 * (a newer claim, a disable) already recorded the outcome.
 */
import { randomUUID } from "node:crypto";
import {
  SCHEDULE_DEVELOPER_TARGET_REFUSAL,
  SCHEDULE_INTERRUPTED_START_REASON,
  formatScheduleDate,
  type ScheduleNewSessionTarget,
} from "@assistant/shared/schedules";
import { projectStore } from "../db/projectStore.ts";
import {
  scheduleStore,
  type ScheduleOccurrenceRecord,
} from "../db/scheduleStore.ts";
import { linkSessionToObject } from "../db/sessionObjectStore.ts";
import { wakeSessionDelivery } from "../deliveryWake.ts";
import { errorText } from "../errors.ts";
import { createSession, type NewSession } from "../harnesses/create.ts";
import type { LiveSession } from "../harness.ts";
import { findModelForProfile } from "../piSdk/models.ts";
import { setSessionCompactionWindow } from "../sessionCompactionWindow.ts";
import { linkSessionToTask, readTask, updateTask } from "../tasks.ts";
import { oweScheduledOpening } from "./scheduledOpenings.ts";
import {
  ScheduledRuntimeRefusedError,
  personaMismatchRefusal,
  resolveScheduledRuntime,
  type ScheduledRuntime,
} from "./scheduledRuntime.ts";

/** The recorded reason's bound, as every occurrence reason has. */
const REASON_LIMIT = 500;

/** The occurrence was ended by something else; this start stops quietly. */
class ScheduledSessionClaimLostError extends Error {
  constructor(occurrenceId: string) {
    super(`Occurrence ${occurrenceId} is no longer claimed.`);
    this.name = "ScheduledSessionClaimLostError";
  }
}

/** A refusal before creation, recorded with its own concrete reason. */
class StartRefusal extends Error {}

/** Occurrences this process has begun to start: a second call is a no-op. */
const begun = new Set<string>();

/** Steps a test can act at, as a crash point or an interleaving. */
type ScheduledSessionStep =
  | "admit"
  | "created"
  | "init:project"
  | "init:task"
  | "init:limits"
  | "init:title"
  | "attached";

let stepHook: ((step: ScheduledSessionStep) => void) | undefined;

/** Test seam: `fn` runs at each step, synchronously, before it proceeds. */
export function setScheduledSessionStepHookForTests(
  fn: ((step: ScheduledSessionStep) => void) | undefined,
): void {
  stepHook = fn;
}

/** Test seam: forget which occurrences this process has begun. */
export function forgetScheduledStartsForTests(): void {
  begun.clear();
}

function step(at: ScheduledSessionStep): void {
  stepHook?.(at);
}

function stillClaimed(occurrenceId: string): boolean {
  return scheduleStore.getOccurrence(occurrenceId)?.state === "claimed";
}

/** Settle `failed`; a settle that throws leaves it `claimed` for boot. */
function fail(occurrenceId: string, reason: string, sessionId?: string): void {
  try {
    scheduleStore.settleOccurrence(occurrenceId, "failed", {
      error: reason.slice(0, REASON_LIMIT),
      ...(sessionId !== undefined ? { sessionId } : {}),
    });
  } catch (err) {
    console.warn(
      `scheduled session ${occurrenceId}: settling failed did not commit:`,
      errorText(err),
    );
  }
}

function projectGone(projectId: string): string | undefined {
  return projectStore.get(projectId)
    ? undefined
    : `Project not found: ${projectId}`;
}

function taskGone(taskId: string | undefined): string | undefined {
  if (taskId === undefined) return undefined;
  return readTask(taskId) ? undefined : `Task not found: ${taskId}`;
}

/**
 * Persona checks on the RESOLVED runtime: the resolver reads the definition
 * more than once, so an earlier read passing proves nothing about the agent
 * it froze.
 */
function assertCoherent(
  target: ScheduleNewSessionTarget,
  runtime: ScheduledRuntime,
): void {
  if (
    (runtime.agentType as string) === "developer" ||
    runtime.agent?.persona === "developer"
  )
    throw new StartRefusal(SCHEDULE_DEVELOPER_TARGET_REFUSAL);
  if (
    runtime.agentType !== target.agentType ||
    (runtime.agent !== undefined && runtime.agent.persona !== target.agentType)
  )
    throw new StartRefusal(
      personaMismatchRefusal(
        runtime.agent?.name ?? target.agent ?? "",
        runtime.agent?.persona ?? runtime.agentType,
        target.agentType,
      ),
    );
}

/** Resolve everything creation needs; a refusal throws `StartRefusal`. */
async function resolveStart(
  occurrence: ScheduleOccurrenceRecord,
  target: ScheduleNewSessionTarget,
): Promise<{ spec: NewSession; compactionWindow: number | undefined }> {
  const gone = projectGone(target.projectId) ?? taskGone(target.taskId);
  if (gone) throw new StartRefusal(gone);
  let runtime: ScheduledRuntime;
  try {
    runtime = await resolveScheduledRuntime(target, {
      requiresEnterprise: occurrence.requiresEnterprise === true,
    });
  } catch (err) {
    if (err instanceof ScheduledRuntimeRefusedError)
      throw new StartRefusal(err.message);
    throw err;
  }
  assertCoherent(target, runtime);
  const base = {
    agentType: runtime.agentType,
    credentialProfileId: runtime.credentialProfileId,
    ...(occurrence.requiresEnterprise ? { requiresEnterprise: true } : {}),
    thinkingLevel: runtime.thinkingLevel,
    ...(runtime.agent ? { agent: runtime.agent } : {}),
    ...(runtime.peerTurnCap !== undefined
      ? { peerTurnCap: runtime.peerTurnCap }
      : {}),
    title: `${occurrence.name} — ${formatScheduleDate(occurrence.dueAtMs, occurrence.timeZone)}`,
    promptEvidence: { projectId: target.projectId },
  };
  const compactionWindow = runtime.compactionWindow;
  if (runtime.harness === "claude-sdk")
    return {
      spec: {
        ...base,
        harness: "claude-sdk",
        id: randomUUID(),
        modelId: runtime.modelId,
      },
      compactionWindow,
    };
  const model = await findModelForProfile(
    runtime.credentialProfileId,
    runtime.provider,
    runtime.modelId,
  );
  if (!model)
    throw new StartRefusal(
      `Model ${runtime.provider}/${runtime.modelId} isn't available.`,
    );
  return { spec: { ...base, harness: "pi", model }, compactionWindow };
}

/**
 * Initialize once, from the values resolved before creation. A Project or
 * Task gone meanwhile throws `StartRefusal` (its own reason); a lost claim
 * throws `ScheduledSessionClaimLostError`; anything else is an interruption.
 */
async function initialize(
  occurrenceId: string,
  target: ScheduleNewSessionTarget,
  live: LiveSession,
  spec: NewSession,
  compactionWindow: number | undefined,
): Promise<void> {
  const sessionId = live.sessionId;
  const check = (at: ScheduledSessionStep) => {
    step(at);
    if (!stillClaimed(occurrenceId))
      throw new ScheduledSessionClaimLostError(occurrenceId);
  };
  check("init:project");
  const projectMissing = projectGone(target.projectId);
  if (projectMissing) throw new StartRefusal(projectMissing);
  projectStore.setSessionProject(sessionId, target.projectId);

  check("init:task");
  if (target.taskId !== undefined) {
    // The owning writes, each once, NOT the best-effort `linkTaskStart`: a
    // failed link must fail the start rather than count as done.
    const task = readTask(target.taskId);
    if (!task) throw new StartRefusal(`Task not found: ${target.taskId}`);
    const linked = linkSessionToTask(target.taskId, {
      sessionId,
      agentType: spec.agentType,
      origin: "task-start",
      attachedAt: Date.now(),
    });
    if (!linked) throw new StartRefusal(`Task not found: ${target.taskId}`);
    linkSessionToObject(sessionId, "task", target.taskId, "initial-context");
    if (task.status === "todo") updateTask(target.taskId, { status: "doing" });
  }

  check("init:limits");
  if (compactionWindow !== undefined) {
    const result = await setSessionCompactionWindow(
      sessionId,
      compactionWindow,
      { spawn: "definition" },
    );
    if (!result.ok) throw new Error(result.message);
  }

  // The title was committed with the row at creation; nothing here renames.
  check("init:title");
}

/**
 * Start the session a claimed new-session occurrence opens, once. Only the
 * clock's `claimed` hook calls this; boot never does.
 */
export async function startScheduledSession(
  occurrence: ScheduleOccurrenceRecord,
): Promise<void> {
  const { target } = occurrence;
  if (target.kind !== "newSession" || begun.has(occurrence.id)) return;
  begun.add(occurrence.id);
  const occId = occurrence.id;

  // 1. Resolve. A refusal creates nothing.
  let spec: NewSession;
  let compactionWindow: number | undefined;
  try {
    ({ spec, compactionWindow } = await resolveStart(occurrence, target));
  } catch (err) {
    if (!stillClaimed(occId)) return;
    fail(
      occId,
      err instanceof StartRefusal
        ? err.message
        : SCHEDULE_INTERRUPTED_START_REASON,
    );
    return;
  }
  if (!stillClaimed(occId)) return;

  // 2. Create, admitting the claim inside the session's registration.
  let live: LiveSession;
  try {
    live = await createSession({
      ...spec,
      scheduled: {
        admit: () => {
          step("admit");
          if (!scheduleStore.markAttempted(occId))
            throw new ScheduledSessionClaimLostError(occId);
        },
        link: { scheduleId: occurrence.scheduleId, occurrenceId: occId },
      },
    });
  } catch (err) {
    if (err instanceof ScheduledSessionClaimLostError || !stillClaimed(occId))
      return;
    console.warn(
      `scheduled session ${occId}: creation failed:`,
      errorText(err),
    );
    fail(
      occId,
      SCHEDULE_INTERRUPTED_START_REASON,
      scheduleStore.linkedSessionForOccurrence(occId),
    );
    return;
  }
  const sessionId = live.sessionId;

  // 3. Initialize once, 4. attach and owe the opening in this process.
  try {
    step("created");
    if (!stillClaimed(occId)) return;
    await initialize(occId, target, live, spec, compactionWindow);
    if (!scheduleStore.attachOccurrenceSession(occId, sessionId))
      throw new ScheduledSessionClaimLostError(occId);
    oweScheduledOpening(occId);
    step("attached");
  } catch (err) {
    if (err instanceof ScheduledSessionClaimLostError || !stillClaimed(occId))
      return;
    if (!(err instanceof StartRefusal))
      console.warn(
        `scheduled session ${occId}: initialization failed:`,
        errorText(err),
      );
    fail(
      occId,
      err instanceof StartRefusal
        ? err.message
        : SCHEDULE_INTERRUPTED_START_REASON,
      sessionId,
    );
    return;
  }

  // 5. Offer: the scheduled prompts lane sends the opening.
  wakeSessionDelivery(sessionId);
}
