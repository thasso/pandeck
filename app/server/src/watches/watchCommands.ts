import {
  confirmedJiraComment,
  isJiraMutationItemIndex,
} from "@assistant/shared/jiraMutation";
import {
  jiraSiteOf,
  watchEnded,
  type WatchCommand,
  type WatchDetail,
  type WatchEdit,
} from "@assistant/shared/watches";
import {
  effectiveWatchState,
  hasPending,
  WATCH_INTERVAL_MS,
  watchStore,
  type WatchCursor,
  type WatchDefinition,
  type WatchRecord,
} from "../db/watchStore.ts";
import { wakeSessionDelivery } from "../deliveryWake.ts";
import { approvalForId } from "../pendingApprovals.ts";
import { assertUserTarget } from "../schedules/scheduleUserTarget.ts";
import {
  accountIdPattern,
  connectWatchJira,
  issueKeyPattern,
  jiraId,
  watchJiraReason,
} from "./watchJira.ts";
import { targetState } from "./watchPolling.ts";

const MAX_EXPIRY = 366 * 24 * 60 * 60_000;

export class WatchCommandError extends Error {}

export function assertWatchTarget(sessionId: string): void {
  try {
    assertUserTarget(sessionId);
  } catch {
    throw new WatchCommandError("This session is not available for Watches.");
  }
  if (targetState(sessionId) === "missing")
    throw new WatchCommandError("This session is not available for Watches.");
}

let creating = 0;

function cleanName(name: string): string {
  const clean = name.replace(/\s+/g, " ").trim();
  if (!clean) throw new WatchCommandError("Enter a name.");
  return clean;
}

function cleanPrompt(prompt: string): string {
  const clean = prompt.trim();
  if (!clean) throw new WatchCommandError("Enter a prompt.");
  return clean;
}

function assertExpiry(expiresAtMs: number, now: number): void {
  if (expiresAtMs <= now || expiresAtMs > now + MAX_EXPIRY)
    throw new WatchCommandError("Choose an expiry within the next year.");
}

type CreateWatch = Extract<WatchCommand, { kind: "create" }>;

interface WatchCreatePlan {
  definition: WatchDefinition;
  cursor: WatchCursor;
}

export interface WatchCreateBinding {
  source: WatchDefinition["source"];
  authority: WatchDefinition["authority"];
  anchor?: WatchCursor;
}

/** A start-now cursor is chosen at execution; a reviewed comment anchor is fixed. */
export function watchCreateBinding({
  definition,
  cursor,
}: WatchCreatePlan): WatchCreateBinding {
  const { source, authority } = definition;
  return { source, authority, ...(cursor.commentId ? { anchor: cursor } : {}) };
}

/**
 * The site a Watch after a posted comment must use, read from the session's
 * own approval card, never from the request: the card must be this
 * session's, approved, and hold a confirmed comment post on the same issue
 * and comment the request names.
 */
function postedCommentSite(
  command: CreateWatch,
  key: string,
  anchor: string | undefined,
): string | undefined {
  const ref = command.postedComment;
  if (!ref) return undefined;
  const card =
    typeof ref.approvalId === "string"
      ? approvalForId(ref.approvalId)
      : undefined;
  const body = card?.body.kind === "jiraIssue" ? card.body : undefined;
  const item = isJiraMutationItemIndex(ref.itemIndex)
    ? body?.items[ref.itemIndex]
    : undefined;
  const posted = item ? confirmedJiraComment(item) : undefined;
  const site = jiraSiteOf(body?.jiraHost);
  if (
    !card ||
    card.sessionId !== command.sessionId ||
    card.decision !== "approved" ||
    (card.status !== "executed" && card.status !== "failed") ||
    !posted ||
    !site
  )
    throw new WatchCommandError(
      "This session has no confirmed Jira comment post to start the Watch after.",
    );
  if (posted.issueKey !== key || posted.commentId !== anchor)
    throw new WatchCommandError(
      "The Watch's issue and starting comment must be the posted comment's.",
    );
  return site;
}

async function resolveCreate(
  command: CreateWatch,
  signal?: AbortSignal,
  binding?: WatchCreateBinding,
) {
  const start = Date.now();
  const { frequency, expiresAtMs } = command;
  const name = cleanName(command.name);
  const prompt = cleanPrompt(command.prompt);
  const key = command.issueKey.trim().toUpperCase();
  const authorAccountId = command.authorAccountId?.trim();
  const anchor = command.afterCommentId?.trim();
  if (!issueKeyPattern.test(key))
    throw new WatchCommandError("Enter a Jira issue key, like PROJECT-42.");
  if (authorAccountId && !accountIdPattern.test(authorAccountId))
    throw new WatchCommandError("Enter an exact Jira author account ID.");
  if (anchor && !jiraId.test(anchor))
    throw new WatchCommandError("Enter the numeric Jira comment ID.");
  if (expiresAtMs !== undefined) assertExpiry(expiresAtMs, start);
  const postedSite = postedCommentSite(command, key, anchor);
  if (
    postedSite !== undefined &&
    command.site !== undefined &&
    command.site !== postedSite
  )
    throw new WatchCommandError(
      "The Jira connection changed since this comment was posted. Review the Watch and try again.",
    );
  const expectedSite = postedSite ?? command.site;
  if (creating >= 4)
    throw new WatchCommandError(
      "Too many Watches are being created. Try again shortly.",
    );
  creating++;
  try {
    const timeout = AbortSignal.timeout(45_000);
    const jira = await connectWatchJira(
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
    if (
      binding &&
      (binding.source.site !== jira.site ||
        binding.authority.mode !== jira.authority.mode ||
        binding.authority.accountId !== jira.authority.accountId)
    )
      throw new WatchCommandError(
        "The Jira connection changed. Ask for the Watch again.",
      );
    if (expectedSite !== undefined && expectedSite !== jira.site)
      throw new WatchCommandError(
        postedSite !== undefined
          ? "Jira is now connected to a different site than the one this comment was posted on."
          : "The Jira connection changed. Review the Watch and try again.",
      );
    const issue = await jira.issue(key);
    if (
      binding &&
      (binding.source.issueId !== issue.issueId ||
        binding.source.issueKey !== issue.issueKey)
    )
      throw new WatchCommandError(
        "The Jira issue changed. Ask for the Watch again.",
      );
    const comment = anchor
      ? await jira.comment(issue.issueId, anchor)
      : undefined;
    // The posting account wrote the comment; another connected account
    // would give the Watch different authority and a different own-comment
    // exclusion than the post it follows.
    if (
      postedSite !== undefined &&
      comment?.authorAccountId !== jira.authority.accountId
    )
      throw new WatchCommandError(
        "The connected Jira account didn't post this comment. Reconnect the account that posted it, or add the Watch by hand.",
      );
    await jira.assertCurrent();
    signal?.throwIfAborted();
    if (authorAccountId === jira.authority.accountId)
      throw new WatchCommandError("A Watch can't match its own Jira account.");
    const plan: WatchCreatePlan = {
      definition: {
        name,
        source: {
          kind: "jiraComment",
          site: jira.site,
          ...issue,
          ...(authorAccountId ? { authorAccountId } : {}),
          start: anchor
            ? { kind: "afterComment", commentId: anchor }
            : { kind: "now" },
        },
        reaction: { kind: "promptSession", prompt },
        frequency,
        ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
        authority: jira.authority,
      },
      cursor: comment
        ? { commentId: comment.commentId, createdAtMs: comment.createdAtMs }
        : { createdAtMs: start },
    };
    if (
      binding &&
      JSON.stringify(watchCreateBinding(plan)) !== JSON.stringify(binding)
    )
      throw new WatchCommandError(
        "The Jira starting point changed. Ask for the Watch again.",
      );
    return { plan, jira };
  } catch (error) {
    if (error instanceof WatchCommandError) throw error;
    throw new WatchCommandError(watchJiraReason(error));
  } finally {
    creating--;
  }
}

/** Resolve what the approval will show without writing a Watch. */
export async function previewWatchCreate(
  command: CreateWatch,
  signal?: AbortSignal,
) {
  assertWatchTarget(command.sessionId);
  return (await resolveCreate(command, signal)).plan;
}

/** Same create for a manual connection and a pinned agent approval. */
export async function saveWatchCreate(
  command: CreateWatch,
  assertAllowed: () => void,
  binding?: WatchCreateBinding,
): Promise<string> {
  assertWatchTarget(command.sessionId);
  const { plan, jira } = await resolveCreate(command, undefined, binding);
  assertAllowed();
  assertWatchTarget(command.sessionId);
  const now = Date.now();
  if (command.expiresAtMs !== undefined && command.expiresAtMs <= now)
    throw new WatchCommandError("The expiry has passed. Choose a later time.");
  if (!jira.isCurrent())
    throw new WatchCommandError("The Jira connection changed during setup.");
  return watchStore.create(
    command.sessionId,
    plan.definition,
    plan.cursor,
    now,
  );
}

/**
 * Validate and project a Watch edit. Source, author and start can't change: those make a
 * different Watch. The caller names the version it edited, so a stale form
 * can't overwrite a newer edit, and a match owed under the current prompt is
 * never delivered with another one.
 */
export function editedWatchDefinition(
  row: WatchRecord,
  version: number,
  edit: WatchEdit,
  now: number,
): WatchDefinition {
  if (row.version !== version)
    throw new WatchCommandError(
      "This Watch was changed elsewhere. Review the current settings and save again.",
    );
  if (watchEnded({ state: effectiveWatchState(row, now) }))
    throw new WatchCommandError(
      "This Watch has ended and can't be edited. Create a new Watch from its session.",
    );
  const before = row.definition;
  const next: WatchDefinition = { ...before };
  if (edit.name !== undefined) next.name = cleanName(edit.name);
  if (edit.prompt !== undefined)
    next.reaction = { kind: "promptSession", prompt: cleanPrompt(edit.prompt) };
  if (edit.frequency !== undefined) next.frequency = edit.frequency;
  if (edit.expiresAtMs === null) delete next.expiresAtMs;
  else if (
    edit.expiresAtMs !== undefined &&
    edit.expiresAtMs !== before.expiresAtMs
  ) {
    assertExpiry(edit.expiresAtMs, now);
    next.expiresAtMs = edit.expiresAtMs;
  }
  if (
    hasPending(row) &&
    (next.reaction.prompt !== before.reaction.prompt ||
      next.frequency !== before.frequency)
  )
    throw new WatchCommandError(
      "A match is waiting to prompt the session with the current prompt and run setting. Change them after it's delivered, or remove this Watch and create a new one.",
    );
  return next;
}

function update(
  row: WatchRecord,
  version: number,
  edit: WatchEdit,
  now: number,
): number {
  const next = editedWatchDefinition(row, version, edit, now);
  if (JSON.stringify(next) === JSON.stringify(row.definition))
    return row.version;
  if (!watchStore.saveDefinition(row, next))
    throw new WatchCommandError(
      "This Watch changed while saving. Review it and try again.",
    );
  // The edit fenced any delivery read in flight; let it start again.
  if (hasPending(row)) wakeSessionDelivery(row.sessionId);
  return row.version + 1;
}

function setPaused(row: WatchRecord, paused: boolean, now: number): void {
  if (watchEnded({ state: effectiveWatchState(row, now) }))
    throw new WatchCommandError("This Watch has ended.");
  const state = paused ? "paused" : "active";
  if (state !== row.state) {
    const { deliveryRetryAtMs: _retry, ...progress } = row.progress;
    if (
      !watchStore.save(row, {
        ...row,
        state,
        progress,
        generation: row.generation + 1,
        // Toggling the Watch shouldn't let a caller hammer a rate-limited resource.
        nextCheckAtMs: Math.max(
          now,
          row.nextCheckAtMs - (progress.checkError ? 0 : WATCH_INTERVAL_MS),
        ),
      })
    )
      throw new WatchCommandError(
        "This Watch changed while saving. Try again.",
      );
  }
  if (state === "active") wakeSessionDelivery(row.sessionId);
}

/** A live Watch whose session the user can still see. */
function ownWatch(id: string): WatchRecord {
  const row = watchStore.get(id);
  if (!row) throw new WatchCommandError("This Watch no longer exists.");
  assertWatchTarget(row.sessionId);
  return row;
}

/**
 * The user's Watch writes. Creating needs the session open on this connection
 * (`canCreate`); the other writes name a Watch whose session the user can see,
 * open or not, and never read Jira, so they work while Jira is off.
 */
export async function changeWatch(
  command: WatchCommand,
  canCreate: (sessionId: string) => boolean,
): Promise<{ version: number } | undefined> {
  if (command.kind === "create") {
    const canSave = () => canCreate(command.sessionId);
    if (!canSave())
      throw new WatchCommandError("Open the session to add a Watch.");
    assertWatchTarget(command.sessionId);
    await saveWatchCreate(command, () => {
      if (!canSave())
        throw new WatchCommandError(
          "Open this session again to create its Watch.",
        );
    });
    return;
  }
  const row = ownWatch(command.id);
  const now = Date.now();
  if (command.kind === "delete") watchStore.remove(row.id, row.sessionId);
  else if (command.kind === "setPaused") setPaused(row, command.paused, now);
  else return { version: update(row, command.version, command.edit, now) };
  return undefined;
}

/** One Watch's detail for the user, or `null` once it's gone or unreachable. */
export function watchDetailForUser(id: string): WatchDetail | null {
  const row = watchStore.get(id);
  if (!row) return null;
  try {
    assertWatchTarget(row.sessionId);
  } catch {
    return null;
  }
  return watchStore.detail(id);
}
