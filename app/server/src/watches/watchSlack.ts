/** Server-only, read-only Slack connection for a thread Watch. No Watch runtime wiring. */
import { deadlineSignal, raceAbort } from "../httpRetry.ts";
import { remoteIntegrationPort } from "../remoteIntegrations.ts";
import { remoteToolDispatchable } from "../remoteTools.ts";
import {
  getSlackRuntimeSettings,
  slackWatchLocalCredential,
  slackWatchSettingsGeneration,
} from "../slackSettings.ts";
import {
  compareSlackWatchTs,
  isSlackWatchRequest,
  sameSlackWatchBinding,
  SLACK_WATCH_TOOL,
  type SlackWatchBinding,
  type SlackWatchThread,
  type SlackWatchWindow,
  type SlackWatchRequest,
  type SlackWatchResult,
  type SlackWatchReply,
} from "../slackWatchContract.ts";
import {
  identifyLocalSlackWatch,
  readSlackWatch,
  SlackWatchError,
  slackWatchFailure,
} from "../slackWatchRead.ts";
import { slackWatchPort } from "./slackWatchPort.ts";

const READ_MS = 15_000;
const MAX_ACTIVE = 4;
const MAX_PAGES = 64;
let active = 0;

async function runRead<T>(
  signal: AbortSignal | undefined,
  fn: (bounded: AbortSignal) => Promise<T>,
): Promise<T> {
  if (signal?.aborted) throw new SlackWatchError("cancelled");
  if (active >= MAX_ACTIVE) throw new SlackWatchError("busy");
  active++;
  const bounded = deadlineSignal(READ_MS, signal);
  try {
    const result = await raceAbort(fn(bounded), bounded);
    bounded.throwIfAborted();
    return result;
  } catch (error) {
    throw signal?.aborted
      ? new SlackWatchError("cancelled")
      : bounded.aborted
        ? new SlackWatchError("timeout")
        : slackWatchFailure(error);
  } finally {
    active--;
  }
}

interface SlackWatchThreadRead {
  /** Start a scan of a fixed window. Its continuation lives only in memory. */
  scan(window: SlackWatchWindow): {
    page(): Promise<{ replies: SlackWatchReply[]; complete: boolean }>;
  };
  excerpt(reply: { ts: string; userId: string }): Promise<string>;
}

export interface SlackWatchConnection {
  readonly binding: Readonly<SlackWatchBinding>;
  isCurrent(): boolean;
  assertCurrent(): Promise<void>;
  verify(thread: SlackWatchThread): Promise<SlackWatchThreadRead>;
  /** Only for a root verified earlier and saved under this same binding. */
  useVerifiedThread(thread: SlackWatchThread): SlackWatchThreadRead;
}

function connection(
  binding: SlackWatchBinding,
  checkedSavedBinding: boolean,
  current: () => boolean,
  call: (request: SlackWatchRequest) => Promise<SlackWatchResult>,
  assertCurrent: () => Promise<void>,
): SlackWatchConnection {
  const fixed = Object.freeze({ ...binding });
  const useVerifiedThread = (
    thread: SlackWatchThread,
  ): SlackWatchThreadRead => {
    const target = { ...thread };
    const base = { binding: fixed, thread: target };
    return {
      scan(window) {
        const bounds = { ...window };
        let cursor: string | undefined;
        let last = bounds.after;
        let complete = false;
        let running = false;
        let failed = false;
        const seen = new Set<string>();
        return {
          async page() {
            if (running || failed || complete || seen.size >= MAX_PAGES)
              throw new SlackWatchError("invalid_answer");
            running = true;
            try {
              const result = await call({
                kind: "page",
                ...base,
                window: bounds,
                ...(cursor ? { cursor } : {}),
              });
              if (result.kind !== "page")
                throw new SlackWatchError("invalid_answer");
              for (const reply of result.replies) {
                if (
                  compareSlackWatchTs(reply.ts, last) < 0 ||
                  compareSlackWatchTs(reply.ts, bounds.after) <= 0 ||
                  compareSlackWatchTs(reply.ts, bounds.through) > 0 ||
                  compareSlackWatchTs(reply.ts, target.threadTs) <= 0
                )
                  throw new SlackWatchError("invalid_answer");
                last = reply.ts;
              }
              cursor = result.nextCursor;
              if (cursor && (seen.has(cursor) || seen.size === MAX_PAGES - 1))
                throw new SlackWatchError("invalid_answer");
              if (cursor) seen.add(cursor);
              complete = !cursor;
              return { replies: result.replies, complete };
            } catch (error) {
              failed = true;
              throw error;
            } finally {
              running = false;
            }
          },
        };
      },
      async excerpt(reply) {
        const result = await call({
          kind: "excerpt",
          ...base,
          ts: reply.ts,
          userId: reply.userId,
        });
        if (result.kind !== "excerpt")
          throw new SlackWatchError("invalid_answer");
        return result.text;
      },
    };
  };
  return {
    binding: fixed,
    isCurrent: current,
    assertCurrent,
    useVerifiedThread(thread) {
      if (!checkedSavedBinding) throw new SlackWatchError("identity_changed");
      return useVerifiedThread(thread);
    },
    async verify(thread) {
      const target = { ...thread };
      const proof = await call({
        kind: "root",
        binding: fixed,
        thread: target,
      });
      if (proof.kind !== "root") throw new SlackWatchError("invalid_answer");
      return useVerifiedThread(target);
    },
  };
}

/** Acquire the live account. An existing Watch must pass its saved binding before any thread read. */
export async function connectSlackWatch(
  options: { expected?: SlackWatchBinding; signal?: AbortSignal } = {},
): Promise<SlackWatchConnection> {
  const { expected, signal } = options;
  if (!getSlackRuntimeSettings().enabled) throw new SlackWatchError("disabled");
  const generation = slackWatchSettingsGeneration();
  const integration = remoteIntegrationPort();
  if (
    expected &&
    (expected.source === "gateway-oauth" ||
      expected.source === "gateway-token") !== Boolean(integration)
  )
    throw new SlackWatchError("identity_changed");
  let stale = false;
  const makeCurrent = (sameCredential: () => boolean) => () => {
    if (!stale)
      stale =
        !!signal?.aborted ||
        slackWatchSettingsGeneration() !== generation ||
        remoteIntegrationPort() !== integration ||
        !getSlackRuntimeSettings().enabled ||
        !sameCredential();
    return !stale;
  };
  const requireCurrent = (current: () => boolean) => {
    if (signal?.aborted) throw new SlackWatchError("cancelled");
    if (!current()) throw new SlackWatchError("identity_changed");
  };
  const match = (
    actual: SlackWatchBinding,
    wanted: SlackWatchBinding | undefined,
  ) => {
    if (wanted && !sameSlackWatchBinding(actual, wanted)) {
      stale = true;
      throw new SlackWatchError("identity_changed");
    }
  };

  if (integration) {
    const port = slackWatchPort();
    const peer = port?.peer();
    if (peer === "unsupported") throw new SlackWatchError("unsupported");
    if (!port || !peer) throw new SlackWatchError("unavailable");
    if (!remoteToolDispatchable(SLACK_WATCH_TOOL))
      throw new SlackWatchError("not_allowed");
    const current = makeCurrent(
      () =>
        slackWatchPort() === port &&
        port.peer() === peer &&
        remoteToolDispatchable(SLACK_WATCH_TOOL),
    );
    const call = (request: SlackWatchRequest) =>
      runRead(signal, async (bounded) => {
        if (!isSlackWatchRequest(request)) throw new SlackWatchError("invalid");
        requireCurrent(current);
        const answer = await port.call(peer, request, bounded);
        requireCurrent(current);
        if (!answer.ok) {
          if (
            answer.code === "identity_changed" ||
            answer.code === "not_allowed" ||
            answer.code === "not_connected"
          )
            stale = true;
          throw new SlackWatchError(answer.code, answer.retryAfterSeconds);
        }
        return answer.result;
      });
    const identify = async (wanted?: SlackWatchBinding) => {
      const result = await call({ kind: "identity" });
      if (
        result.kind !== "identity" ||
        (result.binding.source !== "gateway-oauth" &&
          result.binding.source !== "gateway-token")
      )
        throw new SlackWatchError("invalid_answer");
      match(result.binding, wanted);
      return result.binding;
    };
    const binding = await identify(expected);
    return connection(
      binding,
      expected !== undefined,
      current,
      call,
      async () => {
        await identify(binding);
      },
    );
  }

  const config = slackWatchLocalCredential();
  if (!config) throw new SlackWatchError("not_connected");
  if (expected && expected.source !== config.source)
    throw new SlackWatchError("identity_changed");
  const current = makeCurrent(() => {
    const live = slackWatchLocalCredential();
    return (
      live?.token === config.token &&
      live.source === config.source &&
      live.teamId === config.teamId &&
      live.workspaceHost === config.workspaceHost
    );
  });
  const binding = await runRead(signal, async (bounded) => {
    requireCurrent(current);
    const actual = await identifyLocalSlackWatch(config, bounded);
    requireCurrent(current);
    match(actual, expected);
    return actual;
  });
  const call = (request: SlackWatchRequest) =>
    runRead(signal, async (bounded) => {
      requireCurrent(current);
      const answer = await readSlackWatch(
        request,
        binding,
        config.token,
        bounded,
      );
      requireCurrent(current);
      return answer;
    });
  return connection(binding, expected !== undefined, current, call, async () =>
    requireCurrent(current),
  );
}
