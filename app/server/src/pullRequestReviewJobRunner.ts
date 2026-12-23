/**
 * The one-click review start (`docs/pull-requests.md`, "Start review"): a
 * durable job that prepares a pull request's checkout and starts a review
 * session in it with the user's saved defaults, while nobody watches.
 *
 * It owns no guard of its own. The checkout is the Review checkout
 * (`checkoutPullRequestFromView`: the per-PR lock, the head verification, the
 * refusal classification), the session is a first send (`runFirstSend`: the
 * persona gate, account admission, model checks, the developer-worktree guard
 * and the runtime-prompt door), and the session is bound to the checkout's
 * verified worktree id exactly as the Review draft binds it. What is here is
 * the ORDER and the record:
 *
 *  queued → preparing (checkout) → starting (recheck, Task, session, prompt)
 *         → started, or refused / failed with the reason, retryable.
 *
 * The runtime is pinned when the job is created ({@link ReviewJobSelection}):
 * every retry and resume runs on it, never on the defaults as they stand
 * later, so the engine (and with it whose id a session takes) cannot change
 * under a job that reserved an id or attempted a creation. A pinned runtime
 * that can no longer run ends the job without Retry; Start review then starts
 * it over on the current defaults, which is safe only because it created
 * nothing.
 *
 * The job always knows whether its session exists. The engine says so the
 * moment creation returns (`sessionExists`), before its window or anything
 * else can refuse or throw, and that id is written then, so a retry or a
 * restart resumes THAT session and never creates a second. Claude takes our
 * id, which is reserved on the row before creation but stays server-side
 * until the session exists: a retry on the pinned Claude creates under it
 * again, so it cannot become a second session either. pi mints its own id,
 * so a creation that began (`creating`) and never reported back may have left
 * a session the job cannot name, and a session whose id the job failed to
 * record is one it cannot name either: such a job fails without Retry, live
 * or at boot ({@link sessionUnprovable}).
 */
import { randomUUID } from "node:crypto";
import {
  executableHarnessForModelProvider,
  unavailableHarnessReason,
  type Harness,
  type PromptAttachment,
  type PullRequestInventoryItem,
  type PullRequestReviewSettings,
  type PullRequestViewCheckoutRequest,
  type PullRequestViewCheckoutResponse,
} from "@assistant/shared";
import {
  renderPullRequestReviewPrompt,
  withReviewReportConvention,
  type PullRequestReviewJobStartRequest,
  type PullRequestReviewJobResponse,
} from "@assistant/shared/pullRequestReviewJobs";
import { liveSessionIdsForWorktree } from "./db/worktreeStore.ts";
import {
  pullRequestReviewJobStore,
  type ReviewJobPatch,
  type ReviewJobRecord,
  type ReviewJobSelection,
} from "./db/pullRequestReviewJobStore.ts";
import { credentialProfileById } from "./credentialProfiles.ts";
import { sessionStore } from "./db/sessionStore.ts";
import { errorText } from "./errors.ts";
import {
  developerWorktreeRefusal,
  firstSendContext,
  resolveFirstSendWorktree,
  resumeFirstSendContext,
  runFirstSend,
  type FirstSendHost,
} from "./firstSendFlow.ts";
import {
  firstSendEngine,
  type FirstSendRequest,
} from "./harnesses/firstSend.ts";
import { harnessRegistry } from "./harnesses/registry.ts";
import type { LiveSession } from "./harness.ts";
import { readPullRequestInventorySnapshot } from "./pullRequestInventorySnapshot.ts";
import {
  checkoutPullRequestFromView,
  readPullRequestForView,
} from "./pullRequestViewCheckout.ts";
import { PullRequestViewMergeError } from "./pullRequestViewMerge.ts";
import type { PromptDeliveryReceipt } from "./session/runtime/promptDelivery.ts";
import { promptRuntimeSession } from "./session/runtimePrompt.ts";
import { getSettings } from "./settings.ts";
import { publishSessionRowsNow } from "./stateTopics.ts";
import { listSessionTasks, taskSummaryFor } from "./tasks.ts";

/** A refusal or failure the job records, with whether Retry may run it. */
class JobEnded extends Error {
  constructor(
    readonly state: "refused" | "failed",
    message: string,
    readonly retryable = true,
    /** The pinned runtime cannot run: Start review starts the job over. */
    readonly runtimeUnusable = false,
  ) {
    super(message);
  }
}

/** The pull request as the provider reports it at the recheck. */
interface PullRequestNow {
  state: "open" | "merged" | "closed";
  headSha: string;
  headBranch: string;
  baseBranch: string;
}

/** The side effects a job reaches; injectable for tests. */
export interface ReviewJobOperations {
  settings(): PullRequestReviewSettings;
  inventoryItem(
    request: PullRequestViewCheckoutRequest,
  ): PullRequestInventoryItem | undefined;
  checkout(
    request: PullRequestViewCheckoutRequest,
  ): Promise<PullRequestViewCheckoutResponse>;
  readPullRequest(
    request: PullRequestViewCheckoutRequest,
  ): Promise<PullRequestNow>;
  /** The live Task ids each tier of the Task derivation may choose from. */
  claimingTaskIds(worktreeId: string): string[];
  isLiveTask(taskId: string): boolean;
  firstSend(msg: FirstSendRequest, host: FirstSendHost): Promise<unknown>;
  /**
   * Why a pinned runtime can no longer run at all (its engine is switched
   * off, its account was deleted), or undefined. A refusal that may pass (an
   * account at its limit) is the first send's, and stays retryable.
   */
  pinnedRuntimeRefusal(selection: ReviewJobSelection): string | undefined;
  /** The session for an id, opening it from disk; undefined when it is gone. */
  acquireSession(sessionId: string): Promise<LiveSession | undefined>;
  /** Whether the session was deleted (its row is tombstoned). */
  sessionDeleted(sessionId: string): boolean;
  /** How many entries its log holds; > 0 means the prompt already landed. */
  messageCount(sessionId: string): number | undefined;
  prompt(
    live: LiveSession,
    text: string,
    attachments: PromptAttachment[],
  ): PromptDeliveryReceipt;
  sessionRowsChanged(): void;
  newSessionId(): string;
}

function identityOf(
  job: Pick<
    ReviewJobRecord,
    "projectId" | "provider" | "repositoryKey" | "number"
  >,
): PullRequestViewCheckoutRequest {
  return {
    projectId: job.projectId,
    provider: job.provider,
    repositoryKey: job.repositoryKey,
    number: job.number,
  };
}

function sameIdentity(
  item: PullRequestInventoryItem,
  request: PullRequestViewCheckoutRequest,
): boolean {
  return (
    item.projectId === request.projectId &&
    item.provider === request.provider &&
    item.repositoryKey === request.repositoryKey &&
    item.number === request.number
  );
}

const liveOperations: ReviewJobOperations = {
  settings: () => getSettings().pullRequestReview,
  inventoryItem: (request) => {
    const snapshot = readPullRequestInventorySnapshot();
    const items = snapshot
      ? (snapshot.projects[request.projectId]?.items ?? [])
      : [];
    return items.find((item) => sameIdentity(item, request));
  },
  checkout: (request) => checkoutPullRequestFromView(request),
  readPullRequest: (request) => readPullRequestForView(request),
  claimingTaskIds: (worktreeId) => [
    ...new Set(
      liveSessionIdsForWorktree(worktreeId).flatMap((sessionId) =>
        listSessionTasks("developer", sessionId).map((task) => task.id),
      ),
    ),
  ],
  isLiveTask: (taskId) => taskSummaryFor(taskId) !== null,
  firstSend: (msg, host) => runFirstSend(msg, host),
  pinnedRuntimeRefusal: (selection) => {
    const harness = selection.harness;
    if (firstSendEngine(harness).disabled())
      return `The ${harness} engine Start review pinned is switched off.`;
    if (
      selection.credentialProfileId &&
      !credentialProfileById(selection.credentialProfileId)
    )
      return `The account Start review pinned (${selection.credentialProfileId}) no longer exists.`;
    return undefined;
  },
  acquireSession: (sessionId) => harnessRegistry.acquireById(sessionId),
  sessionDeleted: (sessionId) =>
    sessionStore.getIncludingDeleted(sessionId)?.deletedAt !== undefined,
  messageCount: (sessionId) => sessionStore.get(sessionId)?.messageCount,
  prompt: (live, text, attachments) =>
    promptRuntimeSession(live, text, { attachments }),
  sessionRowsChanged: () => publishSessionRowsNow(),
  newSessionId: () => randomUUID(),
};

let operations = liveOperations;

/** Test seam: replace some side effects; `null` restores the live ones. */
export function setReviewJobOperationsForTests(
  override: Partial<ReviewJobOperations> | null,
): void {
  operations = override ? { ...liveOperations, ...override } : liveOperations;
}

/** Jobs this process is running; a second kick of one is a no-op. */
const running = new Map<string, Promise<void>>();
let admissionsClosed = false;

/** Test seam: wait for every running job. */
export async function settleReviewJobsForTests(): Promise<void> {
  while (running.size) await Promise.all([...running.values()]);
}

/** Test seam: forget the drain and every run. */
export function resetReviewJobRunnerForTests(): void {
  admissionsClosed = false;
  running.clear();
}

/** Deployment drain: start nothing new; a queued job waits for the restart. */
export function closeReviewJobAdmissions(): void {
  admissionsClosed = true;
}

function kick(id: string): void {
  if (admissionsClosed || running.has(id)) return;
  const run = runJob(id).finally(() => running.delete(id));
  running.set(id, run);
}

function write(
  job: ReviewJobRecord,
  from: ReviewJobRecord["state"][],
  patch: ReviewJobPatch,
): ReviewJobRecord {
  const written = pullRequestReviewJobStore.transition(job.id, from, patch);
  // Another step (a recovery, a retry) owns the job now: stop quietly.
  if (!written) throw new JobLost();
  return written;
}

class JobLost extends Error {}

/**
 * Start Review for this pull request and head: the job that already exists
 * for it (a second press, deduplicated), or a new one, running from now on.
 */
export function startPullRequestReviewJob(
  request: PullRequestReviewJobStartRequest,
  now = Date.now(),
): PullRequestReviewJobResponse {
  const settings = operations.settings();
  if (!settings.defaultsSaved)
    throw new PullRequestViewMergeError(
      "Start review has no saved defaults yet. Choose them in Settings → Pull request, or use Customize… to open the review draft.",
      409,
    );
  const identity = identityOf(request);
  const existing = pullRequestReviewJobStore.forHead(request);
  if (existing) {
    // Pressed again on a head whose job settled refused or failed: the press
    // asks for the review once more. A job that provably created nothing
    // starts over on the defaults as they stand now (a new job in all but its
    // row), which is what a pinned runtime that can no longer run waits for.
    // A job with a session runs its Retry, on its pinned runtime. Any other
    // job is answered as it stands, for the client to show.
    const settled = existing.state === "refused" || existing.state === "failed";
    if (
      settled &&
      createdNothing(existing) &&
      (existing.retryable || existing.runtimeUnusable)
    )
      return restartPullRequestReviewJob(existing, selectionOf(settings));
    if (settled && existing.retryable && !sessionUnprovable(existing))
      return retryPullRequestReviewJob(existing.id);
    return { job: summary(existing), created: false };
  }
  const item = operations.inventoryItem(identity);
  if (!item)
    throw new PullRequestViewMergeError(
      `Pull request #${request.number} is not in your inventory, so it cannot be reviewed from here.`,
      404,
    );
  if (item.state !== "open")
    throw new PullRequestViewMergeError(
      `Pull request #${request.number} is ${item.state}; there is nothing to review.`,
      409,
    );
  const { job, created } = pullRequestReviewJobStore.findOrCreate({
    ...identity,
    headSha: request.headSha,
    title: item.title,
    url: item.url,
    selection: selectionOf(settings),
    now,
  });
  if (created) kick(job.id);
  return { job: summary(job), created };
}

/** Run a refused or failed job again, from where its record says it stands. */
export function retryPullRequestReviewJob(
  id: string,
): PullRequestReviewJobResponse {
  const job = pullRequestReviewJobStore.get(id);
  if (!job)
    throw new PullRequestViewMergeError(
      `Review job ${id} does not exist.`,
      404,
    );
  if (job.state !== "refused" && job.state !== "failed")
    return { job: summary(job), created: false };
  if (!job.retryable || sessionUnprovable(job))
    throw new PullRequestViewMergeError(
      job.reason ?? "This review job cannot be retried.",
      409,
    );
  const queued = pullRequestReviewJobStore.transition(
    id,
    ["refused", "failed"],
    { state: "queued", reason: null },
  );
  if (!queued)
    return { job: summary(pullRequestReviewJobStore.get(id)!), created: false };
  kick(id);
  return { job: summary(queued), created: false };
}

/**
 * Start a settled job over on another runtime: Start review's answer for a
 * job that provably created nothing. Its reservation (if any) goes with the
 * old runtime, which never began a creation under it.
 */
function restartPullRequestReviewJob(
  job: ReviewJobRecord,
  selection: ReviewJobSelection,
): PullRequestReviewJobResponse {
  const queued = pullRequestReviewJobStore.transition(
    job.id,
    ["refused", "failed"],
    {
      state: "queued",
      reason: null,
      retryable: true,
      runtimeUnusable: false,
      sessionId: null,
      attachTaskId: null,
      selection,
    },
  );
  if (!queued)
    return {
      job: summary(pullRequestReviewJobStore.get(job.id)!),
      created: false,
    };
  kick(job.id);
  return { job: summary(queued), created: false };
}

function summary(job: ReviewJobRecord) {
  return pullRequestReviewJobStore.summary(job.id)!;
}

/** The saved defaults, as the runtime a new job pins. */
function selectionOf(settings: PullRequestReviewSettings): ReviewJobSelection {
  const harness = executableHarnessForModelProvider(settings.provider);
  if (!harness)
    throw new PullRequestViewMergeError(
      unavailableHarnessReason(undefined, settings.provider) ??
        "No executable harness serves this model.",
      409,
    );
  return {
    harness,
    provider: settings.provider,
    modelId: settings.modelId,
    thinkingLevel: settings.thinkingLevel,
    ...(settings.credentialProfileId
      ? { credentialProfileId: settings.credentialProfileId }
      : {}),
    agentType: settings.agentType,
    agent: settings.agent,
    promptTemplate: settings.promptTemplate,
  };
}

/** No engine was ever asked to create this job's session: none can exist. */
function createdNothing(job: ReviewJobRecord): boolean {
  return job.sessionId === undefined && job.sessionAttemptedAt === undefined;
}

/**
 * Whether a session may exist that a retry could not find. A retry is safe
 * only when absence is provable (no creation began) or the created session's
 * id is on the row: confirmed, or the id reserved for the pinned engine that
 * creates under it (a retry acquires it, or creates under that same id). A
 * reservation another engine would not honour names nothing.
 */
function sessionUnprovable(job: ReviewJobRecord): boolean {
  if (job.sessionId !== undefined || job.sessionAttemptedAt === undefined)
    return false;
  const harness = job.selection.harness;
  return !(
    job.reservedSessionId !== undefined &&
    job.harness === harness &&
    firstSendEngine(harness).takesClientId
  );
}

const SESSION_UNKNOWN_HINT =
  "A session may exist that this job never learned of. Look for it among the checkout's sessions, or use Customize… to start one.";

/**
 * Boot: no job stays in flight across a restart. Queued and preparing jobs
 * have created nothing, so they run again. A job cut off while starting its
 * session is failed with Retry, never resumed unasked, and failed as not
 * retryable when a retry could start a second session.
 */
export function recoverPullRequestReviewJobs(): {
  resumed: number;
  failed: number;
} {
  const pruned = pullRequestReviewJobStore.pruneAtBoot();
  if (pruned > 0) console.log(`[review-jobs] dropped ${pruned} settled job(s)`);
  let resumed = 0;
  let failed = 0;
  for (const job of pullRequestReviewJobStore.all()) {
    if (job.state === "queued" || job.state === "preparing") {
      if (
        job.state === "preparing" &&
        !pullRequestReviewJobStore.transition(job.id, ["preparing"], {
          state: "queued",
        })
      )
        continue;
      kick(job.id);
      resumed++;
      continue;
    }
    if (job.state !== "starting") continue;
    if (job.promptAppended) {
      pullRequestReviewJobStore.transition(job.id, ["starting"], {
        state: "started",
        reason: null,
      });
      continue;
    }
    const unknown = sessionUnprovable(job);
    pullRequestReviewJobStore.transition(job.id, ["starting"], {
      state: "failed",
      reason: unknown
        ? `The server restarted while the review session was being created. ${SESSION_UNKNOWN_HINT}`
        : "The server restarted while the review session was being started. Retry resumes it.",
      retryable: !unknown,
    });
    failed++;
  }
  return { resumed, failed };
}

async function runJob(id: string): Promise<void> {
  let job = pullRequestReviewJobStore.get(id);
  if (!job || job.state !== "queued") return;
  try {
    await advance(job);
  } catch (err) {
    if (err instanceof JobLost) return;
    job = pullRequestReviewJobStore.get(id);
    if (!job) return;
    const ended =
      err instanceof JobEnded
        ? err
        : new JobEnded(
            "failed",
            err instanceof PullRequestViewMergeError
              ? err.message
              : `The review could not be started: ${errorText(err)}`,
          );
    if (!(err instanceof JobEnded))
      console.warn(`[review-jobs] job ${id} failed:`, errorText(err));
    // Whatever ended it, a creation that began and never named its session
    // could be a second one on Retry. (A JobEnded that is already not
    // retryable carries its own reason.)
    const unknown = ended.retryable && sessionUnprovable(job);
    pullRequestReviewJobStore.transition(
      id,
      ["queued", "preparing", "starting"],
      {
        state: ended.state,
        reason: unknown
          ? `${ended.message} ${SESSION_UNKNOWN_HINT}`
          : ended.message,
        retryable: ended.retryable && !unknown,
        runtimeUnusable: ended.runtimeUnusable,
      },
    );
  }
}

async function advance(queued: ReviewJobRecord): Promise<void> {
  // The runtime pinned at the press, never the defaults as they stand now.
  const selection = queued.selection;
  const harness = selection.harness;
  const unavailable = unavailableHarnessReason(harness, selection.provider);
  if (unavailable) throw new JobEnded("refused", unavailable, false, true);
  let job = queued;
  // A session that already exists (a retry after a failed prompt, or after a
  // creation whose later step failed) is resumed in its own worktree; only a
  // job without one prepares a checkout. A reserved id is looked up too: a
  // creation under it may have finished without reporting back.
  const known = job.sessionId ?? job.reservedSessionId;
  const existing = known ? await operations.acquireSession(known) : undefined;
  if (known && !existing && operations.sessionDeleted(known))
    // The user ended it, and a new one is theirs to ask for.
    throw new JobEnded(
      "failed",
      `Review session ${known} was deleted. Use Customize… to start another review of this head.`,
      false,
    );
  if (existing && !job.sessionId)
    job = write(job, ["queued"], { sessionId: existing.sessionId });
  else if (job.sessionId && !existing)
    // A session that holds nothing to resume (a pi session gone before its
    // first prompt was written): forgetting it cannot leave a second behind.
    // A reservation is kept instead: the creation reuses it.
    job = write(job, ["queued"], { sessionId: null });
  let checkoutTaskIds: readonly string[] = [];
  if (!existing && createdNothing(job)) {
    // Checked before the checkout, where nothing can be left behind. A job
    // whose creation began goes on to the first send, which refuses there.
    const unusable = operations.pinnedRuntimeRefusal(selection);
    if (unusable)
      throw new JobEnded(
        "failed",
        `${unusable} Retry would run the same runtime this job pinned when Start review was pressed. Press Start review to start over with your current defaults.`,
        false,
        true,
      );
  }
  if (!existing) {
    job = write(job, ["queued"], { state: "preparing", reason: null });
    ({ job, checkoutTaskIds } = await prepare(job));
  } else {
    job = write(job, ["queued"], { state: "starting", reason: null });
  }
  const now = await recheck(job);
  if (job.sessionId && (operations.messageCount(job.sessionId) ?? 0) > 0) {
    // The prompt already landed (the outcome was lost to a restart or a
    // dropped write): the job is done, and prompting again would ask twice.
    write(job, ["starting"], {
      state: "started",
      promptAppended: true,
      reason: null,
    });
    return;
  }
  const text = withReviewReportConvention(
    renderPullRequestReviewPrompt(selection.promptTemplate, {
      number: job.number,
      title: job.title,
      url: job.url,
      repositoryKey: job.repositoryKey,
      baseBranch: now.baseBranch,
      headBranch: now.headBranch,
    }),
  );
  if (existing) {
    await promptExisting(job, existing, text);
    return;
  }
  await startSession(job, harness, text, checkoutTaskIds);
}

/** The Review checkout, then proof that it stands at the head this job reviews. */
async function prepare(
  job: ReviewJobRecord,
): Promise<{ job: ReviewJobRecord; checkoutTaskIds: readonly string[] }> {
  const response = await operations.checkout(identityOf(job));
  const { outcome } = response;
  if (outcome.status === "refused")
    throw new JobEnded("refused", outcome.reason);
  if (outcome.head !== job.headSha)
    throw new JobEnded(
      "refused",
      `#${job.number}'s head is now ${short(outcome.head)}, not ${short(job.headSha)} that Start review was pressed on. The checkout was brought to the new head; press Start review again to review it.`,
      false,
    );
  return {
    job: write(job, ["preparing"], {
      state: "starting",
      worktreeId: outcome.worktreeId,
    }),
    // The checkout's own Tasks, as the server's edges answered them: the
    // strongest tier of the Task derivation.
    checkoutTaskIds: outcome.taskIds,
  };
}

/**
 * Right before the session: the pull request must still be open and at the
 * head this job reviews. A checkout prepared at the right head is still the
 * wrong thing to review once the pull request moved on or closed.
 */
async function recheck(job: ReviewJobRecord): Promise<PullRequestNow> {
  const now = await operations.readPullRequest(identityOf(job));
  if (now.state !== "open")
    throw new JobEnded(
      "refused",
      `#${job.number} was ${now.state} before its review started. No session was started.`,
      false,
    );
  if (now.headSha !== job.headSha)
    throw new JobEnded(
      "refused",
      `#${job.number}'s head moved to ${short(now.headSha)} before its review started (Start review was pressed on ${short(job.headSha)}). Press Start review again to review the new head.`,
      false,
    );
  return now;
}

/**
 * The Task the review attaches, from server ids only, strongest relationship
 * first: the checkout's own Tasks, a Task claiming a session in the checkout,
 * the pull request's own links. A tier with several live candidates is
 * ambiguity and attaches none; a tier with none hands over to the next.
 */
export function reviewJobTask(
  tiers: readonly (readonly string[])[],
  isLive: (taskId: string) => boolean,
): string | undefined {
  for (const tier of tiers) {
    const live = [...new Set(tier)].filter(isLive);
    if (live.length === 0) continue;
    return live.length === 1 ? live[0] : undefined;
  }
  return undefined;
}

/** A new session through the first-send flow, its id recorded first. */
async function startSession(
  job: ReviewJobRecord,
  harness: Harness,
  text: string,
  checkoutTaskIds: readonly string[],
): Promise<void> {
  if (!job.worktreeId) throw new Error("The job has no verified checkout.");
  const selection = job.selection;
  const identity = identityOf(job);
  const taskId = reviewJobTask(
    [
      checkoutTaskIds,
      operations.claimingTaskIds(job.worktreeId),
      operations.inventoryItem(identity)?.taskIds ?? [],
    ],
    operations.isLiveTask,
  );
  // Claude takes our id: reserved BEFORE creation, so a retry creates under
  // the same one and can never make a second session. pi mints its own. For
  // both, the attempt is recorded as the engine starts creating, and the id
  // of the session that exists the moment creation returns.
  const clientId = firstSendEngine(harness).takesClientId
    ? (job.reservedSessionId ?? operations.newSessionId())
    : undefined;
  // The Task is recorded too, so a resume links the same one.
  let current = write(job, ["starting"], {
    ...(clientId ? { reserveSessionId: clientId } : {}),
    harness,
    attachTaskId: taskId ?? null,
  });
  const msg: FirstSendRequest = {
    type: "harnessSend",
    id: clientId ?? operations.newSessionId(),
    harness,
    agentType: selection.agentType,
    text,
    modelProvider: selection.provider,
    modelId: selection.modelId,
    thinkingLevel: selection.thinkingLevel,
    ...(selection.credentialProfileId
      ? { credentialProfileId: selection.credentialProfileId }
      : {}),
    ...(selection.agent ? { agent: selection.agent } : {}),
    ...(taskId ? { attachTaskId: taskId } : {}),
    projectId: job.projectId,
    worktreeId: job.worktreeId,
  };
  let refusal: string | undefined;
  let promptError: unknown;
  let appended = false;
  // A session that exists but whose id the job failed to write: whatever
  // follows, a retry could not find it, so the job ends without Retry.
  let unrecorded: string | undefined;
  const unrecordedEnd = (err: unknown) =>
    new JobEnded(
      "failed",
      `Review session ${unrecorded} was created, but the job could not record it${err === undefined ? "" : ` (${errorText(err)})`}. A retry could start a second session, so this job cannot run again. Open that session from the checkout's sessions, or use Customize… to start another.`,
      false,
    );
  const send = operations.firstSend(msg, {
    claimView: () => undefined,
    refuse: (refused) => {
      refusal = refused.message;
    },
    stagedWorktree: async (worktreeId) => {
      const resolved = await resolveFirstSendWorktree(worktreeId);
      if (resolved && "refusal" in resolved) {
        refusal = resolved.refusal.message;
        return undefined;
      }
      return resolved;
    },
    // A job never asks for "+ New worktree": it runs in the verified checkout.
    provisionWorktree: async () => null,
    admitWorktree: (agentType, worktree) => {
      const refused = developerWorktreeRefusal(agentType, worktree);
      if (refused) refusal = refused.message;
      return !refused;
    },
    creating: () => {
      current = write(current, ["starting"], {
        sessionAttemptedAt: Date.now(),
      });
    },
    sessionExists: (live) => {
      try {
        current = write(current, ["starting"], { sessionId: live.sessionId });
      } catch (err) {
        unrecorded = live.sessionId;
        // Stop the send here: nothing more runs on a session the job
        // cannot name.
        throw err;
      }
    },
    created: () => undefined,
    contextApplied: () => undefined,
    prompted: (_live, receipt) =>
      observeAppend(current.id, receipt, () => {
        appended = true;
      }),
    promptFailed: (_live, err) => {
      promptError = err;
    },
  });
  try {
    await send;
  } catch (err) {
    if (unrecorded !== undefined) throw unrecordedEnd(err);
    throw err;
  }
  if (unrecorded !== undefined) throw unrecordedEnd(undefined);
  if (appended) {
    markStarted(current.id);
    return;
  }
  if (refusal !== undefined) throw new JobEnded("failed", refusal);
  if (promptError !== undefined)
    throw new JobEnded(
      "failed",
      `The review session was created, but its prompt was not sent: ${errorText(promptError)}. Retry sends it to the same session.`,
    );
  // Settled without an append (a refusal the flow did not name, a duplicate):
  // never left in flight. Retry finds the prompt if it did land.
  throw new JobEnded(
    "failed",
    "The review session did not take its prompt. Retry sends it again.",
  );
}

/**
 * Resume: the session exists, its prompt never landed; send it there, with
 * the first-send context a fresh start would have applied (the Task the job
 * derived, the project context). The step that failed may have come before
 * the context was applied, or after; applying it again adds no duplicate.
 */
async function promptExisting(
  job: ReviewJobRecord,
  live: LiveSession,
  text: string,
): Promise<void> {
  const attachments = await resumeFirstSendContext(
    firstSendContext(
      {
        ...(job.attachTaskId ? { attachTaskId: job.attachTaskId } : {}),
        projectId: job.projectId,
      },
      null,
    ),
    { sessionId: live.sessionId, agentType: job.selection.agentType },
  );
  let appended = false;
  const receipt = operations.prompt(live, text, attachments);
  observeAppend(job.id, receipt, () => {
    appended = true;
  });
  try {
    await receipt;
  } catch (err) {
    if (appended) {
      markStarted(job.id);
      return;
    }
    throw new JobEnded(
      "failed",
      `The review prompt could not be sent to session ${live.sessionId}: ${errorText(err)}. Retry sends it again.`,
    );
  }
  if (appended) {
    markStarted(job.id);
    return;
  }
  throw new JobEnded(
    "failed",
    `Session ${live.sessionId} did not take the review prompt. Retry sends it again.`,
  );
}

/**
 * The job is `started` the moment the prompt is in the session's log, not
 * when the turn ends: the review runs on its own from there. The append can be
 * reported from inside the session's own write, so the record is written a
 * microtask later, outside any transaction; observers must not throw.
 */
function observeAppend(
  id: string,
  receipt: PromptDeliveryReceipt,
  onAppended: () => void,
): void {
  receipt.observe((event) => {
    if (event.type !== "appended") return;
    onAppended();
    queueMicrotask(() => {
      markStarted(id);
      try {
        operations.sessionRowsChanged();
      } catch (err) {
        console.warn(
          "[review-jobs] session list refresh failed:",
          errorText(err),
        );
      }
    });
  });
}

/** Record the start; a no-op once recorded. A lost write is only logged. */
function markStarted(id: string): void {
  try {
    pullRequestReviewJobStore.transition(id, ["starting"], {
      state: "started",
      promptAppended: true,
      reason: null,
    });
  } catch (err) {
    console.warn(
      `[review-jobs] job ${id}: recording the start failed:`,
      errorText(err),
    );
  }
}

function short(oid: string): string {
  return oid.slice(0, 7);
}
