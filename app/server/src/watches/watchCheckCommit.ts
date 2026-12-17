import { randomUUID } from "node:crypto";
import type { WatchEventRefs } from "@assistant/shared/watches";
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

export function targetState(
  sessionId: string,
): "open" | "archived" | "missing" {
  const row = sessionStore.get(sessionId);
  if (!row || row.scope !== "user") return "missing";
  return row.archivedAt === undefined ? "open" : "archived";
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

export function stillCurrent(row: WatchRecord, now: number): boolean {
  return (
    !watchExpired(row, now) && watchStore.get(row.id)?.revision === row.revision
  );
}

/** Commit the proven watermark with its pending batch in one Watch revision. */
export function saveWatchCheck(
  row: WatchRecord,
  cursor: WatchCursor,
  now: number,
  match?: WatchEventRefs & { count: number },
  slackRetryThrough?: string,
): void {
  if (watchExpired(row, now) || targetState(row.sessionId) === "missing")
    return;
  const {
    checkError: _error,
    failures: _failures,
    scanIndependently: _isolated,
    slackRetryThrough: _slackBound,
    slackDeliveryUsedAtMs: _lastUse,
    ...progress
  } = row.progress;
  const next: WatchRecord = {
    ...row,
    nextCheckAtMs: now + WATCH_INTERVAL_MS,
    progress: {
      ...progress,
      cursor,
      lastCheckedAtMs: now,
      ...(slackRetryThrough ? { slackRetryThrough } : {}),
    },
  };
  if (match) {
    next.progress.lastMatch = { ...match, id: randomUUID(), matchedAtMs: now };
    next.progress.delivery = { state: "pending", atMs: now };
  }
  if (
    watchStore.save(row, next) &&
    match &&
    targetState(row.sessionId) === "open"
  )
    wakeSessionDelivery(row.sessionId);
}
