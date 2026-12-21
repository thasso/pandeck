/**
 * Whether one GitHub issue is open or closed, proven from one GitHub GraphQL
 * answer and nothing else: the read lives in `gitHosting.ts`
 * (`githubIssueState`).
 *
 * The read is rooted at the repository and asks for the number through
 * `issueOrPullRequest`, because a number may name a pull request: the
 * answer must name a literal `Issue` of exactly that number, in exactly the
 * requested repository (at the root and on the issue, ignoring ASCII case),
 * with a bounded node ID and a literal `OPEN` or `CLOSED`. A pull request is
 * its own refusal (`pullRequest`), never an issue and never a read of the
 * pull request. A missing, inaccessible, moved or malformed issue, and any
 * answer with GraphQL `errors`, partial data included, prove nothing
 * (`evidence`): never closed by default, never another repository's issue,
 * never through REST.
 *
 * No title, body, author, label, URL, close reason, timeline or GitHub error
 * text is asked for, kept or passed on; refusals carry fixed texts. The node
 * ID stays with the caller and is never shown.
 */
import {
  isGithubGraphqlNumber,
  isGithubThreadId,
  type GithubGraphqlRefuse,
} from "./githubThreadResolutionEvidence.ts";

/**
 * The state document: one issue's type, node ID, number, state and
 * repository by number, metadata only. Variables exactly `{owner, name,
 * number}`. The gateway forwards it as a `repository` read
 * (`graphql.query`); a pull request's inline fragment selects nothing, so
 * only its type comes back.
 */
export const GITHUB_ISSUE_STATE =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){nameWithOwner issueOrPullRequest(number:$number){__typename ... on Issue{id number state repository{nameWithOwner}}}}}";

/**
 * Why an issue state read was refused. `evidence`: the answer does not
 * prove that issue's state (missing, not visible, moved, malformed or with
 * GraphQL errors); `account`: made as another account than the one the
 * caller proved; `pullRequest`: the number names a pull request of that
 * repository; `throttled`: GitHub rate limited the read, with `retryAt`
 * from a valid `Retry-After` when it sent one. Fixed texts; never GitHub's.
 */
export class GithubIssueRefusal extends Error {
  constructor(
    readonly kind: "evidence" | "account" | "pullRequest" | "throttled",
    readonly retryAt?: number,
  ) {
    super(
      kind === "evidence"
        ? "GitHub's answer didn't prove this issue's state."
        : kind === "account"
          ? "GitHub answered as another account than the one this check proved."
          : kind === "pullRequest"
            ? "This number names a pull request, not an issue."
            : "GitHub rate limited the read.",
    );
    this.name = "GithubIssueRefusal";
  }
}

/** The refusal of an issue state read's envelope. */
export const githubIssueRefuse: GithubGraphqlRefuse = (kind, retryAt) =>
  new GithubIssueRefusal(kind, retryAt);

/** The issue a state read asks for: a validated locator and GraphQL `Int`. */
export interface GithubIssueTarget {
  owner: string;
  repo: string;
  number: number;
}

/** One issue's proven state, as a check keeps it, transiently. */
export interface GithubIssueObservation {
  number: number;
  /** GitHub's node ID of the issue: an opaque pin, never shown. */
  nodeId: string;
  state: "open" | "closed";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Lowercases ASCII letters only: no other character folds into one. */
const asciiLower = (text: string): string =>
  text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** Exactly `owner/repo`, ignoring ASCII case only. */
function namesRepository(value: unknown, target: GithubIssueTarget): boolean {
  return (
    typeof value === "string" &&
    asciiLower(value) === asciiLower(`${target.owner}/${target.repo}`)
  );
}

/**
 * The proven state of `target` from the `data` of one whole
 * {@link GITHUB_ISSUE_STATE} answer without `errors`
 * (`githubGraphqlDataOr`). The repository and the issue's own repository
 * must both name `target`'s, the node must be a literal `Issue` with
 * exactly `target.number`, a node ID of the gateway's grammar and a literal
 * `OPEN` or `CLOSED`. A literal `PullRequest` in that repository is
 * `pullRequest`; everything else, a missing repository or node included,
 * is `evidence`. Never a default, never another issue.
 */
export function githubIssueObservation(
  data: Record<string, unknown>,
  target: GithubIssueTarget,
): GithubIssueObservation {
  const refuse = () => new GithubIssueRefusal("evidence");
  if (!isGithubGraphqlNumber(target.number)) throw refuse();
  const repository = record(data.repository);
  if (!repository || !namesRepository(repository.nameWithOwner, target))
    throw refuse();
  const node = record(repository.issueOrPullRequest);
  if (!node) throw refuse();
  if (node.__typename === "PullRequest")
    throw new GithubIssueRefusal("pullRequest");
  if (node.__typename !== "Issue") throw refuse();
  const own = record(node.repository);
  if (
    !isGithubThreadId(node.id) ||
    node.number !== target.number ||
    (node.state !== "OPEN" && node.state !== "CLOSED") ||
    !own ||
    !namesRepository(own.nameWithOwner, target)
  )
    throw refuse();
  return {
    number: target.number,
    nodeId: node.id,
    state: node.state === "OPEN" ? "open" : "closed",
  };
}
