/**
 * Start review, as the App owns it (`docs/pull-requests.md`, "Start review"):
 * the one-click press that hands a pull request to a durable server job, the
 * Retry of a refused or failed job, and the toast a job owes when it settles
 * while the user is elsewhere.
 *
 * App-owned like the Review draft (`usePullRequestReviewPreparation`): the job
 * outlives every surface it was pressed on, and its progress arrives on the
 * `pullRequestReviewJobs` topic, never on the press's reply. A refused
 * REQUEST (the server unreachable, the pull request gone from the inventory)
 * is a toast naming the pull request; what happens to the JOB is stated on the
 * pull request itself. The one thing the reply adds: a press that found the
 * head's job already settled says so (`reviewJobPressNotice`), since nothing
 * on the pull request would change.
 *
 * Without saved defaults the press opens the Review draft instead, which is
 * where the user chooses a runtime at all.
 */
import { useCallback, useEffect, useRef } from "react";
import type {
  PullRequestInventoryItem,
  ThinkingLevel,
} from "@assistant/shared";
import type { PullRequestReviewJob } from "@assistant/shared/pullRequestReviewJobs";
import type { DraftRuntime } from "../../lib/stagedSession.ts";
import { readFailureHomes } from "../../lib/messageArrival.ts";
import {
  onReviewJobSettled,
  reviewJobPressNotice,
  reviewJobRowId,
} from "../../lib/pullRequestReviewJobs.ts";
import {
  retryPullRequestReviewJob,
  startPullRequestReviewJob,
} from "../../lib/pullRequestsApi.ts";
import { showToast, TOAST_DWELL_MS } from "../../lib/toast.ts";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The review draft's runtime as Start review's saved defaults, or null when
 * the draft names no runnable model or a persona a review cannot use.
 */
export function reviewDefaultsFromDraft(runtime: DraftRuntime): {
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  credentialProfileId: string;
  agentType: "developer" | "workshop";
  agent: string;
} | null {
  if (!runtime.provider || !runtime.modelId) return null;
  if (runtime.agentType !== "developer" && runtime.agentType !== "workshop")
    return null;
  return {
    provider: runtime.provider,
    modelId: runtime.modelId,
    thinkingLevel: runtime.thinkingLevel ?? "off",
    credentialProfileId: runtime.credentialProfileId ?? "",
    agentType: runtime.agentType,
    agent: runtime.agent ?? "",
  };
}

export interface PullRequestReviewJobActions {
  /** Start review for this pull request at its current head. */
  start: (item: PullRequestInventoryItem) => void;
  /** Run a refused or failed job again. */
  retry: (jobId: string) => void;
}

export function usePullRequestReviewJobs({
  jobs,
  defaultsSaved,
  onCustomize,
  onOpenSession,
}: {
  /** The topic's replica: every retained job. */
  jobs: readonly PullRequestReviewJob[];
  /** Whether saved review defaults exist (`settings.pullRequestReview`). */
  defaultsSaved: boolean;
  /** Open the Review draft instead (B1's flow, "Customize…"). */
  onCustomize: (item: PullRequestInventoryItem) => void;
  onOpenSession: (sessionId: string) => void;
}): PullRequestReviewJobActions {
  const jobsRef = useRef(jobs);
  jobsRef.current = jobs;
  const openSessionRef = useRef(onOpenSession);
  openSessionRef.current = onOpenSession;

  // Announced on ARRIVAL: a started job offers its session (never opens it),
  // a refused or failed one names its pull request — unless that pull
  // request's page is on screen, where the failure is rendered in place.
  useEffect(
    () =>
      onReviewJobSettled(({ job, notice }) => {
        if (
          notice.tone === "error" &&
          readFailureHomes().openObjects.pullRequest?.includes(
            reviewJobRowId(job),
          )
        )
          return;
        const sessionId = notice.sessionId;
        showToast(notice.message, {
          tone: notice.tone,
          durationMs: TOAST_DWELL_MS,
          key: `review-job:${job.id}`,
          ...(sessionId
            ? {
                action: {
                  label: "Open session",
                  onClick: () => openSessionRef.current(sessionId),
                },
              }
            : {}),
        });
      }),
    [],
  );

  const retry = useCallback((jobId: string) => {
    const job = jobsRef.current.find((candidate) => candidate.id === jobId);
    retryPullRequestReviewJob({ id: jobId }).catch((err: unknown) => {
      showToast(
        `Retrying the review of ${job ? `#${job.number} ${job.title}` : "the pull request"} failed: ${errorMessage(err)}`,
        { tone: "error", durationMs: TOAST_DWELL_MS },
      );
    });
  }, []);

  const start = useCallback(
    (item: PullRequestInventoryItem) => {
      // No saved runtime, or no head to pin the job to: the draft is where
      // the user chooses, exactly as Customize… opens it.
      if (!defaultsSaved || !item.headSha) {
        onCustomize(item);
        return;
      }
      startPullRequestReviewJob({
        projectId: item.projectId,
        provider: item.provider,
        repositoryKey: item.repositoryKey,
        number: item.number,
        headSha: item.headSha,
      }).then(
        ({ job, created }) => {
          const notice = reviewJobPressNotice(job, created);
          if (!notice) return;
          const { sessionId } = notice;
          showToast(notice.message, {
            tone: notice.tone,
            durationMs: TOAST_DWELL_MS,
            key: `review-job:${job.id}`,
            ...(sessionId
              ? {
                  action: {
                    label: "Open review",
                    onClick: () => openSessionRef.current(sessionId),
                  },
                }
              : notice.retry
                ? {
                    action: {
                      label: "Retry",
                      onClick: () => retry(job.id),
                    },
                  }
                : {}),
          });
        },
        (err: unknown) => {
          showToast(
            `Start review for #${item.number} ${item.title} failed: ${errorMessage(err)}`,
            { tone: "error", durationMs: TOAST_DWELL_MS },
          );
        },
      );
    },
    [defaultsSaved, onCustomize, retry],
  );

  return { start, retry };
}
