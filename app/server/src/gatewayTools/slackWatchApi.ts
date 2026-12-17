import { deadlineSignal, raceAbort } from "../httpRetry.ts";
import {
  isSlackWatchRequest,
  sameSlackWatchBinding,
  SLACK_WATCH_TOOL,
  type SlackWatchAnswer,
  type SlackWatchBinding,
  type SlackWatchRequest,
} from "../slackWatchContract.ts";
import {
  readSlackWatch,
  SlackWatchError,
  slackWatchFailure,
} from "../slackWatchRead.ts";
import { decodeSlackAccessView } from "./slack.ts";
import type { ToolCaller } from "./host.ts";

type SlackWatchCaller = Pick<
  ToolCaller,
  "clientId" | "signal" | "onSettled" | "exposed"
> & {
  /** The calling registry user's selected Slack record, not a requester argument. */
  pastedToken: boolean;
  credential(signal: AbortSignal): ReturnType<ToolCaller["credential"]>;
};

export function createSlackWatchApi(
  log: (line: string) => void,
  deadlineMs = 15_000,
) {
  const active = new Map<string, number>();
  return async (
    request: SlackWatchRequest,
    caller: SlackWatchCaller,
  ): Promise<SlackWatchAnswer> => {
    if (!isSlackWatchRequest(request)) return { ok: false, code: "invalid" };
    if (!caller.exposed(SLACK_WATCH_TOOL))
      return { ok: false, code: "not_allowed" };
    const count = active.get(caller.clientId) ?? 0;
    if (count >= 4) return { ok: false, code: "busy" };
    active.set(caller.clientId, count + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const left = (active.get(caller.clientId) ?? 1) - 1;
      if (left) active.set(caller.clientId, left);
      else active.delete(caller.clientId);
    };
    caller.onSettled?.(release);
    const signal = deadlineSignal(deadlineMs, caller.signal);
    const started = Date.now();
    const check = () => {
      signal.throwIfAborted();
      if (!caller.exposed(SLACK_WATCH_TOOL))
        throw new SlackWatchError("not_allowed");
    };
    const credential = async () => {
      check();
      const outcome = await raceAbort(caller.credential(signal), signal);
      check();
      if (!outcome.ok)
        throw new SlackWatchError(
          "absent" in outcome
            ? "not_connected"
            : "rejected" in outcome
              ? "rejected"
              : "unavailable",
        );
      const view = decodeSlackAccessView(outcome.credential);
      if (!view || caller.pastedToken !== (view.expiresAt === undefined))
        throw new SlackWatchError("rejected");
      const binding: SlackWatchBinding = {
        teamId: view.teamId,
        userId: view.userId,
        source: caller.pastedToken ? "gateway-token" : "gateway-oauth",
      };
      return { binding, token: view.accessToken };
    };
    let answer: SlackWatchAnswer;
    try {
      const { binding, token } = await credential();
      check();
      const result = await raceAbort(
        readSlackWatch(request, binding, token, signal),
        signal,
      );
      if (request.kind !== "identity") {
        // A replacement while Slack answered cannot contribute to this result.
        const live = await credential();
        if (
          live.token !== token ||
          !sameSlackWatchBinding(live.binding, binding)
        )
          throw new SlackWatchError("identity_changed");
      }
      check();
      answer = { ok: true, result };
    } catch (error) {
      const failure = caller.signal?.aborted
        ? new SlackWatchError("cancelled")
        : signal.aborted
          ? new SlackWatchError("timeout")
          : slackWatchFailure(error);
      answer = {
        ok: false,
        code: failure.code,
        ...(failure.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: failure.retryAfterSeconds }
          : {}),
      };
    } finally {
      if (!caller.onSettled) release();
    }
    log(
      `slack.watch: ${request.kind} ${answer.ok ? 200 : answer.code} ${Date.now() - started}ms`,
    );
    return answer;
  };
}
