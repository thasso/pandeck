import type { SlackReplyRef } from "@assistant/shared/watches";
import {
  WATCH_INTERVAL_MS,
  watchStore,
  type SlackWatchRecord,
} from "../db/watchStore.ts";
import {
  compareSlackWatchTs,
  isSlackWatchTs,
  slackWatchTsAtMs,
  type SlackWatchReply,
} from "../slackWatchContract.ts";
import { SlackWatchError } from "../slackWatchRead.ts";
import { saveWatchCheck, stillCurrent } from "./watchCheckCommit.ts";
import type { connectSlackWatch } from "./watchSlack.ts";
import {
  slackWatchAuthorityKey,
  SlackWatchCooldown,
  slackWatchPollStatus,
} from "./watchSlackBackoff.ts";
import {
  readySlackPoll,
  SlackWatchYield,
  startSlackPollOffer,
  yieldsSlackOpening,
} from "./watchSlackOpenings.ts";

const GROUPS_PER_TICK = 6;
const CONCURRENCY = 2;
const GROUP_MS = 60_000;
const MAX_RETRY_RANGES = 200;

interface RetryRange {
  through: string;
  empty: string;
  limited: string;
  cursor: string;
  generation: number;
}

function apply(
  row: SlackWatchRecord,
  replies: Iterable<SlackWatchReply>,
  now: number,
  emptyRetry: () => string | undefined,
): void {
  const { source, authority, frequency } = row.definition;
  const after = row.progress.cursor.ts;
  const refs: SlackReplyRef[] = [];
  let count = 0;
  let ts = after;
  for (const reply of replies) {
    if (compareSlackWatchTs(reply.ts, after) <= 0) continue;
    ts = reply.ts;
    if (
      reply.kind !== "reply" ||
      !reply.userId ||
      reply.userId === authority.userId ||
      (source.actorUserId && source.actorUserId !== reply.userId)
    )
      continue;
    count++;
    refs.push({
      kind: source.kind,
      channelId: source.channelId,
      threadTs: source.threadTs,
      ts: reply.ts,
      userId: reply.userId,
    });
    if (frequency === "once") break;
    if (refs.length > 3) refs.shift();
  }
  saveWatchCheck(
    row,
    { ts },
    now,
    count ? { replies: refs, count } : undefined,
    ts === after ? emptyRetry() : undefined,
  );
}

function fail(
  row: SlackWatchRecord,
  error: unknown,
  now: number,
  split: boolean,
  retryThrough: string | null = row.progress.slackRetryThrough ?? null,
): void {
  const { slackRetryThrough: _previous, ...progress } = row.progress;
  const failures = Math.min(7, (progress.failures ?? 0) + 1);
  const checkError =
    error instanceof SlackWatchError
      ? error.message
      : "Couldn't check the Slack thread. The Watch hasn't moved its cursor.";
  watchStore.save(row, {
    ...row,
    nextCheckAtMs:
      error instanceof SlackWatchCooldown
        ? error.until
        : now + Math.min(WATCH_INTERVAL_MS * 2 ** (failures - 1), 3_600_000),
    progress: {
      ...progress,
      failures,
      lastCheckedAtMs: now,
      checkError,
      ...(split ? { scanIndependently: true } : {}),
      ...(retryThrough ? { slackRetryThrough: retryThrough } : {}),
    },
  });
}

/** Split a retry range without rounding away microseconds. */
function midpoint(after: string, through: string): string | undefined {
  const micros = (ts: string) => BigInt(ts.replace(".", ""));
  const low = micros(after);
  const middle = (low + micros(through)) / 2n;
  if (middle <= low) return undefined;
  return `${middle / 1_000_000n}.${String(middle % 1_000_000n).padStart(6, "0")}`;
}

function wantsRecoveryProbe(row: SlackWatchRecord): boolean {
  // Only an empty completed retry keeps a hint while clearing the error.
  // That durable state lets a fresh poller try the current window as well.
  return (
    row.progress.slackRetryThrough !== undefined &&
    row.progress.checkError === undefined
  );
}

export function makeSlackWatchCheck(
  connect: typeof connectSlackWatch,
  now: () => number,
) {
  const attempts = new Map<string, number>();
  // Only the next upper bound is durable. After restart the search can
  // rebuild its bracket from fresh reads, without reusing coverage.
  const retries = new Map<string, RetryRange>();
  return (due: readonly SlackWatchRecord[], signal: AbortSignal) =>
    checkSlackWatches(due, connect, now, signal, attempts, retries);
}

async function checkSlackWatches(
  due: readonly SlackWatchRecord[],
  connect: typeof connectSlackWatch,
  now: () => number,
  signal: AbortSignal,
  attempts: Map<string, number>,
  retries: Map<string, RetryRange>,
): Promise<void> {
  const tickAt = now();
  const horizon = slackWatchTsAtMs(tickAt);
  const dueIds = new Set(due.map((row) => row.id));
  for (const id of attempts.keys()) if (!dueIds.has(id)) attempts.delete(id);
  const policy = new Map<string, ReturnType<typeof slackWatchPollStatus>>();
  const ready = due.flatMap((row) => {
    if (!readySlackPoll(row, tickAt)) return [];
    const { authority } = row.definition;
    const authorityKey = slackWatchAuthorityKey(authority);
    let status = policy.get(authorityKey);
    if (!status) {
      status = slackWatchPollStatus(authorityKey, tickAt);
      policy.set(authorityKey, status);
    }
    if (
      status.blockedUntil > tickAt ||
      (status.paced && yieldsSlackOpening(authorityKey, "poll", tickAt))
    )
      return [];
    const attempted = status.paced ? attempts.get(row.id) : undefined;
    return [
      {
        row,
        authorityKey,
        paced: status.paced,
        priority: Math.max(row.nextCheckAtMs, (attempted ?? -1) + 1),
      },
    ];
  });
  const groups = new Map<string, SlackWatchRecord[]>();
  const selected = new Set<string>();
  // Reserve the oldest waiting group before any identity awaits. A successful
  // check or a recorded failure updates durable due time. For a cancelled or
  // fenced attempt, its transient start time also rotates it behind waiters.
  for (const { row, authorityKey, paced } of ready.sort(
    (a, b) => a.priority - b.priority,
  )) {
    const { source } = row.definition;
    const key = JSON.stringify([
      authorityKey,
      source.channelId,
      source.threadTs,
      row.progress.scanIndependently ? row.progress.cursor.ts : null,
      row.progress.slackRetryThrough ?? null,
      wantsRecoveryProbe(row),
    ]);
    const group = groups.get(key);
    if (group) group.push(row);
    else if (
      groups.size < GROUPS_PER_TICK &&
      (!paced || !selected.has(authorityKey))
    ) {
      groups.set(key, [row]);
      if (paced) selected.add(authorityKey);
    }
  }
  const tickDeadline = AbortSignal.timeout(2 * GROUP_MS);
  const pending = groups.values();
  const started = new Set<string>();
  const workers = await Promise.allSettled(
    Array.from({ length: CONCURRENCY }, async () => {
      for (const rows of pending) {
        if (signal.aborted || tickDeadline.aborted) return;
        const head = rows[0]!;
        const { source, authority } = head.definition;
        const authorityKey = slackWatchAuthorityKey(authority);
        const at = now();
        const status = slackWatchPollStatus(authorityKey, at);
        // If this tick learned a limit, do not launch another group for
        // that authority. Groups already in flight keep their result fences.
        if (
          status.blockedUntil > at ||
          (status.paced &&
            (started.has(authorityKey) ||
              yieldsSlackOpening(authorityKey, "poll", at)))
        )
          continue;
        const depths = rows.map((row) => row.progress.cursor.ts);
        const after = depths.reduce((older, ts) =>
          compareSlackWatchTs(older, ts) <= 0 ? older : ts,
        );
        const hint = head.progress.slackRetryThrough;
        const canNarrow =
          isSlackWatchTs(hint) &&
          compareSlackWatchTs(after, hint) < 0 &&
          compareSlackWatchTs(hint, horizon) < 0;
        const probingCurrent = canNarrow && wantsRecoveryProbe(head);
        const through = canNarrow && !probingCurrent ? hint : horizon;
        const rangeOf = (row: SlackWatchRecord) => {
          const range = retries.get(row.id);
          return range &&
            range.through === through &&
            range.through === row.progress.slackRetryThrough &&
            range.cursor === row.progress.cursor.ts &&
            range.generation === row.generation
            ? range
            : undefined;
        };
        const plan = (
          row: SlackWatchRecord,
          next: string | undefined,
          empty: string,
          limited: string,
        ) => {
          retries.delete(row.id);
          if (next) {
            retries.set(row.id, {
              through: next,
              empty,
              limited,
              cursor: row.progress.cursor.ts,
              generation: row.generation,
            });
            if (retries.size > MAX_RETRY_RANGES)
              retries.delete(retries.keys().next().value!);
          }
          return next;
        };
        const deadline = AbortSignal.timeout(GROUP_MS);
        const bounded = AbortSignal.any([signal, tickDeadline, deadline]);
        const wanted = () =>
          !signal.aborted && rows.some((row) => stillCurrent(row, now()));
        let firstPage: { last?: string } | undefined;
        let attemptedAt: number | undefined;
        let settleOffer: (() => void) | undefined;
        try {
          if (!wanted()) continue;
          started.add(authorityKey);
          attemptedAt = at;
          settleOffer = startSlackPollOffer(authorityKey, at);
          const live = await connect({
            expected: authority,
            signal: bounded,
            now,
          });
          const scan = live
            .useVerifiedThread({
              channelId: source.channelId,
              threadTs: source.threadTs,
            })
            .scan({ after, through });
          const replies = new Map<string, SlackWatchReply>();
          for (;;) {
            if (!wanted()) break;
            bounded.throwIfAborted();
            const page = await scan.page();
            if (!firstPage && !page.complete) {
              const last = page.replies.at(-1)?.ts;
              firstPage = last ? { last } : {};
            }
            for (const reply of page.replies) {
              const previous = replies.get(reply.ts);
              if (!previous) replies.set(reply.ts, reply);
              else if (
                previous.kind !== reply.kind ||
                previous.userId !== reply.userId
              )
                replies.set(reply.ts, { ...previous, kind: "other" });
            }
            if (!page.complete) continue;
            if (!wanted()) break;
            await live.assertCurrent();
            bounded.throwIfAborted();
            if (!wanted()) break;
            for (const row of rows) {
              if (
                !stillCurrent(row, now()) ||
                compareSlackWatchTs(row.progress.cursor.ts, through) >= 0
              )
                continue;
              if (!live.isCurrent())
                throw new SlackWatchError("identity_changed");
              apply(row, replies.values(), now(), () => {
                // An empty narrowed prefix determines the next fallback, not
                // the event watermark. First give the current window a try.
                const ceiling = rangeOf(row)?.limited ?? horizon;
                const limited =
                  compareSlackWatchTs(ceiling, horizon) < 0 ? ceiling : horizon;
                return plan(row, midpoint(through, limited), through, limited);
              });
            }
            break;
          }
        } catch (error) {
          if (signal.aborted) return;
          const at = now();
          const limited = error instanceof SlackWatchCooldown;
          // A sibling may have used the slot while this group connected. It
          // hasn't read anything yet, so leave it due without charging a failure.
          if (
            (error instanceof SlackWatchYield ||
              (limited && !error.dispatched)) &&
            !firstPage
          ) {
            attemptedAt = undefined;
            continue;
          }
          if (tickDeadline.aborted && !deadline.aborted && !limited) return;
          const failure =
            deadline.aborted && !limited
              ? new SlackWatchError("timeout")
              : error;
          // Different depths retry separately, so a newer Watch need not wait
          // until a deeper cursor has caught up. No page data survives a failure.
          const split = depths.some((ts) => ts !== after);
          for (const row of rows) {
            if (!stillCurrent(row, at)) continue;
            // A failed probe must not replace the scheduled narrower window
            // or its bracket. Recording the failure makes that window due next.
            if (probingCurrent || !limited || !firstPage) {
              fail(row, failure, at, split);
              continue;
            }
            const cursor = row.progress.cursor.ts;
            const { last } = firstPage;
            const hasPivot =
              last &&
              compareSlackWatchTs(cursor, last) < 0 &&
              compareSlackWatchTs(last, through) < 0;
            const empty = hasPivot ? cursor : (rangeOf(row)?.empty ?? cursor);
            const next = plan(
              row,
              hasPivot ? last : midpoint(empty, through),
              empty,
              through,
            );
            fail(row, failure, at, split, next ?? null);
          }
        } finally {
          settleOffer?.();
          if (attemptedAt !== undefined)
            for (const row of rows) attempts.set(row.id, attemptedAt);
        }
      }
    }),
  );
  if (workers.some((worker) => worker.status === "rejected"))
    throw new Error("At least one Slack Watch polling worker failed.");
}
