/**
 * The GitHub requests behind the pull-request writes, edge-safe. Pandeck's
 * provider (`gitHosting.ts` `githubProvider`) delegates here and keeps only
 * its cache eviction and result mapping; the edge calls these directly.
 *
 * Every request gets its OWN timeout signal (`requestSignal`) that also
 * follows the caller's cancellation. Each write is wrapped in `githubWrite`,
 * so only a write's own rejection is a `GithubWriteHttpError` or
 * `GithubWriteGraphqlError`; the reads around it throw the client's errors
 * unchanged. Messages are the client's own in both cases.
 */
import {
  githubGraphql,
  githubRequest,
  type GithubApiConfig,
} from "./githubClient.ts";
import { githubDeleteBranchAt } from "./githubBranchDelete.ts";
import {
  MARK_READY,
  RESOLVE_REVIEW_THREAD,
  REVIEW_THREAD_OF,
  UNRESOLVE_REVIEW_THREAD,
} from "./githubGraphqlDocuments.ts";
import {
  GithubMutationError,
  GithubWriteGraphqlError,
  githubWrite,
  type GithubApplyHooks,
} from "./githubMutationErrors.ts";
import {
  pullRequestWriteResult,
  requestSignal,
  requireData,
  requirePullRequestList,
  requireStatedPullRequestState,
} from "./hostingRequests.ts";
import {
  closePullRequestWith,
  headIsOwnBranch,
  type CloseOptions,
} from "./pullRequestCloseSequence.ts";
import { errorText } from "./errors.ts";

/** The repository the requests act in. */
interface GithubRepoRef {
  owner: string;
  repo: string;
}

/** GitHub's pull request JSON, as far as anything here reads it. */
export interface GithubPull {
  number: number;
  title: string;
  html_url: string;
  state: string;
  merged?: boolean;
  merged_at?: string | null;
  /** `null` while GitHub is still computing it. */
  mergeable?: boolean | null;
  /** `repo` is null when the head fork was deleted; it never proves ownership. */
  head?: {
    ref?: string;
    sha?: string;
    repo?: { full_name?: string; node_id?: string } | null;
  };
  base?: { ref?: string };
  user?: { login?: string };
  requested_reviewers?: Array<{ login?: string }>;
  draft?: boolean;
  node_id?: string;
  updated_at?: string;
  /** GitHub's native stack, when the pull request is in one; `gitHosting.ts` reads it. */
  stack?: unknown;
}

/** One inline comment of a review, as the caller states it. */
interface ReviewCommentInput {
  path: string;
  line: number;
  side?: "LEFT" | "RIGHT";
  body: string;
  suggestion?: string;
}

function repoApiOf(ref: GithubRepoRef): string {
  return `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`;
}

/**
 * Send one write under its own timeout; only its own rejection is typed. An
 * already-cancelled signal still goes to the request, which refuses it as the
 * provider's requests always did, and its failure stays untyped.
 */
function sendWrite<T>(
  send: (signal: AbortSignal) => Promise<T>,
  parentSignal: AbortSignal | undefined,
): Promise<T> {
  const signal = requestSignal(parentSignal);
  if (signal.aborted) return send(signal);
  return githubWrite(() => send(signal), signal);
}

/** A suggestion becomes GitHub's fenced `suggestion` block below the comment. */
export function reviewCommentBody(
  comment: Pick<ReviewCommentInput, "body" | "suggestion">,
): string {
  return comment.suggestion
    ? `${comment.body}\n\n\`\`\`suggestion\n${comment.suggestion}\n\`\`\``
    : comment.body;
}

/** The pull request, or `null` when GitHub answered without a body. */
export async function readPullRequest(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  prNumber: number,
  parentSignal?: AbortSignal,
): Promise<GithubPull | null> {
  return (
    (
      await githubRequest<GithubPull>(
        config,
        "GET",
        `${repoApiOf(ref)}/pulls/${prNumber}`,
        { signal: requestSignal(parentSignal) },
      )
    ).data ?? null
  );
}

/** The state fields every caller maps the same way; `gitHosting.ts` adds the stack. */
export function githubPullRequestState(pull: GithubPull) {
  const state = requireStatedPullRequestState(
    pull.state,
    pull.merged === true || Boolean(pull.merged_at),
    pull.number,
  );
  return {
    number: pull.number,
    state,
    merged: state === "merged",
    // GitHub computes this asynchronously and answers `null` right after a
    // push while it recomputes; never coerce that into `false` (conflict).
    mergeable: typeof pull.mergeable === "boolean" ? pull.mergeable : null,
    draft: pull.draft === true,
    headSha: pull.head?.sha ?? "",
    headBranch: pull.head?.ref ?? "",
    baseBranch: pull.base?.ref ?? "",
  };
}

/** The new pull request's JSON; `gitHosting.ts` maps it. */
export async function createPullRequest(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  input: {
    title: string;
    body?: string;
    head: string;
    base: string;
    draft?: boolean;
  },
  parentSignal?: AbortSignal,
): Promise<GithubPull> {
  const res = await sendWrite(
    (signal) =>
      githubRequest<GithubPull>(config, "POST", `${repoApiOf(ref)}/pulls`, {
        body: {
          title: input.title,
          body: input.body ?? "",
          head: input.head,
          base: input.base,
          ...(input.draft !== undefined ? { draft: input.draft } : {}),
        },
        signal,
      }),
    parentSignal,
  );
  return res.data;
}

export async function retargetPullRequest(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  prNumber: number,
  base: string,
  parentSignal?: AbortSignal,
): Promise<void> {
  await sendWrite(
    (signal) =>
      githubRequest(config, "PATCH", `${repoApiOf(ref)}/pulls/${prNumber}`, {
        body: { base },
        signal,
      }),
    parentSignal,
  );
}

/** The current description, `""` when it has none. */
export async function readPullRequestBody(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  prNumber: number,
  parentSignal?: AbortSignal,
): Promise<string> {
  const res = await githubRequest<{ body?: string | null }>(
    config,
    "GET",
    `${repoApiOf(ref)}/pulls/${prNumber}`,
    { signal: requestSignal(parentSignal) },
  );
  return res.data?.body ?? "";
}

export async function editPullRequestBody(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  prNumber: number,
  body: string,
  parentSignal?: AbortSignal,
): Promise<{ url?: string }> {
  const res = await sendWrite(
    (signal) =>
      githubRequest<{ html_url?: string }>(
        config,
        "PATCH",
        `${repoApiOf(ref)}/pulls/${prNumber}`,
        {
          body: { body },
          signal,
        },
      ),
    parentSignal,
  );
  return {
    ...(res.data?.html_url !== undefined ? { url: res.data.html_url } : {}),
  };
}

export async function submitPullRequestReview(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  prNumber: number,
  input: {
    event?: "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
    body?: string;
    comments?: ReviewCommentInput[];
  },
  parentSignal?: AbortSignal,
): Promise<{ url?: string }> {
  const comments = (input.comments ?? []).map((comment) => ({
    path: comment.path,
    line: comment.line,
    side: comment.side ?? "RIGHT",
    body: reviewCommentBody(comment),
  }));
  const res = await sendWrite(
    (signal) =>
      githubRequest<{ html_url?: string }>(
        config,
        "POST",
        `${repoApiOf(ref)}/pulls/${prNumber}/reviews`,
        {
          body: {
            event: input.event ?? "COMMENT",
            ...(input.body ? { body: input.body } : {}),
            ...(comments.length ? { comments } : {}),
          },
          signal,
        },
      ),
    parentSignal,
  );
  return pullRequestWriteResult(res.data);
}

/** The timeline comment request shared by a standalone comment and close's. */
function postIssueComment(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  prNumber: number,
  body: string,
  parentSignal: AbortSignal | undefined,
) {
  return sendWrite(
    (signal) =>
      githubRequest<{ html_url?: string }>(
        config,
        "POST",
        `${repoApiOf(ref)}/issues/${prNumber}/comments`,
        { body: { body }, signal },
      ),
    parentSignal,
  );
}

export async function commentPullRequest(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  prNumber: number,
  body: string,
  parentSignal?: AbortSignal,
): Promise<{ url?: string }> {
  return pullRequestWriteResult(
    (await postIssueComment(config, ref, prNumber, body, parentSignal)).data,
  );
}

export async function replyToReviewComment(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  prNumber: number,
  commentId: number,
  body: string,
  parentSignal?: AbortSignal,
): Promise<{ url?: string }> {
  const res = await sendWrite(
    (signal) =>
      githubRequest<{ html_url?: string }>(
        config,
        "POST",
        `${repoApiOf(ref)}/pulls/${prNumber}/comments/${commentId}/replies`,
        { body: { body }, signal },
      ),
    parentSignal,
  );
  return pullRequestWriteResult(res.data);
}

export async function updateReviewers(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  prNumber: number,
  input: { action: "add" | "remove"; users?: string[]; teams?: string[] },
  parentSignal?: AbortSignal,
): Promise<{ url?: string }> {
  const res = await sendWrite(
    (signal) =>
      githubRequest<{ html_url?: string }>(
        config,
        input.action === "add" ? "POST" : "DELETE",
        `${repoApiOf(ref)}/pulls/${prNumber}/requested_reviewers`,
        {
          body: {
            ...(input.users?.length ? { reviewers: input.users } : {}),
            ...(input.teams?.length ? { team_reviewers: input.teams } : {}),
          },
          signal,
        },
      ),
    parentSignal,
  );
  return pullRequestWriteResult(res.data);
}

export async function updateAssignees(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  prNumber: number,
  input: { action: "add" | "remove"; names: string[] },
  parentSignal?: AbortSignal,
): Promise<{ url?: string }> {
  const res = await sendWrite(
    (signal) =>
      githubRequest<{ html_url?: string }>(
        config,
        input.action === "add" ? "POST" : "DELETE",
        `${repoApiOf(ref)}/issues/${prNumber}/assignees`,
        { body: { assignees: input.names }, signal },
      ),
    parentSignal,
  );
  return pullRequestWriteResult(res.data);
}

/** What {@link applyMarkReady} needs, read without writing. */
interface MarkReadyTarget {
  nodeId: string;
  draft: boolean;
  title: string;
}

/** Read the pull request's node id and draft flag; refuses without a node id. */
export async function prepareMarkReady(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  prNumber: number,
  parentSignal?: AbortSignal,
): Promise<MarkReadyTarget> {
  return markReadyTarget(
    await readPullRequest(config, ref, prNumber, parentSignal),
    prNumber,
  );
}

/** {@link prepareMarkReady}'s answer from a pull request already read. */
export function markReadyTarget(
  pull: GithubPull | null,
  prNumber: number,
): MarkReadyTarget {
  if (!pull?.node_id)
    throw new GithubMutationError(
      `GitHub pull request #${prNumber} has no GraphQL node id.`,
    );
  return {
    nodeId: pull.node_id,
    draft: pull.draft === true,
    title: pull.title,
  };
}

/**
 * Send `markPullRequestReadyForReview`. GitHub answers its refusal as GraphQL
 * `errors` in a 200; that is this write's rejection, so it is typed as one.
 */
export async function applyMarkReady(
  config: GithubApiConfig,
  prNumber: number,
  target: Pick<MarkReadyTarget, "nodeId" | "title">,
  parentSignal?: AbortSignal,
): Promise<{ title?: string }> {
  const response = await sendWrite(
    (signal) =>
      githubRequest<{
        data?: {
          markPullRequestReadyForReview?: { pullRequest?: { title?: string } };
        };
        errors?: Array<{ message?: string }>;
      }>(config, "POST", "/graphql", {
        body: {
          query: MARK_READY,
          variables: { id: target.nodeId },
        },
        signal,
      }),
    parentSignal,
  );
  const reasons = (response.data.errors ?? [])
    .map((item) => item.message)
    .filter((message): message is string => Boolean(message));
  if (reasons.length)
    throw new GithubWriteGraphqlError(
      `GitHub could not mark pull request #${prNumber} ready: ${reasons.join("; ")}`,
      reasons,
    );
  const readyPull =
    response.data.data?.markPullRequestReadyForReview?.pullRequest;
  if (!readyPull)
    throw new GithubMutationError(
      `GitHub did not confirm pull request #${prNumber} was marked ready.`,
    );
  return { title: readyPull.title ?? target.title };
}

/** Refuse a resolve request whose number, thread id or state is malformed. */
export function requireReviewThreadInput(
  prNumber: unknown,
  threadId: unknown,
  resolved: unknown,
): void {
  if (!Number.isSafeInteger(prNumber) || (prNumber as number) < 1)
    throw new GithubMutationError(
      "number must be a valid pull-request number.",
    );
  if (typeof threadId !== "string" || !threadId.trim())
    throw new GithubMutationError(
      "threadId must be a non-empty review-thread id.",
    );
  if (typeof resolved !== "boolean")
    throw new GithubMutationError("resolved must be a boolean.");
}

/**
 * Check a review thread belongs to the repository's pull request `prNumber`,
 * and whether it is already in the asked state. Reads only.
 */
export async function prepareReviewThreadResolution(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  prNumber: number,
  threadId: string,
  resolved: boolean,
  parentSignal?: AbortSignal,
): Promise<{ threadId: string; alreadyInState: boolean }> {
  requireReviewThreadInput(prNumber, threadId, resolved);
  const data = await githubGraphql<{
    node?: {
      __typename?: string;
      id?: string;
      isResolved?: boolean;
      pullRequest?: {
        number?: number;
        repository?: { nameWithOwner?: string };
      };
    } | null;
  }>(config, REVIEW_THREAD_OF, { id: threadId }, requestSignal(parentSignal));
  const node = data.node;
  if (
    node?.__typename !== "PullRequestReviewThread" ||
    node.id !== threadId ||
    node.pullRequest?.number !== prNumber ||
    node.pullRequest.repository?.nameWithOwner?.toLowerCase() !==
      `${ref.owner}/${ref.repo}`.toLowerCase()
  )
    throw new GithubMutationError(
      `Review thread does not belong to pull request ${ref.owner}/${ref.repo}#${prNumber}, or is unavailable.`,
    );
  return { threadId, alreadyInState: node.isResolved === resolved };
}

/** Resolve or reopen a thread {@link prepareReviewThreadResolution} checked. */
export async function applyReviewThreadResolution(
  config: GithubApiConfig,
  threadId: string,
  resolved: boolean,
  parentSignal?: AbortSignal,
): Promise<void> {
  const field = resolved ? "resolveReviewThread" : "unresolveReviewThread";
  const result = await sendWrite(
    (signal) =>
      githubGraphql<
        Record<
          string,
          { thread?: { id?: string; isResolved?: boolean } } | null
        >
      >(
        config,
        resolved ? RESOLVE_REVIEW_THREAD : UNRESOLVE_REVIEW_THREAD,
        { threadId },
        signal,
      ),
    parentSignal,
  );
  if (
    result[field]?.thread?.id !== threadId ||
    result[field]?.thread?.isResolved !== resolved
  )
    throw new GithubMutationError(
      "GitHub did not confirm the requested review-thread state; read the thread again before retrying.",
    );
}

/** Open pull requests based on `branch`, which keep it from being deleted. */
export async function githubOpenPullsTargeting(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  branch: string,
  parentSignal?: AbortSignal,
): Promise<number[]> {
  return requirePullRequestList<GithubPull>(
    requireData(
      await githubRequest<GithubPull[]>(
        config,
        "GET",
        `${repoApiOf(ref)}/pulls`,
        {
          // Any one is enough to keep the branch; the page only bounds how
          // many the outcome sentence names.
          query: { state: "open", base: branch, per_page: 10 },
          signal: requestSignal(parentSignal),
        },
      ),
      "open pull requests",
    ),
    "open pull requests",
  ).map((pull) => pull.number);
}

/** Open pull requests opened from this repository's `branch`. */
async function githubOpenPullsHeadedBy(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  branch: string,
  parentSignal: AbortSignal | undefined,
): Promise<number[]> {
  return requirePullRequestList<GithubPull>(
    requireData(
      await githubRequest<GithubPull[]>(
        config,
        "GET",
        `${repoApiOf(ref)}/pulls`,
        {
          // GitHub's head filter names the owner, so a fork's same-named
          // branch is not listed; the ownership check below still decides.
          query: {
            state: "open",
            head: `${ref.owner}:${branch}`,
            per_page: 10,
          },
          signal: requestSignal(parentSignal),
        },
      ),
      "open pull requests",
    ),
    "open pull requests",
  )
    .filter((pull) => headIsOwnBranch(pull, branch, ref))
    .map((pull) => pull.number);
}

/**
 * Close one pull request through the shared close sequence with GitHub's
 * requests. GitHub's PR update has no head precondition, so the exact head is
 * proven by the read immediately before the write. `hooks` reach the sequence
 * and the branch deletion's error text alike.
 */
export function githubClosePullRequest(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  prNumber: number,
  options: CloseOptions,
  hooks: Partial<GithubApplyHooks> = {},
  parentSignal?: AbortSignal,
) {
  const describe = hooks.describeError ?? errorText;
  let repositoryId: string | undefined;
  return closePullRequestWith<GithubPull>(
    prNumber,
    options,
    ref,
    {
      async read() {
        const pull = await readPullRequest(config, ref, prNumber, parentSignal);
        repositoryId ??= pull?.head?.repo?.node_id;
        return pull;
      },
      async postComment(body) {
        const res = await postIssueComment(
          config,
          ref,
          prNumber,
          body,
          parentSignal,
        );
        return res.data?.html_url ? { url: res.data.html_url } : {};
      },
      async close() {
        await sendWrite(
          (signal) =>
            githubRequest(
              config,
              "PATCH",
              `${repoApiOf(ref)}/pulls/${prNumber}`,
              { body: { state: "closed" }, signal },
            ),
          parentSignal,
        );
      },
      state: (after) => ({
        state: after?.state ?? "",
        merged: after?.merged === true || Boolean(after?.merged_at),
        headSha: after?.head?.sha ?? "",
      }),
      openPullsTargeting: (branch) =>
        githubOpenPullsTargeting(config, ref, branch, parentSignal),
      openPullsHeadedBy: (branch) =>
        githubOpenPullsHeadedBy(config, ref, branch, parentSignal),
      async removeBranch(branch, headSha) {
        if (!repositoryId)
          return {
            branchDeleted: false,
            branchDeleteError:
              "GitHub reported no repository id for the head branch, so none was deleted.",
          };
        try {
          await githubDeleteBranchAt(
            config,
            repositoryId,
            branch,
            headSha,
            requestSignal(parentSignal),
          );
          return { branchDeleted: true };
        } catch (err) {
          return { branchDeleted: false, branchDeleteError: describe(err) };
        }
      },
    },
    hooks,
  );
}
