/**
 * The eight GitHub pull-request writes as operations, edge-safe. Each has a
 * prepare (the proposal's checks and the reads it makes) and an apply (the
 * writes, plus only the reads today's apply already makes between them).
 * Pandeck's tools turn prepared fields into cards and its approval executors
 * run the applies over the provider from `gitHosting.ts`; the edge runs both
 * in one call over {@link githubPullRequestPort}. `forgejo_edit_pull_request`
 * and `forgejo_close_pull_request` share the edit and close operations.
 *
 * Ready and resolve run differently on the two sides. Pandeck reads and writes
 * in its executor (`applyReady`, `applyResolveThread`, request order unchanged);
 * the edge reads in its prepare (`prepareGithubReady`,
 * `prepareGithubResolveThread`) so that only the write is left for its apply.
 *
 * Hooks inject what differs between the two sides:
 * - `describeError` formats a failing step before it is combined with steps
 *   that already landed. The default is the error's own message, Pandeck's text.
 * - `stopBefore` is the edge runner's cutoff, asked after an awaited step and
 *   before the next write. Its refusal is thrown as is, never as a failed write.
 * - `lock` is Pandeck's hosted mutation lock, held exactly where Pandeck holds
 *   it: around a retarget and around a whole close. The edge passes none.
 * - `snapshot` (edit) and `resolveSelf` (assign) serve the prepare.
 */
import type {
  GithubPrInlineCommentDisplay,
  GithubPrReviewEvent,
  GithubPullRequestApprovalBody,
  PullRequestCloseResult,
} from "@assistant/shared/githubMutation";
import { GITHUB_WEB_BASE, type GithubApiConfig } from "./githubClient.ts";
import {
  cleanLogins,
  isSelfAlias,
  normalizeNames,
} from "./githubMutationNames.ts";
import {
  GithubMutationError,
  type GithubApplyHooks,
} from "./githubMutationErrors.ts";
import {
  applyMarkReady,
  applyReviewThreadResolution,
  commentPullRequest,
  createPullRequest,
  editPullRequestBody,
  githubClosePullRequest,
  githubPullRequestState,
  markReadyTarget,
  prepareReviewThreadResolution,
  readPullRequest,
  replyToReviewComment,
  requireReviewThreadInput,
  retargetPullRequest,
  submitPullRequestReview,
  updateAssignees,
  updateReviewers,
} from "./githubPullRequestWrites.ts";
import type { CloseOptions } from "./pullRequestCloseSequence.ts";
import { errorText } from "./errors.ts";

/** The repository the operations act in. */
interface GithubRepoRef {
  owner: string;
  repo: string;
}

/** The pull-request state the operations check. */
interface PullRequestState {
  state: string;
  merged: boolean;
  draft: boolean;
  headSha: string;
  headBranch: string;
  baseBranch: string;
}

/**
 * The provider calls the operations need. Pandeck passes its
 * `GitHostingProvider` (GitHub's or Forgejo's); the edge passes
 * {@link githubPullRequestPort}.
 */
export interface PullRequestWritePort {
  repoWebUrl: string;
  pullRequestDetail(prNumber: number): Promise<PullRequestState | null>;
  createPullRequest(input: {
    title: string;
    body?: string;
    head: string;
    base: string;
    draft?: boolean;
  }): Promise<{ number?: number; url?: string }>;
  retargetPullRequest(prNumber: number, base: string): Promise<void>;
  editPullRequestBody(
    prNumber: number,
    body: string,
  ): Promise<{ url?: string }>;
  submitPullRequestReview(
    prNumber: number,
    input: {
      event?: GithubPrReviewEvent;
      body?: string;
      comments?: GithubPrInlineCommentDisplay[];
    },
  ): Promise<{ url?: string }>;
  commentPullRequest(prNumber: number, body: string): Promise<{ url?: string }>;
  replyToPullRequestReviewComment?(
    prNumber: number,
    commentId: number,
    body: string,
  ): Promise<{ url?: string }>;
  updatePullRequestReviewers?(
    prNumber: number,
    input: { action: "add" | "remove"; users?: string[]; teams?: string[] },
  ): Promise<{ url?: string }>;
  updatePullRequestAssignees?(
    prNumber: number,
    input: { action: "add" | "remove"; names: string[] },
  ): Promise<{ url?: string }>;
  closePullRequest(
    prNumber: number,
    options: CloseOptions,
  ): Promise<PullRequestCloseResult>;
}

/** Pandeck's provider, which runs ready and resolve as one call each. */
interface PullRequestProviderPort extends PullRequestWritePort {
  markPullRequestReady(prNumber: number): Promise<unknown>;
  setPullRequestReviewThreadResolved?(
    prNumber: number,
    threadId: string,
    resolved: boolean,
  ): Promise<void>;
}

/** What an apply may be given; none of it means Pandeck's behavior. */
export interface PullRequestApplyHooks extends Partial<GithubApplyHooks> {
  /** Run one write under the pull request's mutation lock. */
  lock?<T>(what: string, run: () => Promise<T>): Promise<T>;
}

type OperationResult = { resultSummary: string; resultUrl?: string };

function githubRepoWebUrl(ref: GithubRepoRef): string {
  return `${GITHUB_WEB_BASE}/${ref.owner}/${ref.repo}`;
}

/** The text of a failure, naming the steps that landed before it. */
function withApplied(text: string, applied: readonly string[]): string {
  return applied.length
    ? `${text} — already applied: ${applied.join("; ")}`
    : text;
}

/** Refuse the next write when the caller's time ran out. Never a write error. */
function stopIfAsked(
  hooks: PullRequestApplyHooks,
  applied: readonly string[],
): void {
  const stop = hooks.stopBefore?.();
  if (stop) throw new GithubMutationError(withApplied(stop, applied));
}

/** A write failed after `applied` landed: describe it, then name them. */
function partialFailure(
  hooks: PullRequestApplyHooks,
  error: unknown,
  applied: readonly string[],
): GithubMutationError {
  return new GithubMutationError(
    withApplied((hooks.describeError ?? errorText)(error), applied),
  );
}

function runLocked<T>(
  hooks: PullRequestApplyHooks,
  what: string,
  run: () => Promise<T>,
): Promise<T> {
  return hooks.lock ? hooks.lock(what, run) : run();
}

function refuseNumber(): never {
  throw new GithubMutationError("number must be a valid pull-request number.");
}

/** A pull-request number that must already be a whole number. */
function wholeNumber(value: number): number {
  if (!Number.isInteger(value) || value < 1) refuseNumber();
  return value;
}

/** A pull-request number whose fraction, if any, is dropped. */
function truncatedNumber(value: number): number {
  if (!Number.isFinite(value) || value < 1) refuseNumber();
  return Math.trunc(value);
}

/**
 * The provider calls over the GitHub request core, for the edge. Every request
 * gets its own timeout under `signal`; `hooks` reach the close sequence.
 */
export function githubPullRequestPort(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  hooks: Partial<GithubApplyHooks> = {},
  signal?: AbortSignal,
): PullRequestWritePort {
  return {
    repoWebUrl: githubRepoWebUrl(ref),
    async pullRequestDetail(prNumber) {
      const pull = await readPullRequest(config, ref, prNumber, signal);
      return pull ? githubPullRequestState(pull) : null;
    },
    async createPullRequest(input) {
      const pull = await createPullRequest(config, ref, input, signal);
      return { number: pull.number, url: pull.html_url };
    },
    retargetPullRequest: (prNumber, base) =>
      retargetPullRequest(config, ref, prNumber, base, signal),
    editPullRequestBody: (prNumber, body) =>
      editPullRequestBody(config, ref, prNumber, body, signal),
    submitPullRequestReview: (prNumber, input) =>
      submitPullRequestReview(config, ref, prNumber, input, signal),
    commentPullRequest: (prNumber, body) =>
      commentPullRequest(config, ref, prNumber, body, signal),
    replyToPullRequestReviewComment: (prNumber, commentId, body) =>
      replyToReviewComment(config, ref, prNumber, commentId, body, signal),
    updatePullRequestReviewers: (prNumber, input) =>
      updateReviewers(config, ref, prNumber, input, signal),
    updatePullRequestAssignees: (prNumber, input) =>
      updateAssignees(config, ref, prNumber, input, signal),
    closePullRequest: (prNumber, options) =>
      githubClosePullRequest(config, ref, prNumber, options, hooks, signal),
  };
}

// --- create -------------------------------------------------------------

export function prepareCreate(params: {
  title: string;
  head: string;
  base: string;
  body?: string;
  draft?: boolean;
}) {
  const title = params.title.trim();
  const head = params.head.trim();
  const base = params.base.trim();
  if (!title)
    throw new GithubMutationError(
      "title must be a non-empty pull-request title.",
    );
  if (!head || !base)
    throw new GithubMutationError("head and base branches are required.");
  const prBody = params.body?.trim() || undefined;
  return {
    title,
    head,
    base,
    ...(prBody !== undefined ? { prBody } : {}),
    draft: params.draft === true,
  };
}

/** Open the pull request; its number lands on `b.resultNumber`. */
export async function applyCreate(
  port: PullRequestWritePort,
  b: GithubPullRequestApprovalBody,
): Promise<OperationResult> {
  const created = await port.createPullRequest({
    title: b.title!,
    head: b.head!,
    base: b.base!,
    body: b.prBody ?? "",
    draft: b.draft === true,
  });
  if (created.number !== undefined) b.resultNumber = created.number;
  return {
    resultSummary: created.number
      ? `Opened pull request #${created.number}`
      : "Opened pull request",
    ...(created.url !== undefined ? { resultUrl: created.url } : {}),
  };
}

// --- edit ---------------------------------------------------------------

/**
 * Validate an edit: a replacement description, a new base, or both. With a
 * description, `snapshot` may read the one it replaces for the card; the edge
 * passes none, so it reads nothing.
 */
export async function prepareEdit(
  params: { number: number; body?: string; base?: string },
  hooks: { snapshot?(): Promise<string | undefined> } = {},
) {
  const pullNumber = wholeNumber(params.number);
  const base = params.base?.trim();
  if (params.base !== undefined && !base)
    throw new GithubMutationError(
      "base must name a branch; omit it to keep the base.",
    );
  if (params.body === undefined && !base)
    throw new GithubMutationError("Provide a body, a base, or both.");
  // A base-only retarget replaces no text, so there is nothing to compare.
  const previousPrBody =
    params.body === undefined ? undefined : await hooks.snapshot?.();
  return {
    fields: {
      pullNumber,
      ...(params.body !== undefined ? { prBody: params.body } : {}),
      ...(base ? { base } : {}),
      ...(previousPrBody !== undefined ? { previousPrBody } : {}),
    },
    title: base ? "Edit pull request base" : "Edit pull request description",
    what: [
      ...(base ? [`a retarget onto ${base}`] : []),
      ...(params.body !== undefined ? ["a description edit"] : []),
    ].join(" and "),
  };
}

/**
 * Retarget (under `lock`, the one every managed merge, close and retarget of
 * the pull request also holds, so an approved retarget cannot land between a
 * merge's identity read and the merge), then replace the description without
 * the lock: a description is not a merge decision. A description that fails
 * after the base landed names the retarget rather than reading as "nothing
 * happened". `pullUrl` is the answer's link unless the edit returns one.
 */
export async function applyEdit(
  port: PullRequestWritePort,
  b: { pullNumber?: number; prBody?: string; base?: string },
  pullUrl: string,
  hooks: PullRequestApplyHooks = {},
): Promise<{ resultUrl: string; resultSummary: string }> {
  if (
    typeof b.pullNumber !== "number" ||
    (typeof b.prBody !== "string" && !b.base)
  )
    throw new GithubMutationError(
      "Edit proposal is missing its pull-request number or its changes.",
    );
  const prNumber = b.pullNumber;
  const applied: string[] = [];
  if (b.base) {
    const base = b.base;
    await runLocked(hooks, "an approved base edit", () =>
      port.retargetPullRequest(prNumber, base),
    );
    applied.push(`Retargeted #${prNumber} onto ${base}`);
  }
  let resultUrl: string | undefined;
  if (typeof b.prBody === "string") {
    if (applied.length) stopIfAsked(hooks, applied);
    try {
      resultUrl = (await port.editPullRequestBody(prNumber, b.prBody)).url;
    } catch (error) {
      throw partialFailure(hooks, error, applied);
    }
    applied.push(`Updated description on #${prNumber}`);
  }
  return {
    resultUrl: pullUrl,
    resultSummary: applied.join("; "),
    ...(resultUrl !== undefined ? { resultUrl } : {}),
  };
}

// --- ready --------------------------------------------------------------

export function prepareReady(params: { number: number }) {
  return { pullNumber: wholeNumber(params.number) };
}

function requireOpenDraft(
  detail: PullRequestState | null,
  prNumber: number,
): void {
  if (!detail || detail.state !== "open" || detail.merged || !detail.draft)
    throw new GithubMutationError(
      `Pull request #${prNumber} is not an open draft; nothing was changed.`,
    );
}

function readyResult(repoWebUrl: string, prNumber: number): OperationResult {
  return {
    resultSummary: `Marked pull request #${prNumber} ready for review`,
    resultUrl: `${repoWebUrl}/pull/${prNumber}`,
  };
}

/** Pandeck's ready: check the pull request is an open draft, then mark it. */
export async function applyReady(
  port: PullRequestProviderPort,
  b: { pullNumber?: number },
): Promise<OperationResult> {
  if (!Number.isInteger(b.pullNumber) || (b.pullNumber ?? 0) < 1)
    throw new GithubMutationError(
      "Ready proposal is missing its pull-request number.",
    );
  const prNumber = b.pullNumber!;
  requireOpenDraft(await port.pullRequestDetail(prNumber), prNumber);
  await port.markPullRequestReady(prNumber);
  return readyResult(port.repoWebUrl, prNumber);
}

/** The edge's ready prepare: one read, then the open-draft and node-id checks. */
export async function prepareGithubReady(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  params: { number: number },
  signal?: AbortSignal,
) {
  const { pullNumber } = prepareReady(params);
  const pull = await readPullRequest(config, ref, pullNumber, signal);
  requireOpenDraft(pull ? githubPullRequestState(pull) : null, pullNumber);
  return { pullNumber, ...markReadyTarget(pull, pullNumber) };
}

/** The edge's ready apply: the one `markPullRequestReadyForReview` write. */
export async function applyGithubReady(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  prepared: { pullNumber: number; nodeId: string; title: string },
  signal?: AbortSignal,
): Promise<OperationResult> {
  await applyMarkReady(config, prepared.pullNumber, prepared, signal);
  return readyResult(githubRepoWebUrl(ref), prepared.pullNumber);
}

// --- review -------------------------------------------------------------

/** Validate a review; inline comments without a path or a line are dropped. */
export function prepareReview(params: {
  number: number;
  event: GithubPrReviewEvent;
  summary?: string;
  comments?: GithubPrInlineCommentDisplay[];
}) {
  const pullNumber = truncatedNumber(params.number);
  const comments = (params.comments ?? [])
    .map((c) => ({
      path: String(c.path).trim(),
      line: Math.trunc(c.line),
      ...(c.side ? { side: c.side } : {}),
      body: String(c.body),
      ...(c.suggestion ? { suggestion: String(c.suggestion) } : {}),
    }))
    .filter((c) => c.path && Number.isFinite(c.line));
  const reviewSummary = params.summary?.trim() || undefined;
  return {
    pullNumber,
    reviewEvent: params.event,
    ...(reviewSummary !== undefined ? { reviewSummary } : {}),
    ...(comments.length ? { inlineComments: comments } : {}),
  };
}

export async function applyReview(
  port: PullRequestWritePort,
  b: GithubPullRequestApprovalBody,
): Promise<OperationResult> {
  if (typeof b.pullNumber !== "number")
    throw new GithubMutationError(
      "Review proposal is missing a pull-request number.",
    );
  const result = await port.submitPullRequestReview(b.pullNumber, {
    event: b.reviewEvent ?? "COMMENT",
    ...(b.reviewSummary !== undefined ? { body: b.reviewSummary } : {}),
    ...(b.inlineComments ? { comments: b.inlineComments } : {}),
  });
  return {
    resultSummary: `Submitted ${b.reviewEvent ?? "COMMENT"} review on #${b.pullNumber}`,
    ...(result.url !== undefined ? { resultUrl: result.url } : {}),
  };
}

// --- comment ------------------------------------------------------------

export function prepareComment(params: {
  number: number;
  body: string;
  replyToCommentId?: string;
}) {
  const pullNumber = truncatedNumber(params.number);
  const commentBody = params.body.trim();
  if (!commentBody)
    throw new GithubMutationError("body must be a non-empty comment.");
  const replyId = params.replyToCommentId;
  if (
    replyId !== undefined &&
    (typeof replyId !== "string" ||
      !/^[1-9]\d*$/.test(replyId) ||
      !Number.isSafeInteger(Number(replyId)))
  )
    throw new GithubMutationError(
      "replyToCommentId must be a positive safe decimal-string comment id.",
    );
  return {
    pullNumber,
    commentBody,
    ...(replyId !== undefined ? { replyToCommentId: Number(replyId) } : {}),
  };
}

/** A reply to a review comment, or a timeline comment. */
export async function applyComment(
  port: PullRequestWritePort,
  b: GithubPullRequestApprovalBody,
): Promise<OperationResult> {
  if (typeof b.pullNumber !== "number")
    throw new GithubMutationError(
      "Comment proposal is missing a pull-request number.",
    );
  if (typeof b.replyToCommentId === "number") {
    if (!port.replyToPullRequestReviewComment)
      throw new GithubMutationError(
        "Provider does not support replies to review comments.",
      );
    const result = await port.replyToPullRequestReviewComment(
      b.pullNumber,
      b.replyToCommentId,
      b.commentBody ?? "",
    );
    return {
      resultSummary: `Replied to review comment on #${b.pullNumber}`,
      ...(result.url !== undefined ? { resultUrl: result.url } : {}),
    };
  }
  const result = await port.commentPullRequest(
    b.pullNumber,
    b.commentBody ?? "",
  );
  return {
    resultSummary: `Commented on #${b.pullNumber}`,
    ...(result.url !== undefined ? { resultUrl: result.url } : {}),
  };
}

// --- resolve a review thread --------------------------------------------

export function prepareResolveThread(params: {
  number: number;
  threadId: string;
  resolved: boolean;
}) {
  requireReviewThreadInput(params.number, params.threadId, params.resolved);
  return {
    pullNumber: params.number,
    threadId: params.threadId.trim(),
    resolved: params.resolved,
  };
}

function resolveResult(
  repo: string,
  prNumber: number,
  resolved: boolean,
): OperationResult {
  return {
    resultSummary: `${resolved ? "Resolved" : "Reopened"} review thread on #${prNumber}`,
    resultUrl: `${GITHUB_WEB_BASE}/${repo}/pull/${prNumber}`,
  };
}

/** Pandeck's resolve: the provider's check-then-set, as one call. */
export async function applyResolveThread(
  port: PullRequestProviderPort,
  b: GithubPullRequestApprovalBody,
): Promise<OperationResult> {
  if (!port.setPullRequestReviewThreadResolved)
    throw new GithubMutationError(
      "Provider does not support review-thread resolution.",
    );
  await port.setPullRequestReviewThreadResolved(
    b.pullNumber!,
    b.threadId!,
    b.resolved!,
  );
  return resolveResult(b.repo, b.pullNumber!, b.resolved!);
}

/** The edge's resolve prepare: the membership read and the no-op check. */
export async function prepareGithubResolveThread(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  params: { number: number; threadId: string; resolved: boolean },
  signal?: AbortSignal,
) {
  const fields = prepareResolveThread(params);
  const { alreadyInState } = await prepareReviewThreadResolution(
    config,
    ref,
    fields.pullNumber,
    fields.threadId,
    fields.resolved,
    signal,
  );
  return { ...fields, alreadyInState };
}

/** The edge's resolve apply: the mutation, unless the thread is already there. */
export async function applyGithubResolveThread(
  config: GithubApiConfig,
  ref: GithubRepoRef,
  prepared: {
    pullNumber: number;
    threadId: string;
    resolved: boolean;
    alreadyInState: boolean;
  },
  signal?: AbortSignal,
): Promise<OperationResult> {
  if (!prepared.alreadyInState)
    await applyReviewThreadResolution(
      config,
      prepared.threadId,
      prepared.resolved,
      signal,
    );
  return resolveResult(
    `${ref.owner}/${ref.repo}`,
    prepared.pullNumber,
    prepared.resolved,
  );
}

// --- assign -------------------------------------------------------------

type AssignLists = Pick<
  GithubPullRequestApprovalBody,
  | "addReviewers"
  | "removeReviewers"
  | "addAssignees"
  | "removeAssignees"
  | "addReviewerTeams"
  | "removeReviewerTeams"
>;

/** Team slugs are the bare slug; `org/team` and a leading `@` are accepted. */
function cleanTeamSlugs(values: readonly string[] | undefined): string[] {
  return normalizeNames(
    values,
    (value) => value.replace(/^@+/, "").split("/").pop() ?? "",
  );
}

type AssignmentStep = { label: string } & (
  | {
      target: "reviewers";
      input: { action: "add" | "remove"; users?: string[]; teams?: string[] };
    }
  | {
      target: "assignees";
      input: { action: "add" | "remove"; names: string[] };
    }
);

/**
 * The people changes an `assign` proposal carries, in execution order and
 * without the lists it leaves alone. One source for both the card's wording and
 * the API calls, so a failure can name exactly which steps already landed.
 */
function assignmentSteps(lists: AssignLists): AssignmentStep[] {
  const reviewers = (logins?: string[], teams?: string[]) => ({
    names: [...(logins ?? []), ...(teams ?? []).map((slug) => `team:${slug}`)],
    payload: {
      ...(logins?.length ? { users: logins } : {}),
      ...(teams?.length ? { teams } : {}),
    },
  });
  const requested = reviewers(lists.addReviewers, lists.addReviewerTeams);
  const unrequested = reviewers(
    lists.removeReviewers,
    lists.removeReviewerTeams,
  );
  return [
    {
      label: `request review: ${requested.names.join(", ")}`,
      target: "reviewers" as const,
      input: { action: "add" as const, ...requested.payload },
    },
    {
      label: `cancel review request: ${unrequested.names.join(", ")}`,
      target: "reviewers" as const,
      input: { action: "remove" as const, ...unrequested.payload },
    },
    {
      label: `assign: ${(lists.addAssignees ?? []).join(", ")}`,
      target: "assignees" as const,
      input: { action: "add" as const, names: lists.addAssignees ?? [] },
    },
    {
      label: `unassign: ${(lists.removeAssignees ?? []).join(", ")}`,
      target: "assignees" as const,
      input: { action: "remove" as const, names: lists.removeAssignees ?? [] },
    },
  ].filter((step) =>
    step.target === "assignees"
      ? step.input.names.length > 0
      : Boolean(step.input.users?.length || step.input.teams?.length),
  );
}

/**
 * Validate a people change and resolve `@me` with `resolveSelf`. `changes`
 * names the steps in execution order, for the card.
 */
export async function prepareAssign(
  params: {
    number: number;
    addReviewers?: string[];
    removeReviewers?: string[];
    addReviewerTeams?: string[];
    removeReviewerTeams?: string[];
    addAssignees?: string[];
    removeAssignees?: string[];
  },
  hooks: { resolveSelf(): Promise<string | null> },
) {
  const pullNumber = truncatedNumber(params.number);
  // The alias is resolved on the RAW input, before `@` stripping makes
  // `@me` and the real account `me` look alike.
  const raw = {
    addReviewers: params.addReviewers ?? [],
    removeReviewers: params.removeReviewers ?? [],
    addAssignees: params.addAssignees ?? [],
    removeAssignees: params.removeAssignees ?? [],
  };
  if (Object.values(raw).some((list) => list.some(isSelfAlias))) {
    const self = await hooks.resolveSelf();
    if (!self)
      throw new GithubMutationError(
        "Could not resolve '@me': the configured GitHub token did not return an authenticated user.",
      );
    for (const [key, list] of Object.entries(raw))
      raw[key as keyof typeof raw] = list.map((value) =>
        isSelfAlias(value) ? self : value,
      );
  }
  const lists: Required<AssignLists> = {
    addReviewers: cleanLogins(raw.addReviewers),
    removeReviewers: cleanLogins(raw.removeReviewers),
    addAssignees: cleanLogins(raw.addAssignees),
    removeAssignees: cleanLogins(raw.removeAssignees),
    addReviewerTeams: cleanTeamSlugs(params.addReviewerTeams),
    removeReviewerTeams: cleanTeamSlugs(params.removeReviewerTeams),
  };
  const fields: { pullNumber: number } & AssignLists = { pullNumber };
  // An empty list stays ABSENT: the apply treats a present list as work to
  // do, and the card renders only the lists that change.
  for (const [key, list] of Object.entries(lists))
    if (list.length) fields[key as keyof AssignLists] = list;
  const changes = assignmentSteps(fields).map((step) => step.label);
  if (!changes.length)
    throw new GithubMutationError(
      "Name at least one reviewer, reviewer team, or assignee to add or remove.",
    );
  return { fields, changes };
}

/**
 * Apply the people changes in order. Each step is its own request, so a
 * failure, or a stop, names the steps that already landed on GitHub rather
 * than reading as "nothing happened".
 */
export async function applyAssign(
  port: PullRequestWritePort,
  b: GithubPullRequestApprovalBody,
  hooks: PullRequestApplyHooks = {},
): Promise<OperationResult> {
  if (typeof b.pullNumber !== "number")
    throw new GithubMutationError(
      "Assignment proposal is missing a pull-request number.",
    );
  const prNumber = b.pullNumber;
  const steps = assignmentSteps(b);
  // Preflight every needed capability before any of the ordered writes.
  if (
    steps.some((step) => step.target === "reviewers") &&
    !port.updatePullRequestReviewers
  )
    throw new GithubMutationError(
      "Provider does not support reviewer assignment.",
    );
  if (
    steps.some((step) => step.target === "assignees") &&
    !port.updatePullRequestAssignees
  )
    throw new GithubMutationError(
      "Provider does not support assignee assignment.",
    );
  let url: string | undefined;
  const applied: string[] = [];
  for (const step of steps) {
    if (applied.length) stopIfAsked(hooks, applied);
    let result: { url?: string };
    try {
      result =
        step.target === "reviewers"
          ? await port.updatePullRequestReviewers!(prNumber, step.input)
          : await port.updatePullRequestAssignees!(prNumber, step.input);
    } catch (error) {
      throw partialFailure(hooks, error, applied);
    }
    if (!url && typeof result.url === "string") url = result.url;
    applied.push(step.label);
  }
  return {
    resultSummary: `#${prNumber} — ${applied.join("; ")}`,
    ...(url !== undefined ? { resultUrl: url } : {}),
  };
}

// --- close --------------------------------------------------------------

const MAX_COMMENT_CHARS = 65_536;

/**
 * Validate a close and bind the pull request's current head. Approval closes
 * only while the pull request is still open at exactly that commit, so a push
 * that lands while the card waits is never closed (or deleted) unseen.
 */
export async function prepareClose(
  port: Pick<PullRequestWritePort, "pullRequestDetail">,
  params: { number: number; comment?: string; deleteBranch?: boolean },
) {
  const pullNumber = wholeNumber(params.number);
  const comment = params.comment?.trim();
  if (params.comment !== undefined && !comment)
    throw new GithubMutationError(
      "comment must not be empty; omit it to close silently.",
    );
  if (comment && comment.length > MAX_COMMENT_CHARS)
    throw new GithubMutationError(
      `comment exceeds ${MAX_COMMENT_CHARS} characters.`,
    );
  const detail = await port.pullRequestDetail(pullNumber);
  if (!detail)
    throw new GithubMutationError(
      `Pull request #${pullNumber} could not be read.`,
    );
  if (detail.state !== "open" || detail.merged)
    throw new GithubMutationError(
      `Pull request #${pullNumber} is already ${detail.merged ? "merged" : detail.state}; there is nothing to close.`,
    );
  if (!detail.headSha)
    throw new GithubMutationError(
      `Pull request #${pullNumber} reports no head commit, so a close could not be bound to one.`,
    );
  return {
    pullNumber,
    head: detail.headBranch,
    base: detail.baseBranch,
    headSha: detail.headSha,
    ...(comment ? { commentBody: comment } : {}),
    ...(params.deleteBranch === true ? { deleteBranch: true } : {}),
  };
}

/** The facts of a close, from the provider's result, never from its text. */
interface CloseOutcome {
  closed: boolean;
  commentPosted: boolean;
  /** Present only when the deletion was asked for. */
  branchDeleted?: boolean;
}

/**
 * Close (under `lock`, the one managed merges, closes and retargets of the
 * pull request also hold), then describe the outcome. A close whose
 * confirmation failed, or a requested branch deletion that did not happen,
 * is an outcome with a warning: the provider write already landed. `close`
 * holds the same facts for callers that answer in fields; Pandeck's
 * executors drop it.
 */
export async function applyClose(
  port: PullRequestWritePort,
  b: {
    pullNumber?: number;
    head?: string;
    headSha?: string;
    commentBody?: string;
    deleteBranch?: boolean;
  },
  pullUrl: string,
  hooks: Pick<PullRequestApplyHooks, "lock"> = {},
): Promise<{ resultSummary: string; resultUrl: string; close: CloseOutcome }> {
  if (!Number.isInteger(b.pullNumber) || (b.pullNumber ?? 0) < 1 || !b.headSha)
    throw new GithubMutationError(
      "Close proposal is missing its pull-request number or bound head.",
    );
  const prNumber = b.pullNumber!;
  const headSha = b.headSha;
  const head = b.head ?? "";
  const result = await runLocked(hooks, "an approved close", () =>
    port.closePullRequest(prNumber, {
      expectedHeadSha: headSha,
      ...(b.commentBody ? { comment: b.commentBody } : {}),
      ...(b.deleteBranch ? { deleteBranch: true } : {}),
    }),
  );
  const branchOutcome = !b.deleteBranch
    ? undefined
    : result.branchDeleted
      ? `Deleted ${head}.`
      : `Warning: kept ${head} (${(result.branchKeptReason ?? result.branchDeleteError ?? "not deleted").replace(/\.$/, "")}).`;
  const parts = [
    result.closed
      ? `Closed #${prNumber} without merging.`
      : `Warning: sent the close for #${prNumber}, but ${result.unconfirmedReason ?? "closure is unconfirmed."}`,
    ...(result.commentUrl !== undefined ? ["Posted the comment."] : []),
    ...(branchOutcome ? [branchOutcome] : []),
  ];
  return {
    resultSummary: parts.join(" "),
    resultUrl: result.commentUrl || pullUrl,
    close: {
      closed: result.closed,
      commentPosted: result.commentUrl !== undefined,
      ...(b.deleteBranch
        ? { branchDeleted: result.branchDeleted === true }
        : {}),
    },
  };
}
