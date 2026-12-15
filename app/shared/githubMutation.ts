// Import-free GitHub mutation shapes shared by the edge and persisted approvals.

export type GithubIssueMutationOperation =
  "create" | "edit" | "comment" | "label";

/**
 * A GitHub issue write proposal. `number` may name a pull request for `label`,
 * `comment` and the issue-level `edit` fields: GitHub keeps those on the issue
 * that backs every PR. Lists hold only what changes; an absent list or field is
 * left untouched, and logins are stored resolved (no `@me`, no leading `@`).
 */
export interface GithubIssueApprovalBody {
  kind: "githubIssue";
  operation: GithubIssueMutationOperation;
  repo: string;
  /** Target issue or pull request; absent on create. */
  number?: number;
  /** create: the title; edit: the replacement title. */
  title?: string;
  /** create: the description; edit: the complete replacement description. */
  issueBody?: string;
  /**
   * edit: what `title` and `issueBody` replace, read when the card was
   * proposed so the card can show the change. Each is set only beside the
   * field it precedes, and absent when that read failed.
   */
  previousTitle?: string;
  previousIssueBody?: string;
  state?: "open" | "closed";
  stateReason?: "completed" | "not_planned";
  /** create only. */
  labels?: string[];
  assignees?: string[];
  /** label (and edit): labels to add or remove. */
  addLabels?: string[];
  removeLabels?: string[];
  addAssignees?: string[];
  removeAssignees?: string[];
  commentBody?: string;
  /**
   * Labels the repository did not have when the card was prepared: GitHub
   * CREATES a label it is asked to add, so the card says so up front.
   */
  newLabels?: string[];
  resultNumber?: number;
}

/** One branch a {@link GithubBranchDeleteApprovalBody} removes. */
export interface GithubBranchDeleteItem {
  branch: string;
  /**
   * The commit the branch pointed at when proposed. Approval deletes THAT
   * revision: a branch that moved since is refused rather than deleted.
   */
  headSha: string;
  /** Open pull requests using the branch as head or base, when proposed. */
  openPullRequests?: Array<{
    number: number;
    title: string;
    url: string;
    role: "head" | "base";
  }>;
  deleted?: boolean;
  error?: string;
}

/**
 * Remote branch deletion on GitHub. The default branch and protected branches
 * are refused when proposing AND again when executing.
 */
export interface GithubBranchDeleteApprovalBody {
  kind: "githubBranchDelete";
  repo: string;
  items: GithubBranchDeleteItem[];
}

/**
 * Outcome of closing a pull request WITHOUT merging. The provider write either
 * threw (nothing changed, or nothing that could be confirmed) or landed; a
 * landed write whose confirmation read failed is an honest PARTIAL rather than
 * either a success claim or a failure, and the watcher reconciles it.
 * Provider-neutral (Forgejo closes produce it too); it lives in this leaf
 * because the edge-safe close sequence returns it.
 */
export interface PullRequestCloseResult {
  number: number;
  /** The provider confirmed the pull request is closed and unmerged. */
  closed: boolean;
  /** Head SHA the close was accepted against, as the provider reported it. */
  headSha: string;
  /** The write landed but its confirmation could not be completed; why. */
  unconfirmedReason?: string;
  /** The comment posted on the pull request before closing, when one was asked for. */
  commentUrl?: string;
  /**
   * Head branch deletion, reported only when it was asked for. Deletion runs
   * only after a CONFIRMED close; `branchKeptReason` says why it was skipped
   * on purpose, `branchDeleteError` why an attempted deletion failed.
   */
  branchDeleted?: boolean;
  branchDeleteError?: string;
  branchKeptReason?: string;
}

type GithubPrMutationOperation =
  | "create"
  | "edit"
  | "ready"
  | "review"
  | "comment"
  | "assign"
  | "resolveThread"
  | "close";
export type GithubPrReviewEvent = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";

/** One inline review comment in a `github_review_pull_request` proposal. */
export interface GithubPrInlineCommentDisplay {
  path: string;
  line: number;
  side?: "LEFT" | "RIGHT";
  body: string;
  /** Rendered as a fenced GitHub ```suggestion block when executed. */
  suggestion?: string;
}

export interface GithubPullRequestApprovalBody {
  kind: "githubPullRequest";
  operation: GithubPrMutationOperation;
  repo: string;
  title?: string;
  head?: string;
  base?: string;
  prBody?: string;
  /**
   * edit: the description `prBody` replaces, read when the card was proposed
   * so the card can show the change. Absent when that read failed; `""` when
   * the pull request had no description.
   */
  previousPrBody?: string;
  draft?: boolean;
  pullNumber?: number;
  reviewEvent?: GithubPrReviewEvent;
  reviewSummary?: string;
  inlineComments?: GithubPrInlineCommentDisplay[];
  commentBody?: string;
  replyToCommentId?: number;
  /** resolveThread: GitHub GraphQL thread id and desired resolution state. */
  threadId?: string;
  resolved?: boolean;
  /**
   * assign: the people change proposed for `pullNumber`. Review requests
   * (`requested_reviewers`, users and org team SLUGS) and issue-level
   * `assignees` are INDEPENDENT lists on the same pull request — asking someone
   * to review is not assigning it to them. Every list holds only what changes;
   * an absent one leaves that list untouched, and logins are stored resolved
   * (no `@me`, no leading `@`).
   */
  addReviewers?: string[];
  removeReviewers?: string[];
  addReviewerTeams?: string[];
  removeReviewerTeams?: string[];
  addAssignees?: string[];
  removeAssignees?: string[];
  /**
   * close: the head the user decided about, read when proposed. Approval
   * closes only while the pull request is still open at exactly this commit;
   * `commentBody`, when present, is posted first.
   */
  headSha?: string;
  /** close: also delete the head branch after a confirmed close. */
  deleteBranch?: boolean;
  resultNumber?: number;
}
