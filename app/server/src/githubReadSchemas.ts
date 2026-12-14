/**
 * The GitHub reads' descriptions and parameter schemas (Task-1449; the
 * notifications, Task-1551 B1): one object each, which the local `github_*`
 * tools (`tools/github/githubTools.ts`) and the gateway edge's
 * (`gatewayTools/github*.ts`) both offer where their contracts are the same.
 * `as const`, so each is the edge's `ObjectSchema` too. Import-free beyond
 * the read core.
 */
import { DEFAULT_REPO_AFFILIATION } from "./githubRead.ts";

export const GITHUB_SEARCH_ISSUES_DESCRIPTION =
  "Search GitHub issues and pull requests with GitHub's issue search syntax (is:issue/is:pr, is:open, org:/repo:, author:/assignee:/mentions:/review-requested:@me, label:, created:/updated:>=YYYY-MM-DD). Read-only. For 'what happened in an org today' this covers issues/PRs only — github_org_activity also has pushes and releases.";

export const githubSearchIssuesParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["q"],
  properties: {
    q: {
      type: "string",
      description:
        "GitHub issue/PR search query, e.g. 'org:acme is:pr is:open review-requested:@me'.",
    },
    sort: {
      type: "string",
      enum: ["comments", "reactions", "created", "updated"],
      description: "Sort field. Defaults to best match.",
    },
    order: {
      type: "string",
      enum: ["asc", "desc"],
      description: "Sort order. Defaults to desc.",
    },
    maxResults: {
      type: "number",
      description: "Maximum results to return. Defaults to 30, maximum 100.",
    },
  },
} as const;

export const GITHUB_GET_ISSUE_DESCRIPTION =
  "Fetch one GitHub issue or pull request by repo and number. Read-only. Optionally include comments and (for PRs) the diff.";

export const githubGetIssueParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["repo", "number"],
  properties: {
    repo: {
      type: "string",
      description: "Repository as 'owner/repo', e.g. acme/dashboard.",
    },
    number: { type: "number", description: "Issue or pull-request number." },
    includeBody: {
      type: "boolean",
      description: "Include the issue/PR body Markdown. Defaults to true.",
    },
    includeComments: {
      type: "boolean",
      description: "Include recent comments. Defaults to false.",
    },
    maxComments: {
      type: "number",
      description:
        "Maximum comments when includeComments is true. Defaults to 10, maximum 50.",
    },
    includeDiff: {
      type: "boolean",
      description:
        "For pull requests, include the unified diff (bounded). Defaults to false.",
    },
    maxDiffChars: {
      type: "number",
      description:
        "Maximum diff characters when includeDiff is true. Defaults to 20000, maximum 100000.",
    },
  },
} as const;

export const GITHUB_GET_PULL_REQUEST_DESCRIPTION =
  "Fetch one pull request's rich read model by repo and number: core metadata plus opt-in commits, changed files/patches, timeline comments, submitted reviews, and inline review-comment threads. Use this rather than github_get_issue whenever you need PR-specific detail — head/base refs and SHAs, requested reviewers, changed files, reviews, or inline threads. Read-only.";

export const githubGetPullRequestParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["repo", "number"],
  properties: {
    repo: {
      type: "string",
      description: "Repository as 'owner/repo', e.g. acme/app.",
    },
    number: { type: "number", description: "Pull-request number." },
    includeBody: {
      type: "boolean",
      description: "Include the PR body Markdown. Defaults to true.",
    },
    includeCommits: {
      type: "boolean",
      description:
        "Include the PR's commits (sha + first message line + author). Defaults to false.",
    },
    includeFiles: {
      type: "boolean",
      description:
        "Include changed files with per-file additions/deletions/status. Defaults to false.",
    },
    includePatch: {
      type: "boolean",
      description:
        "Include each changed file's unified patch (bounded). Requires includeFiles. Defaults to false.",
    },
    includeComments: {
      type: "boolean",
      description: "Include timeline (issue) comments. Defaults to false.",
    },
    includeReviews: {
      type: "boolean",
      description:
        "Include submitted reviews (verdict + summary body). Defaults to false.",
    },
    includeReviewThreads: {
      type: "boolean",
      description:
        "Include review threads with GraphQL thread ids for resolve/reopen, decimal-string comment ids for replies, and resolved state. Last 50 threads, first 20 comments each; truncation flagged. Defaults to false.",
    },
    maxCommits: {
      type: "number",
      description:
        "Maximum commits when includeCommits. Defaults to 30, maximum 100.",
    },
    maxFiles: {
      type: "number",
      description:
        "Maximum files when includeFiles. Defaults to 50, maximum 300.",
    },
    maxComments: {
      type: "number",
      description:
        "Maximum timeline comments when includeComments. Defaults to 20, maximum 100.",
    },
    maxReviews: {
      type: "number",
      description:
        "Maximum reviews/threads when includeReviews/includeReviewThreads. Defaults to 30, maximum 100.",
    },
    maxPatchChars: {
      type: "number",
      description:
        "Maximum characters per file patch when includePatch. Defaults to 6000, maximum 40000.",
    },
  },
} as const;

export const GITHUB_ORG_ACTIVITY_DESCRIPTION =
  "Summarize what happened in a GitHub org on a given day from the org Events API (pushes, PRs, issues, releases, branches) — the tool for org-wide 'what happened' questions, where github_search_issues answers issue/PR-specific ones. Read-only. The Events API lags by seconds to hours, is capped at ~300 events / 90 days, and only returns events the token can see, so `exhausted: false` means the day was bigger than the scan budget and older events are missing.";

export const githubOrgActivityParamsSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    org: {
      type: "string",
      description:
        "Organization login, e.g. acme. Defaults to the configured default owner.",
    },
    date: {
      type: "string",
      description: "User-local day as YYYY-MM-DD. Defaults to today.",
    },
    maxEvents: {
      type: "number",
      description:
        "Maximum events to scan (newest first). Defaults to 300, maximum 300.",
    },
  },
} as const;

export const GITHUB_LIST_REPOSITORIES_DESCRIPTION =
  "Enumerate repositories the authenticated user can access, including PRIVATE org/member/collaborator repos. Read-only. Use to discover repos without already knowing an owner/name; `exhausted: false` means more repos exist beyond the ones returned.";

export const githubListRepositoriesParamsSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    org: {
      type: "string",
      description:
        "Limit to one organization (GET /orgs/{org}/repos). Omit for the user's cross-org inventory (GET /user/repos).",
    },
    affiliation: {
      type: "string",
      description: `Comma-separated affiliations for the user inventory: owner, collaborator, organization_member. Defaults to "${DEFAULT_REPO_AFFILIATION}". Ignored when org is set.`,
    },
    visibility: {
      type: "string",
      enum: ["all", "public", "private"],
      description: "Filter by visibility. Defaults to all.",
    },
    sort: {
      type: "string",
      enum: ["created", "updated", "pushed", "full_name"],
      description: "Sort field. Defaults to the API default.",
    },
    direction: {
      type: "string",
      enum: ["asc", "desc"],
      description: "Sort direction.",
    },
    maxResults: {
      type: "number",
      description:
        "Maximum repositories to return (paginated). Defaults to 50, maximum 200.",
    },
  },
} as const;

export const GITHUB_SEARCH_REPOSITORIES_DESCRIPTION =
  "Search repository metadata/README with GitHub's repository search syntax (org:/user:, in:name,description,readme, topic:, language:, archived:false, fork:true). Read-only. Only surfaces repositories the token can access — this is not a public-web search.";

export const githubSearchRepositoriesParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["q"],
  properties: {
    q: {
      type: "string",
      description:
        "GitHub repository search query, e.g. 'org:acme in:name,readme web-player'.",
    },
    sort: {
      type: "string",
      enum: ["stars", "forks", "help-wanted-issues", "updated"],
      description: "Sort field. Defaults to best match.",
    },
    order: {
      type: "string",
      enum: ["asc", "desc"],
      description: "Sort order. Defaults to desc.",
    },
    maxResults: {
      type: "number",
      description: "Maximum results to return. Defaults to 30, maximum 100.",
    },
  },
} as const;

export const GITHUB_SEARCH_CODE_DESCRIPTION =
  "Search code across repositories the token can access with GitHub's code search syntax (repo:/org:/user:, path:, filename:, extension:, language:, in:file,path). Read-only. Returns matching paths with bounded text-match fragments; read a full file with github_get_content. Only the default branch and files under 384 KB are indexed, the endpoint allows ~10 requests/minute, and results may be reported incomplete — scope the query to keep it useful.";

export const githubSearchCodeParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["q"],
  properties: {
    q: {
      type: "string",
      description:
        "GitHub code search query, e.g. 'repo:acme/app path:src createPlayer'.",
    },
    maxResults: {
      type: "number",
      description: "Maximum matches to return. Defaults to 20, maximum 50.",
    },
  },
} as const;

export const GITHUB_GET_CONTENT_DESCRIPTION =
  "Read a file or list a directory in a repository at an optional ref via the Contents API. Read-only. Text files return bounded UTF-8 content with `contentTruncated`; binary files return status 'saved_attachment' plus an id for read_attachment/kb_write (bytes stay off-context); oversized files return status 'too_large'.";

export const githubGetContentParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["repo"],
  properties: {
    repo: {
      type: "string",
      description: "Repository as 'owner/repo', e.g. acme/player-docs.",
    },
    path: {
      type: "string",
      description:
        "File or directory path within the repo. Defaults to the repository root.",
    },
    ref: {
      type: "string",
      description:
        "Branch, tag, or commit SHA. Defaults to the repository's default branch.",
    },
    maxChars: {
      type: "number",
      description:
        "Maximum text-file characters. Defaults to 20,000; maximum 200,000.",
    },
    maxDownloadBytes: {
      type: "number",
      description:
        "Maximum bytes fetched for a file. Defaults to 10 MiB; maximum 25 MiB.",
    },
  },
} as const;

export const GITHUB_LIST_ACTIONS_RUNS_DESCRIPTION =
  "List GitHub Actions workflow runs for a repository, filterable by branch, head SHA, event, status, and date. Read-only. Follow a run up with github_get_actions_run for jobs/steps, then github_get_actions_job_log for a failed job.";

export const githubListActionsRunsParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["repo"],
  properties: {
    repo: { type: "string", description: "Repository as 'owner/repo'." },
    branch: { type: "string", description: "Filter to a head branch." },
    headSha: {
      type: "string",
      description: "Filter to a head commit SHA.",
    },
    event: {
      type: "string",
      description:
        "Filter by triggering event, e.g. push, pull_request, schedule.",
    },
    status: {
      type: "string",
      description:
        "Filter by status (queued/in_progress/completed) or conclusion (success/failure/cancelled/...).",
    },
    created: {
      type: "string",
      description:
        "Filter by created date range, e.g. '>=2026-07-01' or '2026-07-01..2026-07-10'.",
    },
    maxResults: {
      type: "number",
      description: "Maximum runs to return. Defaults to 20, maximum 100.",
    },
  },
} as const;

export const GITHUB_GET_ACTIONS_RUN_DESCRIPTION =
  "Fetch one GitHub Actions run with its jobs/steps and, on demand, failed-job annotations — the tool for 'which jobs/steps failed'. Read a failed job's full log with github_get_actions_job_log. Read-only. Bounded.";

export const githubGetActionsRunParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["repo", "runId"],
  properties: {
    repo: { type: "string", description: "Repository as 'owner/repo'." },
    runId: {
      type: "number",
      description: "Actions run id (from github_list_actions_runs).",
    },
    includeJobs: {
      type: "boolean",
      description: "Include jobs with their steps. Defaults to true.",
    },
    includeAnnotations: {
      type: "boolean",
      description:
        "Include bounded error annotations for failed jobs. Defaults to false.",
    },
    maxJobs: {
      type: "number",
      description: "Maximum jobs to return. Defaults to 30, maximum 100.",
    },
  },
} as const;

export const GITHUB_GET_ACTIONS_JOB_LOG_DESCRIPTION =
  "Fetch one Actions job's log as bounded text (the failing tail by default, since the failure is usually at the end). Takes a JOB id from github_get_actions_run, not a run id. Read-only. Never returns a whole run ZIP.";

export const githubGetActionsJobLogParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["repo", "jobId"],
  properties: {
    repo: { type: "string", description: "Repository as 'owner/repo'." },
    jobId: {
      type: "number",
      description: "Actions job id (from github_get_actions_run jobs).",
    },
    maxChars: {
      type: "number",
      description:
        "Maximum log characters. Defaults to 20,000; maximum 100,000.",
    },
    fromEnd: {
      type: "boolean",
      description: "Return the tail (end) of the log. Defaults to true.",
    },
  },
} as const;

export const GITHUB_LIST_NOTIFICATIONS_DESCRIPTION =
  "List the authenticated user's GitHub notifications (review requests, mentions, assignments, subscribed threads). Read-only.";

export const githubListNotificationsParamsSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    all: {
      type: "boolean",
      description:
        "Include read notifications too. Defaults to false (unread only).",
    },
    participating: {
      type: "boolean",
      description:
        "Only notifications the user directly participates in (mentions/review-requests/assignments). Defaults to false.",
    },
    maxResults: {
      type: "number",
      description:
        "Maximum notifications to return. Defaults to 30, maximum 100.",
    },
  },
} as const;
