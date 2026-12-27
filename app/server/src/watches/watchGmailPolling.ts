/**
 * Scheduled checks of Gmail thread reply Watches (`docs/watches.md`),
 * separate from Jira, Slack and GitHub. Due Watches are grouped by account
 * binding, thread and canonical sender filter: one thread metadata read
 * (`checkGmailWatchThread`) serves the whole group, and each Watch judges
 * it by its own cursor and frequency and commits alone. A read never
 * shares progress, only its proven answer.
 *
 * Every Watch is read again from the store before an answer or a failure
 * is used for it: one removed, edited, paused, expired, damaged or moved to
 * another revision meanwhile is left as it now is. A rate limit or quota
 * answer cools the account down for every Gmail Watch and delivery read
 * on it, honoring a bounded `Retry-After`; other providers are untouched.
 */
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  hasPending,
  isGmailWatch,
  WATCH_INTERVAL_MS,
  watchExpired,
  watchStore,
  type GmailThreadReplyWatchRecord,
  type WatchRecord,
} from "../db/watchStore.ts";
import { wakeSessionDelivery } from "../deliveryWake.ts";
import {
  sameGmailWatchBinding,
  type GmailWatchBinding,
  type GmailWatchMessage,
} from "../gmailWatchContract.ts";
import { GmailWatchError, gmailWatchFailure } from "../gmailWatchRead.ts";
import { targetState } from "./watchCheckCommit.ts";
import { checkGmailWatchThread } from "./watchGmail.ts";
import {
  GMAIL_WATCH_TEXTS,
  gmailBindingOf,
  gmailObservation,
  savedGmailState,
} from "./watchGmailState.ts";

const GROUPS_PER_TICK = 12;
const CONCURRENCY = 4;
/** One tick's reads together; each read is bounded on its own as well. */
const TICK_DEADLINE_MS = 120_000;
const MAX_BACKOFF_MS = 60 * 60_000;
/** An account cooldown when Gmail names no `Retry-After`. */
const COOLDOWN_FALLBACK_MS = 15 * 60_000;
/** The longest cooldown a `Retry-After` may set. */
const COOLDOWN_MAX_MS = 60 * 60_000;

/** Per account binding: until when no Gmail Watch read may be sent. */
const cooldowns = new Map<string, number>();

function accountKey(binding: GmailWatchBinding): string {
  return `${binding.mode}:${binding.digest}`;
}

/**
 * Until when reads for this account are held by a recent rate limit, or 0
 * when they aren't.
 */
export function gmailWatchCooldown(
  binding: GmailWatchBinding,
  now: number,
): number {
  const until = cooldowns.get(accountKey(binding));
  if (until === undefined) return 0;
  if (until > now) return until;
  cooldowns.delete(accountKey(binding));
  return 0;
}

/**
 * Note a rate limit or quota answer for this account: no Gmail Watch read
 * for it, check or delivery, leaves until the cooldown ends. Returns that
 * time, or undefined for any other failure.
 */
export function noteGmailWatchRateLimit(
  binding: GmailWatchBinding,
  error: unknown,
  now: number,
): number | undefined {
  if (!(error instanceof GmailWatchError) || error.code !== "rate_limited")
    return;
  const wait =
    error.retryAfterSeconds === undefined
      ? COOLDOWN_FALLBACK_MS
      : Math.min(COOLDOWN_MAX_MS, error.retryAfterSeconds * 1000);
  const until = Math.max(now + wait, now + WATCH_INTERVAL_MS);
  const key = accountKey(binding);
  cooldowns.set(key, Math.max(cooldowns.get(key) ?? 0, until));
  return cooldowns.get(key);
}

/** Tests only: forget every account cooldown. */
export function resetGmailWatchCooldowns(): void {
  cooldowns.clear();
}

/**
 * The row as stored now, if it is still exactly the one a check began
 * with: the same kind, revision, session, state, generation, definition
 * and progress, unexpired, whole (`savedGmailState`), owing nothing and
 * with a target session that still exists. An archived target counts.
 */
function unchanged(
  row: GmailThreadReplyWatchRecord,
  now: number,
): GmailThreadReplyWatchRecord | undefined {
  const latest = watchStore.get(row.id);
  if (
    !latest ||
    !isGmailWatch(latest) ||
    latest.revision !== row.revision ||
    latest.sessionId !== row.sessionId ||
    latest.state !== "active" ||
    latest.generation !== row.generation ||
    watchExpired(latest, now) ||
    !isDeepStrictEqual(latest.definition, row.definition) ||
    !isDeepStrictEqual(latest.progress, row.progress) ||
    hasPending(latest) ||
    "error" in savedGmailState(latest) ||
    targetState(latest.sessionId) === "missing"
  )
    return;
  return latest;
}

/**
 * Record a failed check without moving the cursor: the fixed reason, a
 * failure count and a backoff no shorter than the normal interval, doubled
 * per failure up to an hour, and never before an account cooldown ends.
 */
function failGmailCheck(
  row: GmailThreadReplyWatchRecord,
  error: unknown,
  now: number,
): void {
  const latest = unchanged(row, now);
  if (!latest) return;
  const failure =
    typeof error === "string" ? error : gmailWatchFailure(error).message;
  const failures = Math.min(7, (latest.progress.failures ?? 0) + 1);
  const backoff = Math.min(
    WATCH_INTERVAL_MS * 2 ** (failures - 1),
    MAX_BACKOFF_MS,
  );
  const cooling = gmailWatchCooldown(latest.definition.authority, now);
  const next: GmailThreadReplyWatchRecord = {
    ...latest,
    nextCheckAtMs: Math.max(now + backoff, cooling),
    progress: {
      ...latest.progress,
      failures,
      lastCheckedAtMs: now,
      checkError: failure,
    },
  };
  if ("error" in savedGmailState(next)) return;
  watchStore.save(latest, next);
}

/**
 * Commit one Watch's judgement of a proven read, synchronously: its next
 * cursor, and, when a message it had not seen qualifies, the owed match
 * with its private evidence, in one revision, then wake its session if it
 * is open. A seen ID never counts again; an overflow fails visibly and
 * keeps the old cursor.
 */
function saveGmailCheck(
  row: GmailThreadReplyWatchRecord,
  messages: readonly GmailWatchMessage[],
  now: number,
): void {
  const latest = unchanged(row, now);
  if (!latest) return;
  const state = savedGmailState(latest);
  if ("error" in state) return;
  const { definition } = latest;
  const observation = gmailObservation(
    state.cursor,
    messages,
    definition.frequency,
  );
  if (observation === "overflow") {
    failGmailCheck(latest, GMAIL_WATCH_TEXTS.overflow, now);
    return;
  }
  const {
    checkError: _error,
    failures: _failures,
    gmailOwed: _owed,
    ...progress
  } = latest.progress;
  const next: GmailThreadReplyWatchRecord = {
    ...latest,
    nextCheckAtMs: now + WATCH_INTERVAL_MS,
    progress: { ...progress, cursor: observation.cursor, lastCheckedAtMs: now },
  };
  const match = observation.match;
  if (match) {
    const id = randomUUID();
    const { threadId, senderEmail } = definition.source;
    next.progress.lastMatch = {
      id,
      count: match.count,
      matchedAtMs: now,
      gmailThread: { kind: "gmailThreadReply", threadId },
    };
    next.progress.delivery = { state: "pending", atMs: now };
    next.progress.gmailOwed = {
      batchId: id,
      matchedAtMs: now,
      count: match.count,
      ids: match.ids,
      threadId,
      ...(senderEmail === undefined ? {} : { senderEmail }),
      frequency: definition.frequency,
      binding: gmailBindingOf(definition.authority),
      sessionId: latest.sessionId,
    };
  }
  if ("error" in savedGmailState(next)) {
    failGmailCheck(latest, GMAIL_WATCH_TEXTS.progress, now);
    return;
  }
  if (
    watchStore.save(latest, next) &&
    match &&
    targetState(latest.sessionId) === "open"
  )
    wakeSessionDelivery(latest.sessionId);
}

/** Leave a damaged Watch as stored, checked again only after the longest backoff. */
function deferDamaged(row: WatchRecord, now: number): void {
  watchStore.save(row, { ...row, nextCheckAtMs: now + MAX_BACKOFF_MS });
}

function groupKey(row: GmailThreadReplyWatchRecord): string {
  const { authority, source } = row.definition;
  return JSON.stringify([
    authority.mode,
    authority.digest,
    source.threadId,
    source.senderEmail ?? "",
  ]);
}

/**
 * Check due Gmail Watches: at most {@link GROUPS_PER_TICK} groups, oldest
 * due first, {@link CONCURRENCY} at a time, under one tick deadline. The
 * caller keeps ticks from overlapping.
 */
export async function checkGmailWatches(
  due: readonly GmailThreadReplyWatchRecord[],
  signal: AbortSignal,
  now: () => number,
): Promise<void> {
  const tickAt = now();
  if (signal.aborted) return;
  const groups = new Map<string, GmailThreadReplyWatchRecord[]>();
  for (const row of due) {
    if (watchExpired(row, tickAt)) continue;
    // A Watch whose saved state isn't exactly what its kind writes is never
    // read for or grouped, and nothing is written into it.
    if ("error" in savedGmailState(row)) {
      deferDamaged(row, tickAt);
      continue;
    }
    if (targetState(row.sessionId) === "missing") continue;
    // Held: stays due, unsent, until the account's cooldown ends.
    if (gmailWatchCooldown(row.definition.authority, tickAt) > 0) continue;
    const key = groupKey(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else if (groups.size < GROUPS_PER_TICK) groups.set(key, [row]);
  }
  if (!groups.size) return;
  const deadline = AbortSignal.timeout(TICK_DEADLINE_MS);
  const bounded = AbortSignal.any([signal, deadline]);
  const pending = groups.values();
  const workers = await Promise.allSettled(
    Array.from({ length: CONCURRENCY }, async () => {
      for (const rows of pending) {
        if (bounded.aborted) return;
        await checkGroup(rows, bounded, now);
      }
    }),
  );
  if (workers.some((worker) => worker.status === "rejected"))
    throw new Error("At least one Gmail Watch polling worker failed.");
}

/**
 * One read for one group, then each Watch's own commit or failure. The
 * read leaves, and each of its gates passes, only while some Watch of the
 * group is still wanted and its account isn't cooling down.
 */
async function checkGroup(
  rows: readonly GmailThreadReplyWatchRecord[],
  signal: AbortSignal,
  now: () => number,
): Promise<void> {
  const head = rows[0]!;
  const { authority, source } = head.definition;
  const binding = gmailBindingOf(authority);
  const wanted = () =>
    rows.filter((row) => unchanged(row, now()) !== undefined);
  const demand = () =>
    !signal.aborted &&
    gmailWatchCooldown(binding, now()) === 0 &&
    wanted().length > 0;
  if (!demand()) return;
  let check: Awaited<ReturnType<typeof checkGmailWatchThread>>;
  try {
    check = await checkGmailWatchThread({
      expected: binding,
      thread: {
        threadId: source.threadId,
        ...(source.senderEmail === undefined
          ? {}
          : { sender: source.senderEmail }),
      },
      signal,
      demand,
    });
  } catch (error) {
    const at = now();
    const failure = gmailWatchFailure(error);
    noteGmailWatchRateLimit(binding, failure, at);
    // Unsent or stopped: nothing about these Watches was learned. A busy
    // client leaves them due for the next tick.
    if (
      signal.aborted ||
      failure.code === "cancelled" ||
      failure.code === "busy"
    )
      return;
    for (const row of rows) failGmailCheck(row, failure, at);
    return;
  }
  // Synchronous from here to every commit.
  const at = now();
  if (
    !check.isCurrent() ||
    !sameGmailWatchBinding(check.binding, binding) ||
    check.threadId !== source.threadId ||
    check.sender !== source.senderEmail
  ) {
    // Authority lost in the read: retry on schedule, never rebaseline.
    for (const row of rows)
      failGmailCheck(row, new GmailWatchError("identity_changed"), at);
    return;
  }
  for (const row of rows) saveGmailCheck(row, check.messages, at);
}
