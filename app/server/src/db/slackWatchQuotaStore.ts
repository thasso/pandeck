import { getDb } from "./index.ts";

type Lane = "poll" | "delivery";
interface QuotaRow {
  cooldown_until_ms: number;
  paced_until_ms: number;
  poll_after_ms: number;
  delivery_after_ms: number;
}

/** Only validated authority IDs and short-lived dispatch times belong here. */
export const slackWatchQuotaStore = {
  dispatchStatus(
    key: string,
    now: number,
    lane?: Lane,
  ): {
    blockedUntil: number;
    paced: boolean;
    cooldownUntil: number;
    pollAfter: number;
    deliveryAfter: number;
  } {
    const row = getDb()
      .prepare("SELECT * FROM slack_watch_quota WHERE authority_key = ?")
      .get(key) as QuotaRow | undefined;
    const paced = (row?.paced_until_ms ?? 0) > now;
    const cooldownUntil = row?.cooldown_until_ms ?? 0;
    const pollAfter = paced ? row!.poll_after_ms : 0;
    const deliveryAfter = paced ? row!.delivery_after_ms : 0;
    const slot =
      lane === "poll" ? pollAfter : lane === "delivery" ? deliveryAfter : 0;
    return {
      blockedUntil: Math.max(cooldownUntil, slot),
      paced,
      cooldownUntil,
      pollAfter,
      deliveryAfter,
    };
  },
  limit(key: string, until: number, pacedUntil: number): number {
    const row = getDb()
      .prepare(
        `INSERT INTO slack_watch_quota (authority_key, cooldown_until_ms, paced_until_ms)
        VALUES (?, ?, ?)
        ON CONFLICT(authority_key) DO UPDATE SET
          cooldown_until_ms = max(cooldown_until_ms, excluded.cooldown_until_ms),
          paced_until_ms = max(paced_until_ms, excluded.paced_until_ms)
        RETURNING cooldown_until_ms`,
      )
      .get(key, until, pacedUntil) as Pick<QuotaRow, "cooldown_until_ms">;
    return row.cooldown_until_ms;
  },
  pace(key: string, lane: Lane, now: number, after: number): void {
    const column = lane === "poll" ? "poll_after_ms" : "delivery_after_ms";
    getDb()
      .prepare(
        `UPDATE slack_watch_quota SET ${column} = max(${column}, ?)
        WHERE authority_key = ? AND paced_until_ms > ?`,
      )
      .run(after, key, now);
  },
  purge(now: number): void {
    getDb()
      .prepare(
        "DELETE FROM slack_watch_quota WHERE cooldown_until_ms <= ? AND paced_until_ms <= ?",
      )
      .run(now, now);
  },
};
