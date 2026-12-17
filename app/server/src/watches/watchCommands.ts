import type {
  WatchCommand,
  WatchDetail,
  WatchEdit,
} from "@assistant/shared/watches";
import {
  hasPending,
  WATCH_INTERVAL_MS,
  watchExpired,
  watchStore,
  type WatchDefinition,
  type WatchRecord,
} from "../db/watchStore.ts";
import { wakeSessionDelivery } from "../deliveryWake.ts";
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

function assertWatchTarget(sessionId: string): void {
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

async function create(
  command: Extract<WatchCommand, { kind: "create" }>,
  canSave: () => boolean,
): Promise<void> {
  const { sessionId } = command;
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
  if (creating >= 4)
    throw new WatchCommandError(
      "Too many Watches are being created. Try again shortly.",
    );
  creating++;
  try {
    const { jira, issue, cursor } = await (async () => {
      try {
        const jira = await connectWatchJira(AbortSignal.timeout(45_000));
        const issue = await jira.issue(key);
        const comment = anchor
          ? await jira.comment(issue.issueId, anchor)
          : undefined;
        await jira.assertCurrent();
        return {
          jira,
          issue,
          cursor: comment
            ? { commentId: comment.commentId, createdAtMs: comment.createdAtMs }
            : { createdAtMs: start },
        };
      } catch (error) {
        throw new WatchCommandError(watchJiraReason(error));
      }
    })();
    if (!canSave())
      throw new WatchCommandError(
        "Open this session again to create its Watch.",
      );
    assertWatchTarget(sessionId);
    if (expiresAtMs !== undefined && expiresAtMs <= Date.now())
      throw new WatchCommandError(
        "The expiry has passed. Choose a later time.",
      );
    if (authorAccountId === jira.authority.accountId)
      throw new WatchCommandError("A Watch can't match its own Jira account.");
    if (!jira.isCurrent())
      throw new WatchCommandError("The Jira connection changed during setup.");
    watchStore.create(
      sessionId,
      {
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
      cursor,
      Date.now(),
    );
  } finally {
    creating--;
  }
}

/**
 * Apply a user's edit. Source, author and start can't change: those make a
 * different Watch. The caller names the version it edited, so a stale form
 * can't overwrite a newer edit, and a match owed under the current prompt is
 * never delivered with another one.
 */
function update(
  row: WatchRecord,
  version: number,
  edit: WatchEdit,
  now: number,
): number {
  if (row.version !== version)
    throw new WatchCommandError(
      "This Watch was changed elsewhere. Review the current settings and save again.",
    );
  if (
    row.state === "expired" ||
    row.state === "completed" ||
    watchExpired(row, now)
  )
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
  if (JSON.stringify(next) === JSON.stringify(before)) return row.version;
  if (!watchStore.saveDefinition(row, next))
    throw new WatchCommandError(
      "This Watch changed while saving. Review it and try again.",
    );
  // The edit fenced any delivery read in flight; let it start again.
  if (hasPending(row)) wakeSessionDelivery(row.sessionId);
  return row.version + 1;
}

function setPaused(row: WatchRecord, paused: boolean, now: number): void {
  if (
    row.state === "expired" ||
    row.state === "completed" ||
    watchExpired(row, now)
  )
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
    await create(command, canSave);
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
