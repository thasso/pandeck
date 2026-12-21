/**
 * The lifecycle state of one GitHub pull request, proven from GitHub's
 * `GET /repos/{owner}/{repo}/pulls/{number}` answer and nothing else: the read
 * itself lives in `gitHosting.ts` (`githubPullRequestLifecycle`). Every field
 * the state rests on must be present and agree; a missing, malformed or
 * contradictory answer is refused, never read as a default.
 */
import { createHash } from "node:crypto";

/** A pull request's proven state: merged is closed AND merged. */
type GithubPullRequestLifecycleState = "open" | "closed" | "merged";

/** The minimal projection kept from a proven answer: no title, body or link. */
export interface GithubPullRequestLifecycle {
  number: number;
  /** GitHub's stable node ID: the pull request itself, not its number. */
  nodeId: string;
  state: GithubPullRequestLifecycleState;
  /** When it merged (epoch ms); only for `merged`. */
  mergedAt?: number;
  /**
   * The head commit (`head.sha`, lowercased) of the same answer; only for
   * `open`, and only when it is 40 hex. Its absence never refuses the state.
   */
  headSha?: string;
  /**
   * GitHub's test merge of the same open answer (`mergeable`): `true` no
   * conflict, `false` a conflict, `null` still being computed. Only beside a
   * {@link headSha} and a usable base branch, whose name is kept solely as
   * `baseKey`, a private equality key (SHA-256 hex of the exact,
   * case-sensitive name). Absent or malformed evidence is left out, never
   * refused and never inferred from any other field.
   */
  mergeability?: { mergeable: boolean | null; baseKey: string };
  /**
   * What a `merged` answer says landed, only when every part is present and
   * well formed: `commitSha` is GitHub's `merge_commit_sha` (the merge
   * commit, the squashed commit, or the commit the base moved to after a
   * rebase), `headSha` the merged head, both lowercased 40 hex and never all
   * zeros; `baseRepositoryId` the base repository's numeric ID; `baseKey` the
   * base branch name's private equality key (as for {@link mergeability}).
   * Absent otherwise, never refused, so lifecycle-only callers keep working.
   * `headSha` is for comparison only; neither the branch tip nor `base.sha`
   * plays any part.
   */
  mergedResult?: {
    commitSha: string;
    headSha: string;
    baseRepositoryId: number;
    baseKey: string;
  };
}

/**
 * Why an answer was refused: `evidence` when it does not prove the state of
 * the pull request asked for, `account` when it was not made as the account
 * the caller proved. Fixed texts; never GitHub's.
 */
export class GithubLifecycleRefusal extends Error {
  constructor(readonly kind: "evidence" | "account") {
    super(
      kind === "evidence"
        ? "GitHub returned an incomplete or inconsistent pull request answer."
        : "GitHub answered as another account than the one this check proved.",
    );
    this.name = "GithubLifecycleRefusal";
  }
}

/** A full commit SHA as GitHub writes it, any case. */
const COMMIT_SHA = /^[0-9a-fA-F]{40}$/;
/** GitHub's node IDs: opaque, printable, bounded. */
const NODE_ID = /^[A-Za-z0-9_=-]{1,128}$/;
/** Whether `value` has the shape of a GitHub node ID this module accepts. */
export function isGithubNodeId(value: unknown): value is string {
  return typeof value === "string" && NODE_ID.test(value);
}
/** An ISO 8601 UTC timestamp as GitHub's REST API writes it. */
const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

/**
 * `text` as epoch ms when it names a real calendar instant, else NaN: a
 * date or time that `Date.parse` would roll over (Feb 29 of a common year,
 * April 31, 24:00, a 60th second) is refused, not normalized.
 */
export function githubTimestampMs(text: string): number {
  const parts = TIMESTAMP.exec(text);
  if (!parts) return NaN;
  const [year, month, day, hour, minute, second] = parts
    .slice(1, 7)
    .map(Number) as [number, number, number, number, number, number];
  const ms = Number((parts[7] ?? "").padEnd(3, "0").slice(0, 3));
  if (year < 1970 || hour > 23 || minute > 59 || second > 59) return NaN;
  const at = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const date = new Date(at);
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? at
    : NaN;
}

/**
 * A base branch name as an equality key: a bounded, nonempty name without
 * control characters or surrounding whitespace, never kept or shown itself.
 */
export function baseKeyOf(ref: unknown): string | undefined {
  if (
    typeof ref !== "string" ||
    ref.length === 0 ||
    ref.length > 255 ||
    ref.trim() !== ref ||
    [...ref].some((char) => char < " " || char === "\u007f")
  )
    return undefined;
  return createHash("sha256").update(ref, "utf8").digest("hex");
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Prove `data` is the pull request `expected` names (same number, base
 * repository `owner/repo` ignoring case, a bounded node ID) and read its state
 * from `state`, `merged` and `merged_at`, which must be one of
 * `open,false,null`, `closed,false,null` or `closed,true,<timestamp>`. Throws
 * {@link GithubLifecycleRefusal} `evidence` otherwise. An open pull request
 * also carries `head.sha` when that is a full SHA, and with it the strict
 * `mergeable` (`true`, `false` or `null`) when `base.ref` is usable; a merged
 * one carries its landed commit (`mergedResult`) when `merge_commit_sha`,
 * `head.sha`, `base.repo.id` and `base.ref` are all usable. Missing or
 * malformed optional evidence is left out, never refused, so lifecycle-only
 * callers keep working.
 */
export function parseGithubPullRequestLifecycle(
  data: unknown,
  expected: { owner: string; repo: string; number: number },
): GithubPullRequestLifecycle {
  const refuse = () => new GithubLifecycleRefusal("evidence");
  const pull = record(data);
  if (!pull) throw refuse();
  const { number, node_id: nodeId, state, merged } = pull;
  const mergedAt = pull.merged_at;
  const fullName = record(record(pull.base)?.repo)?.full_name;
  if (
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number <= 0 ||
    number !== expected.number ||
    typeof nodeId !== "string" ||
    !NODE_ID.test(nodeId) ||
    typeof fullName !== "string" ||
    fullName.toLowerCase() !==
      `${expected.owner}/${expected.repo}`.toLowerCase() ||
    typeof merged !== "boolean" ||
    !Object.hasOwn(pull, "merged_at")
  )
    throw refuse();
  if (!merged && mergedAt === null && state === "closed")
    return { number, nodeId, state };
  if (!merged && mergedAt === null && state === "open") {
    const headSha = record(pull.head)?.sha;
    if (typeof headSha !== "string" || !COMMIT_SHA.test(headSha))
      return { number, nodeId, state };
    const open: GithubPullRequestLifecycle = {
      number,
      nodeId,
      state,
      headSha: headSha.toLowerCase(),
    };
    const { mergeable } = pull;
    const baseKey = baseKeyOf(record(pull.base)?.ref);
    return baseKey !== undefined &&
      Object.hasOwn(pull, "mergeable") &&
      (mergeable === true || mergeable === false || mergeable === null)
      ? { ...open, mergeability: { mergeable, baseKey } }
      : open;
  }
  if (merged && state === "closed" && typeof mergedAt === "string") {
    const at = githubTimestampMs(mergedAt);
    if (Number.isFinite(at)) {
      const result = mergedResultOf(pull);
      return {
        number,
        nodeId,
        state: "merged",
        mergedAt: at,
        ...(result ? { mergedResult: result } : {}),
      };
    }
  }
  throw refuse();
}

/** A full, nonzero commit SHA, lowercased, else undefined. */
function resultSha(value: unknown): string | undefined {
  if (typeof value !== "string" || !COMMIT_SHA.test(value)) return undefined;
  const sha = value.toLowerCase();
  return /^0+$/.test(sha) ? undefined : sha;
}

/** A merged answer's landed commit with what identifies it, all or nothing. */
function mergedResultOf(
  pull: Record<string, unknown>,
): GithubPullRequestLifecycle["mergedResult"] {
  const commitSha = resultSha(pull.merge_commit_sha);
  const headSha = resultSha(record(pull.head)?.sha);
  const base = record(pull.base);
  const baseRepositoryId = record(base?.repo)?.id;
  const baseKey = baseKeyOf(base?.ref);
  if (
    commitSha === undefined ||
    headSha === undefined ||
    typeof baseRepositoryId !== "number" ||
    !Number.isSafeInteger(baseRepositoryId) ||
    baseRepositoryId <= 0 ||
    baseKey === undefined
  )
    return undefined;
  return { commitSha, headSha, baseRepositoryId, baseKey };
}
