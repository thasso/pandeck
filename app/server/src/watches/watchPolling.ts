import { randomUUID } from "node:crypto";
import type { JiraCommentRef } from "@assistant/shared/watches";
import { AtlassianHttpError } from "../atlassian/atlassianFetch.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  hasPending,
  WATCH_INTERVAL_MS,
  watchExpired,
  watchStore,
  type WatchCursor,
  type WatchRecord,
} from "../db/watchStore.ts";
import { wakeSessionDelivery } from "../deliveryWake.ts";
import {
  assertWatchJiraCurrent,
  connectWatchJira,
  type JiraWatchComment,
  type WatchJira,
  sameWatchAuthority,
  WatchJiraError,
  watchJiraReason,
} from "./watchJira.ts";

const MAX_PAGES = 100;
const CONCURRENCY = 4;
const GROUPS_PER_TICK = 12;
const BATCH_REFERENCES = 3;
const TICK_MS = 15_000;

let publish = (_sessionId: string): void => {};
export function setWatchPublisher(next: typeof publish): void {
  publish = next;
}

export function publishWatches(sessionId: string): void {
  try {
    publish(sessionId);
  } catch {
    console.warn("[watches] could not publish Watch state");
  }
}

export function targetState(
  sessionId: string,
): "open" | "archived" | "missing" {
  const row = sessionStore.get(sessionId);
  if (!row || row.scope !== "user") return "missing";
  return row.archivedAt === undefined ? "open" : "archived";
}

function compare(a: WatchCursor, b: WatchCursor): number {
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
  row: WatchRecord,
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
  rows: WatchRecord[],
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
  row: WatchRecord,
  comments: JiraWatchComment[],
  now: number,
): void {
  if (watchExpired(row, now) || targetState(row.sessionId) === "missing")
    return;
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
  const {
    checkError: _error,
    failures: _failures,
    scanIndependently: _isolated,
    ...progress
  } = row.progress;
  const next: WatchRecord = {
    ...row,
    nextCheckAtMs: now + WATCH_INTERVAL_MS,
    progress: { ...progress, cursor, lastCheckedAtMs: now },
  };
  if (count) {
    next.progress.lastMatch = {
      id: randomUUID(),
      count,
      comments: matched,
      matchedAtMs: now,
    };
    next.progress.delivery = { state: "pending", atMs: now };
  }
  if (watchStore.save(row, next)) {
    publishWatches(row.sessionId);
    if (count && targetState(row.sessionId) === "open")
      wakeSessionDelivery(row.sessionId);
  }
}

function rateLimited(error: unknown): boolean {
  return error instanceof AtlassianHttpError && error.status === 429;
}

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
  if (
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
    })
  )
    publishWatches(row.sessionId);
}

function stillCurrent(row: WatchRecord, now: number): boolean {
  return (
    !watchExpired(row, now) && watchStore.get(row.id)?.revision === row.revision
  );
}

function timedOutGroup(rows: WatchRecord[], now: number): void {
  const current = rows.filter((row) => stillCurrent(row, now));
  const newest = Math.max(
    ...current.map((row) => row.progress.cursor.createdAtMs),
  );
  const isDeeper = (row: WatchRecord) =>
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

export function eligibleWatch(row: WatchRecord, now: number): boolean {
  return (
    row.state === "active" &&
    !watchExpired(row, now) &&
    hasPending(row) &&
    (row.progress.deliveryRetryAtMs ?? 0) <= now &&
    targetState(row.sessionId) === "open"
  );
}

/** Sweep only local state. Expiry never clears an attempt that may have appended. */
function maintain(now: number): Set<string> {
  const owed = new Set<string>();
  for (const row of watchStore.all()) {
    if (targetState(row.sessionId) === "missing") {
      watchStore.remove(row.id, row.sessionId);
    } else if (
      (row.state === "active" || row.state === "paused") &&
      watchExpired(row, now)
    ) {
      const progress =
        row.progress.delivery?.state !== "pending"
          ? row.progress
          : {
              ...row.progress,
              delivery: { state: "expired" as const, atMs: now },
            };
      if (
        watchStore.save(row, {
          ...row,
          state: "expired",
          generation: row.generation + 1,
          progress,
        })
      )
        publishWatches(row.sessionId);
    } else if (eligibleWatch(row, now)) owed.add(row.sessionId);
  }
  return owed;
}

export function makeWatchPoller(
  options: {
    connect?: (signal: AbortSignal) => Promise<WatchJira>;
    now?: () => number;
  } = {},
): {
  tick(signal: AbortSignal): Promise<void>;
} {
  const { connect = connectWatchJira, now = Date.now } = options;
  let running = false;
  let cooldownUntil = 0;
  return {
    async tick(signal) {
      if (running || signal.aborted) return;
      running = true;
      try {
        for (const target of maintain(now())) wakeSessionDelivery(target);
        if (now() < cooldownUntil) return;
        const groups = new Map<string, WatchRecord[]>();
        for (const row of watchStore.due(now())) {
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
          jira = await connect(readSignal);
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
              if (readSignal.aborted || now() < cooldownUntil) return;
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
                    now() < cooldownUntil ||
                    !rows.some((row) => stillCurrent(row, now()))
                  )
                    return false;
                  deadline.throwIfAborted();
                  return true;
                };
                const result = await scan(jira, rows, stillWanted);
                if (!result || !stillWanted()) continue;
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
        running = false;
      }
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
