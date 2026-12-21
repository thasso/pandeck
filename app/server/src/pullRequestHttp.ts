/**
 * HTTP surface for the Pull Requests view: GET `/api/pull-requests`, the whole
 * inventory in one request, POST `/api/pull-requests/merge` and
 * `/api/pull-requests/checkout`, its two actions, and
 * POST `/api/pull-requests/check`, the state read that answers a client whose
 * action went unanswered, POST `/api/pull-requests/refresh`, the user's
 * explicit "read the providers now", POST `/api/pull-requests/unfollow`,
 * which stops following one pull request, POST
 * `/api/pull-requests/review-jobs` (and `/retry`), the one-click Start review,
 * and POST `/api/pull-requests/replies-seen`, which marks replies to you as read.
 *
 * The GET is a local persisted-snapshot read. Provider calls belong to
 * `pullRequestInventorySync.ts`, which refreshes that cache independently of
 * whether a browser has this view open. The actions live beside it because they
 * address a pull request the same way the read does: by identity, not by card
 * or by worktree. Auth/CORS are applied centrally in `index.ts` before this
 * handler runs.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  GIT_HOSTING_PROVIDER_KINDS,
  PULL_REQUEST_MERGE_METHODS,
  type GitHostingProviderKind,
  type PullRequestInventoryResponse,
  type PullRequestMergeMethod,
  type PullRequestRepliesSeenRequest,
  type PullRequestRepliesSeenResponse,
  type PullRequestUnfollowRequest,
  type PullRequestViewCheckRequest,
  type PullRequestViewCheckoutRequest,
  type PullRequestViewMergeRequest,
} from "@assistant/shared";
import type { PullRequestReviewJobStartRequest } from "@assistant/shared/pullRequestReviewJobs";
import { BACKGROUND_PR_SYNC_ENABLED } from "./config.ts";
import { errorText } from "./errors.ts";
import {
  readJsonBody,
  sendJson as json,
  type HeaderFactory,
} from "./httpJson.ts";
import {
  pullRequestInventoryResponse,
  readPullRequestInventorySnapshot,
} from "./pullRequestInventorySnapshot.ts";
import {
  refreshPullRequestInventoryNow,
  refreshPullRequestInventorySnapshot,
  unfollowPullRequestInInventory,
} from "./pullRequestInventorySync.ts";
import { readPullRequestConversation } from "./pullRequestConversation.ts";
import { followKey } from "./pullRequestFollows.ts";
import { followViewer } from "./pullRequestInventory.ts";
import {
  markRepliesSeen,
  MAX_REPLY_ID_LENGTH,
  unlistedReplyIds,
} from "./pullRequestRepliesSeen.ts";
import { checkoutPullRequestFromView } from "./pullRequestViewCheckout.ts";
import {
  retryPullRequestReviewJob,
  startPullRequestReviewJob,
} from "./pullRequestReviewJobRunner.ts";
import {
  checkPullRequestFromView,
  mergePullRequestFromView,
  PullRequestViewMergeError,
} from "./pullRequestViewMerge.ts";

const MAX_BODY_BYTES = 16 * 1024;

export async function handlePullRequestApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  headers: HeaderFactory,
): Promise<void> {
  if (url.pathname === "/api/pull-requests/merge") {
    await handleMerge(req, res, headers);
    return;
  }
  if (url.pathname === "/api/pull-requests/check") {
    await handleCheck(req, res, headers);
    return;
  }
  if (url.pathname === "/api/pull-requests/checkout") {
    await handleCheckout(req, res, headers);
    return;
  }
  if (url.pathname === "/api/pull-requests/review-jobs") {
    await handleStartReviewJob(req, res, headers);
    return;
  }
  if (url.pathname === "/api/pull-requests/review-jobs/retry") {
    await handleRetryReviewJob(req, res, headers);
    return;
  }
  if (url.pathname === "/api/pull-requests/refresh") {
    await handleRefresh(req, res, headers);
    return;
  }
  if (url.pathname === "/api/pull-requests/unfollow") {
    await handleUnfollow(req, res, headers);
    return;
  }
  if (url.pathname === "/api/pull-requests/replies-seen") {
    await handleRepliesSeen(req, res, headers);
    return;
  }
  if (url.pathname === "/api/pull-requests/conversation") {
    await handleConversation(req, res, url, headers);
    return;
  }
  if (url.pathname !== "/api/pull-requests") {
    json(req, res, headers, 404, { error: "Not found" });
    return;
  }
  if (req.method !== "GET") {
    json(req, res, headers, 405, { error: "Method not allowed" });
    return;
  }
  try {
    const snapshot = readPullRequestInventorySnapshot();
    if (!snapshot) {
      json(req, res, headers, 200, {
        status: "cold",
        items: [],
        fetchedAt: null,
      } satisfies PullRequestInventoryResponse);
      return;
    }
    json(
      req,
      res,
      headers,
      200,
      pullRequestInventoryResponse(
        snapshot,
      ) satisfies PullRequestInventoryResponse,
    );
  } catch (err) {
    json(req, res, headers, 500, { error: errorText(err) });
  }
}

async function handleMerge(
  req: IncomingMessage,
  res: ServerResponse,
  headers: HeaderFactory,
): Promise<void> {
  if (req.method !== "POST") {
    json(req, res, headers, 405, { error: "Method not allowed" });
    return;
  }
  let request: PullRequestViewMergeRequest;
  try {
    request = parseMergeRequest(await readJsonBody(req, MAX_BODY_BYTES));
  } catch (err) {
    json(req, res, headers, 400, { error: errorText(err) });
    return;
  }
  await answer(req, res, headers, () =>
    runThenRefreshInventory(() => mergePullRequestFromView(request)),
  );
}

/**
 * `POST /api/pull-requests/check` — what this pull request is, under its lock.
 * A POST because it takes that lock, not because it writes: it attempts
 * nothing, which is exactly why a client whose merge went unanswered can always
 * get an answer out of it.
 */
async function handleCheck(
  req: IncomingMessage,
  res: ServerResponse,
  headers: HeaderFactory,
): Promise<void> {
  if (req.method !== "POST") {
    json(req, res, headers, 405, { error: "Method not allowed" });
    return;
  }
  let request: PullRequestViewCheckRequest;
  try {
    request = parseCheckRequest(await readJsonBody(req, MAX_BODY_BYTES));
  } catch (err) {
    json(req, res, headers, 400, { error: errorText(err) });
    return;
  }
  await answer(req, res, headers, () => checkPullRequestFromView(request));
}

/**
 * `POST /api/pull-requests/checkout` — create or update the local worktree for
 * this pull request, the local half of the review workflow. Same identity, same
 * lock, and its git refusals travel as DATA in the 200: a dirty or diverged
 * checkout is a fact about this pull request, not a failed request.
 */
async function handleCheckout(
  req: IncomingMessage,
  res: ServerResponse,
  headers: HeaderFactory,
): Promise<void> {
  if (req.method !== "POST") {
    json(req, res, headers, 405, { error: "Method not allowed" });
    return;
  }
  let request: PullRequestViewCheckoutRequest;
  try {
    request = parseIdentity(await readJsonBody(req, MAX_BODY_BYTES));
  } catch (err) {
    json(req, res, headers, 400, { error: errorText(err) });
    return;
  }
  // The answer does NOT wait for the inventory rebuild: Review opens its draft
  // at once and waits on exactly this response, so every second here is a
  // second the user stares at "Preparing checkout". The checkout joins itself
  // in the persisted snapshot before answering (`inventoryChanged`), which is
  // what a following local GET needs; the rebuild only catches up the rest.
  await answer(req, res, headers, () =>
    runThenStartInventoryRefresh(() => checkoutPullRequestFromView(request)),
  );
}

/**
 * `POST /api/pull-requests/unfollow` — stop following one pull request. Local
 * only: the follow record and the snapshot change, no provider is asked.
 */
async function handleUnfollow(
  req: IncomingMessage,
  res: ServerResponse,
  headers: HeaderFactory,
): Promise<void> {
  if (req.method !== "POST") {
    json(req, res, headers, 405, { error: "Method not allowed" });
    return;
  }
  let request: PullRequestUnfollowRequest;
  try {
    request = parseIdentity(await readJsonBody(req, MAX_BODY_BYTES));
  } catch (err) {
    json(req, res, headers, 400, { error: errorText(err) });
    return;
  }
  await answer(req, res, headers, async () =>
    unfollowPullRequestInInventory(request),
  );
}

/**
 * `POST /api/pull-requests/review-jobs` — Start review: answer at once with
 * the durable job for this pull request and head, new or already there. Its
 * progress travels on the `pullRequestReviewJobs` topic, never on this reply.
 */
async function handleStartReviewJob(
  req: IncomingMessage,
  res: ServerResponse,
  headers: HeaderFactory,
): Promise<void> {
  if (req.method !== "POST") {
    json(req, res, headers, 405, { error: "Method not allowed" });
    return;
  }
  let request: PullRequestReviewJobStartRequest;
  try {
    const body = await readJsonBody(req, MAX_BODY_BYTES);
    const headSha = ((body ?? {}) as Record<string, unknown>)["headSha"];
    if (typeof headSha !== "string" || !/^[0-9a-f]{7,64}$/i.test(headSha))
      throw new Error("Invalid headSha: expected a commit id.");
    request = { ...parseIdentity(body), headSha: headSha.toLowerCase() };
  } catch (err) {
    json(req, res, headers, 400, { error: errorText(err) });
    return;
  }
  await answer(req, res, headers, async () =>
    startPullRequestReviewJob(request),
  );
}

/** `POST /api/pull-requests/review-jobs/retry` — run a refused or failed job again. */
async function handleRetryReviewJob(
  req: IncomingMessage,
  res: ServerResponse,
  headers: HeaderFactory,
): Promise<void> {
  if (req.method !== "POST") {
    json(req, res, headers, 405, { error: "Method not allowed" });
    return;
  }
  let id: string;
  try {
    const raw = (
      ((await readJsonBody(req, MAX_BODY_BYTES)) ?? {}) as Record<
        string,
        unknown
      >
    )["id"];
    if (typeof raw !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(raw))
      throw new Error("Invalid review job id.");
    id = raw;
  } catch (err) {
    json(req, res, headers, 400, { error: errorText(err) });
    return;
  }
  await answer(req, res, headers, async () => retryPullRequestReviewJob(id));
}

/**
 * `POST /api/pull-requests/replies-seen` — mark replies to you as read, for
 * the account proven NOW, against the head the client saw them beside. Local
 * only: the read-state store changes, the snapshot does not (every answer binds
 * read state as it is served), and no provider is asked. With `unlisted`, the
 * replies found over the cap are marked too: the client never holds their ids,
 * so they are read from the snapshot's item, on that head only.
 */
async function handleRepliesSeen(
  req: IncomingMessage,
  res: ServerResponse,
  headers: HeaderFactory,
): Promise<void> {
  if (req.method !== "POST") {
    json(req, res, headers, 405, { error: "Method not allowed" });
    return;
  }
  let request: PullRequestRepliesSeenRequest;
  try {
    request = parseRepliesSeenRequest(await readJsonBody(req, MAX_BODY_BYTES));
  } catch (err) {
    json(req, res, headers, 400, { error: errorText(err) });
    return;
  }
  await answer(
    req,
    res,
    headers,
    async (): Promise<PullRequestRepliesSeenResponse> => {
      const viewer = followViewer(request.provider, request.repositoryKey);
      const ids = request.unlisted
        ? [...request.ids, ...unlistedIdsOf(request, viewer)]
        : request.ids;
      return {
        recorded:
          ids.length > 0 &&
          markRepliesSeen(request, viewer, request.headSha, ids),
      };
    },
  );
}

/** The snapshot item's unlisted reply ids on the request's head, if any. */
function unlistedIdsOf(
  request: PullRequestRepliesSeenRequest,
  viewer: ReturnType<typeof followViewer>,
): string[] {
  const key = followKey(request);
  const item = Object.values(readPullRequestInventorySnapshot()?.projects ?? {})
    .flatMap((project) => project.items)
    .find((candidate) => followKey(candidate) === key);
  return unlistedReplyIds(item, viewer, request.headSha);
}

/** Most reply ids one mark-read names: a pull request's two capped parts. */
const MAX_SEEN_IDS = 100;

/** The identity, the head the replies were shown beside, and their ids. */
function parseRepliesSeenRequest(body: unknown): PullRequestRepliesSeenRequest {
  const identity = parseIdentity(body);
  const value = (body ?? {}) as Record<string, unknown>;
  const headSha = value["headSha"];
  if (typeof headSha !== "string" || !/^[0-9a-f]{40}$/i.test(headSha))
    throw new Error("Invalid headSha: expected a 40-hex commit.");
  const unlisted = value["unlisted"];
  if (unlisted !== undefined && unlisted !== true)
    throw new Error("Invalid unlisted: expected true when present.");
  const ids = value["ids"];
  if (
    !Array.isArray(ids) ||
    (ids.length === 0 && !unlisted) ||
    ids.length > MAX_SEEN_IDS ||
    !ids.every(
      (id) =>
        typeof id === "string" &&
        id.length > 0 &&
        id.length <= MAX_REPLY_ID_LENGTH,
    )
  )
    throw new Error(
      `Invalid ids: expected up to ${MAX_SEEN_IDS} reply ids, at least one without unlisted.`,
    );
  return {
    ...identity,
    headSha: headSha.toLowerCase(),
    ids: ids as string[],
    ...(unlisted ? { unlisted: true as const } : {}),
  };
}

/**
 * `GET /api/pull-requests/conversation` — the detail page's live read of one
 * pull request's description, conversation, threads and checks, addressed by
 * the same four components as the actions (query parameters). `fresh=1`
 * skips the short server cache.
 */
/**
 * Rebuild the inventory from the providers, skipping their caches, and answer
 * with the snapshot it wrote — the same body `GET /api/pull-requests` serves.
 */
async function handleRefresh(
  req: IncomingMessage,
  res: ServerResponse,
  headers: HeaderFactory,
): Promise<void> {
  if (req.method !== "POST") {
    json(req, res, headers, 405, { error: "Method not allowed" });
    return;
  }
  await answer(req, res, headers, refreshPullRequestInventoryNow);
}

async function handleConversation(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  headers: HeaderFactory,
): Promise<void> {
  if (req.method !== "GET") {
    json(req, res, headers, 405, { error: "Method not allowed" });
    return;
  }
  let request: PullRequestViewCheckRequest;
  try {
    const number = Number(url.searchParams.get("number"));
    request = parseIdentity({
      projectId: url.searchParams.get("projectId") ?? undefined,
      provider: url.searchParams.get("provider") ?? undefined,
      repositoryKey: url.searchParams.get("repositoryKey") ?? undefined,
      number: Number.isFinite(number) ? number : undefined,
    });
  } catch (err) {
    json(req, res, headers, 400, { error: errorText(err) });
    return;
  }
  await answer(req, res, headers, () =>
    readPullRequestConversation(request, {
      fresh: url.searchParams.get("fresh") === "1",
    }),
  );
}

/**
 * Give a mutation's background refresh a short chance to land before the
 * client performs its following local GET. Merge keeps this wait: its answer
 * changes PROVIDER state (an open pull request leaves the list), which only the
 * rebuild can show, and the client refetches the moment the merge answers.
 * Never hold an already-completed provider mutation open for a whole inventory
 * fan-out, and never let cache bookkeeping report that mutation as failed.
 */
async function runThenRefreshInventory<T>(run: () => Promise<T>): Promise<T> {
  const result = await run();
  const refresh = startInventoryRefresh();
  if (!refresh) return result;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 2_000);
    timer.unref?.();
  });
  await Promise.race([refresh, deadline]);
  if (timer) clearTimeout(timer);
  return result;
}

/**
 * The same background refresh, without holding the answer for it. For an
 * action whose own answer already carries what the client needs next, and which
 * writes its local effect into the snapshot itself (the review checkout).
 */
async function runThenStartInventoryRefresh<T>(
  run: () => Promise<T>,
): Promise<T> {
  const result = await run();
  void startInventoryRefresh();
  return result;
}

/** Start the coalesced provider rebuild; its failure is only logged. */
function startInventoryRefresh(): Promise<void> | undefined {
  if (!BACKGROUND_PR_SYNC_ENABLED) return undefined;
  return refreshPullRequestInventorySnapshot().then(
    () => undefined,
    (err: unknown) =>
      console.warn(
        "[pull-requests] post-action inventory refresh failed:",
        errorText(err),
      ),
  );
}

/** One status classification for both, so they cannot disagree about a refusal. */
async function answer(
  req: IncomingMessage,
  res: ServerResponse,
  headers: HeaderFactory,
  run: () => Promise<unknown>,
): Promise<void> {
  try {
    json(req, res, headers, 200, await run());
  } catch (err) {
    const message = errorText(err);
    json(
      req,
      res,
      headers,
      err instanceof PullRequestViewMergeError
        ? err.status
        : // The mutation lock's refusal: another surface owns this pull request
          // right now, and the loser is refused rather than queued.
          /is busy:/i.test(message)
          ? 409
          : 500,
      { error: message },
    );
  }
}

/**
 * The whole identity, REQUIRED: a body missing one of its four components
 * addresses more than one pull request, which is the confusion
 * `pullRequestIdentity.ts` exists to prevent. Shared by both entry points,
 * because both address a pull request the same way.
 */
function parseIdentity(body: unknown): PullRequestViewCheckRequest {
  const value = (body ?? {}) as Record<string, unknown>;
  const text = (field: string): string => {
    const raw = value[field];
    if (typeof raw !== "string" || !raw.trim())
      throw new Error(`Invalid pull request identity: ${field} is required.`);
    return raw.trim();
  };
  const provider = text("provider");
  if (!GIT_HOSTING_PROVIDER_KINDS.some((kind) => kind === provider))
    throw new Error(`Unknown git hosting provider: ${provider}.`);
  const number = value["number"];
  if (typeof number !== "number" || !Number.isInteger(number) || number <= 0)
    throw new Error("Invalid pull request number.");
  return {
    projectId: text("projectId"),
    provider: provider as GitHostingProviderKind,
    repositoryKey: text("repositoryKey").toLowerCase(),
    number,
  };
}

/** The identity, plus the merge request a pending merge named, when any. */
function parseCheckRequest(body: unknown): PullRequestViewCheckRequest {
  const identity = parseIdentity(body);
  const raw = ((body ?? {}) as Record<string, unknown>)["mergeRequestId"];
  if (raw === undefined) return identity;
  // An opaque provider id that ends up in a URL path segment.
  if (typeof raw !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(raw))
    throw new Error("Invalid mergeRequestId.");
  return { ...identity, mergeRequestId: raw };
}

/** The identity plus everything the merge decides; every field validated. */
function parseMergeRequest(body: unknown): PullRequestViewMergeRequest {
  const value = (body ?? {}) as Record<string, unknown>;
  const flag = (field: string): boolean | undefined => {
    const raw = value[field];
    if (raw === undefined) return undefined;
    if (typeof raw !== "boolean")
      throw new Error(`Invalid ${field}: expected a boolean.`);
    return raw;
  };
  const identity = parseIdentity(body);
  const method = value["method"];
  if (
    method !== undefined &&
    !PULL_REQUEST_MERGE_METHODS.some((known) => known === method)
  )
    throw new Error("Invalid merge method: choose squash, merge or rebase.");
  const deleteRemoteBranch = flag("deleteRemoteBranch");
  const removeWorktree = flag("removeWorktree");
  const forceRemoveWorktree = flag("forceRemoveWorktree");
  return {
    ...identity,
    ...(method ? { method: method as PullRequestMergeMethod } : {}),
    ...(deleteRemoteBranch !== undefined ? { deleteRemoteBranch } : {}),
    ...(removeWorktree !== undefined ? { removeWorktree } : {}),
    ...(forceRemoveWorktree !== undefined ? { forceRemoveWorktree } : {}),
  };
}
