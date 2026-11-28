/**
 * Which hop produced each answer git saw on a push (F042, D37): `edge` for
 * the edge's own refusal, `fake` for GitHub's (the fake upstream's) answer
 * the edge forwarded, `relay` for the relay's local one.
 *
 * The edge stamps every answer it writes with its status (`answer`), after
 * `upstream-head` when it forwards GitHub's. Each status git saw, in order,
 * takes the earliest unclaimed edge answer with that status; one no edge
 * answer accounts for never crossed the edge, so the relay wrote it.
 * Statuses and stamp names only: no request or answer text.
 */
export type PushAnswerOrigin = "edge" | "fake" | "relay";

interface AnswerStamp {
  conn: number;
  name: string;
  at: number;
  status?: number;
}

export function pushAnswerOrigins(
  statuses: readonly number[],
  stamps: readonly AnswerStamp[],
): PushAnswerOrigin[] {
  const pool = stamps
    .filter((one) => one.name === "answer" && one.status !== undefined)
    .sort((a, b) => a.at - b.at)
    .map((answer) => ({
      status: answer.status!,
      origin: stamps.some(
        (one) =>
          one.conn === answer.conn &&
          one.name === "upstream-head" &&
          one.at <= answer.at,
      )
        ? ("fake" as const)
        : ("edge" as const),
      claimed: false,
    }));
  return statuses.map((status) => {
    const answer = pool.find((one) => !one.claimed && one.status === status);
    if (!answer) return "relay";
    answer.claimed = true;
    return answer.origin;
  });
}
