/**
 * The Pull Requests view's reads — `GET /api/pull-requests`, the inventory, and
 * `GET /api/pull-requests/conversation`, one pull request's description,
 * conversation and checks for its detail page — its writes:
 * `POST /api/pull-requests/merge` and `POST /api/pull-requests/checkout` — and
 * `POST /api/pull-requests/refresh`, the user's "read the providers now",
 * `POST /api/pull-requests/unfollow`, which stops following one pull request,
 * the one-click review job's start and retry
 * (`POST /api/pull-requests/review-jobs`, `…/review-jobs/retry`), and
 * `POST /api/pull-requests/replies-seen`, which marks replies to you read.
 *
 * Not worktree endpoints, so they do not live in `worktrees.ts`. The server
 * builds the whole inventory — selection, CI, review, mergeability and the
 * local join ids — in a persisted snapshot refreshed by the server in the
 * background (`docs/pull-requests.md`), so the client makes exactly this local
 * request and joins the ids against lists it already holds. The write addresses
 * a pull request the same way the read reports it:
 * by the four-component identity, with everything else re-derived server-side.
 */
import type {
  PullRequestConversationResponse,
  PullRequestInventoryResponse,
  PullRequestRepliesSeenRequest,
  PullRequestRepliesSeenResponse,
  PullRequestUnfollowRequest,
  PullRequestUnfollowResponse,
  PullRequestViewCheckRequest,
  PullRequestViewCheckResponse,
  PullRequestViewCheckoutRequest,
  PullRequestViewCheckoutResponse,
  PullRequestViewMergeRequest,
  PullRequestViewMergeResponse,
} from "@assistant/shared";
import type {
  PullRequestReviewJobResponse,
  PullRequestReviewJobRetryRequest,
  PullRequestReviewJobStartRequest,
} from "@assistant/shared/pullRequestReviewJobs";
import { authHeaders, serverHttpOrigin } from "./serverOrigin.ts";

export async function fetchPullRequestInventory(
  signal?: AbortSignal,
): Promise<PullRequestInventoryResponse> {
  return json(
    await fetch(`${serverHttpOrigin()}/api/pull-requests`, {
      headers: { ...authHeaders() },
      ...(signal ? { signal } : {}),
    }),
  );
}

/**
 * Rebuild the inventory from the providers now, past the server's provider
 * caches, and answer with the snapshot that build wrote. Slow by nature (one
 * provider read per registered repository); the poll never calls it.
 */
export async function refreshPullRequestInventory(): Promise<PullRequestInventoryResponse> {
  return json(
    await fetch(`${serverHttpOrigin()}/api/pull-requests/refresh`, {
      method: "POST",
      headers: { ...authHeaders() },
    }),
  );
}

/**
 * One pull request's description, conversation, review threads and head checks,
 * read live by the server (briefly cached there). `fresh` skips that cache, for
 * an explicit refresh.
 */
export async function fetchPullRequestConversation(
  target: PullRequestViewCheckRequest,
  options: { fresh?: boolean; signal?: AbortSignal } = {},
): Promise<PullRequestConversationResponse> {
  const query = new URLSearchParams({
    projectId: target.projectId,
    provider: target.provider,
    repositoryKey: target.repositoryKey,
    number: String(target.number),
    ...(options.fresh ? { fresh: "1" } : {}),
  });
  return json(
    await fetch(
      `${serverHttpOrigin()}/api/pull-requests/conversation?${query}`,
      {
        headers: { ...authHeaders() },
        ...(options.signal ? { signal: options.signal } : {}),
      },
    ),
  );
}

/**
 * A request the SERVER answered, with a refusal. It is a different fact from a
 * request that never came back, and the difference decides what a surface may
 * say: the endpoint performs no side effect it cannot report, so an answered
 * refusal means nothing landed, while a dropped response means the action's
 * outcome is UNKNOWN and must not be re-offered as though it had not run.
 */
export class PullRequestApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "PullRequestApiError";
  }
}

/**
 * Merge & clean up. A 200 reports what each PHASE did — a cleanup that refused
 * still answers here, beside a merge that landed — so an answered refusal of
 * the whole action throws `PullRequestApiError`, and anything else that throws
 * (no response, an aborted or failed connection) left the outcome unknown.
 */
export async function mergePullRequestFromView(
  request: PullRequestViewMergeRequest,
): Promise<PullRequestViewMergeResponse> {
  return json(
    await fetch(`${serverHttpOrigin()}/api/pull-requests/merge`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify(request),
    }),
  );
}

/**
 * What this pull request IS, read under its own mutation lock. The answer a
 * client whose merge went unanswered needs: it attempts nothing, so unlike a
 * re-issued merge it cannot be refused by a guard that has since turned against
 * the merge (a draft, a conflict, a method the repository stopped allowing) —
 * and acquiring the lock proves the unanswered request has finished.
 */
export async function checkPullRequestFromView(
  request: PullRequestViewCheckRequest,
): Promise<PullRequestViewCheckResponse> {
  return json(
    await fetch(`${serverHttpOrigin()}/api/pull-requests/check`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify(request),
    }),
  );
}

/**
 * The review workflow's local half: create or update the worktree that stands
 * on this pull request's head branch.
 *
 * A 200 always describes what happened, including "nothing, and here is why":
 * a dirty or diverged checkout, a head that is not on this remote, two
 * checkouts on the branch. Those are outcomes of the pull request, not failures
 * of the request, so they arrive as `outcome.status === "refused"` and are
 * rendered on the object. A throw is a request that was refused outright (a
 * busy pull request, an identity that resolves to nothing) or never answered.
 */
export async function checkoutPullRequestFromView(
  request: PullRequestViewCheckoutRequest,
): Promise<PullRequestViewCheckoutResponse> {
  return json(
    await fetch(`${serverHttpOrigin()}/api/pull-requests/checkout`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify(request),
    }),
  );
}

/**
 * Stop following one pull request (`docs/pull-requests.md#follows`). Local to
 * the server: no provider is asked. On success it answers whether there was a
 * follow to drop, and the snapshot already reflects it. If the server cannot
 * record the unfollow, this throws and the follow stays in place.
 */
export async function unfollowPullRequestFromView(
  request: PullRequestUnfollowRequest,
): Promise<PullRequestUnfollowResponse> {
  return json(
    await fetch(`${serverHttpOrigin()}/api/pull-requests/unfollow`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify(request),
    }),
  );
}

/**
 * Start review: the durable job for this pull request and head, new or the
 * one a press already created. The reply names the job; its progress arrives
 * on the `pullRequestReviewJobs` topic, never here.
 */
export async function startPullRequestReviewJob(
  request: PullRequestReviewJobStartRequest,
): Promise<PullRequestReviewJobResponse> {
  return postJson("/api/pull-requests/review-jobs", request);
}

/** Run a refused or failed review job again. */
export async function retryPullRequestReviewJob(
  request: PullRequestReviewJobRetryRequest,
): Promise<PullRequestReviewJobResponse> {
  return postJson("/api/pull-requests/review-jobs/retry", request);
}

/**
 * Mark exactly these reply ids read on this head
 * (`docs/pull-requests.md#replies-to-you`). `recorded: false` means the server
 * could not store it (no proven login, an unwritable store), so the reply stays
 * unread.
 */
export async function markPullRequestRepliesSeen(
  request: PullRequestRepliesSeenRequest,
): Promise<PullRequestRepliesSeenResponse> {
  return postJson("/api/pull-requests/replies-seen", request);
}

async function postJson<T>(path: string, request: unknown): Promise<T> {
  return json(
    await fetch(`${serverHttpOrigin()}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify(request),
    }),
  );
}

async function json<T>(res: Response): Promise<T> {
  const body: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = (body as { error?: unknown }).error;
    throw new PullRequestApiError(
      typeof error === "string" ? error : `Request failed (${res.status})`,
      res.status,
    );
  }
  return body as T;
}
