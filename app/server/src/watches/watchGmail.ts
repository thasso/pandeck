/**
 * Server-only, read-only Gmail connection for a thread Watch. Every
 * operation proves the account again: locally the refresh grant and Gmail's
 * own profile under the same bearer as the thread read, in client mode the
 * gateway's vault subject. A cached address or a returned token is never
 * proof. Results carry a synchronous `isCurrent` for the caller's commit.
 */
import {
  GoogleTokenError,
  ensureGoogleAccessToken,
  getGoogleSettings,
  googleWatchGmailGranted,
  googleWatchLocalCredential,
  googleWatchSettingsGeneration,
} from "../googleSettings.ts";
import { deadlineSignal, raceAbort } from "../httpRetry.ts";
import {
  GMAIL_WATCH_TOOL,
  gmailWatchAnswerCorresponds,
  isGmailWatchAnswer,
  isGmailWatchBinding,
  isGmailWatchRequest,
  sameGmailWatchBinding,
  type GmailWatchBinding,
  type GmailWatchMessage,
  type GmailWatchRequest,
  type GmailWatchResult,
  type GmailWatchThread,
} from "../gmailWatchContract.ts";
import {
  GmailWatchError,
  gmailWatchFailure,
  localGmailWatchBinding,
  readGmailWatchProfile,
  readGmailWatchThread,
} from "../gmailWatchRead.ts";
import { remoteIntegrationPort } from "../remoteIntegrations.ts";
import { remoteToolDispatchable } from "../remoteTools.ts";
import { gmailWatchPort } from "./gmailWatchPort.ts";

/** One operation, local refresh, identity and metadata included. */
const OPERATION_MS = 60_000;
const MAX_ACTIVE = 4;
let active = 0;

export interface GmailWatchAuthority {
  readonly binding: Readonly<GmailWatchBinding>;
  /** Same settings generation, mode, grant or peer and listing, not aborted. */
  isCurrent(): boolean;
}

export interface GmailWatchThreadCheck extends GmailWatchAuthority {
  readonly threadId: string;
  readonly sender?: string;
  /** Every visible message ID once, excluded and nonmatching ones included. */
  readonly messages: readonly Readonly<GmailWatchMessage>[];
}

interface Options {
  signal?: AbortSignal;
  /** Whether any caller still wants this answer; checked at every gate. */
  demand?: () => boolean;
}

type Gate = () => void;

/** An invalidated authority stays invalid, even if the original returns. */
function authority(
  signal: AbortSignal | undefined,
  same: () => boolean,
): { current: () => boolean; invalidate: () => void } {
  let stale = false;
  return {
    current: () => {
      if (!stale) stale = !!signal?.aborted || !same();
      return !stale;
    },
    invalidate: () => {
      stale = true;
    },
  };
}

/**
 * `current` is the authority a completed result keeps; `fresh` is checked
 * only while the operation runs, e.g. that its bearer is still the live one.
 */
async function operate<T>(
  { signal, demand }: Options,
  current: () => boolean,
  fn: (bounded: AbortSignal, gate: Gate) => Promise<T>,
  fresh: () => boolean = () => true,
): Promise<T> {
  if (signal?.aborted || (demand && !demand()))
    throw new GmailWatchError("cancelled");
  if (active >= MAX_ACTIVE) throw new GmailWatchError("busy");
  active++;
  const bounded = deadlineSignal(OPERATION_MS, signal);
  const gate = () => {
    bounded.throwIfAborted();
    if (demand && !demand()) throw new GmailWatchError("cancelled");
    if (!current()) throw new GmailWatchError("identity_changed");
    if (!fresh()) throw new GmailWatchError("unavailable");
  };
  try {
    gate();
    const result = await raceAbort(fn(bounded, gate), bounded);
    gate();
    return result;
  } catch (error) {
    throw signal?.aborted
      ? new GmailWatchError("cancelled")
      : bounded.aborted
        ? new GmailWatchError("timeout")
        : gmailWatchFailure(error);
  } finally {
    active--;
  }
}

function threadRequest(
  binding: GmailWatchBinding,
  thread: GmailWatchThread,
): Extract<GmailWatchRequest, { kind: "thread" }> {
  const request = {
    kind: "thread" as const,
    binding: { ...binding },
    threadId: thread.threadId,
    ...(thread.sender === undefined ? {} : { sender: thread.sender }),
  };
  if (!isGmailWatchRequest(request)) throw new GmailWatchError("invalid");
  return request;
}

function tokenFailure(error: unknown): GmailWatchError {
  if (!(error instanceof GoogleTokenError))
    return new GmailWatchError("unavailable");
  if (error.status === undefined) return new GmailWatchError("invalid_answer");
  if (error.status === 400 || error.status === 401)
    return new GmailWatchError("rejected");
  if (error.status === 429) return new GmailWatchError("rate_limited");
  return new GmailWatchError("unavailable");
}

type Run = (
  expected: GmailWatchBinding | undefined,
  thread: GmailWatchThread | undefined,
  options: Options,
) => Promise<{
  binding: GmailWatchBinding;
  current: () => boolean;
  result?: Extract<GmailWatchResult, { kind: "thread" }>;
}>;

const runLocal: Run = async (expected, thread, options) => {
  const config = googleWatchLocalCredential();
  if (!config) throw new GmailWatchError("not_connected");
  if (expected && expected.mode !== "local")
    throw new GmailWatchError("identity_changed");
  if (!googleWatchGmailGranted(config.grantedScopes))
    throw new GmailWatchError("scope");
  const generation = googleWatchSettingsGeneration();
  const { current, invalidate } = authority(options.signal, () => {
    const live = googleWatchLocalCredential();
    return (
      googleWatchSettingsGeneration() === generation &&
      live?.refreshToken === config.refreshToken &&
      live.clientId === config.clientId &&
      googleWatchGmailGranted(live.grantedScopes)
    );
  });
  // The bearer this operation sends must stay the live one, unexpired, at
  // every dispatch and at acceptance. A completed result does not depend on
  // it: an ordinary later refresh or expiry leaves the proof current.
  let bearer: { token: string; expiresAt: number } | undefined;
  const fresh = () => {
    if (!bearer) return true;
    const live = googleWatchLocalCredential();
    return (
      live?.accessToken === bearer.token &&
      live.accessTokenExpiresAt === bearer.expiresAt &&
      bearer.expiresAt > Date.now()
    );
  };
  const work = async (bounded: AbortSignal, gate: Gate) => {
    let token: string;
    // A copy: the refresh writes only under the same grant.
    const working = { ...config, grantedScopes: [...config.grantedScopes] };
    try {
      token = await ensureGoogleAccessToken(working, bounded);
    } catch (error) {
      bounded.throwIfAborted();
      throw tokenFailure(error);
    }
    bearer = { token, expiresAt: working.accessTokenExpiresAt };
    // The same grant's refresh answer can narrow it.
    if (!googleWatchGmailGranted(working.grantedScopes)) {
      invalidate();
      throw new GmailWatchError("scope");
    }
    // A refresh displaced by a grant change answers the old grant's token,
    // and an already expired answer is never sent.
    gate();
    const email = await readGmailWatchProfile(token, bounded);
    gate();
    const binding = localGmailWatchBinding({
      clientId: config.clientId,
      refreshToken: config.refreshToken,
      email,
    });
    if (expected && !sameGmailWatchBinding(binding, expected)) {
      invalidate();
      throw new GmailWatchError("identity_changed");
    }
    if (!thread) return { binding, current };
    const request = threadRequest(binding, thread);
    gate();
    const result = await readGmailWatchThread(request, binding, token, bounded);
    return { binding, current, result };
  };
  return operate(options, current, work, fresh);
};

const runGateway: Run = async (expected, thread, options) => {
  const integration = remoteIntegrationPort();
  if (expected && expected.mode !== "gateway")
    throw new GmailWatchError("identity_changed");
  const port = gmailWatchPort();
  const peer = port?.peer();
  if (peer === "unsupported") throw new GmailWatchError("unsupported");
  if (!port || !peer) throw new GmailWatchError("unavailable");
  if (!remoteToolDispatchable(GMAIL_WATCH_TOOL))
    throw new GmailWatchError("not_allowed");
  const generation = googleWatchSettingsGeneration();
  const { current, invalidate } = authority(
    options.signal,
    () =>
      googleWatchSettingsGeneration() === generation &&
      remoteIntegrationPort() === integration &&
      gmailWatchPort() === port &&
      port.peer() === peer &&
      remoteToolDispatchable(GMAIL_WATCH_TOOL) &&
      getGoogleSettings().enabled,
  );
  const request: GmailWatchRequest =
    thread && expected ? threadRequest(expected, thread) : { kind: "identity" };
  return operate(options, current, async (bounded, gate) => {
    const answer = await port.call(peer, request, bounded);
    // A rate limit binds the account, so it is told even when nobody wants
    // the read any more; everything else waits for the gate.
    if (
      !bounded.aborted &&
      current() &&
      isGmailWatchAnswer(answer) &&
      !answer.ok &&
      answer.code === "rate_limited"
    )
      throw new GmailWatchError(answer.code, answer.retryAfterSeconds);
    gate();
    if (!isGmailWatchAnswer(answer))
      throw new GmailWatchError("invalid_answer");
    if (!answer.ok) {
      if (
        answer.code === "identity_changed" ||
        answer.code === "not_allowed" ||
        answer.code === "not_connected" ||
        answer.code === "rejected"
      )
        invalidate();
      throw new GmailWatchError(answer.code, answer.retryAfterSeconds);
    }
    const result = answer.result;
    if (!gmailWatchAnswerCorresponds(request, result))
      throw new GmailWatchError("invalid_answer");
    if (result.kind === "identity") {
      if (result.binding.mode !== "gateway")
        throw new GmailWatchError("invalid_answer");
      if (expected && !sameGmailWatchBinding(result.binding, expected)) {
        invalidate();
        throw new GmailWatchError("identity_changed");
      }
      return { binding: result.binding, current };
    }
    return { binding: result.binding, current, result };
  });
};

function run(
  expected: GmailWatchBinding | undefined,
  thread: GmailWatchThread | undefined,
  options: Options,
) {
  if (options.signal?.aborted) throw new GmailWatchError("cancelled");
  if (!getGoogleSettings().enabled) throw new GmailWatchError("disabled");
  // Invalid input reads nothing: no refresh, profile, vault or peer call.
  if (thread) {
    if (!expected || !isGmailWatchBinding(expected))
      throw new GmailWatchError("invalid");
    threadRequest(expected, thread);
  }
  return (remoteIntegrationPort() ? runGateway : runLocal)(
    expected,
    thread,
    options,
  );
}

/**
 * Prove the current account, with no thread read. Without `expected` this
 * discovers the binding for a new Watch; with it, a changed account fails
 * `identity_changed`.
 */
export async function identifyGmailWatch(
  options: Options & { expected?: GmailWatchBinding } = {},
): Promise<GmailWatchAuthority> {
  const { binding, current } = await run(options.expected, undefined, options);
  return Object.freeze({
    binding: Object.freeze({ ...binding }),
    isCurrent: current,
  });
}

/**
 * One thread metadata read under the saved binding. Omit `sender` for a
 * baseline or an unfiltered check: a silent baseline never needs From.
 */
export async function checkGmailWatchThread(
  options: Options & { expected: GmailWatchBinding; thread: GmailWatchThread },
): Promise<GmailWatchThreadCheck> {
  const { binding, current, result } = await run(
    options.expected,
    { ...options.thread },
    options,
  );
  if (!result) throw new GmailWatchError("invalid_answer");
  return Object.freeze({
    binding: Object.freeze({ ...binding }),
    isCurrent: current,
    threadId: result.threadId,
    ...(result.sender === undefined ? {} : { sender: result.sender }),
    messages: Object.freeze(
      result.messages.map((message) => Object.freeze({ ...message })),
    ),
  });
}
