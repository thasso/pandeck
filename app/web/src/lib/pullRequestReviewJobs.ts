/**
 * The web half of Start review's job model (`docs/pull-requests.md`, "Start
 * review"): which job a pull request shows, and the words for its state. Pure,
 * so the list row, the detail page and the toast say the same thing.
 */
import type { PullRequestInventoryItem } from "@assistant/shared";
import {
  pullRequestReviewJobInFlight,
  type PullRequestReviewJob,
} from "@assistant/shared/pullRequestReviewJobs";
import { pullRequestRowId } from "./pullRequestInbox.ts";

/** A job's pull request, keyed as `pullRequestRowId` keys the row. */
export function reviewJobRowId(
  job: Pick<
    PullRequestReviewJob,
    "projectId" | "provider" | "repositoryKey" | "number"
  >,
): string {
  return `${job.projectId}#${job.provider}#${job.repositoryKey}#${job.number}`;
}

/**
 * Each pull request's newest job, keyed by row id. One per pull request: a
 * newer head's job is the one the row speaks for, and an older head's outcome
 * is history.
 */
export function latestReviewJobs(
  jobs: readonly PullRequestReviewJob[],
): Map<string, PullRequestReviewJob> {
  const out = new Map<string, PullRequestReviewJob>();
  for (const job of jobs) {
    const key = reviewJobRowId(job);
    const held = out.get(key);
    if (
      !held ||
      job.createdAt > held.createdAt ||
      (job.createdAt === held.createdAt && job.id > held.id)
    )
      out.set(key, job);
  }
  return out;
}

/** The newest job for this pull request, if any. */
export function reviewJobFor(
  jobs: readonly PullRequestReviewJob[],
  item: PullRequestInventoryItem,
): PullRequestReviewJob | undefined {
  return latestReviewJobs(jobs).get(pullRequestRowId(item));
}

export type ReviewJobTone = "progress" | "success" | "failure";

export interface ReviewJobPresentation {
  /** One or two words, for the row's signal. */
  short: string;
  /** The sentence the detail page states. */
  sentence: string;
  tone: ReviewJobTone;
  inFlight: boolean;
  /** Retry is offered: refused or failed, and the server says it may help. */
  canRetry: boolean;
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** What a job's state says, short and long. */
export function reviewJobPresentation(
  job: PullRequestReviewJob,
): ReviewJobPresentation {
  const inFlight = pullRequestReviewJobInFlight(job.state);
  const head = shortSha(job.headSha);
  const canRetry =
    (job.state === "refused" || job.state === "failed") && job.retryable;
  switch (job.state) {
    case "queued":
      return {
        short: "Review queued",
        sentence: `Review of ${head} is queued.`,
        tone: "progress",
        inFlight,
        canRetry,
      };
    case "preparing":
      return {
        short: "Preparing review",
        sentence: `Preparing the checkout at ${head} for review…`,
        tone: "progress",
        inFlight,
        canRetry,
      };
    case "starting":
      return {
        short: "Starting review",
        sentence: `Starting the review session at ${head}…`,
        tone: "progress",
        inFlight,
        canRetry,
      };
    case "started":
      return {
        short: "Review started",
        sentence: `Review of ${head} started.`,
        tone: "success",
        inFlight,
        canRetry,
      };
    case "refused":
      return {
        short: "Review refused",
        sentence: job.reason ?? `Review of ${head} was refused.`,
        tone: "failure",
        inFlight,
        canRetry,
      };
    case "failed":
      return {
        short: "Review failed",
        sentence: job.reason ?? `Review of ${head} failed.`,
        tone: "failure",
        inFlight,
        canRetry,
      };
  }
}

/**
 * Whether Start review would only find this job again: one for the pull
 * request's current head that is in flight or started. Pressed on a settled
 * failure, Start review runs its Retry (or states why there is none), and a
 * job for an older head does not block a review of the new one.
 */
export function reviewJobCoversHead(
  job: PullRequestReviewJob | undefined,
  headSha: string | undefined,
): boolean {
  return (
    job !== undefined &&
    headSha !== undefined &&
    job.headSha === headSha.toLowerCase() &&
    job.state !== "refused" &&
    job.state !== "failed"
  );
}

/**
 * What a Start review press says when the server answered with a job that
 * already existed for the head, so a press is never a silent no-op: a started
 * job offers its review (never opens it), and one that cannot run again says
 * why. Undefined when the job's own state is the answer: a new job, or one in
 * flight (re-run by the press, or already running), which the press's
 * surfaces show as busy.
 */
export function reviewJobPressNotice(
  job: PullRequestReviewJob,
  created: boolean,
):
  | {
      message: string;
      tone: "default" | "error";
      sessionId?: string;
      retry?: boolean;
    }
  | undefined {
  if (created || pullRequestReviewJobInFlight(job.state)) return undefined;
  const name = `#${job.number} ${job.title}`;
  if (job.state === "started")
    return {
      message: `The review of ${name} at ${shortSha(job.headSha)} already started.`,
      tone: "default",
      ...(job.sessionId ? { sessionId: job.sessionId } : {}),
    };
  return {
    message: `Start review for ${name}: ${job.reason ?? `its review at ${shortSha(job.headSha)} ${job.state === "refused" ? "was refused" : "failed"}.`}`,
    tone: "error",
    ...(job.retryable ? { retry: true } : {}),
  };
}

/**
 * The toast a settled job owes when it arrives: started, refused or failed,
 * once, for a job this browser saw in flight. Naming the pull request, since
 * the user may be anywhere by then; a started one offers its session, never
 * opens it. Undefined when nothing is owed.
 */
export function reviewJobArrivalNotice(
  before: PullRequestReviewJob | undefined,
  after: PullRequestReviewJob,
):
  | { message: string; tone: "success" | "error"; sessionId?: string }
  | undefined {
  if (!before || !pullRequestReviewJobInFlight(before.state)) return undefined;
  if (after.state === "started")
    return {
      message: `Review of #${after.number} ${after.title} started.`,
      tone: "success",
      ...(after.sessionId ? { sessionId: after.sessionId } : {}),
    };
  if (after.state === "refused" || after.state === "failed")
    return {
      message: `Review of #${after.number} ${after.title} ${after.state === "refused" ? "was refused" : "failed"}: ${after.reason ?? "no reason given"}`,
      tone: "error",
    };
  return undefined;
}

/** A job that settled on arrival, with what it owes the user. */
export interface ReviewJobSettled {
  job: PullRequestReviewJob;
  notice: NonNullable<ReturnType<typeof reviewJobArrivalNotice>>;
}

const settledListeners = new Set<(settled: ReviewJobSettled) => void>();
/** `id@updatedAt` of each settlement already announced, so a snapshot repeating an event says nothing twice. */
const announced = new Set<string>();

/** Hear about jobs settling as their messages arrive. Returns the unsubscribe. */
export function onReviewJobSettled(
  listener: (settled: ReviewJobSettled) => void,
): () => void {
  settledListeners.add(listener);
  return () => settledListeners.delete(listener);
}

/**
 * Called by the socket layer as a `pullRequestReviewJobs` event or snapshot
 * ARRIVES, before it is applied: `held` is what this browser showed, `incoming`
 * what the server now says. Announcements are decided here, never re-read
 * later from state (`docs/messaging.md`).
 */
export function reviewJobsArrived(
  held: readonly PullRequestReviewJob[],
  incoming: readonly PullRequestReviewJob[],
): void {
  if (!incoming.length || !settledListeners.size) return;
  const before = new Map(held.map((job) => [job.id, job]));
  for (const job of incoming) {
    const notice = reviewJobArrivalNotice(before.get(job.id), job);
    if (!notice) continue;
    const key = `${job.id}@${job.updatedAt}`;
    if (announced.has(key)) continue;
    announced.add(key);
    for (const listener of settledListeners) listener({ job, notice });
  }
}
