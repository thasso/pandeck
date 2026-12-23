/**
 * @component PullRequestReviewJobNote
 * @purpose Where a pull request's Start review job stands, on its detail page:
 * in flight, started (with the way to its session), or refused/failed with the
 * server's reason and Retry.
 * @useWhen The pull request's own page, under its Sessions heading.
 * @avoidWhen A list row: the row states the job as a signal
 * (`PullRequestBrowser`).
 * @intent The job runs on the server while the user is elsewhere, so its
 * outcome must be findable on the object it is about, after a reload or a
 * reconnect — never as a navigation the user did not ask for. A failure is an
 * `ErrorNote` on that object, as every failure with a home on screen is.
 * @related PullRequestDetailPage, lib/pullRequestReviewJobs.ts
 */
import { CircleCheck, MessageSquare } from "lucide-react";
import type { PullRequestReviewJob } from "@assistant/shared/pullRequestReviewJobs";
import { reviewJobPresentation } from "../../lib/pullRequestReviewJobs.ts";
import { ErrorNote } from "../common/load.tsx";
import { Button } from "../ui/button.tsx";
import { Spinner } from "../ui/spinner.tsx";

export function PullRequestReviewJobNote({
  job,
  onRetry,
  onOpenSession,
}: {
  job: PullRequestReviewJob;
  onRetry: (jobId: string) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const view = reviewJobPresentation(job);
  const openSession = job.sessionId ? (
    <Button
      variant="link"
      size="xs"
      className="h-auto px-0 text-xs"
      onClick={() => onOpenSession(job.sessionId!)}
    >
      <MessageSquare />
      Open session
    </Button>
  ) : null;
  if (view.tone === "failure")
    return (
      <div className="mb-1 flex flex-col gap-1" data-review-job={job.state}>
        <ErrorNote
          message={view.sentence}
          onRetry={view.canRetry ? () => onRetry(job.id) : undefined}
        />
        {openSession}
      </div>
    );
  return (
    <div
      role="status"
      aria-live="polite"
      data-review-job={job.state}
      className="mb-1 flex min-h-6 flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground"
    >
      <span className="inline-flex min-w-0 items-center gap-1.5">
        {view.inFlight ? (
          <Spinner className="size-3.5 shrink-0" aria-hidden />
        ) : (
          <CircleCheck className="size-3.5 shrink-0 text-success" aria-hidden />
        )}
        <span className="min-w-0">{view.sentence}</span>
      </span>
      {openSession}
    </div>
  );
}
