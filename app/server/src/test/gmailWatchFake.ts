/**
 * A synthetic Gmail Watch reader for Watch tests: the two operations of
 * `watches/watchGmail.ts` over an in-memory account, with no Google settings,
 * vault, gateway or HTTP. Install it with
 *   vi.mock("./watchGmail.ts", async () =>
 *     (await import("../test/gmailWatchFake.ts")).gmailWatchMock());
 * Each operation is recorded with its exact arguments, proves the expected
 * binding like the real reader, honours `demand` and the signal, and returns
 * an authority whose `isCurrent()` reads the fake's live account.
 */
import { createHash } from "node:crypto";
import {
  sameGmailWatchBinding,
  type GmailWatchBinding,
  type GmailWatchThread,
} from "../gmailWatchContract.ts";
import { GmailWatchError } from "../gmailWatchRead.ts";
import type {
  checkGmailWatchThread,
  identifyGmailWatch,
} from "../watches/watchGmail.ts";

/** A synthetic message: excluded mail never qualifies; `from` is canonical. */
export interface FakeGmailMessage {
  id: string;
  excluded?: boolean;
  from?: string;
}

export interface FakeGmailCall {
  op: "identify" | "check";
  expected?: GmailWatchBinding;
  thread?: GmailWatchThread;
  hasDemand: boolean;
  hasSignal: boolean;
}

export const gmailBinding = (
  name: string,
  mode: GmailWatchBinding["mode"] = "local",
): GmailWatchBinding => ({
  mode,
  digest: createHash("sha256").update(`fake-gmail:${name}`).digest("hex"),
});

interface FakeGmail {
  /** The account the next proof sees; `undefined` is not connected. */
  binding: GmailWatchBinding | undefined;
  threads: Map<string, FakeGmailMessage[]>;
  calls: FakeGmailCall[];
  /** A failure for this call, thrown before any answer. */
  fail: ((call: FakeGmailCall) => GmailWatchError | undefined) | undefined;
  /** Runs inside the operation, after the proof and before the answer. */
  during: ((call: FakeGmailCall) => Promise<void> | void) | undefined;
  /** False makes every authority already handed out stale. */
  current: boolean;
}

export const gmailFake: FakeGmail = {
  binding: undefined,
  threads: new Map(),
  calls: [],
  fail: undefined,
  during: undefined,
  current: true,
};

/** A fresh account with no threads, its calls cleared. */
export function resetGmailFake(binding = gmailBinding("me")): void {
  gmailFake.binding = binding;
  gmailFake.threads = new Map();
  gmailFake.calls = [];
  gmailFake.fail = undefined;
  gmailFake.during = undefined;
  gmailFake.current = true;
}

type Options = {
  signal?: AbortSignal;
  demand?: () => boolean;
  expected?: GmailWatchBinding;
};

async function prove(call: FakeGmailCall, options: Options) {
  gmailFake.calls.push(call);
  const gate = () => {
    if (options.signal?.aborted || (options.demand && !options.demand()))
      throw new GmailWatchError("cancelled");
  };
  gate();
  const failure = gmailFake.fail?.(call);
  if (failure) throw failure;
  const binding = gmailFake.binding;
  if (!binding) throw new GmailWatchError("not_connected");
  if (options.expected && !sameGmailWatchBinding(options.expected, binding))
    throw new GmailWatchError("identity_changed");
  await gmailFake.during?.(call);
  gate();
  const proved = { ...binding };
  const isCurrent = () =>
    gmailFake.current &&
    !options.signal?.aborted &&
    !!gmailFake.binding &&
    sameGmailWatchBinding(gmailFake.binding, proved);
  if (!isCurrent()) throw new GmailWatchError("identity_changed");
  return { binding: Object.freeze(proved), isCurrent };
}

const identify: typeof identifyGmailWatch = async (options = {}) =>
  Object.freeze(
    await prove(
      {
        op: "identify",
        ...(options.expected ? { expected: { ...options.expected } } : {}),
        hasDemand: !!options.demand,
        hasSignal: !!options.signal,
      },
      options,
    ),
  );

const check: typeof checkGmailWatchThread = async (options) => {
  const thread = { ...options.thread };
  const proved = await prove(
    {
      op: "check",
      expected: { ...options.expected },
      thread,
      hasDemand: !!options.demand,
      hasSignal: !!options.signal,
    },
    options,
  );
  const messages = gmailFake.threads.get(thread.threadId);
  if (!messages) throw new GmailWatchError("not_found");
  return Object.freeze({
    ...proved,
    threadId: thread.threadId,
    ...(thread.sender === undefined ? {} : { sender: thread.sender }),
    messages: Object.freeze(
      messages.map((message) =>
        Object.freeze({
          id: message.id,
          qualifies:
            !message.excluded &&
            (thread.sender === undefined || message.from === thread.sender),
        }),
      ),
    ),
  });
};

/** The module stand-in for `watches/watchGmail.ts`. */
export function gmailWatchMock() {
  return { identifyGmailWatch: identify, checkGmailWatchThread: check };
}
