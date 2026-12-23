/**
 * The ONE server-side projection of a merged pull request (Task 324, stage 3).
 *
 * A pull request is shown in two places — the live `/pr` card in a session and
 * the worktree page's Delivery section — and merging is offered in both. Sharing
 * only `gitHosting.mergePullRequest` was NOT enough: each surface then updated
 * only its own store, so merging in chat left the worktree page offering Merge
 * from its cached open PR, and merging on the worktree page left the card open
 * until the watcher's slow (5-minute) poll — or forever, past its lifetime cap.
 *
 * So both surfaces call {@link mergePullRequestAndProject}, which merges ONCE
 * and then projects the outcome everywhere it is visible:
 *   1. the provider merge (branch deletion included unless the caller opted out,
 *      one call — see gitHosting),
 *   2. the managed local base branch, refreshed when it is safe,
 *   3. every matching live card → `merged`, with the outcome sentence,
 *   4. the linked Task's `done` SUGGESTION (never a status write),
 *   5. matching Workflow Runs record the merge choice and observed completion,
 *   6. the worktree hosting cache, invalidated so the page re-reads.
 * A merge the provider accepted but has not confirmed projects none of 2–5:
 * only a message on the cards and an immediate watcher poll.
 *
 * Cards are matched by REPOSITORY IDENTITY (`repoLockKey`, the common git dir
 * shared by a repo's main checkout and all its worktrees) plus provider and
 * number — not by checkout path, which differs between the two surfaces for the
 * very same pull request.
 */
import type {
  GitHostingProviderKind,
  PullRequestCard,
  PullRequestDetail,
  PullRequestMergeMethod,
  PullRequestMergeResult,
  PullRequestRepositoryCapabilities,
  PullRequestStack,
  TaskSummary,
  WorktreeMergePrRequest,
  WorktreeMergePrResponse,
  WorkflowActor,
} from "@assistant/shared";
import { randomUUID } from "node:crypto";
import type { WorktreeRow } from "./db/worktreeStore.ts";
import { checkoutGitOn } from "./gitExec.ts";
import { errorText } from "./errors.ts";
import {
  PullRequestStateUnknownError,
  hostingProviderForRepo,
  repositoryCapabilitiesFor,
  samePullRequestStack,
  type GitHostingProvider,
  type PullRequestStackMembers,
} from "./gitHosting.ts";
import {
  type PendingPullRequestMerge,
  beginPullRequestCardObservation,
  openPullRequestCards,
  patchPullRequestCard,
  patchPullRequestCardObservation,
  pullRequestCardRecord,
} from "./pullRequestCards.ts";
import { pullRequestCardCheckout } from "./pullRequestHosting.ts";
import { scheduleImmediatePoll } from "./pullRequestPollSchedule.ts";
import { forgetPendingMerge, recordPendingMerge } from "./pendingMerges.ts";
import { pullRequestIdentity, pullRequestKey } from "./pullRequestIdentity.ts";
import { invalidatePullRequestInventoryReads } from "./pullRequestInventory.ts";
import { readTask, taskSummaryOf, updateTask } from "./tasks.ts";
import {
  refreshBaseCheckoutAfterMerge,
  type BaseCheckoutRefreshInput,
} from "./worktrees/baseCheckoutRefresh.ts";
import { invalidatePullRequestInventorySnapshot } from "./pullRequestInventorySync.ts";
import {
  invalidateProjectPullRequests,
  invalidateWorktreeHosting,
} from "./worktrees/worktreeHosting.ts";
import type { CheckoutSide } from "./workers/placement.ts";
import { checkoutSideOf } from "./worktrees/knowledgeCheckout.ts";
import { isMainWorktreeId } from "./worktrees/worktreeResolve.ts";
import {
  observePullRequestCardForWorkflows,
  recordPullRequestMergeForWorkflows,
  reviewedHeadForMergeDecision,
} from "./workflow/pullRequestObservation.ts";

import { ManagedFinishRefusedError } from "./managedFinishRefusal.ts";

export interface MergePullRequestInput {
  beforeProviderWrite?: () => void;
  provider: GitHostingProvider;
  /** Any checkout of the repository; used for repo identity, never for display. */
  repoPath: string;
  /** The side `repoPath` is on. */
  side: CheckoutSide;
  number: number;
  headBranch: string;
  baseBranch: string;
  method: PullRequestMergeMethod;
  /** Exact head accepted by a caller that performed its own readiness check. */
  expectedHeadSha?: string;
  /** Default true; the remote branch is deleted as part of the merge call. */
  deleteBranch?: boolean;
  /** Worktree whose hosting cache must be dropped, when the caller knows it. */
  worktreeId?: string;
  /**
   * Attribution for Workflow events: the user who clicked, or the agent
   * session that merged its own managed pull request. Ordinary card clicks
   * omit it and are recorded as the user.
   */
  workflowActor?: WorkflowActor;
  /**
   * What a MANAGED caller decided, revalidated here against the authoritative
   * capability read. These are the facts that made the merge pre-authorized —
   * or that a human approved — so the seam, not the caller, is where they must
   * still hold at merge time. Ordinary human merges omit it and stay direct.
   */
  managedDecision?: ManagedMergeDecision;
}

/** The classification a managed merge was authorized under. */
interface ManagedMergeDecision {
  /** Whether the base was the repository default branch when decided. */
  baseIsDefaultBranch: boolean;
  /** The default branch that judgement was made against. */
  defaultBranch: string;
  /** The supported set a human approval was answered with, when there was one. */
  approvedMethods?: PullRequestMergeMethod[];
}

export interface MergePullRequestOperations {
  refreshBaseCheckout(
    input: BaseCheckoutRefreshInput,
  ): Promise<string | undefined>;
  /** Invalidate every cache that can still describe this PR before the merge. */
  inventoryChanged?(input: MergePullRequestInput): void;
}

const defaultMergeOperations: MergePullRequestOperations = {
  refreshBaseCheckout: refreshBaseCheckoutAfterMerge,
  inventoryChanged(input) {
    invalidateProjectPullRequests();
    const identity = pullRequestIdentity(
      input.provider.kind,
      input.provider.repoWebUrl,
      input.number,
    );
    if (identity) invalidatePullRequestInventoryReads(identity.key);
    invalidatePullRequestInventorySnapshot();
  },
};

export interface MergePullRequestProjection {
  result: PullRequestMergeResult;
  /** What happened, in one sentence per surface — merge, then the branch. */
  message: string;
  /**
   * Cards this merge ACTUALLY moved to `merged` (a card surface may not exist
   * at all). Projecting onto a card is best-effort after the provider accepted,
   * so this is the cards whose write succeeded — never the ones that were
   * matched. A caller that patches what this missed depends on the difference.
   */
  cardIds: string[];
  /**
   * The Tasks this merge actually WROTE a `done` suggestion on, as they read
   * afterwards. Empty is the ordinary answer whenever no card carried a linked
   * Task, the Task was already done or missing, or the write failed — a caller
   * reporting a suggestion must state what happened, not what it hoped for.
   */
  taskSuggestions: TaskSummary[];
}

/* ---------------------------- the per-PR lock ------------------------------ */

/** Identity of one pull request, independent of which surface names it. */
export interface PullRequestIdentity {
  /** Any checkout of the repository. */
  repoPath: string;
  /** The side `repoPath` is on. */
  side: CheckoutSide;
  providerKind: GitHostingProviderKind;
  number: number;
  /**
   * Any repository or pull-request URL the provider reported. It names the
   * same lock as {@link withHostedPullRequestMutation}, which the generic
   * provider tools take with no checkout at all.
   */
  repoUrl: string | undefined;
}

/** A pull request named by its provider alone, with no local checkout. */
export interface HostedPullRequestIdentity {
  providerKind: GitHostingProviderKind;
  repoUrl: string;
  number: number;
}

const mutating = new Map<string, string>();

/**
 * Every key a mutation holds: the checkout's (what every managed surface has
 * always shared) and, when the URL proves a repository, the hosted one.
 */
async function mutationKeys(identity: PullRequestIdentity): Promise<string[]> {
  const hosted =
    identity.repoUrl &&
    pullRequestKey(identity.providerKind, identity.repoUrl, identity.number);
  return [
    `${await checkoutGitOn(identity.side).repoLockKey(identity.repoPath)}#${identity.providerKind}#${identity.number}`,
    ...(hosted ? [`hosted#${hosted}`] : []),
  ];
}

async function holdingMutation<T>(
  keys: string[],
  number: number,
  what: string,
  run: () => Promise<T>,
): Promise<T> {
  const holder = keys.map((key) => mutating.get(key)).find(Boolean);
  if (holder)
    throw new Error(
      `Pull request #${number} is busy: ${holder} is running. Nothing was done — try again once it finishes.`,
    );
  for (const key of keys) mutating.set(key, what);
  try {
    return await run();
  } finally {
    for (const key of keys) mutating.delete(key);
  }
}

/**
 * Serialize every mutation of ONE pull request, across surfaces and across
 * cards. `busyAction` only ever locked a single card, which left real
 * schedules open: card A rebasing for `update-with-main` while the worktree
 * page (or a second card on the same pull request) merges it — A then tries to
 * force-push rewritten history onto a merged, deleted branch, and the merge's
 * projection clears A's `busyAction` underneath it.
 *
 * The loser is REFUSED rather than queued, and refused BEFORE any provider or
 * git side effect: waiting would run the second operation against a repository
 * the first has since changed, which is how you get exactly the mess above.
 */
export async function withPullRequestMutation<T>(
  identity: PullRequestIdentity,
  what: string,
  run: () => Promise<T>,
): Promise<T> {
  return holdingMutation(
    await mutationKeys(identity),
    identity.number,
    what,
    run,
  );
}

/**
 * The same lock for a caller that names the pull request only through its
 * provider (the approval-gated generic edit tools). It collides with every
 * managed mutation of the same pull request through the hosted key, so an
 * approved retarget cannot land between a merge's identity read and the merge.
 */
export async function withHostedPullRequestMutation<T>(
  identity: HostedPullRequestIdentity,
  what: string,
  run: () => Promise<T>,
): Promise<T> {
  const hosted = pullRequestKey(
    identity.providerKind,
    identity.repoUrl,
    identity.number,
  );
  if (!hosted)
    throw new Error(
      `${identity.repoUrl} names no repository; pull request #${identity.number} was not changed.`,
    );
  return holdingMutation([`hosted#${hosted}`], identity.number, what, run);
}

/** Whether a head-changing action currently owns this exact pull request. */
export async function pullRequestMutationInProgress(
  identity: PullRequestIdentity,
): Promise<boolean> {
  if (mutating.size === 0) return false;
  return (await mutationKeys(identity)).some((key) => mutating.has(key));
}

/** Test seam: forget every in-flight mutation. */
export function resetPullRequestMutationsForTests(): void {
  mutating.clear();
}

/** Invalidate every older provider poll before an action changes the PR head. */
export async function reservePullRequestObservationGenerations(
  identity: Omit<PullRequestIdentity, "repoUrl">,
): Promise<void> {
  const candidates = openPullRequestCards().filter(
    (card) =>
      card.number === identity.number &&
      card.provider === identity.providerKind,
  );
  if (candidates.length === 0) return;
  const key = await checkoutGitOn(identity.side).repoLockKey(identity.repoPath);
  for (const card of candidates)
    if ((await cardRepoKey(card)) === key)
      beginPullRequestCardObservation(card.id);
}

/**
 * A card's repository identity, through the checkout it speaks for NOW
 * (`pullRequestHosting.ts`): a card whose worktree has been removed answers
 * from the main checkout, where a deleted path is only ever its own key and
 * would match no surface at all.
 */
async function cardRepoKey(card: PullRequestCard): Promise<string | undefined> {
  const record = pullRequestCardRecord(card.id);
  if (!record) return undefined;
  const checkout = await pullRequestCardCheckout({
    repoRoot: record.context.repoRoot,
    ...(card.worktreeId ? { worktreeId: card.worktreeId } : {}),
    sessionId: card.sessionId,
  });
  return checkoutGitOn(checkout.side).repoLockKey(checkout.repoRoot);
}

type ReservedPullRequestObservation = {
  card: PullRequestCard;
  token: string;
};

function reserveCardObservations(
  cards: PullRequestCard[],
): ReservedPullRequestObservation[] {
  return cards.map((card) => ({
    card,
    token: beginPullRequestCardObservation(card.id),
  }));
}

/** Merge and project. The single entry point for BOTH merge surfaces. */
export async function mergePullRequestAndProject(
  input: MergePullRequestInput,
  operations: MergePullRequestOperations = defaultMergeOperations,
): Promise<MergePullRequestProjection> {
  return withPullRequestMutation(
    {
      repoPath: input.repoPath,
      side: input.side,
      providerKind: input.provider.kind,
      number: input.number,
      repoUrl: input.provider.repoWebUrl,
    },
    "a merge",
    () => mergeAndProject(input, operations),
  );
}

/**
 * The SAME merge, for a caller that already holds this pull request's mutation
 * lock ({@link withPullRequestMutation}) because the merge is only the first
 * half of what it is serializing.
 *
 * The Pull Requests view's Merge & clean up is that caller: its local cleanup
 * must be inside the same critical section as the merge, and taking the lock
 * again from in here would refuse the operation against itself. It is an entry
 * point, not a second implementation — everything below this line is shared,
 * and a caller that does NOT hold the lock must use
 * {@link mergePullRequestAndProject} instead.
 */
export async function mergePullRequestAndProjectLocked(
  input: MergePullRequestInput,
  operations: MergePullRequestOperations = defaultMergeOperations,
): Promise<MergePullRequestProjection> {
  return mergeAndProject(input, operations);
}

async function mergeAndProject(
  input: MergePullRequestInput,
  operations: MergePullRequestOperations,
): Promise<MergePullRequestProjection> {
  const cards = await cardsForMergedPullRequest(input);
  // Reserve BEFORE any provider read or merge call: every older poll describes
  // state from before this operation and may no longer drive a Workflow Run.
  const operationObservations = reserveCardObservations(cards);
  const expectedHeads = [
    input.expectedHeadSha,
    ...cards.map((card) => reviewedHeadForMergeDecision(card.id)),
  ].filter((head): head is string => Boolean(head));
  const distinctExpectedHeads = new Map(
    expectedHeads.map((head) => [head.toLowerCase(), head]),
  );
  if (distinctExpectedHeads.size > 1)
    throw new Error(
      `Pull request #${input.number} has decisions for different reviewed heads. Refresh before merging.`,
    );
  const expectedHeadCommit = distinctExpectedHeads.values().next().value as
    string | undefined;

  // The capability read comes FIRST, because it is a network round trip and
  // whatever it learns about the repository must not sit between the identity
  // check below and the provider merge: a retarget landing in that gap would
  // keep the accepted head, satisfy the provider's precondition, and merge onto
  // a base nobody classified. The pull request's own identity is therefore the
  // LAST thing read before merging.
  const capabilities = await requireMergeCapabilities(input);
  // The provider's native stack is read here too, for the same reason: it
  // takes up to two round trips, and the stack the identity read below reports
  // is bound against what this learned.
  const stackEvidence = await readStackEvidence(input);

  // The provider's CURRENT answer, read under the lock, is what may be merged.
  // A caller that accepted an exact head (managed delivery, a workflow merge
  // decision) demands that answer and refuses without it; an ordinary card
  // click still merges when the provider cannot be asked, but never against an
  // answer that CONTRADICTS what the click was for.
  //
  // On a provider with native stacks the LAST read is required too, ordinary
  // clicks included: it is what the stack evidence is bound against, and a
  // stack can be created around this pull request after the evidence was
  // read. Degrading to that earlier evidence — or to an earlier answer when a
  // retry fails — would merge on a stack nobody saw.
  const lastReadRequired =
    Boolean(expectedHeadCommit) || Boolean(stackEvidence);
  const readIfAvailable = () =>
    input.provider.pullRequestDetail(input.number).catch((err: unknown) => {
      if (err instanceof PullRequestStateUnknownError)
        throw new Error(
          `Pull request #${input.number}: the provider reported a state this app cannot read; nothing was merged. Refresh and try again.`,
          { cause: err },
        );
      return null;
    });
  // A required read that answers NOTHING is the same refusal as one that
  // throws: either way there is no current answer to bind.
  const readDetail = async (): Promise<PullRequestDetail | null> => {
    if (!lastReadRequired) return readIfAvailable();
    let read: PullRequestDetail | null;
    try {
      read = await input.provider.pullRequestDetail(input.number);
    } catch (err) {
      throw new Error(
        `Pull request #${input.number} could not be re-read before merging (${errorText(err)}); nothing was merged. Refresh and try again.`,
      );
    }
    if (!read)
      throw new Error(
        `Pull request #${input.number} could not be re-read before merging (the provider answered nothing); nothing was merged. Refresh and try again.`,
      );
    return read;
  };
  const first = await readDetail();
  // ONE conflicting read is not a conflict: Forgejo answers `false` while its
  // check is queued, and the projection below reaches an armed Workflow Run
  // as a terminal base conflict. Ask again, but keep the answers apart. On a
  // stacked provider the retry IS the last read, so it may not fail either.
  const second =
    expectedHeadCommit && first?.mergeable === false
      ? stackEvidence
        ? await readDetail()
        : await readIfAvailable()
      : null;
  // On a stacked provider a retry that ran never answers null (it throws
  // above), so `first` stands in only where no retry ran.
  const detail = second ?? first;
  if (lastReadRequired && !detail)
    throw new Error(
      `Pull request #${input.number} could not be re-read before merging. Refresh and try again.`,
    );
  if (detail) {
    if (detail.state !== "open")
      throw new ManagedFinishRefusedError(
        "not-open",
        `Pull request #${input.number} is no longer open. Refresh before merging.`,
        detail,
      );
    if (
      expectedHeadCommit &&
      detail.headSha.toLowerCase() !== expectedHeadCommit.toLowerCase()
    ) {
      await projectFreshPullRequestSnapshot(operationObservations, detail);
      throw new ManagedFinishRefusedError(
        "head-moved",
        `Pull request #${input.number} head moved from reviewed ${expectedHeadCommit} to ${detail.headSha}; re-review before merging.`,
        detail,
      );
    }
    // The head SHA alone does not identify what is being merged: a retarget
    // moves a pull request onto ANOTHER base while keeping that exact head, and
    // the provider's expected-head precondition would happily merge it there —
    // past the default-branch approval its caller classified it out of. So the
    // branches this merge was decided for are bound here too, against the
    // capabilities read a moment ago.
    requireUnchangedMergeTarget(input, detail, capabilities);
  }
  // A stacked pull request merged above the bottom of its stack lands the
  // ones below it as well, which no surface showed and no classification
  // covered. Only a merge of exactly this one pull request may proceed.
  requireMergeableStackPosition(input, stackEvidence, detail);
  if (expectedHeadCommit && detail) {
    // Both reads must have answered `false` about the SAME head. A retry that
    // failed, answered nothing, or describes a different head confirms nothing:
    // that leaves the merge to the provider below, whose refusal is classified.
    if (
      first?.mergeable === false &&
      second?.mergeable === false &&
      first.headSha === second.headSha
    ) {
      await projectFreshPullRequestSnapshot(operationObservations, detail, {
        confirmedConflict: true,
        actionError: `The base moved; use Rebase and re-review before merging pull request #${input.number}.`,
      });
      throw new ManagedFinishRefusedError(
        "conflict",
        `Pull request #${input.number} cannot merge because the base moved; use Rebase and re-review.`,
        detail,
      );
    }
  }

  // What the merge is conditioned on, which is not the same question as what
  // was REVIEWED: `expectedHeadCommit` is the accepted/reviewed head and drives
  // the refusals above, while this is simply the newest head this run proved —
  // the two are equal whenever both exist, because the checks above just said
  // so.
  const mergedHeadCommit = expectedHeadCommit ?? detail?.headSha;

  let result: PullRequestMergeResult;
  input.beforeProviderWrite?.();
  try {
    result = await input.provider.mergePullRequest(input.number, {
      method: input.method,
      deleteBranch: input.deleteBranch !== false,
      // The head this merge is CONDITIONED on: the reviewed/accepted head when
      // a decision named one, otherwise the head this run just validated. An
      // ordinary click has no reviewed head, but it did read one — and without
      // passing it, a push landing between that read and the merge would be
      // merged silently. The provider turns this into its own atomic
      // precondition (`sha` / `head_commit_id`).
      ...(mergedHeadCommit ? { expectedHeadSha: mergedHeadCommit } : {}),
      // Hand the provider what the identity read above PROVED, so it needs no
      // read of its own between that check and the merge — GitHub otherwise
      // fetches the pull request here just to learn which ref to delete, and a
      // retarget inside that round trip keeps the expected head while moving
      // the merge onto another base. Only a `detail` this run actually
      // validated may speak for the branch; a degraded human merge that could
      // not read the pull request leaves the provider to look it up (and to
      // refuse what it then sees moved).
      ...(detail ? { headBranch: detail.headBranch } : {}),
      expectedBaseBranch: input.baseBranch,
      // The stack that read bound, for a provider read that happens anyway.
      ...(stackEvidence ? { expectedStack: stackEvidence.stack ?? null } : {}),
    });
  } catch (err) {
    let classified = false;
    try {
      // The refusal itself starts a newer observation episode. Mint before its
      // detail fetch so an older poll cannot settle the merge decision while
      // this authoritative classification is in flight.
      const refusalObservations = reserveCardObservations(cards);
      classified = await classifyMergeRefusalAsBaseConflict(
        input,
        refusalObservations,
        mergedHeadCommit,
      );
    } catch (classificationError) {
      console.warn(
        `[pull-request] classifying merge refusal for #${input.number} failed:`,
        classificationError,
      );
    }
    if (classified)
      throw new Error(
        `Pull request #${input.number} cannot merge because the base moved; use Rebase and re-review.`,
      );
    throw err;
  }
  if (result.outcome !== "pending") {
    // A confirmed merge settles any earlier accepted request for it.
    const key = pullRequestKey(
      input.provider.kind,
      input.provider.repoWebUrl,
      input.number,
    );
    if (key) forgetPendingMerge(key);
  }
  if (result.outcome === "pending")
    return projectPendingMerge(
      input,
      cards,
      result,
      mergedHeadCommit,
      operations,
    );
  let baseRefreshMessage: string | undefined;
  if (input.worktreeId) {
    try {
      baseRefreshMessage = await operations.refreshBaseCheckout({
        worktreeId: input.worktreeId,
        repoPath: input.repoPath,
        side: input.side,
        baseBranch: input.baseBranch,
      });
    } catch (err) {
      // The provider already accepted the merge. Local refresh is best-effort
      // follow-up bookkeeping and must never turn that success into a failure.
      console.warn(
        `[pull-request] refreshing ${input.baseBranch} after merge of #${input.number} failed:`,
        err,
      );
    }
  }
  const message = [
    `Merged #${input.number} into ${input.baseBranch} (${input.method}).`,
    input.deleteBranch === false
      ? `The remote branch ${input.headBranch} was kept.`
      : result.branchDeleted
        ? `Deleted the remote branch ${input.headBranch}.`
        : result.branchKeptReason
          ? `The remote branch ${input.headBranch} was kept: ${result.branchKeptReason}.`
          : `The remote branch ${input.headBranch} was NOT deleted${result.branchDeleteError ? `: ${result.branchDeleteError}` : "."}`,
    baseRefreshMessage,
  ]
    .filter((clause): clause is string => Boolean(clause))
    .join(" ");

  const invalidated = new Set<string>(
    input.worktreeId ? [input.worktreeId] : [],
  );
  const mergedCards: PullRequestCard[] = [];
  const taskSuggestions: TaskSummary[] = [];
  // One outcome per linked TASK, not per card: several cards can name the same
  // pull request and the same Task, and asking twice would write the same
  // suggestion twice and report one write as two.
  const suggestionByTask = new Map<string, LinkedTaskSuggestion>();
  for (const card of cards) {
    // EVERYTHING from here on is follow-up bookkeeping about a merge the
    // provider has already accepted, so it is best-effort per card — the same
    // rule the base refresh and the Workflow records below already follow. A
    // card that was deleted while the provider was answering (or a write that
    // failed) must not turn a landed merge into a failed action: the caller
    // would report an unmerged pull request, and a caller that continues into a
    // local cleanup would skip it. The watcher reconciles whatever was missed.
    try {
      const linkedTaskId = card.linkedTask?.id;
      let outcome = linkedTaskId
        ? suggestionByTask.get(linkedTaskId)
        : undefined;
      if (!outcome) {
        outcome = suggestLinkedTaskDoneOutcome(card);
        if (linkedTaskId) suggestionByTask.set(linkedTaskId, outcome);
        if (outcome.created) taskSuggestions.push(outcome.created);
      }
      const taskPatch = outcome.patch;
      mergedCards.push(
        patchPullRequestCard(
          card.id,
          {
            status: "merged",
            // Mergeability is a question about an OPEN pull request; carrying the old
            // answer into `merged` would keep rendering a conflict badge on a PR that
            // is already in the base branch.
            mergeable: undefined,
            conflicts: undefined,
            busyAction: undefined,
            actionError: undefined,
            actionMessage: message,
            ...taskPatch,
          },
          // A merge SUPERSEDES whatever action last spoke for this card: rotating
          // the token drops any outcome still in flight for it (a conflict handoff
          // waiting to be accepted, say) instead of letting it land on a merged
          // card later.
          {
            actionToken: randomUUID(),
            // Invalidate any watcher response that started before this merge.
            observationToken: randomUUID(),
            // The head that actually went in — the merge was conditioned on it.
            ...(mergedHeadCommit ? { observedHeadSha: mergedHeadCommit } : {}),
            // Any earlier accepted request is settled by this merge.
            pendingMerge: undefined,
          },
        ),
      );
      if (card.worktreeId) invalidated.add(card.worktreeId);
    } catch (err) {
      console.warn(
        `[pull-request] projecting the merge of #${input.number} onto card ${card.id} failed:`,
        err,
      );
    }
  }
  // Workflow history is follow-up bookkeeping after the provider accepted the
  // merge. A damaged run must not make a successful external merge look failed.
  for (const card of mergedCards)
    await recordPullRequestMergeForWorkflows(card, {
      mergeMethod: input.method,
      deleteBranch: input.deleteBranch !== false,
      ...(expectedHeadCommit ? { expectedHeadCommit } : {}),
      ...(input.workflowActor ? { actor: input.workflowActor } : {}),
    }).catch((err) =>
      console.warn(
        `[workflow] could not record merge of pull request #${input.number}:`,
        err,
      ),
    );
  // The worktree page reads PR/CI through a 15s TTL cache; without this it can
  // keep offering Merge for a pull request that is already in.
  const warnings: string[] = [];
  for (const worktreeId of invalidated) {
    try {
      invalidateWorktreeHosting(worktreeId);
    } catch (error) {
      warnings.push(
        `The worktree hosting cache could not be refreshed: ${errorText(error)}.`,
      );
    }
  }
  try {
    operations.inventoryChanged?.(input);
  } catch (error) {
    warnings.push(
      `The PR inventory could not be refreshed: ${errorText(error)}.`,
    );
  }
  // A pull request stacked on this one now has a merged base, which the
  // provider retargets (and, for a native stack, rebases): ask its cards now
  // rather than on their slow cadence.
  await pollDependentCards(input).catch((err) =>
    console.warn(
      `[pull-request] scheduling polls above #${input.number} failed:`,
      err,
    ),
  );

  return {
    result,
    message: [message, ...warnings].join(" "),
    // The cards this projection WROTE, not the ones it matched: a card whose
    // patch failed above is still open, and reporting it as merged is how a
    // caller stops patching the one card it can still fix.
    cardIds: mergedCards.map((card) => card.id),
    taskSuggestions,
  };
}

/**
 * A merge the provider accepted but has not confirmed. Nothing that follows a
 * merge may happen on it — no terminal card state, Task suggestion, Workflow
 * record, base refresh or branch deletion — because it may still fail. The
 * cards say what is known and are polled at once; the watcher projects the
 * real outcome when the provider reports it.
 */
function projectPendingMerge(
  input: MergePullRequestInput,
  cards: PullRequestCard[],
  result: Extract<PullRequestMergeResult, { outcome: "pending" }>,
  conditionedHead: string | undefined,
  operations: MergePullRequestOperations,
): MergePullRequestProjection {
  const message = `${providerName(input.provider.kind)} accepted the merge of #${input.number} into ${input.baseBranch} (${input.method}) but has not confirmed it: ${result.pendingReason}. Nothing else was done yet; this card follows the request and shows whether it merged or failed.`;
  // The request the watcher follows until it settles.
  const pendingMerge: PendingPullRequestMerge = {
    ...(result.requestId ? { requestId: result.requestId } : {}),
    ...(conditionedHead ? { expectedHeadSha: conditionedHead } : {}),
    requestedAt: Date.now(),
    message,
  };
  // By identity too, for a surface with no card (or whose answer was lost).
  const key = pullRequestKey(
    input.provider.kind,
    input.provider.repoWebUrl,
    input.number,
  );
  if (key) recordPendingMerge(key, pendingMerge);
  for (const card of cards) {
    try {
      patchPullRequestCard(
        card.id,
        {
          busyAction: undefined,
          actionError: undefined,
          actionMessage: message,
        },
        // Whatever an older poll read describes the pull request from before
        // this request.
        { observationToken: randomUUID(), pendingMerge },
      );
      scheduleImmediatePoll(card.id);
    } catch (err) {
      console.warn(
        `[pull-request] projecting the pending merge of #${input.number} onto card ${card.id} failed:`,
        err,
      );
    }
  }
  const invalidated = new Set<string>(
    [input.worktreeId, ...cards.map((card) => card.worktreeId)].filter(
      (id): id is string => Boolean(id),
    ),
  );
  // Cache bookkeeping, best-effort like the merged projection's.
  for (const worktreeId of invalidated)
    try {
      invalidateWorktreeHosting(worktreeId);
    } catch (err) {
      console.warn(`[pull-request] invalidating ${worktreeId} failed:`, err);
    }
  try {
    operations.inventoryChanged?.(input);
  } catch (err) {
    console.warn(`[pull-request] invalidating the inventory failed:`, err);
  }
  return { result, message, cardIds: [], taskSuggestions: [] };
}

function providerName(kind: GitHostingProviderKind): string {
  return kind === "github" ? "GitHub" : "Forgejo";
}

/** Poll every open card of THIS repository whose base is the merged head. */
async function pollDependentCards(input: MergePullRequestInput): Promise<void> {
  const candidates = openPullRequestCards().filter(
    (card) =>
      card.provider === input.provider.kind &&
      card.number !== input.number &&
      card.baseBranch === input.headBranch,
  );
  if (candidates.length === 0) return;
  const key = await checkoutGitOn(input.side).repoLockKey(input.repoPath);
  for (const card of candidates)
    if ((await cardRepoKey(card)) === key) scheduleImmediatePoll(card.id);
}

/**
 * What the provider says about this pull request's native stack, read before
 * the identity read. `undefined` = the provider has no native stacks.
 */
interface StackEvidence {
  stack?: PullRequestStack;
  members?: PullRequestStackMembers;
}

/**
 * Read whether this pull request is stacked and, when it is, the stack's
 * members. Everything here fails CLOSED, ordinary clicks included: a merge
 * whose stack position is unknown may land pull requests nobody looked at.
 */
async function readStackEvidence(
  input: MergePullRequestInput,
): Promise<StackEvidence | undefined> {
  const stackMembers = input.provider.stackMembers?.bind(input.provider);
  if (!stackMembers) return undefined;
  let detail: PullRequestDetail | null;
  try {
    detail = await input.provider.pullRequestDetail(input.number);
  } catch (err) {
    throw new Error(
      `Whether pull request #${input.number} is part of a stack could not be read (${errorText(err)}); nothing was merged. Try again.`,
    );
  }
  if (!detail)
    throw new Error(
      `Whether pull request #${input.number} is part of a stack could not be read; nothing was merged. Try again.`,
    );
  requireReadableStack(input.number, detail);
  if (!detail.stack) return {};
  try {
    return {
      stack: detail.stack,
      members: await stackMembers(detail.stack.number),
    };
  } catch (err) {
    throw new Error(
      `Pull request #${input.number} is in stack ${detail.stack.number}, whose members could not be read (${errorText(err)}); nothing was merged.`,
    );
  }
}

function requireReadableStack(number: number, detail: PullRequestDetail): void {
  if (detail.stackUnknownReason)
    throw new Error(
      `Pull request #${number} was not merged: ${detail.stackUnknownReason}, and merging a stacked pull request can merge the ones below it too.`,
    );
}

/**
 * Refuse a merge that would land more than this one pull request (Tier A of
 * `docs/pull-requests.md#native-stacks`): one with OPEN pull requests below it
 * in its stack, or one whose direct base is not the stack's base. What is left
 * merges exactly one pull request into a base every surface showed, so every
 * other classification holds unchanged.
 *
 * The identity read must describe the SAME stack the members were read for —
 * number, size, position and base — or the member list may be describing a
 * stack that has since changed shape. There is no degraded path: without that
 * read nothing merges.
 */
function requireMergeableStackPosition(
  input: MergePullRequestInput,
  evidence: StackEvidence | undefined,
  detail: PullRequestDetail | null,
): void {
  if (!evidence) return;
  // Never judged on the earlier evidence alone: the last read is what binds
  // it (see the identity read above, which requires one here).
  if (!detail)
    throw new Error(
      `Pull request #${input.number} could not be re-read before merging, so its stack could not be confirmed; nothing was merged.`,
    );
  requireReadableStack(input.number, detail);
  const stack = evidence.stack;
  const current = detail.stack;
  if (!samePullRequestStack(stack, current))
    throw new Error(
      `The stack of pull request #${input.number} changed while it was being merged (${describeStack(stack)} → ${describeStack(current)}); nothing was merged. Look at it again and decide.`,
    );
  if (!stack || !evidence.members) return;
  const members = evidence.members.members;
  const index = members.findIndex((member) => member.number === input.number);
  if (evidence.members.number !== stack.number || index < 0)
    throw new Error(
      `Stack ${stack.number} as listed does not contain pull request #${input.number}; nothing was merged. Look at it again and decide.`,
    );
  // Members are listed bottom to top and stay listed once merged, so what
  // stands below this one is everything before it that has not merged —
  // nearest first. `position` cannot say it: it never changes as the stack
  // merges down.
  const below = members.slice(0, index).reverse();
  const open = below.filter((member) => member.state === "open");
  if (open.length > 0) {
    const list = open.map((member) => `#${member.number}`).join(", ");
    throw new Error(
      `Pull request #${input.number} is stacked on open pull request${open.length === 1 ? "" : "s"} ${list}; merging it would merge ${open.length === 1 ? "that one" : "them"} into ${stack.baseBranch} too. Merge #${open.at(-1)!.number} first; nothing was merged.`,
    );
  }
  const closed = below.filter((member) => member.state === "closed");
  if (closed.length > 0)
    throw new Error(
      `Pull request #${input.number} is stacked on ${closed.map((member) => `#${member.number}`).join(", ")}, closed without merging; nothing was merged.`,
    );
  const directBase = detail.baseBranch;
  if (directBase !== stack.baseBranch)
    throw new Error(
      `Pull request #${input.number} targets ${directBase}, but its stack lands on ${stack.baseBranch}; merging it would merge the pull requests below it too. Merge the bottom of the stack first; nothing was merged.`,
    );
}

function describeStack(stack: PullRequestStack | undefined): string {
  return stack
    ? `stack ${stack.number}, ${stack.position} of ${stack.size} on ${stack.baseBranch}`
    : "not stacked";
}

/**
 * The authoritative capability answer for THIS merge, plus everything it
 * decides — for every merge surface, under the mutation lock.
 *
 * A merge is an irreversible outward action, so it asks what the repository
 * allows NOW: a forced read that can neither be served from the cache nor adopt
 * a request that was already in flight. An unknown answer refuses (the
 * contract's fail-closed rule) and says why, instead of sending a guessed
 * method to the provider.
 *
 * A MANAGED caller also states what it decided — whether this base was the
 * default branch, which default branch that judgement was made against, and the
 * supported set an approval was answered with. Those facts are checked against
 * this same fresh answer, because they are what separates a pre-authorized
 * merge from one that needs a human: a repository whose default branch moved
 * could otherwise turn a direct merge into an unapproved default-branch merge,
 * or let an approval execute after its base stopped being the default.
 * Ordinary human merges state no decision and stay direct.
 */
async function requireMergeCapabilities(
  input: MergePullRequestInput,
): Promise<PullRequestRepositoryCapabilities> {
  const capabilities = await repositoryCapabilitiesFor(input.provider, {
    fresh: true,
  });
  if (!capabilities.mergeMethods)
    throw new Error(
      `The repository's supported merge methods could not be read${
        capabilities.unknownReason ? ` (${capabilities.unknownReason})` : ""
      }, so pull request #${input.number} was not merged.`,
    );
  if (!capabilities.mergeMethods.includes(input.method))
    throw new Error(
      `The repository does not allow the ${input.method} merge method for pull request #${input.number}. Supported: ${capabilities.mergeMethods.join(", ") || "none"}.`,
    );

  const decision = input.managedDecision;
  if (!decision) return capabilities;
  if (!capabilities.defaultBranch)
    throw new Error(
      `The repository's default branch could not be read${
        capabilities.unknownReason ? ` (${capabilities.unknownReason})` : ""
      }, so pull request #${input.number} could not be classified and was not merged.`,
    );
  if (capabilities.defaultBranch !== decision.defaultBranch)
    throw new ManagedFinishRefusedError(
      "default-branch-changed",
      `The repository default branch changed from ${decision.defaultBranch} to ${capabilities.defaultBranch} while pull request #${input.number} was being merged; nothing was merged. Re-check it and decide again.`,
      {
        defaultBranch: capabilities.defaultBranch,
        decidedDefaultBranch: decision.defaultBranch,
      },
    );
  if (
    decision.approvedMethods &&
    (decision.approvedMethods.length !== capabilities.mergeMethods.length ||
      decision.approvedMethods.some(
        (method, index) => method !== capabilities.mergeMethods?.[index],
      ))
  )
    throw new Error(
      `The repository's supported merge methods changed from the approved ${decision.approvedMethods.join(", ") || "none"} to ${capabilities.mergeMethods.join(", ") || "none"}; nothing was merged. Decide again with the current set.`,
    );
  return capabilities;
}

/**
 * Refuse a merge whose target is no longer the pull request its caller decided
 * about — the same identity the caller stated, re-read under the mutation lock
 * as the LAST provider read before merging.
 *
 * A RETARGET is the case this exists for: an external edit can move a ready
 * pull request from a topic base onto the repository's default branch without
 * touching its head, so every head-based precondition still passes while the
 * merge lands somewhere that required a human approval. Head branch, base
 * branch and draft state are therefore all bound here — and for a managed
 * caller, so is the base's DEFAULT-BRANCH standing, since "this base is not the
 * default" is the fact that made the merge pre-authorized in the first place.
 */
function requireUnchangedMergeTarget(
  input: MergePullRequestInput,
  detail: PullRequestDetail,
  capabilities: PullRequestRepositoryCapabilities,
): void {
  if (
    detail.headBranch !== input.headBranch ||
    detail.baseBranch !== input.baseBranch
  )
    throw new ManagedFinishRefusedError(
      "branches-changed",
      `Pull request #${input.number} is now ${detail.headBranch} → ${detail.baseBranch}, not the ${input.headBranch} → ${input.baseBranch} this merge was decided for. Nothing was merged; re-check it and decide again.`,
      detail,
    );
  if (detail.draft)
    throw new ManagedFinishRefusedError(
      "draft",
      `Pull request #${input.number} is a draft again; nothing was merged.`,
      detail,
    );
  const decision = input.managedDecision;
  if (!decision) return;
  const isDefaultBranch = detail.baseBranch === capabilities.defaultBranch;
  if (isDefaultBranch !== decision.baseIsDefaultBranch)
    throw new ManagedFinishRefusedError(
      "default-branch-changed",
      isDefaultBranch
        ? `Pull request #${input.number} now targets ${detail.baseBranch}, which IS the repository default branch; that merge needs a human approval and nothing was merged.`
        : `Pull request #${input.number} now targets ${detail.baseBranch}, which is no longer the repository default branch ${capabilities.defaultBranch ?? "(unknown)"}; the approval answered a different question and nothing was merged.`,
      {
        ...detail,
        ...(capabilities.defaultBranch
          ? { defaultBranch: capabilities.defaultBranch }
          : {}),
        decidedDefaultBranch: decision.defaultBranch,
      },
    );
}

/**
 * Re-fetch once after a refusal; provider state, never error text, classifies
 * it. A conflicting answer HERE may be stated as confirmed evidence — the
 * provider refused the merge itself, and this read reproduces why — but only
 * about the SAME head the merge was conditioned on.
 *
 * Every merge now carries an atomic head precondition, so one thing a refusal
 * routinely means is "that head is no longer the head". In that race the read
 * below describes the NEW head, and Forgejo in particular reports a
 * just-published head as not mergeable while it recomputes. Reading that as a
 * base conflict would tell the user to rebase — and hand an armed Workflow Run
 * a terminal conflict it cannot re-settle (Task 535) — when the truth is simply
 * that the branch moved and nothing merged. A head this classification cannot
 * tie to the refused one therefore projects as an ordinary moved-head
 * observation and leaves the provider's own refusal standing.
 */
async function classifyMergeRefusalAsBaseConflict(
  input: MergePullRequestInput,
  observations: ReservedPullRequestObservation[],
  conditionedHead: string | undefined,
): Promise<boolean> {
  const detail = await input.provider
    .pullRequestDetail(input.number)
    .catch(() => null);
  if (!detail) return false;
  // An unknown conditioned head is not a licence to claim one: the provider
  // derived its own precondition from a read this seam never saw, so nothing
  // here can attribute the refusal to the base rather than to that head.
  const describesRefusedHead =
    Boolean(conditionedHead) &&
    detail.headSha.toLowerCase() === conditionedHead!.toLowerCase();
  const conflict =
    describesRefusedHead &&
    detail.state === "open" &&
    detail.mergeable === false;
  await projectFreshPullRequestSnapshot(observations, detail, {
    confirmedConflict: conflict,
    ...(conflict
      ? {
          actionError: `The base moved; use Rebase and re-review before merging pull request #${input.number}.`,
        }
      : {}),
  });
  if (input.worktreeId) invalidateWorktreeHosting(input.worktreeId);
  return conflict;
}

/**
 * What a fresh read may say about `conflicts`, which is CONFIRMED evidence and
 * nothing less: an armed Workflow Run consumes it as a terminal base conflict
 * that pauses the run and cannot be re-settled (Task 535). `mergeable: true`
 * clears it and a confirmed conflict sets it; every other answer — unknown, or
 * one conflicting read nothing has reproduced — leaves the card's own answer
 * alone rather than inventing or erasing one.
 */
function conflictsPatch(
  detail: PullRequestDetail,
  confirmedConflict: boolean,
): Partial<PullRequestCard> {
  if (confirmedConflict) return { conflicts: true };
  return detail.mergeable === true ? { conflicts: false } : {};
}

async function projectFreshPullRequestSnapshot(
  observations: ReservedPullRequestObservation[],
  detail: PullRequestDetail,
  options: { actionError?: string; confirmedConflict?: boolean } = {},
): Promise<void> {
  const { actionError, confirmedConflict = false } = options;
  for (const { card, token } of observations) {
    const updated = patchPullRequestCardObservation(
      card.id,
      token,
      {
        status: detail.state,
        draft: detail.draft ? true : undefined,
        mergeable: detail.mergeable,
        ...conflictsPatch(detail, confirmedConflict),
        ...(actionError ? { actionMessage: undefined, actionError } : {}),
      },
      { observedHeadSha: detail.headSha },
    );
    if (updated)
      await observePullRequestCardForWorkflows(updated, detail.headSha).catch(
        () => undefined,
      );
  }
}

/**
 * Every OPEN live card for one pull request. Repo identity comes from
 * `repoLockKey` over the checkout each card speaks for now ({@link cardRepoKey})
 * so a card created inside a worktree matches an outward transition issued from
 * the worktree page (and vice versa), and keeps matching once that worktree is
 * retired, while a same-numbered pull request in a DIFFERENT repository never
 * does.
 *
 * Shared with `pullRequestClose.ts`: merging and closing must reach exactly the
 * same set of cards, or one of the two would leave a duplicate card open.
 */
export async function openCardsForPullRequest(
  identity: Omit<PullRequestIdentity, "repoUrl">,
): Promise<PullRequestCard[]> {
  const candidates = openPullRequestCards().filter(
    (card) =>
      card.number === identity.number &&
      card.provider === identity.providerKind,
  );
  if (candidates.length === 0) return [];
  const key = await checkoutGitOn(identity.side).repoLockKey(identity.repoPath);
  const matched: PullRequestCard[] = [];
  for (const card of candidates)
    if ((await cardRepoKey(card)) === key) matched.push(card);
  return matched;
}

async function cardsForMergedPullRequest(
  input: MergePullRequestInput,
): Promise<PullRequestCard[]> {
  return openCardsForPullRequest({
    repoPath: input.repoPath,
    side: input.side,
    providerKind: input.provider.kind,
    number: input.number,
  });
}

/* ------------------------------- linked Task ------------------------------- */

/**
 * What one card's linked Task answered: the card patch that refreshes its
 * summary, and — separately — the suggestion this call actually CREATED.
 *
 * The two are not the same fact. Repeating a `done` suggestion writes nothing
 * (`resolveStatusWrite` keeps the first one's timestamp, since how long it has
 * sat unanswered is the useful part), so a suggestion that already stood is a
 * summary worth showing but never a write worth claiming.
 */
interface LinkedTaskSuggestion {
  patch: { linkedTask?: TaskSummary };
  /** Present only when THIS call turned "no standing suggestion" into one. */
  created?: TaskSummary;
}

/**
 * A merged pull request is EVIDENCE about the Task, not authority over it: the
 * merge writes a `done` SUGGESTION with its reason and lets the user answer.
 * The card's Mark-done button is that answer.
 */
function suggestLinkedTaskDoneOutcome(
  card: PullRequestCard,
): LinkedTaskSuggestion {
  const linked = card.linkedTask;
  if (!linked) return { patch: {} };
  const task = readTask(linked.id);
  if (!task || task.status === "done") return { patch: {} };
  // A `done` suggestion already standing is the answer this merge would ask
  // for: refresh what the card shows, write nothing, and claim nothing.
  if (task.statusSuggestion?.to === "done")
    return { patch: { linkedTask: taskSummaryOf(task) } };
  try {
    const updated = updateTask(linked.id, {
      status: "done",
      actor: { kind: "agent", id: card.sessionId },
      statusReason: `PR #${card.number ?? "?"} merged`,
      suggestOnly: true,
    });
    const summary = taskSummaryOf(updated);
    return { patch: { linkedTask: summary }, created: summary };
  } catch (err) {
    // The suggestion is bookkeeping about a merge that already happened; it
    // must never turn a completed merge into a reported failure.
    console.warn(
      `[pull-request] Task ${linked.id} got no done suggestion:`,
      errorText(err),
    );
    return { patch: {} };
  }
}

/** Called by the watcher when it OBSERVES a merge that happened elsewhere. */
export function suggestLinkedTaskDone(card: PullRequestCard): PullRequestCard {
  const { patch } = suggestLinkedTaskDoneOutcome(card);
  return patch.linkedTask ? patchPullRequestCard(card.id, patch) : card;
}

/* --------------------------------- HTTP ------------------------------------ */

/**
 * `POST /api/worktrees/:id/merge-pr` — the worktree page's merge button, on the
 * shared projection above. The LOCAL consequences stay out of it: removing the
 * worktree and settling the session are their own decision, offered on the card
 * where the state that justifies them is visible.
 */
export async function mergeWorktreePullRequest(
  row: WorktreeRow,
  input: WorktreeMergePrRequest,
): Promise<WorktreeMergePrResponse> {
  if (isMainWorktreeId(row.id))
    throw new Error("The main checkout has no pull request to merge.");
  const side = checkoutSideOf(row);
  const provider = await hostingProviderForRepo(side, row.path);
  if (!provider)
    throw new Error(
      "No git hosting provider is configured for this repository.",
    );
  const pr = await provider.findPullRequestForBranch(row.branch);
  if (!pr) throw new Error(`No pull request found for ${row.branch}.`);
  if (pr.state !== "open")
    throw new Error(`Pull request #${pr.number} is already ${pr.state}.`);

  const { result } = await mergePullRequestAndProject({
    provider,
    repoPath: row.path,
    side,
    number: pr.number,
    headBranch: row.branch,
    baseBranch: row.baseBranch,
    method: input.method,
    ...(input.deleteBranch === false ? { deleteBranch: false } : {}),
    worktreeId: row.id,
  });
  if (result.outcome === "pending")
    return {
      worktreeId: row.id,
      status: "pending",
      pr,
      method: result.method,
      branchDeleted: false,
      pendingReason: result.pendingReason,
    };
  return {
    worktreeId: row.id,
    status: "merged",
    pr: { ...pr, state: "merged" },
    method: result.method,
    branchDeleted: result.branchDeleted,
  };
}
