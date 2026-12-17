import { createHash } from "node:crypto";
import {
  githubPrincipal,
  githubRefChecks,
  type GithubApiConfig,
  type GithubRefChecksSummary,
} from "./githubClient.ts";

/**
 * One exact commit's CI ({@link githubRefChecks}: check runs AND legacy
 * statuses, two REST requests) read ONCE for every observer that asks at the
 * same time. Observers are the PR card poll, check and ref waits, and the
 * merge-when-ready poll; each keeps its own timer, outcome and cancellation,
 * and only the answer is shared. Every other read is fresh: one-shots, user
 * refreshes and the final readiness read before a merge never join or reuse.
 *
 * Two reads share only when their target is the same repository and the same
 * full lowercase 40-hex commit (never a branch or a pull-request number) and
 * their requests would be made the same way:
 * - a token config by the same token (kept only as a hash) and API root;
 *   stateless configs never share;
 * - a gateway config through the same transport object (route, tool tag and
 *   policy) under the same known login; an unknown login never shares.
 *
 * A token read's answer is kept briefly only while it is complete and still
 * pending, so a staggered poll can reuse it; a gateway answer is never kept.
 * State lives in process memory only: a restart forgets it.
 */

/** A pending answer is reused this long from its read's START; less than any wait's interval. */
const PENDING_REUSE_MS = 10_000;
const MAX_RETAINED_ENTRIES = 32;
/** A larger answer (long check output) is simply not kept. */
const MAX_RETAINED_CHARS = 64 * 1024;
const COMMIT_SHA = /^[0-9a-f]{40}$/;

interface Flight {
  promise: Promise<GithubRefChecksSummary>;
  abort: AbortController;
  waiters: number;
  settled: boolean;
}

interface Retained {
  summary: GithubRefChecksSummary;
  startedAt: number;
}

const inFlight = new Map<string, Flight>();
const retained = new Map<string, Retained>();
const transportIds = new WeakMap<object, number>();
let nextTransportId = 0;

/**
 * Read `sha`'s CI. With `observation` it may be answered by an identical
 * in-flight read or a kept pending answer; without it the read is the
 * caller's own, as {@link githubRefChecks} alone would make it. A caller
 * that aborts leaves at once; the shared request stops with its last caller.
 */
export async function readGithubCommitChecks(
  config: GithubApiConfig,
  owner: string,
  repo: string,
  sha: string,
  options: { signal?: AbortSignal | undefined; observation?: boolean } = {},
): Promise<GithubRefChecksSummary> {
  const { signal } = options;
  const target = shareTarget(config, owner, repo, sha);
  if (!target) return githubRefChecks(config, owner, repo, sha, signal);
  const { key, retain } = target;
  if (!options.observation) {
    const summary = await githubRefChecks(config, owner, repo, sha, signal);
    // This answer supersedes every older observation: a kept one is dropped
    // and an in-flight one is detached, so no later observer joins it and it
    // keeps nothing when it settles. Its own callers still get its answer.
    // The fresh answer itself is never kept.
    retained.delete(key);
    inFlight.delete(key);
    return summary;
  }
  signal?.throwIfAborted();
  const kept = retained.get(key);
  if (kept) {
    if (Date.now() - kept.startedAt < PENDING_REUSE_MS)
      return structuredClone(kept.summary);
    retained.delete(key);
  }
  const flight =
    inFlight.get(key) ?? startFlight(config, owner, repo, sha, key, retain);
  return join(flight, key, signal);
}

/** Test seam: forget every kept answer and in-flight entry. */
export function resetGithubCheckObservationsForTests(): void {
  for (const flight of inFlight.values()) flight.abort.abort();
  inFlight.clear();
  retained.clear();
}

function shareTarget(
  config: GithubApiConfig,
  owner: string,
  repo: string,
  sha: string,
): { key: string; retain: boolean } | null {
  if (!COMMIT_SHA.test(sha)) return null;
  const commit = `${owner.toLowerCase()}/${repo.toLowerCase()}@${sha}`;
  if ("token" in config) {
    if (config.stateless || !config.token) return null;
    const who = createHash("sha256").update(config.token).digest("hex");
    const root = config.apiBaseUrl.replace(/\/$/, "");
    return { key: `token\n${root}\n${who}\n${commit}`, retain: true };
  }
  if (!config.gateway.login) return null;
  let transport = transportIds.get(config.gateway);
  if (transport === undefined) {
    transport = ++nextTransportId;
    transportIds.set(config.gateway, transport);
  }
  return {
    key: `gateway\n${transport}\n${config.credential ?? "app"}\n${githubPrincipal(config)}\n${config.apiBaseUrl}\n${commit}`,
    retain: false,
  };
}

function startFlight(
  config: GithubApiConfig,
  owner: string,
  repo: string,
  sha: string,
  key: string,
  retain: boolean,
): Flight {
  const abort = new AbortController();
  const startedAt = Date.now();
  const flight: Flight = {
    abort,
    waiters: 0,
    settled: false,
    promise: githubRefChecks(config, owner, repo, sha, abort.signal),
  };
  const settle = () => {
    flight.settled = true;
    if (inFlight.get(key) === flight) inFlight.delete(key);
  };
  flight.promise.then((summary) => {
    // Only the flight still registered for its key may keep or drop an
    // answer; a superseded or abandoned one only answers its own callers.
    const current = inFlight.get(key) === flight;
    settle();
    if (!current || abort.signal.aborted) return;
    if (retain && retainable(summary, sha)) keep(key, summary, startedAt);
    else forgetOlder(key, startedAt);
  }, settle);
  inFlight.set(key, flight);
  return flight;
}

function join(
  flight: Flight,
  key: string,
  signal: AbortSignal | undefined,
): Promise<GithubRefChecksSummary> {
  flight.waiters += 1;
  return new Promise((resolve, reject) => {
    let left = false;
    const leave = () => {
      if (left) return false;
      left = true;
      signal?.removeEventListener("abort", onAbort);
      flight.waiters -= 1;
      return true;
    };
    const onAbort = () => {
      if (!leave()) return;
      const reason: unknown = signal!.reason;
      reject(
        reason instanceof Error
          ? reason
          : new Error("The GitHub request was cancelled."),
      );
      // The last caller out stops the request; a later read starts afresh.
      if (flight.waiters === 0 && !flight.settled) {
        if (inFlight.get(key) === flight) inFlight.delete(key);
        flight.abort.abort(signal!.reason);
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    flight.promise.then(
      (summary) => {
        if (leave()) resolve(structuredClone(summary));
      },
      (error: unknown) => {
        if (leave()) reject(error);
      },
    );
  });
}

/** Only a complete, still-running answer for exactly this commit is kept. */
function retainable(summary: GithubRefChecksSummary, sha: string): boolean {
  return (
    summary.state === "pending" &&
    !summary.truncated &&
    summary.total > 0 &&
    summary.sha?.toLowerCase() === sha &&
    JSON.stringify(summary).length <= MAX_RETAINED_CHARS
  );
}

function keep(
  key: string,
  summary: GithubRefChecksSummary,
  startedAt: number,
): void {
  const current = retained.get(key);
  if (current && current.startedAt > startedAt) return;
  retained.delete(key);
  const now = Date.now();
  for (const [other, entry] of retained)
    if (now - entry.startedAt >= PENDING_REUSE_MS) retained.delete(other);
  retained.set(key, { summary, startedAt });
  while (retained.size > MAX_RETAINED_ENTRIES) {
    const oldest = retained.keys().next().value;
    if (oldest === undefined) break;
    retained.delete(oldest);
  }
}

function forgetOlder(key: string, startedAt: number): void {
  const current = retained.get(key);
  if (current && current.startedAt <= startedAt) retained.delete(key);
}
