import type { WatchCommand } from "@assistant/shared/watches";
import {
  WATCH_INTERVAL_MS,
  watchExpired,
  watchStore,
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
import { publishWatches, targetState } from "./watchPolling.ts";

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

async function create(
  sessionId: string,
  command: Extract<WatchCommand, { kind: "create" }>,
  canSave: () => boolean,
): Promise<void> {
  const start = Date.now();
  const { frequency, expiresAtMs } = command;
  const name = command.name.replace(/\s+/g, " ").trim();
  const prompt = command.prompt.trim();
  const key = command.issueKey.trim().toUpperCase();
  const authorAccountId = command.authorAccountId?.trim();
  const anchor = command.afterCommentId?.trim();
  if (!name || !prompt)
    throw new WatchCommandError("Enter a name and a prompt.");
  if (!issueKeyPattern.test(key))
    throw new WatchCommandError("Enter a Jira issue key, like PROJECT-42.");
  if (authorAccountId && !accountIdPattern.test(authorAccountId))
    throw new WatchCommandError("Enter an exact Jira author account ID.");
  if (anchor && !jiraId.test(anchor))
    throw new WatchCommandError("Enter the numeric Jira comment ID.");
  if (
    expiresAtMs !== undefined &&
    (expiresAtMs <= start || expiresAtMs > start + MAX_EXPIRY)
  )
    throw new WatchCommandError("Choose an expiry within the next year.");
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

export async function changeSessionWatch(
  sessionId: string,
  command: WatchCommand,
  canSave: () => boolean,
): Promise<void> {
  if (!canSave())
    throw new WatchCommandError("Open the session to manage its Watches.");
  assertWatchTarget(sessionId);
  if (command.kind === "create") await create(sessionId, command, canSave);
  else {
    const row = watchStore.get(command.id);
    if (!row || row.sessionId !== sessionId)
      throw new WatchCommandError("Watch not found.");
    if (command.kind === "delete") watchStore.remove(row.id, sessionId);
    else {
      const now = Date.now();
      if (
        row.state === "expired" ||
        row.state === "completed" ||
        watchExpired(row, now)
      )
        throw new WatchCommandError("This Watch has ended.");
      const state = command.paused ? "paused" : "active";
      if (state !== row.state) {
        const { deliveryRetryAtMs: _retry, ...progress } = row.progress;
        watchStore.save(row, {
          ...row,
          state,
          progress,
          generation: row.generation + 1,
          // Toggling the Watch shouldn't let a caller hammer a rate-limited resource.
          nextCheckAtMs: Math.max(
            now,
            row.nextCheckAtMs - (progress.checkError ? 0 : WATCH_INTERVAL_MS),
          ),
        });
      }
      if (state === "active") wakeSessionDelivery(sessionId);
    }
  }
  publishWatches(sessionId);
}
