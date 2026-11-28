/**
 * The `scheduled prompts` delivery of a claimed Schedule occurrence
 * (`docs/schedules.md`, "Delivering into an existing session" and "Admission
 * and crash safety").
 *
 * A pass walks the occurrences owed to one session, oldest due first, and
 * delivers at most one as a NEW turn. Each is sent from its frozen input with
 * the admission key `schedule:<occurrence id>`. The final synchronous check
 * (`admit`) asks the scheduler, fails a new-session opening whose Project or
 * Task is gone (D3), marks the attempt (only while the occurrence
 * is still `claimed`, so a supersede, withdrawal or Stop that committed first
 * prevents the append) and unarchives the target, with no await before the
 * append.
 *
 * Only typed hold evidence keeps an occurrence `claimed`: the scheduler's own
 * refusal, a running turn (`SessionBusyError`) and a Stop or a pending runtime
 * selection that cannot apply (`AutomaticTurnsHeldError`). Anything else that
 * ends without an append is terminal, so later owed work is never stranded.
 *
 * Whether an attempted occurrence reached the session is read from evidence,
 * never from how the prompt resolved: first this process's own record of the
 * append, then the parsed canonical transcript. The same resolver serves the
 * lane, boot recovery and the store's admission-aware ends, and is registered
 * when this module loads.
 */
import {
  formatScheduleDue,
  SCHEDULE_INTERRUPTED_START_REASON,
  scheduleTargetSessionId,
} from "@assistant/shared/schedules";
import {
  scheduleAdmittedState,
  scheduleStore,
  type ScheduleAdmissionEvidence,
  type ScheduleOccurrenceRecord,
} from "../db/scheduleStore.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { errorText } from "../errors.ts";
import { findAdmittedUserEntry } from "../session/log/admittedUserEntry.ts";
import { SessionBusyError } from "../session/runtime/errors.ts";
import {
  promptRuntimeSession,
  type RuntimePromptDriver,
  type RuntimePromptFacadeOptions,
} from "../session/runtimePrompt.ts";
import { sessionFirstTurnContext } from "../sessionContext.ts";
import { PendingRuntimeHeldError } from "../sessionPendingRuntime.ts";
import {
  dropScheduledOpening,
  openingsOwedInProcess,
  scheduledContextGone,
} from "./scheduledOpenings.ts";

/** D10: the target's transcript could not be read, so admission is unknown. */
const DELIVERY_UNCERTAIN =
  "delivery uncertain: the target session's transcript could not be read";
/** D10a: the runtime returned with no append and no hold to explain it. */
const DELIVERY_NOT_ADMITTED =
  "delivery failed: the target runtime returned without admitting the scheduled prompt";
/** D10: a concrete failure reason is clipped to this many characters. */
const REASON_LIMIT = 500;

/**
 * The model-only header line a delivered occurrence's prompt follows, from its
 * frozen input: the name as one line, the due time in the frozen zone.
 * `⏰ Scheduled prompt "PR CI check" · schedule \`sch_12\` · due Wed 25 Nov 15:45 Europe/Berlin`.
 * It travels as the turn's context block, never in the durable prompt text.
 */
export function scheduledPromptHeader(
  occurrence: Pick<
    ScheduleOccurrenceRecord,
    "scheduleId" | "name" | "dueAtMs" | "timeZone"
  >,
): string {
  const name = occurrence.name.replace(/\s+/g, " ").trim();
  const due = formatScheduleDue(occurrence.dueAtMs, occurrence.timeZone);
  return `⏰ Scheduled prompt "${name}" · schedule \`${occurrence.scheduleId}\` · due ${due} ${occurrence.timeZone}`;
}

/** The admission key: the `clientRequestId` of the occurrence's append. */
export function scheduledPromptKey(occurrenceId: string): string {
  return `schedule:${occurrenceId}`;
}

/**
 * Occurrences this process saw appended whose row may still read `claimed`:
 * written first in the append observer, before any store call, and dropped
 * only once the row is read terminal outside any transaction. The resolver
 * only reads it, so evidence survives a rolled-back end. Lost on restart,
 * where the canonical log decides.
 */
const appendedInProcess = new Set<string>();

/** Test seam: forget this process's append records, as a restart does. */
export function forgetScheduledAppendsForTests(): void {
  appendedInProcess.clear();
}

/** Test seam: whether this process still holds an append record. */
export function scheduledAppendRecordedForTests(occurrenceId: string): boolean {
  return appendedInProcess.has(occurrenceId);
}

/**
 * What a target's transcript says about an occurrence's admission key.
 * Synchronous, read-only and total: it never writes, never awaits and never
 * throws, so a store transaction may call it.
 */
export function resolveScheduledAdmission(
  occurrence: ScheduleOccurrenceRecord,
): ScheduleAdmissionEvidence {
  try {
    // A new-session occurrence's session is the one it started: attached on
    // the row, or before that only named by its `scheduled_by` link.
    const sessionId =
      scheduleTargetSessionId(occurrence.target) ??
      occurrence.sessionId ??
      scheduleStore.linkedSessionForOccurrence(occurrence.id);
    if (sessionId === undefined) return { kind: "absent" };
    if (appendedInProcess.has(occurrence.id))
      return { kind: "present", sessionId };
    const found = findAdmittedUserEntry(
      sessionId,
      scheduledPromptKey(occurrence.id),
    );
    if (found === "present") return { kind: "present", sessionId };
    if (found === "absent") return { kind: "absent" };
  } catch {
    // An unreadable transcript (or link) is unknown, like an unreadable file.
  }
  return { kind: "unknown", error: DELIVERY_UNCERTAIN };
}

scheduleStore.setAdmissionResolver(resolveScheduledAdmission);

/** `shouldStart` refused at the final check: the scheduler's own hold. */
class ScheduledPromptHeldError extends Error {
  constructor() {
    super("The scheduled prompt's target cannot start a turn now");
    this.name = "ScheduledPromptHeldError";
  }
}

/** The occurrence ended or vanished before its attempt could be marked. */
class ScheduledPromptClaimLostError extends Error {
  constructor() {
    super("The scheduled occurrence is no longer claimed");
    this.name = "ScheduledPromptClaimLostError";
  }
}

/** A new session's Project or Task is gone (D3): its reason is the message. */
class ScheduledOpeningContextGoneError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "ScheduledOpeningContextGoneError";
  }
}

/** Marking the attempt failed: our own write, so the occurrence stays owed. */
class ScheduledPromptStoreError extends Error {
  constructor(override readonly cause: unknown) {
    super(errorText(cause));
    this.name = "ScheduledPromptStoreError";
  }
}

/** Unarchiving the target failed after the attempt was marked: no append. */
class ScheduledPromptRestoreError extends Error {
  constructor(override readonly cause: unknown) {
    super(errorText(cause));
    this.name = "ScheduledPromptRestoreError";
  }
}

/**
 * How one occurrence's turn went, for the walk: `appended` ends the pass
 * with the turn, `terminal` moves on, `hold` and `storeFailure` end the pass
 * with the occurrence still owed and no self-wake.
 */
type ScheduledStep = "appended" | "terminal" | "hold" | "storeFailure";

function boundedReason(err: unknown): string {
  return [...errorText(err)].slice(0, REASON_LIMIT).join("");
}

function warn(what: string, err: unknown): void {
  console.warn(`[schedules] ${what}: ${boundedReason(err)}`);
}

/** Drop the append record of an occurrence read terminal (or gone) now. */
function forgetIfEnded(occurrenceId: string): void {
  if (!appendedInProcess.has(occurrenceId)) return;
  try {
    if (scheduleStore.getOccurrence(occurrenceId)?.state !== "claimed")
      appendedInProcess.delete(occurrenceId);
  } catch (err) {
    warn(`reading ${occurrenceId} back failed`, err);
  }
}

/** Settle a still-claimed occurrence; a row already ended stays as it is. */
function settle(
  occurrence: ScheduleOccurrenceRecord,
  state: "delivered" | "started" | "failed",
  details: { sessionId?: string; error?: string },
): "terminal" | "storeFailure" {
  try {
    scheduleStore.settleOccurrence(occurrence.id, state, details);
  } catch (err) {
    warn(`settling ${occurrence.id} ${state} failed`, err);
    return "storeFailure";
  }
  forgetIfEnded(occurrence.id);
  dropIfEnded(occurrence.id);
  return "terminal";
}

/** Stop owing a new-session opening whose row is terminal (or gone) now. */
function dropIfEnded(occurrenceId: string): void {
  if (!openingsOwedInProcess.has(occurrenceId)) return;
  try {
    if (scheduleStore.getOccurrence(occurrenceId)?.state !== "claimed")
      dropScheduledOpening(occurrenceId);
  } catch (err) {
    warn(`reading ${occurrenceId} back failed`, err);
  }
}

/** Settle from evidence; `absent` is the caller's to decide. */
function settleFromEvidence(
  occurrence: ScheduleOccurrenceRecord,
  evidence: ScheduleAdmissionEvidence,
): "terminal" | "storeFailure" | undefined {
  if (evidence.kind === "present")
    return settle(occurrence, scheduleAdmittedState(occurrence.target), {
      sessionId: evidence.sessionId,
    });
  if (evidence.kind === "unknown")
    return settle(occurrence, "failed", { error: evidence.error });
  return undefined;
}

/**
 * Unarchive and unsettle the target strictly, after the attempt was marked.
 * True when that wrote, including a write whose post-commit hand-off threw:
 * the durable flags, read back, tell it from a rollback.
 */
function restoreTarget(sessionId: string): boolean {
  try {
    return sessionStore.restoreForScheduledDelivery(sessionId);
  } catch (err) {
    let flags: ReturnType<typeof sessionStore.archiveFlags>;
    try {
      flags = sessionStore.archiveFlags(sessionId);
    } catch {
      flags = undefined;
    }
    if (flags && flags.archivedAtMs === null && flags.settledAtMs === null)
      return true;
    throw new ScheduledPromptRestoreError(err);
  }
}

/**
 * What only a new session's opening carries: the context attachments of the
 * Project and Task its start linked, like any first turn; the header with,
 * model-only, the session the previous occurrence started (D7), never in the
 * durable prompt; and, when the account was pinned, the turn door's `exact`
 * policy, so it runs on that account or fails, never on another.
 */
function openingExtras(
  occurrence: ScheduleOccurrenceRecord,
  sessionId: string,
): Pick<
  RuntimePromptFacadeOptions,
  "attachments" | "contextBlock" | "accountPolicy"
> {
  const header = scheduledPromptHeader(occurrence);
  const { attachments } = sessionFirstTurnContext(sessionId);
  const pinned =
    occurrence.target.kind === "newSession" &&
    occurrence.target.runtime.credentialProfileId !== undefined;
  return {
    contextBlock: occurrence.previousSessionId
      ? `${header} · previous session pa://session/${occurrence.previousSessionId}`
      : header,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(pinned ? { accountPolicy: "exact" as const } : {}),
  };
}

async function deliverOne(
  driver: RuntimePromptDriver,
  occurrence: ScheduleOccurrenceRecord,
  shouldStart: () => boolean,
): Promise<ScheduledStep> {
  const sessionId = driver.sessionId;
  const opening = occurrence.target.kind === "newSession";
  // Tried before (a crash, or bookkeeping that failed): the transcript says
  // whether it is already there. Absent means it is safe to send again. A
  // new-session opening consults the durable record before EVERY send.
  if (opening || occurrence.attemptedAtMs !== undefined) {
    const prior = settleFromEvidence(
      occurrence,
      resolveScheduledAdmission(occurrence),
    );
    if (prior) return prior;
  }
  let attemptMarked = false;
  let restored = false;
  let appended = false;
  let observerSettled = false;
  let thrown: unknown;
  let threw = false;
  try {
    const receipt = promptRuntimeSession(driver, occurrence.prompt, {
      origin: {
        kind: "schedule",
        scheduleId: occurrence.scheduleId,
        occurrenceId: occurrence.id,
        dueAtMs: occurrence.dueAtMs,
      },
      clientRequestId: scheduledPromptKey(occurrence.id),
      contextBlock: scheduledPromptHeader(occurrence),
      ...(opening ? openingExtras(occurrence, sessionId) : {}),
      // The last synchronous check: nothing awaits between it and the append.
      admit: () => {
        if (!shouldStart()) throw new ScheduledPromptHeldError();
        // D3: the Project and Task a new session's start linked, checked
        // after every await, so a deletion at any of them fails the opening.
        const gone =
          occurrence.target.kind === "newSession"
            ? scheduledContextGone(occurrence.target)
            : undefined;
        if (gone !== undefined)
          throw new ScheduledOpeningContextGoneError(gone);
        attemptMarked = true;
        let marked: boolean;
        try {
          marked = scheduleStore.markAttempted(occurrence.id);
        } catch (err) {
          throw new ScheduledPromptStoreError(err);
        }
        if (!marked) throw new ScheduledPromptClaimLostError();
        restored = restoreTarget(sessionId);
      },
    });
    // Never throws into the runtime's emission: the fact first, then the
    // store, whose failure the reconcile below and every later end resolve.
    receipt.observe((event) => {
      if (event.type !== "appended") return;
      appended = true;
      appendedInProcess.add(occurrence.id);
      try {
        observerSettled = scheduleStore.settleOccurrence(
          occurrence.id,
          scheduleAdmittedState(occurrence.target),
          { sessionId },
        );
      } catch {
        // Isolated: the row stays claimed and attempted, resolved below.
      }
    });
    await receipt;
  } catch (err) {
    threw = true;
    thrown = err;
  }
  if (restored)
    try {
      // Loaded on use, as `sessionPendingRuntime.ts` does: the topic registry
      // pulls in every published domain, which this lane does not need.
      const { publishSessionRowsNow } = await import("../stateTopics.ts");
      publishSessionRowsNow();
    } catch (err) {
      warn(`publishing ${sessionId} after unarchiving it failed`, err);
    }
  if (appended) {
    reconcileAppended(occurrence, sessionId, observerSettled);
    return "appended";
  }
  if (thrown instanceof ScheduledPromptHeldError) return "hold";
  if (thrown instanceof ScheduledPromptClaimLostError) return "terminal";
  // Its own D3 reason, the session kept; a row already ended stays as it is.
  if (thrown instanceof ScheduledOpeningContextGoneError)
    return settle(occurrence, "failed", { sessionId, error: thrown.message });
  if (thrown instanceof ScheduledPromptStoreError) {
    warn(`marking ${occurrence.id} attempted failed`, thrown.cause);
    // A new-session opening is never held for a later process: its start
    // fails as interrupted, or stays claimed for boot when that fails too.
    if (opening)
      settle(occurrence, "failed", {
        sessionId,
        error: SCHEDULE_INTERRUPTED_START_REASON,
      });
    return "storeFailure";
  }
  if (thrown instanceof ScheduledPromptRestoreError) {
    // Known not appended, but a session-row write failed: stop the walk.
    settle(occurrence, "failed", { error: boundedReason(thrown.cause) });
    return "storeFailure";
  }
  if (attemptMarked) {
    // Offered with no append observed: the transcript decides, never the
    // prompt's resolution or a duplicate answer.
    const known = settleFromEvidence(
      occurrence,
      resolveScheduledAdmission(occurrence),
    );
    if (known) return known;
  }
  // Refused before the final check, or known not appended after it. Only a
  // typed busy or Stop refusal is a hold; nothing was appended, so a later
  // retry is safe. Before its admission a new session holds only for a
  // running turn or a Stop: a pending runtime selection fails it.
  if (opening && thrown instanceof PendingRuntimeHeldError)
    return settle(occurrence, "failed", {
      sessionId,
      error: boundedReason(thrown),
    });
  if (threw && thrown instanceof SessionBusyError) return "hold";
  return settle(occurrence, "failed", {
    error: threw ? boundedReason(thrown) : DELIVERY_NOT_ADMITTED,
  });
}

/**
 * After the receipt: an append whose `delivered` settle did not commit is
 * settled once more while the row is still claimed. A row already terminal
 * was resolved from evidence by a store end. The record is dropped once the
 * row reads terminal, and kept while it does not.
 */
function reconcileAppended(
  occurrence: ScheduleOccurrenceRecord,
  sessionId: string,
  observerSettled: boolean,
): void {
  if (!observerSettled)
    try {
      if (scheduleStore.getOccurrence(occurrence.id)?.state === "claimed")
        scheduleStore.settleOccurrence(
          occurrence.id,
          scheduleAdmittedState(occurrence.target),
          { sessionId },
        );
    } catch (err) {
      warn(`delivered settle failed for ${occurrence.id}`, err);
    }
  forgetIfEnded(occurrence.id);
}

/**
 * The lane's drain: the occurrences owed to this session, oldest due first,
 * until one is appended, a typed hold or a store failure ends the pass, or
 * the snapshot runs out. Items that end without an append are passed over, so
 * the walk always makes progress and never spins.
 */
export async function deliverScheduledPrompts(
  driver: RuntimePromptDriver,
  shouldStart: () => boolean,
): Promise<void> {
  // A new-session opening is owed only while this process's start holds it.
  for (const owed of scheduleStore.owedForTarget(
    driver.sessionId,
    openingsOwedInProcess,
  )) {
    const occurrence = scheduleStore.getOccurrence(owed.id);
    if (occurrence?.state !== "claimed") {
      forgetIfEnded(owed.id);
      dropIfEnded(owed.id);
      continue;
    }
    if (!shouldStart()) return;
    if ((await deliverOne(driver, occurrence, shouldStart)) !== "terminal")
      return;
  }
}

/**
 * Boot: first settle EVERY `claimed` new-session occurrence, attempted or
 * not, from its session's transcript and nothing else: admitted → `started`,
 * unreadable → `failed` (D10), absent or no session → `failed` as an
 * interrupted start. It never acquires, opens, initializes or offers that
 * session, and never starts another (`docs/schedules.md`, "New sessions").
 *
 * Then settle each attempted existing-session occurrence (present →
 * `delivered`; unreadable → `failed`; absent → still owed), and offer
 * delivery to every existing-session target still owed. A settle that fails
 * is logged and left `claimed`, where the next pass or any store end
 * resolves it from the same evidence; no lane owes a new-session opening
 * after a restart, so none is sent.
 */
export function recoverScheduledPromptsOnBoot(
  offer: (sessionId: string) => void,
): void {
  for (const occurrence of scheduleStore.claimedOccurrences())
    if (occurrence.target.kind === "newSession")
      settleInterruptedStart(occurrence);
  for (const occurrence of scheduleStore.claimedOccurrences()) {
    if (occurrence.target.kind === "newSession") continue;
    if (occurrence.attemptedAtMs === undefined) continue;
    settleFromEvidence(occurrence, resolveScheduledAdmission(occurrence));
  }
  const targets = new Set(
    scheduleStore
      .claimedOccurrences()
      .flatMap(
        (occurrence) => scheduleTargetSessionId(occurrence.target) ?? [],
      ),
  );
  for (const target of targets) offer(target);
}

/**
 * The session a new-session opening is owed to could not be acquired: before
 * its admission that is no hold, so each opening this process owes it fails
 * with the acquisition's reason. Existing-session occurrences stay owed.
 */
export function failScheduledOpenings(
  sessionId: string,
  reason: unknown,
): void {
  for (const owed of scheduleStore.owedForTarget(
    sessionId,
    openingsOwedInProcess,
  )) {
    if (!openingsOwedInProcess.has(owed.id)) continue;
    const occurrence = scheduleStore.getOccurrence(owed.id);
    if (occurrence?.state !== "claimed") continue;
    settle(occurrence, "failed", { sessionId, error: boundedReason(reason) });
  }
}

/** Boot's settle of one new-session occurrence: evidence only, no harness. */
function settleInterruptedStart(occurrence: ScheduleOccurrenceRecord): void {
  let sessionId: string | undefined;
  try {
    sessionId =
      occurrence.sessionId ??
      scheduleStore.linkedSessionForOccurrence(occurrence.id);
  } catch (err) {
    // The resolver below reads the link again and answers `unknown`.
    warn(`reading the session of ${occurrence.id} failed`, err);
  }
  const evidence = resolveScheduledAdmission(occurrence);
  const session = sessionId === undefined ? {} : { sessionId };
  if (evidence.kind === "present")
    settle(occurrence, "started", { sessionId: evidence.sessionId });
  else if (evidence.kind === "unknown")
    settle(occurrence, "failed", { ...session, error: evidence.error });
  else
    settle(occurrence, "failed", {
      ...session,
      error: SCHEDULE_INTERRUPTED_START_REASON,
    });
}
