import { slackWatchQuotaStore } from "../db/slackWatchQuotaStore.ts";
import { WATCH_INTERVAL_MS } from "../db/watchStore.ts";
import type { SlackWatchBinding } from "../slackWatchContract.ts";
import { SlackWatchError } from "../slackWatchRead.ts";

type Lane = "poll" | "delivery";
const PACE_FOR_MS = 60 * 60_000;

export function slackWatchAuthorityKey(binding: SlackWatchBinding): string {
  return JSON.stringify([binding.teamId, binding.userId, binding.source]);
}

export function slackWatchCooldown(
  binding: SlackWatchBinding,
  now: number,
  lane?: Lane,
): number {
  return slackWatchQuotaStore.dispatchStatus(
    slackWatchAuthorityKey(binding),
    now,
    lane,
  ).blockedUntil;
}

/** An open slot can still belong to an authority using restricted pacing. */
export function slackWatchPollStatus(authorityKey: string, now: number) {
  return slackWatchQuotaStore.dispatchStatus(authorityKey, now, "poll");
}

export class SlackWatchCooldown extends SlackWatchError {
  constructor(
    readonly until: number,
    readonly dispatched = false,
    retryAfterSeconds?: number,
  ) {
    super("rate_limited", retryAfterSeconds);
  }
}

export function noteSlackWatchLimit(
  binding: SlackWatchBinding,
  error: SlackWatchError,
  now: number,
): SlackWatchCooldown {
  const seconds = error.retryAfterSeconds ?? 300;
  const key = slackWatchAuthorityKey(binding);
  slackWatchQuotaStore.purge(now);
  const until = now + seconds * 1000;
  return new SlackWatchCooldown(
    slackWatchQuotaStore.limit(key, until, until + PACE_FOR_MS),
    true,
    error.retryAfterSeconds,
  );
}

/** Space successful starts and attempts that used a reopening. These clocks
 * also identify the last lane to use an opening across a restart. */
export function paceSlackWatchLane(
  binding: SlackWatchBinding,
  lane: Lane,
  now: number,
): void {
  slackWatchQuotaStore.pace(
    slackWatchAuthorityKey(binding),
    lane,
    now,
    now + WATCH_INTERVAL_MS,
  );
}
