/**
 * The `pullRequestReviewJobs` topic's read half (`docs/state-sync.md`,
 * `docs/pull-requests.md` "Start review"): every retained job is a member. A
 * job's progress travels as its event; the list is only the subscribe answer.
 */
import type { ServerMessage } from "@assistant/shared";
import type { PullRequestReviewJob } from "@assistant/shared/pullRequestReviewJobs";
import { pullRequestReviewJobStore } from "./db/pullRequestReviewJobStore.ts";
import type { StateTopicDescriptor } from "./stateTopicKernel.ts";

export const pullRequestReviewJobStateTopic = {
  topic: "pullRequestReviewJobs",
  revisions: (ids) => pullRequestReviewJobStore.revisionsFor(ids),
  summary: (id) => pullRequestReviewJobStore.summary(id),
  snapshot: (seq) => ({
    type: "pullRequestReviewJobList",
    items: pullRequestReviewJobStore.list(),
    seq,
    revisions: pullRequestReviewJobStore.digest(),
  }),
  batchMax: 200,
} satisfies StateTopicDescriptor<
  "pullRequestReviewJobs",
  PullRequestReviewJob,
  Extract<ServerMessage, { type: "pullRequestReviewJobList" }>
>;
