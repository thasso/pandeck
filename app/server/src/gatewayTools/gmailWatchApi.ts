import { gatewayUiGoogleAreas } from "@assistant/shared/gatewayUi";
import { deadlineSignal, raceAbort } from "../httpRetry.ts";
import {
  GMAIL_WATCH_TOOL,
  isGmailWatchAnswer,
  isGmailWatchRequest,
  sameGmailWatchBinding,
  type GmailWatchAnswer,
  type GmailWatchRequest,
  type GmailWatchResult,
} from "../gmailWatchContract.ts";
import {
  gatewayGmailWatchBinding,
  GmailWatchError,
  gmailWatchFailure,
  readGmailWatchThread,
} from "../gmailWatchRead.ts";
import { decodeGoogleAccessView } from "./google.ts";
import type { ToolCaller } from "./host.ts";

type GmailWatchCaller = Pick<
  ToolCaller,
  "clientId" | "signal" | "onSettled" | "exposed"
> & {
  /** The calling registry user's Google record, not a requester argument. */
  credential(signal: AbortSignal): ReturnType<ToolCaller["credential"]>;
};

/**
 * `gmail.watch` (1.24): identity, or one exact thread's metadata, as the
 * calling registry user under their Pandeck `google_gmail_read` exposure.
 * No tool, `/mcp` route or listing; never throws.
 */
export function createGmailWatchApi(
  log: (line: string) => void,
  deadlineMs = 15_000,
  now: () => number = Date.now,
) {
  const active = new Map<string, number>();
  return async (
    request: GmailWatchRequest,
    caller: GmailWatchCaller,
  ): Promise<GmailWatchAnswer> => {
    if (!isGmailWatchRequest(request)) return { ok: false, code: "invalid" };
    if (!caller.exposed(GMAIL_WATCH_TOOL))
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
    const started = now();
    const check = () => {
      signal.throwIfAborted();
      if (!caller.exposed(GMAIL_WATCH_TOOL))
        throw new GmailWatchError("not_allowed");
    };
    const credential = async (after = false) => {
      check();
      const outcome = await raceAbort(caller.credential(signal), signal);
      check();
      if (!outcome.ok)
        throw new GmailWatchError(
          "absent" in outcome
            ? "not_connected"
            : "rejected" in outcome
              ? "rejected"
              : "unavailable",
        );
      const view = decodeGoogleAccessView(outcome.credential);
      if (!view) throw new GmailWatchError("rejected");
      if (view.expiresAt <= now())
        throw new GmailWatchError(after ? "identity_changed" : "rejected");
      if (!gatewayUiGoogleAreas(view.scope).includes("gmail"))
        throw new GmailWatchError("scope");
      return {
        binding: gatewayGmailWatchBinding(view.subject),
        token: view.accessToken,
      };
    };
    let answer: GmailWatchAnswer;
    try {
      const { binding, token } = await credential();
      let result: GmailWatchResult;
      if (request.kind === "identity") result = { kind: "identity", binding };
      else {
        // Compare before any thread access; the caller's pin never selects a credential.
        if (!sameGmailWatchBinding(binding, request.binding))
          throw new GmailWatchError("identity_changed");
        check();
        result = await raceAbort(
          readGmailWatchThread(request, binding, token, signal),
          signal,
        );
        // A replacement, expiry or lost grant while Gmail answered cannot contribute.
        const live = await credential(true);
        if (
          live.token !== token ||
          !sameGmailWatchBinding(live.binding, binding)
        )
          throw new GmailWatchError("identity_changed");
      }
      check();
      answer = { ok: true, result };
      if (!isGmailWatchAnswer(answer))
        throw new GmailWatchError("invalid_answer");
    } catch (error) {
      const failure = caller.signal?.aborted
        ? new GmailWatchError("cancelled")
        : signal.aborted
          ? new GmailWatchError("timeout")
          : gmailWatchFailure(error);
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
      `gmail.watch: ${request.kind} ${answer.ok ? 200 : answer.code} ${now() - started}ms`,
    );
    return answer;
  };
}
