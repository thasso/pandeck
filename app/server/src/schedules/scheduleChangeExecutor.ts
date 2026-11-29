/**
 * The `scheduleChange` approval card's executor (`docs/schedules.md`, "Who may
 * change what"): the Schedule operations one `schedule_manage` call could not
 * apply on its own, approved by the user's click or the `schedule` grant.
 *
 * - `prepare` (may await, card still pending) folds in the user's edits —
 *   prompt, timing and a new-session runtime, nothing else — and proves every
 *   row can run as it now reads. Any refusal throws, so the WHOLE card stays
 *   pending for the user to fix; no row is dropped or run on its own. It
 *   re-seals each row's authority from the live stores, only ever up to
 *   `card`, so an edit or a moved Schedule can never leave a card-always row
 *   under a grant.
 * - `execute` runs the rows in order, each in ONE synchronous block right
 *   before its write: re-read, re-classify, target and enterprise checks,
 *   write. A row's failure is its own (the spawn executor's partial-failure
 *   shape); a row that follows a failed one fails with it.
 *
 * Every written Schedule becomes the user's, so none counts toward a cardless
 * limit. `cardless` is creation provenance: a create is not cardless, and an
 * update keeps the creation's flag, as the user's own edit does. A row
 * writes exactly the operation the agent authored: an update's `changes`, not
 * every field its `after` snapshot shows.
 */
import {
  accountPinForModel,
  type ApprovalBody,
  type ApprovalCard,
  type ApprovalResolutionEdits,
  type ScheduleChangeApprovalItem,
  type ScheduleChangeField,
  type ScheduleChangeResolutionEdits,
  type ScheduleRuntimePreview,
} from "@assistant/shared";
import {
  canonicalScheduleTiming,
  nextOccurrencesAfter,
  scheduleTimingError,
  scheduleTimingFutureError,
  type ScheduleActor,
  type ScheduleNewSessionTarget,
  type ScheduleSummary,
  type ScheduleTarget,
  type ScheduleTiming,
} from "@assistant/shared/schedules";
import { settleApprovedRuntime } from "../approvedRuntime.ts";
import { credentialProfileById } from "../credentialProfiles.ts";
import { scheduleStore, type ScheduleUpdate } from "../db/scheduleStore.ts";
import { errorText } from "../errors.ts";
import { registerApprovalExecutor } from "../pendingApprovals.ts";
import { getSettings } from "../settings.ts";
import {
  classifyScheduleOperation,
  isNearTarget,
  liveScheduleAuthority,
  type ScheduleAuthorityOperation,
} from "./scheduleAuthority.ts";
import { scheduledContextGone } from "./scheduledOpenings.ts";
import {
  resolveScheduledRuntime,
  SCHEDULED_ENTERPRISE_ACCOUNT_REFUSAL,
} from "./scheduledRuntime.ts";
import { SCHEDULE_TARGET_KIND_CHANGED } from "./scheduleTargetKindChangedCopy.ts";
import { assertUserTarget } from "./scheduleUserTarget.ts";

const USER: ScheduleActor = { kind: "user" };
const MINUTE_MS = 60_000;
const NEXT_OCCURRENCES = 3;
const FIELD_ORDER: readonly ScheduleChangeField[] = [
  "name",
  "prompt",
  "timing",
  "target",
];

/**
 * USER-APPROVED COPY (Task 1501): the spawn card's account and model refusals
 * without the skip clause, since this card has no skip, and the texts this
 * executor adds that have no existing counterpart. Reused existing texts stay
 * at their call sites, verbatim.
 */
const APPROVED_COPY = {
  accountUnavailable: (name: string) =>
    `The account for "${name}" is not enabled — pick another one.`,
  notEnterprise: (name: string) =>
    `The account for "${name}" is not marked as enterprise — pick an enterprise account.`,
  modelUnavailable: (
    account: string,
    provider: string,
    modelId: string,
    name: string,
  ) =>
    `"${account}" no longer offers ${provider}/${modelId} — pick another model for "${name}".`,
  /** An auto-approved row that now needs the user's click. */
  needsTheUser:
    "This change now needs the user's own approval; propose it again.",
  /** The card's outcome when at least one row ran. */
  resultSummary: (
    applied: number,
    total: number,
    named: string,
    failed: number,
  ) =>
    `Applied ${applied} of ${total} Schedule changes: ${named}${failed > 0 ? `; ${failed} failed` : ""}.`,
  /** The card's failure when no row ran: the first row's error follows. */
  noneApplied: (firstError: string) =>
    `No Schedule change could be applied: ${firstError}`,
} as const;

/**
 * Developer diagnostics: refusals the shipped client's well-formed payloads
 * cannot produce (a hand-made resolve message or a broken card producer can).
 * Validator style on purpose; not user copy.
 */
const DIAGNOSTICS = {
  duplicateRow: (rowId: string) =>
    `edits.items rowId ${rowId} appears more than once`,
  notEditable: (field: string) => `edits.items ${field} is not editable`,
  brokenFollow: (rowId: string) =>
    `Row ${rowId} does not follow an earlier row of the same Schedule.`,
  followedDidNotRun: (rowId: string) => `Row ${rowId} did not run.`,
  notScheduleChange: "Not a Schedule change approval.",
} as const;

type Item = ScheduleChangeApprovalItem;
type Edit = ScheduleChangeResolutionEdits["items"][number];

function graceMs(): number {
  return getSettings().schedules.graceWindowMinutes * MINUTE_MS;
}

const writesTarget = (item: Item) =>
  item.operation === "create" || item.changes?.includes("target") === true;

/**
 * Whether the write seals the card's captured requirement (D4): an
 * agent-authored create, prompt change or target change.
 */
const sealsRequirement = (item: Item) =>
  item.operation === "create" ||
  item.changes?.includes("prompt") === true ||
  item.changes?.includes("target") === true;

/** The target the Schedule has once this row ran. */
function resultingTarget(
  item: Item,
  current: ScheduleTarget | undefined,
): ScheduleTarget | undefined {
  return writesTarget(item) ? item.after.target : current;
}

/** The existing session this row newly selects, if any. */
function selectedSession(
  item: Item,
  current: ScheduleTarget | undefined,
): string | undefined {
  if (!writesTarget(item) || item.after.target.kind !== "session")
    return undefined;
  const sessionId = item.after.target.sessionId;
  return current?.kind === "session" && current.sessionId === sessionId
    ? undefined
    : sessionId;
}

/** Exactly the operation the agent authored, as the classifier reads it. */
function authoredOperation(item: Item, id: string): ScheduleAuthorityOperation {
  if (item.operation === "create")
    return { operation: "create", target: item.after.target };
  if (item.operation !== "update") return { operation: item.operation, id };
  const set = new Set(item.changes ?? []);
  return {
    operation: "update",
    id,
    ...(set.has("name") ? { name: item.after.name } : {}),
    ...(set.has("prompt") ? { prompt: item.after.prompt } : {}),
    ...(set.has("timing") ? { timing: item.after.timing } : {}),
    ...(set.has("target") ? { target: item.after.target } : {}),
  };
}

/* --------------------------------- prepare -------------------------------- */

function editsByRow(
  items: readonly Item[],
  edits: ScheduleChangeResolutionEdits | undefined,
): Map<string, Edit> {
  const byRow = new Map<string, Edit>();
  for (const edit of edits?.items ?? []) {
    // The spawn card's text, verbatim (`prepareSpawnApproval`).
    if (!items.some((item) => item.rowId === edit.rowId))
      throw new Error(
        `This card has no row ${edit.rowId} — reload the session and decide again.`,
      );
    if (byRow.has(edit.rowId))
      throw new Error(DIAGNOSTICS.duplicateRow(edit.rowId));
    byRow.set(edit.rowId, edit);
  }
  return byRow;
}

/**
 * The earlier row this one follows (D6): same Schedule (both without an id
 * when the chain starts at a queued create), never a create following and
 * never following a delete. A card that breaks this was not built by the
 * tool and is refused whole.
 */
function followedRow(earlier: readonly Item[], item: Item): Item | undefined {
  if (item.followsRowId === undefined) return undefined;
  const followed = earlier.find((row) => row.rowId === item.followsRowId);
  if (
    !followed ||
    item.operation === "create" ||
    followed.operation === "delete" ||
    followed.scheduleId !== item.scheduleId
  )
    throw new Error(DIAGNOSTICS.brokenFollow(item.rowId));
  return followed;
}

function editableOrThrow(item: Item, field: keyof Edit): void {
  if (item.operation !== "create" && item.operation !== "update")
    throw new Error(DIAGNOSTICS.notEditable(field));
}

/**
 * The row with the user's edit folded in, as a fresh object: the stored card
 * stays the agent's proposal until approval writes it. Each edit adds its
 * field to what an update changes. Timing takes the Schedule's stored zone
 * (a create's: the proposal's); a runtime replaces the overrides whole.
 *
 * A runtime edit is the client's only for a row sealed as newSession: on any
 * other row it is malformed. When the live target is no longer newSession the
 * card stays pending with the stale-kind refusal; when the Schedule is gone
 * the edit folds onto the sealed target and the row fails alone at its write.
 */
function folded(
  original: Item,
  edit: Edit | undefined,
  current: ScheduleTarget | undefined,
  storedZone: string | undefined,
): Item {
  const item = structuredClone(original);
  delete item.error;
  delete item.result;
  if (!edit) return item;
  const changes = new Set(item.changes ?? []);
  if (edit.prompt !== undefined) {
    editableOrThrow(item, "prompt");
    // The store's own refusal, before anything runs.
    if (!edit.prompt.trim())
      throw new Error("Schedule prompt must be a non-empty string");
    item.after.prompt = edit.prompt;
    changes.add("prompt");
  }
  if (edit.timing !== undefined) {
    editableOrThrow(item, "timing");
    const timing = {
      ...edit.timing,
      timeZone: storedZone ?? item.after.timing.timeZone,
    } as ScheduleTiming;
    const reason = scheduleTimingError(timing);
    if (reason) throw new Error(reason);
    item.after.timing = canonicalScheduleTiming(timing);
    changes.add("timing");
  }
  if (edit.runtime !== undefined) {
    editableOrThrow(item, "runtime");
    if (original.after.target.kind !== "newSession")
      throw new Error(DIAGNOSTICS.notEditable("runtime"));
    const base = writesTarget(item)
      ? item.after.target
      : (current ?? item.after.target);
    if (base.kind !== "newSession")
      throw new Error(SCHEDULE_TARGET_KIND_CHANGED);
    item.after.target = { ...base, runtime: { ...edit.runtime } };
    changes.add("target");
  }
  if (item.operation === "update")
    item.changes = FIELD_ORDER.filter((field) => changes.has(field));
  return item;
}

/** A supplied timing needs a future occurrence; a past one-off is refused. */
function assertTiming(item: Item, nowMs: number): void {
  if (item.operation !== "create" && !item.changes?.includes("timing")) return;
  const reason =
    scheduleTimingError(item.after.timing) ??
    scheduleTimingFutureError(item.after.timing, nowMs);
  if (reason) throw new Error(reason);
}

/**
 * The new-session runtime as it would run now, proven under `requiresEnterprise`
 * (stored OR captured). A pin is settled exactly — never substituted, the
 * exact effort or a refusal. The effort and provider texts are reused verbatim
 * (the runtime's and the spawn card's); the three skip-free account and model
 * texts are user-approved.
 */
export async function runtimePreviewOf(
  item: Pick<Item, "after">,
  target: ScheduleNewSessionTarget,
  requiresEnterprise: boolean,
): Promise<ScheduleRuntimePreview> {
  const gone = scheduledContextGone(target);
  if (gone) throw new Error(gone);
  const runtime = await resolveScheduledRuntime(target, { requiresEnterprise });
  const pin = target.runtime.credentialProfileId;
  // A compatible model's endpoint stands in for its pin; only an account is
  // settled.
  if (pin !== undefined && accountPinForModel(runtime.provider, pin) === pin) {
    const title = item.after.name;
    await settleApprovedRuntime(
      {
        credentialProfileId: pin,
        provider: runtime.provider,
        modelId: runtime.modelId,
        thinkingLevel: runtime.thinkingLevel,
      },
      {
        requiresEnterprise,
        effort: "exact",
        // `scheduledRuntime.ts`'s exact-effort text, verbatim.
        effortUnsupported: (_account, modelName) =>
          `${modelName} does not support ${runtime.thinkingLevel} thinking.`,
        refusals: {
          accountUnavailable: () => APPROVED_COPY.accountUnavailable(title),
          notEnterprise: () => APPROVED_COPY.notEnterprise(title),
          // The spawn card's text, verbatim: it never offered a skip.
          providerUnsupported: (account) =>
            `"${account}" cannot run ${runtime.provider} models — pick a matching account for "${title}".`,
          modelUnavailable: (account) =>
            APPROVED_COPY.modelUnavailable(
              account,
              runtime.provider,
              runtime.modelId,
              title,
            ),
        },
      },
    );
  }
  return {
    model: {
      value: {
        provider: runtime.provider,
        modelId: runtime.modelId,
        ...(runtime.modelName ? { modelName: runtime.modelName } : {}),
      },
      source: runtime.source.model,
      ...(runtime.outsideDefinition ? { outsideDefinition: true } : {}),
    },
    thinkingLevel: {
      value: runtime.thinkingLevel,
      source: runtime.source.thinkingLevel,
    },
    ...(runtime.source.account === "pinned" && runtime.accountName
      ? { accountName: runtime.accountName }
      : {}),
  };
}

/**
 * Settle what will execute; called on every approval, edited or not. Rows
 * are checked in order, each against the Schedule as the rows before it
 * leave it (a followed row's `after`, user-controlled).
 */
export async function prepareScheduleChange(
  card: ApprovalCard,
  edits: ApprovalResolutionEdits | undefined,
  nowMs = Date.now(),
): Promise<ApprovalBody> {
  if (card.body.kind !== "scheduleChange") return card.body;
  const body = card.body;
  const byRow = editsByRow(
    body.items,
    edits?.kind === "scheduleChange" ? edits : undefined,
  );
  const captured = body.requiresEnterprise === true;
  const items: Item[] = [];
  for (const original of body.items) {
    const followed = followedRow(items, original);
    const stored =
      original.scheduleId === undefined
        ? undefined
        : scheduleStore.get(original.scheduleId);
    const current = followed ? followed.after.target : stored?.target;
    const item = folded(
      original,
      byRow.get(original.rowId),
      current,
      original.operation === "create" ? undefined : stored?.timing.timeZone,
    );
    items.push(item);
    assertTiming(item, nowMs);
    item.nextOccurrences = nextOccurrencesAfter(
      item.after.timing,
      nowMs,
      NEXT_OCCURRENCES,
    );
    // Gone since the proposal: the row fails alone at its write.
    if (item.operation !== "create" && !stored && !followed) continue;
    // Sealed authority only rises: a followed row has made the Schedule the
    // user's by the time this one runs.
    const live = followed
      ? {
          schedule: () => ({
            target: followed.after.target,
            controlledBy: USER,
          }),
          isNear: isNearTarget,
        }
      : liveScheduleAuthority;
    if (
      classifyScheduleOperation(
        authoredOperation(item, item.scheduleId ?? item.rowId),
        live,
        card.sessionId,
      ) === "card"
    )
      item.authority = "card";
    const selected = selectedSession(item, current);
    if (selected !== undefined) assertUserTarget(selected);
    const target = resultingTarget(item, current);
    if (sealsRequirement(item) && target?.kind === "newSession")
      item.runtimePreview = await runtimePreviewOf(
        item,
        target,
        captured || stored?.requiresEnterprise === true,
      );
    else if (target?.kind !== "newSession") delete item.runtimePreview;
  }
  return {
    kind: "scheduleChange",
    ...(captured ? { requiresEnterprise: true } : {}),
    items,
  };
}

/**
 * A sealed enterprise requirement against the account a runtime pins, read
 * synchronously right before a write; the user command shares it.
 */
export function assertEnterprisePin(
  runtime: ScheduleNewSessionTarget["runtime"],
): void {
  const pin = runtime.credentialProfileId;
  if (
    pin !== undefined &&
    !credentialProfileById(
      accountPinForModel(runtime.provider ?? "", pin) ?? pin,
    )?.enterprise
  )
    throw new Error(SCHEDULED_ENTERPRISE_ACCOUNT_REFUSAL);
}

/* --------------------------------- execute -------------------------------- */

/**
 * One row, in one synchronous block: nothing awaits between its checks and
 * its write, so the stores it read are the stores it writes.
 */
function applyRow(card: ApprovalCard, items: readonly Item[], item: Item) {
  const nowMs = Date.now();
  const captured =
    card.body.kind === "scheduleChange" &&
    card.body.requiresEnterprise === true;
  // 1. A followed row's Schedule, as that row left it; its failure is ours.
  if (item.followsRowId !== undefined) {
    const followed = items.find((row) => row.rowId === item.followsRowId);
    // A failed row has no result: `execute` clears it before each run.
    if (!followed?.result)
      throw new Error(
        followed?.error ?? DIAGNOSTICS.followedDidNotRun(item.followsRowId),
      );
    item.scheduleId = followed.result.scheduleId;
  }
  const id = item.scheduleId;
  const stored = id === undefined ? undefined : scheduleStore.get(id);
  if (item.operation !== "create" && !stored)
    throw new Error(`Schedule not found: ${id}`);
  // 2. A target write sealed against one kind never overwrites the other: a
  //    switch since the proposal (or since a user's runtime edit) stands.
  if (
    item.operation === "update" &&
    writesTarget(item) &&
    item.before !== undefined &&
    stored!.target.kind !== item.before.target.kind
  )
    throw new Error(SCHEDULE_TARGET_KIND_CHANGED);
  // 3. Live authority: a grant never covers what is card-always now.
  if (
    card.autoApproved === true &&
    classifyScheduleOperation(
      authoredOperation(item, id ?? item.rowId),
      liveScheduleAuthority,
      card.sessionId,
    ) === "card"
  )
    throw new Error(APPROVED_COPY.needsTheUser);
  // 4. A newly selected session is the user's to target.
  const selected = selectedSession(item, stored?.target);
  if (selected !== undefined) assertUserTarget(selected);
  // 5. The requirement this write leaves sealed, live OR captured, against
  //    the account the Schedule will be pinned to.
  if (sealsRequirement(item) && (captured || stored?.requiresEnterprise)) {
    const target = resultingTarget(item, stored?.target);
    if (target?.kind === "newSession") assertEnterprisePin(target.runtime);
  }
  // 6. The write, user-controlled.
  item.result = { scheduleId: write(card, item, id, captured, nowMs) };
}

function write(
  card: ApprovalCard,
  item: Item,
  id: string | undefined,
  captured: boolean,
  nowMs: number,
): string {
  const policy = { graceMs: graceMs() };
  let written: ScheduleSummary | undefined;
  switch (item.operation) {
    case "create":
      return scheduleStore.create(
        {
          name: item.after.name,
          prompt: item.after.prompt,
          timing: item.after.timing,
          target: item.after.target,
          enabled: item.after.enabled,
          createdBy: { kind: "session", sessionId: card.sessionId },
          controlledBy: USER,
          requiresEnterprise: captured,
        },
        nowMs,
      ).id;
    case "update": {
      const patch: ScheduleUpdate = { controlledBy: USER };
      for (const field of item.changes ?? []) {
        if (field === "name") patch.name = item.after.name;
        if (field === "prompt") patch.prompt = item.after.prompt;
        if (field === "target") patch.target = item.after.target;
        if (field === "timing") {
          const reason = scheduleTimingFutureError(item.after.timing, nowMs);
          if (reason) throw new Error(reason);
          patch.timing = item.after.timing;
        }
      }
      if (sealsRequirement(item)) patch.requiresEnterprise = captured;
      written = scheduleStore.update(id!, patch, policy, nowMs);
      break;
    }
    case "enable":
    case "disable":
      written = scheduleStore.setEnabled(
        id!,
        item.operation === "enable",
        nowMs,
        policy,
        { controlledBy: USER },
      );
      break;
    case "delete":
      if (!scheduleStore.delete(id!, nowMs))
        throw new Error(`Schedule not found: ${id}`);
      return id!;
  }
  if (!written) throw new Error(`Schedule not found: ${id}`);
  return written.id;
}

/**
 * Run the prepared rows in order. Each row records its own `result` or
 * `error`; the card fails only when no row ran.
 */
export function executeScheduleChange(card: ApprovalCard): {
  resultSummary: string;
} {
  if (card.body.kind !== "scheduleChange")
    throw new Error(DIAGNOSTICS.notScheduleChange);
  const items = card.body.items;
  for (const item of items) {
    delete item.error;
    delete item.result;
    try {
      applyRow(card, items, item);
    } catch (err) {
      item.error = errorText(err);
    }
  }
  const applied = items.filter((item) => item.result && !item.error);
  if (applied.length === 0)
    throw new Error(
      // The `"unknown error"` fallback is the spawn executor's, verbatim.
      APPROVED_COPY.noneApplied(
        items.find((item) => item.error)?.error ?? "unknown error",
      ),
    );
  const failed = items.length - applied.length;
  const named = applied
    .map(
      (item) =>
        `${item.operation} "${item.after.name}" (${item.result!.scheduleId})`,
    )
    .join(", ");
  return {
    resultSummary: APPROVED_COPY.resultSummary(
      applied.length,
      items.length,
      named,
      failed,
    ),
  };
}

registerApprovalExecutor("scheduleChange", {
  prepare: (card, edits) => prepareScheduleChange(card, edits),
  // Synchronous inside: no row's checks and write are split by an await.
  execute: async (card) => executeScheduleChange(card),
});
