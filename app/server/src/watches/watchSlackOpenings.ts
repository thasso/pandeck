import { slackWatchQuotaStore } from "../db/slackWatchQuotaStore.ts";
import {
  isSlackWatch,
  WATCH_INTERVAL_MS,
  watchExpired,
  watchStore,
  type SlackWatchRecord,
  type WatchRecord,
} from "../db/watchStore.ts";
import { offerSessionDelivery, wakeSessionDelivery } from "../deliveryWake.ts";
import {
  compareSlackWatchTs,
  slackWatchTsAtMs,
} from "../slackWatchContract.ts";
import { SlackWatchError } from "../slackWatchRead.ts";
import { eligibleWatch } from "./watchCheckCommit.ts";
import { slackWatchAuthorityKey } from "./watchSlackBackoff.ts";

type Lane = "poll" | "delivery";
type Status = ReturnType<typeof slackWatchQuotaStore.dispatchStatus>;

interface Offer {
  opening: string;
  expires: number;
  settled: boolean;
}

interface DeliveryOffer extends Offer {
  tried: Set<string>;
  triedSessions: Set<string>;
  target?: string;
  /** Changing the offered batch cannot extend the poll lane's wait. */
  pollYieldUntil: number;
}

interface DeliveryAttempt {
  inFlight: boolean;
  entered: boolean;
}

// Fallback delivery must still order batches without reserving the poll lane's
// own first refusal. Keep the lanes' offers separate, on the same quota clock.
const polls = new Map<string, Offer>();
const deliveries = new Map<string, DeliveryOffer>();
// Session offers rotate independently of quota openings. Insertion order is
// least recently offered first. The clock prunes sessions with no eligible debt.
const deliveryAttempts = new Map<string, Map<string, DeliveryAttempt>>();
const reading = new Set<string>();

const preferred = ({ pollAfter, deliveryAfter }: Status): Lane =>
  deliveryAfter > pollAfter ? "poll" : "delivery";

const opening = ({ cooldownUntil, pollAfter, deliveryAfter }: Status) =>
  `${cooldownUntil}/${pollAfter}/${deliveryAfter}`;

function currentOffer<T extends Offer>(
  offers: Map<string, T>,
  key: string,
  status: Status,
): T | undefined {
  const offer = offers.get(key);
  return offer?.opening === opening(status) ? offer : undefined;
}

function makeOffer(status: Status, now: number): Offer {
  return {
    opening: opening(status),
    expires: now + WATCH_INTERVAL_MS,
    settled: false,
  };
}

function reserved(offer: Offer | undefined, now: number): boolean {
  return offer !== undefined && !offer.settled && now < offer.expires;
}

function deliveryBatch(row: WatchRecord): string | undefined {
  return row.progress.delivery?.state === "pending"
    ? row.progress.lastMatch?.id
    : undefined;
}

function planDelivery(
  key: string,
  status: Status,
  rows: SlackWatchRecord[],
  now: number,
): string | undefined {
  if (
    !status.paced ||
    status.blockedUntil > now ||
    reading.has(key) ||
    pollHasPriority(key, status, now)
  )
    return;
  const prior = currentOffer(deliveries, key, status);
  const offer =
    prior && now < prior.expires
      ? prior
      : {
          ...makeOffer(status, now),
          tried: new Set<string>(),
          triedSessions: new Set<string>(),
          pollYieldUntil: prior?.pollYieldUntil ?? now + WATCH_INTERVAL_MS,
        };
  if (offer.target) return;
  const age = (row: SlackWatchRecord) =>
    Math.max(
      row.progress.lastMatch!.matchedAtMs,
      (row.progress.slackDeliveryUsedAtMs ?? -1) + 1,
    );
  const attempts =
    deliveryAttempts.get(key) ?? new Map<string, DeliveryAttempt>();
  const order = new Map([...attempts.keys()].map((id, i) => [id, i]));
  const rank = (row: SlackWatchRecord) => order.get(row.sessionId) ?? -1;
  // Use real read age within the ordinary batch order. A session that didn't
  // reach its offer goes behind other sessions, without charging any of its
  // batches. Retry those sessions in offer order even if the quota clock moved.
  const next = rows
    .sort((a, b) => rank(a) - rank(b) || age(a) - age(b))
    .find((row) => {
      const batch = deliveryBatch(row);
      return (
        batch &&
        !offer.tried.has(batch) &&
        !offer.triedSessions.has(row.sessionId) &&
        !attempts.get(row.sessionId)?.inFlight
      );
    });
  if (!next) {
    if (deliveries.get(key) === offer) offer.settled = true;
    return;
  }
  const batch = deliveryBatch(next)!;
  const { sessionId } = next;
  const attempt: DeliveryAttempt = { inFlight: true, entered: false };
  attempts.delete(sessionId);
  attempts.set(sessionId, attempt);
  deliveryAttempts.set(key, attempts);
  deliveries.set(key, offer);
  offer.tried.add(batch);
  offer.triedSessions.add(sessionId);
  offer.target = batch;
  offer.settled = false;
  const done = () => {
    attempt.inFlight = false;
    if (attempt.entered) {
      offer.triedSessions.delete(sessionId);
      if (attempts.get(sessionId) === attempt) attempts.delete(sessionId);
    }
    delete offer.target;
    offer.settled = true;
  };
  void offerSessionDelivery(sessionId).then(done, done);
  return sessionId;
}

export function offerWatchDeliveries(
  owed: readonly WatchRecord[],
  now: number,
): void {
  for (const offers of [polls, deliveries]) {
    for (const key of offers.keys()) {
      const status = slackWatchQuotaStore.dispatchStatus(key, now);
      if (!status.paced || !currentOffer(offers, key, status))
        offers.delete(key);
    }
  }
  const candidates = new Map<string, SlackWatchRecord[]>();
  for (const row of owed) {
    if (!isSlackWatch(row) || !deliveryBatch(row)) continue;
    const key = slackWatchAuthorityKey(row.definition.authority);
    const rows = candidates.get(key) ?? [];
    rows.push(row);
    candidates.set(key, rows);
  }
  for (const [key, attempts] of deliveryAttempts) {
    const sessions = new Set(candidates.get(key)?.map((row) => row.sessionId));
    for (const id of attempts.keys())
      if (!sessions.has(id)) attempts.delete(id);
    if (!attempts.size || !slackWatchQuotaStore.dispatchStatus(key, now).paced)
      deliveryAttempts.delete(key);
  }
  const woken = new Set<string>();
  for (const [key, rows] of candidates) {
    const status = slackWatchQuotaStore.dispatchStatus(key, now, "delivery");
    const sessionId = planDelivery(key, status, rows, now);
    if (sessionId) woken.add(sessionId);
  }
  for (const id of new Set(owed.map((row) => row.sessionId)))
    if (!woken.has(id)) wakeSessionDelivery(id);
}

export function readySlackPoll(row: SlackWatchRecord, now: number): boolean {
  return (
    !watchExpired(row, now) &&
    compareSlackWatchTs(row.progress.cursor.ts, slackWatchTsAtMs(now)) < 0
  );
}

function pollHasPriority(key: string, status: Status, now: number): boolean {
  if (preferred(status) !== "poll" || status.pollAfter > now) return false;
  const offer = currentOffer(polls, key, status);
  if (offer) return reserved(offer, now);
  // An idle-edge wake can reach the lane before the poll clock. Protect the
  // due poll even if its identity lookup has not begun.
  if (
    !watchStore
      .due(now)
      .some(
        (row) =>
          isSlackWatch(row) &&
          readySlackPoll(row, now) &&
          slackWatchAuthorityKey(row.definition.authority) === key,
      )
  )
    return false;
  polls.set(key, makeOffer(status, now));
  return true;
}

export function yieldsSlackOpening(
  key: string,
  lane: Lane,
  now: number,
): boolean {
  const status = slackWatchQuotaStore.dispatchStatus(key, now);
  if (!status.paced) return false;
  if (reading.has(key)) return true;
  if (lane === "delivery") return pollHasPriority(key, status, now);
  const offer = currentOffer(deliveries, key, status);
  return (
    preferred(status) === "delivery" &&
    status.deliveryAfter <= now &&
    offer !== undefined &&
    now < offer.pollYieldUntil &&
    reserved(offer, now)
  );
}

/** A Resume or idle edge can initiate the same batch offer as the Watch clock. */
export function yieldsSlackDelivery(
  row: SlackWatchRecord,
  now: number,
): boolean {
  const key = slackWatchAuthorityKey(row.definition.authority);
  const status = slackWatchQuotaStore.dispatchStatus(key, now, "delivery");
  if (!status.paced || status.blockedUntil > now) return false;
  if (reading.has(key) || pollHasPriority(key, status, now)) return true;
  let offer = currentOffer(deliveries, key, status);
  if (!offer?.target || now >= offer.expires) {
    planDelivery(
      key,
      status,
      watchStore
        .all()
        .filter(
          (candidate): candidate is SlackWatchRecord =>
            isSlackWatch(candidate) &&
            slackWatchAuthorityKey(candidate.definition.authority) === key &&
            !!deliveryBatch(candidate) &&
            eligibleWatch(candidate, now),
        ),
      now,
    );
    offer = currentOffer(deliveries, key, status);
  }
  const yields = reserved(offer, now) && offer?.target !== deliveryBatch(row);
  const attempts = deliveryAttempts.get(key);
  const attempt = attempts?.get(row.sessionId);
  // The actual Watch lane can undo a prior decline after Resume or an idle
  // edge. It cannot take a reserved batch's place in the current offer.
  if (attempt?.inFlight) {
    if (!yields) attempt.entered = true;
  } else if (attempt) {
    attempts?.delete(row.sessionId);
    offer?.triedSessions.delete(row.sessionId);
  }
  return yields;
}

export function startSlackPollOffer(
  key: string,
  now: number,
): (() => void) | undefined {
  const status = slackWatchQuotaStore.dispatchStatus(key, now, "poll");
  if (
    !status.paced ||
    status.blockedUntil > now ||
    preferred(status) !== "poll"
  )
    return;
  const offer = currentOffer(polls, key, status) ?? makeOffer(status, now);
  polls.set(key, offer);
  return () => {
    offer.settled = true;
  };
}

export class SlackWatchYield extends SlackWatchError {
  constructor() {
    super("busy");
  }
}

/** Gate first resource calls, not identity, continuations or approval roots. */
export function claimSlackOpening(key: string, lane: Lane, now: number) {
  if (yieldsSlackOpening(key, lane, now)) throw new SlackWatchYield();
  const status = slackWatchQuotaStore.dispatchStatus(key, now);
  if (!status.paced) return;
  const lastReadAt =
    Math.max(status.pollAfter, status.deliveryAfter) - WATCH_INTERVAL_MS;
  reading.add(key);
  return {
    // A provider refusal when the cooldown actually reopened must still pass
    // first refusal to the other lane. A premature guess after a successful
    // read must not: that would hand every reopening back to the last winner.
    reopened: status.cooldownUntil > 0 && status.cooldownUntil > lastReadAt,
    release: () => {
      reading.delete(key);
    },
  };
}
