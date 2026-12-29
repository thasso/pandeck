import type { JiraCommentRef } from "@assistant/shared/watches";
import { AtlassianHttpError } from "../atlassian/atlassianFetch.ts";
import { slackWatchQuotaStore } from "../db/slackWatchQuotaStore.ts";
import {
  effectiveWatchState,
  isGithubSourceWatch,
  gmailTargetAgrees,
  isGmailWatch,
  isJiraWatch,
  isSlackWatch,
  usableProgress,
  withoutOwedEvidence,
  WATCH_INTERVAL_MS,
  watchExpired,
  watchStore,
  type GithubCiWatchRecord,
  type GithubIssueCommentWatchRecord,
  type GithubReviewRequestWatchRecord,
  type GithubActionsRunWatchRecord,
  type GithubActionsWorkflowWatchRecord,
  type GithubIssueWatchRecord,
  type GithubPullRequestCommentWatchRecord,
  type GithubReviewWatchRecord,
  type GithubThreadReplyWatchRecord,
  type GithubThreadResolutionWatchRecord,
  type GithubWatchRecord,
  type GmailThreadReplyWatchRecord,
  type JiraWatchCursor,
  type JiraWatchRecord,
  type SlackWatchRecord,
  type WatchRecord,
} from "../db/watchStore.ts";
import {
  assertWatchJiraCurrent,
  connectWatchJira,
  type JiraWatchComment,
  type WatchJira,
  sameWatchAuthority,
  WatchJiraError,
  watchJiraReason,
} from "./watchJira.ts";
import {
  eligibleWatch,
  saveWatchCheck,
  stillCurrent,
  targetState,
} from "./watchCheckCommit.ts";
import { checkGithubWatches } from "./watchGithubPolling.ts";
import { checkGmailWatches } from "./watchGmailPolling.ts";
import { connectSlackWatch } from "./watchSlack.ts";
import { offerWatchDeliveries } from "./watchSlackOpenings.ts";
import { makeSlackWatchCheck } from "./watchSlackPolling.ts";

const MAX_PAGES = 100;
const CONCURRENCY = 4;
const GROUPS_PER_TICK = 12;
const BATCH_REFERENCES = 3;
const TICK_MS = 15_000;

function compare(a: JiraWatchCursor, b: JiraWatchCursor): number {
  if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
  // Wall-clock start excludes all comments at that exact millisecond.
  if (!a.commentId || !b.commentId)
    return !a.commentId ? (!b.commentId ? 0 : 1) : -1;
  return (
    a.commentId.length - b.commentId.length ||
    (a.commentId < b.commentId ? -1 : a.commentId > b.commentId ? 1 : 0)
  );
}

function projectComment(
  row: JiraWatchRecord,
  comment: JiraWatchComment,
): JiraCommentRef {
  const { site, issueId, issueKey } = row.definition.source;
  return {
    kind: "jiraComment",
    site,
    issueId,
    issueKey,
    commentId: comment.commentId,
    createdAtMs: comment.createdAtMs,
  };
}

interface ScanResult {
  comments: JiraWatchComment[];
  /** When set, only cursors strictly newer than this time have complete coverage. */
  completeAfter: number | undefined;
}

const pageBudgetError = () =>
  new WatchJiraError(
    "Too many Jira comment pages to check safely. The Watch hasn't moved its cursor.",
  );

/**
 * Walk newest first until we pass the oldest cursor or exhaust the page budget.
 * Check consistent totals, order, offsets, unique IDs and, for multiple pages,
 * the head again before accepting coverage for any Watch.
 */
async function scan(
  jira: WatchJira,
  rows: JiraWatchRecord[],
  stillWanted: () => boolean,
): Promise<ScanResult | undefined> {
  const { issueId } = rows[0]!.definition.source;
  const cutoff = Math.min(
    ...rows.map((row) => row.progress.cursor.createdAtMs),
  );
  const comments: JiraWatchComment[] = [];
  const ids = new Set<string>();
  let offset = 0;
  let pages = 0;
  let reachedCutoff = false;
  let previousTime = Infinity;
  let total: number | undefined;
  let head: string | undefined;
  const moved = () =>
    new WatchJiraError(
      "Jira's comment pages changed during the check. It will retry without moving its cursor.",
    );
  while (pages < MAX_PAGES) {
    if (!stillWanted()) return;
    const page = await jira.page(issueId, offset);
    pages++;
    if (total !== undefined && page.total !== total) throw moved();
    total = page.total;
    if (head === undefined) head = JSON.stringify(page.comments);
    for (const comment of page.comments) {
      if (ids.has(comment.commentId) || comment.createdAtMs > previousTime)
        throw moved();
      ids.add(comment.commentId);
      previousTime = comment.createdAtMs;
      if (previousTime >= cutoff) comments.push(comment);
    }
    offset += page.comments.length;
    if (offset >= total || previousTime < cutoff) {
      reachedCutoff = true;
      break;
    }
    if (!page.comments.length) throw moved();
  }
  // Hitting the page cap isn't a gap inside the prefix we read. Newer Watches
  // can use it once verified, but a cursor tied with its oldest timestamp may
  // still need unseen IDs. Any read or stability error invalidates the scan.
  const completeAfter = reachedCutoff ? undefined : previousTime;
  if (
    completeAfter !== undefined &&
    !rows.some((row) => row.progress.cursor.createdAtMs > completeAfter)
  )
    throw pageBudgetError();
  if (pages > 1) {
    if (!stillWanted()) return;
    const check = await jira.page(issueId, 0);
    if (check.total !== total || JSON.stringify(check.comments) !== head)
      throw moved();
  }
  return { comments: comments.sort(compare), completeAfter };
}

function applyCheck(
  row: JiraWatchRecord,
  comments: JiraWatchComment[],
  now: number,
): void {
  let cursor = row.progress.cursor;
  let count = 0;
  const matched: JiraCommentRef[] = [];
  const { definition } = row;
  for (const comment of comments) {
    if (compare(comment, row.progress.cursor) <= 0) continue;
    cursor = { commentId: comment.commentId, createdAtMs: comment.createdAtMs };
    // Jira can redact authors. Unknown is never proof a comment came from
    // someone other than this integration's own writer account.
    if (
      !comment.authorAccountId ||
      comment.authorAccountId === definition.authority.accountId ||
      (definition.source.authorAccountId &&
        definition.source.authorAccountId !== comment.authorAccountId)
    )
      continue;
    count++;
    matched.push(projectComment(row, comment));
    if (definition.frequency === "once") break;
    if (matched.length > BATCH_REFERENCES) matched.shift();
  }
  saveWatchCheck(
    row,
    cursor,
    now,
    count ? { comments: matched, count } : undefined,
  );
}

function rateLimited(error: unknown): boolean {
  return error instanceof AtlassianHttpError && error.status === 429;
}

/** A sibling closed dispatch while this read was in a gateway queue or retry. */
class JiraWatchCooldown extends Error {}

function failedCheck(
  row: WatchRecord,
  error: unknown,
  now: number,
  scanIndependently = false,
): void {
  if (watchExpired(row, now)) return;
  const failures = Math.min(7, (row.progress.failures ?? 0) + 1);
  const backoffMs =
    (rateLimited(error) ? 5 * 60_000 : WATCH_INTERVAL_MS) * 2 ** (failures - 1);
  watchStore.save(row, {
    ...row,
    nextCheckAtMs: now + Math.min(backoffMs, 60 * 60_000),
    progress: {
      ...row.progress,
      failures,
      lastCheckedAtMs: now,
      checkError: watchJiraReason(error),
      ...(scanIndependently ? { scanIndependently: true } : {}),
    },
  });
}

function timedOutGroup(rows: JiraWatchRecord[], now: number): void {
  const current = rows.filter((row) => stillCurrent(row, now));
  const newest = Math.max(
    ...current.map((row) => row.progress.cursor.createdAtMs),
  );
  const isDeeper = (row: JiraWatchRecord) =>
    row.progress.cursor.createdAtMs < newest;
  const mixedDepth = current.some(isDeeper);
  const error = new WatchJiraError(
    "The Jira check ran out of time. The Watch hasn't moved its cursor.",
  );
  // Use only cursor depth to schedule the next scan. None of the timed-out
  // scan's pages are evidence. The newest cohort stays due for a fresh scan.
  for (const row of current)
    if (!mixedDepth || isDeeper(row)) failedCheck(row, error, now, mixedDepth);
}

/** Sweep only local state. Expiry never clears an attempt that may have appended. */
function maintain(now: number): WatchRecord[] {
  const owed: WatchRecord[] = [];
  watchStore.purgeTombstones(now);
  slackWatchQuotaStore.purge(now);
  for (const row of watchStore.all()) {
    // Its session can't be told, so no session is looked up for it: nothing
    // is removed, expired or offered on the word of its row alone.
    if (!gmailTargetAgrees(row)) continue;
    if (targetState(row.sessionId) === "missing") {
      watchStore.remove(row.id, row.sessionId);
    } else if (
      row.state !== "expired" &&
      effectiveWatchState(row, now) === "expired"
    ) {
      // A damaged discussion resolution, pull request comment, issue, issue
      // comment, review request, Actions run or workflow Watch expires with
      // its progress as stored: no status is settled from it
      // (`usableProgress`), and so does a damaged Gmail Watch. An expired
      // match is no longer owed, so a workflow or Gmail Watch's frozen
      // evidence of it goes in the same write.
      const usable = usableProgress(row);
      const progress =
        usable?.delivery?.state !== "pending"
          ? row.progress
          : {
              ...withoutOwedEvidence(usable),
              delivery: { state: "expired" as const, atMs: now },
            };
      watchStore.save(row, {
        ...row,
        state: "expired",
        generation: row.generation + 1,
        progress,
      });
    } else if (eligibleWatch(row, now)) owed.push(row);
  }
  return owed;
}

export function makeWatchPoller(
  options: {
    connect?: (
      signal: AbortSignal,
      beforeDispatch: () => void,
    ) => Promise<WatchJira>;
    connectSlack?: typeof connectSlackWatch;
    now?: () => number;
  } = {},
): {
  tick(signal: AbortSignal): Promise<void>;
} {
  const {
    connect = connectWatchJira,
    connectSlack = connectSlackWatch,
    now = Date.now,
  } = options;
  let jiraRunning = false;
  let slackRunning = false;
  let githubRunning = false;
  let gmailRunning = false;
  const checkSlackWatches = makeSlackWatchCheck(connectSlack, now);
  let cooldownUntil = 0;
  const canDispatch = () => now() >= cooldownUntil;
  const checkJira = async (rows: JiraWatchRecord[], signal: AbortSignal) => {
    if (jiraRunning || !canDispatch() || !rows.length) return;
    jiraRunning = true;
    try {
      const groups = new Map<string, JiraWatchRecord[]>();
      for (const row of rows) {
        if (watchExpired(row, now())) continue;
        const { source, authority } = row.definition;
        const { scanIndependently, cursor } = row.progress;
        const key = JSON.stringify([
          source.site,
          authority.mode,
          authority.accountId,
          source.issueId,
          // Equal timestamps need the same page depth, even for different IDs.
          scanIndependently ? cursor.createdAtMs : null,
        ]);
        const group = groups.get(key);
        if (group) group.push(row);
        else if (groups.size < GROUPS_PER_TICK) groups.set(key, [row]);
      }
      if (!groups.size) return;
      const deadline = AbortSignal.timeout(120_000);
      const readSignal = AbortSignal.any([signal, deadline]);
      const rateLimit = (error: unknown) => {
        if (rateLimited(error)) cooldownUntil = now() + 5 * 60_000;
      };
      let jira: WatchJira;
      try {
        jira = await connect(readSignal, () => {
          if (!canDispatch()) throw new JiraWatchCooldown();
        });
      } catch (error) {
        rateLimit(error);
        if (!signal.aborted && (!deadline.aborted || rateLimited(error)))
          for (const rows of groups.values())
            for (const row of rows) failedCheck(row, error, now());
        return;
      }
      const pending = groups.values();
      const workers = await Promise.allSettled(
        Array.from({ length: CONCURRENCY }, async () => {
          let firstGroup = true;
          for (const rows of pending) {
            if (readSignal.aborted || !canDispatch()) return;
            const firstWave = firstGroup;
            firstGroup = false;
            try {
              if (!sameWatchAuthority(rows[0]!, jira))
                throw new WatchJiraError(
                  "This Watch is bound to another Jira site, connection mode or account. Restore that connection or replace the Watch.",
                );
              const stillWanted = () => {
                if (
                  signal.aborted ||
                  !rows.some((row) => stillCurrent(row, now()))
                )
                  return false;
                deadline.throwIfAborted();
                return true;
              };
              const result = await scan(
                jira,
                rows,
                () => canDispatch() && stillWanted(),
              );
              if (!result || !stillWanted()) continue;
              // Cooldown forbids new reads, not accepting already-proven results.
              // Local revalidation is in memory. Gateway revalidation needs a
              // read, but its result can be used if it was already sent.
              if (jira.authority.mode === "gateway" && !canDispatch()) continue;
              await jira.assertCurrent();
              if (!stillWanted()) continue;
              assertWatchJiraCurrent(jira.isCurrent);
              for (const row of rows) {
                if (
                  result.completeAfter !== undefined &&
                  row.progress.cursor.createdAtMs <= result.completeAfter
                )
                  failedCheck(row, pageBudgetError(), now());
                else applyCheck(row, result.comments, now());
              }
            } catch (error) {
              if (error instanceof JiraWatchCooldown) return;
              rateLimit(error);
              if (signal.aborted) return;
              if (deadline.aborted && !rateLimited(error)) {
                // A later group inherited what remained of the tick. Leave it
                // due rather than charging that shorter budget as a failure.
                if (firstWave) timedOutGroup(rows, now());
                return;
              }
              for (const row of rows) failedCheck(row, error, now());
            }
          }
        }),
      );
      if (workers.some((worker) => worker.status === "rejected"))
        throw new Error("At least one Watch polling worker failed.");
    } finally {
      jiraRunning = false;
    }
  };
  const checkSlack = async (rows: SlackWatchRecord[], signal: AbortSignal) => {
    if (slackRunning || !rows.length) return;
    slackRunning = true;
    try {
      await checkSlackWatches(rows, signal);
    } finally {
      slackRunning = false;
    }
  };
  const checkGithub = async (
    rows: (
      | GithubWatchRecord
      | GithubCiWatchRecord
      | GithubReviewWatchRecord
      | GithubThreadReplyWatchRecord
      | GithubThreadResolutionWatchRecord
      | GithubPullRequestCommentWatchRecord
      | GithubIssueWatchRecord
      | GithubIssueCommentWatchRecord
      | GithubReviewRequestWatchRecord
      | GithubActionsRunWatchRecord
      | GithubActionsWorkflowWatchRecord
    )[],
    signal: AbortSignal,
  ) => {
    if (githubRunning || !rows.length) return;
    githubRunning = true;
    try {
      await checkGithubWatches(rows, signal, now);
    } finally {
      githubRunning = false;
    }
  };
  const checkGmail = async (
    rows: GmailThreadReplyWatchRecord[],
    signal: AbortSignal,
  ) => {
    // Never overlapping: a tick still reading leaves the next one's due
    // Gmail Watches for the tick after it.
    if (gmailRunning || !rows.length) return;
    gmailRunning = true;
    try {
      await checkGmailWatches(rows, signal, now);
    } finally {
      gmailRunning = false;
    }
  };
  return {
    async tick(signal) {
      if (signal.aborted) return;
      const at = now();
      offerWatchDeliveries(maintain(at), at);
      const due = watchStore.due(now());
      const results = await Promise.allSettled([
        checkJira(due.filter(isJiraWatch), signal),
        checkSlack(due.filter(isSlackWatch), signal),
        checkGithub(due.filter(isGithubSourceWatch), signal),
        checkGmail(due.filter(isGmailWatch), signal),
      ]);
      for (const result of results)
        if (result.status === "rejected") throw result.reason;
    },
  };
}

export function startWatchPolling(recover: () => void): () => void {
  const controller = new AbortController();
  const poller = makeWatchPoller();
  const run = () => {
    try {
      recover();
    } catch {
      console.warn("[watches] delivery recovery failed");
    }
    void poller
      .tick(controller.signal)
      .catch(() => console.warn("[watches] polling failed"));
  };
  run();
  const timer = setInterval(run, TICK_MS).unref();
  return () => {
    clearInterval(timer);
    controller.abort();
  };
}
