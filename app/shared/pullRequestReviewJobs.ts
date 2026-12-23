/**
 * The one-click review start (`docs/pull-requests.md`, "Start review"): a
 * durable server job that prepares a pull request's checkout and starts a
 * review session in it, with the user's saved review defaults, while the user
 * goes elsewhere. The wire model lives here so the server's job store, its
 * topic and the web surfaces share one vocabulary.
 */
import type {
  GitHostingProviderKind,
  PullRequestReviewSettings,
} from "./protocol.ts";
import { REVIEW_REPORT_CONVENTION } from "./workflow.ts";

/**
 * Saved review defaults before the user chose any: Start review opens the
 * Review draft instead until `defaultsSaved` is set.
 */
export const DEFAULT_PULL_REQUEST_REVIEW_SETTINGS: PullRequestReviewSettings = {
  defaultsSaved: false,
  provider: "",
  modelId: "",
  thinkingLevel: "medium",
  agentType: "developer",
  agent: "",
  promptTemplate: "",
};

/**
 * Where a job stands. `queued`, `preparing` and `starting` are in flight;
 * `started` names its session; `refused` and `failed` carry a reason and are
 * retryable unless {@link PullRequestReviewJob.retryable} says otherwise.
 *
 * `refused` is a fact about the pull request or its checkout (dirty, head
 * moved, closed), stated by the same guards the Review checkout uses; `failed`
 * is everything else (a provider or runtime error, an interrupted start).
 */
export const PULL_REQUEST_REVIEW_JOB_STATES = [
  "queued",
  "preparing",
  "starting",
  "started",
  "refused",
  "failed",
] as const;

export type PullRequestReviewJobState =
  (typeof PULL_REQUEST_REVIEW_JOB_STATES)[number];

/** Whether a job in `state` is still working toward its session. */
export function pullRequestReviewJobInFlight(
  state: PullRequestReviewJobState,
): boolean {
  return state === "queued" || state === "preparing" || state === "starting";
}

/**
 * One review job, as the `pullRequestReviewJobs` topic carries it. Addressed by
 * the pull request's four-component identity plus the head it reviews: a
 * second Start review for the same pull request at the same head is this job.
 */
export interface PullRequestReviewJob {
  id: string;
  projectId: string;
  provider: GitHostingProviderKind;
  /** `owner/repo`, lowercased, as the inventory's identity. */
  repositoryKey: string;
  number: number;
  /** The head commit this job reviews: the one the user pressed Start on. */
  headSha: string;
  /** The pull request's title when the job was created, for toasts. */
  title: string;
  state: PullRequestReviewJobState;
  /** Why it was refused or failed, in the server's words. */
  reason?: string;
  /**
   * Whether Retry may run it again. False when running it again could not
   * help (the pull request closed or moved past this head, its session was
   * deleted, the runtime it pinned can no longer run) or could start a second
   * session (a start interrupted after the engine may have created one whose
   * id was never recorded). A job whose pinned runtime cannot run, and that
   * created nothing, is started over on the current defaults by Start review.
   */
  retryable: boolean;
  /** The review session, once it exists. Kept through a failed retry. */
  sessionId?: string;
  /** The verified checkout the session is (or will be) bound to. */
  worktreeId?: string;
  createdAt: number;
  updatedAt: number;
}

/** POST /api/pull-requests/review-jobs — start, or find, the job for this head. */
export interface PullRequestReviewJobStartRequest {
  projectId: string;
  provider: GitHostingProviderKind;
  repositoryKey: string;
  number: number;
  /** The head the user saw when pressing Start review. */
  headSha: string;
}

/** POST /api/pull-requests/review-jobs/retry */
export interface PullRequestReviewJobRetryRequest {
  id: string;
}

/**
 * Both endpoints answer at once with the durable job; its progress travels on
 * the `pullRequestReviewJobs` topic. `created` is false when the press found
 * an existing job for this pull request and head (deduplication) or retried
 * one.
 */
export interface PullRequestReviewJobResponse {
  job: PullRequestReviewJob;
  created: boolean;
}

/** The facts a review prompt names, all from the server's own reads. */
export interface PullRequestReviewPromptFacts {
  number: number;
  title: string;
  url: string;
  repositoryKey: string;
  baseBranch: string;
  headBranch: string;
}

/**
 * The placeholders a saved prompt template may use. Each is replaced by the
 * fact it names; anything else in the template is kept as written.
 */
export const PULL_REQUEST_REVIEW_PROMPT_PLACEHOLDERS = [
  "{number}",
  "{title}",
  "{repository}",
  "{base}",
  "{head}",
  "{url}",
] as const;

/**
 * The built-in review prompt, as a template. Rendered with
 * {@link renderPullRequestReviewPrompt} it is the Review draft's prefilled
 * text, so Start review and Customize ask the same thing by default.
 */
export const DEFAULT_PULL_REQUEST_REVIEW_PROMPT_TEMPLATE =
  'Review pull request #{number} of {repository}: "{title}".\n\n' +
  "This worktree stands on its head branch `{head}`; " +
  "the change is the range `{base}...{head}` " +
  "(`git diff {base}...{head}`). " +
  "{url}\n\n" +
  "Read the changed code itself and do not modify it. Report what you find " +
  "to me here.";

/** The most a saved template may hold; a prompt, not a document. */
export const PULL_REQUEST_REVIEW_PROMPT_TEMPLATE_MAX_CHARS = 8_000;

/**
 * Render a review prompt. An empty template means the built-in one. Single
 * pass, so a title containing `{head}` stays literal.
 */
export function renderPullRequestReviewPrompt(
  template: string,
  facts: PullRequestReviewPromptFacts,
): string {
  const values: Record<string, string> = {
    "{number}": String(facts.number),
    "{title}": facts.title,
    "{repository}": facts.repositoryKey,
    "{base}": facts.baseBranch,
    "{head}": facts.headBranch,
    "{url}": facts.url,
  };
  const source = template.trim()
    ? template
    : DEFAULT_PULL_REQUEST_REVIEW_PROMPT_TEMPLATE;
  return source.replace(
    /\{(?:number|title|repository|base|head|url)\}/g,
    (placeholder) => values[placeholder] ?? placeholder,
  );
}

/** Append the shared review-report convention once, as every review send does. */
export function withReviewReportConvention(text: string): string {
  const trimmed = text.trim();
  if (trimmed.includes(REVIEW_REPORT_CONVENTION)) return trimmed;
  return `${trimmed}\n\n${REVIEW_REPORT_CONVENTION}`;
}
