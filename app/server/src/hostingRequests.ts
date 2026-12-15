/**
 * Request helpers shared by the hosting seam (`gitHosting.ts`) and the
 * edge-safe pull-request cores. Import-free, so the edge may load it.
 */

export const REQUEST_TIMEOUT_MS = 8_000;

/**
 * Bound each provider request while still honoring a long-running tool's
 * cancellation. Call it once PER REQUEST: a signal shared by several steps
 * would let the first ones use up the later ones' time.
 */
export function requestSignal(
  parentSignal?: AbortSignal,
  timeoutMs = REQUEST_TIMEOUT_MS,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
}

/**
 * Provider calls THROW when the API could not be reached or refused, and return
 * `null`/empty only when the answer is genuinely "there is nothing".
 *
 * Swallowing a failure into `null` produced a payload that said "no PR, no CI"
 * — indistinguishable from a clean branch — so an outage rendered as a list of
 * healthy-looking worktrees. The bulk projection turns a throw into an OMITTED
 * row, which the inbox reads as unknown.
 */
export function requireData<T>(res: { data: T } | null, what: string): T {
  if (!res)
    throw new Error(`Could not read ${what} from the hosting provider.`);
  return res.data;
}

/**
 * A provider list, or a THROW. A body that is not an array was not understood,
 * and "not understood" is not "there are none": treating one as the other let a
 * malformed page end a paged read as if the set were complete, so a first-page
 * match could look like the proven only open pull request while the rest went
 * unread.
 */
export function requirePullRequestList<T>(value: unknown, what: string): T[] {
  if (!Array.isArray(value))
    throw new Error(
      `The hosting provider answered ${what} in a shape this app does not understand.`,
    );
  return value as T[];
}

/** Generic writes deliberately reject JSON null and retain explicit empty URLs. */
export function pullRequestWriteResult(data: { html_url?: string }): {
  url?: string;
} {
  return data.html_url !== undefined ? { url: data.html_url } : {};
}
